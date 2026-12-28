import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as macOpen from "../src/macos-open.js";
import {
  CuaRunner, Gemini4HydrogenCuaAdapter, mapCuaCallToDesktopActions,
  type CuaFunctionCall, type CuaTurnRequest,
} from "../src/cua-runner.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
import { waitForTaskChange } from "../src/post-action-observation.js";
import { CUA_INPUT_TOOLS, Gpt62SolCuaAdapter } from "../src/openai-cua.js";
import {
  CommandResultEnvelopeSchema, DesktopActionSchema, MediaFrameEnvelopeSchema,
  type CommandResultEnvelope, type DesktopAction,
} from "../src/protocol.js";

const frame = {
  frameId: 1, displayGeneration: 1, captureNtpMs: 100, sentAtNtpMs: 110,
  widthPx: 2000, heightPx: 1000, jpegBase64: "desktop",
};
const call = (name: string, args: CuaFunctionCall["args"] = {}) => ({ name, args, id: name });
const click = (x = 500, y = 250) => call("click", { x, y });
const inspect = call("inspect_active_window", { x: 100, y: 250 });
const same = 'TREE:\nAXWindow "Editor"\n  AXButton "Save" @(500,250)';

async function run(
  turns: CuaFunctionCall[][],
  reply: (action: DesktopAction, actionIndex: number, fence: CausalFrameFence) => Partial<CommandResultEnvelope> = () => ({}),
  initial: RecordedFrame = frame,
  visualOverlap = false,
  goal = "Test post-action observations",
  outputText?: string,
  maxSteps?: number,
) {
  const fence = new CausalFrameFence();
  fence.recordFrame(initial);
  const requests: CuaTurnRequest[] = [];
  const actions: DesktopAction[] = [];
  let count = 0;
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 5, freshFrameTimeoutMs: 25,
    ...(visualOverlap && { execution: { visualOverlap } }),
    adapter: { modelName: "test", async nextTurn(request) {
      const calls = turns[requests.length] ?? [];
      requests.push(request);
      return { interactionId: String(requests.length), calls, outputText };
    } },
    callbacks: {
      dispatchAndAwaitResult: async ({ action }) => {
        actions.push(action);
        if (action.kind !== "inspect") count++;
        return { type: "command.result", status: "ok", commandId: "c", ...reply(action, count, fence) };
      },
      dispatchConfirmAndAwaitDecision: async () => "approved",
    },
  });
  const outcome = await runner.run({ goal, maxSteps });
  return { requests, outcome, actions, count };
}

describe("waiting for a task change", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const basis = { ...frame, frontmostBundleId: "editor", activeDisplayId: 2 };
  const region = { x1: 250, y1: 200, x2: 750, y2: 800 };
  const changedRect = { x1: 375, y1: 300, x2: 625, y2: 500 };
  const outside = { x1: 0, y1: 0, x2: 250, y2: 300 };
  function watch() {
    let latest: RecordedFrame = basis;
    const controller = new AbortController();
    const listeners = new Set<(frame: RecordedFrame) => void>();
    const input = {
      basis, region, signal: controller.signal, timeoutMs: 300_000,
      stillCurrent: () => true, getLatest: vi.fn(() => latest), onNotice: vi.fn(),
      subscribe(cb: (frame: RecordedFrame) => void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const show = (patch: Partial<RecordedFrame>) => {
      latest = { ...basis, frameId: latest.frameId + 1, captureNtpMs: latest.captureNtpMs + 1, ...patch };
      for (const cb of listeners) cb(latest);
      return latest;
    };
    return { input, show, controller, listeners };
  }

  it("noPollingWhileWaiting keeps the notice and expiry deadlines through 300 unrelated changes", async () => {
    const { input, show, listeners } = watch();
    const read = vi.fn(async () => "unmatched" as const);
    const result = waitForTaskChange({ ...input, inspect: read });
    await vi.advanceTimersByTimeAsync(115_000);
    expect(input.onNotice).not.toHaveBeenCalled();
    expect(input.getLatest).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 300; i++) {
      show({ changedRect: outside });
      vi.advanceTimersByTime(500);
    }
    expect(input.onNotice).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await result).toEqual({ status: "expired" });
    expect(listeners.size).toBe(0);
  });

  it("ignoreUnrelatedAnimation waits for the region to settle without requiring a second frame", async () => {
    const { input, show, listeners } = watch();
    const wake = vi.fn();
    const result = waitForTaskChange(input).then(wake);
    for (let i = 0; i < 5; i++) {
      show({ changedRect, busyAnimation: i === 4 });
      await vi.advanceTimersByTimeAsync(333);
    }
    show({ changedRect: { x1: 480, y1: 400, x2: 484, y2: 404 } });
    show({});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wake).not.toHaveBeenCalled();
    const fresh = show({ changedRect });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(wake).toHaveBeenCalledExactlyOnceWith({ status: "changed", frame: fresh, changed: changedRect });
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await result;
  });

  it.each(["before", "during"])("catches a change %s subscription even across a heartbeat", async when => {
    const { input, show } = watch();
    if (when === "before") show({ changedRect });
    const result = waitForTaskChange({ ...input, subscribe(cb) {
      show(when === "before" ? {} : { changedRect });
      return input.subscribe(cb);
    } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toEqual({ status: "changed", frame: input.getLatest(), changed: changedRect });
  });

  it("releases a listener even if takeover arrives during subscription", async () => {
    const { input, controller, listeners } = watch();
    const result = waitForTaskChange({ ...input, subscribe(cb) {
      const off = input.subscribe(cb);
      controller.abort();
      return off;
    } });
    expect(await result).toEqual({ status: "cancelled" });
    expect(listeners.size).toBe(0);
  });

  it.each([{ frontmostBundleId: "other" }, { activeDisplayId: 3 }, { displayGeneration: 2 },
    { isPeekingDisplay: true }])("cancels on target change %j even outside the region", async patch => {
    const { input, show, listeners } = watch();
    const result = waitForTaskChange(input);
    show({ changedRect });
    show({ ...patch, changedRect: outside });
    expect(await result).toEqual({ status: "cancelled" });
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["matched", "unavailable", "different_window"] as const)("respects AX state before waking (%s)", async state => {
    const { input, show, listeners } = watch();
    const read = vi.fn(async () => state as typeof state | "unmatched").mockResolvedValueOnce("unmatched");
    const result = waitForTaskChange({ ...input, inspect: read });
    show({ changedRect });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listeners.size).toBe(1);
    const fresh = show({ changedRect });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toEqual(state === "different_window" ? { status: "cancelled" } : { status: "changed", frame: fresh, changed: changedRect });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("filters one-second ticks and discards an AX match superseded by a new region change", async () => {
    const { input, show, listeners } = watch();
    let answer!: (state: "matched") => void;
    const read = vi.fn(async () => "matched" as const)
      .mockImplementationOnce(() => new Promise<"matched">(resolve => { answer = resolve; }));
    const result = waitForTaskChange({ ...input, inspect: read });
    for (let i = 0; i < 5; i++) {
      show({ changedRect });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    const fresh = show({ changedRect });
    answer("matched");
    await vi.advanceTimersByTimeAsync(0);
    expect(listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toEqual({ status: "changed", frame: fresh, changed: changedRect });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(["abort", "revision", "timeout"])("stopBeforeWake discards a late AX match after %s", async reason => {
    const { input, show, controller, listeners } = watch();
    let current = true;
    let answer!: (state: "matched") => void;
    const read = vi.fn((_frame: RecordedFrame, _signal: AbortSignal) => new Promise<"matched">(resolve => { answer = resolve; }));
    const result = waitForTaskChange({ ...input, inspect: read, stillCurrent: () => current, timeoutMs: 5_000 });
    show({ changedRect });
    await vi.advanceTimersByTimeAsync(2_000);
    if (reason === "abort") controller.abort();
    if (reason === "revision") current = false;
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(3_000);
    answer("matched");
    expect(await result).toEqual({ status: reason === "timeout" ? "expired" : "cancelled" });
    expect(read.mock.calls[0]![1].aborted).toBe(true);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("post-action observations", () => {
  it.each([false, true])("skipsDependentWritesAfterFailedClick (explicit release=%s)", async explicit => {
    const calls = [call("hold", { x: 10, y: 20, keys: ["Shift"] }), click(), inspect,
      call("type", { text: "上海" }), call("press_key", { key: "Enter", done: true }),
      ...(explicit ? [call("release")] : [])];
    const { actions, requests, outcome } = await run([calls], action =>
      action.kind === "click" ? { status: "error", detail: "target_disabled" } : {});
    expect(actions.map(a => a.kind)).toEqual(["inspect", "hold", "click", "inspect", "release"]);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.promptMetadata).toContain("Held modifiers: none");
    expect(requests[1]?.functionResults?.map(r => r.callId)).toEqual(calls.map(c => c.id));
    expect(requests[1]?.functionResults?.map(r => r.result.status)).toEqual([
      "ok", "error", "ok", "error", "error", ...(explicit ? ["ok"] : []),
    ]);
    expect(requests[1]?.functionResults?.slice(3, 5)).toMatchObject([
      { isError: true, result: { detail: expect.stringMatching(/not executed/i) } },
      { isError: true, result: { detail: expect.stringMatching(/not executed/i) } },
    ]);
    expect(outcome).toMatchObject({ status: "error", skippedStaleCount: 0, receipt: { kind: "error" } });
  });

  it("openErrorCannotTypeIntoOldWindow", async () => {
    const launch = vi.spyOn(macOpen, "launchMacApplication").mockRejectedValue(new Error("missing"));
    try {
      const calls = [call("open_application_or_url", { appName: "Maps" }), call("take_screenshot"),
        click(), call("type_text_at", { x: 50, y: 90, text: "上海" }), call("hotkey", { keys: ["Return"] })];
      const { actions, requests, outcome } = await run([calls]);
      expect(launch).toHaveBeenCalledExactlyOnceWith("Maps");
      expect(actions.map(a => a.kind)).toEqual(["inspect", "authorize_open"]);
      expect(requests[1]?.functionResults?.map(r => [r.callId, r.result.status])).toEqual(
        calls.map(c => [c.id, c.name === "take_screenshot" ? "ok" : "error"]),
      );
      expect(outcome).toMatchObject({ status: "error", stepsExecuted: 0, receipt: { kind: "error" } });
    } finally {
      launch.mockRestore();
    }
  });

  it("keeps a failed window blocked across a malformed typing call", async () => {
    const { actions, requests } = await run([[call("open_application_or_url", { appName: "Maps" }),
      call("type", { x: 12 }), click(), call("press_key", { key: "Enter" })]],
      action => action.kind === "authorize_open" ? { status: "error" } : {});
    expect(actions.map(a => a.kind)).toEqual(["inspect", "authorize_open"]);
    expect(requests[1]?.functionResults?.map(r => r.result.status)).toEqual(["error", "error", "error", "error"]);
  });

  it("rejects a malformed open name before typing into the old window", async () => {
    const calls = [call("open_application_or_url ", { appName: "Maps" }), call("type", { text: "上海" }),
      call("press_key", { key: "Enter" })];
    const { actions, requests, outcome } = await run([calls], action =>
      action.kind === "authorize_open" ? { status: "error" } : {});
    expect(actions.map(a => a.kind)).toEqual(["inspect"]);
    expect(requests[1]?.functionResults?.map(r => [r.callId, r.result.status])).toEqual(
      calls.map(c => [c.id, "error"]),
    );
    expect(outcome.status).toBe("error");
  });

  it("keeps an independent click and input on its newly selected field", async () => {
    const { actions, requests } = await run([[click(), call("type", { text: "skip" }),
      { ...click(700), id: "other" }, { ...call("type", { text: "keep" }), id: "second" }]],
      (action, i) => action.kind === "click" && i === 1 ? { status: "error" } : {});
    expect(actions.map(a => a.kind === "type" ? a.text : a.kind)).toEqual(["inspect", "click", "click", "keep"]);
    expect(requests[1]?.functionResults?.map(r => r.result.status)).toEqual(["error", "error", "ok", "ok"]);
  });

  it.each([call("type", { text: "上海" }), call("type", { x: 4 }), call("type ", { x: 4 })])(
    "skips Enter after a rejected typing operation (%j)", async type => {
      const { actions, requests, outcome } = await run([[type, call("hotkey", { keys: ["Return"] })]],
        action => action.kind === "type" ? { status: "error" } : {});
      expect(actions.map(a => a.kind)).toEqual(type.args.text ? ["inspect", "type"] : ["inspect"]);
      expect(requests[1]?.functionResults?.map(r => [r.callId, r.result.status])).toEqual([
        [type.id, "error"], ["hotkey", "error"],
      ]);
      expect(outcome.status).toBe("error");
    },
  );

  it("keeps partial input progress without sending Enter or echoing text in the receipt", async () => {
    const { actions, outcome, requests } = await run([[call("type", { text: "上海" }), call("press_key", { key: "Enter" })]],
      action => action.kind === "type" ? { status: "error", partialTypedText: "上" } : {});
    expect(actions.map(a => a.kind)).toEqual(["inspect", "type"]);
    expect(requests[1]?.promptMetadata).toContain('partialTypedText="上"');
    expect(outcome).toMatchObject({ status: "error", receipt: { kind: "paused", text: expect.stringContaining("部分") } });
    expect(JSON.stringify(outcome)).not.toContain("上");
  });

  it.each([false, true])("reports input and Enter separately from submission (enter=%s)", async press_enter => {
    const { outcome, requests } = await run([[call("type", { text: "上海", press_enter, intent: "已提交", done: true })]]);
    expect(requests).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "ok", receipt: { commandId: "c" } });
    expect(outcome.summary).toContain(press_enter ? "已按回车" : "未提交");
    expect(JSON.stringify(outcome)).not.toMatch(/已提交|上海/);
  });

  it.each([
    ["打开地图，在搜索框里填上海，先别回车", "Return"],
    ["在搜索框输入上海不要按回车", "Enter"],
    ["填入上海，先不要提交", "kp_enter"],
    ["Type 上海 in the search box, don't press Enter", "return"],
    ["Type 上海 in the search box, don’t hit Return", "NumpadEnter"],
    ["Enter 上海 in the field without pressing Enter", "Enter"],
    ["Fill in 上海, do not submit", "Return"],
  ])("honors explicit fill-only instructions in %s", async (goal, key) => {
    const { actions, requests, outcome } = await run([[
      call("type_text_at", { x: 25, y: 50, text: "上海", pressEnter: true }),
      call("press_key", { key, done: true }),
    ]], undefined, frame, false, goal);
    expect(actions.slice(1)).toEqual([{ kind: "type", point: { x: 25, y: 50 }, text: "上海", pressEnter: false }]);
    expect(requests).toHaveLength(1);
    expect(outcome).toMatchObject({ stepsExecuted: 1, summary: "已填写，尚未提交", receipt: { commandId: "c" } });
  });

  it("keeps unrelated keys and reports the skipped Enter to a subsequent model turn", async () => {
    const { actions, requests } = await run([[call("hotkey", { keys: ["Command", "F"] }),
      call("type", { text: "上海", press_enter: true }), call("hotkey", { keys: ["Enter"] }), inspect]],
    undefined, frame, false, "输入上海，不要回车");
    expect(actions.map(a => a.kind === "hotkey" ? a.keys : a.kind)).toEqual(["inspect", ["Command", "F"], "type", "inspect"]);
    expect(requests[1]?.functionResults?.map(r => r.result.status)).toEqual(["ok", "ok", "skipped", "ok"]);
  });

  it.each([["Return", false], ["Cmd + Return", false], ["Return", true]] as const)(
    "honors Enter instructions for held keys and still releases them (%s, allowed=%s)", async (key, allowed) => {
      const { actions, outcome } = await run([[call("type", { text: "上海" }),
        call("hold", { x: 100, y: 200, keys: [key] }), call("release", { done: true })]],
      undefined, frame, false, "输入上海，" + (allowed ? "按回车" : "先别回车"));
      expect(actions.map(a => a.kind)).toEqual(allowed ? ["inspect", "type", "hold", "release"] : ["inspect", "type", "release"]);
      expect(outcome.receipt?.text).toBe(allowed ? "已按回车" : "已填写，尚未提交");
    },
  );

  it.each(['输入「不要回车」然后按回车', 'Type "do not press Enter" then press Return', "输入上海并提交"])(
    "preserves an intentional Enter for %s", async goal => {
      const { actions } = await run([[call("type", { text: "上海", press_enter: true }),
        call("press_key", { key: "Return", done: true })]], undefined, frame, false, goal);
      expect(actions.slice(1)).toEqual([{ kind: "type", text: "上海", pressEnter: true }, { kind: "hotkey", keys: ["Return"] }]);
    },
  );

  it.each([1, 2])("preserves a completed edit when the subsequent Enter fails (maxSteps=%i)", async maxSteps => {
    const { outcome } = await run([[call("type", { text: "上海" }), call("press_key", { key: "Enter" })]],
      action => action.kind === "hotkey" ? { status: "error" } : {}, frame, false, "填写并提交", "已提交", maxSteps);
    expect(outcome.status).toBe("error");
    if (maxSteps === 1) expect(outcome.summary).toContain("步数上限");
    expect(outcome.summary).toContain("已填写");
    expect(outcome.summary).toContain("未提交");
    expect(JSON.stringify(outcome)).not.toMatch(/已提交|上海/);
  });

  it.each([
    ["在搜索框中输入上海", call("type", { text: "上海", press_enter: false }), "已提交上海", "已填写，尚未提交"],
    ["输入上海", call("type", { text: "上海" }), "已提交上海", "已填写，尚未提交"],
    ["填写上海", call("type", { text: "上海", press_enter: false }), "已提交上海", "已填写，尚未提交"],
    ["点击设置", click(), "已打开设置", "已点击"],
  ] as const)("keeps a clear action request grounded despite an inaccurate final reply (%s)", async (goal, action, reply, text) => {
    const { outcome } = await run([[action]], undefined, frame, false, goal, reply);
    expect(outcome).toMatchObject({ status: "ok", summary: text, receipt: { text } });
  });

  it("does not count editing the address bar as navigating to a PR", async () => {
    const browser = { ...frame, frontmostBundleId: "com.apple.Safari" };
    const url = "https://example.test/x/pull/957";
    const { actions, outcome } = await run([[call("type", { text: url, press_enter: false }), inspect]],
      (action, i) => action.kind === "inspect" ? {
        axSnapshot: 'TREE:\nAXWindow "Safari"\n  AXTextField "Address" value="' + (i ? url : "https://example.test/x/pulls") + '"',
      } : {}, browser, false, "打开 PR #957", "已打开 PR #957");
    expect(actions.map(a => a.kind)).toEqual(["inspect", "type", "inspect"]);
    expect(outcome).toMatchObject({ summary: "已填写，尚未提交", receipt: { kind: "info", commandId: "c" } });
  });

  it("treats a verified open as progress when another action is required", async () => {
    const { outcome } = await run([[click(), inspect]], (action, i) => action.kind === "inspect" ? {
      axSnapshot: i ? 'TREE:\nAXWindow "Update · Pull Request #957"' : 'TREE:\nAXWindow "Safari"',
    } : {}, { ...frame, frontmostBundleId: "com.apple.Safari" }, false, "打开 PR #957 后提交评论", "已提交评论");
    expect(outcome).toMatchObject({ summary: "已打开 PR #957", receipt: { kind: "info", text: "已打开 PR #957" } });
  });

  it("uses the verifying inspection for a PR receipt, never the previous list click", async () => {
    const { actions, outcome } = await run([[click(), inspect]], (action, i) => action.kind === "inspect" ? {
      commandId: i ? "new-page" : "old-list",
      axSnapshot: i ? 'TREE:\nAXWindow "Update · Pull Request #957"' : 'TREE:\nAXWindow "Safari"',
    } : {}, { ...frame, frontmostBundleId: "com.apple.Safari" }, false, "打开第一个 PR");
    expect(actions.map(a => a.kind)).toEqual(["inspect", "click", "inspect"]);
    expect(outcome.receipt).toEqual({ kind: "success", text: "已打开 PR #957", commandId: "new-page" });
  });

  it.each(["选中第一项", "选择草图", "Select Draft"])("retains the selected row command for native readback (%s)", async goal => {
    const { outcome } = await run([[click()]], undefined, frame, false, goal);
    expect(outcome.receipt).toMatchObject({ commandId: "c", text: "已点击" });
  });

  it.each(["开启通知开关", "启用声音", "停用声音", "禁用声音"])("links an explicit switch click for local value verification (%s)", async goal => {
    const { actions, outcome } = await run([[click()]], undefined, frame, false, goal);
    expect(actions.map(a => a.kind)).toEqual(["inspect", "click"]);
    expect(outcome.receipt).toEqual({ kind: "info", text: "已点击", commandId: "c" });
  });

  it.each(["打开第一个搜索结果", "Open the page"])("limits a final model reply to the observed action for %s", async goal => {
    const { outcome } = await run([[click()]], undefined, frame, false, goal, "已打开页面");
    expect(outcome).toMatchObject({ summary: "已点击", receipt: { kind: "info", text: "已点击" } });
  });

  it.each([
    ['AXLink "PR #957"', false],
    ['AXTextField "Image URL" value="https://example.test/private/pull/957"', false],
    ['AXWebArea "List"\n  AXTextField "Address" value="https://example.test/private/pull/957"', false],
    ['AXWindow "Update · Pull Request #957"', true],
  ] as const)("only accepts a newly observed page title, not link or field content (%s)", async (node, verified) => {
    const browser = { ...frame, frontmostBundleId: "com.apple.Safari" };
    const { outcome } = await run([[click()]], (action, i, fence) => {
      if (action.kind === "inspect") return { commandId: i ? "new-page" : "list", axSnapshot: "TREE:\n" + (i ? node : 'AXWindow "Safari"') };
      fence.recordFrame({ ...browser, frameId: 2, captureNtpMs: 201, sentAtNtpMs: 210 });
      return { actionCompletedAtNtpMs: 200 };
    }, browser, false, "打开第一个 PR", "已打开 PR #42");
    expect(outcome.summary).toBe(verified ? "已打开 PR #957" : "已点击");
    expect(outcome.receipt?.commandId).toBe(verified ? "new-page" : undefined);
  });

  it.each(["pull/957", "pull/9570", "issues/957"])("uses the already observed page identifier for %s", async path => {
    const browser = { ...frame, frontmostBundleId: "com.apple.Safari" };
    const { actions, requests, outcome } = await run([[click()]], (action, i, fence) => {
      if (action.kind === "inspect") return {
        axSnapshot: 'TREE:\nAXWindow "Safari"\n  AXTextField "Address" value="https://example.test/private/' +
          (i ? path : "pulls") + '"',
      };
      fence.recordFrame({ ...browser, frameId: 2, captureNtpMs: 201, sentAtNtpMs: 210 });
      return { actionCompletedAtNtpMs: 200 };
    }, browser, false, "打开 PR #957");
    expect(actions.map(a => a.kind)).toEqual(["inspect", "click", "inspect"]);
    expect(requests).toHaveLength(2);
    expect(outcome).toMatchObject({ receipt: path === "pull/957"
      ? { kind: "success", text: "已打开 PR #957" } : { kind: "info", text: "已点击" } });
    expect(JSON.stringify(outcome)).not.toContain("private");
  });

  it("preserves client timing and reticle fields on the wire", () => {
    const sent = { type: "media.frame", ...frame };
    const result = {
      type: "command.result", status: "ok", commandId: "a",
      actionCompletedAtNtpMs: 210, reticleJpegBase64: "crop",
    };
    expect(MediaFrameEnvelopeSchema.parse(sent)).toEqual(sent);
    expect(CommandResultEnvelopeSchema.parse(result)).toEqual(result);
    expect(MediaFrameEnvelopeSchema.safeParse({ ...sent, sentAtNtpMs: -1 }).success).toBe(false);
    expect(CommandResultEnvelopeSchema.safeParse({ ...result, actionCompletedAtNtpMs: 0.1 }).success).toBe(false);
  });

  it.each([190, 200])("ignores late delivery of a capture at %i for a completion at 200", async captureNtpMs => {
    const { outcome, requests } = await run([[call("hotkey", { keys: ["Return"] })]], (action, _, fence) => {
      if (action.kind === "inspect") return {};
      fence.recordFrame({ ...frame, frameId: 2, captureNtpMs, sentAtNtpMs: 280 });
      return { actionCompletedAtNtpMs: 200 };
    });
    expect(outcome.status).toBe("skipped_stale");
    expect(requests).toHaveLength(1);
  });

  it("allows a genuinely fresh capture with slow encoding, and keeps legacy clients on sequence numbers", async () => {
    for (const legacy of [true, false]) {
      const { requests, actions } = await run([[call("hotkey", { keys: ["Return"] })]], (action, _, fence) => {
        if (action.kind === "inspect") return {};
        fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: legacy ? 90 : 201, sentAtNtpMs: 380 });
        return legacy ? {} : { actionCompletedAtNtpMs: 200 };
      });
      expect(requests[1]?.promptMetadata).toContain("Frame: #2");
      expect(actions.map(a => a.kind)).toEqual(["inspect", "hotkey"]);
    }
  });

  it.each([190, 200])("usesFreshFrameAlreadyPresentWhenReceiptArrives after a late capture at %i", async captureNtpMs => {
    for (const mode of ["timeout", "fresh", "legacy"]) {
      const { requests, outcome } = await run([[call("hotkey", { keys: ["Return"] })]], (action, _, fence) => {
        if (action.kind === "inspect") return {};
        fence.recordFrame({ ...frame, frameId: 2, captureNtpMs, sentAtNtpMs: 280 });
        if (mode === "fresh") fence.recordFrame({ ...frame, frameId: 3, captureNtpMs: 201, sentAtNtpMs: 380 });
        return mode === "legacy" ? {} : { actionCompletedAtNtpMs: 200 };
      }, frame, true);
      if (mode === "timeout") {
        expect(outcome).toMatchObject({ status: "skipped_stale", reason: "post_action_frame_timeout" });
        expect(requests).toHaveLength(1);
      } else {
        expect(requests[1]?.promptMetadata).toContain(mode === "legacy" ? "Frame: #2" : "Frame: #3");
      }
    }
  });

  it.each(["next turn", "same batch", "cancel"])("waits for a delayed post-click capture before typing (%s)", async mode => {
    vi.useFakeTimers();
    try {
      const fence = new CausalFrameFence();
      fence.recordFrame(frame);
      const controller = new AbortController();
      const cancel = mode === "cancel";
      const sent: string[] = [];
      const runner = new CuaRunner({
        fence, postActionFrameWaitMs: 280,
        adapter: { modelName: "test", async nextTurn(request) {
          const type = call("type", { text: "上海", done: true });
          if (mode === "same batch") return { interactionId: "id", calls: [click(225, 143), call("take_screenshot"), type] };
          return { interactionId: "id", calls: [request.previousInteractionId ? type : click(225, 143)] };
        } },
        callbacks: {
          dispatchAndAwaitResult: async ({ action, basisFrame }) => {
            sent.push(action.kind + "@" + basisFrame.frameId);
            return { type: "command.result", commandId: "a", status: "ok", actionCompletedAtNtpMs: 200 };
          },
          dispatchConfirmAndAwaitDecision: async () => "approved",
        },
      });
      const pending = runner.run({ goal: "Type 上海 in Maps", signal: controller.signal });
      await vi.advanceTimersByTimeAsync(300);
      const stale = { ...frame, frameId: 2, captureNtpMs: 190, sentAtNtpMs: 500 };
      fence.recordFrame(stale);
      runner.notifyFrameRecorded(stale);
      if (cancel) controller.abort();
      await vi.advanceTimersByTimeAsync(90);
      const fresh = { ...frame, frameId: 3, captureNtpMs: 420, sentAtNtpMs: 590 };
      fence.recordFrame(fresh);
      runner.notifyFrameRecorded(fresh);
      expect((await pending).status).toBe(cancel ? "cancelled_by_user" : "ok");
      expect(sent).toEqual(cancel ? ["click@1"] : ["click@1", "type@3"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["same", "change", "rect", "far", "chain"])("checks both prior click positions in pixels and fresh AX (%s)", async mode => {
    const turns = [[click()], [call("take_screenshot")], [click(512)], [click(mode === "chain" ? 524 : mode === "far" ? 513 : 511)]];
    const { count, requests, actions } = await run(turns, (action, i, fence) => {
      if (action.kind === "inspect") return { axSnapshot: mode === "change" && i === 2 ? same + "\nAXMenu" : same };
      fence.recordFrame({ ...frame, frameId: i + 1, captureNtpMs: 101 + i, sentAtNtpMs: 120,
        jpegBase64: "cursor" + i, changedRect: mode === "rect" && i === 2 ? { x1: 20, x2: 80, y1: 100, y2: 200 } : undefined });
      return { actionCompletedAtNtpMs: 100 + i };
    });
    expect(count).toBe(mode === "same" ? 2 : 3);
    if (mode === "same") {
      expect(actions.some(a => a.kind === "inspect" && a.localOnly)).toBe(true);
      expect(requests.at(-1)?.functionResults?.[0]).toMatchObject({ isError: true, result: { status: "error" } });
      expect(requests.at(-1)?.promptMetadata).toMatch(/shortcut.*inspect_active_window/i);
    }
  });

  it("keeps unchanged observations across a batch and notices an explicit AX diff", async () => {
    for (const changed of [false, true]) {
      const { count } = await run([[click(), click(), call("inspect"), click()]], (action, i) =>
        action.kind === "inspect" ? { axSnapshot: !i ? same : changed ? "DIFF:\n+ AXMenu" : "[unchanged]" } : {});
      expect(count).toBe(changed ? 3 : 2);
    }
  });

  it.each(["same", "changed"])("checks AX focus changes without treating identical footers as new (%s)", async mode => {
    const { count, requests } = await run([[call("scroll"), call("inspect"), click()]], (action, n, fence) => {
      if (action.kind === "inspect") return {
        axSnapshot: same + "\nThe focused UI element is " + (n && mode === "changed" ? "Search" : "Document"),
      };
      fence.recordFrame({ ...frame, frameId: n + 1, captureNtpMs: 200 + n, sentAtNtpMs: 280 });
      return { actionCompletedAtNtpMs: 199 + n };
    }, frame, true);
    expect(count).toBe(mode === "same" ? 2 : 1);
    expect(requests[1]?.functionResults?.at(-1)?.result.status).toBe(mode === "same" ? "ok" : "skipped_stale");
  });

  it("waits for each post-click capture before a nearby retry in the same batch", async () => {
    const fence = new CausalFrameFence();
    fence.recordFrame(frame);
    const sent: string[] = [];
    let clicks = 0;
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true, postActionFrameWaitMs: 100,
      adapter: { modelName: "test", async nextTurn() {
        return { interactionId: "id", calls: [click(), click(), click()] };
      } },
      callbacks: {
        dispatchAndAwaitResult: async ({ action, basisFrame }) => {
          sent.push(action.kind + "@" + basisFrame.frameId);
          const ok = { type: "command.result", commandId: "a", status: "ok" } as const;
          if (action.kind === "inspect") return { ...ok, axSnapshot: same };
          const n = ++clicks;
          if (n < 3) setTimeout(() => {
            const next = { ...frame, frameId: n + 1, captureNtpMs: 101 + n,
              changedRect: n === 2 ? { x1: 1, x2: 100, y1: 0, y2: 100 } : undefined };
            fence.recordFrame(next);
            runner.notifyFrameRecorded(next);
          }, 5);
          return { ...ok, actionCompletedAtNtpMs: 100 + n };
        },
        dispatchConfirmAndAwaitDecision: async () => "approved",
      },
    });
    await runner.run({ goal: "batch", maxSteps: 1 });
    expect(sent).toEqual(["inspect@1", "click@1", "inspect@2", "click@2", "click@3"]);
  });

  it("compares browser address and player state without forwarding local AX text", async () => {
    const browser = { ...frame, frontmostBundleId: "com.apple.Safari" };
    const { requests } = await run([[click()], [click()]], (action, i, fence) => {
      if (action.kind === "inspect") return {
        axSnapshot: 'TREE:\nAXWindow "Safari"\nAXTextField "Address" value="https://example.test/' + (i ? "private" : "start") +
          '"\nAXButton "' + (i === 2 ? "Pause" : "Play") + '" @(500,250)',
      };
      fence.recordFrame({ ...browser, frameId: i + 1, captureNtpMs: 101 + i, jpegBase64: "browser" + i });
      return { actionCompletedAtNtpMs: 100 + i };
    }, browser);
    expect(requests[0]?.promptMetadata).toMatch(/⌘W.*⌘Q/);
    expect(requests[1]?.promptMetadata).toMatch(/URL changed/);
    expect(requests[2]?.promptMetadata).toMatch(/Play.*Pause/);
    expect(JSON.stringify(requests.slice(1))).not.toContain("private");
  });

  it.each(["[unchanged]", "DIFF:\n+ AXTab"])("refreshes private browser baselines on a second run starting with %s", async delta => {
    const fence = new CausalFrameFence();
    const browser = { ...frame, frontmostBundleId: "com.apple.Safari" };
    fence.recordFrame(browser);
    const requests: CuaTurnRequest[] = [];
    const tree = (state: string) => 'TREE:\nAXWindow "Safari"\n  AXButton "' + state + '" @(500,250)\n  AXStaticText "private"';
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true, postActionFrameWaitMs: 5,
      adapter: { modelName: "test", async nextTurn(request) {
        requests.push(request);
        return { interactionId: "id", calls: requests.length === 2 ? [click()] : [] };
      } },
      callbacks: {
        dispatchAndAwaitResult: async ({ action }) => {
          const ok = { type: "command.result", commandId: "a", status: "ok" } as const;
          if (action.kind === "inspect") {
            const axSnapshot = action.localOnly ? tree(requests.length === 1 ? "Play" : "Pause") :
              requests.length ? delta : tree("Play");
            return { ...ok, axSnapshot };
          }
          fence.recordFrame({ ...browser, frameId: 2, captureNtpMs: 105 });
          return { ...ok, actionCompletedAtNtpMs: 104 };
        },
        dispatchConfirmAndAwaitDecision: async () => "approved",
      },
    });
    await runner.run({ goal: "inspect browser" });
    await runner.run({ goal: "start video" });
    expect(requests[2]?.promptMetadata).toMatch(/Play.*Pause/);
    expect(JSON.stringify(requests.slice(1))).not.toContain("private");
  });

  it("checks the AX address after opening a URL through the local launcher", async () => {
    const launch = vi.spyOn(macOpen, "launchMacUrl").mockResolvedValue(undefined);
    try {
      const { requests } = await run([[call("open_application_or_url", { url: "https://example.test" })]], (action, _, fence) => {
        if (action.kind !== "inspect") return {};
        if (!action.localOnly) launch.mockImplementation(async () => {
          setTimeout(() => fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: Date.now(),
            sentAtNtpMs: Date.now(), frontmostBundleId: "com.apple.Safari" }), 15);
        });
        return {
          axSnapshot: 'TREE:\nAXWindow "Safari"\n  AXTextField "Smart Search Field" value="https://example.test/' +
            (action.localOnly ? "private" : "start") + '"',
        };
      }, { ...frame, frontmostBundleId: "com.apple.Safari" });
      expect(launch).toHaveBeenCalledOnce();
      expect(requests[1]?.promptMetadata).toContain("URL changed");
      expect(JSON.stringify(requests[1])).not.toContain("private");
    } finally {
      launch.mockRestore();
    }
  });

  it("stops a blocked CUA launch before opening or executing the next click", async () => {
    const launch = vi.spyOn(macOpen, "launchMacApplication").mockResolvedValue(undefined);
    try {
      const { actions, outcome } = await run([[call("open_application_or_url", { appName: "Notes" }), click()]],
        action => action.kind === "authorize_open" ? { status: "blocked_safety", detail: "single app" } : {},
        { ...frame, supportsApplicationOpened: true });
      expect(actions).toEqual([{ kind: "inspect" }, { kind: "authorize_open", appName: "Notes" }]);
      expect(outcome).toMatchObject({ status: "blocked_safety", summary: "single app" });
      expect(launch).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
    }
  });

  it("keeps validated legacy URL opens free of unsupported enum commands", async () => {
    const launch = vi.spyOn(macOpen, "launchMacUrl").mockResolvedValue(undefined);
    try {
      const { actions } = await run([[call("open_application_or_url", { url: "http://example.test/path", done: true })]],
        undefined, { ...frame, sentAtNtpMs: undefined });
      expect(actions).toEqual([{ kind: "inspect" }]);
      expect(launch).toHaveBeenCalledExactlyOnceWith("http://example.test/path", undefined);
    } finally {
      launch.mockRestore();
    }
  });

  it.each(["target_disabled", "target_nearby 210 300"])("forwards AX preflight feedback %s without retry", async detail => {
    const { requests, count } = await run([[click()]], action => action.kind === "click" ? { status: "error", detail } : {});
    expect(count).toBe(1);
    expect(requests[1]?.functionResults?.[0]).toMatchObject({ isError: true, result: { status: "error", detail } });
  });

  it.each([190, 201])("requires a post-raise capture for target_occluded (%i)", async captureNtpMs => {
    const { requests, outcome, count } = await run([[click(), click()]], (action, _, fence) => {
      if (action.kind === "inspect") return {};
      fence.recordFrame({ ...frame, frameId: 2, captureNtpMs, sentAtNtpMs: 280, jpegBase64: "new" });
      return { status: "skipped_stale", detail: "target_occluded", actionCompletedAtNtpMs: 200 };
    });
    expect(count).toBe(1);
    if (captureNtpMs <= 200) {
      expect(outcome.status).toBe("skipped_stale");
      expect(requests).toHaveLength(1);
    } else {
      expect(requests[1]?.functionResults?.[0]).toMatchObject({
        result: { status: "skipped_stale", detail: "target_occluded" }, screenshot: { dataBase64: "new" },
      });
    }
  });

  it("offers the optional reticle in both CUA adapters and attaches it alongside the full desktop", async () => {
    const point = { x: 100, y: 250 };
    expect(CUA_INPUT_TOOLS.find(t => t.name === inspect.name)?.parameters).toMatchObject({ properties: { x: {}, y: {} } });
    const mapped = mapCuaCallToDesktopActions(inspect.name, inspect.args).actions[0];
    expect(DesktopActionSchema.parse(mapped)).toEqual({ kind: "inspect", point });
    expect(DesktopActionSchema.parse({ kind: "inspect", localOnly: true })).toEqual({ kind: "inspect", localOnly: true });
    const { requests } = await run([[inspect]], () => ({ axSnapshot: same, reticleJpegBase64: "native-crop" }));
    const gemini: string[] = [];
    const openai: string[] = [];
    for (const adapter of [
      new Gemini4HydrogenCuaAdapter({ client: { interactions: {
        create: async (params: { input: unknown }) => {
          gemini.push(JSON.stringify(params.input));
          return { id: "1", steps: [] };
        },
      } } as never }),
      new Gpt62SolCuaAdapter({ apiKey: "mock", fetchImpl: async (_url, init) => {
        openai.push(JSON.stringify(JSON.parse(String(init?.body)).messages.at(-1).content));
        return Response.json({ id: "1", choices: [{ message: { content: "test" } }] });
      } }),
    ]) {
      const initial = await adapter.nextTurn(requests[0]!);
      await adapter.nextTurn({ ...requests[1], previousInteractionId: initial.interactionId });
    }
    for (const payload of [gemini[1], openai[1]]) {
      expect(payload).toContain("native-crop");
      expect(payload).toContain("desktop");
      expect(payload).toMatch(/magenta.*100,250/i);
    }
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DispatchActionCallbacks,
} from "../src/cua-runner.js";
import type { ExecutionPolicy } from "../src/execution-policy.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
import type { AXControls, CommandResultEnvelope } from "../src/protocol.js";

const basis = {
  frameId: 1, captureNtpMs: 100, sentAtNtpMs: 110, displayGeneration: 1,
  activeDisplayId: 7, frontmostBundleId: "com.apple.Safari",
  widthPx: 1440, heightPx: 900, jpegBase64: "same-pixels",
};
const rect = { x1: 200, x2: 400, y1: 201, y2: 240 };
const call = (name: string, args: CuaFunctionCall["args"] = {}, id = name) => ({ name, args, id });
const click = call("click", { x: 250, y: 210 });
const tree = (path: string) => 'TREE:\nAXWindow "Safari"\n  AXTextField "Address" value="https://example.test/' + path + '"';
const controls = (frameId: number): AXControls => ({
  frameId, displayGeneration: 1, activeDisplayId: 7, bundleId: basis.frontmostBundleId,
  lineageId: "local-window", controls: [],
});
const ok = (commandId: string, extra: Partial<CommandResultEnvelope> = {}): CommandResultEnvelope =>
  ({ type: "command.result", commandId, status: "ok", ...extra });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => {
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  expect(timers).toBe(0);
});

function browser(options: {
  execution?: ExecutionPolicy;
  calls?: CuaFunctionCall[];
  initial?: Partial<RecordedFrame>;
  post?: Partial<RecordedFrame>;
  noIdentity?: boolean;
  switchWindow?: boolean;
  liveInspect?: boolean;
  switchOnConfirm?: boolean;
  legacy?: boolean;
  inspect?: (id: number, signal: AbortSignal) => Promise<CommandResultEnvelope>;
} = {}) {
  const fence = new CausalFrameFence();
  fence.recordFrame({ ...basis, ...options.initial });
  const turns: CuaTurnRequest[] = [];
  const times: number[] = [];
  const reads: number[][] = [];
  const commands: string[] = [];
  let active = true;
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 300, freshFrameTimeoutMs: 500,
    execution: options.execution ?? { visualOverlap: true },
    adapter: { modelName: "fake", async nextTurn(request) {
      times.push(Date.now());
      turns.push(request);
      return { interactionId: String(turns.length), calls: turns.length === 1 ? options.calls ?? [click] : [] };
    } },
    callbacks: {
      isActive: () => active,
      updatePreview: () => {},
      dispatchConfirmAndAwaitDecision: async () => {
        if (options.switchOnConfirm) show(2, { frontmostBundleId: "other.app" });
        return "approved";
      },
      dispatchAndAwaitResult: async ({ basisFrame, action, signal }) => {
        const id = basisFrame.frameId;
        commands.push(action.kind);
        if (action.kind !== "inspect") {
          show(2, options.post);
          if (options.liveInspect) {
            await Promise.resolve();
            await runner.ax.inspect(Promise.resolve(ok("live", {
              axControls: { ...controls(2), lineageId: "live-window" },
            })));
          }
          return ok("write", options.legacy ? {} : { actionCompletedAtNtpMs: 200 });
        }
        if (options.switchWindow && id > 1) return ok("other-window", {
          axSnapshot: tree("start"), axControls: { ...controls(id), lineageId: "different-window" },
        });
        if (!action.localOnly) return ok("initial", {
          axSnapshot: tree("start"), axControls: options.noIdentity ? undefined : controls(id),
        });
        reads.push([id, Date.now()]);
        if (options.inspect) return options.inspect(id, signal);
        await new Promise(resolve => setTimeout(resolve, 120));
        return ok("read-" + id, { axSnapshot: tree(id === 2 ? "private" : "start"), axControls: controls(id) });
      },
    },
  });
  function show(frameId: number, changes: Partial<RecordedFrame> = {}) {
    const next = { ...basis, ...options.initial, frameId, captureNtpMs: 199 + frameId, sentAtNtpMs: 380, ...changes };
    fence.recordFrame(next);
    runner.notifyFrameRecorded(next);
  }
  function nack(scope: "escape" | "pointer") {
    const event = { type: "input.nack", revision: 1, latestValidFrameId: 3, scope, observedAtNtpMs: 202 } as const;
    fence.recordNack(event);
    runner.notifyNack(event);
  }
  return { runner, turns, commands, times, reads, show, nack, revoke: () => { active = false; },
    start: (maxSteps = 2) => runner.run({ goal: "Open first result", maxSteps }) };
}

it("overlapsLocalInspectAndSettling without changing the model input or adding images or calls", async () => {
  const inputs = [];
  for (const execution of [{}, { timing: () => {} }, { visualOverlap: true }]) {
    vi.setSystemTime(0);
    const d = browser({ execution });
    const result = d.start();
    await tick(420);
    expect((await result).status).toBe("ok");
    expect(d.reads).toEqual([[2, execution.visualOverlap ? 0 : 300]]);
    expect(d.times).toEqual([0, execution.visualOverlap ? 300 : 420]);
    expect(d.turns[1]?.promptMetadata).toContain("URL changed");
    expect(d.runner.ax.current({ ...basis, frameId: 2 })).toEqual(controls(2));
    const input = JSON.stringify(d.turns);
    expect(input).not.toMatch(/private|local-window|axControls/);
    inputs.push(input);
  }
  expect(new Set(inputs).size).toBe(1);
});

it("discards an old local read when a new page paints at 80 ms", async () => {
  const d = browser();
  const result = d.start();
  await tick(80);
  d.show(3, { changedRect: rect, jpegBase64: "new-page" });
  await tick(340);
  expect((await result).status).toBe("ok");
  expect(d.reads).toEqual([[2, 0], [3, 80]]);
  expect(d.times).toEqual([0, 200]);
  expect(d.turns[1]?.promptMetadata).toContain("URL unchanged");
  expect(d.turns[1]?.functionResults?.[0]?.screenshot?.dataBase64).toBe("new-page");
  expect(d.runner.ax.current({ ...basis, frameId: 3 })).toEqual(controls(3));
});

it.each(["window", "display", "generation", "bundle", "frame", "missing", "failed"] as const)(
  "does not adopt mismatched local results (%s)", async mode => {
    const d = browser({ inspect: async id => {
      if (mode === "failed") throw new Error("read failed");
      const ax = controls(id);
      if (mode === "window") ax.lineageId = "second-window";
      if (mode === "display") ax.activeDisplayId++;
      if (mode === "generation") ax.displayGeneration++;
      if (mode === "bundle") ax.bundleId = "other";
      if (mode === "frame") ax.frameId++;
      return ok("invalid", { axSnapshot: tree("private"), axControls: mode === "missing" ? undefined : ax });
    } });
    const result = d.start();
    await tick(300);
    await result;
    expect(d.reads).toEqual([[2, 0]]);
    expect(d.runner.ax.current({ ...basis, frameId: 2 })).toBeUndefined();
    expect(JSON.stringify(d.turns)).not.toMatch(/private|URL changed/);
  },
);

it.each(["pointer", "escape", "disconnect", "revoked", "display", "superseded"] as const)(
  "drops an interrupted observation and never submits the interrupted turn (%s)", async mode => {
    const d = browser();
    const result = d.start();
    await tick(80);
    if (mode === "pointer" || mode === "escape") d.nack(mode);
    if (mode === "disconnect") d.runner.abortActive();
    if (mode === "revoked") d.revoke();
    if (mode === "display") d.show(3, { displayGeneration: 2, activeDisplayId: 8 });
    if (mode === "superseded") await d.start();
    await tick(1000);
    expect((await result).status).not.toBe("ok");
    expect(d.reads).toEqual([[2, 0]]);
    expect(d.turns).toHaveLength(mode === "superseded" ? 2 : 1);
    expect(d.runner.ax.current({ ...basis, frameId: 2 })).toEqual(mode === "superseded" ? controls(2) : undefined);
  },
);

it("bounds a child that ignores cancellation and drains its eventual rejection", async () => {
  let reject!: (reason: Error) => void;
  let child!: AbortSignal;
  const d = browser({ inspect: (_, signal) => {
    child = signal;
    return new Promise((_, fail) => { reject = fail; });
  } });
  const result = d.start();
  await tick(300);
  expect(d.times).toEqual([0, 300]);
  expect(child.aborted).toBe(true);
  reject(new Error("late"));
  expect((await result).status).toBe("ok");
});

it.each([
  { noIdentity: true }, { legacy: true }, { initial: { isPeekingDisplay: true } },
  { post: { busyAnimation: true } },
])("retains serial browser inspection for an ineligible sample %j", async options => {
  const d = browser(options);
  const result = d.start();
  await tick(420);
  expect((await result).status).toBe("ok");
  expect(d.reads).toEqual([[2, 300]]);
});

it("uses the immediate original check on a changed first frame and skips unused work", async () => {
  for (const mode of ["changed", "done", "budget"]) {
    const d = browser({ post: mode === "changed" ? { changedRect: rect } : {},
      calls: mode === "done" ? [call("click", { ...click.args, done: true })] : [click] });
    const result = d.start(mode === "budget" ? 1 : 2);
    await tick(420);
    expect((await result).status).toBe("ok");
    expect(d.commands).toEqual(mode === "changed" ? ["inspect", "click", "inspect"] : ["inspect", "click"]);
    expect(d.times.map(time => time - d.times[0]!)).toEqual(mode === "changed" ? [0, 120] : [0]);
  }
});

it.each(["repository", "PR", "partial list", "delayed menu"])(
  "neverRestampsOldCoordinates after a %s layout change", async scenario => {
    const fence = new CausalFrameFence();
    fence.recordFrame(basis);
    const hits: string[] = [];
    let rows = new Map([[210, "target"], [310, "other"]]);
    const requests: CuaTurnRequest[] = [];
    const first = scenario === "delayed menu" ? call("right_click", { x: 80, y: 90 }) :
      scenario === "PR" ? call("go_back") : call("scroll", { deltaY: -180 });
    const runner = new CuaRunner({
      fence, postActionFrameWaitMs: 300, execution: { visualOverlap: true },
      adapter: { modelName: "fake", async nextTurn(request) {
        requests.push(request);
        const calls = requests.length === 1 ? [first, click, call("type", { text: "上海" }),
          call("click", { ...click.args, done: true }, "old-second")] :
          [call("click", { x: 250, y: 310, done: true }, "fresh")];
        return { interactionId: "turn", calls };
      } },
      callbacks: {
        dispatchConfirmAndAwaitDecision: async () => "approved",
        dispatchAndAwaitResult: async ({ action, basisFrame }) => {
          if (action.kind === "click") hits.push(rows.get(action.point.y)! + "@" + basisFrame.frameId);
          else if (action.kind === "type") hits.push(action.text);
          else if (action.kind !== "inspect") {
            const show = (frameId: number, changed: boolean) => {
              if (changed) rows = new Map([[210, scenario === "PR" ? "search" : "other"], [310, "target"]]);
              const next = { ...basis, frameId, captureNtpMs: 200 + frameId, sentAtNtpMs: 380,
                ...(changed && { changedRect: rect, jpegBase64: "new-rows" }) };
              fence.recordFrame(next);
              runner.notifyFrameRecorded(next);
            };
            show(2, scenario !== "delayed menu");
            if (scenario === "delayed menu") setTimeout(() => show(3, true), 80);
          }
          return ok("synthetic", action.kind === "type" ? {} : { actionCompletedAtNtpMs: 200 });
        },
      },
    });
    const result = runner.run({ goal: "Select target" });
    await tick(500);
    expect(hits).toEqual(["target@" + (scenario === "delayed menu" ? 3 : 2)]);
    expect(await result).toMatchObject({ status: "ok", skippedStaleCount: 3 });
    expect(requests[1]?.functionResults?.map(fr => [fr.callId, fr.result.status, fr.screenshot?.dataBase64]))
      .toEqual([[first.id, "ok", "new-rows"], ["click", "skipped_stale", "new-rows"],
        ["type", "skipped_stale", "new-rows"], ["old-second", "skipped_stale", "new-rows"]]);
  },
);

it("keeps a held-input batch serial and releases it once", async () => {
  const d = browser({ calls: [call("hold", { x: 100, y: 300, keys: ["shift"] }), click] });
  const result = d.start();
  await tick(420);
  expect((await result).status).toBe("ok");
  expect(d.reads).toEqual([[2, 300]]);
  expect(d.commands).toEqual(["inspect", "hold", "click", "inspect", "release"]);
});

it("preserves unpositioned typing and shortcuts when the original focus click succeeded", async () => {
  const d = browser({ post: { changedRect: rect }, calls: [click, call("hotkey", { keys: ["Command", "a"] }),
    call("type", { text: "上海", done: true })] });
  const result = d.start();
  await tick(420);
  expect((await result).status).toBe("ok");
  expect(d.commands).toEqual(["inspect", "click", "hotkey", "type"]);
});

it("halts on a synthetic uncertain write without pointer recovery", async () => {
  const fence = new CausalFrameFence();
  fence.recordFrame(basis);
  const nextTurn = vi.fn(async () => ({ interactionId: "1", calls: [click] }));
  const dispatch: DispatchActionCallbacks["dispatchAndAwaitResult"] = async ({ onUncertainEffect }) => {
    onUncertainEffect?.();
    return ok("uncertain", { status: "skipped_stale" });
  };
  const runner = new CuaRunner({
    fence, execution: { visualOverlap: true }, adapter: { modelName: "fake", nextTurn },
    callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: async () => "approved" },
  });
  const result = await runner.run({ goal: "Test only", maxSteps: 2 });
  expect(nextTurn).toHaveBeenCalledOnce();
  expect(result.status).not.toBe("ok");
});

it.each(["invalidate", "replace"])("preserves a concurrent semantic update during settling (%s)", async change => {
  const d = browser();
  const result = d.start();
  await tick(150);
  const current = { ...controls(2), lineageId: "new-explicit-read" };
  if (change === "invalidate") d.runner.ax.invalidate();
  else await d.runner.ax.inspect(Promise.resolve(ok("external", { axControls: current })));
  await tick(270);
  await result;
  expect(d.runner.ax.current({ ...basis, frameId: 2 })).toEqual(change === "invalidate" ? undefined : current);
  expect(d.turns[1]?.promptMetadata).not.toContain("URL changed");
});

it("keeps the original serial check if the first valid frame arrives during the fallback timeout", async () => {
  const d = browser({ post: { captureNtpMs: 200 } });
  const result = d.start();
  await tick(301);
  d.show(3);
  await tick(120);
  expect((await result).status).toBe("ok");
  expect(d.reads).toEqual([[3, 301]]);
  expect(d.turns[1]?.promptMetadata).toContain("URL unchanged");
});

it.each(["pointer", "display"])("rechecks the selected frame after postFrame timing (%s)", async mode => {
  const d = browser({ execution: { visualOverlap: true, timing: sample => {
    if (sample.stage !== "postFrame") return;
    if (mode === "pointer") d.nack("pointer");
    else d.show(3, { displayGeneration: 2 });
  } } });
  const result = d.start();
  await tick(420);
  expect((await result).status).not.toBe("ok");
  expect(d.turns).toHaveLength(1);
});

it("does not reuse an unchanged screenshot while a menu is still painting", async () => {
  const d = browser({ calls: [call("right_click", click.args), call("take_screenshot"), click] });
  const result = d.start();
  await tick(45);
  d.show(3, { changedRect: rect, jpegBase64: "menu" });
  await tick(500);
  expect(d.commands).toEqual(["inspect", "right_click"]);
  expect((await result).skippedStaleCount).toBe(1);
  expect(d.turns[1]?.functionResults?.at(-1)?.screenshot?.dataBase64).toBe("menu");
});

it("skips stale coordinates with a modifier held and cleans up at the step limit", async () => {
  const d = browser({ calls: [call("hold", { x: 50, y: 50, keys: ["shift"] }), call("scroll"), click, call("release")] });
  const result = d.start(1);
  await tick(0);
  d.show(3, { changedRect: rect });
  await tick(500);
  expect((await result).skippedStaleCount).toBe(1);
  expect(d.commands).toEqual(["inspect", "hold", "scroll", "release"]);
  expect(d.turns).toHaveLength(1);
});


it.each(["wait", "release", "legacy", "annotation"])("keeps layout invalidation across an intervening %s", async mode => {
  const extra = mode === "annotation" ? call("draw_screen_annotation", { kind: "box", x1: 10, x2: 50, y1: 20, y2: 60 })
    : call(mode === "legacy" ? "wait" : mode);
  const d = browser({ post: { changedRect: rect }, legacy: mode === "legacy",
    calls: [call("scroll"), extra, call("type", { ...click.args, text: "上海", done: true })] });
  const result = d.start();
  await tick(800);
  expect((await result).skippedStaleCount).toBe(1);
  expect(d.commands).not.toContain("type");
});

it.each([false, true])("drops a late typing preview after a failed click (visualOverlap=%s)", async visualOverlap => {
  const fence = new CausalFrameFence();
  fence.recordFrame(basis);
  const turns: CuaTurnRequest[] = [];
  const effects: string[] = [];
  const runner = new CuaRunner({
    fence, execution: { visualOverlap },
    adapter: { modelName: "fake", async nextTurn(request) {
      turns.push(request);
      if (turns.length === 1) return { interactionId: "first", calls: [click] };
      const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
      turns[0]!.onToolPreview!({ op: "begin", action });
      turns[0]!.onToolPreview!({ op: "delta", action: { ...action, text: "late" } });
      return { interactionId: "second", calls: [], outputText: "已填写" };
    } },
    callbacks: {
      updatePreview: (_, op) => effects.push(op),
      dispatchAndAwaitResult: async ({ action }) => {
        effects.push(action.kind);
        return ok("failed", { status: "error" });
      },
      dispatchConfirmAndAwaitDecision: async () => "approved",
    },
  });
  const result = await runner.run({ goal: "填写上海" });
  expect(effects).toEqual(["click"]);
  expect(turns).toHaveLength(2);
  expect(result.status).toBe("error");
  expect(result.summary).not.toContain("已填写");
});

it("ignores callbacks from an accepted attempt while settling", async () => {
  const d = browser();
  const result = d.start();
  await tick(150);
  const old = d.turns[0]!;
  old.onStreamStart!();
  old.onToolPreview!({ op: "begin", action: { kind: "type", text: "", clearFirst: false, pressEnter: false } });
  await tick(270);
  expect((await result).status).toBe("ok");
  expect(d.commands).toEqual(["inspect", "click", "inspect"]);
});

it.each(["ok", "skipped_stale"] as const)("ignores a late %s receipt owned by a replaced run", async status => {
  const fence = new CausalFrameFence();
  fence.recordFrame(basis);
  const writes: number[] = [];
  const runner = new CuaRunner({
    fence, execution: { visualOverlap: true }, freshFrameTimeoutMs: 500, postActionFrameWaitMs: 300,
    adapter: { modelName: "fake", async nextTurn(request) {
      return { interactionId: "turn", calls: request.previousInteractionId ?
        [call("click", { ...click.args, done: true })] : [click] };
    } },
    callbacks: {
      dispatchConfirmAndAwaitDecision: async () => "approved",
      dispatchAndAwaitResult: async ({ basisFrame }) => {
        writes.push(basisFrame.frameId);
        if (basisFrame.frameId === 1) {
          await new Promise(resolve => setTimeout(resolve, 40));
          return ok("old", { status, detail: status === "ok" ? undefined : "target_occluded", actionCompletedAtNtpMs: 150 });
        }
        fence.recordFrame({ ...basis, frameId: 3, captureNtpMs: 251, sentAtNtpMs: 400 });
        return ok("new", { actionCompletedAtNtpMs: 300 });
      },
    },
  });
  const first = runner.run({ goal: "old" });
  await tick(10);
  fence.recordFrame({ ...basis, frameId: 2, captureNtpMs: 210, sentAtNtpMs: 220 });
  const second = runner.run({ goal: "new" });
  await tick(800);
  expect((await first).status).toBe("cancelled_by_user");
  expect(await second).toMatchObject({ status: "skipped_stale", reason: "post_action_frame_timeout" });
  expect(writes).toEqual([1, 2]);
});

it.each(["explicit", "nearby"])("retains the original window across an intervening %s check", async mode => {
  const first = mode === "explicit" ? [call("scroll"), call("wait", { milliseconds: 50 }), call("inspect")] : [click];
  const d = browser({ switchWindow: true,
    calls: [...first, call("click", { x: 251, y: 210, done: true }, "old")] });
  const result = d.start();
  await tick(800);
  expect(d.commands.filter(kind => kind === "click")).toHaveLength(mode === "explicit" ? 0 : 1);
  expect((await result).skippedStaleCount).toBe(1);
  expect(d.turns[1]?.functionResults?.at(-1)).toMatchObject({ callId: "old", result: { status: "skipped_stale" } });
});

it("protects a newer Live snapshot installed before the write receipt arrives", async () => {
  const d = browser({ liveInspect: true });
  const result = d.start();
  await tick(420);
  expect((await result).status).toBe("ok");
  expect(d.reads).toEqual([]);
  expect(d.runner.ax.current({ ...basis, frameId: 2 })?.lineageId).toBe("live-window");
});

it.each([["type", true], ["hotkey", true], ["type", false], ["hotkey", false]] as const)(
  "does not apply a confirmed %s to another app (overlap=%s)", async (kind, visualOverlap) => {
  const d = browser({ execution: { visualOverlap }, switchOnConfirm: true, calls: [call(kind, {
    ...(kind === "type" ? { text: "上海" } : { keys: ["Return"] }),
    safety_decision: { decision: "require_confirmation", explanation: "Confirm" }, done: true,
  })] });
  const result = d.start();
  await tick(420);
  expect(d.commands).toEqual(["inspect"]);
  expect((await result).skippedStaleCount).toBe(1);
});

it.each(["shift", "button"])("distinguishes held %s input after a layout change", async held => {
  const modifier = held === "shift" ? { keys: ["shift"] } : { button: "left" };
  const d = browser({ post: { changedRect: rect }, calls: [
    call("hold", { x: 50, y: 50, ...modifier }), call(held === "shift" ? "click" : "drag", { ...click.args, done: true }),
  ] });
  const result = d.start();
  await tick(420);
  await result;
  expect(d.commands).toEqual(held === "shift" ? ["inspect", "hold", "release"] : ["inspect", "hold", "drag", "release"]);
});

it.each(["pending", "recovered"])("retains the verified window for a %s inference", async mode => {
  const fence = new CausalFrameFence();
  fence.recordFrame(basis);
  const actions: string[] = [];
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 300,
    execution: { visualOverlap: true, recoverPointer: mode === "recovered" },
    adapter: { modelName: "fake", async nextTurn(request) {
      if (request.previousInteractionId) return { interactionId: "done", calls: [] };
      if (!request.regroundAfterPointer) {
        request.onStreamStart!();
        if (mode === "recovered") {
          const nack = { type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 120 } as const;
          fence.recordNack(nack);
          runner.notifyNack(nack);
        }
        show(2, 150);
      }
      return { interactionId: "batch", calls: [call("scroll"), call("inspect"), call("click", { ...click.args, done: true })] };
    } },
    callbacks: {
      dispatchConfirmAndAwaitDecision: async () => "approved",
      dispatchAndAwaitResult: async ({ action, basisFrame }) => {
        if (action.kind === "inspect") {
          const ax = controls(basisFrame.frameId);
          if (basisFrame.frameId === 3) ax.lineageId = "other-window";
          return ok("inspect", { axSnapshot: tree("start"), axControls: ax });
        }
        actions.push(action.kind);
        show(3, 202);
        return ok("write", { actionCompletedAtNtpMs: 200 });
      },
    },
  });
  function show(frameId: number, captureNtpMs: number) {
    const frame = { ...basis, frameId, captureNtpMs, sentAtNtpMs: 300 };
    fence.recordFrame(frame);
    runner.notifyFrameRecorded(frame);
  }
  const result = runner.run({ goal: "Select row", allowPointerRecovery: true });
  await tick(1200);
  expect(actions).toEqual(["scroll"]);
  expect((await result).skippedStaleCount).toBe(1);
});

it.each([true, false])("stolenFocus cancels the whole typing preview on a switch (started=%s)", async started => {
  const fence = new CausalFrameFence();
  fence.recordFrame(basis);
  const effects: string[] = [];
  const runner = new CuaRunner({
    fence,
    adapter: { modelName: "fake", async nextTurn(request) {
      const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
      if (started) {
        request.onToolPreview!({ op: "begin", action });
        request.onToolPreview!({ op: "delta", action: { ...action, text: "甲" } });
      }
      fence.recordFrame({ ...basis, frameId: 2, captureNtpMs: 120, frontmostBundleId: "test.other" });
      if (!started) request.onToolPreview!({ op: "begin", action });
      request.onToolPreview!({ op: "delta", action: { ...action, text: "乙" } });
      fence.recordFrame({ ...basis, frameId: 3, captureNtpMs: 130 });
      request.onToolPreview!({ op: "delta", action: { ...action, text: "丙" } });
      return { interactionId: "tool", calls: [call("type", { text: "甲乙丙", clearFirst: false, pressEnter: false, done: true })] };
    } },
    callbacks: {
      updatePreview: (_, op, action) => effects.push(op === "delta" && action.kind === "type" ? action.text : op),
      dispatchAndAwaitResult: async ({ preview, signal }) => {
        effects.push(preview ? "begin" : "ready");
        if (!preview) return ok("write");
        return new Promise(resolve => signal.addEventListener("abort", () => {
          effects.push("cancel");
          resolve(ok("write", { status: "skipped_stale", partialTypedText: "甲" }));
        }));
      },
      dispatchConfirmAndAwaitDecision: async () => "approved",
    },
  });
  const progress = { goal: "输入甲乙丙" };
  await runner.run({ goal: progress.goal, progress });
  expect(effects).toEqual(started ? ["begin", "甲", "cancel"] : []);
  expect(progress).toMatchObject({ paused: "takeover" });
});

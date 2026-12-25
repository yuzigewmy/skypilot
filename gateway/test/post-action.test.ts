import { describe, expect, it, vi } from "vitest";
import * as macOpen from "../src/macos-open.js";
import {
  CuaRunner, Gemini4HydrogenCuaAdapter, mapCuaCallToDesktopActions,
  type CuaFunctionCall, type CuaTurnRequest,
} from "../src/cua-runner.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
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
      return { interactionId: String(requests.length), calls };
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
  const outcome = await runner.run({ goal: "Test post-action observations" });
  return { requests, outcome, actions, count };
}

describe("post-action observations", () => {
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

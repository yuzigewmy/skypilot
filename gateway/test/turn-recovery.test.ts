import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CuaRunner, type ConfirmDecisionOutcome, type CuaFunctionCall, type CuaModelAdapter,
  type CuaTurnRequest, type CuaTurnResponse, type DispatchActionCallbacks,
} from "../src/cua-runner.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
import type { TimingSample } from "../src/execution-timing.js";
import { launchMacApplication, launchMacUrl } from "../src/macos-open.js";
import type { CommandResultEnvelope, InputNackEnvelope } from "../src/protocol.js";
import { TaskCheckpointStore } from "../src/task-store.js";

vi.mock("../src/macos-open.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/macos-open.js")>(),
  launchMacApplication: vi.fn(), launchMacUrl: vi.fn(),
}));

type Dispatch = Parameters<DispatchActionCallbacks["dispatchAndAwaitResult"]>[0];
const frame: RecordedFrame = {
  frameId: 10, captureNtpMs: 100, sentAtNtpMs: 105, displayGeneration: 1,
  frontmostBundleId: "test.maps", widthPx: 1440, heightPx: 900, jpegBase64: "picture-10",
};
const call = (name: string, args: CuaFunctionCall["args"] = {}) => ({ id: name, name, args });
const click = (x: number, done = true) => call("click", { x, y: 300, done });
const reply = (...calls: CuaFunctionCall[]): CuaTurnResponse => ({ interactionId: "batch", calls });
const receipt = (changes: Partial<CommandResultEnvelope> = {}): CommandResultEnvelope =>
  ({ type: "command.result", commandId: "synthetic", status: "ok", ...changes });
const ax = (basis: RecordedFrame) => ({
  frameId: basis.frameId, displayGeneration: basis.displayGeneration, activeDisplayId: 7,
  lineageId: "private-window", bundleId: basis.frontmostBundleId, controls: [],
});
const typed = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function desktop(options: {
  routeKind?: CuaModelAdapter["routeKind"];
  stream?: boolean;
  enabled?: boolean;
  timing?: (sample: TimingSample) => void;
  initial?: Partial<RecordedFrame>;
  freshFrameTimeoutMs?: number;
  taskStore?: TaskCheckpointStore;
  callbacks?: Partial<DispatchActionCallbacks>;
} = {}) {
  const fence = new CausalFrameFence();
  fence.recordFrame({ ...frame, ...options.initial });
  const turns: (CuaTurnRequest & ReturnType<typeof deferred<CuaTurnResponse>>)[] = [];
  const commands: Dispatch[] = [];
  const writes: number[][] = [];
  const controller = new AbortController();
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, freshFrameTimeoutMs: options.freshFrameTimeoutMs,
    postActionFrameWaitMs: 5, execution: { recoverPointer: options.enabled ?? true, timing: options.timing },
    taskStore: options.taskStore,
    adapter: {
      modelName: "test", routeKind: options.routeKind ?? "manual",
      nextTurn(request) {
        const next = { ...request, ...deferred<CuaTurnResponse>() };
        turns.push(next);
        if (options.stream !== false) request.onStreamStart?.();
        return next.promise;
      },
    },
    callbacks: {
      dispatchConfirmAndAwaitDecision: async () => "approved",
      ...options.callbacks,
      async dispatchAndAwaitResult(command) {
        commands.push(command);
        const { basisFrame, action } = command;
        if (action.kind === "click") writes.push([basisFrame.frameId, action.point.x]);
        const custom = options.callbacks?.dispatchAndAwaitResult?.(command);
        if (custom) return custom;
        return receipt(action.kind === "inspect" ? {
          axControls: ax(basisFrame), axSnapshot: "TREE: private-" + basisFrame.frameId,
          reticleJpegBase64: "old-crop",
        } : {});
      },
    },
  });
  function show(frameId = 11, changes: Partial<RecordedFrame> = {}) {
    const next = { ...frame, ...options.initial, frameId, captureNtpMs: frameId * 10,
      sentAtNtpMs: frameId * 10 + 5, jpegBase64: "picture-" + frameId, ...changes };
    fence.recordFrame(next);
    runner.notifyFrameRecorded(next);
  }
  function nack(revision = 1, scope: InputNackEnvelope["scope"] = "pointer", latestValidFrameId = 11, observedAtNtpMs = 108 + revision) {
    const event = { type: "input.nack", revision, latestValidFrameId, scope, observedAtNtpMs } as const;
    fence.recordNack(event);
    runner.notifyNack(event);
  }
  const start = (maxSteps = 3, allowPointerRecovery = true) =>
    runner.run({ goal: "Find the map", signal: controller.signal, maxSteps, allowPointerRecovery });
  return { controller, runner, turns, commands, writes, show, nack, start };
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); });
afterEach(() => {
  const remaining = vi.getTimerCount();
  vi.useRealTimers();
  expect(remaining).toBe(0);
});

it("pointerReplansOnceFromNewPicture", async () => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  const old = d.turns[0]!;
  d.nack();
  d.show();
  expect(old.abortSignal?.aborted).toBe(true);
  expect(old.awaitStreamDrain).toBe(true);
  expect(d.controller.signal.aborted).toBe(false);
  old.resolve(reply(click(200)));
  await tick(599);
  expect(d.turns).toHaveLength(1);
  d.nack(); // Duplicate revision must not reset the quiet period.
  await tick(1);
  expect(d.turns).toHaveLength(2);
  expect(d.commands.map(({ basisFrame, action }) => [basisFrame.frameId, action]))
    .toEqual([[10, { kind: "inspect" }], [11, { kind: "inspect", localOnly: true }]]);
  const fresh = d.turns[1]!;
  expect(fresh.abortSignal?.aborted).toBe(false);
  expect(fresh.screenshot?.dataBase64).toBe("picture-11");
  expect(fresh.promptMetadata).toContain("Frame: #11");
  expect(fresh.promptMetadata).toContain("Interruption notice");
  expect(JSON.stringify(fresh)).not.toMatch(/picture-10|private-|old-crop/);
  fresh.resolve(reply(click(800)));
  expect(await result).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(d.writes).toEqual([[11, 800]]);
});

it("refreshes each prior read-only result without duplicating its call or exposing AX", async () => {
  const d = desktop();
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("inspect_active_window", { x: 200, y: 300 }), call("take_screenshot")));
  await tick();
  const prior = d.turns[1]!;
  expect(prior.functionResults?.[0]?.reticle?.dataBase64).toBe("old-crop");
  d.nack();
  d.show();
  prior.reject(new Error("SkyPilot execution model request failed"));
  await tick(600);
  expect(d.turns).toHaveLength(3);
  const retry = d.turns[2]!;
  expect(retry.previousInteractionId).toBe("batch");
  expect(retry.goal).toBeUndefined();
  expect(prior.regroundAfterPointer).toBeUndefined();
  expect(retry.regroundAfterPointer).toEqual({ goal: "Find the map" });
  expect(retry.promptMetadata).toContain("inspect_active_window() [ok]");
  expect(retry.functionResults?.map(fr => [fr.callId, fr.result.status, fr.screenshot?.dataBase64]))
    .toEqual([["inspect_active_window", "ok", "picture-11"], ["take_screenshot", "ok", "picture-11"]]);
  expect(JSON.stringify(retry)).not.toMatch(/old-crop|private-|picture-10|Frame: #10/);
  expect(prior.functionResults?.[0]?.reticle?.dataBase64).toBe("old-crop");
  retry.resolve(reply(click(800, false)));
  await tick(10);
  expect(d.turns).toHaveLength(3); // The invalidated inference used one of three steps.
  expect((await result).stepsExecuted).toBe(1);
  expect(d.writes).toEqual([[11, 800]]);
});

it("waits from the last movement and for a capture strictly after it", async () => {
  const d = desktop();
  const result = d.start();
  await tick();
  d.nack();
  d.turns[0]!.reject(new Error("aborted"));
  await tick(400);
  d.nack(2);
  d.show(11); // capture == observedAtNtpMs
  await tick(599);
  expect(d.commands).toHaveLength(1);
  await tick(1);
  expect(d.turns).toHaveLength(1);
  d.show(12);
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(click(800)));
  await result;
  expect(d.writes).toEqual([[12, 800]]);
});

it("oldAttemptCannotCommit while cancellation drains or after the retry starts", async () => {
  const updatePreview = vi.fn();
  const d = desktop({ callbacks: { updatePreview } });
  const result = d.start();
  await tick();
  const old = d.turns[0]!;
  d.nack();
  d.show();
  await tick(750);
  expect(d.turns).toHaveLength(1);
  old.resolve(reply(click(200)));
  await tick();
  expect(d.turns).toHaveLength(2);
  old.onStreamStart?.();
  old.onToolPreview?.({ op: "begin", action: typed });
  old.onToolPreview?.({ op: "delta", action: { ...typed, text: "上" } });
  expect(updatePreview).not.toHaveBeenCalled();
  expect(d.commands.every(c => c.action.kind === "inspect")).toBe(true);
  d.nack(2, "pointer", 12);
  d.show(12);
  d.turns[1]!.resolve(reply(click(800)));
  await tick(3000);
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([]);
});

it.each(["storm", "old stream", "no frame", "slow inspect", "short budget"])(
  "pointerStormHasFixedDeadline (%s)", async mode => {
    const inspect = deferred<CommandResultEnvelope>();
    const d = desktop({
      freshFrameTimeoutMs: mode === "short budget" ? 750 : 5000,
      callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) => {
        if (mode === "slow inspect" && action.kind === "inspect" && action.localOnly) return inspect.promise;
        return receipt({ axControls: ax(basisFrame) });
      } },
    });
    const done = vi.fn();
    const result = d.start().then(done);
    await tick();
    const first = d.turns[0]!;
    d.nack();
    if (mode !== "old stream") first.reject(new Error("cancelled"));
    if (mode === "slow inspect" || mode === "old stream") d.show();
    if (mode === "storm") {
      for (let i = 2; i <= 6; i++) {
        await tick(500);
        d.nack(i);
        d.show(10 + i);
      }
    }
    await tick(mode === "storm" ? 499 : mode === "short budget" ? 749 : 2999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ status: expect.stringMatching(/cancelled_by_user|skipped_stale/) }));
    await result;
    first.resolve(reply(click(200)));
    inspect.resolve(receipt({ axControls: ax(frame) }));
    await tick();
    expect(d.writes).toEqual([]);
    expect(d.turns).toHaveLength(1);
    if (mode === "slow inspect") expect(d.commands[1]?.signal.aborted).toBe(true);
  },
);

it.each(["old request", "quiet", "new frame", "inspect", "retry", "confirmation"])(
  "escWinsAtEveryAwait (%s)", async stage => {
    const inspection = deferred<CommandResultEnvelope>();
    const confirmation = deferred<ConfirmDecisionOutcome>();
    const d = desktop({ callbacks: {
      dispatchAndAwaitResult: async ({ basisFrame, action }) => {
        if (stage === "inspect" && action.kind === "inspect" && action.localOnly) return inspection.promise;
        return receipt({ axControls: ax(basisFrame) });
      },
      dispatchConfirmAndAwaitDecision: () => confirmation.promise,
    } });
    const done = vi.fn();
    const result = d.start().then(done);
    await tick();
    d.nack();
    if (stage !== "new frame") d.show();
    if (stage !== "old request") d.turns[0]!.resolve(reply(click(200)));
    await tick(stage === "quiet" ? 599 : 600);
    if (stage === "retry" || stage === "confirmation") expect(d.turns).toHaveLength(2);
    if (stage === "confirmation") {
      d.turns[1]!.resolve(reply(call("click", { x: 800, y: 300, intent: "Delete", done: true })));
      await tick();
    }
    expect(done).not.toHaveBeenCalled();
    d.nack(2, "escape");
    confirmation.resolve("approved");
    await tick();
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled_by_user" }));
    d.turns.at(-1)!.resolve(reply(click(800)));
    inspection.resolve(receipt({ axControls: ax(frame) }));
    await tick(3000);
    await result;
    expect(d.writes).toEqual([]);
  },
);

it("never lets a superseded stream or its cleanup affect the new owner", async () => {
  const d = desktop({ callbacks: { updatePreview: vi.fn() } });
  const first = d.start();
  await tick();
  d.nack();
  d.show();
  const second = d.start();
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[0]!.onToolPreview?.({ op: "begin", action: typed });
  d.turns[0]!.resolve(reply(click(200)));
  await tick();
  expect((await first).status).toBe("cancelled_by_user");
  d.nack(2, "pointer", 12);
  d.show(12);
  d.turns[1]!.resolve(reply(click(400)));
  await tick(600);
  expect(d.turns).toHaveLength(3);
  d.turns[2]!.resolve(reply(click(800)));
  expect((await second).status).toBe("ok");
  expect(d.writes).toEqual([[12, 800]]);
});

it.each(["click", "keyboard", "profile", "scope", "silent revoke", "animation"])(
  "abandons recovery when %s interrupts quiet time", async cause => {
    let current = true;
    const d = desktop({ callbacks: { isActive: () => current } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.reject(new Error("SkyPilot execution model request failed"));
    await tick(599);
    if (cause === "click" || cause === "keyboard") d.nack(2, cause);
    if (cause === "profile") d.controller.abort("profile_revoked");
    if (cause === "scope") d.runner.abortActive("teardown");
    if (cause === "silent revoke") current = false;
    if (cause === "animation") d.show(12, { busyAnimation: true });
    await tick(3000);
    expect(d.commands).toHaveLength(1);
    expect(d.turns).toHaveLength(1);
    expect((await result).status).not.toBe("ok");
    expect(d.runner["pointerRecovery"]).toBeUndefined();
  },
);

it.each(["no proof", "different window", "AX display", "stale AX", "switch back", "peek", "display", "resize", "visual", "late visual"])(
  "does not expose or act on another target (%s)", async reason => {
    const d = desktop({ callbacks: {
      dispatchAndAwaitResult: async ({ basisFrame, action }) => {
        if (reason === "no proof") return receipt();
        const controls = ax(basisFrame);
        if (action.kind === "inspect" && action.localOnly) {
          if (reason === "different window") controls.lineageId = "other";
          if (reason === "AX display") controls.activeDisplayId++;
          if (reason === "stale AX") controls.frameId--;
          if (reason === "late visual") d.show(12, { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } });
        }
        return receipt({ axControls: controls });
      },
    } });
    const result = d.start();
    await tick();
    d.nack();
    d.turns[0]!.resolve(reply(click(200)));
    d.show(11, {
      ...(reason === "switch back" ? { frontmostBundleId: "other" } : {}),
      ...(reason === "peek" ? { isPeekingDisplay: true } : {}),
      ...(reason === "display" ? { displayGeneration: 2 } : {}),
      ...(reason === "resize" ? { widthPx: 1600 } : {}),
      ...(reason === "visual" ? { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } } : {}),
    });
    if (reason === "switch back" || reason === "visual") d.show(12);
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect(d.writes).toEqual([]);
    expect((await result).status).not.toBe("ok");
  },
);

it.each(["disabled", "not opted in", "reuse", "gemini", "no steps", "before stream"])(
  "keeps the original interruption path for %s", async scenario => {
    const d = desktop({
      enabled: scenario !== "disabled", stream: scenario !== "before stream",
      routeKind: scenario === "reuse" || scenario === "gemini" ? scenario : "manual",
    });
    const result = d.start(scenario === "no steps" ? 1 : 2, scenario !== "not opted in");
    await tick();
    d.nack();
    d.show();
    if (scenario === "before stream") {
      expect(d.turns[0]!.abortSignal?.aborted).toBe(false);
      d.turns[0]!.onStreamStart?.();
    }
    d.turns[0]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect(d.writes).toEqual([]);
    expect((await result).status).toBe("cancelled_by_user");
  },
);

it("keeps non-stream stale re-evaluation without a second inspect", async () => {
  const d = desktop({ stream: false });
  const result = d.start();
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick();
  expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
  expect(d.commands).toHaveLength(1);
  d.turns[1]!.resolve(reply(click(800)));
  expect((await result).status).toBe("ok");
  expect(d.writes).toEqual([[11, 800]]);
});

it.each(["memory", "click", "hold"])("never restarts after a %s write in the same task", async kind => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    const d = desktop({ taskStore });
    const result = d.start();
    await tick();
    const first = kind === "memory" ? call("vfs_memory", { action: "write", path: "notes.md", contents: "note" })
      : kind === "click" ? click(400, false) : call("hold", { x: 100, y: 300, keys: ["shift"] });
    d.turns[0]!.resolve(reply(first, call("inspect_active_window")));
    await tick(10);
    expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("ok");
    d.nack();
    d.show();
    d.turns[1]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(2);
    expect((await result).status).toBe("cancelled_by_user");
    expect(d.writes).toEqual(kind === "click" ? [[10, 400]] : []);
    expect(d.commands.filter(c => c.action.kind === "release")).toHaveLength(kind === "hold" ? 1 : 0);
  } finally {
    taskStore.close();
  }
});

it("pendingConfirmationNeverTransfers to a replacement frame or a new approval", async () => {
  const old = deferred<ConfirmDecisionOutcome>();
  const decisions = vi.fn<DispatchActionCallbacks["dispatchConfirmAndAwaitDecision"]>()
    .mockReturnValueOnce(old.promise).mockResolvedValue("rejected");
  const d = desktop({ callbacks: { dispatchConfirmAndAwaitDecision: decisions } });
  const result = d.start();
  await tick();
  const risky = reply(call("click", { x: 200, y: 300, intent: "Delete", done: true }));
  d.turns[0]!.resolve(risky);
  await tick();
  expect(decisions).toHaveBeenCalledTimes(1);
  d.nack();
  d.show();
  old.resolve("approved");
  await tick();
  expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
  d.turns[1]!.resolve(risky);
  expect((await result).status).toBe("cancelled_by_user");
  expect(new Set(decisions.mock.calls.map(([c]) => c.confirmId)).size).toBe(2);
  expect(d.writes).toEqual([]);
});

it.each(["上", "🚀", ""] as const)("partialPrefixIsNeverRetyped (%j)", async prefix => {
  for (const order of ["receipt first", "NACK first", "ready first", "occluded", "missing"]) {
    const pending = deferred<CommandResultEnvelope>();
    const updatePreview = vi.fn();
    const d = desktop({ callbacks: {
      updatePreview,
      dispatchAndAwaitResult: async ({ basisFrame, action, signal }) => {
        if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
        if (order === "missing") signal.addEventListener("abort", () => {
          setTimeout(() => pending.resolve(receipt({ status: "cancelled_by_user" })), 1000);
        });
        return pending.promise;
      },
    } });
    const first = d.start();
    await tick();
    const old = d.turns[0]!;
    old.onToolPreview?.({ op: "begin", action: typed, intent: "Fill" });
    if (prefix) old.onToolPreview?.({ op: "delta", action: { ...typed, text: prefix } });
    const finish = () => old.resolve(reply(call("type", {
      clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" },
      intent: "Fill", text: prefix + "海", done: true,
    })));
    const deliver = () => pending.resolve(receipt({ partialTypedText: prefix, ...(order === "occluded"
      ? { status: "error" as const, detail: "target_occluded" }
      : { status: "skipped_stale" as const }) }));
    if (order === "receipt first") deliver();
    if (order === "ready first" || order === "occluded") finish();
    await tick();
    if (order !== "occluded") d.nack();
    d.show();
    finish();
    if (order !== "missing") deliver();
    if (order === "missing") {
      await tick(999);
      expect(d.turns).toHaveLength(1);
    }
    await tick(3000);
    expect(d.turns, order).toHaveLength(1);
    expect((await first).status).not.toBe("ok");
    expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
    expect(updatePreview.mock.calls.map(([, op]) => op)).toEqual([
      ...(prefix ? ["delta"] : []), ...(order === "ready first" || order === "occluded" ? ["ready"] : []),
    ]);
    for (let i = 1; i <= 2; i++) {
      const next = d.start();
      await tick();
      const metadata = d.turns[i]!.promptMetadata!;
      if (i === 1 && order !== "missing") expect(metadata).toContain("partialTypedText=" + JSON.stringify(prefix));
      else expect(metadata).not.toContain("partialTypedText=");
      d.turns[i]!.resolve(reply());
      await next;
    }
  }
});

it("orders cancellation, model completion and frame delivery over 100 fixed seeds", async () => {
  for (let seed = 1; seed <= 100; seed++) {
    let state = seed;
    const delay = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % limit;
    };
    const d = desktop({ callbacks: { updatePreview: vi.fn() } });
    const finished = vi.fn();
    const result = d.start().then(finished);
    await tick();
    const old = d.turns[0]!;
    const drained = delay(1000);
    const picture = delay(1000);
    const answer = Math.max(drained, picture, 600) + 1 + delay(300);
    const stop = seed % 3 === 0 ? delay(600) : seed % 3 === 1 ? answer + 1 : answer - delay(250);
    d.nack();
    setTimeout(() => d.show(), picture);
    setTimeout(() => seed % 2 ? old.resolve(reply(click(200))) : old.reject(new Error("cancelled")), drained);
    setTimeout(() => old.onToolPreview?.({ op: "begin", action: typed }), delay(1500));
    setTimeout(() => d.controller.abort("superseded"), stop);
    setTimeout(() => d.turns[1]?.resolve(reply(click(800))), answer);
    await tick(3000);
    expect(finished, "seed " + seed).toHaveBeenCalledTimes(1);
    await result;
    expect(d.writes, "seed " + seed).toEqual(stop > answer ? [[11, 800]] : []);
    expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("stops on unknown write effects instead of feeding synthetic stale results to the model", async () => {
  const d = desktop({ callbacks: {
    dispatchAndAwaitResult: async ({ basisFrame, action, onUncertainEffect }) => {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
      onUncertainEffect?.();
      return receipt({ status: "skipped_stale" });
    },
  } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(click(200), click(200)));
  await tick();
  expect(d.turns).toHaveLength(1);
  expect((await result).status).not.toBe("ok");
  expect(d.writes).toEqual([[10, 200]]);
});

it("never dispatches after approval and cancellation on the same tick", async () => {
  const confirmation = deferred<ConfirmDecisionOutcome>();
  const d = desktop({ callbacks: { dispatchConfirmAndAwaitDecision: () => confirmation.promise } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 200, y: 300, intent: "Delete", done: true })));
  await tick();
  confirmation.resolve("approved");
  d.controller.abort("tool_cancelled");
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([]);
});

it.each(["old NACK", "older movement", "capture after send"])(
  "requires consistent client timestamps (%s)", async scenario => {
    const d = desktop({ initial: scenario === "old NACK" ? { captureNtpMs: 115, sentAtNtpMs: 116 } : {} });
    const result = d.start();
    await tick();
    d.nack();
    if (scenario === "older movement") d.nack(2, "pointer", 11, 108);
    d.show(12, scenario === "capture after send" ? { sentAtNtpMs: 119 } : {});
    d.turns[0]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect((await result).status).not.toBe("ok");
    expect(d.writes).toEqual([]);
  },
);

it.each(["layout", "permission", "second NACK"])(
  "keeps checking %s while a retried action awaits confirmation", async cause => {
    let active = true;
    const approved = deferred<ConfirmDecisionOutcome>();
    const confirm = vi.fn(() => approved.promise);
    const d = desktop({ callbacks: { isActive: () => active, dispatchConfirmAndAwaitDecision: confirm } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    d.turns[1]!.resolve(reply(call("click", { x: 800, y: 300, intent: "Delete", done: true })));
    await tick();
    expect(confirm).toHaveBeenCalledOnce();
    if (cause === "layout") d.show(12, { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } });
    if (cause === "permission") active = false;
    if (cause === "second NACK") d.nack(2);
    approved.resolve("approved");
    expect((await result).status).toBe("cancelled_by_user");
    expect(d.writes).toEqual([]);
  },
);

it("does not spend an extra model step on stale results after recovery", async () => {
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : receipt({ status: "skipped_stale" }) } });
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(click(800)));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("skipped_stale");
});

it("checks the elapsed monotonic deadline before dispatching AX and records the timeout", async () => {
  const events: TimingSample[] = [];
  const d = desktop({ timing: event => events.push(event) });
  const result = d.start();
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(599);
  const clock = vi.spyOn(performance, "now").mockReturnValue(3000);
  await tick(1);
  clock.mockRestore();
  expect(d.commands).toHaveLength(1);
  expect((await result).status).not.toBe("ok");
  expect(events.at(-1)).toMatchObject({ stage: "runEnd", status: "timeout" });
});

it("cancels a replaced task even during the initial AX read", async () => {
  const pending = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: () => pending.promise } });
  const result = d.start();
  await tick();
  expect(d.commands[0]?.action.kind).toBe("inspect");
  d.runner.stopPointerRecovery();
  pending.resolve(receipt({ axControls: ax(frame) }));
  await tick();
  expect(d.turns).toHaveLength(0);
  expect((await result).status).toBe("cancelled_by_user");
});

it("records and releases a matched hold when cancellation wins the same tick", async () => {
  const held = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "hold" ? held.promise : receipt({ axControls: ax(basisFrame) }) } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("hold", { x: 100, y: 300, keys: ["shift"], done: true })));
  await tick();
  held.resolve(receipt());
  d.controller.abort("superseded");
  expect(await result).toMatchObject({ status: "cancelled_by_user", stepsExecuted: 1 });
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect", "hold", "release"]);
});

it("finishes old held-input cleanup before a superseding run can act", async () => {
  const held = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "hold" ? held.promise : receipt({ axControls: ax(basisFrame) }) } });
  const first = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("hold", { x: 100, y: 300, keys: ["shift"], done: true })));
  await tick();
  const second = d.start();
  await tick();
  d.turns[1]?.resolve(reply(click(800)));
  await tick();
  held.resolve(receipt());
  await tick();
  d.turns[1]!.resolve(reply(click(800)));
  await Promise.all([first, second]);
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect", "hold", "release", "inspect", "click"]);
});

it("retains uncertainty protection when a streaming endpoint retries in JSON mode", async () => {
  const d = desktop({ stream: false, callbacks: {
    dispatchAndAwaitResult: async ({ action, basisFrame, onUncertainEffect }) => {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
      onUncertainEffect?.();
      return receipt({ status: "skipped_stale" });
    },
  } });
  const result = d.start(4);
  await tick();
  d.turns[0]!.onStreamStart?.();
  d.nack();
  d.show();
  d.turns[0]!.reject(new Error("cancelled"));
  await tick(600);
  d.turns[1]!.resolve(reply(click(800)));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await result).status).not.toBe("ok");
  expect(d.writes).toEqual([[11, 800]]);
});

it.each(["preview", "batch", "revoked"])(
  "prevents more effects on a replaced target during recovery (%s)", async flow => {
    const held = deferred<CommandResultEnvelope>();
    const updatePreview = vi.fn();
    let active = true;
    const d = desktop({ callbacks: {
      isActive: () => active, updatePreview,
      dispatchAndAwaitResult: async ({ action, basisFrame }) =>
        action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : held.promise,
    } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    const fresh = d.turns[1]!;
    if (flow === "batch") fresh.resolve(reply(click(600, false), click(800)));
    else fresh.onToolPreview?.({ op: "begin", action: typed, intent: "Fill" });
    await tick();
    if (flow === "revoked") active = false;
    else d.show(12, { frontmostBundleId: "other" });
    if (flow !== "batch") fresh.onToolPreview?.({ op: "delta", action: { ...typed, text: "上海" } });
    fresh.resolve(reply());
    held.resolve(receipt({ status: flow === "batch" ? "ok" : "cancelled_by_user" }));
    expect((await result).status).toBe("cancelled_by_user");
    expect(updatePreview).not.toHaveBeenCalled();
    expect(d.writes).toEqual(flow === "batch" ? [[11, 600]] : []);
  },
);

it("stops a recovered task if the keyboard takes over during post-action capture", async () => {
  const d = desktop();
  const result = d.start(4);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(click(600, false)));
  await tick();
  d.nack(2, "keyboard", 12);
  d.show(12);
  await tick(10);
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([[11, 600]]);
});

it.each(["click", "inspect"])("never reports completion for an unfinished final recovery %s", async action => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(action === "click" ? click(800, false) : call("inspect_active_window")));
  expect((await result).status).toBe("skipped_stale");
  expect(d.turns).toHaveLength(2);
});

it.each([{ appName: "Fixture" }, { url: "https://test.invalid/" }])(
  "checks permission again between authorization and the local launcher (%j)", async args => {
    let active = true;
    const grant = deferred<CommandResultEnvelope>();
    const d = desktop({ callbacks: {
      isActive: () => active,
      dispatchAndAwaitResult: async ({ action, basisFrame }) =>
        action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : grant.promise,
    } });
    const result = d.start(2);
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    d.turns[1]!.resolve(reply(call("open_application_or_url", { ...args, done: true })));
    await tick();
    expect(d.commands.at(-1)?.action.kind).toBe("authorize_open");
    active = false;
    grant.resolve(receipt());
    await tick(450);
    expect(launchMacApplication).not.toHaveBeenCalled();
    expect(launchMacUrl).not.toHaveBeenCalled();
    expect((await result).status).toBe("cancelled_by_user");
  },
);

it("preserves a completed mock launch but reports cancellation during its settle delay", async () => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(call("open_application_or_url", { appName: "Fixture", done: true })));
  await tick();
  expect(launchMacApplication).toHaveBeenCalledOnce();
  d.nack(2, "escape", 12);
  await tick(450);
  expect(await result).toMatchObject({ status: "cancelled_by_user", stepsExecuted: 1 });
});

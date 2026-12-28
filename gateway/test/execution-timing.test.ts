import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CuaRunner, type CuaModelAdapter } from "../src/cua-runner.js";
import { ExecutionTiming, operationOutcome, TimingCollector, type TimingSample } from "../src/execution-timing.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import type { LiveAdapterCallbacks, LiveToolResponseItem } from "../src/live-session.js";
import { Gpt62SolCuaAdapter } from "../src/openai-cua.js";
import { createGatewayServer } from "../src/server.js";
import { TaskCheckpointStore } from "../src/task-store.js";

const secret = "PRIVATE_SENTINEL";
const frame = { frameId: 1, captureNtpMs: 100, displayGeneration: 1,
  widthPx: 1440, heightPx: 900, jpegBase64: secret };
const click = { id: secret, name: "click", args: { x: 100, y: 200, intent: secret, done: true } };

afterEach(() => { vi.restoreAllMocks(); });

it("keeps empty, pending and prior verified results distinct in terminal traces", () => {
  const result = { status: "ok", summary: secret, stepsExecuted: 0, skippedStaleCount: 0 } as const;
  expect(operationOutcome(result, { goal: secret })).toEqual({ status: "not_executed", reason: "no_action" });
  const prior = { goal: secret, lastVerified: secret, lastCommand: secret };
  expect(operationOutcome({ ...result, stepsExecuted: 1, receipt: { kind: "info", text: "已移动指针" } }, { goal: secret }))
    .toMatchObject({ status: "uncertain" });
  expect(operationOutcome({ ...result, stepsExecuted: 2, receipt: { kind: "success", text: "已点击" } },
    { ...prior, completed: true, openedApp: secret })).toMatchObject({ status: "uncertain" });
  expect(operationOutcome({ ...result, stepsExecuted: 1, receipt: { kind: "success", text: secret }, evidence: "application" },
    { goal: secret, openedApp: secret, lastCommand: secret })).toMatchObject({ status: "success", evidence: "application" });
  expect(operationOutcome(result, { ...prior, paused: "stalled" })).toEqual({ status: "paused", reason: "stalled" });
  expect(operationOutcome(result, { ...prior, pendingEffect: { commandId: secret, frameId: 1 } }))
    .toEqual({ status: "uncertain", reason: "uncertain" });
});

it("measuresCandidateAndAcceptanceSeparately", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const runner = new CuaRunner({
    fence, execution: { timing: sample => samples.push(sample) },
    adapter: {
      modelName: secret, routeKind: "reuse",
      async nextTurn({ onTiming }) {
        now = 120;
        onTiming?.("candidate", 0);
        now = 370;
        onTiming?.("streamEnd");
        return { interactionId: secret, calls: [{ ...click, args: {
          ...click.args, safety_decision: { decision: "require_confirmation", explanation: secret },
        } }] };
      },
    },
    callbacks: {
      async dispatchConfirmAndAwaitDecision() {
        now = 385;
        return "approved";
      },
      async dispatchAndAwaitResult({ onTiming }) {
        onTiming?.("dispatch");
        now = 475;
        onTiming?.("result", "ok");
        return { type: "command.result", commandId: secret, status: "ok" };
      },
    },
  });
  expect(await runner.run({ goal: secret })).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(samples.map(s => s.stage)).toEqual([
    "runStart", "basisSelected", "inferStart", "candidate", "streamEnd", "turnAccepted",
    "confirmStart", "confirmEnd", "dispatch", "result", "runEnd",
  ]);
  const at = (stage: string) => samples.find(s => s.stage === stage)!.atMs;
  expect(at("inferStart")).toBe(0);
  expect(at("turnAccepted") - at("candidate")).toBe(250);
  expect(at("dispatch") - at("turnAccepted")).toBe(15);
  expect(at("result") - at("dispatch")).toBe(90);
  expect(samples.find(s => s.stage === "result")).toMatchObject({
    routeKind: "reuse", attempt: 1, ordinal: 0, actionIndex: 0, status: "ok",
  });
  expect(JSON.stringify(samples)).not.toContain(secret);
});

it("keeps missing candidates, failed turns and missing frames distinct", async () => {
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  const runner = new CuaRunner({
    fence, freshFrameTimeoutMs: 1, execution: { timing: sample => samples.push(sample) },
    adapter: {
      modelName: secret,
      async nextTurn({ goal, onTiming }) {
        if (goal === "fail") {
          onTiming?.("candidate", 0);
          throw new Error(secret);
        }
        return { interactionId: secret, calls: [], outputText: secret };
      },
    },
    callbacks: { dispatchAndAwaitResult: vi.fn(), dispatchConfirmAndAwaitDecision: vi.fn() },
  });
  await runner.run({ goal: "no frame" });
  fence.recordFrame(frame);
  await runner.run({ goal: "fail" });
  await runner.run({ goal: "no candidate" });
  const ends = samples.filter(s => s.stage === "runEnd");
  expect(ends.map(s => s.status)).toEqual(["timeout", "error", "ok"]);
  expect(new Set(ends.map(s => s.run)).size).toBe(3);
  expect(samples.filter(s => s.stage === "candidate").map(s => s.run)).toEqual([ends[1]!.run]);
  expect(samples.filter(s => s.stage === "turnAccepted").map(s => s.run)).toEqual([ends[2]!.run]);
  expect(samples.some(s => s.stage === "postFrame" || s.stage === "dispatch")).toBe(false);
  expect(JSON.stringify(samples)).not.toContain(secret);
});

function previewResponse() {
  const fragments = [
    { role: "assistant", content: "" },
    { tool_calls: [{ index: 0, id: secret, function: { name: "type", arguments:
      '{"clear_before_typing":false,"press_enter":false,"safety_decision":{"decision":"allow"},"intent":"draft","text":"PRIVATE_' } }] },
    { tool_calls: [{ index: 0, function: { arguments: 'SENTINEL"}' } }] },
  ];
  const events = fragments.map(delta => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
  return new Response(events.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function session(timing?: (sample: TimingSample) => void, end: "ready" | "stale" | "timeout" | "abort" | "prefix" = "ready") {
  const history: unknown[] = [];
  const events: unknown[] = [];
  const replies: LiveToolResponseItem[] = [];
  const adapter: CuaModelAdapter = new Gpt62SolCuaAdapter({
    apiKey: secret, baseUrl: "https://test.invalid", modelName: secret, reasoningEffort: "low",
    fetchImpl: async (_, init) => {
      history.push(JSON.parse(String(init!.body)));
      if (end !== "ready" && end !== "prefix" && history.length === 1) return Response.json({ choices: [{ message: {
        tool_calls: [{ id: secret, function: { name: "click", arguments: JSON.stringify(click.args) } }],
      } }] });
      return history.length === 1 ? previewResponse() : Response.json({ choices: [{ message: { content: secret } }] });
    },
  });
  let live!: LiveAdapterCallbacks;
  const gateway = createGatewayServer({
    host: "127.0.0.1", port: 0, cuaAdapter: adapter, dbPath: ":memory:",
    cuaPostActionFrameWaitMs: 5, cuaFreshFrameTimeoutMs: 50, commandTimeoutMs: end === "timeout" ? 25 : 1000,
    execution: timing ? { timing } : undefined,
    liveFactory: () => ({
      modelName: secret, async connect({ callbacks }) { live = callbacks; },
      sendAudio() {}, sendAudioEnd() {}, sendVideoFrame() {}, close() {}, isOpen() { return true; },
      sendToolResponse(responses) { replies.push(...responses); },
      sendText(text) {
        live.onTranscript?.({ role: "user", text, final: true });
        live.onToolCall?.([{ id: secret, name: "run_desktop_automation", args: { goal: text, maxSteps: 2 } }]);
      },
    }),
  });
  const port = await gateway.ready;
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/v1/session");
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  try {
    await once(ws, "open");
    ws.on("message", data => {
      const msg = JSON.parse(data.toString());
      events.push(msg);
      if (msg.type !== "command.dispatch" || msg.op !== "ready") return;
      if (end === "abort" || end === "prefix") {
        send({ type: "input.nack", revision: 1, scope: "escape", latestValidFrameId: 1, observedAtNtpMs: 200 });
        if (end === "prefix") send({ type: "command.result", commandId: msg.commandId,
          status: "cancelled_by_user", partialTypedText: secret });
      } else if (end === "stale") {
        send({ type: "input.nack", revision: 1, scope: "pointer", latestValidFrameId: 2, observedAtNtpMs: 210 });
        send({ type: "command.result", commandId: msg.commandId, status: "ok" });
      } else if (end === "ready") {
        send({ type: "media.frame", ...frame, frameId: 2, captureNtpMs: 250, jpegBase64: secret + "2" });
        const result = { type: "command.result", commandId: msg.commandId, status: "ok", actionCompletedAtNtpMs: 200 };
        send({ ...result, commandId: "unmatched" });
        send(result);
      }
    });
    send({ type: "session.start", sessionId: secret,
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
    send({ type: "media.frame", ...frame });
    send({ type: "input.text", text: secret });
    await vi.waitFor(() => expect(replies).toHaveLength(1), { interval: 5, timeout: 2000 });
    const response = await fetch("http://127.0.0.1:" + port + "/v1/session/status");
    const { sessions } = await response.json() as { sessions: { recentTrace: unknown[] }[] };
    return JSON.parse(JSON.stringify({ history, events, replies, trace: sessions[0]!.recentTrace },
      (key, value) => key === "ts" || key === "commandId" ? undefined : value));
  } finally {
    ws.close();
    await gateway.close();
  }
}

it("disabledTimingMatchesBaseline", async () => {
  const samples: TimingSample[] = [];
  const baseline = await session();
  const observed = await session(sample => samples.push(sample));
  expect(observed).toEqual(baseline);
  expect(observed.history).toHaveLength(2);
  expect(JSON.stringify(observed.history[1])).toContain(secret + "2");
  expect(samples.map(s => s.stage)).toEqual([
    "textAccepted", "transcriptFinal", "liveTool", "runStart", "basisSelected", "inferStart",
    "firstDelta", "previewBegin", "previewDelta", "streamEnd", "turnAccepted", "previewReady", "result",
    "postFrame", "nextInfer", "inferStart", "turnAccepted", "runEnd",
  ]);
  expect(samples.filter(s => s.stage === "turnAccepted").map(s => [s.attempt, s.count])).toEqual([[1, 1], [2, 0]]);
  expect(samples.find(s => s.stage === "liveTool")!.run).toBe(samples.at(-1)!.run);
  expect(JSON.stringify(samples)).not.toContain(secret);
});

it.each(["stale", "timeout", "abort"] as const)("distinguishes %s gateway results from receipts", async end => {
  const samples: TimingSample[] = [];
  await session(sample => samples.push(sample), end);
  expect(samples.filter(s => s.stage === "dispatch")).toHaveLength(1);
  expect(samples.filter(s => s.stage === "effectUnknown").map(s => s.status))
    .toEqual([{ stale: "skipped_stale", timeout: "timeout", abort: "cancelled_by_user" }[end]]);
  expect(samples.some(s => s.stage === "result" || s.stage === "postFrame")).toBe(false);
  if (end === "timeout") expect(samples.at(-1)).toMatchObject({ stage: "runEnd", status: "error", attempt: 2, count: 0 });
});

it("counts a cancelled preview's late prefix only as a matched receipt", async () => {
  const samples: TimingSample[] = [];
  await session(sample => samples.push(sample), "prefix");
  expect(samples.filter(s => s.stage === "result").map(s => s.status)).toEqual(["cancelled_by_user"]);
  expect(samples.some(s => s.stage === "effectUnknown")).toBe(false);
  expect(samples.at(-1)).toMatchObject({ stage: "runEnd", status: "cancelled_by_user" });
  expect(JSON.stringify(samples)).not.toContain(secret);
});

it("separates startup AX, mapped actions and final held-input cleanup", async () => {
  const samples: TimingSample[] = [];
  const actions: string[] = [];
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, execution: { timing: sample => samples.push(sample) },
    adapter: {
      modelName: secret,
      async nextTurn() {
        return { interactionId: secret, calls: [
          { id: "a", name: "draw_screen_annotation", args: {
            kind: "ink", tool: "pen", id: "ink", label: secret, points: [{ x: 10, y: 10 }, { x: 20, y: 20 }],
          } },
          { id: "b", name: "hold", args: { x: 100, y: 200, keys: ["shift"], done: true } },
        ] };
      },
    },
    callbacks: {
      async dispatchAndAwaitResult({ action, onTiming }) {
        actions.push(action.kind);
        onTiming?.("dispatch");
        onTiming?.("result", "ok");
        return { type: "command.result", commandId: secret, status: "ok", axSnapshot: secret };
      },
      dispatchConfirmAndAwaitDecision: vi.fn(),
    },
  });
  await runner.run({ goal: secret });
  expect(actions).toEqual(["inspect", "ink", "label", "hold", "release"]);
  expect(samples.filter(s => s.stage === "dispatch").map(s => [s.attempt, s.ordinal, s.actionIndex])).toEqual([
    [0, undefined, undefined], [1, 0, 0], [1, 0, 1], [1, 1, 0], [1, undefined, undefined],
  ]);
  expect(samples.slice(-2).map(s => s.stage)).toEqual(["result", "runEnd"]);
  expect(JSON.stringify(samples)).not.toContain(secret);
});

it.each([
  ["confirmation", "cancelled_by_user"], ["peek", "error"], ["nack", "skipped_stale"],
] as const)("measures terminal %s timeout without changing the public status", async (phase, status) => {
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const runner = new CuaRunner({
    fence, freshFrameTimeoutMs: 1, execution: { timing: sample => samples.push(sample) },
    adapter: {
      modelName: secret,
      async nextTurn() {
        return { interactionId: secret, calls: [{ ...click, args: { ...click.args,
          safety_decision: { decision: phase === "confirmation" ? "require_confirmation" : "allow" },
        } }] };
      },
    },
    callbacks: {
      async dispatchConfirmAndAwaitDecision() { return "timeout"; },
      async dispatchAndAwaitResult() {
        if (phase === "nack") {
          fence.recordNack({ revision: 1, latestValidFrameId: 2, scope: "pointer" });
          return { type: "command.result", commandId: secret, status: "skipped_stale" };
        }
        return { type: "command.result", commandId: secret, status: "ok", newDisplayGeneration: 2 };
      },
    },
  });
  expect((await runner.run({ goal: secret })).status).toBe(status);
  expect(samples.at(-1)).toMatchObject({ stage: "runEnd", status: "timeout" });
  expect(samples.some(s => s.stage === "postFrame")).toBe(false);
});

it("closes the run after failed release and preserves the original rejection", async () => {
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const failure = new Error(secret);
  const runner = new CuaRunner({
    fence, execution: { timing: sample => samples.push(sample) },
    adapter: { modelName: secret, async nextTurn() {
      return { interactionId: secret, calls: [{ ...click, name: "hold", args: { ...click.args, keys: ["shift"] } }] };
    } },
    callbacks: {
      async dispatchAndAwaitResult({ action }) {
        if (action.kind === "release") throw failure;
        return { type: "command.result", commandId: secret, status: "ok" };
      },
      dispatchConfirmAndAwaitDecision: vi.fn(),
    },
  });
  await expect(runner.run({ goal: secret })).rejects.toBe(failure);
  expect(samples.filter(s => s.stage === "runEnd").map(s => s.status)).toEqual(["error"]);
  expect(JSON.stringify(samples)).not.toContain(secret);
});

it("distinguishes the 550 ms initial AX timeout from user cancellation", async () => {
  vi.useFakeTimers();
  try {
    const samples: TimingSample[] = [];
    const fence = new CausalFrameFence();
    fence.recordFrame(frame);
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true, execution: { timing: sample => samples.push(sample) },
      adapter: { modelName: secret, async nextTurn() { return { interactionId: secret, calls: [], outputText: "ok" }; } },
      callbacks: {
        dispatchAndAwaitResult: ({ onTiming, signal }) => new Promise(resolve => {
          onTiming?.("dispatch");
          signal.addEventListener("abort", () => {
            onTiming?.("effectUnknown", "cancelled_by_user");
            resolve({ type: "command.result", commandId: secret, status: "cancelled_by_user" });
          }, { once: true });
        }),
        dispatchConfirmAndAwaitDecision: vi.fn(),
      },
    });
    const result = runner.run({ goal: secret });
    await vi.advanceTimersByTimeAsync(550);
    expect((await result).status).toBe("ok");
    expect(samples.find(s => s.stage === "effectUnknown")).toMatchObject({ atMs: 550, status: "timeout" });
    expect(samples.at(-1)).toMatchObject({ stage: "runEnd", status: "ok" });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps local routine steps separate from a preceding model fallback", async () => {
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  const bundleId = "test.app";
  fence.recordFrame({ ...frame, frontmostBundleId: bundleId });
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  const steps = ["Options", "Settings", "Details"].map(title => ({ bundleId, role: "AXButton", title }));
  taskStore.saveRoutine("prefs", steps);
  const runner = new CuaRunner({
    fence, taskStore, execution: { timing: sample => samples.push(sample) },
    adapter: { modelName: secret, async nextTurn() {
      return { interactionId: secret, calls: [{ ...click, args: { ...click.args } }] };
    } },
    callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame, onTiming }) {
        const { frameId, captureNtpMs } = basisFrame;
        const result = { type: "command.result", commandId: secret, status: "ok" } as const;
        if (action.kind === "inspect") return { ...result, axControls: {
          frameId, displayGeneration: 1, activeDisplayId: 1, bundleId, lineageId: secret,
          controls: steps.slice(1).map(({ title, role }, i) => ({ role, title, enabled: true,
            bounds: { x1: 290 + i * 200, y1: 190, x2: 310 + i * 200, y2: 210 } })),
        } };
        onTiming?.("dispatch");
        fence.recordFrame({ ...basisFrame, frameId: frameId + 1, captureNtpMs: captureNtpMs + 100 });
        onTiming?.("result", "ok");
        return { ...result, actionCompletedAtNtpMs: captureNtpMs + 50 };
      },
      dispatchConfirmAndAwaitDecision: vi.fn(),
    },
  });
  try {
    expect((await runner.run({ goal: "", routine: { name: "prefs" } })).status).toBe("ok");
    expect(samples.filter(s => s.stage === "inferStart")).toHaveLength(1);
    for (const stage of ["dispatch", "result"]) {
      expect(samples.filter(s => s.stage === stage).map(s => [s.ordinal, s.actionIndex]))
        .toEqual([[0, 0], [undefined, 1], [undefined, 2]]);
    }
  } finally {
    taskStore.close();
  }
});

it("times the model when recording a routine and skips inference on local replay", async () => {
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  const bundleId = "test.app";
  fence.recordFrame({ ...frame, frontmostBundleId: bundleId });
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  const runner = new CuaRunner({
    fence, taskStore, execution: { timing: sample => samples.push(sample) },
    adapter: { modelName: secret, async nextTurn({ onTiming }) {
      onTiming?.("firstDelta");
      return { interactionId: secret, calls: [click] };
    } },
    callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame }) {
        const { frameId, captureNtpMs } = basisFrame;
        const result = { type: "command.result", commandId: secret, status: "ok" } as const;
        if (action.kind === "inspect") return { ...result, axControls: {
          frameId, displayGeneration: 1, activeDisplayId: 1, bundleId, lineageId: secret,
          controls: [{ role: "AXButton", title: "Settings", enabled: true, bounds: { x1: 90, y1: 190, x2: 110, y2: 210 } }],
        } };
        fence.recordFrame({ ...basisFrame, frameId: frameId + 1, captureNtpMs: captureNtpMs + 100 });
        return { ...result, actionCompletedAtNtpMs: captureNtpMs + 50 };
      },
      dispatchConfirmAndAwaitDecision: vi.fn(),
    },
  });
  try {
    expect((await runner.run({ goal: secret, routine: { name: "prefs", goal: secret } })).status).toBe("ok");
    expect((await runner.run({ goal: "", routine: { name: "prefs" } })).status).toBe("ok");
    expect(samples.filter(s => ["inferStart", "firstDelta", "turnAccepted"].includes(s.stage)).map(s => s.stage))
      .toEqual(["inferStart", "firstDelta", "turnAccepted"]);
  } finally {
    taskStore.close();
  }
});

it("keeps only this connection's last 256 samples and drops late callbacks", () => {
  const ring = new TimingCollector();
  const timer = new ExecutionTiming(ring.record, "manual");
  const first = timer.beginAttempt();
  timer.mark("turnAccepted");
  first("candidate", 0);
  const command = timer.command(0, 0);
  const second = timer.beginAttempt();
  command("result", "ok");
  timer.mark("runEnd");
  second("streamEnd");
  timer.command()("dispatch");
  expect(ring.samples.map(event => event.stage)).toEqual([
    "inferStart", "turnAccepted", "nextInfer", "inferStart", "runEnd",
  ]);
  const oldWindow = ring.samples;
  for (let run = 0; run < 1_000; run++) {
    new ExecutionTiming(ring.record, "manual").mark("runEnd", { count: run });
  }
  expect(oldWindow).toHaveLength(5);
  expect(ring.samples.map(event => event.count)).toEqual(Array.from({ length: 256 }, (_, i) => i + 744));
  expect(new TimingCollector().samples).toEqual([]);
});

it("keeps the timing sink isolated from execution data and dispatch errors", () => {
  const ring = new TimingCollector();
  const timer = new ExecutionTiming(ring.record, "manual");
  const fields = { count: 1, text: "candidate-content-marker", raw: ["x"] };
  timer.mark("turnAccepted", fields);
  expect(JSON.stringify(ring.samples)).not.toContain(fields.text);
  const failing = new ExecutionTiming(() => { throw new Error("observer error"); }, "reuse");
  expect(() => failing.mark("runStart")).not.toThrow();
});

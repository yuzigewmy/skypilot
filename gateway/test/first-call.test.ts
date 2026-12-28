import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DispatchActionCallbacks,
} from "../src/cua-runner.js";
import type { ExecutionPolicy } from "../src/execution-policy.js";
import type { TimingSample } from "../src/execution-timing.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import { launchMacApplication, launchMacUrl } from "../src/macos-open.js";
import { Gpt62SolCuaAdapter } from "../src/openai-cua.js";
import type { CommandResultEnvelope, DesktopAction } from "../src/protocol.js";

vi.mock("../src/macos-open.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/macos-open.js")>(),
  launchMacApplication: vi.fn(), launchMacUrl: vi.fn(),
}));

const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 1, jpegBase64: "QUJD",
  widthPx: 800, heightPx: 600, supportsApplicationOpened: true };
const result = { type: "command.result", commandId: "receipt", status: "ok" } as const;
const fixture = { apiKey: "fixture", baseUrl: "https://fixture.invalid", modelName: "fake", reasoningEffort: "low" } as const;
const headers = { "content-type": "text/event-stream" };
const enabled = { prepareFirst: true, creditRenderWait: true };
const wait = { id: "wait-0", name: "wait", args: { milliseconds: 500, intent: "Render" } };
const click = { id: "click-0", name: "click", args: { x: 12, y: 34, intent: "Select row", done: true } };
const event = (delta: object, finish_reason?: string, index = 0) =>
  "data: " + JSON.stringify({ choices: [{ index, delta, finish_reason }] }) + "\n\n";
const part = (args: string, name?: string, id?: string, index = 0, choice = 0) =>
  event({ tool_calls: [{ index, id, function: { name, arguments: args } }] }, undefined, choice);
const tool = (call: CuaFunctionCall, index = 0) => part(JSON.stringify(call.args), call.name, call.id, index);
const end = event({}, "tool_calls");
const done = "data: [DONE]\n\n";

afterEach(() => { vi.restoreAllMocks(); });

it.each(["如何打开地图？", "打开地图"])("distinguishes a zero-tool answer from an unexecuted request (%s)", async goal => {
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const outputText = goal.endsWith("？") ? "可以使用聚焦搜索。" : "已打开地图";
  const nextTurn = vi.fn(async () => ({ interactionId: "answer", calls: [], outputText }));
  const runner = new CuaRunner({ fence, adapter: { modelName: "test", nextTurn }, callbacks: {
    dispatchAndAwaitResult: vi.fn(), dispatchConfirmAndAwaitDecision: vi.fn(),
  } });
  const outcome = await runner.run({ goal });
  expect(nextTurn).toHaveBeenCalledOnce();
  expect(outcome.stepsExecuted).toBe(0);
  if (goal.endsWith("？")) {
    expect(outcome).toMatchObject({ status: "ok", summary: outputText });
    expect(outcome.receipt).toBeUndefined();
  } else {
    expect(outcome).toMatchObject({ status: "ok", receipt: { kind: "info" } });
    expect(outcome.summary).toContain("未执行");
    expect(outcome.summary).not.toContain(outputText);
  }
});

it("reports progress at the step limit even if the model predicts success", async () => {
  const d = stream();
  await d.push(event({ content: "已打开并提交" }) + tool({ ...click, args: { ...click.args, done: false } }));
  const outcome = await d.finish();
  expect(d.history).toHaveLength(1);
  expect(outcome).toMatchObject({ stepsExecuted: 1, receipt: { kind: "paused" } });
  expect(outcome.summary).toContain("步数上限");
  expect(outcome.summary).toContain("已点击");
  expect(outcome.summary).not.toContain("已打开并提交");
});

function stream(options: {
  execution?: ExecutionPolicy;
  credit?: boolean;
  timing?: boolean;
  commandTimeoutMs?: number;
  callbacks?: Partial<DispatchActionCallbacks>;
  maxSteps?: number;
} = {}) {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const samples: TimingSample[] = [];
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  let wire!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { wire = c; } });
  const history: string[] = [];
  const commands: { action: DesktopAction; at: number }[] = [];
  const adapter = new Gpt62SolCuaAdapter({
    ...fixture, requireCompleteResponse: true,
    async fetchImpl(_, init) {
      history.push(String(init!.body));
      return history.length === 1 ? new Response(body, { headers }) :
        Response.json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
    },
  });
  const runner = new CuaRunner({
    fence, adapter, commandTimeoutMs: options.commandTimeoutMs, postActionFrameWaitMs: 1, freshFrameTimeoutMs: 20,
    execution: {
      ...(options.execution ?? enabled),
      ...(options.timing !== false && { timing: (s: TimingSample) => {
        samples.push(s);
        options.execution?.timing?.(s);
      } }),
    },
    callbacks: {
      dispatchConfirmAndAwaitDecision: async () => "approved",
      ...options.callbacks,
      async dispatchAndAwaitResult(command) {
        const { action } = command;
        commands.push({ action, at: now });
        if (options.callbacks?.dispatchAndAwaitResult) return options.callbacks.dispatchAndAwaitResult(command);
        if (action.kind === "wait") now += action.milliseconds;
        fence.recordFrame({ ...frame, frameId: commands.length + 1, captureNtpMs: Math.ceil(now) + 1, jpegBase64: "REVG" });
        return { ...result, actionCompletedAtNtpMs: now };
      },
    },
  });
  const run = runner.run({ goal: "Fixture", maxSteps: options.maxSteps ?? 1, allowRenderWaitCredit: options.credit ?? true });
  return {
    runner, fence, samples, commands, history, now: () => now,
    async push(data: string) {
      wire.enqueue(Buffer.from(data));
      await setImmediate();
    },
    finish(tail = end, at = 400) {
      now = at;
      if (tail) wire.enqueue(Buffer.from(tail));
      wire.close();
      return run;
    },
  };
}

it.each([false, true])("firstCallIsOnlyACandidate (prepareFirst=%s)", async prepareFirst => {
  const d = stream({ execution: { prepareFirst } });
  await d.push(tool(click));
  expect(d.commands).toEqual([]);
  const ready = d.samples.filter(s => s.stage === "candidate");
  const outcome = await d.finish();
  expect(ready).toMatchObject([{ ordinal: 0, attempt: 1, atMs: 100 }]);
  expect(outcome).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(d.commands).toMatchObject([{ action: { kind: "click", point: { x: 12, y: 34 } }, at: 400 }]);
  expect(d.samples.find(s => s.stage === "turnAccepted")?.atMs).toBe(400);
  expect(JSON.stringify(d.samples)).not.toContain("Select row");
});

it.each([
  ["default", {}, false, false, 500], ["timing only", {}, false, true, 500],
  ["no fixture", enabled, false, true, 500], ["no prepare", { creditRenderWait: true }, true, true, 500],
  ["no credit", { prepareFirst: true }, true, true, 500], ["credit", enabled, true, true, 200],
  ["no observer", enabled, true, false, 200],
] as const)("waitCreditNeverOverlapsEarlierAction (%s)", async (_, execution, credit, timing, remaining) => {
  const d = stream({ execution, credit, timing, maxSteps: 2 });
  await d.push(tool(wait));
  expect(d.commands).toEqual([]);
  expect(await d.finish()).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(d.commands).toEqual([{ action: { kind: "wait", milliseconds: remaining }, at: 400 }]);
  expect(d.now()).toBe(400 + remaining);
  expect(d.history).toHaveLength(2);
  const messages = JSON.parse(d.history[1]!).messages;
  expect(messages[2].tool_calls[0].function.arguments).toEqual(JSON.stringify(wait.args));
  expect(messages[3].tool_call_id).toBe(wait.id);
  expect(messages[4].content[0].text).toContain("wait(500ms) — Render");
  expect(messages[4].content[1].image_url.url).toContain("REVG");
});

it.each([
  ["clock reversal", 80, 500], ["floor elapsed time", 400.99, 200], ["fully elapsed", 800, 0],
] as const)("keeps one client receipt for %s", async (_, at, remaining) => {
  const d = stream({ maxSteps: 2 });
  await d.push(tool(wait));
  expect(await d.finish(end, at)).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(d.commands).toEqual([{ action: { kind: "wait", milliseconds: remaining }, at }]);
  expect(d.history).toHaveLength(2);
});

it("applies the existing command timeout cap before credit and never shortens the second wait", async () => {
  const d = stream({ commandTimeoutMs: 1400 });
  await d.push(tool(wait));
  await d.finish(tool({ ...wait, id: "second" }, 1) + end);
  expect(d.commands.map(c => c.action)).toEqual([
    { kind: "wait", milliseconds: 100 }, { kind: "wait", milliseconds: 400 },
  ]);
});

it.each([
  ["cut stream", ""], ["refusal", event({ refusal: "No" }) + end],
  ["text refusal", event({ content: "I cannot do that." }) + end],
  ["length", event({}, "length")], ["malformed event", "data: {bad}\n\n" + end],
  ["malformed tool tail", part("oops") + end], ["provider error", 'data: {"error":{"message":"offline"}}\n\n'],
  ["later broken call", part("{", "wait", "bad", 1) + end],
])("noEffectOnBrokenTail (%s)", async (_, tail) => {
  const d = stream();
  await d.push(tool(click));
  const outcome = await d.finish(tail);
  expect(d.commands).toEqual([]);
  expect(outcome.status).not.toBe("ok");
  expect(d.samples.some(s => s.stage === "turnAccepted")).toBe(false);
});

it.each(["revocation", "NACK", "display", "after approval"])("drops a prepared click on %s", async cause => {
  let active = true;
  const d = stream({ callbacks: {
    isActive: () => active,
    async dispatchConfirmAndAwaitDecision() { active = false; return "approved"; },
  } });
  await d.push(tool(cause === "after approval" ? { ...click, args: { ...click.args, intent: "Delete" } } : click));
  if (cause === "revocation") active = false;
  if (cause === "NACK") d.fence.recordNack({ revision: 1, latestValidFrameId: 1, scope: "pointer" });
  if (cause === "display") d.fence.recordFrame({ ...frame, frameId: 2, displayGeneration: 2 });
  expect((await d.finish()).status).not.toBe("ok");
  expect(d.commands).toEqual([]);
});

it.each([false, true])("readyDoesNotDuplicatePreview (interrupted=%s)", async interrupted => {
  const updates: string[] = [];
  let finish!: (reply: CommandResultEnvelope) => void;
  let id: string | undefined;
  const d = stream({ callbacks: {
    dispatchAndAwaitResult: ({ preview, signal }) => new Promise(resolve => {
      finish = resolve;
      id = preview!.id;
      signal.addEventListener("abort", () => resolve({ ...result, status: "cancelled_by_user" }));
    }),
    updatePreview(commandId, op) {
      expect(commandId).toBe(id);
      updates.push(op);
      if (op === "ready") finish(result);
    },
  } });
  await d.push(tool({ id: "draft", name: "type", args: {
    clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" },
    intent: "Draft", text: "上海", done: true,
  } }));
  expect(updates).toEqual(["delta"]);
  const outcome = await d.finish(interrupted ? "" : end);
  expect(outcome.status).toBe(interrupted ? "error" : "ok");
  expect(updates).toEqual(interrupted ? ["delta"] : ["delta", "ready"]);
  expect(d.commands).toMatchObject([{ action: { kind: "type" }, at: 100 }]);
  expect(d.samples.some(s => s.stage === "candidate")).toBe(false);
});

it("committedFakeOverlapsButUncommittedClickWaits", async () => {
  const d = stream();
  const target: number[] = [];
  const fake = {
    actionCommitted(ordinal: number, call: CuaFunctionCall) {
      if (ordinal === 0 && call.name === "click" && call.args.x === 12 && call.args.y === 34) target.push(d.now());
    },
  };
  await d.push(tool(click));
  fake.actionCommitted(0, click);
  expect(target).toEqual([100]);
  expect(d.commands).toEqual([]);
  await d.finish();
  expect(d.commands.map(c => c.at)).toEqual([400]);
});

async function candidates(data: string, splitBytes = false) {
  const calls: CuaFunctionCall[] = [];
  const adapter = new Gpt62SolCuaAdapter({ ...fixture, fetchImpl: async () => new Response(
    splitBytes ? new ReadableStream({ start(c) {
      for (const octet of Buffer.from(data + end)) c.enqueue(Uint8Array.of(octet));
      c.close();
    } }) : data + end, { headers },
  ) });
  const turn = await adapter.nextTurn({ goal: "fixture", onFirstCandidate: call => calls.push(call) });
  return { calls, turn };
}

it("parses a split UTF-8 flat object once despite quoted braces, escaped quotes and interleaved calls", async () => {
  const args = { ...click.args, intent: '选🚀 } \\"x": { [ ' };
  const raw = JSON.stringify(args);
  const data = part(raw.slice(0, 1), "cl", "click") + tool(wait, 1) +
    part(raw[1]!, "ick", "-0") + raw.slice(2).split("").map(c => part(c)).join("");
  const { calls, turn } = await candidates(data, true);
  expect(calls).toEqual([{ ...click, args }]);
  expect(turn.calls).toEqual([{ ...click, args }, wait]);
  expect(calls[0]!.args).not.toBe(turn.calls[0]!.args);
});

it.each([
  ["wait", { milliseconds: 100, intent: "go" }],
  ["wait", { milliseconds: 5000, intent: "go" }],
  ["move", { x: 0, y: 1000, intent: "go" }],
  ["inspect_active_window", { intent: "inspect" }],
  ["inspect_active_window", { x: 4, y: 6, intent: "inspect" }],
] as const)("recognizes only canonical %s fields (%j)", async (name, args) => {
  const call = { id: "a", name, args };
  expect((await candidates(tool(call))).calls).toEqual([call]);
});

it("bounds the raw candidate at 4096 UTF-8 bytes", async () => {
  const raw = JSON.stringify({ milliseconds: 500, intent: "行" });
  const limit = raw.padStart(raw.length + 4096 - Buffer.byteLength(raw));
  expect((await candidates(part(limit, "wait", "a"))).calls).toHaveLength(1);
  expect((await candidates(part(" " + limit, "wait", "a"))).calls).toHaveLength(0);
});

it.each([
  part(JSON.stringify(wait.args), "wait"), tool(wait, 1), part(JSON.stringify(wait.args), "wait", "a", 0, 1),
  part('{"milliseconds":100,"milliseconds":500,"intent":"go"}', "wait", "a"),
  part('{"milliseconds":500,"intent":"go",', "wait", "a") + part('"\\u006dilliseconds":500}'),
  part('{"milliseconds":500,"intent":"go","safety_decision":{"decision":"allow"}}', "wait", "a"),
  part('{"milliseconds":500,"intent":"go","other":true}', "wait", "a"),
  part('{"milliseconds":500,"intent":"  "}', "wait", "a"),
  part('{"milliseconds":500,"intent":"\\ud800"}', "wait", "a"),
  part('{"milliseconds":500.1,"intent":"go"}', "wait", "a"),
  part('{"milliseconds":99,"intent":"go"}', "wait", "a"),
  part('{"milliseconds":5001,"intent":"go"}', "wait", "a"),
  part('{"milliseconds":"500","intent":"go"}', "wait", "a"),
  part('{"seconds":1,"intent":"go"}', "wait", "a"),
  part('{"x":1,"intent":"go"}', "click", "a"),
  part('{"x":1001,"y":5,"intent":"go"}', "move", "a"),
  part('{"x":1,"y":-1,"intent":"go"}', "click", "a"),
  part('{"x":1.2,"y":5,"intent":"go"}', "click", "a"),
  part('{"x":1,"y":5,"intent":"go","done":"true"}', "click", "a"),
  part('{"x":1,"y":5,"intent":"go"}', "double_click", "a"),
  part('{"y":2,"intent":"inspect"}', "inspect_active_window", "a"),
])("does not normalize invalid raw fields into candidates (%#)", async data => {
  expect((await candidates(data)).calls).toEqual([]);
});

it.each([
  ["earlier action", tool(click) + tool(wait, 1), end],
  ["revised id", tool(wait), part("", "", " ") + end],
  ["revised name", tool(wait), part("", " ") + end],
  ["unverified finish", tool(wait), done],
  ["late escaped duplicate", part('{"milliseconds":500,"intent":"Render",', "wait", "a"), part('"\\u006dilliseconds":500}') + end],
])("keeps the full wait on %s", async (_, data, tail) => {
  const d = stream();
  await d.push(data!);
  expect((await d.finish(tail)).status).toBe("ok");
  expect(d.commands.at(-1)!.action).toEqual({ kind: "wait", milliseconds: 500 });
});

it.each(["mutated object", "id", "intent", "ordinal", "confirmation", "block", "repeated candidate"])(
  "compares a copied first call to the final batch (%s)", async change => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const fence = new CausalFrameFence();
    fence.recordFrame(frame);
    const dispatch = vi.fn<DispatchActionCallbacks["dispatchAndAwaitResult"]>(async () => result);
    const confirm = vi.fn<DispatchActionCallbacks["dispatchConfirmAndAwaitDecision"]>(async () => "approved");
    const runner = new CuaRunner({
      fence, execution: enabled,
      adapter: { modelName: "fake", async nextTurn(request) {
        const call: CuaFunctionCall = structuredClone(wait);
        request.onStreamStart?.();
        request.onFirstCandidate?.(call);
        if (change === "mutated object") call.args.milliseconds = 600;
        if (change === "id") call.id = "new";
        if (change === "intent") call.args.intent = "later";
        if (change === "confirmation" || change === "block") {
          call.args.safety_decision = { decision: change === "block" ? "block" : "require_confirmation" };
        }
        if (change === "repeated candidate") request.onFirstCandidate?.(call);
        now = 400;
        return { interactionId: "a", calls: change === "ordinal" ? [click, call] : [call] };
      } },
      callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: confirm },
    });
    const outcome = await runner.run({ goal: "Fixture", maxSteps: 1, allowRenderWaitCredit: true });
    if (change === "block") {
      expect(outcome.status).toBe("blocked_safety");
      expect(dispatch).not.toHaveBeenCalled();
    } else {
      expect(confirm).toHaveBeenCalledTimes(change === "confirmation" ? 1 : 0);
      expect(dispatch.mock.calls.at(-1)![0].action).toEqual({
        kind: "wait", milliseconds: change === "mutated object" ? 600 : 500,
      });
    }
  },
);

it("cannot credit an interval shared with a superseded command awaiting its receipt", async () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  let settle!: (result: CommandResultEnvelope) => void;
  const old = new Promise<CommandResultEnvelope>(resolve => { settle = resolve; });
  const actions: DesktopAction[] = [];
  const runner = new CuaRunner({
    fence, execution: enabled,
    adapter: { modelName: "fake", async nextTurn(request) {
      request.onStreamStart?.();
      if (request.goal === "old") return { interactionId: "old", calls: [click] };
      request.onFirstCandidate?.(wait);
      now = 400;
      return { interactionId: "new", calls: [wait] };
    } },
    callbacks: {
      dispatchConfirmAndAwaitDecision: vi.fn(),
      async dispatchAndAwaitResult({ action }) {
        actions.push(action);
        return action.kind === "click" ? old : result;
      },
    },
  });
  const earlier = runner.run({ goal: "old", maxSteps: 1 });
  await setImmediate();
  const later = runner.run({ goal: "new", allowRenderWaitCredit: true, maxSteps: 1 });
  await setImmediate();
  settle(result);
  await Promise.all([earlier, later]);
  expect(actions.at(-1)).toEqual({ kind: "wait", milliseconds: 500 });
});

it.each([
  { id: 123, index: 0 }, { id: "a", index: null }, { id: "a", index: 0, type: "custom" },
])("does not coerce malformed tool metadata into a candidate (%j)", async metadata => {
  const data = event({ tool_calls: [{ ...metadata, function: { name: "wait", arguments: JSON.stringify(wait.args) } }] });
  expect((await candidates(data)).calls).toEqual([]);
});

it.each([true, false])("preserves malformed fragment handling with timing (strict=%s)", async requireCompleteResponse => {
  const data = event({ tool_calls: [{ index: 0, id: "a", function: { name: "wait", arguments: 123 } }] });
  const adapter = new Gpt62SolCuaAdapter({ ...fixture, requireCompleteResponse,
    fetchImpl: async () => new Response(data + end, { headers }) });
  for (const onTiming of [undefined, vi.fn()]) {
    const turn = adapter.nextTurn({ goal: "Fixture", onTiming });
    if (requireCompleteResponse) await expect(turn).rejects.toThrow("Invalid CUA arguments");
    else expect((await turn).calls).toEqual([{ id: "a", name: "wait", args: {} }]);
  }
});

it("does not accept a click with a textual refusal into the manual SSE adapter history", async () => {
  const data = tool(click) + event({ content: "I cannot do that." }) + end;
  const adapter = new Gpt62SolCuaAdapter({ ...fixture, fetchImpl: async () => new Response(data, { headers }) });
  await expect(adapter.nextTurn({ goal: "Fixture", onFirstCandidate: vi.fn() })).rejects.toThrow("Refused CUA stream");
});

it.each(["inspection", "confirmation"])("rechecks authority before %s", async operation => {
  let active = true;
  const dispatch = vi.fn<DispatchActionCallbacks["dispatchAndAwaitResult"]>(async () => result);
  const confirm = vi.fn<DispatchActionCallbacks["dispatchConfirmAndAwaitDecision"]>(async () => "approved");
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const call = operation === "inspection" ? { id: "a", name: "inspect_active_window", args: { intent: "Inspect" } } :
    { ...click, args: { ...click.args, intent: "Delete" } };
  const runner = new CuaRunner({
    fence, execution: { ...enabled, timing(s) { if (s.stage === "turnAccepted") active = false; } },
    adapter: new Gpt62SolCuaAdapter({ ...fixture, fetchImpl: async () => new Response(tool(call) + end, { headers }) }),
    callbacks: { isActive: () => active, dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: confirm },
  });
  expect((await runner.run({ goal: "Fixture", maxSteps: 1 })).status).toBe("cancelled_by_user");
  expect(confirm).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("loses wait credit and rechecks authorization if the final call adds a confirmation", async () => {
  let active = true;
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const dispatch = vi.fn<DispatchActionCallbacks["dispatchAndAwaitResult"]>(async () => result);
  const runner = new CuaRunner({
    fence, execution: enabled,
    adapter: { modelName: "fake", async nextTurn(request) {
      request.onStreamStart?.();
      request.onFirstCandidate?.(wait);
      return { interactionId: "a", calls: [{ ...wait, args: {
        ...wait.args, safety_decision: { decision: "require_confirmation" },
      } }] };
    } },
    callbacks: {
      isActive: () => active, dispatchAndAwaitResult: dispatch,
      async dispatchConfirmAndAwaitDecision() { active = false; return "approved"; },
    },
  });
  expect((await runner.run({ goal: "Fixture", maxSteps: 1, allowRenderWaitCredit: true })).status).toBe("cancelled_by_user");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps the full wait between a held modifier and its release", async () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const actions: DesktopAction[] = [];
  const runner = new CuaRunner({
    fence, execution: enabled,
    adapter: { modelName: "fake", async nextTurn(request) {
      request.onStreamStart?.();
      if (!request.previousInteractionId) return { interactionId: "first", calls: [
        { name: "hold", id: "hold", args: { x: 10, y: 10, keys: ["shift"] } },
      ] };
      request.onFirstCandidate?.(wait);
      now = 400;
      return { interactionId: "second", calls: [wait] };
    } },
    callbacks: {
      dispatchConfirmAndAwaitDecision: vi.fn(),
      async dispatchAndAwaitResult({ action }) {
        actions.push(action);
        fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: now + 1, jpegBase64: "REVG" });
        return result;
      },
    },
  });
  await runner.run({ goal: "Fixture", maxSteps: 2, allowRenderWaitCredit: true });
  expect(actions).toMatchObject([{ kind: "hold" }, { kind: "wait", milliseconds: 500 }, { kind: "release" }]);
});

it("never applies the cancelled attempt's wait to a pointer retry", async () => {
  vi.useFakeTimers();
  try {
    const fence = new CausalFrameFence();
    const original = { ...frame, frontmostBundleId: "fixture.maps" };
    fence.recordFrame(original);
    const actions: DesktopAction[] = [];
    let attempts = 0;
    const runner = new CuaRunner({
      fence, execution: { ...enabled, recoverPointer: true }, autoInspectOnStart: true,
      adapter: { modelName: "fake", async nextTurn(request) {
        request.onStreamStart?.();
        if (++attempts === 1) {
          request.onFirstCandidate?.(wait);
          const nack = { type: "input.nack", scope: "pointer", revision: 1,
            latestValidFrameId: 2, observedAtNtpMs: 2 } as const;
          fence.recordNack(nack);
          runner.notifyNack(nack);
          const fresh = { ...original, frameId: 2, captureNtpMs: 3 };
          fence.recordFrame(fresh);
          runner.notifyFrameRecorded(fresh);
        }
        return { interactionId: "attempt", calls: [wait] };
      } },
      callbacks: {
        dispatchConfirmAndAwaitDecision: vi.fn(),
        async dispatchAndAwaitResult({ action, basisFrame }) {
          actions.push(action);
          if (action.kind === "inspect") return { ...result, axControls: {
            frameId: basisFrame.frameId, displayGeneration: 1, activeDisplayId: 1,
            bundleId: original.frontmostBundleId, lineageId: "fixture-window", controls: [],
          } };
          return result;
        },
      },
    });
    const run = runner.run({ goal: "Fixture", maxSteps: 2, allowPointerRecovery: true, allowRenderWaitCredit: true });
    await vi.advanceTimersByTimeAsync(600);
    await run;
    expect(attempts).toBe(2);
    expect(actions).toMatchObject([{ kind: "inspect" }, { kind: "inspect" }, { kind: "wait", milliseconds: 500 }]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([part(" ") + end, done])("checks authorization after approval even without a verified candidate (%#)", async tail => {
  let active = true;
  const d = stream({ callbacks: {
    isActive: () => active,
    async dispatchConfirmAndAwaitDecision() { active = false; return "approved"; },
  } });
  await d.push(tool({ ...click, args: { ...click.args, intent: "Delete" } }));
  expect((await d.finish(tail)).status).toBe("cancelled_by_user");
  expect(d.commands).toEqual([]);
});

it("rechecks authorization after the wait before dispatching a subsequent click", async () => {
  let active = true;
  const d = stream({ callbacks: {
    isActive: () => active,
    async dispatchAndAwaitResult() { active = false; return result; },
  } });
  await d.push(tool(wait));
  expect((await d.finish(tool(click, 1) + end)).status).toBe("cancelled_by_user");
  expect(d.commands).toEqual([{ action: { kind: "wait", milliseconds: 200 }, at: 400 }]);
});

it.each([
  [event({ tool_calls: [{ index: 0, id: 0 }] }) + part(JSON.stringify(wait.args), "wait"), end],
  [tool(wait), event({ tool_calls: [{ index: 0, type: "custom" }] }) + end],
])("disqualifies metadata-only revisions before and after readiness (%#)", async (head, tail) => {
  const d = stream();
  await d.push(head!);
  expect((await d.finish(tail)).status).toBe("ok");
  expect(d.commands).toEqual([{ action: { kind: "wait", milliseconds: 500 }, at: 400 }]);
});

it.each([0, 1])("does not let a second choice zero hide a refusal behind choice %i", async index => {
  const d = stream();
  await d.push(tool(click));
  const tail = "data: " + JSON.stringify({ choices: [
    { index, delta: { content: "other" } }, { index: 0, delta: { refusal: "No" } },
  ] }) + "\n\n" + end;
  expect((await d.finish(tail)).status).toBe("error");
  expect(d.commands).toEqual([]);
});

it.each(["none", "before receipt", "after receipt"])(
  "requires a new frame after an untimed receipt for a fully credited wait (%s)", async capture => {
    const newer = { ...frame, frameId: 2, captureNtpMs: 2, jpegBase64: "REVG" };
    const d = stream({ maxSteps: 2, callbacks: {
      async dispatchAndAwaitResult() {
        if (capture === "before receipt") d.fence.recordFrame(newer);
        return result;
      },
    } });
    await d.push(tool(wait));
    const pending = d.finish(end, 800);
    await setImmediate();
    if (capture === "after receipt") {
      d.fence.recordFrame(newer);
      d.runner.notifyFrameRecorded(newer);
    }
    const outcome = await pending;
    expect(d.commands).toEqual([{ action: { kind: "wait", milliseconds: 0 }, at: 800 }]);
    if (capture === "after receipt") {
      expect(outcome.status).toBe("ok");
      expect(d.history).toHaveLength(2);
      expect(d.history[1]).toContain("REVG");
    } else {
      expect(outcome.reason).toBe("post_action_frame_timeout");
      expect(d.history).toHaveLength(1);
    }
  },
);

it("rechecks authorization between the client open receipt and the local launcher", async () => {
  let active = true;
  const d = stream({ callbacks: {
    isActive: () => active,
    async dispatchAndAwaitResult({ action }) {
      if (action.kind === "authorize_open") active = false;
      return result;
    },
  } });
  await d.push(tool(wait));
  const outcome = await d.finish(tool({ name: "open_application_or_url", id: "app", args: { appName: "Fixture" } }, 1) + end);
  expect(d.commands.map(c => c.action.kind)).toEqual(["wait", "authorize_open"]);
  expect(launchMacApplication).not.toHaveBeenCalled();
  expect(launchMacUrl).not.toHaveBeenCalled();
  expect(outcome.status).toBe("cancelled_by_user");
});

it("rechecks authorization after waiting for a new frame before inspection", async () => {
  let active = true;
  const d = stream({ callbacks: {
    isActive: () => active,
    async dispatchAndAwaitResult() { return { ...result, actionCompletedAtNtpMs: 600 }; },
  } });
  await d.push(tool(wait));
  const pending = d.finish(tool({ name: "inspect_active_window", id: "i", args: { intent: "Check" } }, 1) + end);
  await setImmediate();
  active = false;
  const fresh = { ...frame, frameId: 2, captureNtpMs: 601 };
  d.fence.recordFrame(fresh);
  d.runner.notifyFrameRecorded(fresh);
  expect((await pending).status).toBe("cancelled_by_user");
  expect(d.commands.map(c => c.action.kind)).toEqual(["wait"]);
});

it.each([
  ["inspect_active_window", "revoke"], ["inspect_active_window", "microtask"],
  ["inspect_active_window", "abort"], ["draw_screen_annotation", "microtask"], ["click", "microtask"],
] as const)("checks ownership after postFrame before %s (%s)", async (name, change) => {
  let active = true;
  const d = stream({
    execution: { ...enabled, timing(sample) {
      if (sample.stage !== "postFrame") return;
      if (change === "abort") d.runner.abortActive();
      else if (change === "microtask") queueMicrotask(() => { active = false; });
      else active = false;
    } },
    callbacks: {
      isActive: () => active,
      async dispatchAndAwaitResult() {
        d.fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 601, sentAtNtpMs: 602 });
        return { ...result, actionCompletedAtNtpMs: 600 };
      },
    },
  });
  const initial = name === "click" ? click : wait;
  const args = name === "click" ? click.args : name === "draw_screen_annotation" ?
    { kind: "circle", targetDescription: "Row" } : { intent: "Check" };
  await d.push(tool(initial));
  const outcome = await d.finish(tool({ id: "next", name, args }, 1) + end);
  expect(d.samples.filter(s => s.stage === "postFrame")).toHaveLength(1);
  expect(d.commands.map(c => c.action.kind)).toEqual([initial.name]);
  expect(outcome.status).toBe("cancelled_by_user");
});

it.each(["promise", "empty", "twice", "question", "already open", "already filled", "missing", "permission",
  "pending", "cancelled", "budget", "time limit", "after write", "no text", "wrong field", "unclear", "switch", "display"])("emptyExecutionTurn: %s", async mode => {
  const goal = mode === "question" ? "怎么输入上海" : mode === "already open" ? "打开地图" : "在搜索框输入上海";
  const fence = new CausalFrameFence();
  fence.recordFrame({ ...frame, frontmostBundleId: mode === "already open" ? "com.apple.Maps" : "test.editor" });
  const value = mode === "already filled" || mode === "wrong field" ? "上海" : "";
  const axSnapshot = mode === "wrong field" ? 'TREE:\nAXTextArea "正文" value="上海" [focused] @(100,100)' : 'TREE:\nAXSearchField "搜索" value="' + value + '" [focused] @(100,100)';
  const controller = new AbortController();
  const write = { id: "write", name: "type", args: { text: "上海", done: mode !== "after write" } };
  const actions: DesktopAction[] = [];
  const requests: CuaTurnRequest[] = [];
  const progress = { goal, activeMs: 0, ...(mode === "pending" && { pendingEffect: { frameId: 1, commandId: "earlier" } }) };
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true,
    adapter: { modelName: "test", async nextTurn(request) {
      requests.push(request);
      if (mode === "cancelled") controller.abort();
      if (mode === "time limit") progress.activeMs = 600010;
      if (mode === "switch" || mode === "display") fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 6,
        displayGeneration: mode === "display" ? 2 : 1, frontmostBundleId: mode === "switch" ? "test.other" : "test.editor" });
      const perform = mode === "after write" ? requests.length === 1 : mode !== "twice" && requests.length === 2;
      const outputText = mode === "no text" ? undefined : mode === "unclear" ? "好像没有可用的搜索框。"
        : mode === "empty" ? "" : mode === "missing" ? "没找到搜索框，请指定目标。"
        : mode === "permission" ? "请先授予权限。" : "好的，我来处理。";
      return { interactionId: String(requests.length), calls: perform ? [write] : [], outputText };
    } },
    callbacks: {
      dispatchConfirmAndAwaitDecision: vi.fn(),
      async dispatchAndAwaitResult({ action }) {
        if (action.kind === "inspect") return { ...result, axSnapshot };
        actions.push(action);
        fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 3, jpegBase64: "REVG", frontmostBundleId: "test.editor" });
        return { ...result, actionCompletedAtNtpMs: 2 };
      },
    },
  });
  const outcome = await runner.run({ goal, progress, signal: controller.signal, maxSteps: mode === "budget" ? 1 : 4 });
  const corrected = ["promise", "empty", "twice", "no text", "wrong field"].includes(mode);
  expect(requests).toHaveLength(corrected || mode === "after write" ? 2 : 1);
  expect(actions.map(action => action.kind)).toEqual(["promise", "empty", "after write", "no text", "wrong field"].includes(mode) ? ["type"] : []);
  if (corrected) {
    expect(requests[1]?.goal).toBe(goal);
    expect(requests[1]?.screenshot).toEqual(requests[0]?.screenshot);
    expect(requests[1]?.promptMetadata).toContain(mode === "wrong field" ? "AXTextArea" : "AXSearchField");
    expect(requests[1]?.promptMetadata).toContain("No action");
  }
  if (corrected) expect(progress).toMatchObject({ requests: 2, retries: 1 });
  if (mode === "twice") {
    expect(outcome.executed).toBe(false);
    expect(outcome.receipt?.kind).not.toBe("success");
    expect(outcome.summary).toContain("未执行，未取得下一步操作");
  }
  if (mode === "time limit") expect(progress).toMatchObject({ paused: "active_time" });
  if (mode === "already open") expect(outcome.evidence).toBe("application");
  if (mode === "already filled") expect(outcome.summary).toContain("已符合");
  if (mode === "cancelled") expect(outcome.status).toBe("cancelled_by_user");
});

it.each(["empty", "promise", "twice", "filled", "partial", "other", "absent", "ambiguous", "disabled", "wrong field",
  "missing", "English", "back", "wrong text", "other point", "enter", "batch", "invalid", "center"])(
  "emptyExecutionTurn checks a missed field on the fresh observation (%s)", async mode => {
    const fence = new CausalFrameFence();
    const fresh = { ...frame, frameId: 2, captureNtpMs: 2, frontmostBundleId: "maps" };
    fence.recordFrame(fresh);
    const goal = mode === "English" ? "Type Shanghai into the search box." : "在搜索框输入“上海”";
    const instruction = "Check the current field first. User request: " + goal;
    const text = mode === "English" ? "Shanghai" : "上海";
    const value = mode === "filled" ? text : mode === "partial" ? "上" : mode === "other" ? "北京" : "";
    const role = mode === "wrong field" ? 'AXTextField "地址"' : 'AXSearchField "搜索"';
    const field = role + (mode === "absent" ? "" : ' value="' + value + '"') +
      (mode === "disabled" ? " [disabled]" : "") + " [focused] @(400,310)";
    const axSnapshot = "TREE:\n" + field + (mode === "ambiguous" ? "\n" + field : "");
    const actions: DesktopAction[] = [];
    const requests: CuaTurnRequest[] = [];
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true, postActionFrameWaitMs: 0,
      adapter: { modelName: "fixture", async nextTurn(request) {
        requests.push(request);
        if (requests.length === 1 || mode === "twice") {
          if (mode === "back") {
            for (const next of [{ ...fresh, frameId: 3, frontmostBundleId: "other" }, { ...fresh, frameId: 4 }]) {
              fence.recordFrame(next);
              runner.notifyFrameRecorded(next);
            }
          }
          const outputText = mode === "promise" ? "我来处理。" : mode === "missing" ? "请先选择窗口。" : "";
          return { interactionId: "first", calls: [], outputText };
        }
        const write = { id: "field", name: "type", args: {
          text: mode === "wrong text" ? "北京" : text, ...(mode === "other point" && { x: 2, y: 3 }),
          ...(mode === "invalid" && { x: 2 }), ...(mode === "center" && { x: 400, y: 310, clear_before_typing: true }),
          press_enter: mode === "enter", done: mode !== "enter",
        } };
        return { interactionId: "next", calls: mode === "batch" ? [write, click] : [write] };
      } },
      callbacks: {
        dispatchConfirmAndAwaitDecision: vi.fn(),
        async dispatchAndAwaitResult({ action }) {
          if (action.kind === "inspect") return { ...result, axSnapshot };
          actions.push(action);
          return result;
        },
      },
    });
    const outcome = await runner.run({ goal: instruction, progress: { goal }, afterFrameId: 1, maxSteps: 3 });
    const fill = ["empty", "promise", "English", "enter", "center"].includes(mode);
    const retry = fill || ["twice", "wrong text", "other point", "batch", "invalid"].includes(mode);
    expect(requests).toHaveLength(retry ? 2 : 1);
    if (retry) {
      expect(requests[1]?.goal).toBe(instruction);
      expect(requests[1]?.promptMetadata).toContain(field);
      expect(requests[1]?.screenshot).toEqual(requests[0]?.screenshot);
    }
    expect(actions).toEqual(fill ? [expect.objectContaining({ kind: "type", text, pressEnter: false })] : []);
    if (mode === "center") expect(actions[0]).toEqual({ kind: "type", text, pressEnter: false, clearFirst: false });
    expect(outcome.evidence).toBe(mode === "filled" ? "goal" : undefined);
    if (mode === "filled") expect(outcome.summary).toContain("已符合");
    if (mode === "twice") expect(outcome.executed).toBe(false);
  },
);

it.each(["same", "window", "focus", "partial", "filled", "first filled", "first partial"])(
  "emptyExecutionTurn rechecks a missed field that changed during the decision (%s)", async mode => {
    const fence = new CausalFrameFence();
    const fresh = { ...frame, frameId: 2, activeDisplayId: 1, frontmostBundleId: "maps" };
    fence.recordFrame(fresh);
    const goal = "在搜索框输入上海";
    let requests = 0;
    const reads: number[] = [];
    const writes: string[] = [];
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true, postActionFrameWaitMs: 0,
      adapter: { modelName: "fixture", async nextTurn() {
        if (++requests === (mode.startsWith("first") ? 1 : 2)) {
          const updated = { ...fresh, frameId: 3, changedRect: { x1: 300, y1: 270, x2: 500, y2: 350 } };
          fence.recordFrame(updated);
          runner.notifyFrameRecorded(updated);
        }
        const write = { name: "type", id: "edit", args: { text: "上海", done: true } };
        return { interactionId: "field", outputText: "", calls: requests === 1 ? [] : [write] };
      } },
      callbacks: {
        dispatchConfirmAndAwaitDecision: vi.fn(),
        async dispatchAndAwaitResult({ action, basisFrame }) {
          if (action.kind !== "inspect") { writes.push(action.kind); return result; }
          const id = basisFrame.frameId;
          reads.push(id);
          const value = id === 2 ? "" : mode.endsWith("filled") ? "上海" : mode.endsWith("partial") ? "上" : "";
          const field = id === 3 && mode === "focus" ? 'AXTextField "电话"' : 'AXSearchField "搜索"';
          return { ...result, axSnapshot: 'TREE:\n' + field + ' value="' + value + '" [focused] @(400,310)',
            axControls: { frameId: id, activeDisplayId: 1, displayGeneration: 1, controls: [], bundleId: "maps",
              lineageId: id === 3 && mode === "window" ? "other" : "original" } };
        },
      },
    });
    const outcome = await runner.run({ goal: "Check the current field. " + goal, progress: { goal }, afterFrameId: 1 });
    expect(reads).toEqual([2, 3]);
    expect(writes).toEqual(mode === "same" ? ["type"] : []);
    expect(requests).toBe(mode.startsWith("first") ? 1 : 2);
    expect(outcome.evidence).toBe(mode.endsWith("filled") ? "goal" : undefined);
  },
);

it.each(["same", "app", "back", "display", "preview", "preview back", "confirmation", "confirmed"])(
  "emptyExecutionTurn keeps the correction on its original surface (%s)", async mode => {
    const fence = new CausalFrameFence();
    const initial = { ...frame, activeDisplayId: 1, frontmostBundleId: "test.editor" };
    fence.recordFrame(initial);
    const goal = mode.startsWith("preview") ? "在搜索框输入上海" : "点击第一个结果";
    const sent: string[] = [];
    const confirm = mode === "confirmation" || mode === "confirmed";
    const stayed = mode === "same" || mode === "confirmed";
    let requests = 0;
    const runner = new CuaRunner({
      fence, execution: { ...enabled, visualOverlap: true, recoverPointer: true },
      adapter: { modelName: "fixture", async nextTurn(request) {
        if (++requests !== 2) return { interactionId: "promise", calls: [], outputText: "好的，我来处理。" };
        await setImmediate();
        const moved = { ...initial, frameId: 2, captureNtpMs: 2,
          activeDisplayId: mode === "display" ? 2 : 1,
          frontmostBundleId: stayed || confirm || mode === "display" ? "test.editor" : "test.other" };
        for (const fresh of mode.endsWith("back") ? [moved, { ...initial, frameId: 3, captureNtpMs: 3 }] : [moved]) {
          fence.recordFrame(fresh);
          runner.notifyFrameRecorded(fresh);
        }
        if (mode.startsWith("preview")) {
          const action = { kind: "type", point: { x: 310, y: 300 }, text: "", clearFirst: false, pressEnter: false } as const;
          request.onToolPreview?.({ op: "begin", action });
          request.onToolPreview?.({ op: "delta", action: { ...action, text: "上海" } });
        }
        return { interactionId: "next", calls: [confirm ? {
          ...click, args: { ...click.args, safety_decision: { decision: "require_confirmation" } },
        } : click] };
      } },
      callbacks: {
        async dispatchConfirmAndAwaitDecision() {
          if (!stayed) {
            const fresh = { ...initial, frameId: 3, captureNtpMs: 3, frontmostBundleId: "test.other" };
            fence.recordFrame(fresh);
            runner.notifyFrameRecorded(fresh);
          }
          return "approved";
        },
        updatePreview: (_, op) => { sent.push(op); },
        async dispatchAndAwaitResult({ action, preview }) {
          if (action.kind !== "inspect") sent.push(preview ? "begin" : action.kind);
          return result;
        },
      },
    });
    const outcome = await runner.run({ goal, progress: { goal }, maxSteps: 4, allowPointerRecovery: true });
    expect(requests).toBe(2);
    expect(sent).toEqual(stayed ? ["click"] : []);
    expect(outcome.status).toBe(stayed ? "ok" : "cancelled_by_user");
  },
);

it.each([
  ["我现在还不能确定目标。", false],
  ["我现在看不到搜索框。", false],
  ["我现在需要你先选择输入框。", false],
  ["好的，我来处理，但需要先解锁屏幕。", false],
  ["好的，请告诉我应在哪个窗口输入。", false],
  ["好的，当前页面没有输入框。", false],
  ["I’ll need permission to access this window.", false],
  ["没问题，我来处理。", true],
  ["稍等，我来处理。", true],
  ["Sure, I’ll enter Shanghai.", true],
] as const)("emptyExecutionTurn distinguishes a commitment from a missing requirement (%s)", async (outputText, retry) => {
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const nextTurn = vi.fn(async () => ({ interactionId: "answer", calls: [], outputText }));
  const runner = new CuaRunner({ fence, adapter: { modelName: "test", nextTurn }, callbacks: {
    dispatchAndAwaitResult: vi.fn(), dispatchConfirmAndAwaitDecision: vi.fn(),
  } });
  await runner.run({ goal: "在搜索框输入上海" });
  expect(nextTurn).toHaveBeenCalledTimes(retry ? 2 : 1);
});

it.each(['AXTextArea "搜索"', 'AXSearchField "搜索"'])("emptyExecutionTurn accepts a matching read-only field (%s)", async role => {
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const nextTurn = vi.fn(async () => ({ interactionId: "answer", calls: [], outputText: "" }));
  const disabled = role.startsWith("AXSearchField") ? " [disabled]" : "";
  const runner = new CuaRunner({ fence, autoInspectOnStart: true, adapter: { modelName: "test", nextTurn }, callbacks: {
    dispatchAndAwaitResult: async () => ({ ...result, axSnapshot: 'TREE:\n' + role + ' value="上海"' + disabled + " [focused]" }),
    dispatchConfirmAndAwaitDecision: vi.fn(),
  } });
  expect((await runner.run({ goal: "在搜索框输入上海" })).evidence).toBe("goal");
  expect(nextTurn).toHaveBeenCalledOnce();
});

it.each([
  ["在搜索框输入“上海，北京”", "AXSearchField"],
  ["在搜索框输入上海，先不要提交", "AXSearchField"],
  ["在搜索框输入‘上海’", "AXSearchField"],
  ["在输入框输入上海", "AXTextField"],
] as const)("emptyExecutionTurn reads the fulfilled field before retrying (%s)", async (goal, role) => {
  const fence = new CausalFrameFence();
  fence.recordFrame(frame);
  const nextTurn = vi.fn(async () => ({ interactionId: "answer", calls: [], outputText: "好的，我来处理。" }));
  const expected = goal.includes("北京") ? "上海，北京" : "上海";
  const runner = new CuaRunner({ fence, autoInspectOnStart: true, adapter: { modelName: "test", nextTurn }, callbacks: {
    dispatchAndAwaitResult: async () => ({ ...result, axSnapshot: 'TREE:\n' + role + ' "城市" value="' + expected + '" [focused] @(1,1)' }),
    dispatchConfirmAndAwaitDecision: vi.fn(),
  } });
  const outcome = await runner.run({ goal });
  expect(nextTurn).toHaveBeenCalledOnce();
  expect(outcome.evidence).toBe("goal");
});

import { expect, it, vi } from "vitest";
import {
  ActionLineTrialAdapter, runActionLineShadow, type TrialEvent, type TrialRequest,
} from "../src/action-line-adapter.js";
import { ActionLineDecoder } from "../src/action-lines.js";
import {
  CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DispatchActionCallbacks,
} from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";

const goal = "填写上海";
const click = 'SKY1\nclick 12 34 confirm "搜索框"\nEND';
const type = 'SKY1\ntype focus allow "填写" "上海"\nEND';
const finish = 'SKY1\nfinish "填好了"\nEND';
const unsupported = "SKY1\nunsupported\nEND";
const stop = { type: "finish", choice: 0, reason: "stop" } as const;
const content = (text: string, choice = 0): TrialEvent => ({ type: "content", choice, bytes: Buffer.from(text) });
const options = { modelName: "synthetic", route: "bailian", maxRequests: 3, isActive: () => true } as const;
const json = () => ({
  modelName: options.modelName, route: options.route, routeKind: "manual" as const,
  nextTurn: vi.fn(async (_: CuaTurnRequest) => ({ interactionId: "json", calls: [], outputText: "ok" })),
});
const stream = (...events: TrialEvent[]) => async function* () { yield* events; };
const receipt = ({ id, name }: CuaFunctionCall) => ({ callId: id, name, result: { status: "ok" } });

async function desktop(adapter: ActionLineTrialAdapter, overrides: Partial<DispatchActionCallbacks> = {}) {
  const fence = new CausalFrameFence();
  const frame = { frameId: 1, captureNtpMs: 1, displayGeneration: 1, widthPx: 800, heightPx: 600, jpegBase64: "img1" };
  fence.recordFrame(frame);
  const commands: Parameters<DispatchActionCallbacks["dispatchAndAwaitResult"]>[0][] = [];
  const confirm = vi.fn<DispatchActionCallbacks["dispatchConfirmAndAwaitDecision"]>(async () => "approved");
  const runner = new CuaRunner({
    adapter, fence, execution: { prepareFirst: true }, postActionFrameWaitMs: 1,
    callbacks: {
      dispatchConfirmAndAwaitDecision: confirm,
      async dispatchAndAwaitResult(command) {
        commands.push(command);
        const id = commands.length + 1;
        fence.recordFrame({ ...frame, frameId: id, captureNtpMs: id, jpegBase64: "img" + id });
        return { type: "command.result", commandId: "result", status: "ok" };
      },
      ...overrides,
    },
  });
  try {
    const outcome = await runner.run({ goal, maxSteps: 3 });
    return { outcome, commands, confirm };
  } finally {
    adapter.close();
  }
}

it("endWithoutTransportSuccessDoesNothing", async () => {
  const jsonRetry = json();
  const failures: TrialEvent[][] = [
    [content(click)], [content(click), { ...stop, choice: 1 }], [content(click), { ...stop, reason: "length" }],
    [content(click), stop, stop], [content(click), stop, content("\n")],
    [content(type), { type: "tool_calls", choice: 0 }, stop], [content(click), { type: "refusal", choice: 0 }, stop],
    [content(click), stop, { type: "error" }], [content(click.slice(0, -1)), stop],
    [content('SKY1\nwait 100 "等"\nclick 1 2 block "禁止"\nEND'), stop],
    [content('SKY1\nfinish "I cannot do that"\nEND'), stop], [content("I cannot do that"), stop],
    [content("plain text"), stop], [content("\uFEFF" + click), stop], [content("a".repeat(8193)), stop],
    [content(unsupported), stop, { type: "error" }], [content(unsupported), { type: "refusal", choice: 0 }, stop],
  ];
  for (const bytes of [Uint8Array.of(255), Uint8Array.of(0xe2, 0x82)]) {
    failures.push([content(type), { type: "content", choice: 0, bytes }, stop]);
  }
  for (const events of failures) {
    const adapter = new ActionLineTrialAdapter({ ...options, jsonRetry, transport: stream(...events) });
    const { outcome, commands, confirm } = await desktop(adapter);
    expect(outcome.status).not.toBe("ok");
    expect(commands).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(adapter.requests).toBe(1);
  }
  expect(jsonRetry.nextTurn).not.toHaveBeenCalled();
});

it.each(["throws", "revoked", "closed", "aborted"])("rejects an unsettled tail when %s", async cause => {
  let active = true;
  const controller = new AbortController();
  const jsonRetry = json();
  const candidate = vi.fn();
  const preview = vi.fn();
  const adapter = new ActionLineTrialAdapter({
    ...options, jsonRetry, isActive: () => active,
    async *transport() {
      yield content(type);
      yield stop;
      if (cause === "throws") throw new Error("private transport data");
      if (cause === "revoked") active = false;
      if (cause === "closed") adapter.close();
      if (cause === "aborted") controller.abort();
    },
  });
  const turn = adapter.nextTurn({ goal, abortSignal: controller.signal, onFirstCandidate: candidate, onToolPreview: preview });
  await expect(turn).rejects.toThrow();
  await expect(turn).rejects.not.toThrow("private transport data");
  expect(candidate).toHaveBeenCalledTimes(1);
  expect(preview).not.toHaveBeenCalled();
  expect(jsonRetry.nextTurn).not.toHaveBeenCalled();
});

it("preservesSafetyAndFollowupHistory", async () => {
  const inputs: TrialRequest[] = [];
  const adapter = new ActionLineTrialAdapter({
    ...options,
    async *transport(request) {
      const wire = [click, type, finish][inputs.length]!;
      inputs.push(request);
      for (const byte of Buffer.from(wire)) yield { type: "content", choice: 0, bytes: Uint8Array.of(byte) };
      yield stop;
    },
  });
  const { commands, confirm, outcome } = await desktop(adapter);
  expect(outcome).toMatchObject({ status: "ok", summary: "已填写，尚未提交", stepsExecuted: 2 });
  expect(commands.map(c => c.action)).toEqual([
    { kind: "click", point: { x: 12, y: 34 }, button: "left" },
    { kind: "type", text: "上海", pressEnter: false, clearFirst: false },
  ]);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0]![0].title).toBe("搜索框");
  expect(commands.map(c => c.userConfirmed)).toEqual([true, undefined]);
  expect(commands.every(c => !c.preview)).toBe(true);
  expect(inputs.map(i => i.screenshot?.dataBase64)).toEqual(["img1", "img2", "img3"]);
  for (const input of inputs) {
    expect(input).toMatchObject({ goal, modelName: options.modelName, route: options.route });
    expect(input.promptMetadata).toContain("Desktop State Metadata");
    expect(input.instruction).toContain("confirm");
  }
  const [, second, third] = inputs;
  const first = second!.previous!;
  expect(first.calls).toMatchObject([{ name: "click", args: { safety_decision: { decision: "require_confirmation" } } }]);
  expect(first.results).toEqual([{ ...receipt(first.calls[0]!), isError: false,
    result: { status: "ok", safety_acknowledgement: true } }]);
  expect(third!.previous!.calls[0]!.id).not.toBe(first.calls[0]!.id);
  expect(third!.previous!.results).toMatchObject([{ name: "type", result: { status: "ok" } }]);
  expect(JSON.stringify(third)).not.toMatch(/img1|img2/);
  expect(JSON.stringify(adapter)).not.toContain("上海");
});

it.each([click, 'SKY1\nclick 12 34 allow "Delete"\nEND'])("keeps confirmation refusal final for %s", async wire => {
  const jsonRetry = json();
  const adapter = new ActionLineTrialAdapter({ ...options, jsonRetry, transport: stream(content(wire), stop) });
  const { outcome, commands } = await desktop(adapter, { dispatchConfirmAndAwaitDecision: async () => "rejected" });
  expect(outcome.status).toBe("cancelled_by_user");
  expect(commands).toEqual([]);
  expect(adapter.requests).toBe(1);
  expect(jsonRetry.nextTurn).not.toHaveBeenCalled();
});

it("noReplayAfterPossibleEffect", async () => {
  for (const failure of [[content(unsupported), stop], [content(click)], [content("bad"), stop]]) {
    const jsonRetry = json();
    let first = true;
    const adapter = new ActionLineTrialAdapter({
      ...options, jsonRetry,
      async *transport() {
        if (!first) return yield* failure;
        first = false;
        yield content(type);
        yield stop;
      },
    });
    const { outcome, commands } = await desktop(adapter);
    expect(outcome).toMatchObject({ status: "error", stepsExecuted: 1 });
    expect(commands.map(c => c.action.kind)).toEqual(["type"]);
    expect(adapter.requests).toBe(2);
    expect(jsonRetry.nextTurn).not.toHaveBeenCalled();
  }
});

it("normalTextNeverReachesDecoder", async () => {
  const push = vi.spyOn(ActionLineDecoder.prototype, "push");
  try {
    const preview = vi.fn();
    const candidates: CuaFunctionCall[] = [];
    const response = await runActionLineShadow({
      ...options, route: "openai-compatible",
      transport: stream(content(click, 1), { ...stop, choice: 1 }, content(type), stop, { type: "usage" }),
    }, { goal: click, promptMetadata: click, onToolPreview: preview, onFirstCandidate: call => candidates.push(call) });
    expect(push.mock.calls.map(([text]) => text).join("")).toBe(type);
    expect(response.calls).toEqual(candidates);
    expect(candidates.map(c => c.name)).toEqual(["type"]);
    expect(preview).not.toHaveBeenCalled();
  } finally {
    push.mockRestore();
  }
});

it("sends only complete matching receipts in call order and consumes each interaction once", async () => {
  const batch = 'SKY1\nwait 100 "等"\ninspect 1 2 "查看"\nEND';
  const inputs: TrialRequest[] = [];
  const adapter = new ActionLineTrialAdapter({
    ...options, async *transport(input) {
      inputs.push(input);
      yield content(inputs.length === 1 ? batch : finish);
      yield stop;
    },
  });
  const turn = await adapter.nextTurn({ goal });
  const ids = turn.calls.map(c => c.id);
  expect(new Set(ids).size).toBe(2);
  const results = turn.calls.map((call, i) => ({
    ...receipt(call), result: { status: "ok", axSnapshot: click },
    screenshot: { dataBase64: "photo" + i, mimeType: "image/jpeg" as const },
    ...(i === 1 && { reticle: { caption: "zoom", dataBase64: "crop" } }),
  }));
  const next = { previousInteractionId: turn.interactionId, functionResults: results.reverse() };
  expect(JSON.stringify(adapter)).not.toContain("photo");
  const pending = adapter.nextTurn(next);
  await expect(adapter.nextTurn(next)).rejects.toThrow();
  expect((await pending).calls).toEqual([]);
  await expect(adapter.nextTurn(next)).rejects.toThrow();
  expect(inputs).toHaveLength(2);
  expect(inputs[1]!.previous!.results.map(r => r.callId)).toEqual(ids);
  expect(inputs[1]!.previous!.results[1]).toMatchObject({ result: { axSnapshot: click }, reticle: { dataBase64: "crop" } });
  expect(inputs[1]!.screenshot?.dataBase64).toBe("photo1");
  expect(JSON.stringify(inputs[1]!.previous)).not.toContain("photo");
});

it.each(["foreign", "incomplete", "duplicate", "name"])("refuses %s interaction history", async cause => {
  const adapter = new ActionLineTrialAdapter({ ...options,
    transport: stream(content('SKY1\nwait 100 "等"\n' + click.slice(5)), stop) });
  const turn = await adapter.nextTurn({ goal });
  const functionResults = turn.calls.map(receipt);
  if (cause === "duplicate") functionResults[1] = functionResults[0]!;
  if (cause === "name") functionResults[1]!.name = "type";
  if (cause === "incomplete") functionResults.pop();
  await expect(adapter.nextTurn({
    previousInteractionId: cause === "foreign" ? "signed-host-id" : turn.interactionId, functionResults,
  })).rejects.toThrow();
  expect(adapter.requests).toBe(1);
});

it("allows one clean JSON request only for an explicitly unsupported initial turn", async () => {
  const jsonRetry = json();
  const adapter = new ActionLineTrialAdapter({ ...options, jsonRetry, transport: stream(content(unsupported), stop) });
  const screenshot = { dataBase64: "basis", mimeType: "image/jpeg" as const };
  const reply = await adapter.nextTurn({ goal, promptMetadata: "metadata", screenshot, onToolPreview: vi.fn() });
  expect(reply.outputText).toBe("ok");
  expect(jsonRetry.nextTurn).toHaveBeenCalledExactlyOnceWith({
    goal, promptMetadata: "metadata", screenshot, abortSignal: expect.any(AbortSignal),
  });
  expect(adapter).toMatchObject({ requests: 2, formatFailures: 1, retries: 1 });
  await expect(adapter.nextTurn({ previousInteractionId: reply.interactionId })).rejects.toThrow();
  expect(JSON.stringify(adapter)).not.toContain("basis");
});

it.each(["missing", "budget", "route", "model", "reground", "revoked"])("prevents an unauthorized JSON retry (%s)", async cause => {
  let active = true;
  const jsonRetry = json();
  const adapter = new ActionLineTrialAdapter({
    ...options, maxRequests: cause === "budget" ? 1 : 2, isActive: () => active,
    jsonRetry: cause === "missing" ? undefined : { ...jsonRetry, ...(cause === "route" && { route: "openai-compatible" }),
      ...(cause === "model" && { modelName: "different" }) },
    async *transport() {
      yield content(unsupported);
      yield stop;
      if (cause === "revoked") active = false;
    },
  });
  await expect(adapter.nextTurn({ goal, ...(cause === "reground" && { regroundAfterPointer: { goal } }) })).rejects.toThrow();
  expect(jsonRetry.nextTurn).not.toHaveBeenCalled();
  expect(adapter.requests).toBeLessThanOrEqual(1);
});

it("reserves the total request budget before starting each turn", async () => {
  const adapter = new ActionLineTrialAdapter({ ...options, maxRequests: 1, transport: stream(content(click), stop) });
  const first = await adapter.nextTurn({ goal });
  await expect(adapter.nextTurn({ previousInteractionId: first.interactionId, functionResults: first.calls.map(receipt) }))
    .rejects.toThrow();
  expect(adapter.requests).toBe(1);
});

it.each(["open_application_or_url", "vfs_memory", "manage_task"])("rejects JSON batches bypassing the simulator (%s)", async name => {
  const adapter = new ActionLineTrialAdapter({
    ...options, transport: stream(content(unsupported), stop),
    jsonRetry: { ...json(), async nextTurn() {
      return { interactionId: "json", calls: [
        { id: "a", name: "wait", args: { milliseconds: 100 } }, { id: "b", name, args: {} },
      ] };
    } },
  });
  await expect(adapter.nextTurn({ goal })).rejects.toThrow();
  expect(adapter.requests).toBe(2);
});

it("does not let a trial transport change the clean JSON retry goal or frame", async () => {
  const jsonRetry = json();
  const adapter = new ActionLineTrialAdapter({ ...options, jsonRetry, async *transport(input) {
    input.goal = "other";
    input.screenshot!.dataBase64 = "other";
    yield content(unsupported);
    yield stop;
  } });
  await adapter.nextTurn({ goal, screenshot: { dataBase64: "original", mimeType: "image/jpeg" } });
  expect(jsonRetry.nextTurn.mock.calls[0]![0]).toMatchObject({ goal, screenshot: { dataBase64: "original" } });
});

it("checks ownership before sending a request and when a JSON reply arrives", async () => {
  let active = false;
  const jsonRetry = json();
  const config = { ...options, isActive: () => active, transport: stream(content(unsupported), stop), jsonRetry };
  const inactive = new ActionLineTrialAdapter(config);
  await expect(inactive.nextTurn({ goal })).rejects.toThrow();
  expect(inactive.requests).toBe(0);
  active = true;
  jsonRetry.nextTurn.mockImplementationOnce(async () => {
    active = false;
    return { interactionId: "json", calls: [], outputText: "late" };
  });
  const revoked = new ActionLineTrialAdapter(config);
  await expect(revoked.nextTurn({ goal })).rejects.toThrow();
  expect(revoked.requests).toBe(2);
  active = true;
  await expect(runActionLineShadow(config, { goal })).rejects.toThrow();
  expect(jsonRetry.nextTurn).toHaveBeenCalledTimes(1);
});

import { describe, expect, it } from "vitest";
import { CuaRunner, mapCuaCallToDesktopActions, type CuaTurnRequest } from "../src/cua-runner.js";
import type { CommandResultEnvelope } from "../src/protocol.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import { Gpt62SolCuaAdapter, OPENAI_CUA_TOOLS } from "../src/openai-cua.js";
import { IncrementalToolArgStreamer, type ToolPreview } from "../src/tool-stream-parser.js";

const safe = {
  clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" }, intent: "Write a note",
};
const prefix = JSON.stringify(safe).slice(0, -1) + ',"text":"';

function textOf(events: ToolPreview[]) {
  return events.map(({ action }) => action.kind === "type" ? action.text : "").join("");
}

describe("IncrementalToolArgStreamer", () => {
  it("decodes escapes, surrogate pairs and combining characters at every split without lone surrogates", () => {
    const args = prefix + 'A\\u4e2d\\"\\\\\\uD83D\\uDE80🚀e\\u0301","done":true}';
    const stream = new IncrementalToolArgStreamer("type");
    const events = args.split("").flatMap(c => stream.push(c));
    expect(events.filter(e => e.op === "begin")).toHaveLength(1);
    expect(events[0]).toMatchObject({ op: "begin", action: { kind: "type", text: "" }, intent: safe.intent });
    expect(textOf(events)).toEqual(JSON.parse(args).text);
    for (const event of events) expect(textOf([event])).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it.each([
    { ...safe, clear_before_typing: true },
    { ...safe, press_enter: true },
    { ...safe, safety_decision: { decision: "require_confirmation" } },
    { ...safe, safety_decision: { decision: "block" } },
    { ...safe, safety_decision: { decision: "unknown" } },
    { ...safe, safety_decision: undefined },
    { ...safe, press_enter: undefined },
    { ...safe, clear_before_typing: undefined },
    { ...safe, intent: "" },
    { intent: "Write", ...JSON.parse(JSON.stringify(safe)) },
    { x: 45, ...safe },
    { ...safe, nested: { text: "confusing" } },
  ])("defers all speculation with unsafe or incomplete controls %j", (header) => {
    const stream = new IncrementalToolArgStreamer("type");
    expect(stream.push(JSON.stringify({ ...header, text: "hello" }))).toEqual([]);
  });

  it("does not let a repeated safety key overwrite an earlier unsafe value before preview", () => {
    const stream = new IncrementalToolArgStreamer("type");
    const args = prefix.replace("false", 'true,"clear_before_typing":false') + 'hello"}';
    expect(stream.push(args)).toEqual([]);
  });

  it("never speculates with late flags or with spoofed keys embedded in strings", () => {
    const stream = new IncrementalToolArgStreamer("type");
    expect(stream.push('{"intent":"\\"text\\":\\"first\\"","text":"oops",')).toEqual([]);
    expect(stream.push('"press_enter":true}')).toEqual([]);
  });

  it.each(["\\n", "\\r", "\\u000a", "\\u000D", "\\t"])("stops before the first %s", escape => {
    const stream = new IncrementalToolArgStreamer("type");
    const emitted = stream.push(prefix + "hello");
    expect(textOf(emitted)).toEqual("hello");
    expect(stream.push(escape + "never")).toEqual([]);
    expect(stream.push('again"}')).toEqual([]);
  });

  it("emits only complete additive points with a stable drawing destination", () => {
    const stream = new IncrementalToolArgStreamer("draw_screen_annotation");
    const args = '{"canvasId":"board","kind":"ink","id":"i","tool":"pen2","points":[{"x":1,"y":22},{"x":33,"y":444}]}';
    const events = args.split("").flatMap(c => stream.push(c));
    expect(events.map(e => e.op)).toEqual(["begin", "delta", "delta"]);
    expect(events.flatMap(e => e.action.kind === "ink" ? e.action.points : [])).toEqual(JSON.parse(args).points);
    for (const event of events) expect(event.action).toMatchObject({ kind: "ink", tool: "pen2", id: "i", canvasId: "board" });
    for (const suffix of ["}", ',"done":true}']) {
      const whole = new IncrementalToolArgStreamer("draw_screen_annotation").push(args.slice(0, -1) + suffix);
      expect(whole.map(e => e.op)).toEqual(["begin", "delta"]);
      expect(whole[1]?.action).toMatchObject({ points: JSON.parse(args).points });
    }
    for (const tool of ["eraser", "selection", "bg", "text1"]) {
      expect(new IncrementalToolArgStreamer("draw_screen_annotation").push(args.replace("pen2", tool))).toEqual([]);
    }
  });

  it.each(['{"clear_before_typing":true}', '{"text":null}', '{"text":"\\ud810"}'])(
    "rejects a completed SSE type tool with missing or invalid text %s", async args => {
      const call = { index: 0, function: { name: "type", arguments: args } };
      const data = JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] });
      const adapter = new Gpt62SolCuaAdapter({
        apiKey: "mock", fetchImpl: async () =>
          new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
      });
      await expect(adapter.nextTurn({ goal: "write" })).rejects.toThrow("Invalid typing text");
    },
  );

  it.each([
    ',"safety_decision":{"decision":"block"}}', ',"press_enter":true}', ',"clear_before_typing":true}',
    ',broken}', '}trailing', ',"pressEnter":true}',
  ])("never sends text from a chunk with an already invalid suffix %s", tail => {
    expect(new IncrementalToolArgStreamer("type").push(prefix + 'last"' + tail)).toEqual([]);
    const stream = new IncrementalToolArgStreamer("type");
    expect(textOf(stream.push(prefix + "first"))).toEqual("first");
    expect(stream.push('last"' + tail)).toEqual([]);
  });

  it("holds a closing chunk through the final done flag", () => {
    const stream = new IncrementalToolArgStreamer("type");
    expect(stream.push(prefix + 'last","done":')).toEqual([]);
    expect(textOf(stream.push("true}"))).toEqual("last");
    expect(textOf(new IncrementalToolArgStreamer("type").push(prefix + 'whole"}'))).toEqual("whole");
  });

  it.each(["readyStale", "supersede", "target_occluded"])("moves the exact prefix into the very next fresh prompt on %s", async end => {
    const fence = new CausalFrameFence();
    const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 1, jpegBase64: "image", widthPx: 10, heightPx: 10 };
    fence.recordFrame(frame);
    let finish!: (result: CommandResultEnvelope) => void;
    let ready!: () => void;
    const waiting = new Promise<void>(resolve => { ready = resolve; });
    const requests: CuaTurnRequest[] = [];
    const runner = new CuaRunner({
      fence,
      adapter: {
        modelName: "local",
        async nextTurn(request) {
          requests.push(request);
          if (requests.length > 1) return { calls: [], interactionId: "next", outputText: "done" };
          request.onStreamStart!();
          const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
          request.onToolPreview!({ op: "begin", action, intent: safe.intent });
          request.onToolPreview!({ op: "delta", action: { ...action, text: "part" } });
          return { calls: [{ id: "call", name: "type", args: { ...safe, text: "part", done: true } }], interactionId: "first" };
        },
      },
      callbacks: {
        dispatchAndAwaitResult: () => new Promise(resolve => { finish = resolve; }),
        dispatchConfirmAndAwaitDecision: async () => "approved",
        updatePreview: (_, op) => { if (op === "ready") ready(); },
      },
    });
    const first = runner.run({ goal: "draft" });
    await waiting;
    let second;
    if (end === "supersede") {
      fence.recordFrame({ ...frame, frameId: 2 });
      second = runner.run({ goal: "continue" });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect.soft(requests).toHaveLength(1);
    }
    finish({ type: "command.result", commandId: "id", status: end === "supersede" ? "cancelled_by_user" : "skipped_stale",
      ...(end === "target_occluded" ? { detail: end, actionCompletedAtNtpMs: 3 } : {}),
      partialTypedText: "pa" });
    await first;
    expect.soft(requests[0]!.abortSignal!.aborted).toBe(true);
    if (end !== "supersede") {
      expect.soft(requests).toHaveLength(1);
      fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 2, sentAtNtpMs: 5 });
      second = runner.run({ goal: "continue" });
      if (end === "target_occluded") {
        const fresh = { ...frame, frameId: 3, captureNtpMs: 4 };
        fence.recordFrame(fresh);
        runner.notifyFrameRecorded(fresh);
      }
    }
    await second;
    expect.soft(requests[1]!.promptMetadata).toContain('partialTypedText="pa"');
    expect.soft(requests[1]!.promptMetadata).toContain(end === "target_occluded" ? "Frame: #3" : "Frame: #2");
    await runner.run({ goal: "finish" });
    expect(requests[2]!.promptMetadata).not.toContain("partialTypedText");
  });

  it.each([true, false])("refuses malformed complete typing calls before dispatch with SSE=%s", async stream => {
    const bad = [
      ["type", { text: "a", press_enter: true, safety_decision: "require_confirmation" }],
      ["type", { text: "a", clear_before_typing: true, safety_decision: { decision: "unknown" } }],
      ["type ", { press_enter: true }],
      ["type_text_at", { clear_before_typing: true }],
      ["type", { text: "a", x: 10 }],
      ["type", { text: "a", point: { y: 20 } }],
      ["type", { text: "a", pressEnter: "false" }],
      ["type", { text: "a", clearFirst: null }],
      ["type", { text: "a", clear_before_typing: false, clearFirst: true }],
      ["type_text_at", { text: "a", press_enter: false, pressEnter: true }],
      ["type", { text: "a", point: [1, 20], x: 500, y: 4 }],
      ["type", { text: "a", point: [500, "bad"] }],
    ] as const;
    const fence = new CausalFrameFence();
    fence.recordFrame({ frameId: 1, displayGeneration: 1, captureNtpMs: 1, jpegBase64: "image", widthPx: 10, heightPx: 10 });
    const posted: string[] = [];
    for (const [name, args] of bad) {
      const tool_calls = [{ id: "tc", index: 0, function: { name, arguments: JSON.stringify(args) } }];
      const adapter = new Gpt62SolCuaAdapter({ apiKey: "mock", fetchImpl: async () => {
        if (!stream) return Response.json({ choices: [{ message: { tool_calls } }] });
        const packet = JSON.stringify({ choices: [{ delta: { tool_calls } }] });
        return new Response("data: " + packet + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      } });
      const runner = new CuaRunner({ adapter, fence, callbacks: {
        updatePreview: () => posted.push(name),
        dispatchAndAwaitResult: async () => {
          posted.push(name);
          return { type: "command.result", commandId: "bad", status: "ok" };
        },
        dispatchConfirmAndAwaitDecision: async () => "approved",
      } });
      const outcome = await runner.run({ goal: "test", maxSteps: 1 });
      expect.soft(outcome.status, JSON.stringify(args)).toBe("error");
    }
    expect(posted).toEqual([]);
  });

  it("requires a button or non-empty keys for hold while allowing keyboard-only holds", () => {
    const tool = OPENAI_CUA_TOOLS.find(t => t.function.name === "hold")!.function;
    expect(tool.description).toMatch(/must supply.*button.*or.*non-empty keys/i);
    expect(tool.parameters.required).toEqual(["x", "y", "intent"]);
    const at = { x: 100, y: 200, intent: "Select" };
    for (const input of [{ button: "left" }, { keys: ["Shift"] }, { button: "left", keys: ["Shift"] }]) {
      expect(mapCuaCallToDesktopActions("hold", { ...at, ...input }).actions).toEqual([
        { kind: "hold", point: { x: 100, y: 200 }, ...input },
      ]);
    }
    for (const input of [at, { ...at, keys: [] }]) {
      expect(mapCuaCallToDesktopActions("hold", input)).toMatchObject({
        actions: [], unsupportedReason: expect.stringMatching(/button or non-empty keys/),
      });
    }
  });

  it("preserves ordinary typing with omitted controls and valid coordinate and flag aliases", () => {
    expect(mapCuaCallToDesktopActions("type", { text: "a" }).actions).toEqual([{ kind: "type", text: "a" }]);
    for (const location of [{ point: { x: 2, y: 4 } }, { point: [2, 4] }, { x: [2, 4] }, { x: 2, y: 4 }]) {
      const mapped = mapCuaCallToDesktopActions("type_text_at", { ...location, text: "a", pressEnter: true, clearFirst: false });
      expect(mapped.actions).toEqual([{ kind: "type", point: { x: 2, y: 4 }, text: "a", pressEnter: true, clearFirst: false }]);
    }
  });

  it("uses ordered explicitly safe type arguments and parses split UTF-8 SSE while preserving other calls", async () => {
    const tool = OPENAI_CUA_TOOLS.find(t => t.function.name === "type")!.function;
    expect(Object.keys(tool.parameters.properties!)).toEqual([
      "x", "y", "clear_before_typing", "press_enter", "safety_decision", "intent", "text", "done",
    ]);
    expect(JSON.stringify(tool.parameters)).toContain('"allow"');
    const input = [
      { index: 0, id: "first", function: { name: "type", arguments: prefix + "🚀" } },
      { index: 1, id: "second", function: { name: "type", arguments: prefix + 'second"}' } },
      { index: 0, function: { arguments: '世界"}' } },
    ];
    const frames = input.map(call => "data: " + JSON.stringify({
      id: "test", choices: [{ delta: { tool_calls: [call] } }],
    }) + "\r\n\r\n").join("") + "data: [DONE]\n\n";
    const adapter = new Gpt62SolCuaAdapter({ apiKey: "mock", fetchImpl: async (_, init) => {
      const body = JSON.parse(String(init!.body));
      expect(body.stream).toBe(true);
      expect(body.messages[0].content).toContain("allow");
      const bytes = new TextEncoder().encode(frames);
      return new Response(new ReadableStream({ start(controller) {
        for (const octet of bytes) controller.enqueue(Uint8Array.of(octet));
        controller.close();
      } }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    } });
    const events: ToolPreview[] = [];
    const turn = await adapter.nextTurn({ goal: "write", onToolPreview: e => events.push(e) });
    expect(turn.calls.map(c => c.args.text)).toEqual(["🚀世界", "second"]);
    expect(textOf(events)).toEqual("🚀世界");
  });
});

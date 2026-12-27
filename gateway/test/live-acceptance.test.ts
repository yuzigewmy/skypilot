import { randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import { Type } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QwenOmniLiveAdapter } from "../src/qwen-omni-live.js";
import { Gemini4LiveAdapter, type LiveToolCall } from "../src/live-session.js";
import { OpenAIRealtimeLiveAdapter } from "../src/openai-realtime-live.js";
import { SeedRealtimeLiveAdapter } from "../src/seed-realtime-live.js";

afterEach(() => vi.useRealTimers());

describe.each(["gemini", "volcengine", "openai"] as const)("%s isolated screen challenge", provider => {
  it("returns the latest code via a harmless tool and narrates its fresh result", async () => {
    await expect(challenge(provider)).resolves.toBe("verified");
  });
  it.each(["ack only", "stale", "silent", "wrong receipt"] as const)("rejects %s", async fault => {
    await expect(challenge(provider, fault)).resolves.toBe(fault);
  });
});

// Two 72×56 grayscale JPEGs of block digits. The offline peer recognizes exact bytes, not arbitrary images.
const header = "/9j/4AAQSkZJRgABAQAASABIAAD/4QBARXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAAqACAAQAAAABAAAASKADAAQAAAABAAAA" +
  "OAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AACwgAOABIAQERAP/EAB8AAAEF" +
  "AQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJ" +
  "ChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4" +
  "ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/bAEMAAwMDAwMDBQMDBQcFBQUHCQcHBwcJDAkJCQkJDA4MDAwMDAwODg4O" +
  "Dg4ODhERERERERQUFBQUFhYWFhYWFhYWFv/dAAQACf/aAAgBAQAAPwD9UqKKKKKKKK//0P1Sr+Viiiv6p6";
const screens = [
  { code: "24", jpeg: header + "/lYr+qev5WK/qnr//R/VKiiv5WK/qnr+Viv6p6/lYr+qev/9L9Uq/lYoor+qev5WKKK/qnr//T/VKv5WK/qnoooor+Viv6p6//1P1Sr+Viiiv6p6KK/lYr+qev/9X9UqKKKKKKKK//2Q==" },
  { code: "73", jpeg: header + "/lYoor+qev/9H9UqKK/lYr+qeiiv5WK/qnr//S/VKiv5WK/qnor+Viiiv6p6//0/1Sor+Viv6p6KKK/lYr+qev/9T9UqK/lYr+qeiv5WKKK/qnr//V/VKiiiiiiiiv/9k=" },
];

class Peer extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(event: object) { this.emit("message", Buffer.from(JSON.stringify(event))); }
  close() { this.readyState = 3; }
  acknowledgeSnapshot(id: string) {
    const item = this.sent.at(-1)!.item;
    this.receive({ type: "conversation.item.done", item: { id: item.id } });
    expect(this.sent.at(-1)?.type).toBe("response.create");
    this.receive({ type: "response.created", response: { id } });
    return item.content[0].image_url.replace(/^data:image\/jpeg;base64,/, "");
  }
}

it.each(["alone", "first", "last"])("acknowledges a Qwen waiting task once, with its reply %s", async order => {
  const peer = new Peer();
  const adapter = new QwenOmniLiveAdapter({ apiKey: "synthetic", webSocketFactory: () => peer });
  const connecting = adapter.connect({ callbacks: {} });
  try {
    peer.emit("open");
    peer.receive({ type: "session.created" });
    peer.receive({ type: "session.updated" });
    await connecting;
    expect(adapter.supportsTaskWait).toBe(true);
    const waiting = { id: "task", name: "run_desktop_automation", response: { status: "waiting" } };
    const read = { id: "read", name: "inspect_active_window", response: { status: "ok" } };
    const batch = order === "alone" ? [waiting] : order === "first" ? [waiting, read] : [read, waiting];
    peer.receive({ type: "response.created" });
    peer.receive({ type: "response.done", response: { status: "completed", output: batch.map(item =>
      ({ type: "function_call", call_id: item.id, name: item.name })) } });
    const start = peer.sent.length;
    for (const reply of batch) adapter.sendToolResponse([reply]);
    adapter.sendToolResponse([{ ...waiting, response: { status: "ok" } }]);
    const sent = peer.sent.slice(start);
    expect(sent.map(event => event.type)).toEqual([
      ...batch.map(() => "conversation.item.create"), ...(order === "alone" ? [] : ["response.create"]),
    ]);
    expect(sent.filter(event => event.item).map(event => [event.item.call_id, JSON.parse(event.item.output)]))
      .toEqual(batch.map(reply => [reply.id, reply.response]));
    if (order === "alone") {
      adapter.sendText("查看第二个结果");
      expect(peer.sent.at(-1)?.type).toBe("response.create");
    }
  } finally {
    adapter.close();
  }
});

it.each(["aliyun", "gemini", "volcengine", "openai"])("keeps the %s document request optional and structured", async provider => {
  const peer = new Peer();
  const config = { apiKey: "synthetic", webSocketFactory: () => peer };
  const adapter = provider === "aliyun" ? new QwenOmniLiveAdapter(config)
    : provider === "gemini" ? new Gemini4LiveAdapter({ ...config, managed: true })
    : provider === "openai" ? new OpenAIRealtimeLiveAdapter(config) : new SeedRealtimeLiveAdapter(config);
  const connecting = adapter.connect({ callbacks: {} });
  try {
    peer.emit("open");
    peer.receive(provider === "gemini" ? { setupComplete: {} } : { type: "session.created" });
    if (provider === "openai" || provider === "aliyun") peer.receive({ type: "session.updated" });
    await connecting;
    const setup = peer.sent[0]!;
    const tools = setup.setup?.tools[0].functionDeclarations ?? setup.session.tools;
    const desktop = tools.find((tool: { name: string }) => tool.name === "run_desktop_automation");
    expect(desktop.description).toMatch(/deliverable.*source.*destination/);
    const params = desktop.parameters;
    expect(params.required).toEqual(["goal"]);
    const type = provider === "gemini" ? Type.STRING : "string";
    expect(params.properties.goal.type).toBe(type);
    expect(params.properties.deliverable).toMatchObject({
      type: provider === "gemini" ? Type.OBJECT : "object",
      required: ["source", "destination"],
      properties: { source: { type }, destination: { type } },
    });
    expect(params.properties.maxSteps.description).toMatch(/omit.*user.*turns.*item count/i);
    const instructions = setup.setup?.systemInstruction.parts[0].text ?? setup.session.instructions;
    expect(instructions).toMatch(/new document.*source material.*run_desktop_automation.*deliverable.*do not use.*manage_task.*vfs_memory/i);
  } finally {
    await adapter.close();
  }
});

async function challenge(provider: "gemini" | "volcengine" | "openai", fault?: string) {
  vi.useFakeTimers();
  const peer = new Peer();
  const config = { apiKey: "synthetic", webSocketFactory: () => peer };
  const adapter = provider === "gemini" ? new Gemini4LiveAdapter({ ...config, managed: true })
    : provider === "openai" ? new OpenAIRealtimeLiveAdapter(config) : new SeedRealtimeLiveAdapter(config);
  const name = "report_screen_code";
  const calls: LiveToolCall[] = [];
  const onTranscript = vi.fn();
  const onAudio = vi.fn();
  const order = randomInt(2);
  const previous = screens[order]!, current = screens[1 - order]!;
  const basis = { frameId: 2, displayGeneration: 1, captureNtpMs: 2000 };
  const connecting = adapter.connect({
    callbacks: { onAudio, onTranscript, onToolCall: items => calls.push(...items) },
    tools: [{ name, parameters: { type: Type.OBJECT, required: ["code"], properties: { code: { type: Type.STRING } } } }],
    afterToolFrame: async () => ({ ...basis, frameId: 3, captureNtpMs: 3000, jpegBase64: current.jpeg, widthPx: 72, heightPx: 56 }),
  });
  try {
    peer.emit("open");
    peer.receive(provider === "gemini" ? { setupComplete: {} } : { type: "session.created" });
    if (provider === "openai") peer.receive({ type: "session.updated" });
    await connecting;
    const setup = peer.sent[0]!;
    expect(setup.setup?.tools[0].functionDeclarations ?? setup.session.tools).toMatchObject([{ name }]);

    async function microphone() {
      await adapter.sendAudio(Buffer.alloc(640).toString("base64"));
      const packet = peer.sent.at(-1)!;
      expect(packet.realtimeInput?.audio.data ?? packet.audio).toBeTruthy();
    }

    const seen: string[] = [];
    for (const [index, screen] of [previous, current].entries()) {
      vi.advanceTimersByTime(1000);
      await adapter.sendVideoFrame(screen.jpeg, "image/jpeg", { ...basis, frameId: index + 1, captureNtpMs: 1000 * (index + 1) });
      if (provider === "openai") {
        await microphone();
        const id = String(index);
        peer.receive({ type: "input_audio_buffer.committed", item_id: id });
        seen.push(peer.acknowledgeSnapshot(id));
        if (!index) peer.receive({ type: "response.done", response: { id, status: "completed", output: [] } });
      } else {
        const message = peer.sent.at(-1)!;
        seen.push(message.realtimeInput?.video.data ?? message.image);
      }
    }
    expect(seen).toEqual([previous.jpeg, current.jpeg]);
    if (provider !== "openai") await microphone();
    const code = screens.find(s => s.jpeg === seen[fault === "stale" ? 0 : 1])!.code;
    const call = { type: "function_call", name, call_id: "check", arguments: JSON.stringify({ code }) };
    if (fault !== "ack only") {
      if (provider === "gemini") peer.receive({ toolCall: { functionCalls: [{ id: "check", name, args: { code } }] } });
      else if (provider === "openai") peer.receive({ type: "response.done", response: { id: "1", status: "completed", output: [call] } });
      else {
        peer.receive({ type: "response.created" });
        peer.receive({ type: "response.function_call_arguments.done", items: [call] });
        peer.receive({ type: "response.done" });
      }
    }
    if (!calls.length) return "ack only";
    expect(calls).toMatchObject([{ id: "check", name, basis }]);
    if (calls[0]!.args.code !== current.code) return "stale";

    onAudio.mockClear();
    onTranscript.mockClear();
    const receipt = String(randomInt(100000, 1000000));
    await adapter.sendToolResponse([{ id: calls[0]!.id, name, response: { receipt } }]);
    const result = peer.sent.find(e => e.toolResponse || e.items || e.item?.type === "function_call_output")!;
    const wire = result.toolResponse?.functionResponses[0] ?? result.items?.[0] ?? result.item;
    expect(wire.id ?? wire.call_id).toBe("check");
    const reply = wire.response ?? JSON.parse(wire.output ?? wire.content[0].text);
    const text = fault === "wrong receipt" ? "unknown" : reply.receipt;
    const data = fault === "silent" ? "" : "AAA=";
    if (provider === "gemini") {
      peer.receive({ serverContent: {
        outputTranscription: { text, finished: true }, modelTurn: { parts: [{ inlineData: { data, mimeType: "audio/pcm" } }] },
      } });
    } else {
      if (provider === "openai") peer.acknowledgeSnapshot("result");
      else peer.receive({ type: "response.created" });
      peer.receive({ type: "response.output_audio.delta", response_id: "result", item_id: "voice", delta: data });
      peer.receive(provider === "openai" ? { type: "response.output_audio_transcript.done", response_id: "result", transcript: text }
        : { type: "response.output_text.done", text });
    }
    if (!onAudio.mock.calls.some(([bytes]) => Buffer.from(bytes, "base64").length > 0)) return "silent";
    return onTranscript.mock.calls.some(([e]) => e.role === "assistant" && e.final && e.text === receipt)
      ? "verified" : "wrong receipt";
  } finally {
    await adapter.close();
  }
}

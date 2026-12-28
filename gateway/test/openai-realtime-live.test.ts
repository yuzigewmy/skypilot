import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { OpenAIRealtimeLiveAdapter } from "../src/openai-realtime-live.js";
import type { LiveConnectOptions } from "../src/live-session.js";

class Socket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(type: string, data = {}) { this.emit("message", Buffer.from(JSON.stringify({ type, ...data }))); }
  close() { this.readyState = 3; this.emit("close", 1000, Buffer.from("private")); }
  all(type: string) { return this.sent.filter(e => e.type === type); }
  acknowledge(id = this.sent.at(-1)!.item.id) { this.receive("conversation.item.done", { item: { id } }); }
  respond(id: string, output: object[] = []) {
    this.receive("response.created", { response: { id } });
    this.receive("response.done", { response: { id, status: "completed", output, usage: { total_tokens: 3 } } });
  }
}

const basis = { frameId: 1, captureNtpMs: 10, displayGeneration: 1 };
const screen = { ...basis, jpegBase64: "current", widthPx: 200, heightPx: 100 };
const goal = "地图输入上海";
const transcript = { item_id: "spoken", transcript: goal };
const tool = { type: "function_call", call_id: "task", name: "run_desktop_automation", arguments: JSON.stringify({ goal }) };
const result = { id: tool.call_id, name: tool.name, response: { status: "ok" } };
function nextFrame() {
  let resolve!: (frame: typeof screen) => void;
  const promise = new Promise<typeof screen>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(options: Partial<LiveConnectOptions> = {}) {
  const socket = new Socket();
  const factory = vi.fn(() => socket);
  const onUsage = vi.fn();
  const adapter = new OpenAIRealtimeLiveAdapter({
    apiKey: "synthetic", modelName: "gpt-realtime-mini", defaultVoice: "coral", vadSilenceDurationMs: 700,
    webSocketFactory: factory, onUsage,
  });
  const callbacks = {
    onReady: vi.fn(), onError: vi.fn(), onAudio: vi.fn(), onTranscript: vi.fn(), onInterrupted: vi.fn(),
    onToolCall: vi.fn(), onToolCallCancellation: vi.fn(), onInteractionStatus: vi.fn(),
  };
  const connecting = adapter.connect({ latestFrame: () => screen, ...options, callbacks });
  socket.receive("session.created");
  const setup = async () => {
    socket.receive("session.updated");
    await connecting;
  };
  return { adapter, socket, factory, callbacks, onUsage, setup, connecting };
}

afterEach(() => vi.useRealTimers());

it("pins GA, enables transcription and server VAD, converts PCM and waits for committed audio and a separate image", async () => {
  expect(() => new OpenAIRealtimeLiveAdapter({ apiKey: "" })).toThrow();
  const { adapter, socket, factory, callbacks, setup, onUsage } = fixture();
  expect(factory).toHaveBeenCalledWith("wss://api.openai.com/v1/realtime?model=gpt-realtime-mini",
    { headers: { Authorization: "Bearer synthetic" } });
  expect(callbacks.onReady).not.toHaveBeenCalled();
  expect(socket.sent[0]).toMatchObject({ type: "session.update", session: {
    type: "realtime", output_modalities: ["audio"], audio: {
      input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-4o-mini-transcribe" },
        turn_detection: { type: "server_vad", create_response: false, interrupt_response: true, silence_duration_ms: 700 } },
      output: { voice: "coral" },
    },
  } });
  await setup();
  adapter.sendAudio(Buffer.alloc(3200).toString("base64"));
  expect(Buffer.from(socket.sent.at(-1)!.audio, "base64").length).toBe(4800);
  adapter.sendVideoFrame("throttled", "image/jpeg", basis);
  socket.receive("input_audio_buffer.speech_started", { item_id: "spoken" });
  socket.receive("input_audio_buffer.speech_stopped", { item_id: "spoken" });
  adapter.sendAudioEnd();
  expect(socket.all("input_audio_buffer.commit")).toEqual([]);
  expect(socket.all("conversation.item.create")).toHaveLength(0);
  socket.receive("input_audio_buffer.committed", transcript);
  socket.receive("input_audio_buffer.committed", transcript);
  const { item } = socket.sent.at(-1)!;
  expect(item.content).toEqual([{ type: "input_image", image_url: "data:image/jpeg;base64,current" }]);
  socket.acknowledge("wrong");
  expect(socket.all("response.create")).toHaveLength(0);
  socket.acknowledge(item.id);
  socket.acknowledge(item.id);
  expect(socket.all("response.create")).toHaveLength(1);
  socket.respond("r");
  expect(onUsage).toHaveBeenCalledWith({ total_tokens: 3 });
  expect(callbacks.onInteractionStatus).toHaveBeenLastCalledWith("IDLE", false, undefined, undefined, "late");
  socket.receive("conversation.item.input_audio_transcription.completed", transcript);
  socket.receive("conversation.item.input_audio_transcription.completed", transcript);
  expect(callbacks.onTranscript).toHaveBeenCalledTimes(1);
  expect(callbacks.onInteractionStatus.mock.calls.filter(([, missed]) => missed)).toEqual([["IDLE", true]]);
  adapter.close();
});

it("keeps the two newest acknowledged screenshots across a long session with silent scrolling", async () => {
  let frame = screen;
  const { adapter, socket, setup, onUsage } = fixture({ latestFrame: () => frame });
  await setup();
  const ids: string[] = [];
  for (let turn = 1; turn <= 128; turn++) {
    const text = `turn-${turn}`;
    frame = { ...screen, frameId: turn, captureNtpMs: turn * 10, jpegBase64: `page-${turn}` };
    adapter.sendText(text);
    const image = socket.sent.at(-1)!.item;
    ids.push(image.id);
    expect(image.content[0].image_url).toBe("data:image/jpeg;base64," + frame.jpegBase64);
    expect(socket.sent.at(-2)?.item.content).toEqual([{ type: "input_text", text }]);
    socket.acknowledge(image.id);
    socket.respond(text);
  }
  expect(socket.all("conversation.item.delete")).toEqual(
    ids.slice(0, -2).map(item_id => ({ type: "conversation.item.delete", item_id })),
  );
  expect(onUsage).toHaveBeenCalledTimes(ids.length);
  adapter.close();
});

it("groups tool results, stamps the sent frame, and waits off the audio path for a fresh frame", async () => {
  const fresh = nextFrame();
  const afterToolFrame = vi.fn(() => fresh.promise);
  const { adapter, socket, setup, callbacks } = fixture({ afterToolFrame });
  await setup();
  adapter.sendText(goal);
  socket.acknowledge();
  socket.respond("a", [tool, tool, { ...tool, call_id: "other" }]);
  expect(callbacks.onToolCall.mock.calls[0]?.[0]).toMatchObject([{ id: "task", basis }, { id: "other", basis }]);
  adapter.sendToolResponse([{ ...result, id: "other" }]);
  expect(afterToolFrame).not.toHaveBeenCalled();
  adapter.sendToolResponse([result, result]);
  expect(afterToolFrame).toHaveBeenCalledTimes(1);
  adapter.sendAudio(Buffer.alloc(3200).toString("base64"));
  expect(socket.sent.at(-1)?.type).toBe("input_audio_buffer.append");
  fresh.resolve({ ...screen, jpegBase64: "after", frameId: 2, captureNtpMs: 20 });
  await fresh.promise;
  expect(socket.all("conversation.item.create").filter(e => e.item.type === "function_call_output")).toHaveLength(2);
  expect(socket.sent.at(-1)?.item.content[0].image_url).toBe("data:image/jpeg;base64,after");
  socket.acknowledge();
  socket.respond("b");
  expect(socket.all("response.create")).toHaveLength(2);
  expect(callbacks.onInteractionStatus.mock.calls.some(([, missed]) => missed)).toBe(false);
  adapter.close();
});

it("truncates at acknowledged playback only and ignores delayed canceled audio, tools and transcription", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive("input_audio_buffer.committed", transcript);
  socket.acknowledge();
  socket.receive("response.created", { response: { id: "r" } });
  const chunk = { response_id: "r", item_id: "output", content_index: 0, delta: Buffer.alloc(4800).toString("base64") };
  socket.receive("response.output_audio.delta", chunk);
  socket.receive("response.output_audio.delta", chunk);
  adapter.acknowledgePlayback(callbacks.onAudio.mock.calls[0]![1]);
  socket.receive("input_audio_buffer.speech_started", { item_id: "new" });
  expect(socket.sent.at(-1)).toEqual({ type: "conversation.item.truncate", item_id: "output", content_index: 0, audio_end_ms: 100 });
  socket.receive("response.output_audio.delta", chunk);
  socket.receive("response.done", { response: { id: "r", status: "cancelled", output: [tool] } });
  socket.receive("conversation.item.input_audio_transcription.completed", transcript);
  expect(callbacks.onAudio).toHaveBeenCalledTimes(2);
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  expect(callbacks.onTranscript).not.toHaveBeenCalled();
  adapter.close();
});

it("retires an unfinished speech commit on Stop without announcing another input", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive("input_audio_buffer.speech_started", { item_id: "old" });
  adapter.cancelActiveToolCalls();
  socket.receive("input_audio_buffer.committed", { item_id: "old" });
  expect(socket.all("conversation.item.create")).toEqual([]);
  expect(callbacks.onInterrupted).not.toHaveBeenCalled();
  adapter.sendText(goal);
  socket.acknowledge();
  socket.respond("next", [tool]);
  expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  adapter.close();
});

it("cancels deferred results and never turns unverified screens into guesses", async () => {
  const fresh = nextFrame();
  const { adapter, socket, setup, callbacks } = fixture({ afterToolFrame: () => fresh.promise });
  await setup();
  adapter.sendText(goal);
  socket.acknowledge();
  socket.respond("a", [tool]);
  adapter.sendToolResponse([result]);
  socket.receive("input_audio_buffer.speech_started", { item_id: "b" });
  fresh.resolve(screen);
  await fresh.promise;
  expect(socket.all("response.create")).toHaveLength(1);
  expect(socket.all("conversation.item.create").filter(e => e.item.content?.[0].type === "input_image")).toHaveLength(1);
  expect(callbacks.onInterrupted).toHaveBeenCalled();
  adapter.close();
});

it("times out incomplete handshakes and reports missing frames without generating responses", async () => {
  vi.useFakeTimers();
  const pending = fixture();
  vi.advanceTimersByTime(15000);
  await expect(pending.connecting).rejects.toThrow();
  expect(pending.socket.readyState).toBe(3);
  const { adapter, socket, setup, callbacks } = fixture({ latestFrame: () => null });
  await setup();
  adapter.sendText(goal);
  for (let i = 0; i < 5; i++) {
    vi.advanceTimersByTime(1000);
    adapter.sendVideoFrame("throttled", "image/jpeg", basis);
  }
  expect(socket.all("response.create")).toHaveLength(0);
  expect(callbacks.onError).toHaveBeenCalledTimes(1);
  adapter.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves fully acknowledged playback alone and only retires confirmed screenshots", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  adapter.sendText("superseded");
  const stale = socket.sent.at(-1)?.item.id;
  expect(stale.length).toBeLessThanOrEqual(32);
  adapter.sendText("current");
  const current = socket.sent.at(-1)?.item.id;
  socket.acknowledge("unrelated");
  expect(socket.all("conversation.item.delete")).toHaveLength(0);
  socket.acknowledge(stale);
  socket.acknowledge(stale);
  expect(socket.all("conversation.item.delete")).toEqual([{ type: "conversation.item.delete", item_id: stale }]);
  callbacks.onInterrupted.mockClear();
  expect(socket.all("response.create")).toHaveLength(0);
  socket.acknowledge(current);
  socket.receive("response.created", { response: { id: "a" } });
  socket.receive("response.output_audio.delta", { response_id: "a", item_id: "out", content_index: 0,
    delta: Buffer.alloc(4800).toString("base64") });
  adapter.acknowledgePlayback(callbacks.onAudio.mock.calls[0]![1]);
  socket.receive("response.done", { response: { id: "a", status: "completed", output: [] } });
  socket.receive("input_audio_buffer.speech_started", { item_id: "new" });
  expect(callbacks.onInterrupted).not.toHaveBeenCalled();
  expect(socket.all("conversation.item.truncate")).toEqual([]);
  adapter.close();
});

it("ignores stale audio and tools while a replacement image waits for cancellation", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  adapter.sendText("first");
  socket.acknowledge();
  socket.receive("response.created", { response: { id: "a" } });
  adapter.sendText("second");
  socket.acknowledge();
  expect(socket.all("response.create")).toHaveLength(1);
  socket.receive("response.done", { response: { id: "a", status: "completed", output: [tool] } });
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  expect(socket.all("response.create")).toHaveLength(2);
  socket.respond("b", [{ ...tool, arguments: "invalid" }, { ...tool, arguments: "{}" }]);
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  adapter.close();
});

it("does not let a late speech commit displace a newer typed prompt", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive("input_audio_buffer.speech_started", transcript);
  adapter.sendText("typed");
  const image = socket.sent.at(-1)?.item.id;
  socket.receive("input_audio_buffer.committed", transcript);
  socket.receive("conversation.item.input_audio_transcription.completed", transcript);
  socket.acknowledge(image);
  expect(socket.all("response.create")).toHaveLength(1);
  expect(socket.all("conversation.item.create")).toHaveLength(2);
  expect(callbacks.onTranscript).not.toHaveBeenCalled();
  adapter.close();
});

it("tolerates only a correlated cancel racing a natural response ending", async () => {
  const { adapter, socket, setup } = fixture();
  await setup();
  adapter.sendText("first");
  socket.acknowledge();
  socket.receive("response.created", { response: { id: "old" } });
  adapter.sendText("second");
  adapter.sendText("third");
  socket.acknowledge();
  expect(socket.all("response.cancel")).toHaveLength(1);
  const event_id = socket.all("response.cancel")[0]?.event_id;
  expect(event_id).toBeTruthy();
  socket.receive("response.done", { response: { id: "old", status: "completed", output: [] } });
  socket.receive("error", { error: { code: "response_cancel_not_active", event_id } });
  expect(adapter.isOpen()).toBe(true);
  expect(socket.all("response.create")).toHaveLength(2);
  socket.receive("error", { error: { code: "response_cancel_not_active", event_id: "other" } });
  expect(adapter.isOpen()).toBe(false);
});

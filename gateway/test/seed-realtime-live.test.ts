import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { LiveSessionSupervisor } from "../src/live-session.js";
import { SeedRealtimeLiveAdapter } from "../src/seed-realtime-live.js";

class Socket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(event: object) { this.emit("message", Buffer.from(JSON.stringify(event))); }
  close() {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from("private"));
  }
}

function fixture() {
  const socket = new Socket();
  const factory = vi.fn(() => socket);
  const adapter = new SeedRealtimeLiveAdapter({
    apiKey: "fixture", defaultVoice: "demo-voice", webSocketFactory: factory,
  });
  const callbacks = {
    onReady: vi.fn(), onAudio: vi.fn(), onInteractionStatus: vi.fn(), onTranscript: vi.fn(),
    onToolCall: vi.fn(), onToolCallCancellation: vi.fn(), onInterrupted: vi.fn(), onError: vi.fn(),
  };
  const connecting = adapter.connect({ callbacks });
  socket.emit("open");
  const setup = async () => {
    socket.receive({ type: "session.created", session: { id: "demo" } });
    await connecting;
  };
  return { adapter, socket, factory, callbacks, connecting, setup };
}

afterEach(() => { vi.useRealTimers(); });

it("pins the Seed session, sends JPEG at most twice a second and never uses TTS to fake user text", async () => {
  vi.useFakeTimers();
  expect(() => new SeedRealtimeLiveAdapter({ apiKey: "" })).toThrow(/key/i);
  const { adapter, socket, factory, callbacks, setup } = fixture();
  expect(factory).toHaveBeenCalledWith("wss://openspeech.bytedance.com/api/v3/realtime", {
    headers: { "X-Api-Key": "fixture" },
  });
  expect(socket.sent[0]).toMatchObject({
    type: "session.create", session: {
      model: "1.3.0.0", instructions: expect.stringContaining("SkyPilot"),
      audio: {
        input: { format: { type: "pcm", rate: 16000 } },
        output: { format: { type: "pcm_s16le", rate: 24000 }, voice: "demo-voice" },
      },
      tools: expect.arrayContaining([expect.objectContaining({ name: "run_desktop_automation" })]),
    },
    extension: { video: { frame_format: "JPEG", frame_rate: 2 } },
  });
  expect(callbacks.onReady).not.toHaveBeenCalled();
  await setup();
  expect(callbacks.onReady).toHaveBeenCalledTimes(1);
  expect(socket.sent.at(-1)?.type).toBe("input_audio_mute.commit");
  adapter.sendText("hi");
  expect(callbacks.onTranscript).toHaveBeenCalledWith({ role: "assistant", text: expect.stringContaining("麦克风"), final: true, notice: true });
  expect(callbacks.onInteractionStatus).toHaveBeenCalledWith("IDLE", false);
  adapter.sendVideoFrame("first");
  vi.advanceTimersByTime(499);
  adapter.sendVideoFrame("skip");
  vi.advanceTimersByTime(1);
  adapter.sendVideoFrame("second");
  expect(socket.sent.filter(e => e.type === "input_image_buffer.append").map(e => e.image)).toEqual(["first", "second"]);
  adapter.close();
});

it("paces microphone chunks at 20 ms and mutes only after draining buffered audio", async () => {
  vi.useFakeTimers();
  const { adapter, socket, setup } = fixture();
  await setup();
  const pcm = Buffer.alloc(3200);
  adapter.sendAudio(pcm.toString("base64"));
  adapter.sendAudioEnd();
  const audio = () => socket.sent.filter(e => e.type === "input_audio_buffer.append");
  expect(audio()).toHaveLength(1);
  vi.advanceTimersByTime(79);
  expect(audio()).toHaveLength(4);
  expect(socket.sent.at(-1)?.type).toBe("input_audio_buffer.append");
  vi.advanceTimersByTime(21);
  expect(Buffer.concat(audio().map(e => Buffer.from(e.audio, "base64")))).toEqual(pcm);
  expect(socket.sent.at(-1)?.type).toBe("input_audio_mute.commit");
  adapter.sendAudio(pcm.toString("base64"));
  expect(socket.sent.slice(-2).map(e => e.type)).toEqual(["input_audio_unmute.commit", "input_audio_buffer.append"]);
  adapter.close();
  expect(vi.getTimerCount()).toBe(0);
});

const asr = { type: "conversation.item.input_audio_transcription.completed", transcript: "地图输入上海" };
const item = { call_id: "field", name: "run_desktop_automation", arguments: JSON.stringify({ goal: asr.transcript }) };
const tool = { type: "response.function_call_arguments.done", items: [item] };
const result = { id: "field", name: item.name, response: { status: "ok" } };

it.each(["started", "completed"])("retires a Seed input even when response.created arrives after Stop (%s)", async phase => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive({ ...asr, type: "conversation.item.input_audio_transcription." + phase, item_id: "old" });
  adapter.cancelActiveToolCalls();
  socket.receive({ type: "response.created", question_id: "old" });
  socket.receive({ ...tool, question_id: "old" });
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  adapter.close();
});

it("a retired Seed question cannot reclaim a newer response", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive({ ...asr, item_id: "old" });
  socket.receive({ type: "response.created", question_id: "old" });
  socket.receive(tool);
  adapter.cancelActiveToolCalls();
  expect(callbacks.onToolCallCancellation).toHaveBeenCalledWith([item.call_id]);
  socket.receive({ ...asr, item_id: "current" });
  socket.receive({ type: "response.created", question_id: "current" });
  socket.receive({ type: "response.created", question_id: "old" });
  for (const question_id of ["old", "current"]) {
    socket.receive({ ...tool, question_id, items: [{ ...item, call_id: question_id }] });
  }
  expect(callbacks.onToolCall.mock.calls.flatMap(([calls]) => calls.map((c: { id: string }) => c.id))).toEqual(["field", "current"]);
  adapter.close();
});

it("marks an answer that finishes before Seed recognition without requesting a retry", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive({ type: "response.created" });
  socket.receive({ type: "response.output_text.done", text: "42" });
  socket.receive({ type: "response.done" });
  expect(callbacks.onInteractionStatus).toHaveBeenLastCalledWith("IDLE", false, undefined, undefined, "late");
  adapter.close();
});

it("decouples ASR from playback and requests a missed-field check only on a natural tool-free response", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive(asr);
  expect(callbacks.onTranscript).toHaveBeenCalledWith({ role: "user", text: asr.transcript, final: true });
  expect(callbacks.onInteractionStatus).not.toHaveBeenCalled();
  socket.receive({ type: "response.created" });
  socket.receive({ type: "response.output_audio.delta", delta: "pcm" });
  socket.receive({ type: "response.done" });
  socket.receive({ type: "response.done" });
  expect(callbacks.onInteractionStatus.mock.calls).toEqual([["IN_PROGRESS"], ["IDLE", true]]);
  expect(callbacks.onAudio).toHaveBeenCalledWith("pcm");
  adapter.close();
});

it("pairs calls with results once and excludes canceled or malformed desktop actions", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive(asr);
  socket.receive({ type: "response.created" });
  socket.receive({ ...tool, items: [{ ...item, arguments: "{" }, { ...item, arguments: "{}" }] });
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  socket.receive(tool);
  socket.receive(tool);
  socket.receive({ type: "response.done" });
  expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
  adapter.sendToolResponse([result]);
  adapter.sendToolResponse([result]);
  expect(socket.sent.filter(e => e.type === "conversation.item.create")).toEqual([{
    type: "conversation.item.create", items: [
      { call_id: "field", role: "tool", content: [{ type: "input_text", text: JSON.stringify(result.response) }] },
    ],
  }]);
  socket.receive({ type: "response.created" });
  socket.receive({ ...tool, items: [{ ...item, call_id: "cancel" }] });
  socket.receive({ type: "response.canceled" });
  socket.receive({ type: "response.output_audio.delta", delta: "late" });
  socket.receive({ type: "response.done" });
  adapter.sendToolResponse([{ ...result, id: "cancel" }]);
  expect(callbacks.onInterrupted).toHaveBeenCalledTimes(1);
  expect(callbacks.onToolCallCancellation).toHaveBeenCalledWith(["cancel"]);
  expect(callbacks.onAudio).not.toHaveBeenCalled();
  expect(socket.sent.filter(e => e.type === "conversation.item.create")).toHaveLength(1);
  expect(callbacks.onInteractionStatus.mock.calls.some(([, missed]) => missed)).toBe(false);
  adapter.close();
});

it("ends incomplete handshakes and suppresses stale events after close", async () => {
  vi.useFakeTimers();
  for (const reason of ["close", "timeout", "error"]) {
    const { adapter, socket, connecting, callbacks } = fixture();
    if (reason === "close") adapter.close();
    if (reason === "timeout") vi.advanceTimersByTime(15000);
    if (reason === "error") socket.receive({ type: "error", message: "private" });
    await expect(connecting).rejects.toThrow(/^Seed Live [^:]+$/);
    socket.receive({ type: "session.created" });
    expect(callbacks.onReady).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("rejects malformed tool frames without entering the desktop and retires pending calls on disconnect", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive({ type: "response.created", question_id: "q1" });
  socket.receive({ type: "response.output_audio.delta", question_id: "old", delta: "stale" });
  expect(callbacks.onAudio).not.toHaveBeenCalled();
  socket.receive(tool);
  socket.receive({ type: tool.type, items: {} });
  expect(callbacks.onError).toHaveBeenCalledTimes(1);
  expect(callbacks.onToolCallCancellation).toHaveBeenCalledWith(["field"]);
  expect(adapter.isOpen()).toBe(false);
  socket.receive(tool);
  expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
});

it("never executes a duplicate or interrupted ASR item and accepts the next utterance", async () => {
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  socket.receive({ ...asr, item_id: "one" });
  socket.receive({ type: "response.created", question_id: "one" });
  socket.receive({ ...asr, item_id: "one" });
  socket.receive({ type: "response.canceled", question_id: "one" });
  socket.receive({ type: "response.created", question_id: "two" });
  socket.receive({ type: "response.canceled", question_id: "two" });
  socket.receive({ ...asr, item_id: "two" });
  socket.receive({ ...asr, item_id: "three" });
  expect(callbacks.onTranscript).toHaveBeenCalledTimes(2);
  adapter.close();
});

it("keeps the actual Seed response frame when another screen arrives before the tool call", async () => {
  vi.useFakeTimers();
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  const basis = { frameId: 1, displayGeneration: 1, captureNtpMs: 100 };
  adapter.sendVideoFrame("before", "image/jpeg", basis);
  socket.receive({ type: "response.created" });
  vi.advanceTimersByTime(550);
  adapter.sendVideoFrame("after", "image/jpeg", { frameId: 2, displayGeneration: 2, captureNtpMs: 650 });
  socket.receive(tool);
  expect(callbacks.onToolCall.mock.calls[0]?.[0][0].basis).toEqual(basis);
  adapter.close();
});

it("primes a resumed session with the current display before the first microphone packet", async () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const supervisor = new LiveSessionSupervisor({
    idleTimeoutMs: 1000,
    liveFactory: () => new SeedRealtimeLiveAdapter({
      apiKey: "fixture",
      webSocketFactory: () => {
        const socket = new Socket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.emit("open");
          socket.receive({ type: "session.created" });
        });
        return socket;
      },
    }),
  });
  let screen = "before";
  await supervisor.start({ callbacks: {}, latestFrame: () => ({
    frameId: 1, captureNtpMs: 1200, displayGeneration: 1, jpegBase64: screen, widthPx: 100, heightPx: 90,
  }) });
  await vi.advanceTimersByTimeAsync(1001);
  await supervisor.sendVideoFrame("not delivered");
  expect(sockets).toHaveLength(1);
  screen = "current";
  await supervisor.sendAudio(Buffer.alloc(640).toString("base64"));
  expect(sockets[1]?.sent.slice(-3)).toMatchObject([
    { type: "input_image_buffer.append", image: "current" },
    { type: "input_audio_unmute.commit" },
    { type: "input_audio_buffer.append" },
  ]);
  await supervisor.close();
  expect(vi.getTimerCount()).toBe(0);
});

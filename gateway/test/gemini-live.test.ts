import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { Gemini4LiveAdapter } from "../src/live-session.js";

class Socket extends EventEmitter {
  readyState = 1;
  sent: Record<string, any>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(event: unknown) { this.emit("message", Buffer.from(JSON.stringify(event))); }
  close() {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from("secret"));
  }
}

function fixture() {
  const socket = new Socket();
  const factory = vi.fn(() => socket);
  const adapter = new Gemini4LiveAdapter({
    managed: true, apiKey: "synthetic", defaultVoice: "Aoede", vadSilenceDurationMs: 650,
    webSocketFactory: factory,
  });
  const callbacks = {
    onReady: vi.fn(), onAudio: vi.fn(), onInteractionStatus: vi.fn(), onTranscript: vi.fn(),
    onToolCall: vi.fn(), onToolCallCancellation: vi.fn(), onError: vi.fn(), onClose: vi.fn(),
  };
  const connecting = adapter.connect({ callbacks });
  socket.emit("open");
  const setup = async () => {
    socket.receive({ setupComplete: {} });
    await connecting;
  };
  return { adapter, socket, factory, callbacks, connecting, setup };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("requires an explicit key even when the Google SDK has ambient credentials", () => {
  vi.stubEnv("GEMINI_API_KEY", "ambient");
  expect(() => new Gemini4LiveAdapter({ managed: true })).toThrow(/key/i);
});

it("pins the managed endpoint, negotiates before readiness and limits video to 1 fps", async () => {
  vi.useFakeTimers();
  vi.stubEnv("GOOGLE_GEMINI_BASE_URL", "https://placeholder.invalid");
  vi.stubEnv("GOOGLE_GENAI_USE_VERTEXAI", "true");
  const { adapter, socket, factory, callbacks, setup } = fixture();
  expect(factory).toHaveBeenCalledWith(
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=synthetic",
    { headers: {} },
  );
  expect(socket.sent[0]?.setup).toMatchObject({
    model: "models/gemini-live-1",
    generationConfig: {
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } },
      responseModalities: ["AUDIO"], thinkingConfig: { thinkingLevel: "LOW" },
    },
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 650 } },
    inputAudioTranscription: {}, outputAudioTranscription: {},
  });
  expect(callbacks.onReady).not.toHaveBeenCalled();
  await setup();
  expect(callbacks.onReady).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await adapter.sendAudio("pcm");
  await adapter.sendVideoFrame("first");
  vi.advanceTimersByTime(999);
  await adapter.sendVideoFrame("too soon");
  vi.advanceTimersByTime(1);
  await adapter.sendVideoFrame("next");
  expect(socket.sent.slice(1)).toEqual([
    { realtimeInput: { audio: { data: "pcm", mimeType: "audio/pcm;rate=16000" } } },
    { realtimeInput: { video: { data: "first", mimeType: "image/jpeg" } } },
    { realtimeInput: { video: { data: "next", mimeType: "image/jpeg" } } },
  ]);
  adapter.close();
  socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "old" } }] } } });
  expect(callbacks.onAudio).not.toHaveBeenCalled();
});

const input = { serverContent: { inputTranscription: { text: "在地图输入框中输入上海", finished: true } } };
const reasoning = { serverContent: { turnComplete: true, interactionStatus: "IN_PROGRESS" } };
const idle = { serverContent: { turnComplete: true, interactionStatus: "IDLE" } };
const call = { id: "maps", name: "run_desktop_automation", args: { goal: "在地图输入框中输入上海" } };
const tool = { toolCall: { functionCalls: [call] } };

it.each(["interimInputTranscription", "inputTranscription"])("a final fragment of the cancelled Gemini %s cannot rearm a tool", async source => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive({ serverContent: { [source]: { text: "点击第一", finished: false } } });
  adapter.cancelActiveToolCalls();
  adapter.cancelActiveToolCalls();
  socket.receive({ serverContent: { inputTranscription: { text: "项", finished: true } } });
  socket.receive(tool);
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  socket.receive(input);
  socket.receive({ toolCall: { functionCalls: [{ ...call, id: "new" }] } });
  expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  adapter.close();
});

it("cancels text queued inside the Gemini adapter without swallowing the next prompt", async () => {
  const { adapter, socket, setup } = fixture();
  await setup();
  const old = adapter.sendText("old");
  adapter.cancelActiveToolCalls();
  await old;
  await adapter.sendText("new");
  expect(socket.sent.flatMap(e => e.realtimeInput?.text ?? [])).toEqual(["new"]);
  adapter.close();
});

it("retires Gemini tool results and speech output until another request", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive(input);
  socket.receive(tool);
  adapter.cancelActiveToolCalls();
  expect(callbacks.onToolCallCancellation).toHaveBeenCalledWith([call.id]);
  await adapter.sendToolResponse([{ id: call.id, name: call.name, response: { status: "ok" } }]);
  socket.receive({ serverContent: { outputTranscription: { text: "late", finished: true } } });
  socket.receive(idle);
  socket.receive({ toolCall: { functionCalls: [{ ...call, id: "late" }] } });
  expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  expect(callbacks.onTranscript).toHaveBeenCalledOnce();
  expect(socket.sent.some(e => e.toolResponse)).toBe(false);
  await adapter.sendText("在地图输入杭州");
  socket.receive({ toolCall: { functionCalls: [{ ...call, id: "new" }] } });
  expect(callbacks.onToolCall).toHaveBeenCalledTimes(2);
  adapter.close();
});

it("checks a missed field request exactly once after reasoning reaches idle", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive(input);
  socket.receive(reasoning);
  expect(callbacks.onTranscript).toHaveBeenCalledWith({ role: "user", text: call.args.goal, final: true });
  expect(callbacks.onInteractionStatus.mock.calls).toEqual([["IN_PROGRESS"]]);
  socket.receive(idle);
  socket.receive(idle);
  expect(callbacks.onInteractionStatus.mock.calls.filter(([, missed]) => missed)).toEqual([["IDLE", true]]);
  adapter.close();
});

it("never retries a cancelled, rejected or already dispatched request, including result narration", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  for (const cause of [{ interrupted: true }, { waitingForInput: true }, { turnCompleteReason: "RESPONSE_REJECTED" }]) {
    socket.receive(input);
    socket.receive({ serverContent: { ...idle.serverContent, ...cause } });
  }
  socket.receive(input);
  socket.receive(reasoning);
  socket.receive(tool);
  socket.receive(tool);
  socket.receive(idle);
  const response = { id: call.id, name: call.name, response: { status: "ok" } };
  await adapter.sendToolResponse([response]);
  expect(socket.sent.at(-1)).toEqual({ toolResponse: { functionResponses: [response] } });
  socket.receive(input); // Late input transcription at tool-result narration.
  socket.receive(idle);
  socket.receive(tool);
  expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
  socket.receive({ toolCall: { functionCalls: [{ ...call, id: "cancel" }] } });
  socket.receive({ toolCallCancellation: { ids: ["cancel"] } });
  expect(callbacks.onToolCallCancellation).toHaveBeenCalledWith(["cancel"]);
  await adapter.sendToolResponse([{ ...response, id: "cancel" }]);
  expect(socket.sent).toHaveLength(2);
  expect(callbacks.onInteractionStatus.mock.calls.some(([, missed]) => missed)).toBe(false);
  adapter.close();
});

it("closes an unfinished handshake on timeout, shutdown or a redacted upstream failure", async () => {
  vi.useFakeTimers();
  for (const cause of ["timeout", "close", "error"]) {
    const { adapter, socket, callbacks, connecting } = fixture();
    if (cause === "timeout") vi.advanceTimersByTime(15_000);
    else if (cause === "close") adapter.close();
    else socket.emit("error", new Error("secret"));
    await expect(connecting).rejects.toThrow(/^Gemini Live [^:]+$/);
    expect(socket.readyState).toBe(3);
    expect(callbacks.onReady).not.toHaveBeenCalled();
    expect(JSON.stringify(callbacks.onClose.mock.calls)).not.toContain("secret");
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("does not dispatch a managed tool without an ID, declared name or required input", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive({ toolCall: { functionCalls: [
    { ...call, id: undefined }, { ...call, name: undefined }, { ...call, name: "unavailable" },
    { ...call, args: {} }, { ...call, args: [] }, { ...call, name: "inspect_active_window", args: null }, { ...call, args: { goal: " " } },
  ] } });
  expect(callbacks.onToolCall).not.toHaveBeenCalled();
  socket.receive(tool);
  expect(callbacks.onToolCall).toHaveBeenCalledWith([call]);
  adapter.close();
});

it("never treats a partial transcript at a Talker boundary as a completed instruction", async () => {
  const { adapter, socket, callbacks, setup } = fixture();
  await setup();
  socket.receive({ serverContent: { inputTranscription: { text: "在地图输入框中输入上", finished: false } } });
  socket.receive(reasoning);
  expect(callbacks.onTranscript).not.toHaveBeenCalledWith(expect.objectContaining({ final: true }));
  socket.receive({ serverContent: { inputTranscription: { text: "海", finished: true } } });
  expect(callbacks.onTranscript).toHaveBeenLastCalledWith({ role: "user", text: call.args.goal, final: true });
  adapter.close();
});

it("does not label a Gemini tool with a later frame or a frame dropped by rate limiting", async () => {
  vi.useFakeTimers();
  const { adapter, socket, setup, callbacks } = fixture();
  await setup();
  const basis = { frameId: 1, displayGeneration: 1, captureNtpMs: 100 };
  await adapter.sendVideoFrame("accepted", "image/jpeg", basis);
  await adapter.sendVideoFrame("dropped", "image/jpeg", { ...basis, frameId: 2 });
  socket.receive(input);
  vi.advanceTimersByTime(1200);
  await adapter.sendVideoFrame("new", "image/jpeg", { ...basis, frameId: 3, displayGeneration: 2 });
  socket.receive(tool);
  expect(callbacks.onToolCall.mock.calls[0]?.[0][0].basis).toEqual(basis);
  adapter.close();
});

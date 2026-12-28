import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  buildLiveSystemInstruction, validatedLiveCall,
  type LiveConnectOptions, type LiveFrameBasis, type LiveModelAdapter,
  type LiveToolCall, type LiveToolResponseItem,
} from "./live-session.js";
import { Pcm16To24 } from "./pcm-resampler.js";
import { buildQwenRealtimeTools, type RealtimeWebSocketFactory, type RealtimeWebSocketLike } from "./qwen-omni-live.js";

export const OPENAI_LIVE_URL = "wss://api.openai.com/v1/realtime";
export const OPENAI_LIVE_MODEL = "gpt-realtime";
export const OPENAI_LIVE_VOICE = "marin";

interface Options {
  apiKey: string;
  modelName?: "gpt-realtime" | "gpt-realtime-mini";
  defaultVoice?: string;
  vadSilenceDurationMs?: number;
  webSocketFactory?: RealtimeWebSocketFactory;
  onUsage?: (usage: Record<string, unknown>) => void;
}

type Screen = LiveFrameBasis & { jpegBase64: string };
interface Turn {
  itemId?: string;
  transcript: boolean;
  completed: boolean;
  hadTools: boolean;
  pending: Set<string>;
  abort: AbortController;
  basis?: LiveFrameBasis;
  image?: string;
  ready?: boolean;
}

interface Playback {
  itemId: string;
  index: number;
  bytes: number;
  heard: number;
  chunks: Map<string, number>;
}

export class OpenAIRealtimeLiveAdapter implements LiveModelAdapter {
  readonly modelName: string;
  private readonly pcm = new Pcm16To24();
  private socket?: RealtimeWebSocketLike;
  private stop?: () => void;
  private options!: LiveConnectOptions;
  private screen?: Screen;
  private spokenItem?: string;
  private readonly committed = new Set<string>();
  private readonly calls = new Set<string>();
  private readonly retiredImages = new Set<string>();
  private readonly images: string[] = [];
  private turn?: Turn;
  private responding?: { turn: Turn; id?: string; cancelled?: boolean };
  private cancelId?: string;
  private playback?: Playback;
  private frameTimeout?: NodeJS.Timeout;
  private audioPending = false;

  constructor(private readonly config: Options) {
    if (!config.apiKey.trim()) throw new Error("OpenAI Realtime requires an explicit API key");
    this.modelName = config.modelName ?? OPENAI_LIVE_MODEL;
    if (this.modelName !== OPENAI_LIVE_MODEL && this.modelName !== "gpt-realtime-mini") throw new Error("Unsupported Realtime model");
  }

  connect(options: LiveConnectOptions): Promise<void> {
    this.close();
    this.options = options;
    const { callbacks } = options;
    const factory = this.config.webSocketFactory ?? ((url, opts) => new WebSocket(url, opts));
    const socket = factory(OPENAI_LIVE_URL + "?model=" + this.modelName,
      { headers: { Authorization: "Bearer " + this.config.apiKey } });
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish("setup timed out"), 15_000);
      const finish = (reason?: string, code?: number) => {
        if (this.stop !== stop) return;
        this.stop = undefined;
        clearTimeout(timeout);
        const ready = !!this.socket;
        this.socket = undefined;
        this.retireTurn();
        this.responding = this.playback = this.screen = this.spokenItem = undefined;
        this.audioPending = false;
        this.cancelId = undefined;
        this.images.length = 0;
        this.retiredImages.clear();
        this.committed.clear();
        this.calls.clear();
        this.pcm.reset();
        if (socket.readyState < WebSocket.CLOSING) socket.close();
        if (!ready) reject(new Error("OpenAI Realtime " + (reason ?? "handshake closed")));
        else if (reason) callbacks.onError?.(new Error("OpenAI Realtime " + reason));
        if (code !== undefined) callbacks.onClose?.({ code });
      };
      const stop = () => finish();
      this.stop = stop;
      socket.on("error", () => finish("connection failed"));
      socket.on("close", code => finish(undefined, code));
      let configured = false;
      socket.on("message", data => {
        if (this.stop !== stop) return;
        let event;
        try { event = JSON.parse(data.toString()); } catch { return finish("invalid event"); }
        // The response can finish between local barge-in and delivery of response.cancel.
        if (event?.type === "error" && this.cancelId && event.error?.event_id === this.cancelId &&
            event.error.code === "response_cancel_not_active") {
          this.cancelId = undefined;
          return;
        }
        if (!event || event.type === "error") return finish("request failed");
        if (this.socket) return this.receive(event);
        if (!configured && event.type === "session.created") {
          const format = { type: "audio/pcm", rate: 24000 };
          socket.send(JSON.stringify({ type: "session.update", session: {
            type: "realtime", output_modalities: ["audio"],
            instructions: buildLiveSystemInstruction(options.customInstructions, options.getMemoryContext?.() ?? options.memoryContext)
              + "\nYou see snapshots, not continuous video. Only use the newest screenshot as evidence.",
            audio: {
              input: {
                format, transcription: { model: "gpt-4o-mini-transcribe" },
                turn_detection: { type: "server_vad", create_response: false, interrupt_response: true,
                  silence_duration_ms: this.config.vadSilenceDurationMs ?? 600 },
              },
              output: { format, voice: this.config.defaultVoice ?? OPENAI_LIVE_VOICE },
            },
            tools: buildQwenRealtimeTools(options.tools),
          } }));
          configured = true;
        } else if (configured && event.type === "session.updated") {
          clearTimeout(timeout);
          this.socket = socket;
          callbacks.onReady?.();
          resolve();
        }
      });
    });
  }

  close(): void { this.stop?.(); }
  isOpen(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  private send(event: object): void { this.socket?.send(JSON.stringify(event)); }

  sendAudio(pcm16Base64: string): void {
    if (!this.socket) return;
    const audio = this.pcm.convert(pcm16Base64);
    if (audio) {
      this.audioPending = true;
      this.send({ type: "input_audio_buffer.append", audio });
    }
  }

  sendAudioEnd(): void {
    // Let server VAD own the commit even when the microphone stops mid-utterance.
    if (this.audioPending) this.send({ type: "input_audio_buffer.append",
      audio: Buffer.alloc(48 * ((this.config.vadSilenceDurationMs ?? 600) + 100)).toString("base64") });
    this.audioPending = false;
    this.pcm.reset();
  }

  sendVideoFrame(jpegBase64: string, _mime?: string, basis?: LiveFrameBasis): void {
    if (!this.socket || !basis) return;
    this.screen = { ...basis, jpegBase64 };
    if (this.turn && !this.turn.basis) this.attachScreen(this.turn);
  }

  sendText(text: string): void {
    if (!this.socket) return;
    this.interrupt(text);
    this.send({ type: "conversation.item.create", item: {
      type: "message", role: "user", content: [{ type: "input_text", text }],
    } });
    this.startTurn();
  }

  private startTurn(itemId?: string): void {
    this.retireTurn();
    this.turn = {
      itemId, transcript: !itemId, completed: false, hadTools: false,
      pending: new Set(), abort: new AbortController(),
    };
    this.attachScreen(this.turn);
  }

  private attachScreen(turn: Turn, frame = this.options.latestFrame ? this.options.latestFrame() : this.screen): void {
    if (!frame && this.frameTimeout) return;
    clearTimeout(this.frameTimeout);
    this.frameTimeout = setTimeout(() => {
      this.retireTurn();
      this.options.callbacks.onError?.(new Error("OpenAI Realtime screen unavailable"));
    }, 3000);
    if (!frame) return;
    const { frameId, displayGeneration, captureNtpMs } = frame;
    turn.basis = { frameId, displayGeneration, captureNtpMs };
    turn.image = randomUUID().replaceAll("-", "");
    this.send({ type: "conversation.item.create", item: {
      type: "message", role: "user", id: turn.image,
      content: [{ type: "input_image", image_url: "data:image/jpeg;base64," + frame.jpegBase64 }],
    } });
  }

  private respond(): void {
    const turn = this.turn;
    if (!turn?.ready || this.responding) return;
    turn.ready = false;
    this.responding = { turn };
    this.options.callbacks.onInteractionStatus?.("IN_PROGRESS");
    this.send({ type: "response.create" });
  }

  private retireTurn(): void {
    clearTimeout(this.frameTimeout);
    this.frameTimeout = undefined;
    const turn = this.turn;
    this.turn = undefined;
    if (!turn) return;
    if (turn.image) this.retiredImages.add(turn.image);
    turn.abort.abort();
    if (turn.pending.size) this.options.callbacks.onToolCallCancellation?.([...turn.pending]);
  }

  cancelActiveToolCalls(preserveResponse = false): void {
    if (!preserveResponse) this.interrupt(null);
    else if (this.turn?.pending.size) this.retireTurn();
  }

  private interrupt(replacementText?: string | null): void {
    if (replacementText !== undefined && this.spokenItem) {
      this.committed.add(this.spokenItem);
      this.spokenItem = undefined;
    }
    const p = this.playback;
    const interrupted = this.responding || (p && p.heard < p.bytes) || (this.turn && !this.turn.completed);
    this.playback = undefined;
    this.retireTurn();
    if (replacementText !== undefined && this.responding && !this.responding.cancelled) {
      this.responding.cancelled = true;
      this.cancelId = randomUUID().replaceAll("-", "");
      this.send({ type: "response.cancel", event_id: this.cancelId });
    }
    if (!interrupted) return;
    this.options.callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "discard");
    if (replacementText !== null) this.options.callbacks.onInterrupted?.(replacementText);
    if (p && p.heard < p.bytes) this.send({ type: "conversation.item.truncate",
      item_id: p.itemId, content_index: p.index, audio_end_ms: Math.floor(p.heard / 48) });
  }

  acknowledgePlayback(playbackId: string): void {
    const p = this.playback;
    const bytes = p?.chunks.get(playbackId);
    if (!p || !bytes) return;
    p.heard = Math.max(p.heard, bytes);
    p.chunks.delete(playbackId);
  }

  private receive(event: Record<string, any>): void {
    const { callbacks } = this.options;
    const turn = this.turn;
    switch (event.type) {
      case "input_audio_buffer.speech_started":
        if (this.committed.has(event.item_id) || (this.spokenItem && this.spokenItem === event.item_id)) return;
        if (this.spokenItem) this.committed.add(this.spokenItem);
        this.spokenItem = event.item_id;
        this.interrupt();
        return;
      case "input_audio_buffer.committed":
        if (!event.item_id || this.committed.has(event.item_id) ||
          (this.spokenItem && this.spokenItem !== event.item_id)) return;
        this.spokenItem = undefined;
        this.audioPending = false;
        this.committed.add(event.item_id);
        this.startTurn(event.item_id);
        return;
      case "conversation.item.input_audio_transcription.completed":
        if (turn && turn.itemId === event.item_id && !turn.transcript && typeof event.transcript === "string" && event.transcript.trim()) {
          turn.transcript = true;
          callbacks.onTranscript?.({ role: "user", text: event.transcript, final: true });
          if (turn.completed && !turn.hadTools) callbacks.onInteractionStatus?.("IDLE", true);
        }
        return;
      case "conversation.item.done":
        if (this.retiredImages.delete(event.item?.id)) {
          this.send({ type: "conversation.item.delete", item_id: event.item.id });
          return;
        }
        if (!turn || !turn.image || event.item?.id !== turn.image) return;
        clearTimeout(this.frameTimeout);
        this.images.push(turn.image);
        turn.image = undefined;
        turn.ready = true;
        this.respond();
        return;
      case "response.created":
        if (this.responding && !this.responding.id) this.responding.id = event.response?.id;
        return;
      case "response.done": {
        if (!this.responding?.id || event.response?.id !== this.responding.id) return;
        const owner = this.responding.turn;
        this.responding = undefined;
        if (event.response.usage) this.config.onUsage?.(event.response.usage);
        if (turn && owner === turn) this.finishResponse(turn, event.response);
        this.respond();
        return;
      }
    }

    if (!turn || this.responding?.turn !== turn || !event.response_id || this.responding.id !== event.response_id) return;
    if (event.type === "response.output_audio.delta" && typeof event.delta === "string" && event.item_id) {
      if (this.playback?.itemId !== event.item_id) this.playback = {
        itemId: event.item_id, index: event.content_index, chunks: new Map(), bytes: 0, heard: 0,
      };
      const p = this.playback!;
      const playbackId = randomUUID();
      p.bytes += Buffer.byteLength(event.delta, "base64");
      p.chunks.set(playbackId, p.bytes);
      callbacks.onAudio?.(event.delta, playbackId);
    } else if (event.type === "response.output_audio_transcript.done") {
      callbacks.onTranscript?.({ role: "assistant", text: event.transcript, final: true });
    }
  }

  private finishResponse(turn: Turn, response: Record<string, any>): void {
    const { callbacks } = this.options;
    while (this.images.length > 2) this.send({ type: "conversation.item.delete", item_id: this.images.shift() });
    if (response.status !== "completed" || !Array.isArray(response.output)) {
      this.retireTurn();
      callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "discard");
      return;
    }
    // Dispatch once from the terminal output only. Earlier deltas can be cancelled.
    const calls: LiveToolCall[] = [];
    for (const item of response.output) {
      if (item?.type !== "function_call") continue;
      turn.hadTools = true;
      if (this.calls.has(item.call_id)) continue;
      let args;
      try { args = JSON.parse(item.arguments); } catch { continue; }
      const call = validatedLiveCall(item.call_id, item.name, args, this.options.tools);
      if (!call) continue;
      this.calls.add(call.id);
      turn.pending.add(call.id);
      calls.push({ ...call, basis: turn.basis });
    }
    if (calls.length) return callbacks.onToolCall?.(calls);
    turn.completed = true;
    callbacks.onInteractionStatus?.("IDLE", turn.transcript && !turn.hadTools, undefined, undefined,
      turn.transcript ? undefined : "late");
  }

  sendToolResponse(responses: LiveToolResponseItem[]): void {
    const turn = this.turn;
    if (!turn?.pending.size) return;
    for (const result of responses) {
      if (!turn.pending.delete(result.id)) continue;
      this.send({ type: "conversation.item.create", item: {
        type: "function_call_output", call_id: result.id, output: JSON.stringify(result.response),
      } });
    }
    if (turn.pending.size || !turn.basis) return;
    const fresh = this.options.afterToolFrame?.(turn.basis, turn.abort.signal);
    // A frame can arrive on the same supervisor queue as audio; don't await it there.
    const unverified = () => {
      if (this.turn !== turn) return;
      turn.completed = true;
      this.options.callbacks.onTranscript?.({ role: "assistant", final: true, notice: true, text: "工具已返回，尚未收到新的屏幕画面。" });
      this.options.callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "discard");
    };
    if (!fresh) return unverified();
    void fresh.then(frame => {
      if (this.turn !== turn) return;
      if (!frame || frame.displayGeneration !== turn.basis!.displayGeneration || frame.frameId <= turn.basis!.frameId) return unverified();
      this.attachScreen(turn, frame);
    }, unverified);
  }
}

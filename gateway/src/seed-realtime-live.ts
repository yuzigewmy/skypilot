import { WebSocket } from "ws";
import {
  buildLiveSystemInstruction, validatedLiveCall,
  type LiveConnectOptions, type LiveFrameBasis, type LiveModelAdapter, type LiveToolCall, type LiveToolResponseItem,
} from "./live-session.js";
import {
  buildQwenRealtimeTools, type RealtimeWebSocketFactory, type RealtimeWebSocketLike,
} from "./qwen-omni-live.js";

export const SEED_LIVE_URL = "wss://openspeech.bytedance.com/api/v3/realtime";
export const SEED_LIVE_MODEL = "1.3.0.0";
export const SEED_LIVE_VOICE = "zh_female_vv_jupiter_bigtts";

interface SeedOptions {
  apiKey: string;
  defaultVoice?: string;
  webSocketFactory?: RealtimeWebSocketFactory;
}

export class SeedRealtimeLiveAdapter implements LiveModelAdapter {
  readonly modelName = SEED_LIVE_MODEL;
  private socket?: RealtimeWebSocketLike;
  private stop?: () => void;
  private cancelResponse?: (preserveResponse: boolean) => void;
  private options?: LiveConnectOptions;
  readonly primeScreenOnConnect = true;
  private sentFrame: LiveFrameBasis | null = null;
  private nextImageAt = 0;
  private muted = true;
  private audio: (string | null)[] = [];
  private audioTimer?: NodeJS.Timeout;
  private calls = new Map<string, boolean>();
  private hadTool = false;

  constructor(private readonly config: SeedOptions) {
    if (!config.apiKey.trim()) throw new Error("Seed Live requires an explicit API key");
  }

  connect(options: LiveConnectOptions): Promise<void> {
    this.close();
    this.options = options;
    const { callbacks } = options;
    const factory = this.config.webSocketFactory ?? ((url, opts) => new WebSocket(url, opts));
    const socket = factory(SEED_LIVE_URL, { headers: { "X-Api-Key": this.config.apiKey } });
    this.nextImageAt = 0;
    this.sentFrame = null;
    let responseFrame: LiveFrameBasis | null = null;
    this.muted = true;
    this.hadTool = false;
    this.calls.clear();
    let speaking = false;
    let question: string | undefined;
    let input: string | undefined;
    let toolQuestion: string | undefined;
    let stopped = false;
    const retiredInputs = new Map<string, "transcribed" | "cancelled">();
    let user = "", assistant = "";
    let finalInput = false;
    const cancelCalls = () => {
      const active = [...this.calls].filter(([, pending]) => pending).map(([id]) => id);
      for (const id of active) this.calls.set(id, false);
      if (active.length) callbacks.onToolCallCancellation?.(active);
    };
    this.cancelResponse = preserveResponse => {
      cancelCalls();
      if (preserveResponse) return;
      for (const id of [input, question]) {
        if (!id) continue;
        retiredInputs.set(id, "cancelled");
      }
      stopped = true;
      toolQuestion = undefined;
      speaking = finalInput = this.hadTool = false;
      callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "discard");
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish("setup timed out"), 15_000);
      const finish = (reason?: string, code?: number) => {
        if (this.stop !== stop) return;
        this.stop = this.options = undefined;
        this.cancelResponse = undefined;
        clearTimeout(timer);
        clearTimeout(this.audioTimer);
        this.audioTimer = undefined;
        this.audio = [];
        const ready = !!this.socket;
        this.socket = undefined;
        cancelCalls();
        if (socket.readyState < WebSocket.CLOSING) socket.close();
        if (!ready) reject(new Error("Seed Live " + (reason ?? "handshake closed")));
        else if (reason) callbacks.onError?.(new Error("Seed Live " + reason));
        if (code !== undefined) callbacks.onClose?.({ code });
      };
      const stop = () => finish();
      this.stop = stop;
      socket.on("error", () => finish("connection failed"));
      socket.on("close", code => finish(undefined, code));
      socket.on("open", () => {
        if (this.stop !== stop) return;
        socket.send(JSON.stringify({
          type: "session.create",
          session: {
            model: this.modelName,
            instructions: buildLiveSystemInstruction(options.customInstructions, options.getMemoryContext?.() ?? options.memoryContext),
            audio: {
              input: { format: { type: "pcm", rate: 16000 } },
              output: { format: { type: "pcm_s16le", rate: 24000 }, voice: this.config.defaultVoice ?? SEED_LIVE_VOICE },
            },
            tools: buildQwenRealtimeTools(options.tools),
          },
          extension: { video: { frame_format: "JPEG", frame_rate: 2 } },
        }));
      });
      socket.on("message", data => {
        if (this.stop !== stop) return;
        let event;
        try { event = JSON.parse(data.toString()); } catch { return finish("invalid event"); }
        if (typeof event?.type !== "string" || event.type === "error") return finish("request failed");
        if (event.type === "session.closed") return finish(undefined, 1000);
        if (!this.socket) {
          if (event.type !== "session.created") return finish("setup rejected");
          clearTimeout(timer);
          this.socket = socket;
          this.send({ type: "input_audio_mute.commit" });
          callbacks.onReady?.();
          resolve();
          return;
        }

        // Seed ASR runs independently; only response events control playback.
        if (event.type.startsWith("response.") && (retiredInputs.get(event.question_id) === "cancelled" ||
            stopped && !event.question_id)) return;
        if (event.question_id && question && event.question_id !== question &&
            event.type.startsWith("response.") && event.type !== "response.created") return;
        if (event.type.startsWith("conversation.item.input_audio_transcription.")) {
          if (retiredInputs.has(event.item_id)) return;
          input = event.item_id;
        }
        switch (event.type) {
          case "conversation.item.input_audio_transcription.started":
          case "conversation.item.input_audio_transcription.failed":
            if (event.type.endsWith(".started")) stopped = false;
            user = "";
            finalInput = false;
            break;
          case "conversation.item.input_audio_transcription.delta":
            user += event.delta;
            callbacks.onTranscript?.({ role: "user", text: user, final: false });
            break;
          case "conversation.item.input_audio_transcription.completed":
            finalInput = typeof event.transcript === "string" && !!event.transcript.trim();
            if (finalInput) stopped = false;
            if (event.item_id) retiredInputs.set(event.item_id, "transcribed");
            if (finalInput) callbacks.onTranscript?.({ role: "user", text: event.transcript, final: true });
            user = "";
            break;
          case "response.created":
            stopped = false;
            speaking = true;
            responseFrame = this.sentFrame;
            question = event.question_id;
            assistant = "";
            if (toolQuestion) callbacks.onInteractionStatus?.("IN_PROGRESS", undefined, question);
            else callbacks.onInteractionStatus?.("IN_PROGRESS");
            toolQuestion = undefined;
            break;
          case "response.output_audio.delta":
            if (speaking && typeof event.delta === "string") callbacks.onAudio?.(event.delta);
            break;
          case "response.output_text.delta":
            if (speaking) {
              assistant += event.delta;
              callbacks.onTranscript?.({ role: "assistant", text: assistant, final: false });
            }
            break;
          case "response.output_text.done":
            if (speaking) callbacks.onTranscript?.({ role: "assistant", text: event.text ?? assistant, final: true });
            assistant = "";
            break;
          case "response.function_call_arguments.done": {
            if (!speaking) return;
            this.hadTool = true;
            if (!Array.isArray(event.items)) return finish("invalid tool event");
            const calls: LiveToolCall[] = [];
            for (const item of event.items) {
              if (!item || this.calls.has(item.call_id)) continue;
              let args;
              try { args = JSON.parse(item.arguments); } catch { continue; }
              const call = validatedLiveCall(item.call_id, item.name, args, options.tools);
              if (call) {
                this.calls.set(call.id, true);
                if (options.latestFrame || this.sentFrame) call.basis = responseFrame;
                calls.push(call);
              }
            }
            if (calls.length) {
              toolQuestion = question;
              callbacks.onToolCall?.(calls);
            }
            break;
          }
          case "response.canceled":
            if (question) retiredInputs.set(question, "cancelled");
            toolQuestion = undefined;
            speaking = finalInput = this.hadTool = false;
            cancelCalls();
            callbacks.onInterrupted?.();
            callbacks.onInteractionStatus?.("IDLE", false);
            break;
          case "response.done":
            if (!speaking) return;
            speaking = false;
            if (toolQuestion) callbacks.onInteractionStatus?.("IDLE", false, toolQuestion);
            else if (!finalInput && !this.hadTool) callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "late");
            else callbacks.onInteractionStatus?.("IDLE", finalInput && !this.hadTool && ![...this.calls.values()].includes(true));
            finalInput = this.hadTool = false;
            break;
        }
      });
    });
  }

  private send(event: object): void {
    this.socket?.send(JSON.stringify(event));
  }

  cancelActiveToolCalls(preserveResponse = false): void {
    this.cancelResponse?.(preserveResponse);
  }

  // The Mac provides 100 ms chunks. Deliver 640-byte PCM16 packets at microphone speed.
  sendAudio(pcm16Base64: string): void {
    if (!this.socket) return;
    const bytes = Buffer.from(pcm16Base64, "base64");
    for (let i = 0; i < bytes.length; i += 640) this.audio.push(bytes.subarray(i, i + 640).toString("base64"));
    if (!this.audioTimer) this.pumpAudio(Date.now());
  }

  sendAudioEnd(): void {
    if (!this.socket) return;
    this.audio.push(null);
    if (!this.audioTimer) this.pumpAudio(Date.now());
  }

  private pumpAudio(deadline: number): void {
    this.audioTimer = undefined;
    const chunk = this.audio.shift();
    if (chunk === undefined) return;
    if (chunk === null) {
      if (!this.muted) this.send({ type: "input_audio_mute.commit" });
      this.muted = true;
      return this.pumpAudio(deadline);
    }
    if (this.muted) this.send({ type: "input_audio_unmute.commit" });
    this.muted = false;
    this.send({ type: "input_audio_buffer.append", audio: chunk });
    const next = Math.max(Date.now(), deadline + 20);
    this.audioTimer = setTimeout(() => this.pumpAudio(next), next - Date.now());
  }

  sendVideoFrame(jpegBase64: string, _mimeType?: string, basis?: LiveFrameBasis): void {
    const now = Date.now();
    if (!this.socket || now < this.nextImageAt) return;
    this.nextImageAt = now + 500;
    this.sentFrame = basis ?? null;
    this.send({ type: "input_image_buffer.append", image: jpegBase64 });
  }

  sendText(_text: string): void {
    // The speech_text_buffer API speaks supplied text verbatim, not a user question.
    this.options?.callbacks.onTranscript?.({ role: "assistant", notice: true, text: "火山实时视听暂不支持文字提问，请使用麦克风。", final: true });
    this.options?.callbacks.onInteractionStatus?.("IDLE", false);
  }

  sendToolResponse(responses: LiveToolResponseItem[]): void {
    const items = [];
    for (const result of responses) {
      if (!this.calls.get(result.id)) continue;
      this.calls.set(result.id, false);
      items.push({ role: "tool", call_id: result.id, content: [{ type: "input_text", text: JSON.stringify(result.response) }] });
    }
    if (!items.length) return;
    this.hadTool = true;
    this.send({ type: "conversation.item.create", items });
  }

  isOpen(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  close(): void { this.stop?.(); }
}

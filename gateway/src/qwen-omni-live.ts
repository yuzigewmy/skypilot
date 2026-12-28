import crypto from "node:crypto";
import { WebSocket } from "ws";
import { type FunctionDeclaration, type Schema } from "@google/genai";
import {
  buildLiveSystemInstruction,
  type LiveAdapterCallbacks,
  type LiveConnectOptions,
  type LiveFrameBasis,
  type LiveModelAdapter,
  type LiveToolCall,
  type LiveToolResponseItem,
} from "./live-session.js";
import { correction, isAbortOrCorrectionSpeech, isDesktopActionRequest } from "./instant-router.js";
import { isAuxiliaryLiveTool, LIVE_COPILOT_TOOLS } from "./tools.js";

export const DEFAULT_ALIYUN_BASE_URL =
  "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const DEFAULT_ALIYUN_LIVE_MODEL = "qwen3.8-omni-flash-realtime";
export const DEFAULT_ALIYUN_LIVE_VOICE = "Tina";
export const DEFAULT_ALIYUN_TRANSCRIPTION_MODEL = "qwen3-asr-flash-realtime";
export const DEFAULT_ALIYUN_VAD_SILENCE_MS = 600;

/**
 * Alibaba Cloud DashScope Realtime enforces a 256 KiB Base64 single-image payload cap
 * on `input_image_buffer.append`. Guard at 255,000 bytes as belt-and-suspenders protection.
 */
export const MAX_QWEN_IMAGE_BASE64_BYTES = 255_000;

/**
 * Minimum PCM16 bytes (100ms at 16kHz 16-bit mono = 3,200 bytes) required before
 * sending `input_audio_buffer.commit` on manual mic-stop.
 */
const MIN_COMMITTABLE_AUDIO_BYTES = 3_200;

/**
 * 40ms of zero-amplitude 16kHz 16-bit mono PCM silence (1,280 bytes), sent once right
 * after `session.updated` because DashScope Realtime rejects `input_image_buffer.append`
 * if no `input_audio_buffer.append` has occurred yet on the session.
 */
const SILENT_40MS_PCM16_BASE64 = Buffer.alloc(1_280).toString("base64");
const SILENT_200MS_PCM16_BASE64 = Buffer.alloc(6_400).toString("base64");

type QwenImage = { jpegBase64: string; basis?: LiveFrameBasis };

export interface RealtimeWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: WebSocket.RawData) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

export type RealtimeWebSocketFactory = (
  url: string,
  options: { headers: Record<string, string> },
) => RealtimeWebSocketLike;

export interface QwenOmniLiveAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  wsUrl?: string;
  modelName?: string;
  defaultVoice?: string;
  transcriptionModel?: string;
  vadSilenceDurationMs?: number;
  handshakeTimeoutMs?: number;
  deferToolCancelOnSpeechStart?: boolean;
  webSocketFactory?: RealtimeWebSocketFactory;
}

export function resolveAliyunRealtimeWsUrl(
  rawBaseOrWsUrl: string | undefined,
  modelName: string,
): string {
  const candidate = (rawBaseOrWsUrl ?? "").trim() || DEFAULT_ALIYUN_BASE_URL;
  const parsed = new URL(candidate);

  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(`Unsupported Aliyun URL protocol: ${parsed.protocol}`);
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  if (!trimmedPath.endsWith("/api-ws/v1/realtime")) {
    parsed.pathname = "/api-ws/v1/realtime";
  } else {
    parsed.pathname = trimmedPath;
  }

  parsed.searchParams.set("model", modelName);
  return parsed.toString();
}

function normalizeJsonSchemaType(rawType: unknown): string | undefined {
  if (typeof rawType !== "string" || rawType.length === 0) {
    return undefined;
  }
  const lower = rawType.toLowerCase();
  if (
    lower === "object" ||
    lower === "string" ||
    lower === "integer" ||
    lower === "number" ||
    lower === "boolean" ||
    lower === "array"
  ) {
    return lower;
  }
  return undefined;
}

export function convertGeminiSchemaToJsonSchema(
  schema: Schema | undefined,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }

  const out: Record<string, unknown> = {};
  const mappedType = normalizeJsonSchemaType(schema.type);
  if (mappedType) {
    out.type = mappedType;
  }
  if (typeof schema.description === "string" && schema.description.length > 0) {
    out.description = schema.description;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    out.enum = [...schema.enum];
  }
  if (schema.items) {
    out.items = convertGeminiSchemaToJsonSchema(schema.items);
  }
  if (schema.properties && typeof schema.properties === "object") {
    const props: Record<string, unknown> = {};
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      props[key] = convertGeminiSchemaToJsonSchema(propSchema);
    }
    out.properties = props;
  } else if (mappedType === "object") {
    out.properties = {};
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = [...schema.required];
  }

  return out;
}

export interface QwenRealtimeFunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function buildQwenRealtimeTools(
  declarations: FunctionDeclaration[] = LIVE_COPILOT_TOOLS,
): QwenRealtimeFunctionTool[] {
  return declarations
    .filter((decl): decl is FunctionDeclaration & { name: string } =>
      Boolean(decl.name && decl.name.trim().length > 0),
    )
    .map((decl) => ({
      type: "function",
      name: decl.name,
      description: decl.description ?? "",
      parameters: convertGeminiSchemaToJsonSchema(decl.parameters),
    }));
}

function parseFunctionCallArgs(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string" && rawArgs.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to empty args object on malformed tool JSON.
    }
  }
  return {};
}

function decodeRawWsData(raw: WebSocket.RawData): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString("utf8");
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  return Buffer.from(raw).toString("utf8");
}

function estimateBase64DecodedBytes(b64: string): number {
  const len = b64.length;
  if (len === 0) {
    return 0;
  }
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

/**
 * Production LiveModelAdapter for Alibaba Cloud Model Studio (Bailian) Qwen-Omni Realtime
 * (`qwen3.8-omni-flash-realtime` / `qwen3.5-omni-plus-realtime`).
 *
 * Audio wire contract matches SkyPilot macOS `VoiceAudioEngine` 1:1:
 * - Input:  16,000 Hz 16-bit signed little-endian mono PCM (`input_audio_format: "pcm"`)
 * - Output: 24,000 Hz 16-bit signed little-endian mono PCM (`output_audio_format: "pcm"`)
 */
export class QwenOmniLiveAdapter implements LiveModelAdapter {
  public readonly modelName: string;
  public readonly supportsTaskWait = true;
  private readonly apiKey: string;
  private readonly wsUrl: string;
  private readonly defaultVoice: string;
  private readonly transcriptionModel: string;
  private readonly vadSilenceDurationMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly deferToolCancelOnSpeechStart: boolean;
  private readonly webSocketFactory: RealtimeWebSocketFactory;

  private ws: RealtimeWebSocketLike | null = null;
  private connectionEpoch = 0;
  private open = false;
  private explicitlyClosed = false;
  private hasAudioForNextImage = false;
  private uncommittedAudioBytes = 0;
  private userSpeaking = false;
  private hasImageInActiveSpeech = false;
  private lastSpeechImageBase64: string | null = null;
  private latestImage?: QwenImage;
  private sentFrame: LiveToolCall["basis"] = null;
  private readonly committedAudioFrames: LiveToolCall["basis"][] = [];
  private responseFrame: LiveToolCall["basis"] = null;
  private latestFrameGetter?: LiveConnectOptions["latestFrame"];
  private manualImageCommitPending = false;
  private vadCommitPending = false;
  private responseInProgress = false;
  private responseCreated = false;
  private pendingResponseCancel = false;
  private discardCurrentResponseTools = false;
  private pendingResponseCreate = false;
  private screenQuestion?: { text: string; image: QwenImage; speaking: boolean; hadImage: boolean };
  private awaitingUserResponse = false;
  private responseId?: string;
  private readonly speechItems = new Set<string>();
  private speech?: {
    itemId?: string;
    committed?: boolean;
    interruptedResponse: boolean;
    stopped?: true | "interim";
    final?: boolean;
    lateTranscript?: { completedWithoutTools: true } | { afterDesktopTool: true };
    actionable?: boolean;
    pendingDesktop?: { allowEarly: boolean; dispatch: () => void; timer: ReturnType<typeof setTimeout> };
  } | null;
  private assistantTurnTranscriptBuffer = "";
  private pendingAssistantTranscriptOpen = false;
  private readonly pendingFunctionCalls = new Map<string, LiveToolCall>();
  private readonly activeServerToolCallIds = new Set<string>();
  private toolBatchResult: "replay" | "failed_annotation" | "fresh" = "replay";
  private retryingAnnotation = false;
  private activeCallbacks: LiveAdapterCallbacks | null = null;

  public constructor(options: QwenOmniLiveAdapterOptions = {}) {
    this.modelName =
      options.modelName?.trim() ||
      process.env.ALIYUN_LIVE_MODEL?.trim() ||
      DEFAULT_ALIYUN_LIVE_MODEL;
    this.apiKey = (
      options.apiKey ??
      process.env.ALIYUN_API_KEY ??
      process.env.DASHSCOPE_API_KEY ??
      ""
    ).trim();
    this.wsUrl = resolveAliyunRealtimeWsUrl(
      options.wsUrl ??
        process.env.ALIYUN_REALTIME_WS_URL ??
        options.baseUrl ??
        process.env.ALIYUN_BASE_URL,
      this.modelName,
    );
    this.defaultVoice =
      options.defaultVoice?.trim() ||
      process.env.ALIYUN_LIVE_VOICE?.trim() ||
      DEFAULT_ALIYUN_LIVE_VOICE;
    this.transcriptionModel =
      options.transcriptionModel?.trim() ||
      process.env.ALIYUN_TRANSCRIPTION_MODEL?.trim() ||
      DEFAULT_ALIYUN_TRANSCRIPTION_MODEL;
    const rawVadMs = Number(
      options.vadSilenceDurationMs ??
        process.env.ALIYUN_VAD_SILENCE_MS ??
        DEFAULT_ALIYUN_VAD_SILENCE_MS,
    );
    this.vadSilenceDurationMs =
      Number.isFinite(rawVadMs) && rawVadMs >= 200
        ? Math.round(rawVadMs)
        : DEFAULT_ALIYUN_VAD_SILENCE_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
    this.deferToolCancelOnSpeechStart = options.deferToolCancelOnSpeechStart ?? false;
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url, wsOpts) => new WebSocket(url, wsOpts));
  }

  public async connect(options: LiveConnectOptions): Promise<void> {
    if (!this.apiKey) {
      throw new Error("ALIYUN_API_KEY environment variable is not set.");
    }

    this.closeCurrentSocketOnly();
    this.explicitlyClosed = false;
    this.activeCallbacks = options.callbacks;
    this.latestFrameGetter = options.latestFrame;

    const epoch = ++this.connectionEpoch;
    const systemText = buildLiveSystemInstruction(
      options.customInstructions,
      options.getMemoryContext?.() ?? options.memoryContext,
    );
    const voice = options.voiceName?.trim() || this.defaultVoice;

    const socket = this.webSocketFactory(this.wsUrl, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    });
    this.ws = socket;

    await new Promise<void>((resolve, reject) => {
      let handshakeSettled = false;
      let sentSessionUpdate = false;

      const timer = setTimeout(() => {
        if (handshakeSettled) {
          return;
        }
        handshakeSettled = true;
        this.closeCurrentSocketOnly();
        reject(
          new Error(
            `Qwen-Omni Realtime handshake timed out after ${this.handshakeTimeoutMs}ms`,
          ),
        );
      }, this.handshakeTimeoutMs);
      timer.unref?.();

      const settleResolve = (): void => {
        if (handshakeSettled) {
          return;
        }
        handshakeSettled = true;
        clearTimeout(timer);
        resolve();
      };

      const settleReject = (err: Error): void => {
        if (handshakeSettled) {
          return;
        }
        handshakeSettled = true;
        clearTimeout(timer);
        reject(err);
      };

      socket.on("open", () => {
        if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
          try {
            socket.close();
          } catch {
            // Ignore teardown race.
          }
          settleReject(new Error("Qwen-Omni session closed during handshake."));
        }
      });

      socket.on("message", (raw) => {
        if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(decodeRawWsData(raw)) as Record<string, unknown>;
        } catch {
          return;
        }

        const msgType = typeof msg.type === "string" ? msg.type : "";

        if (!handshakeSettled) {
          if (msgType === "session.created" && !sentSessionUpdate) {
            sentSessionUpdate = true;
            this.sendJsonOnSocket(socket, {
              event_id: this.nextEventId("sess_upd"),
              type: "session.update",
              session: {
                modalities: ["text", "audio"],
                instructions: systemText,
                voice,
                input_audio_format: "pcm",
                output_audio_format: "pcm",
                input_audio_transcription: {
                  model: this.transcriptionModel,
                },
                turn_detection: this.buildServerVadConfig(),
                tools: buildQwenRealtimeTools(),
              },
            });
            return;
          }

          if (msgType === "session.updated") {
            this.open = true;
            // Prime 40ms of zero-amplitude PCM16 silence so immediate screen capture
            // frames (`input_image_buffer.append`) never fail before mic activation.
            this.sendJsonOnSocket(socket, {
              event_id: this.nextEventId("aud_prime"),
              type: "input_audio_buffer.append",
              audio: SILENT_40MS_PCM16_BASE64,
            });
            this.hasAudioForNextImage = true;
            options.callbacks.onReady?.();
            settleResolve();
            return;
          }

          if (msgType === "error") {
            const errMsg = this.extractErrorMessage(msg);
            this.closeCurrentSocketOnly();
            settleReject(new Error(errMsg));
            return;
          }
        }

        this.handleRealtimeEvent(msg, options.callbacks);
      });

      socket.on("error", (err) => {
        if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
          return;
        }
        const normalized =
          err instanceof Error ? err : new Error(String(err));
        if (!handshakeSettled) {
          this.closeCurrentSocketOnly();
          settleReject(normalized);
          return;
        }
        options.callbacks.onError?.(normalized);
      });

      socket.on("close", (code, reasonBuf) => {
        if (this.connectionEpoch !== epoch) {
          return;
        }
        const reason = reasonBuf ? reasonBuf.toString("utf8") : undefined;
        this.resetTurnState();
        this.open = false;
        this.ws = null;
        if (!handshakeSettled) {
          settleReject(
            new Error(
              `Qwen-Omni WebSocket closed before session.updated (code=${code}${reason ? `, reason=${reason}` : ""})`,
            ),
          );
          return;
        }
        options.callbacks.onClose?.({ code, reason });
      });
    });
  }

  public sendAudio(pcm16Base64: string, _sampleRate = 16000): void {
    if (!this.isOpen() || !this.ws || pcm16Base64.length === 0) {
      return;
    }
    this.hasAudioForNextImage = true;
    this.uncommittedAudioBytes += estimateBase64DecodedBytes(pcm16Base64);
    this.sendJsonOnSocket(this.ws, {
      event_id: this.nextEventId("aud"),
      type: "input_audio_buffer.append",
      audio: pcm16Base64,
    });
  }

  public sendAudioEnd(): void {
    if (!this.isOpen() || !this.ws) {
      return;
    }
    this.hasAudioForNextImage = false;
    // In `server_vad` mode, committing an empty or <100ms buffer throws an upstream error.
    if (this.uncommittedAudioBytes >= MIN_COMMITTABLE_AUDIO_BYTES) {
      this.uncommittedAudioBytes = 0;
      const committed = this.sendJsonOnSocket(this.ws, {
        event_id: this.nextEventId("aud_commit"),
        type: "input_audio_buffer.commit",
      });
      if (committed) this.committedAudioFrames.push(this.sentFrame);
      this.sentFrame = null;
    } else {
      this.uncommittedAudioBytes = 0;
    }
  }

  private buildServerVadConfig(): Record<string, unknown> {
    return {
      type: "server_vad",
      threshold: 0.5,
      prefix_padding_ms: 300,
      silence_duration_ms: this.vadSilenceDurationMs,
      create_response: true,
      interrupt_response: true,
    };
  }

  private currentImage() {
    if (!this.latestFrameGetter) return this.latestImage;
    const frame = this.latestFrameGetter();
    if (!frame?.jpegBase64 || Buffer.byteLength(frame.jpegBase64, "utf8") > MAX_QWEN_IMAGE_BASE64_BYTES) return;
    const { jpegBase64, frameId, captureNtpMs, displayGeneration } = frame;
    return { jpegBase64, basis: { frameId, captureNtpMs, displayGeneration } };
  }

  private appendImage(socket: RealtimeWebSocketLike, prefix: string, frame: QwenImage): void {
    const sent = this.sendJsonOnSocket(socket, {
      event_id: this.nextEventId(prefix),
      type: "input_image_buffer.append",
      image: frame.jpegBase64,
    });
    this.sentFrame = sent ? frame.basis : null;
  }

  private bindResponseFrame(fromAudio = false): void {
    // The next frame may already be buffered while a manual commit is in flight.
    if (fromAudio && this.committedAudioFrames.length) {
      this.responseFrame = this.committedAudioFrames.shift();
    } else {
      this.responseFrame = this.sentFrame;
      this.sentFrame = null;
    }
  }

  private appendSpeechFrameIfNeeded(): void {
    if (!this.isOpen() || !this.ws || !this.userSpeaking || this.responseInProgress || this.hasImageInActiveSpeech) {
      return;
    }
    const cachedFrame = this.currentImage();
    if (!cachedFrame) {
      return;
    }
    this.hasImageInActiveSpeech = true;
    this.lastSpeechImageBase64 = cachedFrame.jpegBase64;
    this.hasAudioForNextImage = false;
    this.appendImage(this.ws, "img_turn", cachedFrame);
  }

  public sendVideoFrame(jpegBase64: string, _mimeType = "image/jpeg", basis?: LiveFrameBasis): void {
    if (jpegBase64.length === 0) {
      return;
    }
    if (Buffer.byteLength(jpegBase64, "utf8") > MAX_QWEN_IMAGE_BASE64_BYTES) {
      return;
    }
    // Always retain the latest valid frame even while a response is streaming,
    // because DashScope server_vad evicts images older than speech_started - 300ms.
    this.latestImage = { jpegBase64, basis };
    if (
      !this.isOpen() ||
      !this.ws ||
      this.responseInProgress ||
      this.vadCommitPending
    ) {
      return;
    }
    if (this.userSpeaking && this.hasImageInActiveSpeech && this.lastSpeechImageBase64 === jpegBase64) {
      return;
    }
    // DashScope resets `input_audio_buffer` on every turn commit / `response.create` and
    // requires audio in the current buffer before accepting `input_image_buffer.append`.
    if (!this.hasAudioForNextImage) {
      this.sendJsonOnSocket(this.ws, {
        event_id: this.nextEventId("aud_prime"),
        type: "input_audio_buffer.append",
        audio: SILENT_40MS_PCM16_BASE64,
      });
    }
    this.hasAudioForNextImage = false;
    if (this.userSpeaking) {
      this.hasImageInActiveSpeech = true;
      this.lastSpeechImageBase64 = jpegBase64;
    }
    this.appendImage(this.ws, "img", this.latestImage);
  }

  public sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.isOpen() || !this.ws || trimmed.length === 0) {
      return;
    }
    // A text replacement invalidates any outstanding transcription until the next audio turn.
    this.speech = null;
    this.retryingAnnotation = false;
    const speaking = this.userSpeaking || !!this.screenQuestion?.speaking;
    const hadImage = this.hasImageInActiveSpeech || !!this.screenQuestion?.hadImage;
    const image = this.currentImage();
    this.screenQuestion = image ? { text: trimmed, image, speaking, hadImage } : undefined;
    this.userSpeaking = false;
    this.hasImageInActiveSpeech = false;
    this.lastSpeechImageBase64 = null;
    this.cancelOutstandingToolCalls();
    if (this.responseCreated && !this.discardCurrentResponseTools) {
      this.discardCurrentResponseTools = true;
      this.pendingResponseCancel = false;
      this.pendingFunctionCalls.clear();
      this.sendJsonOnSocket(this.ws, {
        event_id: this.nextEventId("cancel"),
        type: "response.cancel",
      });
    } else if (!this.responseCreated && (this.responseInProgress ||
        this.screenQuestion && (this.vadCommitPending || this.committedAudioFrames.length))) {
      // DashScope rejects `response.cancel` before `response.created` arrives.
      this.discardCurrentResponseTools = true;
      this.pendingResponseCancel = true;
    }

    // Preserve immediate text delivery without a screen. Image and text must travel together.
    if (!this.screenQuestion) this.appendQuestion(this.ws, trimmed);
    this.requestResponseCreate();
  }

  private appendQuestion(socket: RealtimeWebSocketLike, trimmed: string, cachedFrame?: QwenImage,
                         wasUserSpeaking = false, hadImageInActiveSpeech = false): void {
    if (cachedFrame && wasUserSpeaking) {
      // An active `server_vad` speech buffer is already open upstream; toggling `turn_detection: null`
      // triggers DashScope 1011 ("active input belongs to a different input origin"). Commit directly
      // under `server_vad` so the active speech+image buffer closes cleanly before `input_text`.
      this.uncommittedAudioBytes = 0;
      this.hasAudioForNextImage = false;
      this.sendJsonOnSocket(socket, {
        event_id: this.nextEventId("aud_txt"),
        type: "input_audio_buffer.append",
        audio: SILENT_200MS_PCM16_BASE64,
      });
      if (!hadImageInActiveSpeech) {
        this.appendImage(socket, "img_txt", cachedFrame);
      }
    } else if (cachedFrame) {
      // DashScope Qwen-Omni only binds `input_image_buffer` when `input_audio_buffer` commits;
      // commit a 200ms silent audio+image pair under manual turn mode, then restore `server_vad`.
      this.uncommittedAudioBytes = 0;
      this.hasAudioForNextImage = false;
      this.sendJsonOnSocket(socket, {
        event_id: this.nextEventId("td_off"),
        type: "session.update",
        session: { turn_detection: null },
      });
      this.sendJsonOnSocket(socket, {
        event_id: this.nextEventId("aud_txt"),
        type: "input_audio_buffer.append",
        audio: SILENT_200MS_PCM16_BASE64,
      });
      this.appendImage(socket, "img_txt", cachedFrame);
    }
    if (cachedFrame) {
      this.manualImageCommitPending = this.sendJsonOnSocket(socket, {
        event_id: this.nextEventId("commit_txt"),
        type: "input_audio_buffer.commit",
      });
      if (!this.manualImageCommitPending) this.sentFrame = null;
    } else {
      this.sentFrame = null;
    }

    this.awaitingUserResponse = true;
    this.sendJsonOnSocket(socket, {
      event_id: this.nextEventId("msg"),
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: trimmed,
          },
        ],
      },
    });
  }

  public sendToolResponse(responses: LiveToolResponseItem[]): void {
    if (!this.isOpen() || !this.ws || responses.length === 0) {
      return;
    }
    const validResponses = responses.filter((item) =>
      this.activeServerToolCallIds.delete(item.id),
    );
    if (validResponses.length === 0) {
      return;
    }
    for (const item of validResponses) {
      if (!item.replayed && item.response.status !== "waiting" && this.toolBatchResult !== "fresh") {
        this.toolBatchResult = item.name === "draw_screen_annotation" && item.response.status !== "ok"
          ? "failed_annotation" : "fresh";
      }
      this.sendJsonOnSocket(this.ws, {
        event_id: this.nextEventId("fco"),
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: item.id,
          output: JSON.stringify(item.response),
        },
      });
    }
    if (this.activeServerToolCallIds.size) return;
    // Allow one automatic correction for a failed annotation batch. Other fresh tools still need their response.
    const failed = this.toolBatchResult === "failed_annotation";
    const retry = failed && !this.retryingAnnotation;
    this.retryingAnnotation = failed;
    if (this.toolBatchResult === "fresh" || retry || this.pendingResponseCreate) this.requestResponseCreate();
    else if (failed && this.awaitingUserResponse) {
      this.awaitingUserResponse = false;
      if (this.speech && !this.speech.final) this.speech.lateTranscript = { completedWithoutTools: true };
      else this.activeCallbacks?.onInteractionStatus?.("IDLE", true);
    }
  }

  public cancelActiveToolCalls(preserveResponse = false): void {
    this.awaitingUserResponse = false;
    if (!preserveResponse && this.screenQuestion) {
      this.screenQuestion = undefined;
      this.pendingResponseCreate = false;
    }
    if (!preserveResponse && (this.speech || this.responseInProgress)) {
      this.speech ??= { interruptedResponse: false };
      this.speech.stopped = true;
    }
    this.cancelOutstandingToolCalls();
  }

  public close(): void {
    this.explicitlyClosed = true;
    this.closeCurrentSocketOnly();
  }

  public isOpen(): boolean {
    return (
      !this.explicitlyClosed &&
      this.open &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  private requestResponseCreate(): void {
    if (!this.isOpen() || !this.ws) {
      return;
    }
    if (this.responseInProgress || this.vadCommitPending || this.userSpeaking ||
        (this.screenQuestion && this.committedAudioFrames.length)) {
      this.pendingResponseCreate = true;
      return;
    }
    this.pendingResponseCreate = false;
    const question = this.screenQuestion;
    if (question) {
      this.screenQuestion = undefined;
      this.pendingResponseCancel = this.discardCurrentResponseTools = false;
      this.appendQuestion(this.ws, question.text, question.image, question.speaking, question.hadImage);
    }
    this.bindResponseFrame();
    this.responseInProgress = true;
    this.responseCreated = false;
    this.hasAudioForNextImage = false;
    this.sendJsonOnSocket(this.ws, {
      event_id: this.nextEventId("resp"),
      type: "response.create",
    });
    if (question && !question.speaking) {
      this.sendJsonOnSocket(this.ws, {
        event_id: this.nextEventId("td_on"),
        type: "session.update",
        session: { turn_detection: this.buildServerVadConfig() },
      });
    }
  }

  private handleRealtimeEvent(
    msg: Record<string, unknown>,
    callbacks: LiveAdapterCallbacks,
  ): void {
    const type = typeof msg.type === "string" ? msg.type : "";

    const respObj = msg.response as Record<string, unknown> | undefined;
    const responseId = respObj?.id ?? msg.response_id;
    if (type !== "response.created" && responseId && this.responseId &&
        (responseId !== this.responseId || !this.responseCreated)) return;
    const itemId = typeof msg.item_id === "string" ? msg.item_id : undefined;
    const transcription = type.startsWith("conversation.item.input_audio_transcription.");
    if (transcription &&
        (this.speech === null || this.speech?.stopped === true || this.speech?.final ||
          (itemId && this.speech?.itemId && itemId !== this.speech.itemId))) return;
    // VAD and transcription can precede the first commit. An item belongs to just one speech turn.
    if (itemId && (transcription || type.startsWith("input_audio_buffer."))) {
      if (this.speechItems.has(itemId)) {
        if (this.speech?.itemId !== itemId || type === "input_audio_buffer.speech_started") return;
        if (!transcription && (this.speech.committed || this.speech.stopped === true)) return;
      }
      if (this.speech && (transcription || type === "input_audio_buffer.speech_stopped" && this.userSpeaking)) {
        this.speech.itemId ??= itemId;
      }
      if (type === "input_audio_buffer.speech_started" || type === "input_audio_buffer.committed" ||
          this.speech?.itemId === itemId) this.speechItems.add(itemId);
    }

    switch (type) {
      case "input_audio_buffer.speech_started": {
        if (this.screenQuestion) {
          this.screenQuestion = undefined;
          this.pendingResponseCreate = false;
        }
        this.sentFrame = null;
        this.retryingAnnotation = false;
        this.speech = { itemId, interruptedResponse: this.responseInProgress };
        this.userSpeaking = true;
        this.hasImageInActiveSpeech = false;
        this.lastSpeechImageBase64 = null;
        this.vadCommitPending = false;
        this.awaitingUserResponse = true;
        this.assistantTurnTranscriptBuffer = "";
        this.pendingAssistantTranscriptOpen = false;
        if (!this.deferToolCancelOnSpeechStart) {
          this.cancelOutstandingToolCalls();
        }
        this.appendSpeechFrameIfNeeded();
        callbacks.onInterrupted?.();
        break;
      }

      case "input_audio_buffer.speech_stopped": {
        this.userSpeaking = false;
        this.hasImageInActiveSpeech = false;
        this.lastSpeechImageBase64 = null;
        this.vadCommitPending = true;
        this.uncommittedAudioBytes = 0;
        this.hasAudioForNextImage = false;
        break;
      }

      case "input_audio_buffer.committed": {
        if (this.manualImageCommitPending) {
          this.manualImageCommitPending = false;
          this.uncommittedAudioBytes = 0;
          this.hasAudioForNextImage = false;
          break;
        }
        // Keep the old turn stopped until the server acknowledges a manual mic commit.
        const manual = !this.userSpeaking && !this.vadCommitPending && (this.speech === null || this.speech?.stopped);
        const newItem = itemId && this.speech?.itemId && this.speech.itemId !== itemId;
        if (!this.screenQuestion && (manual || newItem || this.speech === undefined || (!this.awaitingUserResponse && this.speech?.final))) {
          this.speech = { itemId, interruptedResponse: this.responseInProgress };
          this.awaitingUserResponse = true;
          callbacks.onInterrupted?.();
        } else if (this.speech) {
          this.speech.itemId ??= itemId;
        }
        if (this.speech) this.speech.committed = true;
        // Committing a new user audio turn invalidates earlier unanswered function_call IDs
        // on DashScope; drop upstream ID tracking without cancelling in-flight local CUA work.
        this.activeServerToolCallIds.clear();
        this.retryingAnnotation = false;
        this.userSpeaking = false;
        this.hasImageInActiveSpeech = false;
        this.lastSpeechImageBase64 = null;
        this.vadCommitPending = false;
        this.pendingResponseCreate = !!this.screenQuestion;
        this.bindResponseFrame(true);
        this.responseInProgress = true;
        this.responseCreated = false;
        this.uncommittedAudioBytes = 0;
        this.hasAudioForNextImage = false;
        break;
      }

      case "input_audio_buffer.cleared": {
        this.committedAudioFrames.length = 0;
        this.sentFrame = null;
        this.userSpeaking = false;
        this.hasImageInActiveSpeech = false;
        this.lastSpeechImageBase64 = null;
        this.vadCommitPending = false;
        this.uncommittedAudioBytes = 0;
        this.hasAudioForNextImage = false;
        if (!this.responseInProgress && this.pendingResponseCreate) {
          this.requestResponseCreate();
        }
        break;
      }

      case "conversation.item.input_audio_transcription.text":
      case "conversation.item.input_audio_transcription.delta": {
        const prefix = typeof msg.text === "string" ? msg.text : "";
        const stash = typeof msg.stash === "string" ? msg.stash : "";
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        const interim = `${prefix}${stash}` || delta;
        if (interim.length > 0 && !this.speech?.stopped) {
          callbacks.onTranscript?.({
            role: "user",
            text: interim,
            final: false,
            ...(prefix.length > 0 ? { stabilizedText: prefix } : {}),
          });
          if (this.speech && prefix) {
            this.speech.actionable = isDesktopActionRequest(prefix);
            if (this.speech.actionable && this.speech.pendingDesktop?.allowEarly) this.speech.pendingDesktop.dispatch();
          }
          // “不对” may still become a correction. An explicit Escape stays final.
          if (this.speech?.stopped) this.speech.stopped = "interim";
        }
        break;
      }

      case "conversation.item.input_audio_transcription.failed":
      case "conversation.item.input_audio_transcription.completed": {
        const transcript =
          type.endsWith(".completed") && typeof msg.transcript === "string" ? msg.transcript : "";
        if (this.speech) {
          this.speech.final = true;
          this.speech.actionable = !!transcript.trim();
        }
        if (this.speech?.stopped === "interim") {
          if (!isAbortOrCorrectionSpeech(transcript)) return;
          this.speech.stopped = correction.test(transcript) ? undefined : true;
        }
        if (transcript.trim()) {
          callbacks.onTranscript?.({
            role: "user",
            text: transcript,
            final: true,
            ...this.speech?.lateTranscript,
          });
        } else if (type.endsWith(".failed")) {
          callbacks.onTranscript?.({ role: "assistant", text: "没听清，请再说一次或输入文字。", final: true, notice: true });
        }
        this.speech?.pendingDesktop?.dispatch();
        break;
      }

      case "response.created": {
        // A barge-in can be committed before the previous response.done.
        if (!this.responseInProgress && !this.speech?.interruptedResponse) this.bindResponseFrame(true);
        this.responseId = typeof responseId === "string" ? responseId : undefined;
        if (this.speech && !this.userSpeaking && !this.vadCommitPending) this.speech.interruptedResponse = false;
        this.vadCommitPending = false;
        this.responseInProgress = true;
        this.responseCreated = true;
        this.hasAudioForNextImage = false;
        this.uncommittedAudioBytes = 0;
        this.pendingFunctionCalls.clear();
        if (this.pendingResponseCancel && this.ws) {
          this.pendingResponseCancel = false;
          this.sendJsonOnSocket(this.ws, {
            event_id: this.nextEventId("cancel"),
            type: "response.cancel",
          });
        }
        callbacks.onInteractionStatus?.("IN_PROGRESS");
        break;
      }

      case "response.audio.delta":
      case "response.output_audio.delta": {
        if (typeof msg.delta === "string" && msg.delta.length > 0) {
          callbacks.onAudio?.(msg.delta);
        }
        break;
      }

      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
      case "response.text.delta": {
        if (typeof msg.delta === "string" && msg.delta.length > 0) {
          this.assistantTurnTranscriptBuffer += msg.delta;
          this.pendingAssistantTranscriptOpen = true;
          callbacks.onTranscript?.({
            role: "assistant",
            text: this.assistantTurnTranscriptBuffer,
            final: false,
          });
        }
        break;
      }

      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
      case "response.text.done": {
        const explicitText =
          typeof msg.transcript === "string" && msg.transcript.length > 0
            ? msg.transcript
            : typeof msg.text === "string" && msg.text.length > 0
              ? msg.text
              : "";
        const finalText = explicitText || this.assistantTurnTranscriptBuffer;
        this.assistantTurnTranscriptBuffer = "";
        this.pendingAssistantTranscriptOpen = false;
        if (finalText.length > 0) {
          callbacks.onTranscript?.({
            role: "assistant",
            text: finalText,
            final: true,
          });
        }
        break;
      }

      case "response.function_call_arguments.done": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id.length > 0
            ? msg.call_id
            : `call_${crypto.randomUUID()}`;
        const name = typeof msg.name === "string" ? msg.name : "";
        if (name.length > 0) {
          this.pendingFunctionCalls.set(callId, {
            id: callId,
            name,
            args: parseFunctionCallArgs(msg.arguments),
          });
        }
        break;
      }

      case "response.output_item.done": {
        const item =
          msg.item && typeof msg.item === "object"
            ? (msg.item as Record<string, unknown>)
            : null;
        if (item && item.type === "function_call") {
          const callId =
            typeof item.call_id === "string" && item.call_id.length > 0
              ? item.call_id
              : typeof item.id === "string" && item.id.length > 0
                ? item.id
                : `call_${crypto.randomUUID()}`;
          const name = typeof item.name === "string" ? item.name : "";
          if (name.length > 0 && !this.pendingFunctionCalls.has(callId)) {
            this.pendingFunctionCalls.set(callId, {
              id: callId,
              name,
              args: parseFunctionCallArgs(item.arguments),
            });
          }
        }
        break;
      }

      case "response.done":
      case "response.cancelled":
      case "response.failed": {
        this.responseInProgress = false;
        this.responseCreated = false;
        this.pendingResponseCancel = false;
        const discardedByNewerPrompt = this.discardCurrentResponseTools;
        this.discardCurrentResponseTools = false;
        // A barge-in can start before the previous response finishes. It owns the next response.
        if (this.speech?.interruptedResponse || discardedByNewerPrompt) {
          this.pendingFunctionCalls.clear();
          this.pendingAssistantTranscriptOpen = false;
          this.assistantTurnTranscriptBuffer = "";
          if (this.pendingResponseCreate) this.requestResponseCreate();
          this.appendSpeechFrameIfNeeded();
          break;
        }

        if (this.pendingAssistantTranscriptOpen) {
          const flushed = this.assistantTurnTranscriptBuffer;
          this.assistantTurnTranscriptBuffer = "";
          this.pendingAssistantTranscriptOpen = false;
          if (flushed.length > 0) {
            callbacks.onTranscript?.({
              role: "assistant",
              text: flushed,
              final: true,
            });
          }
        }

        const isCompletedResponse =
          type === "response.done" &&
          (respObj?.status === undefined || respObj.status === "completed") &&
          this.speech?.stopped !== true;

        if (isCompletedResponse && respObj && Array.isArray(respObj.output)) {
          for (const outItem of respObj.output) {
            if (outItem && typeof outItem === "object") {
              const rec = outItem as Record<string, unknown>;
              if (rec.type === "function_call") {
                const callId =
                  typeof rec.call_id === "string" && rec.call_id.length > 0
                    ? rec.call_id
                    : typeof rec.id === "string" && rec.id.length > 0
                      ? rec.id
                      : `call_${crypto.randomUUID()}`;
                const name = typeof rec.name === "string" ? rec.name : "";
                if (name.length > 0 && !this.pendingFunctionCalls.has(callId)) {
                  this.pendingFunctionCalls.set(callId, {
                    id: callId,
                    name,
                    args: parseFunctionCallArgs(rec.arguments),
                  });
                }
              }
            }
          }
        }

        const calls = isCompletedResponse
          ? [...this.pendingFunctionCalls.values()]
          : [];
        this.pendingFunctionCalls.clear();
        for (const call of calls) {
          if (call.name === "hold" || (call.args.canvasId === undefined &&
              ["draw_screen_annotation", "show_screen_label", "show_glass_platter"].includes(call.name))) {
            call.basis = this.responseFrame;
          }
        }

        // Only a desktop tool consumes the pending action before the follow-up.
        const userResponse = this.awaitingUserResponse && isCompletedResponse && !this.pendingResponseCreate;
        const auxiliaryOnly = userResponse && calls.length > 0 && calls.every(call => isAuxiliaryLiveTool(call.name));
        const completedWithoutTools = userResponse && calls.length === 0;
        if (!this.pendingResponseCreate) this.awaitingUserResponse = auxiliaryOnly;
        if (auxiliaryOnly) {
          callbacks.onInteractionStatus?.("IDLE", false, undefined, true);
        } else if (completedWithoutTools && this.speech && !this.speech.final) {
          // Deliver the missing-tool check on the late transcript, without a second IDLE.
          this.speech.lateTranscript = { completedWithoutTools: true };
          callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "late");
        } else {
          callbacks.onInteractionStatus?.("IDLE", completedWithoutTools, undefined, undefined,
            !isCompletedResponse || calls.length > 0 ? "discard" : undefined);
        }

        if (calls.length > 0) {
          const speech = this.speech;
          const automation = calls.some(call => call.name === "run_desktop_automation");
          const dispatch = () => {
            if (speech !== this.speech || speech?.stopped) return;
            if (speech?.pendingDesktop) {
              clearTimeout(speech.pendingDesktop.timer);
              speech.pendingDesktop = undefined;
            }
            if (speech && !speech.final && automation) speech.lateTranscript = { afterDesktopTool: true };
            if (!this.activeServerToolCallIds.size) this.toolBatchResult = "replay";
            for (const call of calls) {
              if ((speech === undefined || speech && !speech.actionable) &&
                  (call.name === "run_desktop_automation" || call.name === "open_application_or_url" || call.name === "hold")) {
                call.awaitingTranscript = true;
              }
              this.activeServerToolCallIds.add(call.id);
            }
            callbacks.onToolCall?.(calls);
          };
          // Let an affirmative prefix start work. A new utterance during a task may still be steering.
          if (speech && !speech.final &&
              (automation || calls.some(call => call.name === "open_application_or_url" || call.name === "hold"))) {
            const allowEarly = !speech.stopped && !callbacks.hasActiveDesktopTask?.();
            if (!allowEarly || callbacks.onTranscript && !speech.actionable) {
              speech.pendingDesktop = { allowEarly, dispatch, timer: setTimeout(dispatch, 500) };
              break;
            }
          }
          dispatch();
        } else if (this.pendingResponseCreate) {
          this.requestResponseCreate();
        }
        this.appendSpeechFrameIfNeeded();
        break;
      }

      case "error": {
        const errMsg = this.extractErrorMessage(msg);
        const lowerErr = errMsg.toLowerCase();
        const errRec =
          msg.error && typeof msg.error === "object"
            ? (msg.error as Record<string, unknown>)
            : null;
        const errCode =
          typeof errRec?.code === "string" ? errRec.code.toLowerCase() : "";
        if (
          lowerErr.includes("already has an active response") ||
          errCode === "conversation_already_has_active_response"
        ) {
          this.responseInProgress = true;
          this.pendingResponseCreate = true;
          break;
        }
        if (lowerErr.includes("cannot cancel response")) {
          this.responseInProgress = true;
          if (!this.responseCreated) {
            this.pendingResponseCancel = true;
          }
          break;
        }
        const responseEnded = lowerErr.includes("no active response") ||
          lowerErr.includes("cancelled by new input") ||
          lowerErr.includes("canceled by new input") ||
          errCode === "response_cancel_not_active";
        if (responseEnded || lowerErr.includes("cancellation failed")) {
          if (responseEnded) {
            this.responseInProgress = false;
            this.discardCurrentResponseTools = false;
          }
          this.responseCreated = false;
          this.pendingResponseCancel = false;
          if (this.pendingResponseCreate) {
            this.responseInProgress = false;
            if (this.isOpen()) {
              this.requestResponseCreate();
            }
          }
          break;
        }
        if (
          lowerErr.includes("unknown function call id") ||
          lowerErr.includes("cannot create response after rejected function_call_output")
        ) {
          this.pendingResponseCreate = false;
          if (!this.responseCreated) {
            this.responseInProgress = false;
          }
          break;
        }
        if (
          lowerErr.includes("buffer too small, or have no audio") ||
          lowerErr.includes("append image before append audio")
        ) {
          // Benign server_vad / frame-append / barge-in turn transition races on DashScope Realtime;
          // do NOT clobber an active response or surface as a fatal UI error.
          this.hasAudioForNextImage = false;
          if (this.manualImageCommitPending) this.responseFrame = null;
          else if (this.committedAudioFrames.length) this.committedAudioFrames[0] = null;
          else this.sentFrame = null;
          if (lowerErr.includes("buffer too small")) {
            if (this.manualImageCommitPending) this.manualImageCommitPending = false;
            else this.committedAudioFrames.shift();
            this.uncommittedAudioBytes = 0;
          }
          if (!this.responseInProgress && this.pendingResponseCreate && this.isOpen()) {
            this.requestResponseCreate();
          }
          break;
        }
        this.responseInProgress = false;
        this.responseCreated = false;
        this.pendingResponseCancel = false;
        this.discardCurrentResponseTools = false;
        callbacks.onError?.(new Error(errMsg));
        if (this.pendingResponseCreate && this.isOpen()) {
          this.requestResponseCreate();
        }
        break;
      }

      default:
        break;
    }
  }

  private extractErrorMessage(msg: Record<string, unknown>): string {
    if (msg.error && typeof msg.error === "object") {
      const errRec = msg.error as Record<string, unknown>;
      if (typeof errRec.message === "string" && errRec.message.length > 0) {
        return errRec.message;
      }
    }
    if (typeof msg.message === "string" && msg.message.length > 0) {
      return msg.message;
    }
    return "Qwen-Omni Realtime error";
  }

  private nextEventId(prefix: string): string {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }

  private sendJsonOnSocket(
    socket: RealtimeWebSocketLike,
    payload: Record<string, unknown>,
  ): boolean {
    if (socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      // Ignore send races on closing socket.
      return false;
    }
  }

  private cancelOutstandingToolCalls(): void {
    if (this.activeServerToolCallIds.size === 0) {
      return;
    }
    const ids = [...this.activeServerToolCallIds];
    this.activeServerToolCallIds.clear();
    this.activeCallbacks?.onToolCallCancellation?.(ids);
  }

  private resetTurnState(): void {
    this.committedAudioFrames.length = 0;
    this.sentFrame = this.responseFrame = null;
    this.hasAudioForNextImage = false;
    this.uncommittedAudioBytes = 0;
    this.userSpeaking = false;
    this.hasImageInActiveSpeech = false;
    this.lastSpeechImageBase64 = null;
    this.manualImageCommitPending = false;
    this.vadCommitPending = false;
    this.responseInProgress = false;
    this.responseCreated = false;
    this.pendingResponseCancel = false;
    this.discardCurrentResponseTools = false;
    this.pendingResponseCreate = false;
    this.screenQuestion = undefined;
    this.awaitingUserResponse = false;
    this.responseId = undefined;
    this.speech = undefined;
    this.speechItems.clear();
    this.retryingAnnotation = false;
    this.assistantTurnTranscriptBuffer = "";
    this.pendingAssistantTranscriptOpen = false;
    this.pendingFunctionCalls.clear();
    this.activeServerToolCallIds.clear();
  }

  private closeCurrentSocketOnly(): void {
    this.connectionEpoch += 1;
    const current = this.ws;
    this.ws = null;
    this.open = false;
    this.latestImage = undefined;
    this.latestFrameGetter = undefined;
    this.resetTurnState();
    if (current) {
      try {
        current.close(1000, "Client closing session");
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }
}

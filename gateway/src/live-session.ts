import type { RecordedFrame } from "./frame-fence.js";
import crypto from "node:crypto";
import { WebSocket } from "ws";
import type { RealtimeWebSocketFactory } from "./qwen-omni-live.js";
import {
  GoogleGenAI,
  InteractionStatus,
  Modality,
  ThinkingLevel,
  TurnCoverage,
  Type,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import { LIVE_COPILOT_TOOLS } from "./tools.js";

export const SKYPILOT_DEFAULT_IDLE_WATCHDOG_MS = 115_000;

export const SKYPILOT_LIVE_SYSTEM_INSTRUCTION = [
  "You are SkyPilot, a native macOS 14+ real-time voice and screen co-pilot.",
  "You see the user's live macOS display in normalized 0..1000 coordinates (0,0 is top-left; 1000,1000 is bottom-right).",
  "When the user speaks Chinese, keep the original on-screen label (including English) in tool arguments such as targetDescription. For example, use Save for a button labeled Save.",
  "Choose the right assistance mode for each user request:",
  "1. VISUAL GUIDANCE (when teaching, pointing out controls, explaining UI, or letting the user stay in control):",
  "   - Call draw_screen_annotation (circle, box, arrow, line, polyline, or ink) to highlight exact screen targets without moving the user's mouse.",
  "   - Call show_glass_platter or show_screen_label to place translucent glass callout cards or badges with inline [[sf:symbol.name]] macOS SF Symbols.",
  "   - Call clear_screen_annotations once old callouts are no longer relevant.",
  "2. ACCESSIBILITY INSPECTION (when small text, dense menus, or URLs need exact inspection):",
  "   - Call inspect_active_window to read the pruned macOS Accessibility tree of the frontmost window.",
  "   - For questions about the user's pointer or selected text, call inspect_active_window. Use only this turn's userPoint or selected text. Never infer the user's pointer from the AI cursor. Respect named controls first. Ask to reselect missing text, clarify conflicting references, and never guess a drag endpoint.",
  "3. BACKGROUND DUAL-CURSOR AUTOMATION (when the user asks you to click, type, navigate, or execute a multi-step GUI workflow for them):",
  "   - For purely launching an app or opening a known http(s) URL, call open_application_or_url directly.",
  "   - When asked to click, type, search or perform a GUI workflow, call run_desktop_automation in the same turn, even for one action. Preserve exact app names, URLs, queries, button titles and text to type verbatim in goal.",
  "   - When and only when the user requests a new document based on source material, call run_desktop_automation with deliverable. Do not use manage_task or vfs_memory for this work.",
  "   - Never promise to act or retry without making the tool call. Wait for the result before claiming success. If you cannot act, briefly explain why.",
  "   - After skipped_stale, a requested retry must check the current screen and complete only the unfinished work. Never repeat existing input or retry a cancelled or blocked action.",
  "4. PERSISTENT MEMORY & TASK CHECKPOINTS:",
  "   - Call vfs_memory to read, write, append, search, or patch durable user preferences (preferences.md) and task notes (notes.md, task<N>/<slug>.md).",
  "   - Call manage_task (activate, pause, dismiss, finish) to track multi-step user tasks.",
  "Act directly without repeating the request or narrating steps. Return only a concise final answer, a necessary clarification, or a result supported by the tool response.",
].join("\n");

export type LiveFrameBasis = Pick<RecordedFrame, "frameId" | "displayGeneration" | "captureNtpMs">;

export interface LiveToolCall {
  basis?: LiveFrameBasis | null;
  awaitingTranscript?: true;
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export function documentDeliverable(call: LiveToolCall) {
  const value = call.args.deliverable;
  if (call.name === "run_desktop_automation" && value && typeof value === "object" &&
      "source" in value && typeof value.source === "string" && value.source.trim() &&
      "destination" in value && typeof value.destination === "string" && value.destination.trim()) {
    return { source: value.source, destination: value.destination };
  }
}

// Managed providers can only dispatch calls for tools offered on this connection.
export function validatedLiveCall(
  id: unknown, name: unknown, args: unknown, tools = LIVE_COPILOT_TOOLS,
): LiveToolCall | undefined {
  if (typeof id !== "string" || !id.trim() || typeof name !== "string") return;
  const tool = tools.find(entry => entry.name === name);
  if (!tool || !args || typeof args !== "object" || Array.isArray(args)) return;
  const values = args as Record<string, unknown>;
  for (const key of tool.parameters?.required ?? []) {
    const value = values[key];
    if (value == null || (tool.parameters?.properties?.[key]?.type === Type.STRING &&
      (typeof value !== "string" || !value.trim()))) return;
  }
  return { id, name, args: values };
}

export interface LiveToolResponseItem {
  replayed?: boolean;
  id: string;
  name: string;
  response: Record<string, unknown>;
}

export interface LiveAdapterCallbacks {
  hasActiveDesktopTask?: () => boolean;
  onReady?: () => void;
  onAudio?: (pcm24Base64: string, playbackId?: string) => void;
  onTranscript?: (event: {
    role: "user" | "assistant";
    text: string;
    final: boolean;
    stabilizedText?: string;
    completedWithoutTools?: true;
    afterDesktopTool?: true;
    notice?: true;
  }) => void;
  onInterrupted?: (replacementText?: string) => void;
  // A provider can correlate a tool-bearing response's IDLE with the next response's start.
  onInteractionStatus?: (status: "IN_PROGRESS" | "IDLE", completedWithoutTools?: boolean, toolQuestionId?: string, inspectOnly?: boolean, answer?: "discard" | "late") => void;
  onToolCall?: (calls: LiveToolCall[]) => void;
  onToolCallCancellation?: (ids: string[]) => void;
  onSessionResumptionUpdate?: (handle: string | undefined) => void;
  onGoAway?: (timeLeft?: string) => void;
  onError?: (error: Error) => void;
  onClose?: (info?: { code?: number; reason?: string }) => void;
}

export interface LiveConnectOptions {
  customInstructions?: string;
  memoryContext?: string;
  getMemoryContext?: () => string;
  voiceName?: string;
  resumptionHandle?: string;
  tools?: typeof LIVE_COPILOT_TOOLS;
  latestFrame?: () => RecordedFrame | null;
  afterToolFrame?: (basis: LiveFrameBasis, signal: AbortSignal) => Promise<RecordedFrame | null>;
  callbacks: LiveAdapterCallbacks;
}

export interface LiveModelAdapter {
  readonly modelName: string;
  connect(options: LiveConnectOptions): Promise<void>;
  sendAudio(pcm16Base64: string, sampleRate?: number): Promise<void> | void;
  sendAudioEnd(): Promise<void> | void;
  readonly primeScreenOnConnect?: boolean;
  readonly supportsTaskWait?: boolean;
  acknowledgePlayback?(playbackId: string): void;
  cancelActiveToolCalls?(preserveResponse?: boolean): void;
  sendVideoFrame(jpegBase64: string, mimeType?: string, basis?: LiveFrameBasis): Promise<void> | void;
  sendText(text: string): Promise<void> | void;
  sendToolResponse(responses: LiveToolResponseItem[]): Promise<void> | void;
  close(): Promise<void> | void;
  isOpen(): boolean;
}

export interface Gemini4LiveAdapterOptions {
  managed?: boolean;
  defaultVoice?: string;
  vadSilenceDurationMs?: number;
  webSocketFactory?: RealtimeWebSocketFactory;
  apiKey?: string;
  modelName?: string;
  idleTimeoutMs?: number;
  client?: Pick<GoogleGenAI, "live">;
}

export function buildLiveSystemInstruction(
  customInstructions?: string,
  memoryContext?: string,
): string {
  const parts: string[] = [SKYPILOT_LIVE_SYSTEM_INSTRUCTION];
  if (customInstructions && customInstructions.trim().length > 0) {
    parts.push(`Additional user session instructions:\n${customInstructions.trim()}`);
  }
  if (memoryContext && memoryContext.trim().length > 0) {
    parts.push(memoryContext.trim());
  }
  return parts.join("\n\n");
}

type GeminiSession = Pick<Session, "sendRealtimeInput" | "sendToolResponse" | "close">;

export class Gemini4LiveAdapter implements LiveModelAdapter {
  public readonly modelName: string;
  private readonly ai?: Pick<GoogleGenAI, "live">;
  private readonly managed?: Gemini4LiveAdapterOptions;
  private nextFrameAt = 0;
  private sentFrame: LiveFrameBasis | null = null;
  private turnFrame?: LiveFrameBasis | null;
  get primeScreenOnConnect(): boolean { return !!this.managed; }
  private readonly calls = new Map<string, boolean>();
  private userTranscriptFinal = false;
  private suppressRetry = false;
  private retired?: "transcription" | "response";
  private pendingUserTranscriptOpen = false;
  private textRevision = 0;
  private readonly idleTimeoutMs: number;

  private session: GeminiSession | null = null;
  private connectOptions: LiveConnectOptions | null = null;
  private reconnectingPromise: Promise<void> | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private connectionEpoch = 0;
  private resumptionHandle: string | undefined;
  private userTurnTranscriptBuffer = "";
  private assistantTurnTranscriptBuffer = "";
  private pendingAssistantTranscriptOpen = false;
  private open = false;
  private idlePaused = false;
  private explicitlyClosed = false;

  public constructor(options: Gemini4LiveAdapterOptions = {}) {
    if (options.managed) {
      if (!options.apiKey?.trim()) throw new Error("Gemini Live requires an explicit API key");
      this.managed = options;
      this.modelName = options.modelName ?? "gemini-live-1";
      this.idleTimeoutMs = 0; // LiveSessionSupervisor owns the idle watchdog.
      return;
    }
    this.modelName = options.modelName ?? "gemini-4-live";
    this.idleTimeoutMs = options.idleTimeoutMs ?? SKYPILOT_DEFAULT_IDLE_WATCHDOG_MS;
    this.ai =
      options.client ??
      new GoogleGenAI({
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        httpOptions: { apiVersion: "v1beta" },
      });
  }

  public async connect(options: LiveConnectOptions): Promise<void> {
    this.connectOptions = options;
    if (options.resumptionHandle !== undefined) {
      this.resumptionHandle = options.resumptionHandle;
    }
    this.explicitlyClosed = false;
    this.idlePaused = false;
    const p: Promise<void> = this.openUpstream(options).finally(() => {
      if (this.reconnectingPromise === p) {
        this.reconnectingPromise = null;
      }
    });
    this.reconnectingPromise = p;
    await p;
  }

  public async sendAudio(pcm16Base64: string, sampleRate = 16000): Promise<void> {
    await this.enqueueOutbound(async () => {
      const active = await this.ensureConnectedForClientInput();
      if (!active) {
        return;
      }
      this.armIdleWatchdog();
      active.sendRealtimeInput({
        audio: {
          data: pcm16Base64,
          mimeType: `audio/pcm;rate=${sampleRate}`,
        },
      });
    });
  }

  public async sendAudioEnd(): Promise<void> {
    await this.enqueueOutbound(async () => {
      if (this.reconnectingPromise) {
        await this.reconnectingPromise;
      }
      if (!this.session || !this.open || this.explicitlyClosed) {
        return;
      }
      this.armIdleWatchdog();
      this.session.sendRealtimeInput({
        audioStreamEnd: true,
      });
    });
  }

  public async sendVideoFrame(
    jpegBase64: string,
    mimeType = "image/jpeg",
    basis?: LiveFrameBasis,
  ): Promise<void> {
    await this.enqueueOutbound(async () => {
      if (this.explicitlyClosed) {
        return;
      }
      if (this.reconnectingPromise) {
        await this.reconnectingPromise;
      }
      // Passive background screen frames do NOT wake an idle-paused session or reset user inactivity.
      if (!this.session || !this.open) {
        return;
      }
      if (this.managed) {
        const now = Date.now();
        if (now < this.nextFrameAt) return;
        this.nextFrameAt = now + 1000;
        this.sentFrame = basis ?? null;
      }
      this.session.sendRealtimeInput({
        video: {
          data: jpegBase64,
          mimeType,
        },
      });
    });
  }

  public async sendText(text: string): Promise<void> {
    const revision = this.textRevision;
    await this.enqueueOutbound(async () => {
      const active = await this.ensureConnectedForClientInput();
      if (!active || revision !== this.textRevision) {
        return;
      }
      this.armIdleWatchdog();
      this.retired = undefined;
      this.pendingUserTranscriptOpen = false;
      if (this.managed) {
        this.userTranscriptFinal = true;
        this.turnFrame = this.sentFrame;
      }
      active.sendRealtimeInput({
        text,
      });
    });
  }

  public cancelActiveToolCalls(preserveResponse = false): void {
    const active = [...this.calls].filter(([, pending]) => pending).map(([id]) => id);
    for (const id of active) this.calls.set(id, false);
    if (active.length) this.connectOptions?.callbacks.onToolCallCancellation?.(active);
    if (preserveResponse) return;
    this.textRevision++;
    if (this.retired) return;
    this.retired = this.pendingUserTranscriptOpen ? "transcription" : "response";
    this.pendingUserTranscriptOpen = false;
    this.turnFrame = undefined;
    this.userTurnTranscriptBuffer = this.assistantTurnTranscriptBuffer = "";
    this.pendingAssistantTranscriptOpen = this.userTranscriptFinal = this.suppressRetry = false;
    this.connectOptions?.callbacks.onInteractionStatus?.("IDLE", false, undefined, undefined, "discard");
  }

  public async sendToolResponse(responses: LiveToolResponseItem[]): Promise<void> {
    if (responses.length === 0) {
      return;
    }
    await this.enqueueOutbound(async () => {
      if (this.managed) {
        if (!this.open) return;
        responses = responses.filter(({ id }) => {
          if (!this.calls.get(id)) return false;
          this.calls.set(id, false);
          return true;
        });
        if (!responses.length) return;
        this.suppressRetry = true;
      }
      const active = await this.ensureConnectedForClientInput();
      if (!active) {
        return;
      }
      this.armIdleWatchdog();
      active.sendToolResponse({
        functionResponses: responses.map((item) => ({
          id: item.id,
          name: item.name,
          response: item.response,
        })),
      });
    });
  }

  private enqueueOutbound(fn: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(fn);
    this.sendChain = next.catch(() => {
      // Prevent one failed outbound op from poisoning subsequent calls.
    });
    return next;
  }

  public close(): void {
    this.explicitlyClosed = true;
    this.idlePaused = false;
    this.clearIdleWatchdog();
    this.closeCurrentSessionOnly();
  }

  public isOpen(): boolean {
    return this.open && this.session !== null;
  }

  private async openUpstream(options: LiveConnectOptions): Promise<void> {
    this.closeCurrentSessionOnly();
    const epoch = ++this.connectionEpoch;
    this.retired = undefined;
    this.pendingUserTranscriptOpen = false;
    this.userTurnTranscriptBuffer = "";
    this.assistantTurnTranscriptBuffer = "";
    this.pendingAssistantTranscriptOpen = false;
    const systemText = buildLiveSystemInstruction(
      options.customInstructions,
      options.getMemoryContext?.() ?? options.memoryContext,
    );

    if (this.managed) {
      return this.openManaged(this.managed, options, epoch, systemText);
    }
    const connected = await this.ai!.live.connect({
      model: this.modelName,
      config: {
        responseModalities: [Modality.AUDIO],
        thinkingConfig: {
          thinkingLevel: ThinkingLevel.LOW,
        },
        proactivity: {
          proactiveVideo: true,
        },
        realtimeInputConfig: {
          turnCoverage: TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO,
        },
        contextWindowCompression: {
          slidingWindow: {},
        },
        sessionResumption: this.resumptionHandle
          ? { handle: this.resumptionHandle }
          : {},
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: LIVE_COPILOT_TOOLS }],
        ...(options.voiceName
          ? {
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: options.voiceName,
                  },
                },
              },
            }
          : {}),
        systemInstruction: {
          parts: [{ text: systemText }],
        },
      },
      callbacks: {
        onopen: () => {
          if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
            return;
          }
          this.open = true;
          options.callbacks.onReady?.();
        },
        onmessage: (msg: LiveServerMessage) => {
          if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
            return;
          }
          this.handleServerMessage(msg, options.callbacks);
        },
        onerror: (errEvent) => {
          if (this.connectionEpoch !== epoch || this.explicitlyClosed) {
            return;
          }
          const rawErr = (errEvent as { error?: unknown; message?: string })?.error;
          const err =
            rawErr instanceof Error
              ? rawErr
              : new Error(
                  (errEvent as { message?: string })?.message ??
                    "Gemini Live WebSocket error",
                );
          options.callbacks.onError?.(err);
        },
        onclose: (closeEvent) => {
          if (this.connectionEpoch !== epoch) {
            return;
          }
          this.open = false;
          this.session = null;
          this.assistantTurnTranscriptBuffer = "";
          this.pendingAssistantTranscriptOpen = false;
          this.clearIdleWatchdog();
          options.callbacks.onClose?.({
            code: closeEvent?.code,
            reason: closeEvent?.reason,
          });
        },
      },
    });

    if (this.explicitlyClosed || this.connectionEpoch !== epoch) {
      try {
        connected.close();
      } catch {
        // Ignore teardown race errors.
      }
      return;
    }

    this.session = connected;
    this.open = true;
    this.armIdleWatchdog();
  }

  // The Node SDK reads ambient credentials and endpoint overrides, and does
  // not expose its socket until setupComplete. Own the managed handshake.
  private openManaged(
    config: Gemini4LiveAdapterOptions,
    options: LiveConnectOptions,
    epoch: number,
    systemText: string,
  ): Promise<void> {
    const factory = config.webSocketFactory ?? ((url, opts) => new WebSocket(url, opts));
    const socket = factory(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=" +
        encodeURIComponent(config.apiKey!),
      { headers: {} },
    );
    const { callbacks } = options;
    const current = () => this.connectionEpoch === epoch;
    const send = (message: unknown) => socket.send(JSON.stringify(message));
    this.calls.clear();
    this.nextFrameAt = 0;
    this.sentFrame = null;
    this.turnFrame = undefined;
    this.userTranscriptFinal = this.suppressRetry = false;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail("setup timed out"), 15_000);
      const fail = (reason: string) => {
        if (!current()) return;
        const error = new Error("Gemini Live " + reason);
        if (this.open) callbacks.onError?.(error);
        else reject(error);
        this.closeCurrentSessionOnly();
      };
      this.session = {
        sendRealtimeInput: realtimeInput => send({ realtimeInput }),
        sendToolResponse: toolResponse => send({ toolResponse }),
        close: () => {
          clearTimeout(timer);
          reject(new Error("Gemini Live handshake closed"));
          socket.close();
        },
      };
      socket.on("open", () => {
        if (!current()) return;
        send({ setup: {
          model: "models/" + this.modelName,
          generationConfig: {
            responseModalities: [Modality.AUDIO],
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.defaultVoice ?? "Puck" } } },
          },
          realtimeInputConfig: {
            automaticActivityDetection: { silenceDurationMs: config.vadSilenceDurationMs ?? 600 },
            turnCoverage: TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO,
          },
          proactivity: { proactiveVideo: true },
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: options.tools ?? LIVE_COPILOT_TOOLS }],
          systemInstruction: { parts: [{ text: systemText }] },
        } });
      });
      socket.on("message", (data) => {
        if (!current()) return;
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return fail("invalid response");
        }
        if (!message || message.error) return fail("request failed");
        if (!this.open) {
          if (!message.setupComplete) return fail("setup rejected");
          clearTimeout(timer);
          this.open = true;
          callbacks.onReady?.();
          resolve();
          return;
        }
        this.handleServerMessage(message, callbacks);
      });
      socket.on("error", () => fail("connection failed"));
      socket.on("close", (code) => {
        if (!current()) return;
        this.closeCurrentSessionOnly();
        callbacks.onClose?.({ code });
      });
    });
  }

  private handleServerMessage(
    msg: LiveServerMessage,
    callbacks: LiveAdapterCallbacks,
  ): void {
    if (msg.sessionResumptionUpdate) {
      if (
        msg.sessionResumptionUpdate.resumable &&
        msg.sessionResumptionUpdate.newHandle
      ) {
        this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
        callbacks.onSessionResumptionUpdate?.(this.resumptionHandle);
      } else if (msg.sessionResumptionUpdate.resumable === false) {
        this.resumptionHandle = undefined;
        callbacks.onSessionResumptionUpdate?.(undefined);
      }
    }

    const content = msg.serverContent;
    // Gemini tool messages have no response ID. Only new user input opens the next turn.
    if (this.retired === "transcription" && !content?.interrupted) {
      if (content?.inputTranscription?.finished) this.retired = "response";
    } else if (content?.interimInputTranscription?.text || content?.inputTranscription?.text) {
      this.retired = undefined;
    } else if (content?.interrupted && this.retired) this.retired = "response";
    if (this.retired && !msg.goAway) return;
    if (this.managed && this.turnFrame === undefined &&
        (content?.inputTranscription || content?.modelTurn || content?.interactionStatus === InteractionStatus.IN_PROGRESS)) {
      this.turnFrame = this.sentFrame;
    }
    if (this.managed && (content?.interrupted || content?.waitingForInput ||
      (content?.turnCompleteReason && content.turnCompleteReason !== "TURN_COMPLETE_REASON_UNSPECIFIED") ||
      msg.toolCall || msg.toolCallCancellation)) this.suppressRetry = true;
    if (content) {
      if (content.modelTurn?.parts) {
        for (const part of content.modelTurn.parts) {
          const inline = part.inlineData;
          if (
            inline?.data &&
            (!inline.mimeType || inline.mimeType.startsWith("audio/"))
          ) {
            callbacks.onAudio?.(inline.data);
          }
        }
      }

      if (content.interrupted === true) {
        this.pendingUserTranscriptOpen = false;
        this.userTurnTranscriptBuffer = "";
        this.assistantTurnTranscriptBuffer = "";
        this.pendingAssistantTranscriptOpen = false;
        callbacks.onInterrupted?.();
      }

      if (
        content.interimInputTranscription?.text !== undefined &&
        content.interimInputTranscription.text.length > 0
      ) {
        this.pendingUserTranscriptOpen = true;
        callbacks.onTranscript?.({
          role: "user",
          text: content.interimInputTranscription.text,
          final: false,
        });
      }

      const finishOnTurn = !this.managed && content.turnComplete;
      if (content.inputTranscription || (finishOnTurn && this.userTurnTranscriptBuffer)) {
        this.userTurnTranscriptBuffer += content.inputTranscription?.text ?? "";
        const final = Boolean(content.inputTranscription?.finished || finishOnTurn);
        this.pendingUserTranscriptOpen = !final;
        if (this.userTurnTranscriptBuffer) {
          if (this.managed && final) this.userTranscriptFinal = true;
          callbacks.onTranscript?.({ role: "user", text: this.userTurnTranscriptBuffer, final });
        }
        if (final) this.userTurnTranscriptBuffer = "";
      }

      if (content.outputTranscription?.text !== undefined) {
        this.assistantTurnTranscriptBuffer += content.outputTranscription.text;
        const cumulativeText = this.assistantTurnTranscriptBuffer;
        const isFinal = Boolean(
          content.outputTranscription.finished ||
            content.turnComplete ||
            content.generationComplete,
        );
        if (isFinal) {
          this.assistantTurnTranscriptBuffer = "";
          this.pendingAssistantTranscriptOpen = false;
        } else {
          this.pendingAssistantTranscriptOpen = cumulativeText.length > 0;
        }
        if (cumulativeText.length > 0 || content.outputTranscription.text.length > 0) {
          callbacks.onTranscript?.({
            role: "assistant",
            text: cumulativeText,
            final: isFinal,
          });
        }
      } else if (
        (content.turnComplete || content.generationComplete) &&
        this.pendingAssistantTranscriptOpen
      ) {
        const finalizedText = this.assistantTurnTranscriptBuffer;
        this.assistantTurnTranscriptBuffer = "";
        this.pendingAssistantTranscriptOpen = false;
        if (finalizedText.length > 0) {
          callbacks.onTranscript?.({
            role: "assistant",
            text: finalizedText,
            final: true,
          });
        }
      }

      if (content.interactionStatus === InteractionStatus.IN_PROGRESS) {
        callbacks.onInteractionStatus?.("IN_PROGRESS");
      } else if (content.interactionStatus === InteractionStatus.IDLE) {
        if (this.managed) {
          // With async reasoning, a Talker turnComplete alone may precede a tool call.
          const pending = Array.from(this.calls.values()).includes(true);
          const withoutTools = this.userTranscriptFinal && !this.suppressRetry && !pending;
          if (msg.toolCall || pending) callbacks.onInteractionStatus?.("IDLE", withoutTools, undefined, undefined, "discard");
          else callbacks.onInteractionStatus?.("IDLE", withoutTools);
          this.userTranscriptFinal = this.suppressRetry = false;
          if (!msg.toolCall) this.turnFrame = undefined;
        } else {
          callbacks.onInteractionStatus?.("IDLE");
        }
      }
    }

    if (!this.retired && msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
      const mappedCalls: LiveToolCall[] = [];
      for (const fc of msg.toolCall.functionCalls) {
        if (this.managed) {
          const call = validatedLiveCall(fc?.id, fc?.name, fc?.args === undefined ? {} : fc.args, this.connectOptions?.tools);
          if (!call || this.calls.has(call.id)) continue;
          if (this.connectOptions?.latestFrame || this.sentFrame) {
            call.basis = this.turnFrame === undefined ? this.sentFrame : this.turnFrame;
          }
          this.calls.set(call.id, true);
          mappedCalls.push(call);
          continue;
        }
        mappedCalls.push({
          id: fc.id ?? `call_${crypto.randomUUID()}`,
          name: fc.name ?? "",
          args: fc.args ?? {},
        });
      }
      if (mappedCalls.length) callbacks.onToolCall?.(mappedCalls);
    }

    if (this.managed && msg.toolCall && content?.interactionStatus === InteractionStatus.IDLE) this.turnFrame = undefined;
    if (msg.toolCallCancellation?.ids && msg.toolCallCancellation.ids.length > 0) {
      if (this.managed) {
        for (const id of msg.toolCallCancellation.ids) this.calls.set(id, false);
      }
      callbacks.onToolCallCancellation?.(msg.toolCallCancellation.ids);
    }

    if (msg.goAway) {
      callbacks.onGoAway?.(msg.goAway.timeLeft);
      this.pauseForIdleOrGoAway();
    }
  }

  private async ensureConnectedForClientInput(): Promise<GeminiSession | null> {
    if (this.explicitlyClosed || !this.connectOptions) {
      return null;
    }
    if (this.session && this.open) {
      return this.session;
    }
    if (this.idlePaused || !this.open) {
      if (!this.reconnectingPromise) {
        const savedOptions = this.connectOptions;
        const p = this.openUpstream(savedOptions).finally(() => {
          if (this.reconnectingPromise === p) {
            this.reconnectingPromise = null;
          }
        });
        this.reconnectingPromise = p;
      }
      await this.reconnectingPromise;
      this.idlePaused = false;
    }
    return this.open ? this.session : null;
  }

  private pauseForIdleOrGoAway(): void {
    if (this.explicitlyClosed) {
      return;
    }
    this.idlePaused = true;
    this.clearIdleWatchdog();
    this.closeCurrentSessionOnly();
  }

  private closeCurrentSessionOnly(): void {
    this.connectionEpoch += 1;
    const current = this.session;
    this.session = null;
    this.open = false;
    this.assistantTurnTranscriptBuffer = "";
    this.pendingAssistantTranscriptOpen = false;
    if (current) {
      try {
        current.close();
      } catch {
        // Ignore close errors on already-terminated WebSockets.
      }
    }
  }

  private armIdleWatchdog(): void {
    this.clearIdleWatchdog();
    if (this.idleTimeoutMs <= 0 || this.explicitlyClosed) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.pauseForIdleOrGoAway();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleWatchdog(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

export interface LiveSessionSupervisorOptions {
  liveFactory: () => LiveModelAdapter;
  idleTimeoutMs?: number;
  isBusy?: () => boolean;
}

/**
 * Adapter-agnostic lifecycle supervisor enforcing:
 * - Single authoritative 115-second idle watchdog closure before Gemini's 120s WS 1008 cutoff,
 * - Passive background video frame pausing while idle (without resetting user-inactivity timer),
 * - Deterministic epoch-isolated closure on upstream `goAway`,
 * - Lazy reconnection on next active client audio/text/tool input,
 * - Immediate closure on downstream macOS WebSocket disconnect.
 */
export class LiveSessionSupervisor {
  private readonly liveFactory: () => LiveModelAdapter;
  private readonly idleTimeoutMs: number;
  private readonly isBusy?: () => boolean;

  private adapter: LiveModelAdapter | null = null;
  private opening: LiveModelAdapter | null = null;
  private connectOptions: LiveConnectOptions | null = null;
  private connectingPromise: Promise<LiveModelAdapter | null> | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private supervisorEpoch = 0;
  private textRevision = 0;
  private resumptionHandle: string | undefined;
  private modelInProgress = false;
  private permanentlyClosed = false;
  private modelNameCache = "gemini-4-live";

  public constructor(options: LiveSessionSupervisorOptions) {
    this.liveFactory = options.liveFactory;
    this.idleTimeoutMs = options.idleTimeoutMs ?? SKYPILOT_DEFAULT_IDLE_WATCHDOG_MS;
    this.isBusy = options.isBusy;
  }

  public get modelName(): string {
    return this.adapter?.modelName ?? this.modelNameCache;
  }

  public get supportsTaskWait(): boolean {
    return this.adapter?.supportsTaskWait === true;
  }

  public async start(options: LiveConnectOptions): Promise<void> {
    this.permanentlyClosed = false;
    this.connectOptions = options;
    if (options.resumptionHandle !== undefined) {
      this.resumptionHandle = options.resumptionHandle;
    }
    const p: Promise<LiveModelAdapter | null> = this.openNewAdapter(options).finally(
      () => {
        if (this.connectingPromise === p) {
          this.connectingPromise = null;
        }
      },
    );
    this.connectingPromise = p;
    const connected = await p;
    if (!connected && !this.permanentlyClosed) {
      throw new Error("Failed to establish upstream Live session");
    }
  }

  public touchActivity(): void {
    if (!this.permanentlyClosed && this.adapter && this.adapter.isOpen()) {
      this.resetIdleWatchdog();
    }
  }

  public async sendAudio(pcm16Base64: string, sampleRate = 16000): Promise<void> {
    await this.enqueueOutbound(async () => {
      const active = await this.ensureActiveAdapter();
      if (!active) {
        return;
      }
      this.resetIdleWatchdog();
      await active.sendAudio(pcm16Base64, sampleRate);
    });
  }

  public async sendAudioEnd(): Promise<void> {
    await this.enqueueOutbound(async () => {
      if (this.connectingPromise) {
        await this.connectingPromise;
      }
      if (this.permanentlyClosed || !this.adapter || !this.adapter.isOpen()) {
        return;
      }
      this.resetIdleWatchdog();
      await this.adapter.sendAudioEnd();
    });
  }

  public acknowledgePlayback(playbackId: string): void {
    this.adapter?.acknowledgePlayback?.(playbackId);
  }

  public cancelActiveToolCalls(preserveResponse?: boolean): void {
    // A stop or a local shortcut can overtake a prompt still queued on sendChain.
    if (!preserveResponse) this.textRevision++;
    this.adapter?.cancelActiveToolCalls?.(preserveResponse);
  }

  public async sendVideoFrame(
    jpegBase64: string,
    mimeType = "image/jpeg",
    basis?: LiveFrameBasis,
  ): Promise<void> {
    await this.enqueueOutbound(async () => {
      if (this.permanentlyClosed) {
        return;
      }
      if (this.connectingPromise) {
        await this.connectingPromise;
      }
      // Passive background screen frames do NOT wake an idle-paused session or reset user inactivity.
      if (this.permanentlyClosed || !this.adapter || !this.adapter.isOpen()) {
        return;
      }
      await this.adapter.sendVideoFrame(jpegBase64, mimeType, basis);
    });
  }

  public async sendText(text: string): Promise<void> {
    const revision = this.textRevision;
    await this.enqueueOutbound(async () => {
      const active = await this.ensureActiveAdapter();
      if (!active || (active.cancelActiveToolCalls && revision !== this.textRevision)) {
        return;
      }
      this.resetIdleWatchdog();
      await active.sendText(text);
    });
  }

  public async sendToolResponse(responses: LiveToolResponseItem[]): Promise<void> {
    if (responses.length === 0) {
      return;
    }
    await this.enqueueOutbound(async () => {
      const active = await this.ensureActiveAdapter();
      if (!active) {
        return;
      }
      this.resetIdleWatchdog();
      await active.sendToolResponse(responses);
    });
  }

  private enqueueOutbound(fn: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(fn);
    this.sendChain = next.catch(() => {
      // Prevent one failed outbound op from poisoning subsequent calls.
    });
    return next;
  }

  public async close(): Promise<void> {
    this.permanentlyClosed = true;
    this.modelInProgress = false;
    this.clearIdleWatchdog();
    await this.closeActiveAdapter();
  }

  private async ensureActiveAdapter(): Promise<LiveModelAdapter | null> {
    if (this.permanentlyClosed || !this.connectOptions) {
      return null;
    }
    if (this.adapter && this.adapter.isOpen()) {
      return this.adapter;
    }
    if (!this.connectingPromise) {
      const opts = this.connectOptions;
      const p = this.openNewAdapter(opts).finally(() => {
        if (this.connectingPromise === p) {
          this.connectingPromise = null;
        }
      });
      this.connectingPromise = p;
    }
    return await this.connectingPromise;
  }

  private async openNewAdapter(
    baseOptions: LiveConnectOptions,
  ): Promise<LiveModelAdapter | null> {
    await this.closeActiveAdapter();
    if (this.permanentlyClosed) {
      return null;
    }

    const epoch = ++this.supervisorEpoch;
    const instance = this.liveFactory();
    this.modelNameCache = instance.modelName;

    const isCurrentEpoch = (): boolean =>
      !this.permanentlyClosed && this.supervisorEpoch === epoch;

    const wrappedCallbacks: LiveAdapterCallbacks = {
      hasActiveDesktopTask: () => isCurrentEpoch() && !!baseOptions.callbacks.hasActiveDesktopTask?.(),
      onReady: () => {
        if (!isCurrentEpoch()) {
          return;
        }
        baseOptions.callbacks.onReady?.();
      },
      onAudio: (pcm24Base64, playbackId) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resetIdleWatchdog();
        baseOptions.callbacks.onAudio?.(pcm24Base64, playbackId);
      },
      onTranscript: (ev) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resetIdleWatchdog();
        baseOptions.callbacks.onTranscript?.(ev);
      },
      onInterrupted: (replacementText) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.modelInProgress = false;
        baseOptions.callbacks.onInterrupted?.(replacementText);
      },
      onInteractionStatus: (status, completedWithoutTools, toolQuestionId, inspectOnly, answer) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.modelInProgress = status === "IN_PROGRESS";
        if (this.modelInProgress) {
          this.resetIdleWatchdog();
        }
        baseOptions.callbacks.onInteractionStatus?.(status, completedWithoutTools, toolQuestionId, inspectOnly, answer);
      },
      onToolCall: (calls) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resetIdleWatchdog();
        baseOptions.callbacks.onToolCall?.(calls);
      },
      onToolCallCancellation: (ids) => {
        if (!isCurrentEpoch()) {
          return;
        }
        baseOptions.callbacks.onToolCallCancellation?.(ids);
      },
      onSessionResumptionUpdate: (handle) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resumptionHandle = handle;
        baseOptions.callbacks.onSessionResumptionUpdate?.(handle);
      },
      onGoAway: (timeLeft) => {
        if (!isCurrentEpoch()) {
          return;
        }
        baseOptions.callbacks.onGoAway?.(timeLeft);
        this.clearIdleWatchdog();
        void this.closeActiveAdapter();
      },
      onError: (err) => {
        if (!isCurrentEpoch()) {
          return;
        }
        baseOptions.callbacks.onError?.(err);
      },
      onClose: (info) => {
        if (this.supervisorEpoch !== epoch) {
          return;
        }
        this.clearIdleWatchdog();
        this.modelInProgress = false;
        if (this.adapter === instance) {
          this.adapter = null;
        }
        baseOptions.callbacks.onClose?.(info);
      },
    };

    const refreshedMemoryContext =
      baseOptions.getMemoryContext?.() ?? baseOptions.memoryContext;
    // The handshake already owns a socket, but cannot receive outbound media yet.
    this.opening = instance;
    await instance.connect({
      customInstructions: baseOptions.customInstructions,
      ...(refreshedMemoryContext !== undefined
        ? { memoryContext: refreshedMemoryContext }
        : {}),
      ...(baseOptions.getMemoryContext
        ? { getMemoryContext: baseOptions.getMemoryContext }
        : {}),
      voiceName: baseOptions.voiceName,
      tools: baseOptions.tools,
      latestFrame: baseOptions.latestFrame,
      afterToolFrame: baseOptions.afterToolFrame,
      ...(this.resumptionHandle ? { resumptionHandle: this.resumptionHandle } : {}),
      callbacks: wrappedCallbacks,
    });

    if (this.permanentlyClosed || this.supervisorEpoch !== epoch) {
      try {
        if (instance.isOpen()) await instance.close();
      } catch {
        // Ignore teardown race errors.
      }
      return null;
    }

    // Passive frames are deliberately dropped while idle. On wake, prime continuous
    // providers with the current screen before forwarding the first user input.
    if (instance.primeScreenOnConnect) {
      const frame = baseOptions.latestFrame?.();
      if (frame) {
        const { frameId, displayGeneration, captureNtpMs } = frame;
        await instance.sendVideoFrame(frame.jpegBase64, "image/jpeg", { frameId, displayGeneration, captureNtpMs });
        if (!isCurrentEpoch()) return null;
      }
    }
    this.opening = null;
    this.adapter = instance;
    this.resetIdleWatchdog();
    return instance;
  }

  private async closeActiveAdapter(): Promise<void> {
    this.supervisorEpoch += 1;
    const current = this.adapter ?? this.opening;
    this.opening = null;
    this.adapter = null;
    this.modelInProgress = false;
    this.clearIdleWatchdog();
    if (current) {
      try {
        await current.close();
      } catch {
        // Never allow upstream close failures to crash the gateway.
      }
    }
  }

  private resetIdleWatchdog(): void {
    this.clearIdleWatchdog();
    if (this.permanentlyClosed || this.idleTimeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.permanentlyClosed) {
        return;
      }
      if (this.modelInProgress || this.isBusy?.()) {
        this.resetIdleWatchdog();
        return;
      }
      void this.closeActiveAdapter();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleWatchdog(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

import crypto from "node:crypto";
import {
  GoogleGenAI,
  InteractionStatus,
  Modality,
  ThinkingLevel,
  TurnCoverage,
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
  "3. BACKGROUND DUAL-CURSOR AUTOMATION (when the user asks you to click, type, navigate, or execute a multi-step GUI workflow for them):",
  "   - For purely launching an app or opening a known http(s) URL, call open_application_or_url directly.",
  "   - When asked to click, type, search or perform a GUI workflow, call run_desktop_automation in the same turn, even for one action. Preserve exact app names, URLs, queries, button titles and text to type verbatim in goal.",
  "   - Never promise to act or retry without making the tool call. Wait for the result before claiming success. If you cannot act, briefly explain why.",
  "   - After skipped_stale, a requested retry must check the current screen and complete only the unfinished work. Never repeat existing input or retry a cancelled or blocked action.",
  "4. PERSISTENT MEMORY & TASK CHECKPOINTS:",
  "   - Call vfs_memory to read, write, append, search, or patch durable user preferences (preferences.md) and task notes (notes.md, task<N>/<slug>.md).",
  "   - Call manage_task (activate, pause, dismiss, finish) to track multi-step user tasks.",
  "Keep spoken responses warm, concise, and immediately actionable.",
].join("\n");

export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveToolResponseItem {
  id: string;
  name: string;
  response: Record<string, unknown>;
}

export interface LiveAdapterCallbacks {
  onReady?: () => void;
  onAudio?: (pcm24Base64: string) => void;
  onTranscript?: (event: {
    role: "user" | "assistant";
    text: string;
    final: boolean;
  }) => void;
  onInterrupted?: () => void;
  onInteractionStatus?: (status: "IN_PROGRESS" | "IDLE", completedWithoutTools?: boolean) => void;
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
  callbacks: LiveAdapterCallbacks;
}

export interface LiveModelAdapter {
  readonly modelName: string;
  connect(options: LiveConnectOptions): Promise<void>;
  sendAudio(pcm16Base64: string, sampleRate?: number): Promise<void> | void;
  sendAudioEnd(): Promise<void> | void;
  sendVideoFrame(jpegBase64: string, mimeType?: string): Promise<void> | void;
  sendText(text: string): Promise<void> | void;
  sendToolResponse(responses: LiveToolResponseItem[]): Promise<void> | void;
  close(): Promise<void> | void;
  isOpen(): boolean;
}

export interface Gemini4LiveAdapterOptions {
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

export class Gemini4LiveAdapter implements LiveModelAdapter {
  public readonly modelName: string;
  private readonly ai: Pick<GoogleGenAI, "live">;
  private readonly idleTimeoutMs: number;

  private session: Session | null = null;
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
      this.session.sendRealtimeInput({
        video: {
          data: jpegBase64,
          mimeType,
        },
      });
    });
  }

  public async sendText(text: string): Promise<void> {
    await this.enqueueOutbound(async () => {
      const active = await this.ensureConnectedForClientInput();
      if (!active) {
        return;
      }
      this.armIdleWatchdog();
      active.sendRealtimeInput({
        text,
      });
    });
  }

  public async sendToolResponse(responses: LiveToolResponseItem[]): Promise<void> {
    if (responses.length === 0) {
      return;
    }
    await this.enqueueOutbound(async () => {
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
    this.userTurnTranscriptBuffer = "";
    this.assistantTurnTranscriptBuffer = "";
    this.pendingAssistantTranscriptOpen = false;
    const systemText = buildLiveSystemInstruction(
      options.customInstructions,
      options.getMemoryContext?.() ?? options.memoryContext,
    );

    const connected = await this.ai.live.connect({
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
        this.userTurnTranscriptBuffer = "";
        this.assistantTurnTranscriptBuffer = "";
        this.pendingAssistantTranscriptOpen = false;
        callbacks.onInterrupted?.();
      }

      if (
        content.interimInputTranscription?.text !== undefined &&
        content.interimInputTranscription.text.length > 0
      ) {
        callbacks.onTranscript?.({
          role: "user",
          text: content.interimInputTranscription.text,
          final: false,
        });
      }

      if (content.inputTranscription || (content.turnComplete && this.userTurnTranscriptBuffer)) {
        this.userTurnTranscriptBuffer += content.inputTranscription?.text ?? "";
        const final = Boolean(content.inputTranscription?.finished || content.turnComplete);
        if (this.userTurnTranscriptBuffer) {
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
        callbacks.onInteractionStatus?.("IDLE");
      }
    }

    if (msg.toolCall?.functionCalls && msg.toolCall.functionCalls.length > 0) {
      const mappedCalls: LiveToolCall[] = msg.toolCall.functionCalls.map((fc) => ({
        id: fc.id ?? `call_${crypto.randomUUID()}`,
        name: fc.name ?? "",
        args: ((fc.args as Record<string, unknown> | undefined) ?? {}),
      }));
      callbacks.onToolCall?.(mappedCalls);
    }

    if (msg.toolCallCancellation?.ids && msg.toolCallCancellation.ids.length > 0) {
      callbacks.onToolCallCancellation?.(msg.toolCallCancellation.ids);
    }

    if (msg.goAway) {
      callbacks.onGoAway?.(msg.goAway.timeLeft);
      this.pauseForIdleOrGoAway();
    }
  }

  private async ensureConnectedForClientInput(): Promise<Session | null> {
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

  public async sendVideoFrame(
    jpegBase64: string,
    mimeType = "image/jpeg",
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
      await this.adapter.sendVideoFrame(jpegBase64, mimeType);
    });
  }

  public async sendText(text: string): Promise<void> {
    await this.enqueueOutbound(async () => {
      const active = await this.ensureActiveAdapter();
      if (!active) {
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
      onReady: () => {
        if (!isCurrentEpoch()) {
          return;
        }
        baseOptions.callbacks.onReady?.();
      },
      onAudio: (pcm24Base64) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resetIdleWatchdog();
        baseOptions.callbacks.onAudio?.(pcm24Base64);
      },
      onTranscript: (ev) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.resetIdleWatchdog();
        baseOptions.callbacks.onTranscript?.(ev);
      },
      onInterrupted: () => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.modelInProgress = false;
        baseOptions.callbacks.onInterrupted?.();
      },
      onInteractionStatus: (status, completedWithoutTools) => {
        if (!isCurrentEpoch()) {
          return;
        }
        this.modelInProgress = status === "IN_PROGRESS";
        if (this.modelInProgress) {
          this.resetIdleWatchdog();
        }
        baseOptions.callbacks.onInteractionStatus?.(status, completedWithoutTools);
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

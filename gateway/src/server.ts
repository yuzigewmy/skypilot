import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  CuaRunner,
  Gemini4HydrogenCuaAdapter,
  isHighRiskIntent,
  unverifiedAction,
  pressesEnter,
  requestedReference,
  type ConfirmDecisionOutcome,
  type CuaAbortReason,
  type CuaModelAdapter,
  type CuaRunOutcome,
  type DesktopTaskProgress,
  type TaskReceipt,
  type UserReference,
} from "./cua-runner.js";
import { createDocumentWork, reviseDocumentWork } from "./document-work.js";
import { SemanticResolver } from "./ax-resolver.js";
import { CausalFrameFence, type RecordedFrame } from "./frame-fence.js";
import { executionStepLimit, planRequest, taskWaitMs, requiresGoalVerification, type RequestPlan } from "./goal-progress.js";
import { checkpointEffect, checkpointTitle, progressCounts, projectCheckpoint, type Checkpoint } from "./task-checkpoint.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { ExecutionTiming, operationOutcome, type CommandTiming, type RouteKind } from "./execution-timing.js";
import {
  InstantRouter,
  classifyTaskInterjection,
  classifyTaskChange,
  taskChangeGoal,
  extractCompletedLeadingClause,
  extractTargetLabelHint,
  correction,
  isAbortOrCorrectionSpeech,
  isPauseRequest,
  isBareContinuation,
  isContinuationSpeech,
  isDesktopActionRequest,
  isDocumentRequest,
  isFieldEntryRequest,
  forbidsSubmission,
  isFillWithoutEnter,
  isGuidanceOnly,
  quotedText,
  type InstantAction,
} from "./instant-router.js";
import { parseRoutineCommand } from "./saved-routines.js";
import { localizedApplications, supportsAuthorizeOpen } from "./macos-open.js";
import {
  Gemini4LiveAdapter,
  LiveSessionSupervisor,
  documentDeliverable,
  SKYPILOT_DEFAULT_IDLE_WATCHDOG_MS,
  type LiveFrameBasis,
  type LiveModelAdapter,
  type LiveToolCall,
} from "./live-session.js";
import {
  DEFAULT_ALIYUN_CUA_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_CUA_MODEL,
  Gpt62SolCuaAdapter,
} from "./openai-cua.js";
import {
  DEFAULT_ALIYUN_BASE_URL,
  DEFAULT_ALIYUN_LIVE_MODEL,
  QwenOmniLiveAdapter,
} from "./qwen-omni-live.js";
import {
  ClientEnvelopeSchema,
  isFenceExemptAction,
  isMutatingAction,
  type ClientEnvelope,
  type CommandDispatch,
  type CommandResultEnvelope,
  type DesktopAction,
  type InteractionStatus,
  type NormalizedPoint,
  type ServerEnvelope,
  type SessionStartEnvelope,
  type TaskView,
  type TaskControl,
  type PendingTask,
} from "./protocol.js";
import {
  TaskCheckpointStore,
  type ManageTaskAction,
  executeManageTaskToolCall,
  executeVfsMemoryToolCall,
} from "./task-store.js";
import { annotationTargetDescription, isAuxiliaryLiveTool, LIVE_COPILOT_TOOLS, mapLiveToolCallToDesktopActions } from "./tools.js";

export const SKYPILOT_DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

interface GatewaySessionModels {
  liveFactory: () => LiveModelAdapter;
  cuaFactory: () => CuaModelAdapter;
}

export interface GatewayServerOptions {
  onOperation?: (event: {
    requestId?: number; runId?: number; round?: number;
    taskId?: number; basisFrameId?: number; dispatchFrameId?: number; evidence?: string;
    activeMs?: number; requests?: number; retries?: number;
    stage: string; turn: number; source?: string; tool?: string; action?: string;
    status?: string; reason?: string; step?: number; target?: string; bodyFocused?: boolean;
  }) => void;
  readonly execution?: ExecutionPolicy;
  port: number;
  host?: string;
  managed?: {
    token: string;
    assertCurrent(): void;
    assertActive?(): void;
    snapshot?(): GatewaySessionModels | undefined;
  };
  apiKey?: string;
  dbPath?: string;
  taskStore?: TaskCheckpointStore;
  liveFactory?: () => LiveModelAdapter;
  cuaAdapter?: CuaModelAdapter;
  cuaFactory?: () => CuaModelAdapter;
  idleTimeoutMs?: number;
  liveFrameMinIntervalMs?: number;
  cuaFreshFrameTimeoutMs?: number;
  cuaPostActionFrameWaitMs?: number;
  confirmTimeoutMs?: number;
  commandTimeoutMs?: number;
  maxPayloadBytes?: number;
}

export interface GatewayServerHandle {
  server: http.Server;
  ready: Promise<number>;
  close: () => Promise<void>;
}

function isManagedSessionCurrent(managed: NonNullable<GatewayServerOptions["managed"]>, full = true): boolean {
  try {
    if (full || !managed.assertActive) managed.assertCurrent();
    else managed.assertActive();
    return true;
  } catch {
    return false;
  }
}

export type LiveProviderKind = "aliyun" | "gemini";
export type CuaProviderKind = "aliyun" | "openai" | "gemini";

export interface ResolvedLiveProvider {
  provider: LiveProviderKind;
  apiKey: string;
  modelName: string;
  missingKeyMessage: string;
}

export interface ResolvedCuaProvider {
  provider: CuaProviderKind;
  apiKey: string;
  baseUrl?: string;
  modelName: string;
}

export function resolveLiveProvider(
  env: NodeJS.ProcessEnv = process.env,
  explicitApiKey?: string,
): ResolvedLiveProvider {
  const rawMode = (env.SKYPILOT_LIVE_PROVIDER ?? "auto").trim().toLowerCase();
  const aliyunKey = (
    env.ALIYUN_API_KEY ??
    env.DASHSCOPE_API_KEY ??
    ""
  ).trim();
  const geminiKey = (
    explicitApiKey ??
    env.GEMINI_API_KEY ??
    env.GOOGLE_API_KEY ??
    ""
  ).trim();
  const aliyunModel =
    env.ALIYUN_LIVE_MODEL?.trim() || DEFAULT_ALIYUN_LIVE_MODEL;
  const geminiModel = env.GEMINI_LIVE_MODEL?.trim() || "gemini-4-live";

  if (rawMode === "aliyun" || rawMode === "qwen" || rawMode === "bailian") {
    return {
      provider: "aliyun",
      apiKey: aliyunKey,
      modelName: aliyunModel,
      missingKeyMessage: "ALIYUN_API_KEY environment variable is not set.",
    };
  }

  if (rawMode === "gemini" || (explicitApiKey && explicitApiKey.trim().length > 0)) {
    return {
      provider: "gemini",
      apiKey: geminiKey,
      modelName: geminiModel,
      missingKeyMessage: "GEMINI_API_KEY environment variable is not set.",
    };
  }

  if (aliyunKey.length > 0) {
    return {
      provider: "aliyun",
      apiKey: aliyunKey,
      modelName: aliyunModel,
      missingKeyMessage: "ALIYUN_API_KEY environment variable is not set.",
    };
  }

  return {
    provider: "gemini",
    apiKey: geminiKey,
    modelName: geminiModel,
    missingKeyMessage: "GEMINI_API_KEY environment variable is not set.",
  };
}

export function resolveCuaProvider(
  env: NodeJS.ProcessEnv = process.env,
  explicitApiKey?: string,
): ResolvedCuaProvider {
  const rawMode = (env.SKYPILOT_CUA_PROVIDER ?? "auto").trim().toLowerCase();
  const aliyunKey = (
    env.ALIYUN_API_KEY ??
    env.DASHSCOPE_API_KEY ??
    ""
  ).trim();
  const aliyunBaseUrl =
    env.ALIYUN_BASE_URL?.trim() || DEFAULT_ALIYUN_BASE_URL;
  const aliyunModel =
    env.ALIYUN_CUA_MODEL?.trim() || DEFAULT_ALIYUN_CUA_MODEL;

  const openaiKey = (env.OPENAI_API_KEY ?? "").trim();
  const openaiBaseUrl =
    env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL;
  const openaiModel =
    env.OPENAI_CUA_MODEL?.trim() || DEFAULT_OPENAI_CUA_MODEL;

  const geminiKey = (
    explicitApiKey ??
    env.GEMINI_API_KEY ??
    env.GOOGLE_API_KEY ??
    ""
  ).trim();
  const geminiModel = env.GEMINI_CUA_MODEL?.trim() || "gemini-4-hydrogen";

  if (rawMode === "aliyun" || rawMode === "qwen" || rawMode === "bailian") {
    return {
      provider: "aliyun",
      apiKey: aliyunKey,
      baseUrl: aliyunBaseUrl,
      modelName: aliyunModel,
    };
  }

  if (rawMode === "openai" || rawMode === "gpt" || rawMode === "yyds") {
    return {
      provider: "openai",
      apiKey: openaiKey,
      baseUrl: openaiBaseUrl,
      modelName: openaiModel,
    };
  }

  if (rawMode === "gemini" || (explicitApiKey && explicitApiKey.trim().length > 0)) {
    return {
      provider: "gemini",
      apiKey: geminiKey,
      modelName: geminiModel,
    };
  }

  if (aliyunKey.length > 0 && openaiKey.length === 0) {
    return {
      provider: "aliyun",
      apiKey: aliyunKey,
      baseUrl: aliyunBaseUrl,
      modelName: aliyunModel,
    };
  }

  if (openaiKey.length > 0) {
    return {
      provider: "openai",
      apiKey: openaiKey,
      baseUrl: openaiBaseUrl,
      modelName: openaiModel,
    };
  }

  return {
    provider: "gemini",
    apiKey: geminiKey,
    modelName: geminiModel,
  };
}

const LOOPBACK_HOST_HEADER_NAMES = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

function extractHostHeaderHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) {
      return "";
    }
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) {
      return "";
    }
    return trimmed.slice(0, closeIdx + 1);
  }
  if (trimmed === "::1") {
    return "::1";
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx < 0) {
    return trimmed;
  }
  const rest = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(rest)) {
    return "";
  }
  return trimmed.slice(0, colonIdx);
}

export function isTrustedLocalNonBrowserRequest(
  req: http.IncomingMessage,
): boolean {
  const remoteAddr = req.socket.remoteAddress ?? "";
  const isLoopback =
    remoteAddr === "127.0.0.1" ||
    remoteAddr === "::1" ||
    remoteAddr === "::ffff:127.0.0.1";
  if (!isLoopback) {
    return false;
  }

  if (req.headers.origin !== undefined) {
    return false;
  }

  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite !== undefined) {
    if (Array.isArray(secFetchSite)) {
      if (secFetchSite.some((v) => v.trim().toLowerCase() !== "none")) {
        return false;
      }
    } else if (secFetchSite.trim().toLowerCase() !== "none") {
      return false;
    }
  }

  if (req.headers.host !== undefined) {
    const hostname = extractHostHeaderHostname(req.headers.host);
    if (!LOOPBACK_HOST_HEADER_NAMES.has(hostname)) {
      return false;
    }
  }

  return true;
}

function isTrustedManagedRequest(req: http.IncomingMessage): boolean {
  return isTrustedLocalNonBrowserRequest(req) &&
    req.headersDistinct.host?.length === 1 &&
    req.headers.host === `127.0.0.1:${req.socket.localPort}`;
}

export function safeParsePathname(rawUrl: string | undefined): string | null {
  if (rawUrl === undefined) {
    return "/";
  }
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    if (parsed.origin !== "http://127.0.0.1") {
      return null;
    }
    return parsed.pathname;
  } catch {
    return null;
  }
}

interface PendingCommandEntry {
  onUncertainEffect?: () => void;
  onTiming?: CommandTiming;
  commandId: string;
  preview?: "begin" | "ready" | "cancelled";
  basisFrameId: number;
  basisCaptureNtpMs: number;
  displayGeneration: number;
  action: DesktopAction;
  intent?: string;
  userConfirmed?: boolean;
  resolve: (result: CommandResultEnvelope) => void;
  timer: NodeJS.Timeout;
}

interface PendingConfirmEntry {
  confirmId: string;
  commandId: string;
  basisFrameId: number;
  basisCaptureNtpMs: number;
  displayGeneration: number;
  action: DesktopAction;
  intent?: string;
  resolve: (outcome: ConfirmDecisionOutcome) => void;
  timer: NodeJS.Timeout;
}

interface ActiveToolCallEntry {
  inputTurn: number;
  desktopTask?: LiveTurn;
  gesture?: boolean;
  timing?: ExecutionTiming;
  controller: AbortController;
  cancelledByServer: boolean;
}

type InstantResult = Awaited<ReturnType<CuaRunner["openApplicationOrUrl"]>>;
type FieldRequest = { text: string; check?: AbortController; waitingForTools?: boolean };
type TurnReference = { kind: UserReference; ended?: boolean };
type LiveTurn = {
  inputTurn: number;
  key: string;
  goal: string;
  reference?: TurnReference;
  toolFirst: boolean;
  interimGuidance?: boolean;
  joinedInput?: number;
  recoveredInput?: number;
  runId?: number;
  view?: TaskView;
  rounds?: number;
  repliedInput?: number;
  ended?: boolean;
  browser?: string;
  leadingKey?: string;
  hasDependentTool?: boolean;
  result?: Promise<InstantResult>;
  waitNotice?: Promise<void>;
  waitState?: "waiting" | "resumed" | "disconnected";
  lastSteering?: string;
  pausing?: { resumeInput?: number };
  resumeDependent?: (resume: boolean) => void;
  controller?: AbortController;
  openedApp?: string;
  progress?: DesktopTaskProgress;
  checkpoint?: Checkpoint;
  checkpointStatus?: "active" | "paused" | "ended";
  checkpointFailed?: boolean;
  restarting?: boolean;
  earlyReceipt?: TaskReceipt;
  finishOpen?: (receipt?: TaskReceipt, phase?: TaskView["phase"], reason?: TaskView["reason"]) => void;
  toolQuestionId?: string;
};

function taskActivity(goal: string): TaskView["activity"] {
  const action = goal.replace(quotedText, "");
  if (/整理|归类|分组|排序|批量|organize|sort|group\b/iu.test(action)) return "organize";
  if (/搜索|查找|查询|\b(?:search|find)\b/iu.test(action)) return "search";
  if (/输入|填写?|键入|写入|编辑|文档|\b(?:edit|write|type|fill)\b/iu.test(action)) return "edit";
  if (/发送|提交|发布|\b(?:send|submit|publish)\b/iu.test(action) && !forbidsSubmission(action)) return "submit";
  if (/读取|阅读|查看|\b(?:read|view)\b/iu.test(action)) return "read";
  if (/打开|启动|\b(?:open|launch)\b/iu.test(action)) return "open";
  return "other";
}

function taskSnapshot(turn: LiveTurn, runId: number, phase: TaskView["phase"], reason?: TaskView["reason"]): TaskView {
  const progress = turn.progress;
  const taskId = turn.checkpoint?.taskId;
  const saved = turn.restarting || turn.checkpointFailed ? turn.checkpoint : undefined;
  const { verified, total } = saved ? { verified: saved.verified.length, total: saved.goal.total }
    : progressCounts(progress ?? { goal: turn.goal });
  const previous = turn.view?.runId === runId ? turn.view : undefined;
  const activity = progress?.work ? "edit" : saved?.activity ?? previous?.activity ?? taskActivity(turn.goal);
  if (previous?.phase === phase && previous.taskId === taskId && previous.reason === reason && previous.activity === activity &&
      previous.verified === verified && previous.total === total) return previous;
  return turn.view = { runId, taskId, revision: (previous?.revision ?? 0) + 1, phase, activity, verified, total, reason };
}

const ambiguousStepLimit = /(?:(?:最多|至多|不超过)\s*(?:执行|操作|进行)?\s*[\d一二两三四五六七八九十]+|\b(?:at most|no more than|up to)\s+\d+)\s*[。.!！]?$/iu;

function applyProvisionalStepLimit(turn: LiveTurn, text: string, hint?: number) {
  const progress: DesktopTaskProgress = turn.progress ??= { goal: turn.goal };
  const limits = [progress.stepLimit, hint, executionStepLimit(turn.goal), executionStepLimit(text)]
    .filter(limit => limit !== undefined);
  if (limits.length) {
    progress.stepLimit = Math.min(...limits);
    turn.joinedInput = turn.inputTurn;
  }
}

function remainingSteps(limit: number | undefined, used: number) {
  return limit === undefined ? undefined : Math.max(1, Math.min(50, Math.round(limit))) - used;
}

function documentRoute(request?: string, call?: LiveToolCall) {
  const delivery = call && documentDeliverable(call);
  if (delivery) return { delivery, basis: "deliverable" };
  const goal = call?.args.goal;
  const basis = request && isDocumentRequest(request) ? "request"
    : typeof goal === "string" && isDocumentRequest(goal) ? "goal" : undefined;
  if (!basis) return;
  // These are instructions only. Document identity still comes from inspecting the actual windows.
  return { basis, delivery: {
    source: basis === "goal" ? String(goal) : "Source material specified in the request",
    destination: "New document specified in the request",
  } };
}

function executionStatus({ status, receipt, executed }: { status: string; receipt?: TaskReceipt; executed?: boolean }) {
  if (status !== "ok") return status;
  if (receipt?.kind === "paused") return "paused";
  return executed === false ? "not_executed" : status;
}

async function desktopToolResponse(pending: Promise<InstantResult & Pick<CuaRunOutcome, "executed" | "evidence">>, turn?: LiveTurn) {
  const result = await (turn?.waitNotice ? Promise.race([pending, turn.waitNotice]) : pending);
  if (!result) return { status: "waiting" };
  const { receipt, searchStopped, executed, evidence, ...response } = result;
  return { ...response, status: executionStatus({ status: response.status, receipt, executed }) };
}

function openReceipt(result: InstantResult): TaskReceipt {
  return result.receipt ?? (result.status === "ok"
    ? { kind: "info", text: "已请求打开页面" }
    : { kind: "error", text: "未能打开" });
}

function desktopReceipt(outcome: CuaRunOutcome, progress: DesktopTaskProgress): TaskReceipt | undefined {
  if (progress.paused === "uncertain") return outcome.reason === "submission_failed"
    ? { kind: "error", text: outcome.summary } : { kind: "info", text: unverifiedAction };
  if (progress.paused) return outcome.receipt ?? { kind: "paused", text: "已暂停" };
  if (outcome.receipt?.kind === "paused") return { kind: "error", text: outcome.receipt.text };
  if (outcome.receipt) return outcome.receipt;
  if (!progress.lastCommand && !isDesktopActionRequest(progress.goal)) return;
  if (outcome.status === "cancelled_by_user") return { kind: "info", text: "已停止" };
  if (outcome.status !== "ok") return { kind: "error", text: "操作未完成" };
  if (isFieldEntryRequest(progress.goal)) return { kind: "info", text: "未执行桌面操作" };
}

class GatewaySessionConnection {
  private readonly execution?: ExecutionPolicy;
  private readonly ws: WebSocket;
  private readonly onOperation?: GatewayServerOptions["onOperation"];
  private readonly managed?: GatewayServerOptions["managed"];
  private readonly supervisor: LiveSessionSupervisor;
  private readonly createCuaAdapter: () => CuaModelAdapter;
  private readonly taskStore: TaskCheckpointStore;
  private cuaAdapter: CuaModelAdapter | null = null;
  private readonly fence = new CausalFrameFence();
  private lastAction?: { frameId: number; completedAtNtpMs: number };
  private readonly liveFrameChecks = new Set<() => void>();
  private readonly instantRouter = new InstantRouter();
  private liveTurn?: LiveTurn;
  private readonly pendingTurns = new Map<number, LiveTurn>();
  private queueOrder = 0;
  private inputWhileWorking?: "answer" | "control" | "retiredAnswer";
  private earlyClauseTurn?: LiveTurn;
  private interimText?: string;
  private interimReference?: TurnReference;
  private interimAborted = false;
  private inputTurn = 0;
  private inputId?: string;
  private runSequence = 0;
  private singleWindow?: boolean;
  private readonly executionContext = new AsyncLocalStorage<{ requestId: number; runId: number; round: number; taskId?: number }>();
  private speechPending = false;
  private inputPlan?: RequestPlan;
  private pendingAnswer?: { text: string; late?: boolean };
  private takeoverTurn?: number;
  private automationTurn = 0;
  private inspectedTurn?: number;
  private readonly completedAuxiliary = new Set<string>();
  private inputTaskId?: number;
  private speechInvalidated = false;
  private interruptedTurn?: Pick<LiveTurn, "key" | "goal" | "toolFirst">;
  private liveInputHeld = false;
  private liveRelease?: Promise<CommandResultEnvelope>;
  private fieldRequest?: FieldRequest;
  private actionRequest?: FieldRequest & { clarify?: boolean };
  private pendingContinuationSteering?: LiveTurn;
  private activeAutomationPromise: Promise<CuaRunOutcome> | null = null;
  private speculativeHoverController?: AbortController;
  private axSpeculativeInspectFrameId?: number;
  private lastSpeculativeHoverKey?: string;
  private firstFrameWait?: AbortController;
  private cuaRunner: CuaRunner | null = null;
  private readonly liveFrameMinIntervalMs: number;
  private readonly commandTimeoutMs: number;
  private readonly cuaFreshFrameTimeoutMs?: number;
  private readonly cuaPostActionFrameWaitMs?: number;
  private readonly confirmTimeoutMs?: number;
  private readonly requireGeminiApiKey: boolean;
  private readonly configuredApiKey?: string;

  private readonly pendingCommands = new Map<string, PendingCommandEntry>();
  private readonly pendingConfirms = new Map<string, PendingConfirmEntry>();
  private readonly activeToolCalls = new Map<string, ActiveToolCallEntry>();

  private started = false;
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private lastLiveFrameSentAtMs = -Infinity;
  private lastLiveStatus: InteractionStatus = "IDLE";
  private activeAutomationToken: symbol | null = null;
  private activeAutomationGoal: string | undefined;
  private readonly recentTrace: Array<Record<string, unknown>> = [];

  public constructor(params: {
    readonly execution?: ExecutionPolicy;
    ws: WebSocket;
    managed?: GatewayServerOptions["managed"];
    onOperation?: GatewayServerOptions["onOperation"];
    taskStore: TaskCheckpointStore;
    liveFactory: () => LiveModelAdapter;
    cuaFactory: () => CuaModelAdapter;
    requireGeminiApiKey: boolean;
    configuredApiKey?: string;
    idleTimeoutMs: number;
    liveFrameMinIntervalMs: number;
    cuaFreshFrameTimeoutMs?: number;
    cuaPostActionFrameWaitMs?: number;
    confirmTimeoutMs?: number;
    commandTimeoutMs: number;
  }) {
    this.execution = params.execution && { ...params.execution };
    this.ws = params.ws;
    this.managed = params.managed;
    const record = params.onOperation;
    this.onOperation = record && (event => record({ requestId: event.turn, ...event }));
    this.taskStore = params.taskStore;
    this.createCuaAdapter = params.cuaFactory;
    this.requireGeminiApiKey = params.requireGeminiApiKey;
    this.configuredApiKey = params.configuredApiKey;
    this.liveFrameMinIntervalMs = params.liveFrameMinIntervalMs;
    this.commandTimeoutMs = params.commandTimeoutMs;
    this.cuaFreshFrameTimeoutMs = params.cuaFreshFrameTimeoutMs;
    this.cuaPostActionFrameWaitMs = params.cuaPostActionFrameWaitMs;
    this.confirmTimeoutMs = params.confirmTimeoutMs;

    this.supervisor = new LiveSessionSupervisor({
      liveFactory: params.liveFactory,
      idleTimeoutMs: params.idleTimeoutMs,
      isBusy: () =>
        this.activeToolCalls.size > 0 || this.activeAutomationToken !== null,
    });
  }

  private ensureCuaRunner(): { adapter: CuaModelAdapter; runner: CuaRunner } {
    if (!this.cuaAdapter) {
      this.cuaAdapter = this.createCuaAdapter();
    }
    if (!this.cuaRunner) {
      this.cuaRunner = new CuaRunner({
        execution: this.execution,
        confirmActions: !this.managed,
        adapter: this.cuaAdapter,
        fence: this.fence,
        taskStore: this.taskStore,
        freshFrameTimeoutMs: this.cuaFreshFrameTimeoutMs,
        postActionFrameWaitMs: this.cuaPostActionFrameWaitMs,
        confirmTimeoutMs: this.confirmTimeoutMs,
        commandTimeoutMs: this.commandTimeoutMs,
        autoInspectOnStart: this.requireGeminiApiKey || this.managed !== undefined,
        callbacks: {
          isActive: () => this.isActive(true),
          applicationOpened: event => this.sendEnvelope(event),
          updatePreview: (commandId, op, action, userConfirmed) => {
            const pending = this.pendingCommands.get(commandId);
            if (!pending || pending.preview === "cancelled") return;
            if (op === "ready") pending.preview = op;
            this.sendEnvelope({
              type: "command.dispatch", commandId, op, action, userConfirmed,
              basisFrameId: pending.basisFrameId, basisCaptureNtpMs: pending.basisCaptureNtpMs,
              displayGeneration: pending.displayGeneration, intent: pending.intent,
            });
          },
          dispatchAndAwaitResult: async ({
            onTiming,
            onUncertainEffect,
            discardLocal,
            preview,
            basisFrame,
            action,
            intent,
            userConfirmed,
            requiredBundleId,
            targetMode,
            documentCheck,
            onDispatched,
            signal,
          }) =>
            await this.dispatchActionAndAwaitResult({
              onTiming,
              onUncertainEffect,
              discardLocal,
              preview,
              basisFrameId: basisFrame.frameId,
              basisCaptureNtpMs: basisFrame.captureNtpMs,
              displayGeneration: basisFrame.displayGeneration,
              action,
              intent,
              userConfirmed,
              requiredBundleId,
              targetMode,
              documentCheck,
              onDispatched,
              signal,
            }),
          dispatchConfirmAndAwaitDecision: async ({
            basisFrame,
            confirmId,
            point,
            title,
            timeoutMs,
            signal,
          }) =>
            await this.dispatchConfirmAndAwaitDecision({
              basisFrame,
              confirmId,
              point,
              title,
              timeoutMs,
              signal,
            }),
        },
      });
    }
    return { adapter: this.cuaAdapter, runner: this.cuaRunner };
  }

  public attach(): void {
    this.ws.on("message", (rawData) => {
      void this.handleRawMessage(rawData);
    });
    this.ws.on("close", () => {
      void this.teardown();
    });
    this.ws.on("error", () => {
      void this.teardown();
    });
  }

  public async teardown(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.liveTurn) this.checkpointTurn(this.liveTurn, "pause");
    for (const check of this.liveFrameChecks) check();
    this.firstFrameWait?.abort();
    this.liveTurn?.controller?.abort();
    this.liveTurn?.resumeDependent?.(false);
    this.speculativeHoverController?.abort();
    this.earlyClauseTurn?.controller?.abort();
    this.actionRequest?.check?.abort("teardown");
    this.fieldRequest?.check?.abort("teardown");

    for (const [, toolEntry] of this.activeToolCalls) {
      toolEntry.controller.abort("teardown" satisfies CuaAbortReason);
    }
    this.activeToolCalls.clear();

    this.cuaRunner?.abortActive("teardown");

    for (const [, entry] of this.pendingConfirms) {
      clearTimeout(entry.timer);
      entry.resolve("rejected");
    }
    this.pendingConfirms.clear();

    for (const [commandId, entry] of this.pendingCommands) {
      clearTimeout(entry.timer);
      entry.onTiming?.("effectUnknown", "cancelled_by_user");
      entry.onUncertainEffect?.();
      entry.resolve({
        type: "command.result",
        commandId,
        status: "cancelled_by_user",
        detail: "Session closed",
      });
    }
    this.pendingCommands.clear();

    await this.supervisor.close();
  }

  private startTiming(stage: "textAccepted" | "transcriptFinal" | "liveTool", route: RouteKind = "live") {
    if (!this.execution?.timing) return;
    const timing = new ExecutionTiming(this.execution.timing, route);
    timing.mark(stage);
    return timing;
  }

  private beginInput(source: "text" | "speech", inputId?: string): void {
    this.inputTurn++;
    this.inputId = inputId;
    this.completedAuxiliary.clear();
    this.inputTaskId = undefined;
    this.inputWhileWorking = undefined;
    if (!this.pendingAnswer?.late || source === "text") this.pendingAnswer = undefined;
    this.inputPlan = undefined;
    this.speechPending = source === "speech";
    this.onOperation?.({ stage: "input", turn: this.inputTurn, source });
  }

  // Live can finish speaking before it dispatches a tool or finishes recognizing the user.
  // Desktop actions have their own receipts. Only surface a separate answer for questions.
  private finishLiveAnswer(): void {
    if (this.speechPending) return;
    const text = this.pendingAnswer?.text;
    this.pendingAnswer = undefined;
    if (text && (this.inputWhileWorking === "answer" || this.inputWhileWorking === "retiredAnswer" || this.liveTurn && !this.liveTurn.result && !this.actionRequest && !this.fieldRequest)) {
      this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text });
    }
  }

  private pushTrace(entry: Record<string, unknown>): void {
    this.recentTrace.push({ ts: Date.now(), ...entry });
    if (this.recentTrace.length > 30) {
      this.recentTrace.shift();
    }
  }

  public getDebugSnapshot(): Record<string, unknown> {
    const latest = this.fence.latestFrame();
    return {
      started: this.started,
      closed: this.closed,
      interactionStatus:
        this.activeAutomationGoal !== undefined
          ? "IN_PROGRESS"
          : this.lastLiveStatus,
      activeTask: this.activeAutomationGoal ?? null,
      latestFrame: latest
        ? {
            frameId: latest.frameId,
            displayGeneration: latest.displayGeneration,
            widthPx: latest.widthPx,
            heightPx: latest.heightPx,
            captureNtpMs: latest.captureNtpMs,
          }
        : null,
      pendingCommands: this.pendingCommands.size,
      pendingConfirms: this.pendingConfirms.size,
      activeToolCalls: this.activeToolCalls.size,
      recentTrace: this.recentTrace,
    };
  }

  public async injectUserPrompt(rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!this.started || this.closed || trimmed.length === 0) {
      throw new Error("No active started SkyPilot session.");
    }
    this.pushTrace({ kind: "injected_prompt", text: trimmed });
    this.sendEnvelope({
      type: "voice.transcript",
      role: "user",
      text: trimmed,
      final: true,
    });
    await this.handleText(trimmed, this.startTiming("textAccepted"));
  }

  private routeInstant(text: string): InstantAction | undefined {
    const frame = this.fence.latestFrame();
    const action = this.instantRouter.route(text, frame?.frontmostBundleId);
    if (action?.kind === "authorize_open" && frame && !supportsAuthorizeOpen(frame)) return;
    return action;
  }

  private turnKey(text: string, action = this.routeInstant(text)): string {
    if (action) return JSON.stringify(action);
    const goal = text.trim().replace(/[，。！？,.!?\s]+$/u, "");
    const url = /^(?:(?:请)?(?:帮我)?(?:打开|访问|前往) *(?:网址|链接)? *|(?:please )?(?:open|visit|go to) +)?(https?:\/\/\S+)$/i.exec(goal);
    return url?.[1] ?? goal.toLowerCase();
  }

  private checkpointTurn(turn: LiveTurn, change: ManageTaskAction | "interrupt" | "verified" | "waiting" | DesktopAction, intent?: string): boolean {
    const task = turn.progress;
    if (!this.managed || !task || turn.checkpointStatus === "ended") return true;
    const saved = turn.checkpoint;
    const effect = typeof change === "object" ? checkpointEffect(task, change, intent) : undefined;
    if (typeof change === "object" && !effect) return true;
    if (!saved && !(change === "activate" && (task.work || requiresGoalVerification(task.goal, task.openedUrl || task.openedApp)) ||
        change === "interrupt" || change === "waiting" || effect && (task.work || task.scope?.keys || task.pendingEffect?.submission || requiresGoalVerification(task.goal)))) return true;
    if (turn.checkpointStatus === "paused" && change === "pause" && !saved?.afterTaskId) return true;

    const value = (turn.restarting || turn.checkpointFailed) && saved && change !== "verified" ? { ...saved }
      : projectCheckpoint(task, task.work ? "edit" : taskActivity(task.goal));
    if (saved && !task.work && !task.verifiedItems) {
      value.verified = saved.verified;
      if (change === "verified" && saved.pending) value.verified = [...value.verified, "effect:" + (value.verified.length + 1)];
    }
    if (change === "pause" && saved?.afterTaskId) {
      value.afterTaskId = saved.afterTaskId;
      value.queueOrder = saved.queueOrder;
    }
    if (change !== "verified") value.pending = effect ?? saved?.pending;
    if (change === "waiting") value.wait = { object: value.next ?? "target", condition: "external", timeoutMs: taskWaitMs(task.goal) };
    else if (turn.waitState === "waiting") value.wait = saved?.wait;
    try {
      if (!saved) {
        turn.checkpoint = this.taskStore.startTask(value, turn.inputTurn === this.inputTurn ? this.inputTaskId : undefined);
        turn.checkpointStatus = "active";
      } else {
        const next = { ...value, taskId: saved.taskId, revision: saved.revision + 1 };
        if (change === "pause" || change === "dismiss" || change === "finish" || change === "activate") {
          this.taskStore.transitionTask({ action: change, taskId: saved.taskId }, next);
          turn.checkpointStatus = change === "pause" ? "paused" : change === "activate" ? "active" : "ended";
        } else this.taskStore.saveCheckpoint(next);
        turn.checkpoint = next;
      }
      if (change === "verified") turn.restarting = false;
      return true;
    } catch {
      turn.checkpointFailed = true;
      this.onOperation?.({ stage: "checkpoint", turn: turn.inputTurn, runId: turn.runId, taskId: saved?.taskId, status: "error" });
      return false;
    }
  }

  private memoryOwner(): number | null | undefined {
    if (!this.managed) return;
    const turn = this.liveTurn;
    return turn?.checkpointStatus === "active" ? turn.checkpoint!.taskId : this.inputTaskId ?? null;
  }

  private publishPending(inputId?: string): void {
    const tasks = [...this.pendingTurns.values()].map(t => t.checkpoint!);
    const depth = (task: Checkpoint) => {
      let order = 0;
      let parent = task.afterTaskId;
      while (parent && this.pendingTurns.has(parent)) {
        order++;
        parent = this.pendingTurns.get(parent)!.checkpoint?.afterTaskId;
      }
      return task.afterTaskId ? order : Infinity;
    };
    tasks.sort((a, b) => depth(a) - depth(b) || (a.queueOrder ?? 0) - (b.queueOrder ?? 0) || b.taskId - a.taskId);
    const pendingTasks: PendingTask[] = tasks.map(({ taskId, activity, goal, afterTaskId, verified }) => ({
      taskId, activity, state: afterTaskId ? "queued" : "paused", afterTaskId,
      verified: verified.length || undefined, total: goal.total,
    }));
    this.sendEnvelope({ type: "session.status", interactionStatus: this.activeAutomationGoal ? "IN_PROGRESS" : this.lastLiveStatus,
      pendingTasks, inputId });
  }

  private dependent(taskId: number): LiveTurn | undefined {
    return [...this.pendingTurns.values()].find(t => t.checkpoint?.afterTaskId === taskId);
  }

  private freezeQueue(taskId?: number): void {
    if (!taskId) return;
    let next = this.dependent(taskId);
    if (!next) return;
    while (next) {
      const saved = next.checkpoint!;
      next.checkpoint = { ...saved, queueOrder: undefined, afterTaskId: undefined };
      next = this.dependent(saved.taskId);
    }
    this.publishPending();
    this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "前一项未完成，后续任务已暂停" });
  }

  private parkTask(turn: LiveTurn, returnAfter?: number): boolean {
    if (!this.managed || !turn.progress || turn.checkpointStatus === "ended" ||
        !(turn.progress.paused || turn.controller || turn.checkpointStatus === "paused" || turn.result === this.activeAutomationPromise)) return true;
    if (!turn.checkpoint) this.checkpointTurn(turn, "interrupt");
    const saved = turn.checkpoint;
    if (!saved) return false;
    if (returnAfter) turn.checkpoint = { ...saved, queueOrder: ++this.queueOrder, afterTaskId: returnAfter };
    if (!this.checkpointTurn(turn, "pause")) {
      turn.checkpoint = saved;
      return false;
    }
    const progress = structuredClone(turn.progress);
    // The native client may still be returning A's prefix while B waits for input cleanup.
    progress.typing = turn.progress.typing;
    progress.paused ??= progress.submitted ? "uncertain" : "takeover";
    this.pendingTurns.set(saved.taskId, {
      goal: turn.goal, key: turn.key, progress, inputTurn: turn.inputTurn, toolFirst: false,
      checkpoint: turn.checkpoint, checkpointStatus: "paused", restarting: turn.restarting,
    });
    this.publishPending();
    return true;
  }

  private newPending(goal: string, afterTaskId?: number): LiveTurn {
    const progress = { goal, stepLimit: executionStepLimit(goal) };
    const value = projectCheckpoint(progress, taskActivity(goal));
    if (afterTaskId) {
      let last = afterTaskId;
      while (this.dependent(last)) last = this.dependent(last)!.checkpoint!.taskId;
      value.afterTaskId = last;
      value.queueOrder = ++this.queueOrder;
    }
    const taskId = this.taskStore.createQueuedTask(checkpointTitle(value), value);
    return { goal, key: this.turnKey(goal), inputTurn: this.inputTurn, toolFirst: false, progress,
      checkpoint: { taskId, ...value }, checkpointStatus: "paused" };
  }

  private startPending(next: LiveTurn, returnAfter = false): void {
    const saved = next.checkpoint!;
    const selected = this.pendingTurns.delete(saved.taskId);
    const previous = this.liveTurn;
    this.trackActionRequest();
    this.trackFieldRequest();
    this.speculativeHoverController?.abort();
    if (previous && !this.parkTask(previous, returnAfter ? saved.taskId : undefined)) {
      this.pendingTurns.set(saved.taskId, next);
      if (!selected) this.publishPending();
      this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "无法保存当前任务，未切换" });
      this.pauseTask(previous, previous.progress!);
      return;
    }
    this.clearTurn(false, previous);
    this.cuaRunner?.abortActive("superseded");
    this.supervisor.touchActivity();
    this.inputPlan = planRequest(next.goal);
    this.liveTurn = next;
    next.inputTurn = next.joinedInput = this.inputTurn;
    next.checkpoint = { ...saved, queueOrder: undefined, afterTaskId: undefined };
    if (selected && (!previous?.checkpoint || !this.pendingTurns.has(previous.checkpoint.taskId))) this.publishPending();
    const start = () => {
      const action = !next.restarting && !next.progress?.paused && this.routeInstant(next.goal);
      return action ? this.startInstant(action, next) :
        this.runDesktopTask(undefined, { goal: next.goal, allowPointerRecovery: this.execution?.recoverPointer });
    };
    if (this.inputCleanup) {
      const controller = next.controller = new AbortController();
      next.result = this.inputCleanup.then<InstantResult>(() => {
        if (controller.signal.aborted || this.closed || this.liveTurn !== next) return { status: "cancelled_by_user" } as const;
        next.controller = undefined;
        next.result = undefined;
        return start();
      });
    } else void start();
  }

  private finishDependency(turn: LiveTurn, success: boolean): void {
    const taskId = turn.checkpoint?.taskId;
    if (!taskId || this.liveTurn !== turn || this.closed) return;
    const next = this.dependent(taskId);
    if (!next) return;
    if (success) {
      this.inputWhileWorking = this.inputWhileWorking === "answer" ? "retiredAnswer" : "control";
      this.startPending(next);
    } else this.freezeQueue(taskId);
  }

  private selectPending(taskId: number, action: TaskControl["action"]): void {
    const next = this.pendingTurns.get(taskId);
    if (!next) return;
    if (action === "resume") {
      this.beginInput("text");
      this.speechInvalidated = true;
      this.inputWhileWorking = "control";
      this.supervisor.cancelActiveToolCalls();
      this.startPending(next);
    } else if (action === "dismiss" && this.checkpointTurn(next, "dismiss")) {
      this.pendingTurns.delete(taskId);
      if (this.dependent(taskId)) this.freezeQueue(taskId);
      else this.publishPending();
    }
  }

  private restoreCheckpoint(value: Checkpoint): LiveTurn {
    const goal = value.goal.operation === "select_first" ? "勾选前" + value.goal.total + "项" : checkpointTitle(value);
    const { rounds, activeMs, limit } = value.budget;
    return {
      goal, key: this.turnKey(goal), inputTurn: this.inputTurn, toolFirst: false,
      checkpoint: { ...value, afterTaskId: undefined, queueOrder: undefined }, checkpointStatus: "paused", restarting: true,
      progress: { goal, rounds, activeMs, stepLimit: limit, paused: "takeover" },
      result: Promise.resolve({ status: "ok" }),
    };
  }

  private clearTurn(stopped = false, continuing?: LiveTurn): void {
    const turn = this.liveTurn;
    if (turn && !this.pendingTurns.has(turn.checkpoint?.taskId ?? 0)) this.checkpointTurn(turn, stopped ? "dismiss" : "pause");
    if (stopped) {
      if (this.managed) this.inputWhileWorking = "control";
      this.freezeQueue(turn?.checkpoint?.taskId);
    }
    if (stopped && (this.activeAutomationToken || this.liveTurn?.controller || this.liveTurn?.progress?.paused ||
        this.earlyClauseTurn || this.liveInputHeld)) {
      this.finishAutomation({ kind: "info", text: "已停止" },
        turn?.runId ? taskSnapshot(turn, turn.runId, "stopped", "user") : undefined);
    } else if (turn !== continuing) {
      if (turn?.runId && (turn.result === this.activeAutomationPromise || turn.progress?.paused)) {
        this.finishAutomation(undefined, taskSnapshot(turn, turn.runId, "stopped"));
      } else turn?.finishOpen?.();
    }
    if (this.interimText) {
      this.interruptedTurn = { key: this.turnKey(this.interimText), goal: this.interimText, toolFirst: false };
    } else if (this.liveTurn) {
      const interrupted = !this.liveTurn.result || this.liveTurn.controller || this.earlyClauseTurn ||
        this.activeAutomationPromise === this.liveTurn.result;
      const { key, goal, toolFirst } = this.liveTurn;
      this.interruptedTurn = interrupted ? { key, goal, toolFirst } : undefined;
    }
    this.interimText = undefined;
    this.interimReference = undefined;
    this.releaseLiveInput();
    this.liveTurn?.controller?.abort();
    this.liveTurn?.resumeDependent?.(false);
    this.liveTurn = undefined;
    this.earlyClauseTurn = undefined;
    this.pendingContinuationSteering = undefined;
    this.instantRouter.clearLast();
  }

  private interrupted(key: string, tool = false): boolean {
    const old = this.interruptedTurn;
    if (!old || this.interimText || this.liveTurn?.key === key) return false;
    // A fresh tool-only invocation can follow a cancelled stream without a speech transcript.
    if (tool && old.toolFirst && !this.liveTurn) return false;
    return old.key === key || this.turnKey(old.goal) === key;
  }

  private continuesTurn(text: string): boolean {
    const first = this.earlyClauseTurn && extractCompletedLeadingClause(text)?.firstClause;
    return isContinuationSpeech(text) || !!first && this.turnKey(first) === this.earlyClauseTurn?.key;
  }

  private uncertainRepeat(text: string, key: string): boolean {
    return this.liveTurn?.progress?.paused === "uncertain" &&
      (this.liveTurn.key === key || isBareContinuation(text) || /^(?:再来一次|again|more)[。.!！]?$/i.test(text.trim()));
  }

  private newTurn(goal: string, key: string, toolFirst = false, prior?: LiveTurn, startsRun = false): LiveTurn {
    // The interim speech belongs to the incoming turn, not the task being replaced.
    const leadingKey = prior === this.earlyClauseTurn ? prior?.key : undefined;
    this.interimText = undefined;
    // A replacement run publishes its own snapshot synchronously, without an intervening idle status.
    if (!prior && this.liveTurn && !this.pendingTurns.has(this.liveTurn.checkpoint?.taskId ?? 0)) this.parkTask(this.liveTurn);
    this.clearTurn(false, startsRun ? this.liveTurn : prior);
    if (this.activeAutomationPromise) this.onOperation?.({ stage: "cancel", turn: this.automationTurn, reason: "superseded" });
    this.cuaRunner?.abortActive("superseded");
    const openedApp = prior?.openedApp ?? prior?.progress?.openedApp;
    const openedUrl = prior?.browser !== undefined;
    return this.liveTurn = { inputTurn: this.inputTurn, key, goal, toolFirst, leadingKey,
      ...(openedApp || openedUrl ? { progress: { goal, openedApp, openedUrl } } : {}) };
  }

  private async canContinue(prior: LiveTurn, signal: AbortSignal, callId?: string): Promise<boolean> {
    this.pendingContinuationSteering = undefined;
    const result = await prior.result;
    if (this.liveTurn !== prior) return false;
    if (signal.aborted || result?.status !== "ok") {
      if (prior.earlyReceipt) this.finishEarlyClause(prior);
      return false;
    }
    // A waiting acknowledgement has already released the Live tool. Retain just one dependent request across a pause.
    if (prior.progress?.paused && (!callId || !this.activeToolCalls.has(callId))) {
      prior.resumeDependent?.(false);
      const resumed = await new Promise<boolean>(resolve => { prior.resumeDependent = resolve; });
      return resumed && this.canContinue(prior, signal, callId);
    }
    const app = prior.openedApp && localizedApplications.get(prior.openedApp);
    const frame = this.fence.latestFrame();
    if (app && frame && (frame.isPeekingDisplay || frame.frontmostBundleId?.toLowerCase() !== app.bundleId.toLowerCase())) {
      // Only a dependent operation needs the launched window. A standalone open ends immediately.
      const revision = this.fence.getLatestNackRevision();
      const target = await this.afterToolFrame(frame, signal, app.bundleId);
      if (this.liveTurn !== prior) return false;
      if (signal.aborted || !target || revision !== this.fence.getLatestNackRevision()) {
        this.finishEarlyClause(prior);
        return false;
      }
    }
    return !prior.progress || prior.progress.completed === true;
  }

  private finishEarlyClause(turn: LiveTurn, standalone = false): void {
    this.earlyClauseTurn = undefined;
    this.pendingContinuationSteering = undefined;
    const receipt = turn.earlyReceipt;
    if (receipt) {
      this.finishAutomation(!standalone && receipt.kind === "success" ? { ...receipt, kind: "info" } : receipt);
      turn.earlyReceipt = undefined;
    }
  }

  private finishAutomation(receipt?: TaskReceipt, task?: TaskView): void {
    this.activeAutomationToken = null;
    this.activeAutomationGoal = undefined;
    if (task && this.inputId && (this.liveTurn?.inputTurn === this.inputTurn || this.liveTurn?.joinedInput === this.inputTurn ||
        task.phase === "stopped" && task.reason === "user")) task.inputId = this.inputId;
    this.sendEnvelope({ type: "session.status", interactionStatus: this.lastLiveStatus, receipt, task });
  }

  private taskProgress(turn: LiveTurn, runId: number, phase: TaskView["phase"], reason?: TaskView["reason"]): void {
    if (this.liveTurn !== turn || turn.runId !== runId || !this.activeAutomationToken) return;
    const previous = turn.view;
    const task = taskSnapshot(turn, runId, phase, reason);
    if (previous !== task) this.sendEnvelope({ type: "session.status", interactionStatus: "IN_PROGRESS",
      activeTask: this.activeAutomationGoal, task });
  }

  private beginAutomation(goal: string, runId?: number) {
    const token = Symbol(goal);
    const turn = this.liveTurn;
    this.activeAutomationToken = token;
    this.activeAutomationGoal = goal;
    if (turn && runId) this.taskProgress(turn, runId, "accepted");
    else this.sendEnvelope({ type: "session.status", interactionStatus: "IN_PROGRESS", activeTask: goal });
    return (receipt?: TaskReceipt, phase: TaskView["phase"] = "failed", reason?: TaskView["reason"]) => {
      if (this.activeAutomationToken !== token) return;
      const current = this.liveTurn === turn;
      const task = turn && runId ? taskSnapshot(turn, runId, current ? phase : "stopped", reason) : undefined;
      this.finishAutomation(current ? receipt : undefined, task);
    };
  }

  private trackFieldRequest(text?: string): void {
    this.fieldRequest?.check?.abort("superseded");
    this.fieldRequest = text && isFieldEntryRequest(text) ? { text } : undefined;
  }

  private auxiliarySatisfied(text: string): boolean {
    const goal = text.replace(/^(?:请|帮我|你|麻烦|替我|please\s+)*\s*/iu, "").replace(/[。.!！\s]+$/u, "");
    if (this.completedAuxiliary.has("preferences") && /^(?:(?:保存|记住)(?:我的)?偏好(?:设置)?|save (?:my )?preferences)$/i.test(goal)) return true;
    return this.completedAuxiliary.has("activate") && /^(?:(?:创建|新建)(?:一个)?任务(?:[，,\s]*(?:标题为|名为|叫)[^，,。；;]+)?|create (?:a )?task)$/i.test(goal);
  }

  private trackActionRequest(text?: string): void {
    if (!text || !this.pendingContinuationSteering) this.actionRequest?.check?.abort("superseded");
    const disposition = text && !isFieldEntryRequest(text) && (this.inputPlan ??= planRequest(text)).intent;
    this.actionRequest = text && (disposition === "act" || disposition === "clarify") && !this.auxiliarySatisfied(text)
      ? { text, clarify: disposition === "clarify" } : undefined;
  }

  private checkMissedRequest(completedWithoutTools?: boolean): boolean {
    const request = this.fieldRequest ?? this.actionRequest;
    const toolsBusy = [...this.activeToolCalls.values()].some(entry => entry.inputTurn === this.inputTurn &&
      (!entry.desktopTask || entry.desktopTask === this.liveTurn));
    if (completedWithoutTools && request && !request.check && this.inspectedTurn === this.inputTurn && toolsBusy) {
      request.waitingForTools = true;
      return true;
    }
    // newTurn has already aborted a replaced run, even if its promise has not settled yet.
    const available = !toolsBusy && (!this.activeAutomationToken ||
      (this.activeAutomationPromise && this.automationTurn !== this.inputTurn && !this.liveTurn?.result));
    if (this.fieldRequest && !this.fieldRequest.check) {
      if (completedWithoutTools && available) {
        this.onOperation?.({ stage: "route", turn: this.inputTurn, reason: "live_missed" });
        this.trackActionRequest();
        void this.checkMissedFieldRequest(this.fieldRequest);
        return true;
      }
      this.trackFieldRequest();
    }
    if (this.actionRequest && !this.actionRequest.check) {
      if (completedWithoutTools && (this.pendingContinuationSteering || available)) {
        if (this.actionRequest.clarify) {
          this.actionRequest = undefined;
          this.onOperation?.({ stage: "task.input", turn: this.inputTurn, status: "clarify" });
          this.finishAutomation({ kind: "info", text: "请说明要操作的对象和希望得到的结果" });
        } else {
          this.onOperation?.({ stage: "route", turn: this.inputTurn, reason: "live_missed" });
          void this.checkMissedActionRequest(this.actionRequest);
        }
        return true;
      }
      this.trackActionRequest();
    }
    return false;
  }

  private async checkMissedActionRequest(request: FieldRequest, extending?: LiveTurn): Promise<void> {
    const check = new AbortController();
    request.check = check;
    const prior = extending ?? this.pendingContinuationSteering;
    if (prior) {
      if (!await this.canContinue(prior, check.signal)) {
        if (this.actionRequest === request) this.actionRequest = undefined;
        return;
      }
      if (extending) {
        this.earlyClauseTurn = undefined;
        const progress: DesktopTaskProgress = extending.progress ??= {
          goal: request.text, openedApp: extending.openedApp, openedUrl: extending.browser !== undefined,
        };
        extending.goal = progress.goal = request.text;
        progress.completed = false;
        progress.currentStep = extractCompletedLeadingClause(request.text)?.remainder;
        progress.stepLimit = remainingSteps(executionStepLimit(request.text), extending.rounds ?? 0);
        if (progress.stepLimit !== undefined && progress.stepLimit <= 0) {
          progress.paused = "step_limit";
          this.finishAutomation({ kind: "paused", text: "已达指定步数上限" });
          return;
        }
      } else this.newTurn(request.text, this.turnKey(request.text), false, prior);
    } else if (this.liveTurn?.goal !== request.text) {
      this.newTurn(request.text, this.turnKey(request.text));
    }
    try {
      await this.runDesktopTask(undefined, {
        goal: request.text,
        allowPointerRecovery: this.execution?.recoverPointer,
        signal: check.signal,
      });
    } finally {
      if (this.actionRequest === request) this.actionRequest = undefined;
    }
  }

  private async checkMissedFieldRequest(request: FieldRequest): Promise<void> {
    const check = new AbortController();
    request.check = check;
    try {
      if (this.liveTurn?.goal !== request.text) this.newTurn(request.text, this.turnKey(request.text));
      const goal = "Check the current field first. If the target is unclear or the requested text is already present, do nothing. " +
        "Otherwise enter only the requested text with press_enter=false and leave the field in edit mode. User request: " + request.text;
      const outcome = await this.runDesktopTask(undefined, {
        goal, signal: check.signal, afterFrameId: this.fence.latestFrame()?.frameId ?? 0,
      });
      if (!check.signal.aborted && !this.liveTurn?.progress?.paused && outcome.status !== "ok") {
        this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: outcome.summary });
      }
    } finally {
      if (this.fieldRequest === request) this.fieldRequest = undefined;
    }
  }

  private async runDesktopTask(
    callId: string | undefined, params: Parameters<CuaRunner["run"]>[0], timing?: ExecutionTiming,
    route?: ReturnType<typeof documentRoute>,
  ) {
    const inputTurn = this.automationTurn = this.inputTurn;
    const source = params.afterFrameId !== undefined ? "field_check" : callId ? "live" : "action_check";
    callId ??= crypto.randomUUID();
    this.pushTrace({ kind: "automation.start", callId, source: params.afterFrameId === undefined ? "live" : "field_check" });
    const turn = this.liveTurn ?? this.newTurn(params.goal, this.turnKey(params.goal));
    if (this.inputCleanup) {
      await this.inputCleanup;
      if (this.closed || this.liveTurn !== turn || params.signal?.aborted || this.takeoverTurn === inputTurn) {
        return { status: "cancelled_by_user" as const, stepsExecuted: 0, skippedStaleCount: 0, summary: "操作已取消" };
      }
    }
    turn.waitState = undefined;
    const run = { requestId: inputTurn, runId: ++this.runSequence, round: 0, taskId: turn.checkpoint?.taskId };
    turn.runId = run.runId;
    if (source !== "live") turn.recoveredInput = inputTurn;
    let receipt: TaskReceipt | undefined;
    const progress: DesktopTaskProgress = turn.progress ??= { goal: turn.goal };
    if (!turn.result && !turn.toolFirst) {
      progress.stepLimit = this.inputPlan?.intent === "act" ? this.inputPlan.stepLimit : executionStepLimit(turn.goal);
      if (progress.stepLimit !== undefined) turn.joinedInput = inputTurn;
    }
    if (source === "action_check" && !progress.work && !turn.restarting) route = documentRoute(params.goal);
    if (route) {
      progress.work = createDocumentWork(route.delivery);
      if (turn.toolFirst) progress.work.awaitingInput = true;
      progress.goal = params.goal;
      turn.joinedInput = inputTurn;
    }
    const pending = turn.checkpoint?.pending;
    if (!progress.work && (progress.paused === "uncertain" ||
        progress.paused && pending && pending.effect !== "select" &&
        !(pending.effect === "write" && (progress.typing?.partialTypedText || progress.lastEdit)))) turn.restarting = true;
    if (progress.paused && !progress.steering && turn.checkpoint?.goal.operation === "select_first" &&
        turn.checkpoint.goal.scope !== "reselect") turn.restarting = true;
    turn.checkpointFailed = false;
    const started = this.checkpointTurn(turn, "activate");
    run.taskId = turn.checkpoint?.taskId;
    const finish = this.beginAutomation(turn.goal, run.runId);
    const storageFailure = (prior?: CuaRunOutcome): CuaRunOutcome => {
      const summary = "无法保存进度，已暂停";
      progress.paused = turn.checkpoint?.pending?.effect === "submit" ? "uncertain" : "takeover";
      return { status: "error", summary, receipt: { kind: "paused", text: summary },
        stepsExecuted: prior?.stepsExecuted ?? 0, skippedStaleCount: prior?.skippedStaleCount ?? 0 };
    };
    if (!started) {
      const result = storageFailure();
      turn.result = Promise.resolve(result);
      finish(result.receipt, "paused", "offline");
      return result;
    }
    let phase: TaskView["phase"] = "failed";
    let reason: TaskView["reason"];
    if (source !== "live" && !turn.result) this.onOperation?.({ stage: "route", turn: inputTurn, ...run, reason: "fallback_started" });
    this.onOperation?.({
      stage: "automation.start", turn: inputTurn, ...run, source, status: progress.work ? "document" : "ordinary",
      reason: route?.basis ?? (turn.result ? "resume" : "none"),
    });
    const reference = this.currentReference();
    const initialWork = progress.work;
    // Live can acknowledge the first wait while the same desktop task keeps its promise and token.
    let acknowledgeWait: (() => void) | undefined;
    const armWait = () => {
      turn.waitNotice = new Promise<void>(resolve => { acknowledgeWait = resolve; });
    };
    if (this.supervisor.supportsTaskWait) armWait();
    const execute = (maxSteps = params.maxSteps) => this.executionContext.run(run, () => this.ensureCuaRunner().runner.run({
      checkpoint: turn.checkpoint, restarting: turn.restarting, singleWindow: this.singleWindow,
      taskOwner: this.memoryOwner(),
      onVerified: () => {
        if (this.closed || this.liveTurn !== turn || turn.runId !== run.runId) return;
        if (!this.checkpointTurn(turn, "verified")) this.cuaRunner?.abortActive("tool_cancelled");
      },
      onTaskWait: phase => {
        if (this.liveTurn !== turn || turn.waitState === "disconnected") {
          this.activeToolCalls.delete(callId);
          return false;
        }
        if (!acknowledgeWait && (source === "live" ||
            [...this.activeToolCalls.values()].some(entry => entry.desktopTask === turn && !entry.cancelledByServer))) return false;
        if (phase === "waiting") {
          turn.waitState = "waiting";
          if (!this.checkpointTurn(turn, "waiting")) return false;
          this.taskProgress(turn, run.runId, "waiting", "external");
          this.onOperation?.({ stage: "effect", turn: inputTurn, ...run, reason: "waiting" });
          if (this.inputTurn === inputTurn) turn.joinedInput = inputTurn;
          acknowledgeWait?.();
        } else {
          this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "仍在等待界面变化" });
        }
        return true;
      },
      onModelRequest: () => {
        if (turn.waitState === "waiting") {
          turn.waitState = "resumed";
          if (acknowledgeWait) armWait();
        }
        turn.rounds = ++run.round;
        this.taskProgress(turn, run.runId, "thinking", "model");
        this.onOperation?.({ stage: "model.request", turn: inputTurn, ...run });
      },
      onOperation: this.onOperation && (event => this.onOperation?.({ ...event, turn: inputTurn, ...run })),
      ...params, maxSteps, ...(progress.work && { goal: progress.goal }), progress,
      referenceIsCurrent: () => this.currentReference() === reference,
    }, timing));
    const remaining = turn.checkpoint && progress.paused ? remainingSteps(progress.stepLimit, progress.rounds ?? 0) : undefined;
    const resume = (): Promise<CuaRunOutcome> => {
      if (remaining === undefined || remaining > 0) return execute(remaining);
      progress.paused = "step_limit";
      const summary = "已达指定步数上限";
      return Promise.resolve({ status: "ok", summary, receipt: { kind: "paused", text: summary }, stepsExecuted: 0, skippedStaleCount: 0 });
    };
    const taskPromise = resume().then(async (outcome): Promise<CuaRunOutcome> => {
      if (turn.checkpointFailed) return storageFailure(outcome);
      if (turn.pausing && this.liveTurn === turn) {
        reason = "user";
        const summary = progress.paused === "uncertain" ? unverifiedAction : "已暂停";
        return { ...outcome, status: "ok", summary, receipt: { kind: "paused", text: summary } };
      }
      if (!progress.work) return outcome;
      // A late document request changes the runner's inspection and write rules. Drain the old decision first.
      if (!initialWork && this.liveTurn === turn && !params.signal?.aborted && this.takeoverTurn !== this.inputTurn) {
        const remaining = remainingSteps(params.maxSteps ?? progress.stepLimit, run.round);
        if (remaining !== undefined && remaining <= 0) progress.paused ??= "step_limit";
        if (progress.paused) {
          const summary = progress.paused === "uncertain" ? unverifiedAction
            : progress.paused === "step_limit" ? "已达指定步数上限" : "未能核实上一步结果，已停止写入";
          return { ...outcome, status: "ok", summary, receipt: { kind: "paused", text: summary } };
        }
        outcome = await execute(remaining);
      }
      if (progress.paused !== "takeover") return outcome;
      const receipt = outcome.receipt ?? { kind: "paused", text: "已暂停" };
      return { ...outcome, status: "ok", receipt, summary: receipt.text };
    }).then(outcome => {
      if (this.closed || this.liveTurn !== turn || turn.runId !== run.runId) return outcome;
      if (!params.signal?.aborted) {
        receipt = desktopReceipt(outcome, progress);
        phase = progress.paused || receipt?.kind === "paused" ? "paused" :
          outcome.status === "cancelled_by_user" ? "stopped" :
          outcome.status === "ok" && receipt?.kind !== "error" &&
            (progress.completed || outcome.evidence || receipt?.kind === "success") ? "done" : "failed";
        if (progress.paused === "uncertain") reason = "uncertain";
        else if (progress.paused === "waiting") reason = "external";
        else reason ??= progress.paused;
      }
      const finished = phase === "done" && !turn.checkpoint?.pending;
      if (!this.checkpointTurn(turn, finished ? "finish" : "pause")) {
        if (finished) this.checkpointTurn(turn, "pause");
        outcome = storageFailure(outcome);
        receipt = outcome.receipt;
        phase = "paused";
      }
      if (turn.checkpointFailed) reason = "offline";
      else if (turn.restarting) reason = turn.checkpoint?.pending ? "uncertain" : "missing_target";
      return outcome;
    });
    turn.result = this.activeAutomationPromise = taskPromise;
    turn.resumeDependent?.(true);
    turn.resumeDependent = undefined;
    try {
      const outcome = await taskPromise;
      const status = executionStatus(outcome);
      this.onOperation?.({
        stage: "automation.result", turn: inputTurn, ...run, step: outcome.stepsExecuted, status, reason: outcome.reason,
        activeMs: Math.round(progress.activeMs ?? 0), requests: progress.requests ?? 0, retries: progress.retries ?? 0,
      });
      if (this.onOperation) {
        const terminal = operationOutcome(outcome, progress);
        if (terminal.evidence || terminal.status === "uncertain" || progress.lastCommand || progress.pendingEffect) {
          this.onOperation({ stage: "effect", turn: inputTurn, ...run, status: terminal.evidence ? "verified" : "unconfirmed",
            evidence: terminal.evidence ?? "command" });
        }
        this.onOperation({ stage: "terminal", turn: inputTurn, ...run, ...terminal });
      }
      if (this.liveTurn === turn && !params.signal?.aborted) {
        if (this.managed && !receipt && !progress.lastCommand && outcome.status === "ok" && outcome.summary) {
          this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: outcome.summary });
        }
        if (!progress.work && outcome.status === "ok" && outcome.stepsExecuted === 1 && progress.completed) {
          const shortcut = this.routeInstant(turn.goal);
          if (shortcut?.kind === "hotkey") receipt = undefined;
          if (shortcut?.kind === "scroll" && progress.scrollDeltaY && shortcut.deltaY * progress.scrollDeltaY > 0) {
            this.instantRouter.recordSuccess(shortcut);
            receipt = undefined;
          }
        }
      }
      this.pushTrace({
        kind: "automation.result", callId, status,
        stepsExecuted: outcome.stepsExecuted, skippedStaleCount: outcome.skippedStaleCount,
        reason: outcome.reason,
      });
      return outcome;
    } finally {
      if (this.activeAutomationPromise === taskPromise) this.activeAutomationPromise = null;
      turn.waitNotice = undefined;
      finish(receipt, phase, reason);
      const resumeInput = turn.pausing?.resumeInput;
      if (resumeInput !== this.inputTurn) this.finishDependency(turn, turn.view?.phase === "done" && turn.checkpointStatus === "ended");
      turn.pausing = undefined;
      if (this.liveTurn === turn && resumeInput === this.inputTurn) this.continueTask(turn, true);
    }
  }

  private disconnectTaskWait(): void {
    const turn = this.liveTurn;
    turn?.resumeDependent?.(false);
    if (!turn || turn.result !== this.activeAutomationPromise) return;
    if (turn.waitState === "waiting" || turn.waitState === "resumed") this.cuaRunner?.abortActive("teardown");
    turn.waitState = "disconnected";
  }

  private abortActiveLiveAndCuaTasks(text: string): void {
    this.onOperation?.({ stage: "cancel", turn: this.inputTurn, reason: correction.test(text) ? "correction" : "stop" });
    this.speechInvalidated = true;
    const reason: CuaAbortReason = "tool_cancelled";
    this.clearTurn(!correction.test(text));
    this.speculativeHoverController?.abort();
    this.speculativeHoverController = undefined;
    this.trackFieldRequest();
    this.trackActionRequest();
    this.supervisor.cancelActiveToolCalls(correction.test(text));
    for (const [, active] of this.activeToolCalls) {
      active.cancelledByServer = true;
      active.controller.abort(reason);
    }
    this.cuaRunner?.abortActive(reason);
  }

  private releaseLiveInput(): void {
    for (const active of this.activeToolCalls.values()) {
      if (!active.gesture) continue;
      active.cancelledByServer = true;
      active.controller.abort("superseded");
    }
    if (!this.liveInputHeld) return;
    this.liveInputHeld = false;
    const frame = this.fence.latestFrame()!;
    this.liveRelease = this.dispatchActionAndAwaitResult({
      action: { kind: "release" }, basisFrameId: frame.frameId,
      basisCaptureNtpMs: frame.captureNtpMs, displayGeneration: frame.displayGeneration,
    }).finally(() => { this.liveRelease = undefined; });
  }

  private get inputCleanup() {
    return this.liveRelease ?? this.cuaRunner?.inputCleanup;
  }

  private handleInterimLiveTranscript(text: string, stabilizedText?: string): void {
    if (isAbortOrCorrectionSpeech(text)) {
      if (this.managed && this.liveTurn?.progress && /^(不对|不是这个|算了)(?:[，,。！!\s]|$)/u.test(text)) {
        if (!this.liveTurn.pausing) this.pauseTask(this.liveTurn, this.liveTurn.progress);
        return;
      }
      if (!this.interimAborted) {
        this.pushTrace({ kind: "speech.abort", text });
        this.abortActiveLiveAndCuaTasks(text);
        this.interimAborted = true;
      }
      return;
    }
    this.interimAborted = false;
    this.interimText = text;
    const kind = requestedReference(text);
    if (kind !== this.interimReference?.kind) this.interimReference = kind && { kind };
    if (this.activeAutomationToken !== null || this.activeToolCalls.size > 0) {
      const turn = this.liveTurn;
      if (turn?.toolFirst && turn.inputTurn === this.inputTurn && turn.progress) {
        applyProvisionalStepLimit(turn, text);
        // A tentative tail cannot authorize the old decision. Ignore an unfinished polite request.
        const clause = stabilizedText && (extractCompletedLeadingClause(stabilizedText)?.firstClause ?? stabilizedText);
        if (clause && !turn.progress.lastCommand && isGuidanceOnly(clause.replace(/能不能(?:[帮替给]我?)?\s*$/u, ""))) {
          turn.interimGuidance = true;
          if ([...this.pendingCommands.values()].some(entry => entry.preview === "begin" && entry.action.kind === "type")) {
            this.cuaRunner?.abortActive("superseded");
          }
        }
      }
      if (isContinuationSpeech(text)) this.pendingContinuationSteering = this.liveTurn;
      return;
    }

    if (!stabilizedText) return;

    if (!this.earlyClauseTurn) {
      const split = extractCompletedLeadingClause(stabilizedText);
      const action = split ? this.routeInstant(split.firstClause) : undefined;
      if (action) {
        const key = JSON.stringify(action);
        this.pushTrace({ kind: "speech.early_clause", clause: split!.firstClause, actionKind: action.kind });
        const turn = this.newTurn(text, key);
        this.earlyClauseTurn = turn;
        this.startInstant(action, turn);
        return;
      }
    }

    const hint = extractTargetLabelHint(stabilizedText);
    if (hint && this.pendingCommands.size === 0 && this.pendingConfirms.size === 0) {
      void this.speculativelyPrePositionCursor(hint);
    }
  }

  private async speculativelyPrePositionCursor(hint: string): Promise<void> {
    const frame = this.latestLiveFrame();
    if (!frame || this.closed || this.activeAutomationToken !== null || this.activeToolCalls.size > 0) {
      return;
    }
    const hoverKey = `${frame.frameId}:${hint.toLowerCase()}`;
    if (this.lastSpeculativeHoverKey === hoverKey) return;

    const { runner } = this.ensureCuaRunner();
    let snapshot = runner.ax.current(frame);
    if (!snapshot) {
      if (this.axSpeculativeInspectFrameId === frame.frameId) return;
      this.axSpeculativeInspectFrameId = frame.frameId;
      const controller = new AbortController();
      this.speculativeHoverController = controller;
      try {
        await runner.ax.inspect(this.dispatchActionAndAwaitResult({
          discardLocal: true,
          basisFrameId: frame.frameId,
          basisCaptureNtpMs: frame.captureNtpMs,
          displayGeneration: frame.displayGeneration,
          action: { kind: "inspect", localOnly: true },
          signal: controller.signal,
        }));
      } finally {
        if (this.speculativeHoverController === controller) {
          this.speculativeHoverController = undefined;
        }
      }
      const currentFrame = this.latestLiveFrame();
      if (!currentFrame || controller.signal.aborted || this.activeAutomationToken !== null || this.activeToolCalls.size > 0) {
        return;
      }
      snapshot = runner.ax.current(currentFrame);
    }
    const targetFrame = this.latestLiveFrame();
    if (!snapshot || !targetFrame) return;

    const control = SemanticResolver.resolve(hint, snapshot.controls);
    if (!control) return;

    const point: NormalizedPoint = {
      x: Math.round((control.bounds.x1 + control.bounds.x2) / 2),
      y: Math.round((control.bounds.y1 + control.bounds.y2) / 2),
    };
    const moveAction: DesktopAction = { kind: "move", point };
    if (!this.fence.validateDispatch(targetFrame.frameId, targetFrame.displayGeneration, moveAction).allowed) {
      return;
    }

    this.lastSpeculativeHoverKey = `${targetFrame.frameId}:${hint.toLowerCase()}`;
    const controller = new AbortController();
    this.speculativeHoverController = controller;
    this.pushTrace({ kind: "speech.speculative_hover", hint, title: control.title, point });
    try {
      await this.dispatchActionAndAwaitResult({
        basisFrameId: targetFrame.frameId,
        basisCaptureNtpMs: targetFrame.captureNtpMs,
        displayGeneration: targetFrame.displayGeneration,
        action: moveAction,
        intent: `Pre-position pointer on ${control.title}`,
        signal: controller.signal,
      });
    } finally {
      if (this.speculativeHoverController === controller) {
        this.speculativeHoverController = undefined;
      }
    }
  }

  private async handleText(text: string, timing?: ExecutionTiming): Promise<void> {
    if (!this.acceptRequest(text, false, timing)) await this.supervisor.sendText(text);
  }

  private applyFinalStepLimit(turn: LiveTurn, text: string): void {
    const progress = turn.progress!;
    const limited = progress.paused === "step_limit" && progress.stepLimit !== undefined;
    progress.stepLimit = remainingSteps(executionStepLimit(text), limited ? turn.rounds ?? 0 : 0);
    if (progress.stepLimit !== undefined || limited) turn.joinedInput = this.inputTurn;
    // The tool may have already stopped at its provisional limit before its transcript arrived.
    if (limited && (progress.stepLimit === undefined || progress.stepLimit > 0) &&
        isDesktopActionRequest(text) && requiresGoalVerification(text)) {
      void this.checkMissedActionRequest({ text: turn.goal });
    }
  }

  private handleLiveTranscript(text: string, afterDesktopTool?: boolean): void {
    this.lastSpeculativeHoverKey = undefined;
    const turn = this.liveTurn;
    const sameInput = turn?.inputTurn === this.inputTurn && this.takeoverTurn !== this.inputTurn;
    const split = sameInput && turn.toolFirst && extractCompletedLeadingClause(text);
    const leading = split && this.turnKey(split.firstClause);
    // Qwen marks a late transcript after automation. An open-only tool can also precede its own clause.
    if ((afterDesktopTool || sameInput && turn.progress?.work?.awaitingInput ||
        leading && (leading === turn.key || leading === turn.leadingKey)) && !isAbortOrCorrectionSpeech(text)) {
      if (!sameInput) return;
      if (isGuidanceOnly(text) || ambiguousStepLimit.test(text)) {
        this.acceptRequest(text, true);
        return;
      }
      this.interimText = undefined;
      this.interimReference = undefined;
      if (turn.toolFirst && turn.progress && !turn.progress.work) {
        if ((turn.result === this.activeAutomationPromise || turn.progress.paused) && classifyTaskInterjection(text)) {
          turn.toolFirst = false;
          this.acceptRequest(text, true);
          return;
        }
        // A tail on its own depends on the first action's receipt.
        if (isContinuationSpeech(text) && isDesktopActionRequest(text) && !text.includes(turn.goal)) {
          turn.toolFirst = false;
          turn.joinedInput = this.inputTurn;
          void this.checkMissedActionRequest({ text }, turn);
          return;
        }
      }
      if (turn === this.earlyClauseTurn && turn.hasDependentTool) {
        turn.goal = text;
        turn.toolFirst = false;
      } else if (turn.toolFirst || turn === this.earlyClauseTurn) {
        const previous = turn.goal;
        turn.toolFirst = false;
        turn.goal = text;
        turn.joinedInput = this.inputTurn;
        const progress = turn.progress;
        if (progress) {
          progress.goal = text;
          if (progress.work) delete progress.work.awaitingInput;
          else {
            const route = documentRoute(text);
            if (route && turn.result === this.activeAutomationPromise) {
              progress.work = createDocumentWork(route.delivery);
              if ([...this.pendingCommands.values()].some(entry => isMutatingAction(entry.action))) {
                progress.paused = progress.submitted ? "uncertain" : "document_check";
              }
              this.cuaRunner?.abortActive("superseded");
            } else if (previous !== text) progress.currentStep = previous;
          }
          this.applyFinalStepLimit(turn, text);
          if (previous !== text) this.cuaRunner?.interruptWait();
        }
        if ((!progress || progress.completed && !progress.work) &&
            (turn === this.earlyClauseTurn || previous !== text && turn.leadingKey !== this.turnKey(text)) &&
            isDesktopActionRequest(text) && requiresGoalVerification(text)) {
          if (turn.controller) this.earlyClauseTurn = turn;
          void this.checkMissedActionRequest({ text }, turn);
        } else if (turn === this.earlyClauseTurn) this.finishEarlyClause(turn, true);
      }
      return;
    }
    this.acceptRequest(text, true, this.startTiming("transcriptFinal"));
  }

  private pauseTask(turn: LiveTurn, progress: DesktopTaskProgress): void {
    this.releaseLiveInput();
    this.pendingContinuationSteering = undefined;
    turn.joinedInput = this.inputTurn;
    if (turn.controller) {
      turn.controller.abort();
      turn.controller = undefined;
      progress.paused = "takeover";
      if (!turn.checkpoint) this.checkpointTurn(turn, "interrupt");
      this.checkpointTurn(turn, "pause");
      if (turn.finishOpen) turn.finishOpen({ kind: "paused", text: "已暂停" }, "paused", "user");
      else {
        turn.runId = ++this.runSequence;
        this.finishAutomation({ kind: "paused", text: "已暂停" }, taskSnapshot(turn, turn.runId, "paused", "user"));
      }
      this.freezeQueue(turn.checkpoint?.taskId);
    } else if (turn.result === this.activeAutomationPromise) {
      turn.pausing = {};
      progress.paused = progress.submitted ? "uncertain" : "takeover";
      this.cuaRunner?.abortActive("tool_cancelled");
    }
    this.onOperation?.({ stage: "task.input", turn: this.inputTurn, runId: turn.runId, status: "pause" });
  }

  private continueTask(turn: LiveTurn, resume: boolean): void {
    if (turn.pausing) {
      if (resume) turn.pausing.resumeInput = turn.joinedInput = this.inputTurn;
      return;
    }
    if (resume) {
      if (turn.progress?.work) this.pendingContinuationSteering = undefined;
      turn.joinedInput = this.inputTurn;
      this.onOperation?.({ stage: "task.input", turn: this.inputTurn, runId: turn.runId,
        status: turn.progress?.paused ? "resume" : this.activeAutomationPromise ? "running" : "idle" });
    }
    if (turn.progress?.paused === "uncertain" && !(resume && turn.progress.work?.pending?.kind === "write")) {
      this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: unverifiedAction });
    } else if (turn.progress?.paused && turn.result !== this.activeAutomationPromise) {
      const action = !turn.restarting && !turn.progress.work && !turn.progress.lastCommand && this.routeInstant(turn.goal);
      if (action) {
        turn.progress.paused = undefined;
        this.startInstant(action, turn);
        return;
      }
      if (!turn.checkpoint || turn.progress.paused === "step_limit" && !turn.progress.steering) delete turn.progress.stepLimit;
      void this.checkMissedActionRequest({ text: turn.goal });
    }
  }

  private handleTaskControl(control: TaskControl): void {
    if (control.taskId !== undefined && control.runId === undefined) {
      this.selectPending(control.taskId, control.action);
      return;
    }
    const turn = this.liveTurn;
    if (!turn?.progress || !turn.runId || control.runId !== turn.runId ||
        control.taskId !== undefined && control.taskId !== turn.view?.taskId) return;
    this.supervisor.touchActivity();
    if (control.action === "pause" && (turn.controller || turn.result === this.activeAutomationPromise)) this.pauseTask(turn, turn.progress);
    if (control.action === "resume" && (turn.pausing || turn.progress.paused)) this.continueTask(turn, true);
    if (control.action === "dismiss" && (turn.controller || turn.result === this.activeAutomationPromise || turn.progress.paused)) {
      this.abortActiveLiveAndCuaTasks("停止");
    }
  }

  private taskChange(text: string): boolean | undefined {
    const turn = this.liveTurn;
    if (!this.managed) return;
    const change = classifyTaskChange(text, turn?.goal);
    if (turn && !turn.result && !turn.toolFirst && turn.inputTurn !== this.inputTurn && turn.inputTurn !== this.takeoverTurn && isDesktopActionRequest(turn.goal)) {
      // A second utterance can retire Live before it calls the first, already authorized tool.
      if (change === "queue" || change === "refine" || classifyTaskInterjection(text) ||
          change === "none" && planRequest(text).intent === "answer" && !this.routeInstant(text)) {
        this.trackActionRequest();
        this.trackFieldRequest();
        if (isFieldEntryRequest(turn.goal)) void this.checkMissedFieldRequest({ text: turn.goal });
        else void this.checkMissedActionRequest({ text: turn.goal });
      } else if (change === "insert" || change === "insertAndReturn" || change === "pause" ||
          change === "none" && !this.continuesTurn(text) && (isDesktopActionRequest(text) || this.routeInstant(text))) {
        turn.progress = { goal: turn.goal, paused: "takeover" };
        turn.result = Promise.resolve({ status: "ok" });
        this.checkpointTurn(turn, "interrupt");
        if (change === "pause") {
          this.checkpointTurn(turn, "pause");
          turn.runId = ++this.runSequence;
          this.finishAutomation({ kind: "paused", text: "已暂停" }, taskSnapshot(turn, turn.runId, "paused", "user"));
        }
      }
    }
    const working = turn?.result && (turn.result === this.activeAutomationPromise || turn.progress?.paused || turn.controller);
    if (!working && !this.pendingTurns.size) return;
    const name = /^继续(?:任务)?\s*([^，。！？,!?]+?)[。！!]*$/u.exec(text)?.[1];
    const matches = name ? [...this.pendingTurns.values()].filter(t => t.goal === name || checkpointTitle(t.checkpoint!) === name) : [];
    if (change === "resume" || matches.length) {
      const id = /^继续(?:任务)?\s*#?(\d+)[。！!]?$/u.exec(text)?.[1];
      if (!id && !matches.length && working) return;
      const selected = id ? this.pendingTurns.get(Number(id)) : matches.length === 1 && (!working || turn.goal !== name) ? matches[0] :
        !working && !matches.length && this.pendingTurns.size === 1 ? this.pendingTurns.values().next().value : undefined;
      this.inputWhileWorking = "control";
      if (selected) this.startPending(selected);
      else if (id && working && Number(id) === turn.checkpoint?.taskId) this.continueTask(turn, true);
      else this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "请按编号选择要继续的任务" });
      return true;
    }
    if (!working) return;
    if (turn.controller) turn.progress ??= { goal: turn.goal };
    if (!turn.progress) return;
    if (change === "queue" || change === "insert" || change === "insertAndReturn" || change === "replace") {
      const goal = taskChangeGoal(text, change);
      if (planRequest(goal).intent !== "act" && !this.routeInstant(goal)) {
        this.inputWhileWorking = "answer";
        return false;
      }
      this.inputWhileWorking = "control";
      this.interimText = undefined;
      this.pendingContinuationSteering = undefined;
      this.supervisor.touchActivity();
      if (!turn.checkpoint && !this.checkpointTurn(turn, "interrupt")) {
        this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "无法保存当前任务，未切换" });
        return true;
      }
      let next: LiveTurn;
      try {
        next = this.newPending(goal, change === "queue" ? turn.checkpoint!.taskId : undefined);
      } catch {
        this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "无法保存新任务" });
        return true;
      }
      if (change === "queue") {
        this.pendingTurns.set(next.checkpoint!.taskId, next);
        this.publishPending(this.inputId);
      } else {
        if (change === "replace") this.abortActiveLiveAndCuaTasks("停止");
        this.startPending(next, change === "insertAndReturn");
      }
      return true;
    }
    if (change === "refine" && isAbortOrCorrectionSpeech(text)) {
      const steering = taskChangeGoal(text, change);
      if (turn.progress.work) reviseDocumentWork(turn.progress.work, steering);
      turn.progress.steering = turn.lastSteering = steering;
      this.pauseTask(turn, turn.progress);
      this.continueTask(turn, true);
      this.inputWhileWorking = "control";
      return true;
    }
    if (change === "none" && !classifyTaskInterjection(text) && !this.continuesTurn(text) && !this.routeInstant(text)) {
      const plan = planRequest(text);
      if (plan.intent === "annotate" || plan.intent === "answer") {
        if (this.takeoverTurn === this.automationTurn) this.cuaRunner?.stopPointerRecovery();
        this.inputWhileWorking = "answer";
        return false;
      }
    }
  }

  private acceptRequest(text: string, speech: boolean, timing?: ExecutionTiming): boolean {
    const alreadyAborted = speech && this.interimAborted;
    this.interimAborted = false;
    const handled = this.taskChange(text);
    if (handled !== undefined) return handled;
    if (isAbortOrCorrectionSpeech(text)) {
      if (!alreadyAborted) this.abortActiveLiveAndCuaTasks(text);
      const replacement = correction.exec(text);
      if (!replacement?.[1] || this.liveTurn) return !replacement;
      text = replacement[1];
    }
    this.inputPlan = planRequest(text);
    const action = this.routeInstant(text);
    const key = this.turnKey(text, action);
    if (ambiguousStepLimit.test(text) && this.inputPlan.intent === "act") {
      const next = this.newTurn(text, key);
      this.trackFieldRequest();
      this.trackActionRequest();
      const detail = "请确认限制的是执行轮数还是处理的项目数量";
      next.joinedInput = this.inputTurn;
      next.result = Promise.resolve({ status: "skipped_stale", detail });
      this.finishAutomation({ kind: "info", text: detail });
      return true;
    }
    const kind = requestedReference(text);
    const incoming = speech && this.interimReference?.kind === kind ? this.interimReference : undefined;
    this.interimReference = undefined;
    this.interimText = undefined;
    const turn = this.liveTurn;
    const resume = isBareContinuation(text);
    if (!resume && turn?.result && (turn.result === this.activeAutomationPromise || turn.controller || turn.progress?.paused)) {
      const progress = turn.progress;
      if (progress && isPauseRequest(text)) {
        this.pauseTask(turn, progress);
        return true;
      }
      const work = progress?.work;
      const input = classifyTaskInterjection(text);
      if (input === "ack" || (input === "steer" && progress)) {
        if (work || input === "steer") this.pendingContinuationSteering = undefined;
        if (input === "steer" && progress && (text !== turn.lastSteering || !progress.steering && !this.cuaRunner?.isWaiting)) {
          if (work) reviseDocumentWork(work, text);
          turn.lastSteering = text;
          progress.steering = progress.steering ? [progress.steering, text].join("\n") : text;
          this.cuaRunner?.interruptWait();
        }
        turn.joinedInput = this.inputTurn;
        this.onOperation?.({ stage: "task.input", turn: this.inputTurn, runId: turn.runId, status: input });
        return true;
      }
    }
    if (turn && (!turn.toolFirst || turn.key !== key || turn.reference !== incoming)) turn.reference = undefined;
    if (resume || this.uncertainRepeat(text, key)) {
      this.supervisor.touchActivity();
      if (turn?.result && (turn.pausing || turn.progress?.paused || resume && !action)) {
        this.continueTask(turn, resume);
      } else if (action && !this.activeAutomationPromise && !this.activeToolCalls.size) {
        this.startInstant(action, this.newTurn(text, key), timing);
      }
      return true;
    }
    if (speech && turn?.key === key && (turn.toolFirst || turn === this.earlyClauseTurn)) {
      turn.toolFirst = false;
      if (turn.progress && turn.inputTurn === this.inputTurn && this.takeoverTurn !== this.inputTurn) this.applyFinalStepLimit(turn, text);
      if (turn === this.earlyClauseTurn) this.finishEarlyClause(turn, true);
      return true;
    }
    this.speculativeHoverController?.abort();
    if (!action && turn?.result && this.continuesTurn(text)) {
      if (turn === this.earlyClauseTurn) turn.goal = text;
      this.pendingContinuationSteering = turn;
      this.trackActionRequest(text);
      return false;
    }

    if (turn && !this.parkTask(turn)) {
      this.inputWhileWorking = "control";
      this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: "无法保存当前任务，未切换" });
      this.pauseTask(turn, turn.progress!);
      return true;
    }
    const next = this.newTurn(text, key);
    next.reference = incoming ?? (kind && { kind });
    this.trackFieldRequest(text);
    this.trackActionRequest(action ? undefined : text);
    this.onOperation?.({ stage: "route", turn: this.inputTurn,
      reason: action ? "shortcut" : this.actionRequest || this.fieldRequest ? "live" : isGuidanceOnly(text) ? "answer_only" : "undecided" });
    if (!action) return false;
    // Local text shortcuts skip Live.sendText, which normally retires the prior response.
    if (!speech) this.supervisor.cancelActiveToolCalls();
    this.startInstant(action, next, timing);
    return true;
  }

  private currentInstruction(): string | undefined {
    if (this.speechPending) return this.interimText ?? this.earlyClauseTurn?.goal;
    const turn = this.liveTurn;
    return turn && !turn.toolFirst && (!turn.result || turn === this.earlyClauseTurn) ? turn.goal : undefined;
  }

  // A Live tool and its input transcription can arrive in either order.
  private matchLiveTool(call: LiveToolCall, signal: AbortSignal, document: boolean, timing?: ExecutionTiming): Promise<InstantResult> | undefined {
    const url = call.name === "open_application_or_url" && typeof call.args.url === "string" && call.args.url.trim();
    const text = call.name === "run_desktop_automation" ? call.args.goal
      : url || (call.name === "open_application_or_url" && !call.args.url && typeof call.args.appName === "string"
        ? `open ${call.args.appName}` : undefined);
    if (typeof text !== "string") return;
    const action = url ? undefined : this.routeInstant(text);
    const key = this.turnKey(text, action);
    const turn = this.liveTurn;
    // A timed-out Qwen transcript can still turn this tool into an acknowledgement or correction.
    if (this.speechPending && turn?.result && (turn.waitNotice && this.cuaRunner?.isWaiting ||
        turn.inputTurn !== this.inputTurn && (turn.result === this.activeAutomationPromise || turn.progress?.paused) &&
        (!this.interimText || classifyTaskInterjection(this.interimText)))) turn.joinedInput = this.inputTurn;
    // A Live echo of this input must share the original task, even with a paraphrased goal.
    const joined = turn?.joinedInput === this.inputTurn;
    if (this.uncertainRepeat(text, key) || (joined && turn.progress?.paused === "uncertain")) {
      return Promise.resolve({ status: "skipped_stale", detail: unverifiedAction });
    }
    if (joined) return turn.result;
    // A rejected, interrupted or stale tool-only attempt may be retried even before IDLE.
    if (turn?.key === key && turn.result && !(document && turn === this.earlyClauseTurn) && (!url || turn.browser === (call.args.appName ?? "")) &&
        (!turn.toolFirst || turn.controller || this.activeAutomationPromise === turn.result ||
          !turn.ended && (!turn.progress || turn.progress.completed))) {
      const { controller } = turn;
      if (controller) signal.addEventListener("abort", () => controller.abort(), { once: true });
      return turn.result;
    }
    if (isBareContinuation(text)) {
      this.acceptRequest(text, true, timing);
      return this.liveTurn?.result ?? Promise.resolve({ status: "cancelled_by_user" });
    }
    if (this.interrupted(key, true)) {
      return Promise.resolve({ status: "cancelled_by_user" });
    }
    if (url) return;
    if (document) {
      if (turn && turn === this.earlyClauseTurn) this.pendingContinuationSteering = turn;
      return;
    }
    if (!action && turn?.result && this.continuesTurn(text)) this.pendingContinuationSteering = turn;
    if (this.pendingContinuationSteering) return;
    if (action?.kind === "authorize_open") {
      const next = this.openTurn(text, key);
      const result = this.startInstant(action, next, timing);
      const controller = next.controller!;
      signal.addEventListener("abort", () => controller.abort(), { once: true });
      return result;
    }
  }

  private openTurn(text: string, key: string, prior?: LiveTurn): LiveTurn {
    const turn = this.liveTurn;
    if (!prior && turn?.key === key && !turn.ended) return turn;
    // Live can split one complete request into an open and a dependent automation.
    const goal = this.interimText ?? (!turn?.result ? turn?.goal : undefined);
    const first = goal && extractCompletedLeadingClause(goal)?.firstClause;
    if ((!first || this.turnKey(first) !== key) && !(goal && isDocumentRequest(goal))) {
      return this.newTurn(text, key, true, prior);
    }
    const next = this.interimText ? this.newTurn(this.interimText, key, true) : turn!;
    next.key = key;
    return this.earlyClauseTurn = this.pendingContinuationSteering = next;
  }

  private finishInstant(turn: LiveTurn, result: InstantResult, receipt = openReceipt(result)): void {
    if (result.status !== "ok") turn.ended = true;
    if (turn === this.earlyClauseTurn) turn.earlyReceipt = receipt;
    else if (turn.finishOpen) turn.finishOpen(receipt);
    else this.finishAutomation(receipt);
  }

  private startInstant(action: InstantAction, turn: LiveTurn, timing?: ExecutionTiming): Promise<InstantResult> {
    this.supervisor.touchActivity();
    const controller = turn.controller = new AbortController();
    if (turn.checkpoint) {
      turn.runId = ++this.runSequence;
      turn.finishOpen = this.beginAutomation(turn.goal, turn.runId);
      if (!this.checkpointTurn(turn, "activate")) {
        turn.finishOpen({ kind: "paused", text: "无法保存进度，已暂停" }, "paused", "offline");
        return turn.result = Promise.resolve({ status: "error" });
      }
    } else if (action.kind === "authorize_open") turn.finishOpen = this.beginAutomation(turn.goal);
    return turn.result = this.executeInstant(action, controller.signal, timing).then(result => {
      if (turn.controller !== controller) return { status: "cancelled_by_user" } as const;
      turn.controller = undefined;
      if (controller.signal.aborted || this.liveTurn !== turn) {
        if (!turn.progress?.paused) turn.finishOpen?.();
        return { status: "cancelled_by_user" } as const;
      }
      if (result.status === "ok") {
        if (action.kind === "authorize_open") turn.openedApp = action.appName;
        if (turn !== this.earlyClauseTurn) this.instantRouter.recordSuccess(action);
      } else {
        this.sendEnvelope({
          type: "voice.transcript", role: "assistant", final: true,
          text: result.detail || result.status,
        });
      }
      if (turn.checkpoint) {
        const success = result.status === "ok" && this.checkpointTurn(turn, "finish");
        if (!success) {
          this.checkpointTurn(turn, "pause");
          turn.progress!.paused = "takeover";
        }
        turn.finishOpen?.(success ? action.kind === "authorize_open" ? openReceipt(result) : undefined :
          { kind: "paused", text: "操作未完成" }, success ? "done" : "paused");
        this.finishDependency(turn, success);
      } else if (action.kind === "authorize_open") this.finishInstant(turn, result);
      else if (result.status !== "ok") this.finishInstant(turn, result, { kind: "error", text: "操作未完成" });
      return result;
    });
  }

  private async executeInstant(
    action: InstantAction | { kind: "open_application_or_url"; args: LiveToolCall["args"] },
    signal?: AbortSignal,
    timing?: ExecutionTiming,
  ): Promise<InstantResult> {
    if (this.inputCleanup) {
      await this.inputCleanup;
      if (signal?.aborted) return { status: "cancelled_by_user" };
    }
    let frame = this.fence.latestFrame();
    if (!frame) {
      const wait = this.firstFrameWait ??= new AbortController();
      const pending = signal ? AbortSignal.any([wait.signal, signal]) : wait.signal;
      frame = await this.ensureCuaRunner().runner.waitForValidFrame(this.cuaFreshFrameTimeoutMs ?? 1000, pending);
      if (pending.aborted) return { status: "cancelled_by_user" };
    }
    if (!frame) return { status: "skipped_stale", detail: "No current screen frame available." };
    if (action.kind === "authorize_open" && !supportsAuthorizeOpen(frame)) {
      return { status: "skipped_stale", detail: "Client cannot authorize application opens." };
    }
    if (action.kind === "authorize_open" || action.kind === "open_application_or_url") {
      try {
        const args = action.kind === "authorize_open" ? action : action.args;
        return await this.ensureCuaRunner().runner.openApplicationOrUrl(args, frame, signal, timing?.command(0, 0));
      } catch (error) {
        return { status: "error", detail: error instanceof Error ? error.message : String(error) };
      }
    }
    if (!this.fence.validateDispatch(frame.frameId, frame.displayGeneration, action).allowed) {
      return { status: "skipped_stale", detail: "No current screen frame available." };
    }
    const { status, detail } = await this.dispatchActionAndAwaitResult({
      onTiming: timing?.command(0, 0),
      action, signal, basisFrameId: frame.frameId, basisCaptureNtpMs: frame.captureNtpMs,
      displayGeneration: frame.displayGeneration,
    });
    return { status, ...(detail ? { detail } : {}) };
  }

  private isActive(full = false): boolean {
    if (this.closed) return false;
    if (!this.managed || isManagedSessionCurrent(this.managed, full)) return true;
    this.ws.terminate();
    void this.teardown();
    return false;
  }

  private sendEnvelope(envelope: ServerEnvelope): boolean {
    if (envelope.type !== "voice.audio") {
      if (envelope.type === "command.dispatch") {
        this.pushTrace({
          kind: "command.dispatch",
          commandId: envelope.commandId,
          op: envelope.op,
          actionKind: envelope.action.kind,
          action: envelope.action,
          intent: envelope.intent,
        });
      } else if (envelope.type === "voice.transcript" && envelope.final) {
        this.pushTrace({
          kind: "voice.transcript",
          role: envelope.role,
          text: envelope.text,
        });
      } else if (envelope.type === "session.error") {
        this.pushTrace({
          kind: "session.error",
          code: envelope.code,
          message: envelope.message,
        });
      }
    }
    if (!this.isActive(envelope.type === "command.dispatch") || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(envelope));
      if (this.execution?.timing && envelope.type === "command.dispatch" && envelope.op !== "cancelled") {
        const pending = this.pendingCommands.get(envelope.commandId);
        pending?.onTiming?.(!pending.preview ? "dispatch" : envelope.op === "begin" ? "previewBegin"
          : envelope.op === "delta" ? "previewDelta" : "previewReady");
      }
      return true;
    } catch {
      // Ignore send races on closing socket.
      return false;
    }
  }

  private async handleRawMessage(rawData: WebSocket.RawData): Promise<void> {
    if (!this.isActive()) {
      return;
    }

    let parsedJson: unknown;
    try {
      const text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : Array.isArray(rawData)
              ? Buffer.concat(rawData).toString("utf8")
              : Buffer.from(rawData).toString("utf8");
      parsedJson = JSON.parse(text);
    } catch {
      this.sendEnvelope({
        type: "session.error",
        code: "INVALID_JSON",
        message: "Failed to parse JSON client message.",
      });
      return;
    }

    const validated = ClientEnvelopeSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.sendEnvelope({
        type: "session.error",
        code: "INVALID_ENVELOPE",
        message: validated.error.issues.map((i) => i.message).join("; "),
      });
      return;
    }

    const { type } = validated.data;
    if (this.managed && (type === "session.start" || type === "input.text" || type === "confirm.decision") &&
        !this.isActive(true)) return;
    await this.handleEnvelope(validated.data);
  }

  private async handleEnvelope(msg: ClientEnvelope): Promise<void> {
    if (msg.type === "session.start") {
      if (this.started || this.startPromise !== null) {
        this.sendEnvelope({
          type: "session.error",
          code: "SESSION_ALREADY_STARTED",
          message: "session.start has already been received for this connection.",
        });
        return;
      }
      const p = this.handleSessionStart(msg);
      this.startPromise = p;
      try {
        await p;
      } finally {
        if (!this.started && this.startPromise === p) {
          this.startPromise = null;
        }
      }
      return;
    }

    if (!this.started && this.startPromise !== null) {
      await this.startPromise;
    }

    if (this.closed) {
      return;
    }

    if (!this.started) {
      this.sendEnvelope({
        type: "session.error",
        code: "SESSION_NOT_STARTED",
        message: "Send session.start before streaming media or inputs.",
      });
      return;
    }

    switch (msg.type) {
      case "media.frame": {
        const previous = this.fence.latestFrame();
        if (previous && (msg.frameId <= previous.frameId || msg.displayGeneration < previous.displayGeneration)) break;
        const frame: RecordedFrame = {
          frameId: msg.frameId,
          captureNtpMs: msg.captureNtpMs,
          ...(msg.sentAtNtpMs !== undefined ? { sentAtNtpMs: msg.sentAtNtpMs } : {}),
          displayGeneration: msg.displayGeneration,
          widthPx: msg.widthPx,
          heightPx: msg.heightPx,
          jpegBase64: msg.jpegBase64,
          ...(msg.changedRect ? { changedRect: msg.changedRect } : {}),
          ...(msg.busyAnimation !== undefined ? { busyAnimation: msg.busyAnimation } : {}),
          ...(msg.frontmostBundleId ? { frontmostBundleId: msg.frontmostBundleId } : {}),
          ...(msg.activeBrowser ? { activeBrowser: msg.activeBrowser } : {}),
          ...(msg.supportsApplicationOpened ? { supportsApplicationOpened: true } : {}),
          ...(msg.displays ? { displays: msg.displays } : {}),
          ...(msg.activeDisplayId !== undefined
            ? { activeDisplayId: msg.activeDisplayId }
            : {}),
          ...(msg.mouseDisplayId !== undefined
            ? { mouseDisplayId: msg.mouseDisplayId }
            : {}),
          ...(msg.isPeekingDisplay !== undefined
            ? { isPeekingDisplay: msg.isPeekingDisplay }
            : {}),
        };
        // Always record every incoming frame in CausalFrameFence for CuaRunner & visual stamping!
        this.fence.recordFrame(frame);
        for (const check of this.liveFrameChecks) check();
        if (previous && frame.displayGeneration !== previous.displayGeneration) {
          if (this.activeAutomationPromise) this.onOperation?.({
            stage: "effect", turn: this.automationTurn, runId: this.liveTurn?.runId, reason: "target_changed",
          });
          this.invalidateStalePendingDispatches({ isEscapeNack: false });
        }
        this.cuaRunner?.notifyFrameRecorded(frame);

        // Only Live backs off during animation. CUA still sees every recorded frame.
        const now = Date.now();
        const intervalMs = frame.busyAnimation
          ? Math.max(this.liveFrameMinIntervalMs, 1500)
          : this.liveFrameMinIntervalMs;
        if (now - this.lastLiveFrameSentAtMs >= intervalMs) {
          this.lastLiveFrameSentAtMs = now;
          try {
            const { frameId, displayGeneration, captureNtpMs } = frame;
            await this.supervisor.sendVideoFrame(msg.jpegBase64, "image/jpeg", { frameId, displayGeneration, captureNtpMs });
          } catch (error) {
            this.reportUpstreamError("LIVE_VIDEO_SEND_FAILED", error);
          }
        }
        break;
      }

      case "media.played": {
        this.supervisor.acknowledgePlayback(msg.playbackId);
        break;
      }

      case "media.audio": {
        try {
          await this.supervisor.sendAudio(msg.pcm16Base64, msg.sampleRate);
        } catch (error) {
          this.reportUpstreamError("LIVE_AUDIO_SEND_FAILED", error);
        }
        break;
      }

      case "media.audio_end": {
        try {
          await this.supervisor.sendAudioEnd();
        } catch (error) {
          this.reportUpstreamError("LIVE_AUDIO_END_FAILED", error);
        }
        break;
      }

      case "task.control":
        this.handleTaskControl(msg);
        break;

      case "memory.control": {
        if (!this.managed || !this.isActive(true)) break;
        try {
          let deleted = 0;
          if (msg.action === "clearCompleted") deleted = this.taskStore.clearCompletedHistory();
          if (msg.action === "deleteNote" && msg.path) deleted = this.taskStore.deleteSharedNote(msg.path);
          this.sendEnvelope({ type: "memory.result", deleted, notes: this.taskStore.sharedNotePaths() });
        } catch {
          this.sendEnvelope({ type: "session.error", code: "MEMORY_CONTROL_FAILED", message: "Check local memory again." });
        }
        break;
      }

      case "input.text": {
        this.beginInput("text", msg.inputId);
        this.speechInvalidated = true;
        const routine = parseRoutineCommand(msg.text);
        const timing = this.startTiming("textAccepted", routine ? this.cuaAdapter?.routeKind ?? "manual" : "live");
        if (routine) {
          this.supervisor.cancelActiveToolCalls();
          this.trackFieldRequest();
          this.trackActionRequest();
          this.clearTurn();
          this.supervisor.touchActivity();
          const finish = this.beginAutomation(routine.goal ? "Save routine" : "Run routine");
          const outcome = await this.ensureCuaRunner().runner.run({ goal: routine.goal ?? "", routine }, timing);
          finish(outcome.status === "ok"
            ? { kind: "success", text: routine.goal ? "流程已保存" : "流程已完成" }
            : { kind: "error", text: routine.goal ? "流程保存失败" : "流程执行失败" });
          this.sendEnvelope({ type: "voice.transcript", role: "assistant", final: true, text: outcome.summary });
          break;
        }
        const inputTurn = this.inputTurn;
        try {
          await this.handleText(msg.text, timing);
        } catch (error) {
          if (this.inputTurn === inputTurn && this.takeoverTurn !== inputTurn) {
            this.reportUpstreamError("LIVE_TEXT_SEND_FAILED", error, msg.inputId);
          }
        }
        break;
      }

      case "input.nack": {
        if (msg.scope !== "escape" && this.liveTurn?.controller && this.inputCleanup) {
          const turn = this.liveTurn;
          this.pauseTask(turn, turn.progress ??= { goal: turn.goal });
        }
        if (this.inputWhileWorking === "answer") this.cuaRunner?.stopPointerRecovery();
        this.freezeQueue(this.liveTurn?.checkpoint?.taskId);
        if (this.liveTurn?.pausing) delete this.liveTurn.pausing.resumeInput;
        if (msg.scope === "escape" || (this.takeoverTurn !== this.inputTurn &&
            (this.activeAutomationToken || this.pendingCommands.size || this.activeToolCalls.size ||
             this.actionRequest || this.fieldRequest || this.speechPending ||
             this.liveTurn?.toolFirst && this.liveTurn.inputTurn === this.inputTurn))) {
          this.takeoverTurn = this.inputTurn;
          this.onOperation?.({ stage: "cancel", turn: this.inputTurn, reason: msg.scope });
        }
        this.speechInvalidated = true;
        this.liveInputHeld = false;
        if (msg.scope === "escape") {
          this.clearTurn(true);
          this.supervisor.cancelActiveToolCalls();
        }
        this.pendingContinuationSteering = undefined;
        this.earlyClauseTurn?.finishOpen?.();
        this.earlyClauseTurn?.controller?.abort();
        this.earlyClauseTurn = undefined;
        this.speculativeHoverController?.abort();
        if (msg.scope === "escape" || !this.fieldRequest?.check || !this.liveTurn?.progress?.target) this.trackFieldRequest();
        if (msg.scope === "escape" || !this.actionRequest?.check) this.trackActionRequest();
        this.supervisor.touchActivity();
        this.firstFrameWait?.abort();
        this.firstFrameWait = undefined;
        this.fence.recordNack({
          revision: msg.revision,
          latestValidFrameId: msg.latestValidFrameId,
          scope: msg.scope,
          observedAtNtpMs: msg.observedAtNtpMs,
        });
        this.invalidateStalePendingDispatches({
          isEscapeNack: msg.scope === "escape",
        });
        this.cuaRunner?.notifyNack(msg);
        break;
      }

      case "command.result": {
        this.pushTrace({
          kind: "command.result",
          commandId: msg.commandId,
          status: msg.status,
          ...(msg.detail ? { detail: msg.detail } : {}),
          ...(msg.newDisplayGeneration !== undefined
            ? { newDisplayGeneration: msg.newDisplayGeneration }
            : {}),
        });
        const pending = this.pendingCommands.get(msg.commandId);
        if (pending) {
          pending.onTiming?.("result", msg.status);
          if (msg.actionCompletedAtNtpMs !== undefined &&
              msg.actionCompletedAtNtpMs > (this.lastAction?.completedAtNtpMs ?? 0)) {
            this.lastAction = { frameId: pending.basisFrameId, completedAtNtpMs: msg.actionCompletedAtNtpMs };
          }
          // An interrupted client may report the prefix before its NACK or new display frame.
          if (pending.preview === "begin" || (pending.preview === "ready" && msg.status !== "ok")) {
            this.sendEnvelope({
              type: "command.dispatch", commandId: msg.commandId, op: "cancelled",
              basisFrameId: pending.basisFrameId, basisCaptureNtpMs: pending.basisCaptureNtpMs,
              displayGeneration: pending.displayGeneration, action: pending.action, intent: pending.intent,
            });
          }
          this.pendingCommands.delete(msg.commandId);
          clearTimeout(pending.timer);
          if (pending.action.kind === "inspect" && !pending.action.includeUserReference) {
            // Older clients appended selected text to every changed tree.
            if (msg.axSnapshot) msg.axSnapshot = msg.axSnapshot.split("\nSelected text: ```\n", 1)[0];
            delete msg.userPoint;
          }
          pending.resolve(msg);
        }
        for (const [confirmId, confirmEntry] of this.pendingConfirms) {
          if (confirmEntry.commandId === msg.commandId && msg.status !== "ok") {
            this.pendingConfirms.delete(confirmId);
            clearTimeout(confirmEntry.timer);
            if (msg.status === "skipped_stale") {
              confirmEntry.resolve("skipped_stale");
            } else if (msg.status === "blocked_safety") {
              confirmEntry.resolve("blocked_safety");
            } else {
              confirmEntry.resolve("rejected");
            }
          }
        }
        break;
      }

      case "confirm.decision": {
        this.supervisor.touchActivity();
        const entry = this.pendingConfirms.get(msg.confirmId);
        if (entry) {
          this.pendingConfirms.delete(msg.confirmId);
          clearTimeout(entry.timer);
          entry.resolve(msg.approved ? "approved" : "rejected");
        }
        break;
      }
    }
  }

  private invalidateStalePendingDispatches(opts: { isEscapeNack: boolean }): void {
    for (const [confirmId, confirmEntry] of [...this.pendingConfirms.entries()]) {
      if (opts.isEscapeNack) {
        this.pendingConfirms.delete(confirmId);
        clearTimeout(confirmEntry.timer);
        this.sendEnvelope({
          type: "command.dispatch",
          commandId: confirmEntry.commandId,
          basisFrameId: confirmEntry.basisFrameId,
          basisCaptureNtpMs: confirmEntry.basisCaptureNtpMs,
          displayGeneration: confirmEntry.displayGeneration,
          op: "cancelled",
          ...(confirmEntry.intent ? { intent: confirmEntry.intent } : {}),
          action: confirmEntry.action,
        });
        confirmEntry.resolve("rejected");
        continue;
      }

      const check = this.fence.validateDispatch(
        confirmEntry.basisFrameId,
        confirmEntry.displayGeneration,
        confirmEntry.action,
      );
      if (!check.allowed) {
        this.pendingConfirms.delete(confirmId);
        clearTimeout(confirmEntry.timer);
        this.sendEnvelope({
          type: "command.dispatch",
          commandId: confirmEntry.commandId,
          basisFrameId: confirmEntry.basisFrameId,
          basisCaptureNtpMs: confirmEntry.basisCaptureNtpMs,
          displayGeneration: confirmEntry.displayGeneration,
          op: "cancelled",
          ...(confirmEntry.intent ? { intent: confirmEntry.intent } : {}),
          action: confirmEntry.action,
        });
        confirmEntry.resolve("skipped_stale");
      }
    }

    for (const [commandId, pending] of [...this.pendingCommands.entries()]) {
      // Live input needs the client's precise prefix, even after the frame became stale.
      if (pending.preview) continue;
      const check = this.fence.validateDispatch(
        pending.basisFrameId,
        pending.displayGeneration,
        pending.action,
      );
      if (!check.allowed) {
        this.pendingCommands.delete(commandId);
        clearTimeout(pending.timer);
        this.sendEnvelope({
          type: "command.dispatch",
          commandId,
          basisFrameId: pending.basisFrameId,
          basisCaptureNtpMs: pending.basisCaptureNtpMs,
          displayGeneration: pending.displayGeneration,
          op: "cancelled",
          ...(pending.intent ? { intent: pending.intent } : {}),
          ...(pending.userConfirmed ? { userConfirmed: true } : {}),
          action: pending.action,
        });
        pending.onTiming?.("effectUnknown", "skipped_stale");
        pending.onUncertainEffect?.();
        pending.resolve({
          type: "command.result",
          commandId,
          status: "skipped_stale",
          detail: "Cancelled stale in-flight command after frame invalidation.",
        });
      }
    }
  }

  private latestLiveFrame(after = this.lastAction): RecordedFrame | null {
    const frame = this.fence.latestFrame(after);
    return frame && frame.frameId >= this.fence.getMinimumValidFrameId() ? frame : null;
  }

  private afterToolFrame(basis: LiveFrameBasis, signal: AbortSignal, bundleId?: string): Promise<RecordedFrame | null> {
    // Client and gateway share the Mac clock. A host-only tool has no client completion timestamp.
    const action = this.lastAction;
    const after = action && action.completedAtNtpMs > basis.captureNtpMs
      ? action : { frameId: basis.frameId, completedAtNtpMs: bundleId ? basis.captureNtpMs : Date.now() };
    return new Promise(resolve => {
      const stop = AbortSignal.any([signal, AbortSignal.timeout(this.cuaFreshFrameTimeoutMs ?? 1000)]);
      const check = () => {
        const invalid = this.closed || stop.aborted || this.fence.getCurrentDisplayGeneration() !== basis.displayGeneration;
        const frame = invalid ? null : this.latestLiveFrame(after);
        if (!invalid && (!frame || bundleId && (frame.isPeekingDisplay || frame.frontmostBundleId?.toLowerCase() !== bundleId.toLowerCase()))) return;
        this.liveFrameChecks.delete(check);
        stop.removeEventListener("abort", check);
        resolve(frame);
      };
      this.liveFrameChecks.add(check);
      stop.addEventListener("abort", check);
      check();
    });
  }

  private async handleSessionStart(msg: SessionStartEnvelope): Promise<void> {
    if (this.requireGeminiApiKey) {
      const resolvedLive = resolveLiveProvider(
        process.env,
        this.configuredApiKey,
      );
      if (resolvedLive.apiKey.length === 0) {
        this.sendEnvelope({
          type: "session.error",
          code: "MISSING_API_KEY",
          message: resolvedLive.missingKeyMessage,
        });
        try {
          this.ws.close(
            1008,
            resolvedLive.provider === "aliyun"
              ? "Missing ALIYUN_API_KEY"
              : "Missing GEMINI_API_KEY",
          );
        } catch {
          // Ignore close errors.
        }
        await this.teardown();
        return;
      }
    }

    try {
      const { adapter: cuaAdapter } = this.ensureCuaRunner();
      const bootstrapMemory = this.taskStore.buildBootstrapMemoryContext(this.managed ? null : undefined);
      await this.supervisor.start({
        customInstructions: msg.customInstructions,
        ...(bootstrapMemory.length > 0 ? { memoryContext: bootstrapMemory } : {}),
        getMemoryContext: () => this.taskStore.buildBootstrapMemoryContext(this.managed ? null : undefined),
        voiceName: this.managed ? undefined : msg.voiceName,
        latestFrame: () => this.latestLiveFrame(),
        afterToolFrame: (basis, signal) => this.afterToolFrame(basis, signal),
        callbacks: {
          hasActiveDesktopTask: () => !!(this.activeAutomationPromise || this.liveTurn?.controller || this.liveTurn?.progress?.paused),
          onReady: () => { if (!this.activeAutomationPromise && !this.activeAutomationToken && !this.liveTurn?.progress?.paused) this.liveTurn = undefined; },
          onClose: () => this.disconnectTaskWait(),
          onGoAway: () => this.disconnectTaskWait(),
          onAudio: (pcm24Base64, playbackId) => {
            if (this.managed) {
              if (playbackId) this.supervisor.acknowledgePlayback(playbackId);
              return;
            }
            this.sendEnvelope({
              type: "voice.audio",
              pcm24Base64,
              ...(playbackId ? { playbackId } : {}),
            });
          },
          onTranscript: ({ role, text, final, stabilizedText, completedWithoutTools, afterDesktopTool, notice }) => {
            // A new speech turn can repeat the stopped request without an interim transcript.
            const freshSpeech = this.speechPending && !this.speechInvalidated;
            if (role === "user") {
              // Some providers only signal an interruption when a response is playing.
              if (!this.speechPending) {
                // Some providers deliver a tool and then the first transcript without a speech-start event.
                const turn = this.liveTurn;
                const toolFirst = turn?.toolFirst && turn.inputTurn === this.inputTurn && this.takeoverTurn !== this.inputTurn;
                this.beginInput("speech");
                if (toolFirst) turn.inputTurn = this.inputTurn;
              }
              if (final) this.speechPending = false;
            }
            if (final) this.onOperation?.({
              stage: "transcript", turn: this.inputTurn, source: role,
              status: completedWithoutTools ? "late" : afterDesktopTool ? "after_tool" : undefined,
            });
            if (role === "user" && final && !freshSpeech && this.interrupted(this.turnKey(text))) return;
            if (this.managed && role === "assistant" && !notice) {
              if (final) this.pendingAnswer = { text };
              return;
            }
            this.sendEnvelope({ type: "voice.transcript", role, text, final });
            if (role === "user") {
              if (!final) this.handleInterimLiveTranscript(text, stabilizedText);
              else if (!this.speechInvalidated || (!completedWithoutTools && this.inspectedTurn !== this.inputTurn) || isAbortOrCorrectionSpeech(text)) {
                const pending = this.liveTurn?.toolFirst && this.liveTurn.inputTurn === this.inputTurn ? this.liveTurn : undefined;
                const waitingEcho = afterDesktopTool && this.liveTurn?.joinedInput === this.inputTurn &&
                  this.liveTurn.inputTurn !== this.inputTurn;
                const readOnly = this.inspectedTurn === this.inputTurn && !pending;
                this.handleLiveTranscript(text, afterDesktopTool && !waitingEcho && !readOnly);
                if (pending?.runId && pending === this.liveTurn && !pending.toolFirst) {
                  this.onOperation?.({ stage: "task.input", turn: this.inputTurn, runId: pending.runId, status: "transcript" });
                }
                if ((completedWithoutTools || waitingEcho || readOnly) && this.checkMissedRequest(true)) this.pendingAnswer = undefined;
                else if (this.pendingAnswer?.late) this.finishLiveAnswer();
              }
            }
          },
          onInterrupted: (replacementText) => {
            this.pendingAnswer = undefined;
            if (replacementText === undefined) this.beginInput("speech");
            this.speechInvalidated = replacementText !== undefined;
            this.speculativeHoverController?.abort();
            if (this.earlyClauseTurn?.finishOpen) this.clearTurn();
            this.interimText = undefined;
            this.interimReference = undefined;
            const turn = this.liveTurn;
            if (turn?.reference) {
              // A typed replacement can arrive after IDLE was queued for the interrupted audio.
              turn.reference = replacementText === turn.goal ? { kind: turn.reference.kind } : undefined;
            }
            if (replacementText && this.inputWhileWorking !== "answer") {
              this.cuaRunner?.stopPointerRecovery();
              this.trackFieldRequest(replacementText);
              this.trackActionRequest(replacementText);
            } else {
              if (!this.fieldRequest?.check) this.trackFieldRequest();
              if (!this.actionRequest?.check) this.trackActionRequest();
            }
            this.sendEnvelope({
              type: "voice.interrupted",
            });
          },
          onInteractionStatus: (interactionStatus, completedWithoutTools, toolQuestionId, auxiliaryOnly, answer) => {
            this.lastLiveStatus = interactionStatus;
            const early = this.earlyClauseTurn;
            if (interactionStatus === "IN_PROGRESS" && early?.toolQuestionId && early.toolQuestionId !== toolQuestionId) {
              this.finishEarlyClause(early);
            }
            if (interactionStatus === "IDLE") {
              if (this.liveTurn?.toolFirst) this.liveTurn.ended = true;
              // Qwen delivers this turn's tools immediately after IDLE.
              const reference = this.currentReference();
              if (reference) queueMicrotask(() => { reference.ended = true; });
              this.onOperation?.({
                stage: "live.idle", turn: this.inputTurn,
                status: auxiliaryOnly ? "auxiliary_only" : completedWithoutTools ? "no_tools" : undefined,
              });
              if (auxiliaryOnly || toolQuestionId || answer === "discard") this.pendingAnswer = undefined;
              else if (answer === "late" && this.pendingAnswer) this.pendingAnswer.late = true;
              // Qwen announces its tool batch before dispatch, including echoes after a recovered action settled.
              const turn = this.liveTurn;
              if (answer === "discard" && turn && (turn.recoveredInput === this.inputTurn ||
                  turn.inputTurn === this.inputTurn && turn.runId)) turn.joinedInput = this.inputTurn;
              if (auxiliaryOnly) this.inspectedTurn = this.inputTurn;
              else if (this.checkMissedRequest(completedWithoutTools)) {
                this.pendingAnswer = undefined;
                return;
              }
              if (answer !== "late" && this.pendingAnswer) this.finishLiveAnswer();
              if (early && this.pendingContinuationSteering === early) {
                if (toolQuestionId) early.toolQuestionId = toolQuestionId;
                // Qwen emits IDLE immediately before dispatching this response's tool calls.
                else queueMicrotask(() => {
                  if (this.pendingContinuationSteering !== early || this.activeToolCalls.size) return;
                  this.finishEarlyClause(early);
                });
              }
            }
            this.sendEnvelope({
              type: "session.status",
              interactionStatus:
                this.activeAutomationGoal !== undefined
                  ? "IN_PROGRESS"
                  : interactionStatus,
              ...(this.activeAutomationGoal
                ? { activeTask: this.activeAutomationGoal, task: this.liveTurn?.view }
                : {}),
            });
          },
          onToolCall: (calls) => {
            this.pendingAnswer = undefined;
            this.speculativeHoverController?.abort();
            let input: Promise<void> | undefined;
            let annotations: Promise<void> | undefined;
            for (const [index, call] of calls.entries()) {
              this.onOperation?.({
                stage: "live.tool", turn: this.inputTurn,
                ...(call.name === "run_desktop_automation" && {
                  status: documentDeliverable(call) ? "deliverable_valid"
                    : "deliverable" in call.args ? "deliverable_invalid" : "deliverable_missing",
                }),
                tool: LIVE_COPILOT_TOOLS.some(t => t.name === call.name) ? call.name : "unknown",
              });
              if (call.name === "run_desktop_automation" && calls[index - 1]?.name === "open_application_or_url" &&
                  this.liveTurn?.result && typeof call.args.goal === "string" && this.turnKey(call.args.goal) !== this.liveTurn.key) {
                this.earlyClauseTurn = this.pendingContinuationSteering = this.liveTurn;
              }
              if (call.name === "run_desktop_automation" && this.liveTurn?.runId &&
                  calls.slice(0, index).some(other => other.name === call.name)) this.liveTurn.joinedInput = this.inputTurn;
              const entry: ActiveToolCallEntry = {
                inputTurn: this.inputTurn,
                gesture: call.name === "hold" || call.name === "release",
                timing: this.startTiming("liveTool", call.name === "run_desktop_automation"
                  ? this.cuaAdapter?.routeKind ?? "manual" : "live"),
                controller: new AbortController(),
                cancelledByServer: false,
              };
              this.activeToolCalls.set(call.id, entry);
              const run = () => this.handleLiveToolCall(call, entry, calls);
              if (call.name === "hold" || call.name === "release") {
                input = input ? input.then(run) : run();
              } else if (annotationTargetDescription(call.name, call.args)) {
                annotations = annotations ? annotations.then(run) : run();
              } else {
                void run();
              }
            }
          },
          onToolCallCancellation: (ids) => {
            for (const id of ids) {
              const active = this.activeToolCalls.get(id);
              if (active) {
                this.onOperation?.({ stage: "cancel", turn: this.inputTurn, reason: "tool_cancelled" });
                active.cancelledByServer = true;
                if (!this.managed || !active.desktopTask) {
                  active.controller.abort("tool_cancelled" satisfies CuaAbortReason);
                  continue;
                }
                // Some adapters retire the Live call immediately before reporting speech start.
                queueMicrotask(() => {
                  const turn = active.desktopTask;
                  if (turn === this.liveTurn && active.inputTurn !== this.inputTurn &&
                      (this.speechPending || this.inputWhileWorking || turn?.joinedInput === this.inputTurn)) return;
                  active.controller.abort("tool_cancelled" satisfies CuaAbortReason);
                });
              }
            }
          },
          onError: (err) => {
            this.trackFieldRequest();
            this.trackActionRequest();
            this.reportUpstreamError("LIVE_UPSTREAM_ERROR", err);
          },
        },
      });

      if (this.closed) {
        await this.supervisor.close();
        return;
      }

      this.started = true;
      this.singleWindow = msg.singleWindow;
      this.onOperation?.({ stage: "session", turn: this.inputTurn });
      this.sendEnvelope({
        type: "session.ready",
        sessionId: msg.sessionId,
        modelLive: this.supervisor.modelName,
        modelCua: cuaAdapter.modelName,
        features: this.managed ? ["task-control", "task-list", "memory-control"] : ["task-control"],
      });
      if (this.managed) {
        const paused = this.taskStore.pausedCheckpoints();
        if (paused.length === 1) {
          const turn = this.liveTurn = this.restoreCheckpoint(paused[0]!);
          turn.runId = ++this.runSequence;
          this.sendEnvelope({ type: "session.status", interactionStatus: this.lastLiveStatus,
            task: taskSnapshot(turn, turn.runId, "paused", turn.checkpoint?.pending ? "uncertain" : "offline") });
        } else if (paused.length) {
          for (const value of paused) this.pendingTurns.set(value.taskId, this.restoreCheckpoint(value));
          this.publishPending();
        }
      }
    } catch (error) {
      this.reportUpstreamError("LIVE_CONNECT_FAILED", error);
      try {
        this.ws.close(1011, "Live connect failed");
      } catch {
        // Ignore close errors.
      }
      await this.teardown();
    }
  }

  private currentReference(): TurnReference | undefined {
    return this.interimText === undefined ? this.liveTurn?.reference : this.interimReference;
  }

  private async handleLiveToolCall(
    call: LiveToolCall,
    toolEntry: ActiveToolCallEntry,
    batch: LiveToolCall[],
  ): Promise<void> {
    if (!this.isActive(true) || toolEntry.cancelledByServer) {
      this.activeToolCalls.delete(call.id);
      return;
    }

    const canSendToolResponse = (): boolean =>
      !this.closed && !toolEntry.cancelledByServer && this.activeToolCalls.get(call.id) === toolEntry &&
      toolEntry.desktopTask?.waitState !== "disconnected";
    const joinDesktopTask = (turn: LiveTurn) => {
      toolEntry.desktopTask = turn;
      if (!turn.waitNotice) this.cuaRunner?.interruptWait("unsupported");
    };

    try {
      const inputTurn = this.inputTurn;
      const instruction = this.currentInstruction() ?? (this.pendingContinuationSteering && this.actionRequest?.text);
      const readingReference = this.speechPending && this.interimReference?.kind === "selection" &&
        !this.interimReference.ended && call.name === "run_desktop_automation";
      const intent = this.inputPlan?.intent;
      const control = this.inputWhileWorking || intent === "pause" || intent === "clarify" || (intent === "steer" && !this.liveTurn);
      if ((call.awaitingTranscript || control || instruction && !readingReference && isGuidanceOnly(instruction)) &&
          (call.name === "open_application_or_url" || call.name === "hold" || call.name === "run_desktop_automation")) {
        // The tool did no desktop work. A final transcript can still add a positive instruction.
        if (this.speechPending) this.inspectedTurn = inputTurn;
        this.onOperation?.({ stage: "live.tool.skipped", turn: inputTurn, reason: call.awaitingTranscript ? "no_action" : "guidance" });
        await this.supervisor.sendToolResponse([{ id: call.id, name: call.name, response: { status: "not_executed" } }]);
        return;
      }
      const route = call.name === "run_desktop_automation" ? documentRoute(instruction, call) : undefined;
      const priorResult = this.liveTurn?.result;
      const instant = this.matchLiveTool(call, toolEntry.controller.signal, !!route, toolEntry.timing);
      if (instant) {
        const turn = this.liveTurn;
        // The uncertain-submission guard returns a fresh promise for the same pending decision.
        const owner = turn && (instant === turn.result || turn.progress?.paused === "uncertain") ? turn : undefined;
        if (owner && owner.result === priorResult) this.onOperation?.({ stage: "route", turn: inputTurn, runId: owner.runId, reason: "joined" });
        if (owner && instant === this.activeAutomationPromise) joinDesktopTask(owner);
        const replayed = owner?.repliedInput === inputTurn;
        const response = await desktopToolResponse(instant, owner);
        if (canSendToolResponse()) {
          if (owner) owner.repliedInput = inputTurn;
          if (replayed) this.onOperation?.({ stage: "live.replay", turn: inputTurn, tool: call.name, status: response.status });
          await this.supervisor.sendToolResponse([{ id: call.id, name: call.name, response, ...(replayed && { replayed }) }]);
        }
        return;
      }

      if (!isAuxiliaryLiveTool(call.name)) {
        if (!this.fieldRequest?.check) this.trackFieldRequest();
        if (!this.actionRequest?.check) this.trackActionRequest();
      }
      const prior = this.pendingContinuationSteering;
      if (prior && (call.name === "run_desktop_automation" || call.name === "open_application_or_url")) {
        prior.hasDependentTool = true;
        if (prior.result === this.activeAutomationPromise) joinDesktopTask(prior);
        const ready = this.canContinue(prior, toolEntry.controller.signal, call.id);
        if (prior.waitNotice && await Promise.race([ready, prior.waitNotice]) === undefined && canSendToolResponse()) {
          if (this.inputTurn === inputTurn) prior.joinedInput = inputTurn;
          this.activeToolCalls.delete(call.id);
          await this.supervisor.sendToolResponse([{ id: call.id, name: call.name, response: { status: "waiting" } }]);
        }
        const proceed = await ready;
        if (!this.isActive(true) || toolEntry.controller.signal.aborted) return;
        if (!proceed) {
          if (!canSendToolResponse()) return;
          await this.supervisor.sendToolResponse([{
            id: call.id, name: call.name,
            response: { status: "skipped_stale", detail: "The preceding desktop action did not complete." },
          }]);
          return;
        }
      }

      if (call.name === "open_application_or_url") {
        this.instantRouter.clearLast();
        const appName =
          typeof call.args.appName === "string" ? call.args.appName.trim() : "";
        const url = typeof call.args.url === "string" ? call.args.url.trim() : "";
        this.pushTrace({
          kind: "native.open",
          ...(appName ? { appName } : {}),
          ...(url ? { hasUrl: true } : {}),
        });
        const goal = url || `open ${appName}`;
        const key = this.turnKey(goal);
        const turn = this.openTurn(goal, key, prior);
        if (url) turn.browser = appName;
        const controller = turn.controller ??= new AbortController();
        const finish = turn.finishOpen = this.beginAutomation(url ? "打开页面" : turn.goal);
        const pending = turn.result = this.executeInstant(
          { kind: call.name, args: call.args }, AbortSignal.any([controller.signal, toolEntry.controller.signal]), toolEntry.timing,
        );
        const outcome = await pending;
        if (turn.result === pending) {
          turn.controller = undefined;
          if (!toolEntry.cancelledByServer && this.liveTurn === turn) this.finishInstant(turn, outcome);
          else finish();
        }
        const { receipt: _receipt, searchStopped: _searchStopped, ...result } = outcome;
        if (result.status === "ok") await new Promise((r) => setTimeout(r, 450));
        if (canSendToolResponse()) {
          turn.repliedInput = inputTurn;
          const response = result.status === "error" ? { status: "error", error: result.detail } : result;
          await this.supervisor.sendToolResponse([{ id: call.id, name: call.name, response }]);
        }
        return;
      }

      const token = this.currentReference();
      const reference = token?.ended ? undefined : token?.kind;
      if (call.name === "run_desktop_automation") {
        const goal =
          typeof call.args.goal === "string" && call.args.goal.trim().length > 0
            ? call.args.goal.trim()
            : "Execute requested desktop task";
        let turn = this.liveTurn;
        const finalInstruction = this.currentInstruction() ?? instruction;
        const document = prior ? documentRoute(finalInstruction, call) : route;
        const original = !this.speechPending ? finalInstruction : undefined;
        const key = this.turnKey(goal);
        if (original && turn && !prior && !turn.result) {
          // A paraphrase does not interrupt the user's own input.
          turn.key = key;
        } else if (prior || turn?.key !== key || turn.result) {
          // A tool can start before the last interim and final transcript of this same utterance.
          const interim = this.interimReference;
          const request = this.interimText ?? (prior && prior === this.earlyClauseTurn ? prior.goal
            : !this.liveTurn?.result ? this.liveTurn?.goal : undefined);
          turn = this.newTurn(original ?? goal, key, !original, prior, true);
          if (!original && request && !turn.leadingKey) turn.leadingKey = this.turnKey(request);
          turn.reference = token;
          if (request && isFillWithoutEnter(request)) turn.progress = { ...turn.progress, goal: request };
          this.interimReference = interim;
        }
        if (!document && original && original !== goal) {
          turn.progress = { ...turn.progress, goal: original, currentStep: goal };
          if (this.inputPlan?.intent === "act" ? this.inputPlan.goalMode !== "single" : requiresGoalVerification(original)) turn.joinedInput = inputTurn;
        }
        // A Live limit is provisional until the user's own transcript arrives.
        if (!original) {
          const hint = typeof call.args.maxSteps === "number" && Number.isFinite(call.args.maxSteps) ? call.args.maxSteps : undefined;
          applyProvisionalStepLimit(turn, finalInstruction ?? "", hint);
        }
        toolEntry.desktopTask = turn;
        const pending = this.runDesktopTask(call.id, {
          goal: original ?? goal,
          userReference: reference ?? null,
          allowPointerRecovery: this.execution?.recoverPointer,
          signal: toolEntry.controller.signal,
        }, toolEntry.timing, document);
        const response = await desktopToolResponse(pending, turn);

        if (canSendToolResponse()) {
          turn.repliedInput = inputTurn;
          await this.supervisor.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response,
            },
          ]);
        }
        return;
      }

      if (call.name === "vfs_memory" || call.name === "manage_task") {
        if (this.inputWhileWorking === "control" || this.inputWhileWorking === "retiredAnswer") {
          await this.supervisor.sendToolResponse([{ id: call.id, name: call.name, response: { status: "not_executed" } }]);
          return;
        }
        const instruction = this.currentInstruction();
        if ((this.liveTurn?.progress?.work && this.liveTurn.joinedInput === this.inputTurn) ||
            (instruction && isDocumentRequest(instruction)) ||
            batch.some(tool => tool.name === "run_desktop_automation" && documentRoute(undefined, tool))) {
          throw new Error("Persistent memory is unavailable for document work.");
        }
        this.pushTrace({
          kind: call.name,
          action: call.args.action,
          ...(typeof call.args.path === "string" ? { path: call.args.path } : {}),
        });
        try {
          const response =
            call.name === "vfs_memory"
              ? executeVfsMemoryToolCall(this.taskStore, call.args, this.memoryOwner())
              : executeManageTaskToolCall(this.taskStore, call.args, this.memoryOwner());
          if (response.status === "ok") {
            if (call.name === "manage_task") {
              this.completedAuxiliary.add(String(call.args.action));
              this.inputTaskId = call.args.action === "activate" ? (response.task as { id: number }).id : undefined;
            } else if (["write", "append", "patch"].includes(String(call.args.action)) &&
                     /^preferences[./]/.test(String(call.args.path))) this.completedAuxiliary.add("preferences");
            if (this.actionRequest && !this.actionRequest.check && this.auxiliarySatisfied(this.actionRequest.text)) this.trackActionRequest();
          }
          if (canSendToolResponse()) {
            await this.supervisor.sendToolResponse([
              {
                id: call.id,
                name: call.name,
                response,
              },
            ]);
          }
        } catch (err) {
          if (canSendToolResponse()) {
            await this.supervisor.sendToolResponse([
              {
                id: call.id,
                name: call.name,
                response: {
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                },
              },
            ]);
          }
        }
        return;
      }

      if (call.name === "inspect_active_window") {
        const inputTurn = this.inputTurn;
        const frame = this.fence.latestFrame();
        const runner = this.ensureCuaRunner().runner;
        const include = frame && reference && reference !== "destination" ? reference : undefined;
        const pending = this.dispatchActionAndAwaitResult({
          onTiming: toolEntry.timing?.command(0, 0),
          basisFrameId: frame?.frameId ?? 0,
          basisCaptureNtpMs: frame?.captureNtpMs ?? 0,
          displayGeneration: frame?.displayGeneration ?? 0,
          action: { kind: "inspect", ...(include && { includeUserReference: true }) },
          ...(include && { intent: include }),
          signal: toolEntry.controller.signal,
        });
        const result = include && frame ? await runner.inspectReference(frame, include, pending) : await runner.ax.inspect(pending);
        if (this.inputTurn === inputTurn && result.status !== "ok") {
          this.speechInvalidated = true;
          if (!this.fieldRequest?.check) this.trackFieldRequest();
          if (!this.actionRequest?.check) this.trackActionRequest();
        }
        if (canSendToolResponse()) {
          await this.supervisor.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                status: result.status,
                ...(result.axSnapshot !== undefined
                  ? { axSnapshot: result.axSnapshot }
                  : {}),
                ...(include && result.userPoint && { userPoint: result.userPoint }),
                ...(result.detail ? { detail: result.detail } : {}),
              },
            },
          ]);
        }
        return;
      }

      const target = annotationTargetDescription(call.name, call.args);
      const bounds = target ? await this.ensureCuaRunner().runner.annotationBounds(target, toolEntry.controller.signal, toolEntry.timing?.command()) : undefined;
      const actions = mapLiveToolCallToDesktopActions(call.name, call.args, bounds);
      if (actions.length === 0) {
        if (canSendToolResponse()) {
          await this.supervisor.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                status: "error",
                error: `Unknown or empty co-pilot tool call: ${call.name}`,
              },
            },
          ]);
        }
        return;
      }

      // Older adapters do not tag calls. An explicit null means the provider saw no screen.
      const frame = call.basis === undefined ? this.fence.latestFrame() : call.basis;
      const basisFrameId = frame?.frameId ?? 0;
      const basisCaptureNtpMs = frame?.captureNtpMs ?? 0;
      const displayGeneration = frame?.displayGeneration ?? 0;

      const isCurrent = (action: DesktopAction) =>
        this.fence.validateDispatch(basisFrameId, displayGeneration, action).allowed &&
        (call.basis === undefined || isFenceExemptAction(action) ||
          (!this.fence.changedSince(basisFrameId) && basisCaptureNtpMs > (this.lastAction?.completedAtNtpMs ?? -1)));
      let finalStatus: CommandResultEnvelope["status"] | "skipped" = "ok";
      let finalDetail: string | undefined;

      for (const [actionIndex, action] of actions.entries()) {
        if (toolEntry.cancelledByServer) {
          return;
        }
        if (!isCurrent(action)) {
          finalStatus = "skipped_stale";
          finalDetail =
            frame === null
              ? "No screen capture frame available yet."
              : "Annotation skipped due to stale frame or Escape interruption.";
          break;
        }

        let userConfirmed = false;
        if (action.kind === "hold" && frame) {
          const goal = this.liveTurn?.progress?.goal ?? this.liveTurn?.goal ?? "";
          if (pressesEnter(action) && isFillWithoutEnter(goal)) {
            finalStatus = "skipped";
            finalDetail = "Not executed because the user requested no Enter.";
            break;
          }
          if (forbidsSubmission(goal)) {
            const reason = await this.ensureCuaRunner().runner.draftControl(action, toolEntry.controller.signal);
            if (reason || !isCurrent(action)) {
              finalStatus = reason === "user_restriction" ? "skipped" : "skipped_stale";
              finalDetail = reason;
              break;
            }
          }
          const risk = isHighRiskIntent(action, typeof call.args.intent === "string" ? call.args.intent : undefined);
          if (!this.managed && risk.highRisk) {
            toolEntry.timing?.mark("confirmStart", { ordinal: 0, actionIndex });
            const decision = await this.dispatchConfirmAndAwaitDecision({
              basisFrame: frame,
              confirmId: "cfm_" + crypto.randomUUID(),
              point: action.point,
              title: risk.summary,
              timeoutMs: this.confirmTimeoutMs ?? 10000,
              signal: toolEntry.controller.signal,
            });
            toolEntry.timing?.mark("confirmEnd", { ordinal: 0, actionIndex, status: decision });
            if (decision !== "approved") {
              finalStatus = decision === "blocked_safety" || decision === "skipped_stale"
                ? decision : "cancelled_by_user";
              break;
            }
            if (!isCurrent(action)) {
              finalStatus = "skipped_stale";
              break;
            }
            userConfirmed = true;
          }
        }
        const res = await this.dispatchActionAndAwaitResult({
          onTiming: toolEntry.timing?.command(0, actionIndex),
          basisFrameId,
          basisCaptureNtpMs,
          displayGeneration,
          action,
          userConfirmed,
          signal: toolEntry.controller.signal,
        });
        finalStatus = res.status;
        finalDetail = res.detail;
        if (res.status !== "ok") {
          break;
        }
        if (action.kind === "hold" || action.kind === "release") this.liveInputHeld = action.kind === "hold";
      }

      if (canSendToolResponse()) {
        await this.supervisor.sendToolResponse([
          {
            id: call.id,
            name: call.name,
            response: {
              status: finalStatus,
              ...(finalDetail ? { detail: finalDetail } : {}),
            },
          },
        ]);
      }
    } catch (error) {
      if (canSendToolResponse()) {
        try {
          await this.supervisor.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                status: "error",
                error: error instanceof Error ? error.message : String(error),
              },
            },
          ]);
        } catch {
          // Ignore sendToolResponse errors during disconnect.
        }
      }
    } finally {
      if (this.activeToolCalls.get(call.id) === toolEntry) this.activeToolCalls.delete(call.id);
      if (toolEntry.inputTurn === this.inputTurn && (this.fieldRequest ?? this.actionRequest)?.waitingForTools) {
        this.checkMissedRequest(!toolEntry.cancelledByServer);
      }
    }
  }

  private async dispatchActionAndAwaitResult(params: {
    onUncertainEffect?: () => void;
    discardLocal?: boolean;
    onTiming?: CommandTiming;
    preview?: { id: string; timeout: () => void };
    basisFrameId: number;
    basisCaptureNtpMs: number;
    displayGeneration: number;
    action: DesktopAction;
    intent?: string;
    userConfirmed?: boolean;
    requiredBundleId?: string;
    targetMode?: CommandDispatch["targetMode"];
    documentCheck?: CommandDispatch["documentCheck"];
    onDispatched?: (commandId: string) => void;
    signal?: AbortSignal;
  }): Promise<CommandResultEnvelope> {
    const commandId = params.preview?.id ?? `cmd_${crypto.randomUUID()}`;
    if (this.closed || params.signal?.aborted) {
      return {
        type: "command.result",
        commandId,
        status: "cancelled_by_user",
      };
    }

    const pending = this.liveTurn;
    if (pending?.toolFirst && pending.interimGuidance && pending.inputTurn === this.inputTurn &&
        pending.runId === this.executionContext.getStore()?.runId && !pending.progress?.lastCommand &&
        !params.userConfirmed && isMutatingAction(params.action)) {
      // No action was taken. A later final transcript can still add an explicit request.
      pending.toolFirst = false;
      this.inspectedTurn = this.inputTurn;
      return { type: "command.result", commandId, status: "cancelled_by_user" };
    }
    const include = params.action.kind === "inspect" && params.action.includeUserReference;
    const reference = include && this.currentReference();
    if (include && !reference) return { type: "command.result", commandId, status: "skipped_stale" };
    if (isMutatingAction(params.action)) this.cuaRunner?.ax.invalidate();
    // Native cancellation also releases held input. Drop only a speculative read's local waiter.
    const discardLocal = params.discardLocal && params.action.kind === "inspect" && params.action.localOnly;
    const turn = this.inputTurn;
    const owner = this.executionContext.getStore();
    if (owner && owner.runId !== pending?.runId && params.action.kind !== "release") {
      return { type: "command.result", commandId, status: "cancelled_by_user" };
    }
    const task = pending?.progress;
    const lastEdit = task?.lastEdit;
    const documentEffect = task?.work?.pending;
    params.onDispatched?.(commandId);
    if (owner && pending?.runId === owner.runId && task && isMutatingAction(params.action) && params.action.kind !== "move") {
      if (!this.checkpointTurn(pending, params.action, params.intent)) {
        // The command never left this process. Undo only this dispatch's provisional bindings.
        if (task.pendingEffect?.commandId === commandId) {
          task.pendingEffect = undefined;
          task.submitted = false;
        }
        if (task.work) task.work.pending = documentEffect;
        task.lastEdit = lastEdit;
        this.cuaRunner?.abortActive("tool_cancelled");
        return { type: "command.result", commandId, status: "error" };
      }
      owner.taskId = pending.checkpoint?.taskId;
    }
    const run = { ...owner };
    const result = await new Promise<CommandResultEnvelope>((resolve) => {
      const cleanupAbort = (): void => {
        params.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        const entry = this.pendingCommands.get(commandId);
        if (entry) {
          clearTimeout(entry.timer);
          if (!discardLocal) this.sendEnvelope({
            type: "command.dispatch",
            commandId,
            basisFrameId: params.basisFrameId,
            basisCaptureNtpMs: params.basisCaptureNtpMs,
            displayGeneration: params.displayGeneration,
            op: "cancelled",
            ...(params.intent ? { intent: params.intent } : {}),
            ...(params.userConfirmed ? { userConfirmed: true } : {}),
            action: params.action,
          });
          const finish = () => {
            this.pendingCommands.delete(commandId);
            entry.onTiming?.("effectUnknown", params.signal?.reason === "preview_timeout" ? "timeout" : "cancelled_by_user");
            entry.onUncertainEffect?.();
            resolve({ type: "command.result", commandId, status: "cancelled_by_user", detail: "Command aborted" });
          };
          if (entry.preview && entry.action.kind === "type") {
            entry.preview = "cancelled";
            entry.timer = setTimeout(finish, 1000);
          } else {
            finish();
          }
        }
      };

      const timer = setTimeout(() => {
        const entry = this.pendingCommands.get(commandId);
        if (!entry) {
          return;
        }
        if (params.preview) {
          // The runner aborts SSE immediately. onAbort sends one cancellation and awaits the prefix.
          params.preview.timeout();
          return;
        }
        this.pendingCommands.delete(commandId);
        cleanupAbort();
        entry.onTiming?.("effectUnknown", "timeout");
        entry.onUncertainEffect?.();
        if (!discardLocal) this.sendEnvelope({
          type: "command.dispatch",
          commandId,
          basisFrameId: params.basisFrameId,
          basisCaptureNtpMs: params.basisCaptureNtpMs,
          displayGeneration: params.displayGeneration,
          op: "cancelled",
          ...(params.intent ? { intent: params.intent } : {}),
          ...(params.userConfirmed ? { userConfirmed: true } : {}),
          action: params.action,
        });
        resolve({
          type: "command.result",
          commandId,
          status: "error",
          detail: `Command timed out waiting for client result (${this.commandTimeoutMs}ms)`,
        });
      }, this.commandTimeoutMs);
      timer.unref?.();

      this.pendingCommands.set(commandId, {
        onTiming: params.onTiming,
        onUncertainEffect: params.onUncertainEffect,
        commandId,
        preview: params.preview ? "begin" : undefined,
        basisFrameId: params.basisFrameId,
        basisCaptureNtpMs: params.basisCaptureNtpMs,
        displayGeneration: params.displayGeneration,
        action: params.action,
        intent: params.intent,
        userConfirmed: params.userConfirmed,
        resolve: (res) => {
          cleanupAbort();
          resolve(res);
        },
        timer,
      });

      params.signal?.addEventListener("abort", onAbort, { once: true });

      const sent = this.sendEnvelope({
        type: "command.dispatch",
        commandId,
        basisFrameId: params.basisFrameId,
        basisCaptureNtpMs: params.basisCaptureNtpMs,
        displayGeneration: params.displayGeneration,
        op: params.preview ? "begin" : "ready",
        requiredBundleId: params.requiredBundleId,
        targetMode: params.targetMode,
        documentCheck: params.documentCheck,
        ...(params.intent ? { intent: params.intent } : {}),
        ...(params.userConfirmed ? { userConfirmed: true } : {}),
        action: params.action,
      });
      if (sent && pending && run.runId && isMutatingAction(params.action)) this.taskProgress(pending, run.runId, "acting");
      if (sent) this.onOperation?.({ stage: "command.dispatch", turn, ...run, action: params.action.kind,
        basisFrameId: params.basisFrameId, dispatchFrameId: this.fence.latestFrame()?.frameId });
    });
    if (result.status === "ok" && pending && run.runId && isMutatingAction(params.action)) {
      this.taskProgress(pending, run.runId, "checking");
    }
    this.onOperation?.({ stage: "command.result", turn, ...run, action: params.action.kind, status: result.status });
    if (reference && this.currentReference() !== reference) return { type: "command.result", commandId, status: "skipped_stale" };
    return result;
  }

  private async dispatchConfirmAndAwaitDecision(params: {
    basisFrame: LiveFrameBasis;
    confirmId: string;
    point: NormalizedPoint;
    title: string;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<ConfirmDecisionOutcome> {
    if (this.closed || params.signal.aborted) {
      return "rejected";
    }

    const commandId = `cmd_${crypto.randomUUID()}`;
    const confirmAction: DesktopAction = {
      kind: "confirm",
      confirmId: params.confirmId,
      point: params.point,
      title: params.title,
      timeoutMs: params.timeoutMs,
    };

    return await new Promise<ConfirmDecisionOutcome>((resolve) => {
      const cleanupAbort = (): void => {
        params.signal.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        const entry = this.pendingConfirms.get(params.confirmId);
        if (entry) {
          this.pendingConfirms.delete(params.confirmId);
          clearTimeout(entry.timer);
          this.sendEnvelope({
            type: "command.dispatch",
            commandId,
            basisFrameId: params.basisFrame.frameId,
            basisCaptureNtpMs: params.basisFrame.captureNtpMs,
            displayGeneration: params.basisFrame.displayGeneration,
            op: "cancelled",
            intent: params.title,
            action: confirmAction,
          });
          resolve("rejected");
        }
      };

      const timer = setTimeout(() => {
        this.pendingConfirms.delete(params.confirmId);
        cleanupAbort();
        this.sendEnvelope({
          type: "command.dispatch",
          commandId,
          basisFrameId: params.basisFrame.frameId,
          basisCaptureNtpMs: params.basisFrame.captureNtpMs,
          displayGeneration: params.basisFrame.displayGeneration,
          op: "cancelled",
          intent: params.title,
          action: confirmAction,
        });
        resolve("timeout");
      }, params.timeoutMs);
      timer.unref?.();

      this.pendingConfirms.set(params.confirmId, {
        confirmId: params.confirmId,
        commandId,
        basisFrameId: params.basisFrame.frameId,
        basisCaptureNtpMs: params.basisFrame.captureNtpMs,
        displayGeneration: params.basisFrame.displayGeneration,
        action: confirmAction,
        intent: params.title,
        resolve: (outcome) => {
          cleanupAbort();
          resolve(outcome);
        },
        timer,
      });

      params.signal.addEventListener("abort", onAbort, { once: true });

      this.sendEnvelope({
        type: "command.dispatch",
        commandId,
        basisFrameId: params.basisFrame.frameId,
        basisCaptureNtpMs: params.basisFrame.captureNtpMs,
        displayGeneration: params.basisFrame.displayGeneration,
        op: "ready",
        intent: params.title,
        action: confirmAction,
      });
    });
  }

  private reportUpstreamError(code: string, error: unknown, inputId?: string): void {
    this.sendEnvelope({
      type: "session.error",
      code,
      inputId,
      message: this.managed ? "SkyPilot model request failed." : error instanceof Error ? error.message : String(error),
    });
  }
}

export function createGatewayServer(
  opts: GatewayServerOptions,
): GatewayServerHandle {
  const { managed, cuaFactory } = opts;
  if (managed) {
    managed.assertCurrent();
    if (opts.port !== 0 || (opts.host !== undefined && opts.host !== "127.0.0.1")) {
      throw new Error("Managed gateway requires an ephemeral IPv4 loopback port.");
    }
    const token = Buffer.from(managed.token, "base64url");
    if (token.length !== 32 || token.toString("base64url") !== managed.token) {
      throw new Error("Managed gateway requires a 32-byte base64url credential.");
    }
    if ((!managed.snapshot && (!opts.liveFactory || !cuaFactory)) || opts.cuaAdapter) {
      throw new Error("Managed gateway requires explicit Live and CUA factories.");
    }
  }
  const host = managed ? "127.0.0.1" : opts.host;
  const idleTimeoutMs = opts.idleTimeoutMs ?? SKYPILOT_DEFAULT_IDLE_WATCHDOG_MS;
  const liveFrameMinIntervalMs = opts.liveFrameMinIntervalMs ?? 1000;
  const commandTimeoutMs = opts.commandTimeoutMs ?? 15000;
  const maxPayload = opts.maxPayloadBytes ?? SKYPILOT_DEFAULT_MAX_PAYLOAD_BYTES;
  const ownsTaskStore = opts.taskStore === undefined;
  const taskStore =
    opts.taskStore ??
    new TaskCheckpointStore({
      dbPath: opts.dbPath,
      env: managed ? {} : undefined,
      ephemeralPort: opts.port === 0,
    });

  if (managed) {
    const active = taskStore.getActiveTask();
    const saved = active && taskStore.readCheckpoint(active.id);
    if (saved) taskStore.transitionTask({ action: "pause", taskId: saved.taskId }, { ...saved, revision: saved.revision + 1 });
  }

  const usesDefaultLiveAdapter = !managed && opts.liveFactory === undefined;

  // Disable internal adapter idle timer (idleTimeoutMs: 0) when supervised by LiveSessionSupervisor
  // so there is only ONE authoritative idle watchdog per session.
  const liveFactory =
    opts.liveFactory ??
    (() => {
      const resolved = resolveLiveProvider(process.env, opts.apiKey);
      if (resolved.provider === "aliyun") {
        return new QwenOmniLiveAdapter({
          apiKey: resolved.apiKey,
          modelName: resolved.modelName,
          deferToolCancelOnSpeechStart: true,
        });
      }
      return new Gemini4LiveAdapter({
        apiKey: resolved.apiKey,
        modelName: resolved.modelName,
        idleTimeoutMs: 0,
      });
    });

  const resolveCuaAdapter = (): CuaModelAdapter => {
    if (opts.cuaAdapter) {
      return opts.cuaAdapter;
    }
    if (cuaFactory) {
      return cuaFactory();
    }
    const resolved = resolveCuaProvider(process.env, opts.apiKey);
    if (resolved.provider === "aliyun" || resolved.provider === "openai") {
      return new Gpt62SolCuaAdapter({
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        modelName: resolved.modelName,
        disableThinking: resolved.provider === "aliyun",
      });
    }
    return new Gemini4HydrogenCuaAdapter({
      apiKey: resolved.apiKey,
      modelName: resolved.modelName,
    });
  };

  const server = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const pathname = safeParsePathname(req.url);

    if (pathname === null) {
      const badReq = JSON.stringify({ ok: false, error: "Bad Request" });
      res.writeHead(400, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(badReq),
      });
      res.end(badReq);
      return;
    }

    if (method === "GET" && pathname === "/healthz" && (!managed || isTrustedManagedRequest(req))) {
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    const isProtectedLocalRoute =
      (method === "GET" && pathname === "/v1/memory/files") ||
      (method === "GET" && pathname === "/v1/session/status") ||
      (method === "POST" &&
        (pathname === "/v1/session/prompt" ||
          pathname === "/v1/session/input"));

    if (managed || (isProtectedLocalRoute && !isTrustedLocalNonBrowserRequest(req))) {
      const forbidden = JSON.stringify({ ok: false, error: "Forbidden" });
      res.writeHead(403, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": Buffer.byteLength(forbidden),
      });
      res.end(forbidden);
      return;
    }

    if (method === "GET" && pathname === "/v1/memory/files") {
      const snapshot = taskStore.getDiagnosticSnapshot();
      const payload = JSON.stringify({
        ok: true,
        generation: snapshot.generation,
        activeTask: snapshot.activeTask,
        files: snapshot.files,
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (method === "GET" && pathname === "/v1/session/status") {
      const payload = JSON.stringify({
        ok: true,
        sessions: [...activeConnections].map((c) => c.getDebugSnapshot()),
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (method === "POST" && pathname === "/v1/session/prompt") {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes <= 64 * 1024) {
          chunks.push(chunk);
        }
      });
      req.on("end", () => {
        void (async () => {
          try {
            const body = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as { text?: unknown };
            const text = typeof body.text === "string" ? body.text.trim() : "";
            const target = [...activeConnections].find(
              (c) => (c.getDebugSnapshot().started as boolean) === true,
            );
            if (!target || text.length === 0) {
              const errPayload = JSON.stringify({
                ok: false,
                error: !target
                  ? "No active SkyPilot macOS session connected"
                  : "Missing non-empty text field",
              });
              res.writeHead(target ? 400 : 503, {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": Buffer.byteLength(errPayload),
              });
              res.end(errPayload);
              return;
            }
            await target.injectUserPrompt(text);
            const okPayload = JSON.stringify({ ok: true });
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": Buffer.byteLength(okPayload),
            });
            res.end(okPayload);
          } catch (err) {
            const errPayload = JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            res.writeHead(500, {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": Buffer.byteLength(errPayload),
            });
            res.end(errPayload);
          }
        })();
      });
      return;
    }

    const notFound = JSON.stringify({ ok: false, error: "Not Found" });
    res.writeHead(404, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(notFound),
    });
    res.end(notFound);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload });
  const activeConnections = new Set<GatewaySessionConnection>();
  const rawSockets = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {
      socket.destroy();
    });

    const pathname = safeParsePathname(req.url);
    if (pathname === null) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if ((managed ? req.url : pathname) !== "/v1/session") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (managed) {
      const actual = Buffer.from(req.headers.authorization ?? "");
      const expected = Buffer.from(`Bearer ${managed.token}`);
      if (closed || !isTrustedManagedRequest(req) ||
          req.headersDistinct.authorization?.length !== 1 || actual.length !== expected.length ||
          !crypto.timingSafeEqual(actual, expected) || !isManagedSessionCurrent(managed)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (rawSockets.size > 0) {
        socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    let models: GatewaySessionModels | undefined;
    if (managed?.snapshot) {
      try {
        models = managed.snapshot();
      } catch {
        // The managed profile or its providers may have been revoked.
      }
      if (!models) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, models);
    });
  });

  wss.on("connection", (ws, _req, models?: GatewaySessionModels) => {
    rawSockets.add(ws);
    const sessionConn = new GatewaySessionConnection({
      execution: opts.execution,
      onOperation: opts.onOperation,
      ws,
      managed,
      taskStore,
      liveFactory: models ? models.liveFactory : liveFactory,
      cuaFactory: models ? models.cuaFactory : resolveCuaAdapter,
      requireGeminiApiKey: usesDefaultLiveAdapter,
      configuredApiKey: opts.apiKey,
      idleTimeoutMs,
      liveFrameMinIntervalMs,
      cuaFreshFrameTimeoutMs: opts.cuaFreshFrameTimeoutMs,
      cuaPostActionFrameWaitMs: opts.cuaPostActionFrameWaitMs,
      confirmTimeoutMs: opts.confirmTimeoutMs,
      commandTimeoutMs,
    });
    activeConnections.add(sessionConn);
    sessionConn.attach();

    ws.on("close", () => {
      rawSockets.delete(ws);
      activeConnections.delete(sessionConn);
    });
  });

  const ready = new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      if (ownsTaskStore) {
        try {
          taskStore.close();
        } catch {
          // Ignore close errors during failed server bind.
        }
      }
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const addr = server.address();
      const resolvedPort =
        typeof addr === "object" && addr !== null
          ? (addr as AddressInfo).port
          : opts.port;
      resolve(resolvedPort);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    if (host) {
      server.listen(opts.port, host);
    } else {
      server.listen(opts.port);
    }
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    await Promise.allSettled(
      [...activeConnections].map(async (conn) => {
        await conn.teardown();
      }),
    );
    activeConnections.clear();

    for (const ws of rawSockets) {
      try {
        if (managed) ws.terminate();
        else ws.close();
      } catch {
        // Ignore close errors.
      }
    }
    rawSockets.clear();

    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });

    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (managed) server.closeAllConnections();
      });
    }

    if (ownsTaskStore) {
      taskStore.close();
    }
  };

  return { server, ready, close };
}

function isCliEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    const resolvedArgv = fs.realpathSync(path.resolve(argv1));
    const currentFile = fs.realpathSync(new URL(import.meta.url));
    return resolvedArgv === currentFile;
  } catch {
    return pathToFileURL(path.resolve(argv1)).href === import.meta.url;
  }
}

if (import.meta.main ?? isCliEntrypoint()) {
  const appManaged = process.argv.includes("--app-managed");
  const port = Number(process.env.PORT ?? 8787);
  const liveFrameMinIntervalMs = Number(
    process.env.LIVE_FRAME_MIN_INTERVAL_MS ?? 600,
  );
  const cuaPostActionFrameWaitMs = Number(
    process.env.CUA_POST_ACTION_FRAME_WAIT_MS ?? 300,
  );
  const handle = createGatewayServer({
    port,
    host: appManaged ? "127.0.0.1" : undefined,
    liveFrameMinIntervalMs,
    cuaPostActionFrameWaitMs,
  });
  void handle.ready.then((actualPort) => {
    const liveInfo = resolveLiveProvider(process.env);
    const cuaInfo = resolveCuaProvider(process.env);
    process.stdout.write(
      `SkyPilot Gateway listening on http://127.0.0.1:${actualPort} (WS /v1/session) [live=${liveInfo.provider}:${liveInfo.modelName}, cua=${cuaInfo.provider}:${cuaInfo.modelName}]\n`,
    );
  });

  const shutdown = (): void => {
    void handle.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  if (appManaged) {
    // The app owns the only writer, including when macOS force-quits it.
    process.stdin.once("end", shutdown);
    process.stdin.resume();
  }
}

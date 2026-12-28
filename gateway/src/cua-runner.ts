import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type DocumentWork, type WorkObservation, WorkStepSchema, recordWorkStep, workContext, nextWorkStep,
  canWriteDocument, verifyDocumentAction, recheckDocumentWrite, workReceipt, documentShortcut, documentWindowShortcut, documentProgress,
} from "./document-work.js";
import {
  applyGoalScope, canFinishGoal, citedGoalResult, effectKey, goalContext, isListSelection, newGoalResults, observeListSelection, readSelection, recheckSelection, requiresGoalVerification, selectionAt, submissionState, taskWaitMs, verifiedSelectionCount, verifyGoalStep, verifyVisibleEffect, visibleAXTitle, type GoalObservation,
} from "./goal-progress.js";
import { activeTimeBudget, decideContinuation, expectedResult, recordProgress, reviewInterval } from "./task-continuation.js";
import { checklistIndex, identifyChecklist, reconcileChecklist, type Checkpoint } from "./task-checkpoint.js";
import type { ToolPreview } from "./tool-stream-parser.js";
import { GoogleGenAI, type Interactions } from "@google/genai";
import { z } from "zod";
import type { ExecutionPolicy } from "./execution-policy.js";
import { matchesFirst, MODEL_REFUSAL, prepareFirst, type PreparedFirst } from "./first-call.js";
import { ExecutionTiming, type CommandTiming, type ModelStage, type RouteKind } from "./execution-timing.js";
import { CausalFrameFence, type RecordedFrame } from "./frame-fence.js";
import { observePostAction, sameTaskSurface, waitForTaskChange, type ObservationResult, type ObservationTarget } from "./post-action-observation.js";
import { PointerRecovery } from "./pointer-recovery.js";
import { SemanticResolver } from "./ax-resolver.js";
import { SavedRoutine, type RoutineCommand } from "./saved-routines.js";
import { browserForBundleId, forbidsSubmission, isDesktopActionRequest, isFillWithoutEnter, quotedText } from "./instant-router.js";
import {
  canonicalApplicationName, findSpotlightApplications, isMissingApplication, launchMacApplication, launchMacUrl, launchSpotlightApplication,
  localizedApplications, resolveMacOpen, spotlightApplication, supportsAuthorizeOpen,
} from "./macos-open.js";
import {
  isSymbolicHotkey,
  isMutatingAction,
  NormalizedCoordinateSchema,
  NormalizedPointSchema,
  NormalizedRectSchema,
  type ApplicationOpenedEnvelope,
  type AXControls,
  type CommandDispatch,
  type CommandResultEnvelope,
  type DesktopAction,
  type InputNackEnvelope,
  type NormalizedPoint,
  type NormalizedRect,
} from "./protocol.js";
import {
  TaskCheckpointStore,
  executeManageTaskToolCall,
  executeVfsMemoryToolCall,
} from "./task-store.js";
import { CUA_INPUT_TOOLS, EVENT_WAIT_TOOL, GOAL_STEP_TOOL, OPENAI_CUA_TOOLS, WORK_INSTRUCTION, WORK_STEP_TOOL } from "./openai-cua.js";
import { annotationTargetDescription, clampNormalizedCoord, clampNormalizedPoint, mapLiveToolCallToDesktopActions } from "./tools.js";

export interface CuaFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface CuaScreenshot {
  dataBase64: string;
  mimeType: "image/jpeg" | "image/png";
}

export interface CuaFunctionResult {
  callId: string;
  name: string;
  result: Record<string, unknown>;
  screenshot?: CuaScreenshot;
  reticle?: { caption: string; dataBase64: string };
  isError?: boolean;
}

export interface CuaTurnRequest {
  goal?: string;
  regroundAfterPointer?: { goal: string };
  // Local cache metadata for adapters which replay earlier messages.
  memorySuffixLength?: number;
  clearPriorMemory?: boolean;
  awaitStreamDrain?: boolean;
  promptMetadata?: string;
  workContext?: string;
  verifyGoal?: boolean;
  previousInteractionId?: string;
  screenshot?: CuaScreenshot;
  functionResults?: CuaFunctionResult[];
  abortSignal?: AbortSignal;
  onStreamStart?: () => void;
  onRetry?: (input: CuaTurnRequest) => void;
  acceptEmptyTurn?: () => boolean;
  onFirstCandidate?: (call: CuaFunctionCall) => void;
  onTiming?: (stage: ModelStage, ordinal?: number) => void;
  onToolPreview?: (preview: ToolPreview) => void;
}

export interface CuaTurnResponse {
  interactionId: string;
  calls: CuaFunctionCall[];
  unverifiedFirst?: true;
  outputText?: string;
}

export interface CuaModelAdapter {
  readonly modelName: string;
  readonly routeKind?: RouteKind;
  nextTurn(request: CuaTurnRequest): Promise<CuaTurnResponse>;
}

export interface Gemini4HydrogenCuaAdapterOptions {
  apiKey?: string;
  modelName?: string;
  environment?: "desktop" | "browser";
  systemInstruction?: string;
  client?: Pick<GoogleGenAI, "interactions">;
}

export type ConfirmDecisionOutcome =
  | "approved"
  | "rejected"
  | "skipped_stale"
  | "blocked_safety"
  | "timeout";

export type CuaAbortReason =
  | "escape"
  | "superseded"
  | "tool_cancelled"
  | "teardown";

const DEFAULT_CUA_SYSTEM_INSTRUCTION = (workContext?: string) => [
  "You are SkyPilot's macOS background GUI automation specialist powered by Gemini 4 Hydrogen.",
  "All screen coordinates use integer normalized 0..1000 space (0,0 top-left; 1000,1000 bottom-right).",
  workContext ? WORK_INSTRUCTION : "Use vfs_memory and manage_task to read or update persistent user preferences (preferences.md) and task notes (notes.md, task<N>/<slug>.md).",
  "Always include a concise, accurate 'intent' string describing what UI control you are interacting with and why.",
  "Never interact with password managers, system authentication prompts, or destructive actions without clear intent.",
  "When the user's requested goal is satisfied on screen, stop calling tools and summarize what you completed.",
].join(" ");

export const GEMINI_CUA_MEMORY_TOOLS: Interactions.Tool[] = [
  {
    type: "function",
    name: "vfs_memory",
    description:
      "List, read (1-based offset/limit), write, append, search, or patch (*** Begin Patch ... *** End Patch) persistent VFS markdown files such as preferences.md, notes.md, or task1/notes.md.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "write", "append", "search", "patch"],
        },
        path: { type: "string" },
        contents: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer" },
        query: { type: "string" },
        characters: { type: "integer" },
        patch: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "manage_task",
    description:
      "Activate, pause, dismiss, or finish persistent tasks in the task checkpoint store.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["activate", "pause", "dismiss", "finish"],
        },
        taskId: { type: "integer" },
        title: { type: "string" },
        summary: { type: "string" },
      },
      required: ["action"],
    },
  },
];

function excludedFunctionsForEnvironment(env: "desktop" | "browser"): string[] {
  return env === "browser"
    ? ["mouse_down", "mouse_up", "key_down", "key_up", "navigate"]
    : ["mouse_down", "mouse_up", "key_down", "key_up"];
}

export class Gemini4HydrogenCuaAdapter implements CuaModelAdapter {
  public readonly routeKind = "gemini";
  public readonly modelName: string;
  private readonly ai: Pick<GoogleGenAI, "interactions">;
  private environment: "desktop" | "browser";
  private readonly systemInstruction?: string;

  public constructor(options: Gemini4HydrogenCuaAdapterOptions = {}) {
    this.modelName = options.modelName ?? "gemini-4-hydrogen";
    this.environment = options.environment ?? "desktop";
    this.systemInstruction = options.systemInstruction;
    this.ai =
      options.client ??
      new GoogleGenAI({
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      });
  }

  public async nextTurn(request: CuaTurnRequest): Promise<CuaTurnResponse> {
    const contextTools: Interactions.Tool[] = request.workContext
      ? [{ type: "function", ...WORK_STEP_TOOL }]
      : request.verifyGoal ? [...GEMINI_CUA_MEMORY_TOOLS, { type: "function", ...GOAL_STEP_TOOL }] : GEMINI_CUA_MEMORY_TOOLS;
    if (request.workContext || request.verifyGoal) contextTools.push({ type: "function", ...EVENT_WAIT_TOOL });
    const instruction = this.systemInstruction ?? DEFAULT_CUA_SYSTEM_INSTRUCTION(request.workContext);
    const input = () => this.buildInput(request.workContext
      ? { ...request, promptMetadata: [request.promptMetadata, request.workContext].filter(Boolean).join("\n") }
      : request);
    const reqOptions = request.abortSignal ? { signal: request.abortSignal } : undefined;

    let interaction: Interactions.Interaction;
    try {
      interaction = await this.ai.interactions.create(
        {
          model: this.modelName,
          system_instruction: instruction,
          ...(request.previousInteractionId
            ? { previous_interaction_id: request.previousInteractionId }
            : {}),
          input: input(),
          tools: [
            {
              type: "computer_use",
              environment: this.environment,
              enable_prompt_injection_detection: true,
              excluded_predefined_functions: excludedFunctionsForEnvironment(
                this.environment,
              ),
            },
            ...contextTools,
            ...CUA_INPUT_TOOLS.map((tool) => ({ type: "function" as const, ...tool })),
          ],
        },
        reqOptions,
      );
    } catch (error) {
      // Graceful fallback to "browser" environment if the caller's API tier restricts "desktop".
      if (this.environment === "desktop" && isUnsupportedEnvironmentError(error)) {
        request.onRetry?.(request);
        this.environment = "browser";
        interaction = await this.ai.interactions.create(
          {
            model: this.modelName,
            system_instruction: instruction,
            ...(request.previousInteractionId
              ? { previous_interaction_id: request.previousInteractionId }
              : {}),
            input: input(),
            tools: [
              {
                type: "computer_use",
                environment: "browser",
                enable_prompt_injection_detection: true,
                excluded_predefined_functions: excludedFunctionsForEnvironment(
                  "browser",
                ),
              },
              ...contextTools,
              ...CUA_INPUT_TOOLS.map((tool) => ({ type: "function" as const, ...tool })),
            ],
          },
          reqOptions,
        );
      } else {
        throw error;
      }
    }

    const calls: CuaFunctionCall[] = [];
    const textChunks: string[] = [];

    for (const step of interaction.steps ?? []) {
      if (step.type === "function_call") {
        calls.push({
          id: step.id,
          name: step.name,
          args: (step.arguments ?? {}) as Record<string, unknown>,
        });
      } else if (step.type === "model_output") {
        for (const block of step.content ?? []) {
          if (block.type === "text" && typeof block.text === "string") {
            textChunks.push(block.text);
          }
        }
      }
    }

    const outputText =
      typeof interaction.output_text === "string" && interaction.output_text.trim().length > 0
        ? interaction.output_text.trim()
        : textChunks.length > 0
          ? textChunks.join(" ").trim()
          : undefined;

    return {
      interactionId: interaction.id,
      calls,
      outputText,
    };
  }

  private buildInput(
    request: CuaTurnRequest,
  ):
    | Array<Interactions.FunctionResultStep>
    | Array<Interactions.TextContent | Interactions.ImageContent> {
    if (request.functionResults && request.functionResults.length > 0) {
      return request.functionResults.map((fr, idx): Interactions.FunctionResultStep => {
        const subcontent: Array<Interactions.TextContent | Interactions.ImageContent> = [
          {
            type: "text",
            text:
              idx === request.functionResults!.length - 1 && request.promptMetadata
                ? `${JSON.stringify(fr.result)}\n\n${request.promptMetadata}`
                : JSON.stringify(fr.result),
          },
        ];
        if (fr.screenshot) {
          subcontent.push({
            type: "image",
            data: fr.screenshot.dataBase64,
            mime_type: fr.screenshot.mimeType,
          });
        }
        if (fr.reticle) {
          subcontent.push(
            { type: "text", text: fr.reticle.caption },
            { type: "image", data: fr.reticle.dataBase64, mime_type: "image/jpeg" },
          );
        }
        return {
          type: "function_result",
          call_id: fr.callId,
          ...(fr.name ? { name: fr.name } : {}),
          ...(fr.isError !== undefined ? { is_error: fr.isError } : {}),
          result: subcontent,
        };
      });
    }

    const goalText = request.goal ?? "Complete the requested desktop task.";
    const initialContent: Array<Interactions.TextContent | Interactions.ImageContent> = [
      {
        type: "text",
        text: request.promptMetadata ? `${goalText}\n\n${request.promptMetadata}` : goalText,
      },
    ];
    if (request.screenshot) {
      initialContent.push({
        type: "image",
        data: request.screenshot.dataBase64,
        mime_type: request.screenshot.mimeType,
      });
    }
    return initialContent;
  }
}

function isUnsupportedEnvironmentError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return msg.includes("environment") && (msg.includes("invalid") || msg.includes("400"));
}

function normalizeForDeny(text: string): string {
  return text.toLowerCase().replace(/\\(?:\r\n?|\n)?|['"]/g, "")
    .replace(/\$(?:\{ifs\}|ifs)/g, " ").replace(/\s+/g, " ").trim();
}

export function isDeniedCommand(text: string): boolean {
  const normalized = normalizeForDeny(text);
  return /(?:^|[ /;&|`()<>])(?:sudo|mkfs(?:\.[\w-]+)?|diskutil erase\w*|csrutil disable)(?=$|[ ;&|`()<>])/.test(normalized) ||
    /(?:^|[ /;&|`()<>])dd if=/.test(normalized) ||
    /(?:^|[ /;&|`()<>])rm (?:--no-preserve-root )?(?:-rf|-fr|-r -f|-f -r) (?:[^ ;&|`()<>]+ )*(?:\/+\*?|(?:~|\$home|\$\{home\}|\/+(?:users|home))(?:\/[^ ;&|`()<>]*)?)(?=$|[ ;&|`()<>])/.test(normalized) ||
    /(?:^|[ /;&|`()<>])(?:curl|wget) [^;|]*\| *(?:\/[-\w./]+\/)?(?:ba|z)?sh(?=$|[ ;&|`()<>])/.test(normalized) ||
    /: *\( *\) *\{ *: *\| *: *& *;? *\} *;? *:/.test(normalized);
}

// A partial command is not a denial. Hold it until the next delta disambiguates it or ready arrives.
const COMMAND_NAMES = ["sudo", "rm", "curl", "wget", "mkfs", "dd", "diskutil", "csrutil", ":"];
function holdTypingPreview(text: string): boolean {
  const normalized = normalizeForDeny(text);
  if (!normalized) return true;
  if (/(?:^|[ /;&|`()<>])(?:sudo|rm|curl|wget|mkfs|dd|diskutil|csrutil)\b|: *\(/.test(normalized)) return true;
  const tail = /(?:^|[ /;&|`()<>])([a-z]+|:)$/.exec(normalized)?.[1];
  return !!tail && COMMAND_NAMES.some(name => name.startsWith(tail));
}

const HIGH_RISK_KEYWORD_PATTERN =
  /\b(delet(?:e|ing)|remov(?:e|ing)|trash(?:ing)?|eras(?:e|ing)|pay(?:ing|ment)?|purchas(?:e|ing)|checkout|transfer(?:ring)?|send(?:ing)?|submit(?:ting)?|publish(?:ing)?|format(?:ting)?|quit(?:ting)?)\b|rm\s+-rf/i;

const DESTRUCTIVE_ACTION_KINDS = new Set<DesktopAction["kind"]>([
  "click",
  "double_click",
  "right_click",
  "drag",
  "type",
  "hotkey",
  "hold",
]);

const HARMLESS_SEARCH_SUBMIT_PATTERN =
  /\bsubmit(?:ting)?\s+(?:the\s+|a\s+)?(?:search|query)\b/gi;

export function isHighRiskIntent(
  action: DesktopAction,
  intent?: string,
): { highRisk: boolean; summary: string } {
  if (!DESTRUCTIVE_ACTION_KINDS.has(action.kind)) {
    return { highRisk: false, summary: intent ?? action.kind };
  }

  const normalizedIntent = typeof intent === "string" ? intent.trim() : "";
  const sanitizedIntentForRisk = normalizedIntent.replace(
    HARMLESS_SEARCH_SUBMIT_PATTERN,
    "run search",
  );

  if (action.kind === "hotkey" || action.kind === "hold") {
    const keys = action.keys ?? [];
    const lowerKeys = keys.flatMap((k) => k.split("+").map((part) => part.trim().toLowerCase()));
    const hasCmd = lowerKeys.some((key) =>
      ["command", "cmd", "meta", "super", "⌘", "leftmeta", "rightmeta", "leftcommand", "rightcommand", "lcmd", "rcmd"].includes(key),
    );
    if (hasCmd && lowerKeys.includes("q")) {
      return {
        highRisk: true,
        summary: normalizedIntent || `Quit application (${keys.join("+")})`,
      };
    }
    if (
      hasCmd &&
      lowerKeys.some((key) => ["delete", "backspace", "forwarddelete", "del", "⌫", "⌦"].includes(key))
    ) {
      return {
        highRisk: true,
        summary: normalizedIntent || `Delete/Trash item (${keys.join("+")})`,
      };
    }
  }

  if (action.kind === "type" && HIGH_RISK_KEYWORD_PATTERN.test(action.text)) {
    return {
      highRisk: true,
      summary: normalizedIntent || `Type high-risk text: "${action.text.slice(0, 64)}"`,
    };
  }

  if (
    sanitizedIntentForRisk.length > 0 &&
    HIGH_RISK_KEYWORD_PATTERN.test(sanitizedIntentForRisk)
  ) {
    return {
      highRisk: true,
      summary: normalizedIntent,
    };
  }

  return {
    highRisk: false,
    summary: normalizedIntent || action.kind,
  };
}

export interface ModelSafetyDecision {
  decision: string;
  explanation?: string;
}

export interface MappedCuaCall {
  actions: DesktopAction[];
  intent?: string;
  safetyDecision?: ModelSafetyDecision;
  isTerminalDone?: boolean;
  isScreenshotOnly?: boolean;
  unsupportedReason?: string;
}

export interface MapCuaCallOptions {
  maxWaitMs?: number;
  axBounds?: NormalizedRect;
}

function clampScrollDelta(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return num === Number.POSITIVE_INFINITY
      ? 10_000
      : num === Number.NEGATIVE_INFINITY
        ? -10_000
        : 0;
  }
  const clamped = Math.max(-10_000, Math.min(10_000, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

function clampWaitMilliseconds(rawMs: number, maxWaitMs: number): number {
  const cap = Math.max(
    0,
    Math.min(10_000, Number.isFinite(maxWaitMs) ? Math.floor(maxWaitMs) : 10_000),
  );
  if (Number.isNaN(rawMs)) {
    return 0;
  }
  if (rawMs === Number.POSITIVE_INFINITY) {
    return cap;
  }
  if (rawMs === Number.NEGATIVE_INFINITY || rawMs <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(cap, Math.round(rawMs)));
}

function parseSafetyDecision(raw: unknown): ModelSafetyDecision | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const rec = raw as { decision?: unknown; explanation?: unknown };
  if (typeof rec.decision !== "string" || rec.decision.trim().length === 0) {
    return undefined;
  }
  const explanation =
    typeof rec.explanation === "string" && rec.explanation.trim().length > 0
      ? rec.explanation.trim()
      : undefined;
  return {
    decision: rec.decision.trim().toLowerCase(),
    ...(explanation ? { explanation } : {}),
  };
}

const pointPair = z.tuple([NormalizedCoordinateSchema, NormalizedCoordinateSchema]);
const typeArguments = z.object({
  text: z.string().regex(/^[^\uD800-\uDFFF]*$/u),
  x: z.union([NormalizedCoordinateSchema, pointPair]).optional(),
  y: NormalizedCoordinateSchema.optional(),
  point: z.union([NormalizedPointSchema, pointPair]).optional(),
  expected_result: z.string().optional(),
  press_enter: z.boolean().optional(),
  pressEnter: z.boolean().optional(),
  clear_before_typing: z.boolean().optional(),
  clearFirst: z.boolean().optional(),
  safety_decision: z.object({
    decision: z.enum(["allow", "require_confirmation", "block", "blocked"]),
    explanation: z.string().optional(),
  }).optional(),
  intent: z.string().optional(),
  done: z.boolean().optional(),
}).strict();

export function mapCuaCallToDesktopActions(
  name: string,
  args: Record<string, unknown>,
  options: MapCuaCallOptions = {},
): MappedCuaCall {
  const mapped = mapCuaCallToDesktopActionsInner(name.trim(), args, options);
  if (args.done === true && mapped.actions.length > 0 && !mapped.unsupportedReason) {
    return {
      ...mapped,
      isTerminalDone: true,
    };
  }
  return mapped;
}

function mapCuaCallToDesktopActionsInner(
  name: string,
  args: Record<string, unknown>,
  options: MapCuaCallOptions = {},
): MappedCuaCall {
  const intent =
    typeof args.intent === "string" && args.intent.trim().length > 0
      ? args.intent.trim()
      : undefined;
  const safetyDecision = parseSafetyDecision(args.safety_decision);
  const maxWaitMs = options.maxWaitMs ?? 10_000;

  const pointFromArgs = (defaultX = 500, defaultY = 500): NormalizedPoint => {
    if (
      args.point &&
      typeof args.point === "object" &&
      !Array.isArray(args.point)
    ) {
      return clampNormalizedPoint(args.point, defaultX, defaultY);
    }
    if (Array.isArray(args.point) && args.point.length >= 2) {
      return {
        x: clampNormalizedCoord(args.point[0], defaultX),
        y: clampNormalizedCoord(args.point[1], defaultY),
      };
    }
    if (Array.isArray(args.x) && args.x.length >= 2 && args.y === undefined) {
      return {
        x: clampNormalizedCoord(args.x[0], defaultX),
        y: clampNormalizedCoord(args.x[1], defaultY),
      };
    }
    return {
      x: clampNormalizedCoord(args.x, defaultX),
      y: clampNormalizedCoord(args.y, defaultY),
    };
  };

  switch (name) {
    case "click":
    case "click_at":
    case "left_click":
      return {
        actions: [{ kind: "click", point: pointFromArgs(), button: "left" }],
        intent,
        safetyDecision,
      };

    case "double_click":
    case "double_click_at":
      return {
        actions: [{ kind: "double_click", point: pointFromArgs() }],
        intent,
        safetyDecision,
      };

    case "triple_click": {
      return {
        actions: [
          {
            kind: "click",
            point: pointFromArgs(),
            button: "left",
            clickCount: 3,
          },
        ],
        intent,
        safetyDecision,
      };
    }

    case "middle_click":
      return {
        actions: [{ kind: "click", point: pointFromArgs(), button: "middle" }],
        intent,
        safetyDecision,
      };

    case "right_click":
    case "context_click":
      return {
        actions: [{ kind: "right_click", point: pointFromArgs() }],
        intent,
        safetyDecision,
      };

    case "move":
    case "hover_at":
    case "mouse_move":
      return {
        actions: [{ kind: "move", point: pointFromArgs() }],
        intent,
        safetyDecision,
      };

    case "drag_and_drop":
    case "drag": {
      const from =
        args.from && typeof args.from === "object"
          ? clampNormalizedPoint(args.from)
          : {
              x: clampNormalizedCoord(args.start_x ?? args.x, 400),
              y: clampNormalizedCoord(args.start_y ?? args.y, 400),
            };
      const to =
        args.to && typeof args.to === "object"
          ? clampNormalizedPoint(args.to)
          : {
              x: clampNormalizedCoord(args.end_x ?? args.destination_x, 600),
              y: clampNormalizedCoord(args.end_y ?? args.destination_y, 600),
            };
      return {
        actions: [{ kind: "drag", from, to }],
        intent,
        safetyDecision,
      };
    }

    case "scroll":
    case "scroll_at":
    case "scroll_document": {
      const point = pointFromArgs(500, 500);
      if (args.deltaX !== undefined || args.deltaY !== undefined) {
        return {
          actions: [
            {
              kind: "scroll",
              point,
              deltaX: clampScrollDelta(args.deltaX ?? 0),
              deltaY: clampScrollDelta(args.deltaY ?? 0),
            },
          ],
          intent,
          safetyDecision,
        };
      }
      const rawMag = Number(args.magnitude_in_pixels ?? args.magnitude ?? 300);
      const mag = Number.isFinite(rawMag)
        ? Math.max(1, Math.min(10_000, Math.round(Math.abs(rawMag))))
        : rawMag === Number.POSITIVE_INFINITY || rawMag === Number.NEGATIVE_INFINITY
          ? 10_000
          : 300;
      const dir = typeof args.direction === "string" ? args.direction.toLowerCase() : "down";
      let deltaX = 0;
      let deltaY = 0;
      if (dir === "up") {
        deltaY = mag;
      } else if (dir === "down") {
        deltaY = -mag;
      } else if (dir === "left") {
        deltaX = mag;
      } else if (dir === "right") {
        deltaX = -mag;
      } else {
        deltaY = -mag;
      }
      return {
        actions: [{ kind: "scroll", point, deltaX, deltaY }],
        intent,
        safetyDecision,
      };
    }

    case "type":
    case "type_text_at": {
      const parsed = typeArguments.safeParse(args);
      if (!parsed.success ||
          (args.point !== undefined && (args.x !== undefined || args.y !== undefined)) ||
          (typeof args.x === "number") !== (args.y !== undefined) ||
          (args.press_enter !== undefined && args.pressEnter !== undefined && args.press_enter !== args.pressEnter) ||
          (args.clear_before_typing !== undefined && args.clearFirst !== undefined && args.clear_before_typing !== args.clearFirst)) {
        return { actions: [], intent, unsupportedReason: "Invalid typing controls, target or text." };
      }
      const { text } = parsed.data;
      if (isDeniedCommand(text)) {
        return { actions: [], safetyDecision: { decision: "block", explanation: "Blocked a dangerous shell command." } };
      }
      const hasCoords = args.x !== undefined || args.point !== undefined;
      const pressEnter = parsed.data.press_enter ?? parsed.data.pressEnter;
      const clearFirst = parsed.data.clear_before_typing ?? parsed.data.clearFirst;
      return {
        actions: [
          {
            kind: "type",
            ...(hasCoords ? { point: pointFromArgs() } : {}),
            text,
            ...(pressEnter !== undefined ? { pressEnter } : {}),
            ...(clearFirst !== undefined ? { clearFirst } : {}),
          },
        ],
        intent,
        safetyDecision,
      };
    }

    case "canvas":
    case "canvas_list":
    case "draw_screen_annotation":
    case "show_glass_platter":
    case "show_screen_label":
    case "clear_screen_annotations":
      try {
        return { actions: mapLiveToolCallToDesktopActions(name, args, options.axBounds), intent, safetyDecision };
      } catch (error) {
        return { actions: [], intent, safetyDecision, unsupportedReason: String(error) };
      }

    case "hold":
    case "release":
    case "angle": {
      const point = args.point ?? { x: args.x, y: args.y };
      const actions = mapLiveToolCallToDesktopActions(name, { ...args, point });
      return {
        actions,
        intent,
        safetyDecision,
        ...(actions.length === 0 ? { unsupportedReason: name === "hold"
          ? "Invalid hold arguments. Supply x, y and a button or non-empty keys."
          : "Invalid " + name + " arguments" } : {}),
      };
    }

    case "hotkey":
    case "key_combination": {
      let keys: string[] = [];
      if (Array.isArray(args.keys)) {
        keys = args.keys
          .map((k) => String(k).trim())
          .filter((k) => k.length > 0);
      } else if (typeof args.keys === "string") {
        keys = args.keys
          .split("+")
          .map((k) => k.trim())
          .filter((k) => k.length > 0);
      }
      if (keys.length === 0) {
        return {
          actions: [],
          intent,
          safetyDecision,
          unsupportedReason: "hotkey called with empty keys",
        };
      }
      if (keys.length > 1 && keys.some(isSymbolicHotkey)) {
        return { actions: [], intent, safetyDecision, unsupportedReason: "Use a symbolic hotkey on its own" };
      }
      return {
        actions: [{ kind: "hotkey", keys }],
        intent,
        safetyDecision,
      };
    }

    case "press_key": {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (!key) {
        return {
          actions: [],
          intent,
          safetyDecision,
          unsupportedReason: "press_key called with empty key",
        };
      }
      return {
        actions: [{ kind: "hotkey", keys: [key] }],
        intent,
        safetyDecision,
      };
    }

    case "go_back":
      return {
        actions: [{ kind: "hotkey", keys: ["Command", "["] }],
        intent,
        safetyDecision,
      };

    case "go_forward":
      return {
        actions: [{ kind: "hotkey", keys: ["Command", "]"] }],
        intent,
        safetyDecision,
      };

    case "wait": {
      const rawMs =
        args.milliseconds !== undefined
          ? Number(args.milliseconds)
          : (args.seconds !== undefined ? Number(args.seconds) : 1) * 1000;
      return {
        actions: [
          {
            kind: "wait",
            milliseconds: clampWaitMilliseconds(rawMs, maxWaitMs),
          },
        ],
        intent,
        safetyDecision,
      };
    }

    case "wait_5_seconds":
      return {
        actions: [
          {
            kind: "wait",
            milliseconds: clampWaitMilliseconds(5000, maxWaitMs),
          },
        ],
        intent,
        safetyDecision,
      };

    case "take_screenshot":
      return {
        actions: [],
        intent,
        safetyDecision,
        isScreenshotOnly: true,
        isTerminalDone: false,
      };

    case "inspect_active_window":
    case "inspect":
      return {
        actions: [{
          kind: "inspect",
          ...(args.point || (args.x !== undefined && args.y !== undefined) ? { point: pointFromArgs() } : {}),
        }],
        intent,
        safetyDecision,
        isTerminalDone: false,
      };

    default:
      return {
        actions: [],
        intent,
        safetyDecision,
        unsupportedReason: `Unsupported computer_use function: ${name}`,
      };
  }
}

function targetPointForConfirm(action: DesktopAction): NormalizedPoint {
  switch (action.kind) {
    case "click":
    case "double_click":
    case "right_click":
    case "move":
    case "hold":
    case "scroll":
    case "label":
    case "confirm":
      return action.point;
    case "drag":
      return action.from;
    case "type":
      return action.point ?? { x: 500, y: 500 };
    default:
      return { x: 500, y: 500 };
  }
}

function cursorAfterDesktopAction(
  action: DesktopAction,
  previous: NormalizedPoint | null,
  frame: RecordedFrame,
): NormalizedPoint | null {
  if (action.kind === "move" && frame.displays?.some(({ thumbnailRect: rect }) =>
    rect && action.point.x >= rect.x1 && action.point.x <= rect.x2 &&
    action.point.y >= rect.y1 && action.point.y <= rect.y2
  )) {
    return previous;
  }
  switch (action.kind) {
    case "click":
    case "double_click":
    case "right_click":
    case "move":
    case "hold":
    case "scroll":
      return action.point;
    case "drag":
      return action.to;
    case "type":
      return action.point ?? previous;
    default:
      return previous;
  }
}

function summarizeExecutedAction(action: DesktopAction, intent?: string): string {
  let base: string;
  switch (action.kind) {
    case "click":
      base = `click(${action.point.x}, ${action.point.y}${action.clickCount && action.clickCount > 1 ? `, x${action.clickCount}` : ""})`;
      break;
    case "double_click":
      base = `double_click(${action.point.x}, ${action.point.y})`;
      break;
    case "right_click":
      base = `right_click(${action.point.x}, ${action.point.y})`;
      break;
    case "move":
      base = `move(${action.point.x}, ${action.point.y})`;
      break;
    case "drag":
      base = `drag(${action.from.x},${action.from.y} -> ${action.to.x},${action.to.y})`;
      break;
    case "scroll":
      base = `scroll(${action.point.x}, ${action.point.y}, dx=${action.deltaX}, dy=${action.deltaY})`;
      break;
    case "type": {
      const preview =
        action.text.length > 32 ? `${action.text.slice(0, 29)}...` : action.text;
      const ptPrefix = action.point ? `@(${action.point.x},${action.point.y}) ` : "";
      base = `type(${ptPrefix}${JSON.stringify(preview)}${action.pressEnter ? ", enter=true" : ""})`;
      break;
    }
    case "hotkey":
      base = `hotkey(${action.keys.join("+")})`;
      break;
    case "wait":
      base = `wait(${action.milliseconds}ms)`;
      break;
    case "inspect":
      base = "inspect_active_window()";
      break;
    default:
      base = action.kind;
      break;
  }
  return intent ? `${base} — ${intent}` : base;
}

/**
 * Fast O(1) heuristic detecting whether two Base64-encoded JPEG screenshots differ meaningfully.
 * Skips the fixed JFIF header and compares payload length plus 48 evenly spaced slices.
 */
export function hasMeaningfulFrameChange(
  previousBase64: string,
  nextBase64: string,
): boolean {
  if (!previousBase64 || !nextBase64) {
    return true;
  }
  if (previousBase64 === nextBase64) {
    return false;
  }
  const maxLen = Math.max(previousBase64.length, nextBase64.length);
  if (maxLen < 256) {
    return previousBase64 !== nextBase64;
  }
  if (Math.abs(previousBase64.length - nextBase64.length) / maxLen >= 0.0035) {
    return true;
  }
  const startOffset = Math.min(200, Math.floor(maxLen * 0.05));
  const usableSpan = Math.max(1, Math.min(previousBase64.length, nextBase64.length) - startOffset - 16);
  const sampleCount = 48;
  let differingSamples = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const pos = startOffset + Math.floor((usableSpan * i) / sampleCount);
    if (previousBase64.slice(pos, pos + 12) !== nextBase64.slice(pos, pos + 12)) {
      differingSamples += 1;
      if (differingSamples >= 2) {
        return true;
      }
    }
  }
  return false;
}

function nearby(a: NormalizedPoint, b: NormalizedPoint, frame: RecordedFrame): boolean {
  return Math.hypot((a.x - b.x) * frame.widthPx / 1000, (a.y - b.y) * frame.heightPx / 1000) <= 24;
}

function isBrowser(frame: RecordedFrame, tree?: string): boolean {
  return Boolean(browserForBundleId(frame.frontmostBundleId)) ||
    /^TREE:\nAX(?:Window|Application) "(?:Safari|Google Chrome|Firefox|Microsoft Edge|Brave Browser|Arc)\b/i.test(tree ?? "");
}

function currentPullRequest(tree: string): string | undefined {
  // Only browser chrome or the page title can identify a destination. Links and form values belong to the document.
  const chrome = tree.split(/^\s*AXWebArea\b/m, 1)[0]!;
  const address = chrome.match(/^\s*AX(?:TextField|ComboBox|SearchField) "(?:Address(?: Bar| and Search Bar)?|Location|Smart Search Field|Search or enter website name|地址栏|智能搜索栏)" value="([^"]+)"/im)?.[1];
  if (address) return address.split(/[?#]/, 1)[0]?.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
  return tree.match(/^\s*AX(?:Window|WebArea) "[^"\n]*\b(?:PR|pull request)\s*#(\d+)\b/im)?.[1];
}

function browserChanges(before: string, after: string, point?: NormalizedPoint): string[] {
  const hints: string[] = [];
  const address = (tree: string) => tree.match(/^\s*AX(?:TextField|ComboBox|SearchField)\b[^\n]*(?:address|location|smart search|search or enter|地址|网址|智能搜索|url)[^\n]*value="([^"]+)"/im)?.[1];
  const oldURL = address(before), newURL = address(after);
  if (oldURL && newURL) {
    hints.push(oldURL === newURL ? "AX address bar URL unchanged." : "AX address bar URL changed.");
  }
  if (point) {
    const playback = (tree: string) => {
      const buttons = [...tree.matchAll(/^\s*AXButton "(Play|Pause|播放|暂停)(?: [^"]*)?"(.*)$/gim)];
      const button = buttons.find(b => b[2]?.includes(`@(${point.x},${point.y})`)) ??
        (buttons.length === 1 ? buttons[0] : undefined);
      return button && (/^(?:play|播放)$/i.test(button[1]!) ? "Play" : "Pause");
    };
    const from = playback(before), to = playback(after);
    if (from && to && from !== to) hints.push(`AX playback button changed from ${from} to ${to}.`);
  }
  return hints;
}

export type UserReference = "pointer" | "selection" | "here" | "destination";

// Classify the user's words, never an inspect tool argument or text they want typed.
export function requestedReference(request: string): UserReference | undefined {
  const text = request.trim().replace(/[“「"『][^”」"』]*[”」"』]/gu, "").replace(/[。！？.!?]+$/u, "");
  if (/^(?:请)?(?:帮我)?(?:输入|键入|填入|搜索|清除|删除|复制|剪切|(?:please )?(?:type|enter|search|select|clear|delete|copy|cut)\b)/iu.test(text)) return;
  const pointing = /(?:鼠标|光标|指针)(?:当前|现在|正|所)?(?:指[向着的]|停|悬|下|处|位置|所在)|我(?:正|所|在)?指(?:的|向|着)|\b(?:(?:under|near|at) (?:my|the) (?:mouse|pointer|cursor)|I(?:'m| am)? pointing (?:at|to)|am I pointing at)\b/iu;
  const target = /(?:点击|点一下|双击|按下|(?:^|[，,]\s*)(?:请)?(?:帮我)?点|\bclick )\s*([^，,。.!?（(]+)/iu.exec(request)?.[1];
  if (target && !/^(?:这|here\b|this\b)/iu.test(target) && !pointing.test(target)) return;
  if (/拖[动拽]?(?:到(?:那[里儿边]|那一?个)去?|过去)吧?$|\bdrag .+ (?:to )?there$/iu.test(text)) return "destination";
  if (/^(?:请)?(?:告诉我)?我选中?了什么$|^what did I select$/iu.test(text)) return "selection";
  const selection = /我?(?:现在|当前|刚才|这段)?(?:选[中取]|我选|所选|划选|选区中?)(?:了?的)?[这那]?(?:段[落话]?|句[子话]?|行|文字|文本|内容)|\b(?:(?:the |my )?selected (?:text|passage|paragraph|content|line|sentence)|(?:my|the) selection|(?:what|text) I (?:have )?selected)\b/iu.exec(text);
  if (selection) {
    const before = text.slice(0, selection.index).trim();
    const after = text.slice(selection.index + selection[0].length).trim();
    const action = /^(?:请|帮我|把|将)*$/u.test(before) ? after : (before + " " + after).trim();
    if (/^(?:请|帮我|麻烦|能否|请问)*(?:解释|总结|概括|描述|朗?读|是?什么(?:意思)?|翻译(?:\s*[成为].+)?)(?:一下)?$/u.test(action) ||
        /^(?:please )?(?:explain|summarize|read|describe|what (?:does mean|is)|translate(?: in(?:to)? .+)?)$/iu.test(action)) return "selection";
  }
  if (pointing.test(text)) return "pointer";
  if (/(?:^|点击|点一下|解释|看[看下]|帮我看)(?:这里|这儿|这个)(?:是什么|是啥|什么意思|怎么用|按钮|图标)?$|\b(?:click here|what(?:'s| is) (?:this|here))$/iu.test(text)) return "here";
}

export function formatSkydivePromptMetadata(params: {
  frame: RecordedFrame;
  cursorPosition: NormalizedPoint | null;
  userPoint?: NormalizedPoint;
  heldModifiers?: string[];
  recentCommands: string[];
  visualChanged?: boolean;
  sawStaleInterruption?: boolean;
  memoryLoopNudge?: boolean;
  initialAxSnapshot?: string;
  feedback?: string[];
  partialTypedText?: string;
  memoryContext?: string;
}): string {
  const lines: string[] = [
    "[Desktop State Metadata]",
    `Frame: #${params.frame.frameId} (${params.frame.widthPx}x${params.frame.heightPx} px; coordinates use 0..1000 normalized grid)`,
    params.cursorPosition
      ? `AI cursor position: (${params.cursorPosition.x}, ${params.cursorPosition.y}) [drawn as dark arrow with white border & cyan tail dot]`
      : "AI cursor position: not yet positioned on screen",
  ];

  if (params.userPoint) {
    lines.push(`User pointer position: (${params.userPoint.x}, ${params.userPoint.y}). Use this for the user's pointing gesture. Named controls take priority. Never infer the user's position from the AI cursor.`);
  }
  lines.push("Held modifiers: " + (params.heldModifiers?.join("+") || "none"));
  if (isBrowser(params.frame, params.initialAxSnapshot)) {
    lines.push("In a multi-tab browser, use ⌘W to close one page. ⌘Q quits the entire browser.");
  }
  if (params.feedback) lines.push(...params.feedback);

  if (params.frame.changedRect) {
    const { x1, y1, x2, y2 } = params.frame.changedRect;
    lines.push(`Last visual delta bounding box: [${x1}, ${y1}, ${x2 - x1}, ${y2 - y1}] (x, y, width, height)`);
  }

  if (params.frame.displays && params.frame.displays.length >= 2) {
    const activeId = params.frame.activeDisplayId;
    const mouseId = params.frame.mouseDisplayId;
    const peekingNote = params.frame.isPeekingDisplay ? " (peeking)" : "";
    lines.push(
      "Multi-display layout: The frame shows the active display in the top large view and all connected displays as proportional thumbnails in the bottom strip. The large view follows the mouse by default. The red thumbnail outline marks the mouse's display, and the cyan thumbnail outline marks the active large view display. Click a thumbnail to peek at that display without moving the mouse.",
      "Thumbnails may be stale or gray. A move into a thumbnail only prepares the click. Wait for a fresh frame after peeking, then move inside the large view to work. Drawings persist per display.",
    );
    if (activeId !== undefined || mouseId !== undefined) {
      const stateParts: string[] = [];
      if (activeId !== undefined) {
        stateParts.push(`active large view display=#${activeId}${peekingNote}`);
      }
      if (mouseId !== undefined) {
        stateParts.push(`mouse display=#${mouseId}`);
      }
      lines.push(`Display state: ${stateParts.join(", ")}`);
    }
    lines.push("Displays (in bottom thumbnail strip order):");
    params.frame.displays.forEach((d, idx) => {
      const tags: string[] = [];
      if (activeId !== undefined && d.id === activeId) {
        tags.push(params.frame.isPeekingDisplay ? "active/peeking" : "active");
      }
      if (mouseId !== undefined && d.id === mouseId) {
        tags.push("mouse");
      }
      const tagSuffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      const thumbSuffix = d.thumbnailRect
        ? ` thumbnail=(${d.thumbnailRect.x1},${d.thumbnailRect.y1})..(${d.thumbnailRect.x2},${d.thumbnailRect.y2})`
        : "";
      lines.push(
        `  ${idx + 1}. display #${d.id}: bounds=(${Math.round(d.originX)},${Math.round(d.originY)} ${Math.round(d.widthPoints)}x${Math.round(d.heightPoints)} pt)${thumbSuffix}${tagSuffix}`,
      );
    });
  }

  if (params.visualChanged === false) {
    lines.push(
      "Visual change since previous frame: minimal/unchanged. Check the result and focus. Use inspect_active_window for exact @(x,y) coordinates before adjusting the action. Never blindly repeat it.",
    );
  }

  if (params.partialTypedText !== undefined) {
    lines.push(`Interrupted typing, partialTypedText=${JSON.stringify(params.partialTypedText)}. This prefix was already inserted. Inspect the field and do not type it again.`);
  }

  if (params.sawStaleInterruption) {
    lines.push(
      "Interruption notice: Earlier commands may already have taken effect. Use this fresh picture to decide what to do next. Do not repeat those actions blindly.",
    );
  }

  if (params.memoryLoopNudge) {
    lines.push(
      "Memory loop notice: Multiple consecutive turns called only vfs_memory/manage_task without acting on the desktop. Execute the next GUI action on screen or stop calling tools and summarize completion now.",
    );
  }

  if (params.recentCommands.length > 0) {
    lines.push("Confirmed commands:");
    for (const cmd of params.recentCommands.slice(-6)) {
      lines.push(`- ${cmd}`);
    }
  }

  if (params.initialAxSnapshot) {
    const trimmedAx = params.initialAxSnapshot.trim();
    if (
      trimmedAx.length > 0 &&
      !trimmedAx.startsWith("[accessibility_permission_required]") &&
      !trimmedAx.startsWith("[no_frontmost_application]")
    ) {
      const boundedAx =
        trimmedAx.length > 1800
          ? `${trimmedAx.slice(0, 1800)}\n… (call inspect_active_window for full updated tree)`
          : trimmedAx;
      lines.push(`Active Window Accessibility Snapshot:\n${boundedAx}`);
    }
  }

  if (params.memoryContext && params.memoryContext.trim().length > 0) {
    lines.push(params.memoryContext.trim());
  }

  return lines.join("\n");
}

export interface DispatchActionCallbacks {
  isActive?: () => boolean;
  applicationOpened?: (event: ApplicationOpenedEnvelope) => void;
  updatePreview?: (commandId: string, op: "delta" | "ready", action: DesktopAction, userConfirmed?: boolean) => void;
  dispatchAndAwaitResult: (params: {
    discardLocal?: boolean;
    onUncertainEffect?: () => void;
    onTiming?: CommandTiming;
    preview?: { id: string; timeout: () => void };
    basisFrame: RecordedFrame;
    action: DesktopAction;
    intent?: string;
    userConfirmed?: boolean;
    requiredBundleId?: string;
    targetMode?: CommandDispatch["targetMode"];
    documentCheck?: CommandDispatch["documentCheck"];
    onDispatched?: (commandId: string) => void;
    signal: AbortSignal;
  }) => Promise<CommandResultEnvelope>;
  dispatchConfirmAndAwaitDecision: (params: {
    basisFrame: RecordedFrame;
    confirmId: string;
    point: NormalizedPoint;
    title: string;
    timeoutMs: number;
    signal: AbortSignal;
  }) => Promise<ConfirmDecisionOutcome>;
}

export interface CuaRunnerOptions {
  readonly execution?: ExecutionPolicy;
  confirmActions?: boolean;
  adapter: CuaModelAdapter;
  fence: CausalFrameFence;
  callbacks: DispatchActionCallbacks;
  taskStore?: TaskCheckpointStore;
  freshFrameTimeoutMs?: number;
  postActionFrameWaitMs?: number;
  confirmTimeoutMs?: number;
  commandTimeoutMs?: number;
  autoInspectOnStart?: boolean;
}

export const unverifiedAction = "未观察到操作结果，未重复执行";

export interface TaskReceipt {
  kind: "success" | "info" | "paused" | "error";
  text: string;
  commandId?: string;
}

type OpenResult = Pick<CommandResultEnvelope, "status" | "detail"> & { receipt?: TaskReceipt; searchStopped?: true };

function applicationReceipt(appName: string, frame: RecordedFrame | null, snapshot?: string): TaskReceipt {
  const app = localizedApplications.get(appName);
  // AXWindowInspector prefixes the root with the owning app and bundle before the document title.
  const owner = snapshot?.match(/^TREE:\nAX(?:Window|Application) "[^"\n—]+ \(([\w-]+(?:\.[\w-]+)+)\)(?: — |")/)?.[1];
  const noWindow = snapshot?.match(/^\[(?:no_window_on_display|no_frontmost_application|frontmost_is_skypilot)\]/);
  if (app && !noWindow && !frame?.isPeekingDisplay && frame?.frontmostBundleId?.toLowerCase() === app.bundleId.toLowerCase() &&
      (!owner || owner.toLowerCase() === app.bundleId.toLowerCase())) {
    return { kind: "success", text: `${app.title}已打开` };
  }
  return { kind: "info", text: `已请求打开${app?.title ?? appName}` };
}

export function pressesEnter(action: DesktopAction): boolean {
  if (action.kind === "type") return action.pressEnter === true;
  return (action.kind === "hotkey" || action.kind === "hold") &&
    (action.keys ?? []).some(key => key.split("+").some(part => /^(?:enter|return|kp_enter|numpadenter)$/i.test(part.trim())));
}

const editableRole = /^AX(?:TextField|TextArea|SearchField|ComboBox)\b/;
const submissionLabel = /发送|提交|发布|发出去|\b(?:send|submit|publish)\b/iu;

function actionReceipt(action: DesktopAction, commandId: string, clickOnly: boolean): TaskReceipt | undefined {
  switch (action.kind) {
    case "click":
    case "double_click":
    case "right_click":
      return { kind: clickOnly ? "success" : "info", text: "已点击" };
    case "type":
      return { kind: "info", text: action.pressEnter ? "已输入，已按回车" : "已填写，尚未提交", commandId };
    case "hold":
    case "hotkey":
      if (pressesEnter(action)) return { kind: "info", text: "已按回车" };
      return action.kind === "hotkey" ? { kind: "info", text: "已按快捷键" } : undefined;
    case "drag":
      return { kind: "info", text: "已拖动" };
    case "scroll":
      return { kind: "info", text: "已滚动" };
  }
}

function focusedField(tree: string) {
  const fields = [...tree.matchAll(/^(?:\+ )? *(AX(?:TextField|TextArea|SearchField|ComboBox)(?: "[^"\n]*")?)(?: value="([^"\n]*)")? [^\n]*\[focused\](?: \[selected\])?( @\(\d+,\d+\))?/gm)];
  if (!fields.length) {
    const identity = /^The focused UI element is (AX\w+(?: "[^"\n]*")?(?: @\(\d+,\d+\))?)$/m.exec(tree)?.[1];
    return { identity, value: undefined };
  }
  if (fields.length !== 1) return;
  const [, label, value, position = ""] = fields[0]!;
  return { identity: label + position, value };
}

function requestedField(goal: string, snapshot: string) {
  const field = focusedField(snapshot);
  if (field?.value === undefined || field.value === "" && snapshot.includes(" [disabled] [focused]")) return;
  const input = /^(?:请)?(?:帮我)?(?:(?:在|往|向)(搜索|输入|文本|地址)[框栏](?:中|里|内)?)?\s*(?:输入|键入|填入)\s*(.+?)(?:[，,]\s*先?(?:别|不要|不用)(?:按)?(?:回车|发|发送|提交))?[。！!]?$/u.exec(goal);
  const english = /^(?:please )?(?:type|enter) (.+) (?:in|into) (?:the )?(search box|search bar|address bar|text box|field)[.!]?$/iu.exec(goal);
  const literal = input?.[2] ?? english?.[1];
  if (!literal) return;
  const target = input?.[1] ?? english?.[2]?.toLowerCase();
  if (target === "搜索" || target?.startsWith("search")) {
    if (!isSearchField(field.identity) && !(field.value && field.identity.includes("搜索"))) return;
  } else if ((target === "地址" || target === "address bar") && !/地址|\baddress\b/iu.test(field.identity)) return;
  const text = literal.match(quotedText)?.[0] === literal ? literal.slice(1, -1) : literal;
  if (field.value === "" || field.value === text) return { text, identity: field.identity, matches: field.value === text };
}

function promisesAction(reply: string): boolean {
  const statement = reply.replace(/^(?:好的?|没问题|稍等|sure|ok(?:ay)?)(?:[，。！!,. ]+|$)/iu, "");
  return !statement || /^(?:我(?:现在|马上)?(?:来|会|将|帮)|正在|接下来|i(?:['’]ll| will)\b)/iu.test(statement) &&
    !/(?:不[到能]|没有|无法|权限|需要|请(?:先|提供|指定)|[?？])|\b(?:need|cannot|permission)\b/iu.test(statement);
}

function navigationChanged(before: string, after: string, visited: Set<string>): boolean {
  const states = (tree: string) => tree.split("\n").flatMap(row => {
    const title = visibleAXTitle(row);
    if (!title) return [];
    const field = row.match(/ value="[^"]*"/)?.[0] ?? "";
    return [(title + field + (row.includes("[focused]") ? " [focused]" : "")).replace(/\d+/g, "#")];
  });
  for (const state of states(before)) visited.add(state);
  const current = states(after);
  const changed = current.some(state => !visited.has(state));
  for (const state of current) visited.add(state);
  return changed;
}

function controlsAt(index: AXControls | null | undefined, point: NormalizedPoint) {
  return index?.controls.filter(({ bounds }) => point.x >= bounds.x1 && point.x <= bounds.x2 &&
    point.y >= bounds.y1 && point.y <= bounds.y2) ?? [];
}

const searchLabel = /搜索|检索|查询|\b(?:search|query)\b/iu;

function isSearchField(field: string): boolean {
  return field.startsWith("AXSearchField") || /^(?:AXTextField|AXComboBox)/.test(field) && searchLabel.test(field);
}

function isSearchNavigation(action: DesktopAction, intent = "", tree?: string, draft?: { index?: AXControls }): boolean {
  if (!pressesEnter(action) && action.kind !== "click" && action.kind !== "double_click") return false;
  if (/发送|回复|提交(?:表单|订单)|支付|删除|发布|\b(?:send|reply|pay|delete|publish)\b/iu.test(intent)) return false;
  if (!pressesEnter(action)) return searchLabel.test(intent);
  let field = focusedField(tree ?? "")?.identity ?? "";
  if (draft && action.kind === "type" && action.point) {
    const control = controlsAt(draft.index, action.point).find(c => editableRole.test(c.role));
    const location = "@(" + action.point.x + "," + action.point.y + ")";
    field = control ? control.role + " " + control.title :
      tree?.split("\n").find(row => editableRole.test(row.trimStart()) && row.includes(location))?.trimStart() ?? "";
  }
  return isSearchField(field) ||
    searchLabel.test(intent) && (draft ? !field && !/AX(?:Button|Link|MenuItem) .*\[focused\]/.test(tree ?? "") : !field.startsWith("AXTextArea"));
}

export interface CuaRunOutcome extends Record<string, unknown> {
  executed?: boolean;
  evidence?: "application" | "goal" | "document";
  status: "ok" | "skipped_stale" | "blocked_safety" | "cancelled_by_user" | "error";
  reason?: "post_action_frame_timeout" | "submission_failed";
  summary: string;
  receipt?: TaskReceipt;
  stepsExecuted: number;
  skippedStaleCount: number;
}

// Local to the current request. A successful tool response alone does not imply completion.
type TypingState = { partialTypedText?: { goal: string; text: string; field?: string | null } };

export interface DesktopTaskProgress {
  typing?: TypingState;
  work?: DocumentWork;
  goal: string;
  currentStep?: string;
  remaining?: string[];
  lastVerified?: string;
  verifiedItems?: Set<string>;
  waited?: boolean;
  checklist?: ReturnType<typeof identifyChecklist>;
  facts?: Set<string>;
  stepLimit?: number;
  rounds?: number;
  requests?: number;
  retries?: number;
  activeMs?: number;
  budgetStartMs?: number;
  steering?: string;
  scope?: { instruction: string; total: number; keys?: string[] };
  completed?: boolean;
  paused?: "takeover" | "step_limit" | "uncertain" | "document_check" | "goal_check" | "stalled" | "active_time" | "waiting";
  openedApp?: string;
  openedUrl?: boolean;
  lastCommand?: string;
  confirmedCommands?: string[];
  scrollDeltaY?: number;
  submitted?: boolean;
  createdBody?: { bundleId?: string; field?: string; ref?: string };
  lastEdit?: { text: string; field?: string; ref?: string; expected: string; point?: NormalizedPoint; frameId: number;
    target?: DesktopTaskProgress["target"] };
  pendingEffect?: { commandId: string; frameId: number; expected?: string; recipient?: string;
    submission?: { kind: "发送" | "提交" | "发布"; text?: string }; target?: DesktopTaskProgress["target"] };
  target?: { bundleId?: string; displayGeneration: number; displayId?: number; lineageId?: string };
}

function hasWaitLabel(snapshot: string | undefined, label: string, region: NormalizedRect): boolean {
  return snapshot?.split("\n").some(row => {
    if (/^\s*- /.test(row)) return false; // A removed AX diff entry is no longer visible.
    const point = row.match(/@\((\d+),\s*(\d+)\)/);
    if (point && (+point[1]! < region.x1 || +point[1]! > region.x2 || +point[2]! < region.y1 || +point[2]! > region.y2)) return false;
    return row.replace(/^TREE:\s*/, "").split('"').some(text => text.trim() === label);
  }) ?? false;
}

const WaitCondition = z.object({
  expected: z.string().trim().min(1),
  region: NormalizedRectSchema.strict().refine(r => r.x1 < r.x2 && r.y1 < r.y2),
  label: z.string().trim().min(1).optional(),
  next: z.string().trim().min(1),
}).strict();

export class CuaRunner {
  public readonly ax = new SemanticResolver();
  private readonly execution?: ExecutionPolicy;
  private readonly adapter: CuaModelAdapter;
  private readonly fence: CausalFrameFence;
  private readonly callbacks: DispatchActionCallbacks;
  private readonly taskStore?: TaskCheckpointStore;
  private readonly freshFrameTimeoutMs: number;
  private readonly postActionFrameWaitMs: number;
  private readonly confirmTimeoutMs: number;
  private readonly confirmActions: boolean;
  private readonly maxWaitMs: number;
  private readonly autoInspectOnStart: boolean;

  private activeAbortController: AbortController | null = null;
  private pointerRecovery?: PointerRecovery;
  private observation?: AbortController;
  private taskWait?: AbortController;
  private routineTarget?: { bundleId?: string; displayGeneration?: number };
  private afterAction?: { frameId: number; completedAtNtpMs: number };
  private streamGeneration?: number;
  private readonly typing: TypingState = {};
  private previewReceipt?: Promise<void>;
  private holdCleanup?: Promise<void>;
  private unsettledRuns = 0;
  private readonly frameListeners = new Set<(frame: RecordedFrame) => void>();

  public constructor(options: CuaRunnerOptions) {
    this.execution = options.execution && { ...options.execution };
    this.adapter = options.adapter;
    this.fence = options.fence;
    this.callbacks = options.callbacks;
    this.taskStore = options.taskStore;
    this.freshFrameTimeoutMs = options.freshFrameTimeoutMs ?? 3000;
    this.postActionFrameWaitMs = options.postActionFrameWaitMs ?? 650;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 10000;
    this.confirmActions = options.confirmActions ?? true;
    const cmdTimeout = options.commandTimeoutMs ?? 15000;
    this.maxWaitMs = Math.max(0, Math.min(10_000, cmdTimeout - 1000));
    this.autoInspectOnStart = options.autoInspectOnStart ?? false;
  }

  public async annotationBounds(description: string, signal: AbortSignal, onTiming?: CommandTiming): Promise<NormalizedRect | undefined> {
    const frame = this.getValidLatestFrame();
    if (!frame) return;
    if (!this.ax.current(frame)) {
      await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
        basisFrame: frame, action: { kind: "inspect", localOnly: true }, signal, onTiming,
      }));
    }
    const current = this.ax.current(this.getValidLatestFrame());
    if (current && !signal.aborted) return SemanticResolver.resolve(description, current.controls)?.bounds;
  }

  public async draftControl(action: DesktopAction, signal: AbortSignal, previous?: AXControls | null, tree?: string) {
    const point = action.kind === "drag" ? action.from :
      action.kind === "click" || action.kind === "double_click" || action.kind === "type" || action.kind === "hold" && action.button
        ? action.point : undefined;
    const space = (action.kind === "hotkey" || action.kind === "hold") && action.keys?.length === 1 &&
      /^(?:space|spacebar| )$/i.test(action.keys[0]!);
    if (!point && !space) return;
    const frame = this.getValidLatestFrame();
    if (!frame) return "layout_changed";
    let index = this.ax.current(frame);
    if (!index && (previous !== undefined || tree || action.kind === "hold") || space && !tree) {
      const result = await this.tryFastInspectSnapshot(frame, signal, this.postActionFrameWaitMs, true);
      signal.throwIfAborted();
      const latest = this.getValidLatestFrame();
      if (!latest || !sameTaskSurface(latest, frame) || this.fence.changedSince(frame.frameId)) return "layout_changed";
      index = this.ax.current(frame);
      tree = result?.axSnapshot;
    }
    if (previous && index && (index.lineageId !== previous.lineageId || index.bundleId !== previous.bundleId ||
        index.activeDisplayId !== previous.activeDisplayId || index.displayGeneration !== previous.displayGeneration)) return "layout_changed";
    const rows = tree?.split("\n").filter(line => /AX(?:Button|MenuItem|Link) /.test(line) && submissionLabel.test(line));
    if (space && rows?.some(row => row.includes("[focused]") || row.startsWith("The focused UI element is "))) return "user_restriction";
    if (!point) return;
    const hits = (controls?: AXControls | null) => controlsAt(controls, point).filter(({ role }) =>
      /^(?:AXButton|AXMenuItem|AXLink)$/.test(role));
    const current = hits(index);
    if (current.length) return current.some(button => submissionLabel.test(button.title)) ? "user_restriction" : undefined;
    if (rows?.some(row => row.includes("@(" + point.x + "," + point.y + ")"))) return "user_restriction";
    // An incomplete index cannot clear a submit point still visible at its original location.
    if (hits(previous).some(({ title, bounds }) => submissionLabel.test(title) && (!index?.controls.length ||
        rows?.some(row => row.includes(title) && row.includes("@(" + Math.round((bounds.x1 + bounds.x2) / 2) + "," +
          Math.round((bounds.y1 + bounds.y2) / 2) + ")"))))) return "layout_changed";
  }

  public notifyFrameRecorded(frame: RecordedFrame): void {
    this.pointerRecovery?.observe(frame);
    if (this.routineTarget?.bundleId && (frame.frontmostBundleId !== this.routineTarget.bundleId ||
        frame.displayGeneration !== this.routineTarget.displayGeneration || frame.isPeekingDisplay)) {
      this.activeAbortController?.abort("application_changed");
    }
    if (this.streamGeneration !== undefined && frame.displayGeneration > this.streamGeneration) {
      this.activeAbortController?.abort("display_changed");
    }
    for (const listener of [...this.frameListeners]) {
      listener(frame);
    }
  }

  public notifyNack(nack: InputNackEnvelope): void {
    this.ax.invalidate();
    this.observation?.abort(nack.scope);
    if (this.taskWait) {
      this.activeAbortController?.abort(nack.scope);
      return;
    }
    if (this.pointerRecovery?.interrupt(nack)) return;
    if (nack.scope === "escape" || this.streamGeneration !== undefined || this.routineTarget) {
      this.activeAbortController?.abort(nack.scope);
    }
  }

  public get isWaiting(): boolean {
    return !!this.taskWait;
  }

  public interruptWait(reason: "steering" | "unsupported" = "steering"): void {
    this.taskWait?.abort(reason);
  }

  public stopPointerRecovery(): void {
    if (this.pointerRecovery) this.activeAbortController?.abort("superseded");
  }

  public get inputCleanup(): Promise<void> | undefined {
    return this.holdCleanup ?? this.previewReceipt;
  }

  public abortActive(reason: CuaAbortReason = "teardown"): void {
    this.activeAbortController?.abort(reason);
    this.activeAbortController = null;
  }

  public async openApplicationOrUrl(
    args: Record<string, unknown>, basisFrame: RecordedFrame, signal: AbortSignal = new AbortController().signal,
    onTiming?: CommandTiming,
    recovery?: PointerRecovery,
    checkStream?: () => void,
    onUncertainEffect?: () => void,
  ): Promise<OpenResult> {
    const browser = browserForBundleId(basisFrame.activeBrowser ?? basisFrame.frontmostBundleId);
    const { appName, url } = resolveMacOpen(args, browser);
    const action = { kind: "authorize_open", appName: appName ?? "Default Browser" } as const;
    const revision = this.fence.getLatestNackRevision();
    const valid = () => this.fence.validateDispatch(basisFrame.frameId, basisFrame.displayGeneration, action).allowed;
    if (!valid()) return { status: "skipped_stale" };
    this.ax.invalidate();
    if (supportsAuthorizeOpen(basisFrame)) {
      const { status, detail } = await this.callbacks.dispatchAndAwaitResult({
        action, basisFrame, signal, onTiming,
        ...((onUncertainEffect || recovery?.guardsWrites) && { onUncertainEffect: onUncertainEffect ?? recovery!.uncertain }),
      });
      if (status !== "ok") {
        return { status, detail: detail ?? (!url && status === "blocked_safety" ? "当前应用范围或安全限制不允许打开此应用" : undefined) };
      }
    }
    recovery?.checkPermission();
    checkStream?.();
    if (signal.aborted) return { status: "cancelled_by_user" };
    if (!valid()) return { status: "skipped_stale" };
    if (url) await launchMacUrl(url, appName);
    else {
      try {
        await launchMacApplication(action.appName);
      } catch (error) {
        if (!supportsAuthorizeOpen(basisFrame) || !isMissingApplication(error, action.appName)) throw error;
        const result = await this.openWithSpotlight(action.appName, basisFrame, signal, () => {
          recovery?.checkPermission();
          checkStream?.();
          return valid() && revision === this.fence.getLatestNackRevision() && this.callbacks.isActive?.() !== false;
        }, onUncertainEffect ?? (recovery?.guardsWrites ? recovery.uncertain : undefined));
        if (result.status !== "ok") {
          if (result.status === "cancelled_by_user" || result.status === "blocked_safety") {
            return { status: result.status, detail: result.detail };
          }
          const detail = result.detail ?? "暂时没找到这个应用";
          return { status: result.status, detail, searchStopped: true, receipt: { kind: "error", text: detail } };
        }
      }
    }
    if (basisFrame.supportsApplicationOpened && !signal.aborted && valid()) {
      this.callbacks.applicationOpened?.(appName ? { type: "application.opened", appName } :
        { type: "application.opened", urlScheme: url!.startsWith("https:") ? "https" : "http" });
    }
    return url ? { status: "ok" } : { status: "ok", receipt: applicationReceipt(action.appName, this.getValidLatestFrame()) };
  }

  private async openWithSpotlight(
    appName: string, frame: RecordedFrame, signal: AbortSignal, current: () => boolean, onUncertainEffect?: () => void,
  ): Promise<OpenResult> {
    const stale = { status: "skipped_stale", detail: "聚焦搜索已中断" } as const;
    const missing = { status: "error", detail: "暂时没找到这个应用" } as const;
    const ambiguous = { status: "error", detail: "找到多个同名应用，请选择要打开的应用" } as const;
    const paths = await findSpotlightApplications(appName);
    if (signal.aborted) return { status: "cancelled_by_user" };
    const latest = this.getValidLatestFrame();
    if (!latest || latest.activeDisplayId !== frame.activeDisplayId || latest.isPeekingDisplay || !current()) return stale;
    if (paths.length > 1) return ambiguous;
    if (paths[0]) {
      await launchSpotlightApplication(paths[0]);
      return { status: "ok" };
    }
    frame = latest;
    const send = async (action: DesktopAction): Promise<Pick<CommandResultEnvelope, "status" | "detail" | "actionCompletedAtNtpMs">> => {
      if (signal.aborted) return { status: "cancelled_by_user" };
      if (!current() || this.getValidLatestFrame()?.frameId !== frame.frameId) return stale;
      if (action.kind === "type" && (isDeniedCommand(action.text) || isHighRiskIntent(action).highRisk)) {
        return { status: "blocked_safety", detail: "无法在聚焦中安全输入此名称" };
      }
      this.ax.invalidate();
      return this.callbacks.dispatchAndAwaitResult({
        action, basisFrame: frame, signal, onUncertainEffect,
        requiredBundleId: action.kind === "hotkey" ? undefined : frame.frontmostBundleId,
      });
    };
    let action: DesktopAction = { kind: "hotkey", keys: ["Spotlight"] };
    for (const step of ["field", "results"]) {
      if (step === "results" || frame.frontmostBundleId?.toLowerCase() !== "com.apple.spotlight") {
        const result = await send(action);
        if (result.status !== "ok") return result;
        if (signal.aborted) return { status: "cancelled_by_user" };
        if (!current()) return stale;
        if (result.actionCompletedAtNtpMs !== undefined) {
          this.afterAction = { frameId: frame.frameId, completedAtNtpMs: result.actionCompletedAtNtpMs };
        }
        const next = await this.waitForNewerValidFrame(frame.frameId, this.freshFrameTimeoutMs, signal);
        if (!next || !current() || signal.aborted || next.isPeekingDisplay || next.activeDisplayId !== frame.activeDisplayId) return stale;
        if (next.frontmostBundleId?.toLowerCase() !== "com.apple.spotlight") return missing;
        frame = next;
      }
      const inspected = await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
        action: { kind: "inspect", localOnly: true }, basisFrame: frame, signal,
      }));
      if (inspected.status !== "ok") return inspected;
      const snapshot = this.ax.current(this.getValidLatestFrame());
      if (!snapshot || snapshot.frameId !== frame.frameId || snapshot.bundleId !== frame.frontmostBundleId) return stale;
      if (step === "field") {
        const fields = snapshot.controls.filter(c => c.role === "AXSearchField" ||
          (c.role === "AXTextField" && /^(?:Spotlight(?: Search)?|聚焦(?:搜索)?)$/i.test(c.title)));
        if (fields.length !== 1 || !fields[0]?.enabled) return missing;
        const { x1, y1, x2, y2 } = fields[0].bounds;
        action = { kind: "type", text: appName, clearFirst: true, pressEnter: false,
          point: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) } };
      } else {
        const point = spotlightApplication(appName, inspected.axSnapshot ?? "", snapshot.controls);
        if (point === "ambiguous") return ambiguous;
        if (!point) return missing;
        action = { kind: "double_click", point };
      }
    }
    return send(action);
  }

  public run(params: {
    goal: string;
    userReference?: UserReference | null;
    referenceIsCurrent?: () => boolean;
    onModelRequest?: () => void;
    checkpoint?: Checkpoint;
    taskOwner?: number | null;
    singleWindow?: boolean;
    restarting?: boolean;
    onVerified?: () => void;
    onTaskWait?: (phase: "waiting" | "still_waiting") => boolean;
    onOperation?: (event: { stage: string; tool?: string; action?: string; status?: string; reason?: string;
      target?: string; bodyFocused?: boolean; step?: number }) => void;
    progress?: DesktopTaskProgress;
    allowPointerRecovery?: boolean;
    allowRenderWaitCredit?: boolean;
    routine?: RoutineCommand;
    afterFrameId?: number;
    maxSteps?: number;
    signal?: AbortSignal;
  }, timing = this.execution?.timing && new ExecutionTiming(this.execution.timing, this.adapter.routeKind ?? "manual")): Promise<CuaRunOutcome> {
    if (!timing) return this.runTask(params);
    timing.mark("runStart");
    return this.runTask(params, timing).then(outcome => {
      timing.mark("runEnd", {
        status: timing.timedOut || outcome.reason === "post_action_frame_timeout" ? "timeout" : outcome.status,
        count: outcome.stepsExecuted,
      });
      return outcome;
    }, error => {
      timing.mark("runEnd", { status: "error" });
      throw error;
    });
  }

  private async runTask(params: Parameters<CuaRunner["run"]>[0], timing?: ExecutionTiming): Promise<CuaRunOutcome> {
    if (this.activeAbortController) {
      this.activeAbortController.abort("superseded" satisfies CuaAbortReason);
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.routineTarget = params.routine ? {} : undefined;
    const { signal } = abortController;
    const task = params.progress;
    const typing = task && params.taskOwner !== undefined ? task.typing ??= {} : this.typing;
    const takePartialTypedText = (goal?: string) => {
      const prefix = typing.partialTypedText;
      typing.partialTypedText = undefined;
      if (!goal || prefix?.goal === goal) return prefix?.text;
    };
    const work = task?.work;
    const log = params.onOperation;
    const skipped = (reason: string) => log?.({ stage: "tool.skipped", reason });
    // Document work stays interruptible between model calls, including while a command is in flight.
    this.streamGeneration = work ? this.fence.getCurrentDisplayGeneration() ?? undefined : undefined;
    const currentGoal = () => params.afterFrameId === undefined ? task?.goal ?? params.goal : params.goal;
    const userGoal = task?.goal ?? params.goal;
    const priorApp = task?.openedUrl || task?.openedApp;
    const lookForList = task && !work && params.afterFrameId === undefined && isListSelection(task.goal);
    const tracking = () => !!task && !work && params.afterFrameId === undefined &&
      (!!task.scope?.keys || task.waited || requiresGoalVerification(task.goal, priorApp));
    const resuming = task?.paused;
    if (task && resuming === "active_time") task.budgetStartMs = task.activeMs;
    if (task) task.paused = undefined;
    let preview: {
      id: string;
      action: ToolPreview["action"];
      intent?: string;
      result: Promise<CommandResultEnvelope>;
      ready: boolean;
      text: string;
      sent: number;
      deferred: boolean;
    } | undefined;

    const onExternalAbort = (): void => {
      const reason =
        (params.signal?.reason as CuaAbortReason | undefined) ?? "tool_cancelled";
      abortController.abort(reason);
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExternalAbort();
      } else {
        params.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const sustained = () => !!work || tracking();
    const maxSteps = () => {
      const explicit = params.maxSteps ?? task?.stepLimit;
      return explicit === undefined ? sustained() ? Infinity : reviewInterval : Math.max(1, Math.min(50, Math.round(explicit)));
    };
    let progressCount = task ? recordProgress(task) : 0;
    let checkpoint = progressCount;
    let stalls = 0;
    let correction: { action: DesktopAction; observed: boolean } | undefined;
    const visited = new Set<string>();
    let transitions = 0;
    let openingViews = !resuming && tracking() ? new Set<string>() : undefined;
    let inspecting = false;
    const timeSpent = () => (task?.activeMs ?? 0) - (task?.budgetStartMs ?? 0);
    const timeNotice = "模型执行时间已达 10 分钟";
    const visualChange = (before: RecordedFrame, after: RecordedFrame) =>
      before.displayGeneration !== after.displayGeneration || before.frontmostBundleId !== after.frontmostBundleId ||
      this.fence.changedSince(before.frameId) ||
      (after.sentAtNtpMs === undefined && hasMeaningfulFrameChange(before.jpegBase64, after.jpegBase64));
    const recovery = this.execution?.recoverPointer && params.allowPointerRecovery && !params.routine &&
      params.afterFrameId === undefined && (this.adapter.routeKind ?? "manual") === "manual"
      ? new PointerRecovery(abortController, maxSteps, this.freshFrameTimeoutMs, visualChange, this.callbacks.isActive)
      : undefined;
    const visual = this.execution?.visualOverlap && !params.routine && params.afterFrameId === undefined &&
      this.adapter.routeKind !== "live";
    const uncertain = visual || work ? () => abortController.abort("uncertain_effect") : undefined;
    const checkVisual = visual ? () => {
      if (this.activeAbortController !== abortController || this.callbacks.isActive?.() === false) {
        abortController.abort("teardown");
      }
      signal.throwIfAborted();
    } : undefined;
    const prepare = this.execution?.prepareFirst && !work && !params.routine && params.afterFrameId === undefined &&
      (this.adapter.routeKind ?? "manual") === "manual";
    // A superseded task may still be waiting for a command, confirmation or held-input cleanup.
    const trackWait = this.execution?.prepareFirst && this.execution.creditRenderWait;
    if (trackWait) this.unsettledRuns++;
    const creditWait = trackWait && params.allowRenderWaitCredit && this.unsettledRuns === 1;
    this.pointerRecovery = recovery;
    let finishHoldCleanup: (() => void) | undefined;
    let stepsExecuted = 0;
    let skippedStaleCount = 0;
    let heldFrame: RecordedFrame | undefined;
    let movedWhileHeld = false;
    let invalidHoldRound: number | undefined;
    let heldModifiers: string[] = [];
    const releaseHeldInputs = async (): Promise<void> => {
      if (!heldFrame) return;
      const result = await this.callbacks.dispatchAndAwaitResult({
        onTiming: timing?.command(),
        basisFrame: heldFrame,
        action: { kind: "release" },
        signal: new AbortController().signal,
      });
      log?.({ stage: "automation.gesture", action: "release", status: result.status, reason: "cleanup" });
      if (result.status === "ok") {
        heldFrame = undefined;
        heldModifiers = [];
      }
    };

    try {
      if (this.previewReceipt) {
        // A superseding run must not build its first prompt before the prior prefix arrives.
        await this.previewReceipt;
        signal.throwIfAborted();
      }
      if (this.holdCleanup) {
        await this.holdCleanup;
        signal.throwIfAborted();
      }
      const pause = (summary: string): CuaRunOutcome => {
        task!.paused = task!.submitted ? "uncertain" : "takeover";
        return { status: "skipped_stale", summary, receipt: { kind: "paused", text: summary }, stepsExecuted, skippedStaleCount };
      };
      const initialFrame = params.afterFrameId === undefined
        ? await this.waitForValidFrame(this.freshFrameTimeoutMs, signal)
        : await this.waitForNewerValidFrame(params.afterFrameId, this.freshFrameTimeoutMs, signal);
      if (!initialFrame) {
        if (timing && !signal.aborted) timing.timedOut = true;
        if (signal.aborted) {
          return {
            status: "cancelled_by_user",
            summary: "Desktop automation cancelled before initial frame.",
            stepsExecuted,
            skippedStaleCount,
          };
        }
        if (params.restarting) return pause("还没看到最新画面，请先显示原来的目标");
        if (work && resuming) return pause("还没看到最新画面，请切回原文档后继续");
        return {
          status: "error",
          summary: "No valid screen capture frame available to start desktop automation.",
          stepsExecuted,
          skippedStaleCount,
        };
      }
      let basisFrame: RecordedFrame = initialFrame;
      signal.throwIfAborted();
      const original = resuming && task?.target;
      const relocate = original && work?.destination.ref;
      if (original && (basisFrame.isPeekingDisplay || original.displayGeneration !== basisFrame.displayGeneration ||
          original.displayId !== basisFrame.activeDisplayId || !relocate && original.bundleId !== basisFrame.frontmostBundleId)) {
        return pause("请切回原来的窗口后继续");
      }
      timing?.mark("basisSelected");
      const routine = params.routine && new SavedRoutine(params.routine, this.taskStore!, initialFrame);
      if (routine) {
        this.routineTarget = { bundleId: routine.bundleId, displayGeneration: initialFrame.displayGeneration };
      }
      const recordOcclusion = (result: CommandResultEnvelope) => {
        if (result.detail === "target_occluded") {
          this.afterAction = {
            frameId: basisFrame.frameId,
            completedAtNtpMs: result.actionCompletedAtNtpMs ?? basisFrame.captureNtpMs,
          };
        }
      };
      let cursorPosition: NormalizedPoint | null = null;
      const recentConfirmedCommands = task?.confirmedCommands?.slice() ?? [];
      const rememberCommand = (command: string) => {
        if (!task) return;
        task.lastCommand = command;
        task.confirmedCommands = [...(task.confirmedCommands ?? []), command].slice(-6);
      };
      let guiActionsExecuted = 0;
      let consecutiveMemoryOnlyTurns = 0;
      let consecutiveRefusals = 0;
      let progress: TaskReceipt | undefined;
      let heldReceipt: TaskReceipt | undefined;
      let failure: TaskReceipt | undefined;
      let openedApp: { name: string; receipt: TaskReceipt } | undefined;
      const openGoal = () => canonicalApplicationName(/^(?:打开 *|open +)(.+?) *[。！.!]?$/i.exec(currentGoal().trim())?.[1] ?? "");
      const openedReceipt = (name: string) => {
        const receipt = applicationReceipt(name, this.getValidLatestFrame());
        if (name !== openGoal()) receipt.kind = "info";
        return receipt;
      };
      if (task?.openedApp) openedApp = { name: task.openedApp, receipt: openedReceipt(task.openedApp) };
      const progressSummary = () => [progress?.text, failure?.text].filter(Boolean).join("。") || "未执行桌面操作";
      const hasFollowUp = /[，,；;]|然后|再|并|提交|发送|\b(?:then|and|submit|send)\b/i.test(currentGoal());
      const clickOnly = !hasFollowUp && !/打开|\bopen\b/i.test(currentGoal()) &&
        /^(?:(?:请)?(?:帮我)?(?:点击|点一下|双击|右键)|(?:please )?(?:(?:double|right)[ -])?click\b)/i.test(currentGoal().trim());
      const requestedPR = currentGoal().match(/\b(?:PR|pull request)\b(?:\s*#?\s*(\d+)\b)?/i);
      let reportActionOnly = clickOnly || !!requestedPR ||
        /页面|网页|链接|搜索结果|提交|发送|回车|https?:\/\/|\b(?:page|website|link|result|submit|send)\b/i.test(currentGoal()) ||
        (isBrowser(basisFrame) && /打开|前往|进入|\b(?:open|visit|navigate)\b/i.test(currentGoal()));
      let documentPause: string | undefined;
      let goalView: GoalObservation | undefined;
      const submissionFailure = (view?: GoalObservation) => {
        const pending = task?.pendingEffect;
        const submission = pending?.submission;
        const text = submission?.text ?? pending?.expected;
        if (!submission || !text || !view || view.commandId !== pending?.commandId ||
            submissionState(view, text, pending.recipient) !== "failed") return;
        const retained = submission.text && focusedField(view.after ?? "")?.value === submission.text;
        const summary = submission.kind + (retained ? "失败，草稿已保留" : "失败，未重复执行");
        return summary;
      };
      const failedSubmission = (summary: string) => ({ ...pause(summary), reason: "submission_failed" as const });
      let lastSubmission: DesktopTaskProgress["pendingEffect"];
      let unobservedSubmission: DesktopTaskProgress["pendingEffect"];
      let resultLabels: string[] | undefined;
      const goalFact = (label?: string) => [task?.target?.bundleId, task?.target?.lineageId, label].join(":");
      let waiting: { start: number; notified: boolean } | undefined;
      let resumedEdit = resuming && !work ? task?.lastEdit : undefined;
      let appliedGoal = currentGoal();
      let appliedSteering: string | undefined;
      let awaitingInput: boolean | undefined;
      const steeringChanged = (dispatched = false) =>
        task?.steering !== appliedSteering || work?.awaitingInput !== awaitingInput ||
        appliedGoal !== currentGoal() && !(dispatched && task?.currentStep === appliedGoal && !tracking());
      const finish = (reply?: string): CuaRunOutcome => {
        const counts = { stepsExecuted, skippedStaleCount };
        if (task?.paused === "active_time") return { status: "ok", summary: timeNotice, receipt: { kind: "paused", text: timeNotice }, ...counts };
        if (routine) return { status: "ok", summary: routine.finish(), ...counts };
        if (failure) return { status: "error", summary: progressSummary(), receipt: failure, ...counts };
        if (work && task) {
          if (documentPause) return pause(documentPause);
          if (task.steering && !nextWorkStep(work)) {
            task.completed = false;
            task.paused = "step_limit";
            const summary = "已核对写入内容，补充要求还待处理";
            return { status: "ok", summary, receipt: { kind: "paused", text: summary }, ...counts };
          }
          const receipt = workReceipt(work);
          task.completed = receipt.kind !== "paused";
          if (!task.completed) task.paused = task.submitted ? "uncertain" : "document_check";
          return { status: "ok", summary: receipt.text, receipt, ...counts,
            ...(receipt.kind === "success" && { evidence: "document" as const }) };
        }
        // Waiting for a control to appear does not change a one-click completion into a result check.
        if (task && tracking() && (task.completed || !canFinishGoal(task, "action", priorApp))) {
          const verified = task.completed === true && !steeringChanged();
          if (!verified) {
            task.completed = false;
            task.paused = task.submitted ? "uncertain" : "goal_check";
            const summary = [task.lastVerified ?? progress?.text ?? "未执行桌面操作", task.remaining?.join("、") || "尚未确认最终结果"].filter(Boolean).join("，");
            return { status: "ok", summary, receipt: { kind: "paused", text: summary }, ...counts };
          }
          const summary = task.lastVerified!;
          const commandId = task.verifiedItems?.size && summary.startsWith("已选中 ") ? progress?.commandId : undefined;
          return { status: "ok", summary, receipt: { kind: "success", text: summary, ...(commandId && { commandId }) },
            evidence: "goal", ...counts };
        }
        if (task?.pendingEffect?.submission) return pause(unverifiedAction);
        if (task) task.completed = !!task.lastCommand;
        const opening = openedApp && progress === openedApp.receipt ? openedReceipt(openedApp.name) : undefined;
        if (opening) progress = opening;
        if (!progress && params.afterFrameId === undefined && isDesktopActionRequest(currentGoal())) {
          const receipt = applicationReceipt(openGoal(), this.getValidLatestFrame(), initialAxSnapshot);
          if (receipt.kind === "success") return { status: "ok", summary: receipt.text, receipt, evidence: "application", ...counts };
          // A completed model turn can be a no-op, including an already populated field.
          const summary = "未执行桌面操作";
          return { status: "ok", executed: false, summary, receipt: { kind: "info", text: summary }, ...counts };
        }
        const summary = progress && reportActionOnly ? progress.text : reply ?? progress?.text ??
          (guiActionsExecuted ? "桌面操作已结束" : "未执行桌面操作");
        return { status: "ok", summary, ...(progress && { receipt: progress }), ...counts,
          ...(opening?.kind === "success" && { evidence: "application" as const }) };
      };

      checkVisual?.();
      let initialInspect: CommandResultEnvelope | undefined;
      const reference = routine || resuming ? undefined : params.userReference === undefined
        ? requestedReference(userGoal) : params.userReference ?? undefined;
      const clarify = (summary: string): CuaRunOutcome => ({
        status: "skipped_stale", summary, receipt: { kind: "info", text: summary }, stepsExecuted, skippedStaleCount,
      });
      if (reference === "destination" || params.userReference === null && requestedReference(params.goal) === "destination") {
        return clarify("请说明要拖到哪里");
      }
      const partial = !params.restarting && !work && resuming && typing.partialTypedText?.goal === userGoal ? typing.partialTypedText : undefined;
      let prefix = partial?.text;
      let localSnapshot: string | undefined;
      const readDocument = async (writeCommandId?: string) => {
        const check = await this.callbacks.dispatchAndAwaitResult({
          basisFrame, action: { kind: "inspect", localOnly: true }, signal,
          documentCheck: writeCommandId ? { writeCommandId } : {},
        });
        signal.throwIfAborted();
        return check.status === "ok" ? check.document : undefined;
      };
      let edit: { requested: string; remaining: string; commandId: string } | undefined;
      if (prefix && partial) {
        // A takeover may have finished the edit. This local read is never sent to the model.
        const inspection = await this.tryFastInspectSnapshot(basisFrame, signal, 550, true, timing);
        signal.throwIfAborted();
        const field = focusedField(inspection?.axSnapshot ?? "");
        const value = field?.value;
        const requested = /(?:输入(?!框)|键入|填入|填写|填|type +|enter +)[ “「"]*([^，。！？,;；!?\n”」"]+)/i.exec(userGoal)?.[1]
          ?.replace(/(?:先)?(?:别|不要)(?:按)?(?:回车|提交|发送)$/, "").trim();
        if (!inspection || (partial.field !== undefined && partial.field !== field?.identity) ||
            !value?.startsWith(prefix) || !requested?.startsWith(value) || this.getValidLatestFrame()?.frameId !== basisFrame.frameId) {
          return pause("无法核实原输入框或已有内容，已停止输入");
        }
        localSnapshot = inspection.axSnapshot;
        edit = { requested, remaining: requested.slice(value.length), commandId: inspection.commandId };
      } else if (!routine && (reference || this.autoInspectOnStart) && !signal.aborted) {
        if (!reference || params.referenceIsCurrent?.() !== false) {
          this.observation = abortController;
          initialInspect = await this.tryFastInspectSnapshot(basisFrame, signal, 550, params.restarting, timing, reference);
          signal.throwIfAborted();
          this.observation = undefined;
        }
        if (reference && initialInspect?.status !== "ok") {
          signal.throwIfAborted();
          return clarify(initialInspect?.detail ?? (reference === "selection" ? "请重新选择要解释的内容" : "请指出具体的对象"));
        }
      }
      const initialAxSnapshot = initialInspect?.axSnapshot;
      const checkedField = params.afterFrameId !== undefined && initialAxSnapshot
        ? requestedField(userGoal, initialAxSnapshot) : undefined;
      const fieldLineage = checkedField && this.ax.current(basisFrame)?.lineageId;
      let fieldFrame = basisFrame.frameId;
      const fieldSatisfied = (): CuaRunOutcome => {
        if (task) task.completed = true;
        const summary = "输入框内容已符合要求";
        return { status: "ok", summary, receipt: { kind: "info", text: summary }, evidence: "goal", stepsExecuted, skippedStaleCount };
      };
      const recheckField = async () => {
        const frame = this.getValidLatestFrame();
        if (!frame || !sameTaskSurface(frame, basisFrame)) return finish();
        this.observation = abortController;
        const result = await this.tryFastInspectSnapshot(frame, signal, this.postActionFrameWaitMs, true, timing);
        signal.throwIfAborted();
        this.observation = undefined;
        const field = requestedField(userGoal, result?.axSnapshot ?? "");
        const latest = this.getValidLatestFrame();
        if (!field || field.identity !== checkedField?.identity || this.ax.current(frame)?.lineageId !== fieldLineage ||
            !latest || !sameTaskSurface(latest, frame) || this.fence.changedSince(frame.frameId)) return finish();
        fieldFrame = frame.frameId;
        if (field.matches) return fieldSatisfied();
        if (checkedField.matches) return finish();
      };
      if (original?.lineageId && !relocate && work?.pending?.kind !== "create" &&
          this.ax.current(basisFrame)?.lineageId !== original.lineageId) {
        return pause("请切回原来的窗口后继续");
      }
      if (task && params.checkpoint?.goal.operation === "select_first") {
        task.target = { bundleId: basisFrame.frontmostBundleId, displayGeneration: basisFrame.displayGeneration,
          displayId: basisFrame.activeDisplayId, lineageId: this.ax.current(basisFrame)?.lineageId };
        task.checklist = basisFrame.isPeekingDisplay ? undefined : identifyChecklist(task, initialAxSnapshot ?? "", params.singleWindow);
      }
      if ((params.restarting || task?.checklist) && task && params.checkpoint) {
        signal.throwIfAborted();
        const saved = params.checkpoint;
        const decision = reconcileChecklist(task, params.restarting ? saved : undefined);
        if (decision === "seek_target") {
          task.target = undefined;
          return pause(saved.pending?.effect === "submit" ? "上次提交结果待核实，未重复提交" :
            saved.goal.operation === "document" ? "请重新指定源资料和目标文档，未重复写入" :
            saved.pending?.effect === "create" ? "请指定上次新建的目标，未重复创建" :
            saved.pending?.effect === "write" ? "请指定上次编辑的位置，未重复写入" :
            saved.goal.operation === "select_first" ? "请切回原来的选项列表后继续" : "请重新指定原来的目标和要求");
        }
        if (params.restarting || task.verifiedItems?.size) params.onVerified?.();
        if (decision === "complete") {
          task.completed = true;
          return finish();
        }
      } else if (resuming && task) {
        const decision = recheckSelection(task, initialAxSnapshot ?? "");
        if (decision === "changed") return pause("请切回原来的选项列表后继续");
        if (decision) params.onVerified?.();
        if (decision === "complete" && !task.steering) {
          task.completed = true;
          return finish();
        }
      }
      if (resumedEdit && !prefix && task) {
        const field = focusedField(initialAxSnapshot ?? "");
        if (!resumedEdit.field || field?.identity !== resumedEdit.field || field.value !== resumedEdit.expected ||
            basisFrame.frameId <= resumedEdit.frameId || resumedEdit.target?.bundleId !== basisFrame.frontmostBundleId ||
            resumedEdit.target?.lineageId !== this.ax.current(basisFrame)?.lineageId) {
          return pause("无法核实原输入框或已有内容，已停止输入");
        }
        if (resumedEdit.ref && (await readDocument())?.ref !== resumedEdit.ref) return pause("请切回原文档后继续");
        if (!tracking() && !task.steering) {
          task.lastVerified = "已核对上次输入";
          task.completed = true;
          return { status: "ok", summary: task.lastVerified, receipt: { kind: "info", text: task.lastVerified }, stepsExecuted, skippedStaleCount };
        }
      }
      if (edit?.remaining === "") {
        typing.partialTypedText = undefined;
        if (!tracking() && !task!.steering) {
          task!.completed = true;
          const summary = "已有内容，尚未提交";
          return { status: "ok", summary, receipt: { kind: "info", text: summary, commandId: edit.commandId }, stepsExecuted, skippedStaleCount };
        }
        prefix = edit.requested;
        resumedEdit = task!.lastEdit = { text: prefix, expected: prefix, field: partial?.field ?? undefined,
          target: task!.target, frameId: basisFrame.frameId };
        edit = undefined;
      }
      let previousEdit = resumedEdit;
      // null means an edit invalidated the index before its bounds were known.
      let draftControls: AXControls | null | undefined;
      const clicks: { point: NormalizedPoint; frame: RecordedFrame; revision: number }[] = [];
      let axTree: string | undefined;
      let lastAXText = localSnapshot;
      let observedTree: string | undefined;
      let observedAX = false;
      let searchReceiptFrame: RecordedFrame | undefined;
      const finishAction = async (reply?: string) => {
        const result = finish(reply);
        // Let the client anchor a confirmed fill. Missing readback must never reopen the action.
        if (searchReceiptFrame && !observedAX && result.receipt?.commandId) {
          const deadline = performance.now() + this.postActionFrameWaitMs;
          const next = await this.waitForNewerValidFrame(searchReceiptFrame.frameId, this.postActionFrameWaitMs, signal);
          const remaining = deadline - performance.now();
          if (next && remaining > 0 && !signal.aborted && !next.busyAnimation && sameTaskSurface(next, searchReceiptFrame)) {
            await this.tryFastInspectSnapshot(next, signal, remaining, true, timing);
          }
        }
        return result;
      };
      const rememberPartial = (text: string) => {
        // Keep the legacy fallback only when no initial inspection was requested.
        const field = observedAX && lastAXText ? focusedField(lastAXText)?.identity : partial?.field;
        typing.partialTypedText = { goal: userGoal, text, field: field ?? (this.autoInspectOnStart || observedAX ? null : undefined) };
      };
      let checkBrowser = false;
      const observeAX = (inspection?: CommandResultEnvelope) => {
        const text = inspection?.axSnapshot;
        observedTree = text?.startsWith("TREE:") ? text : undefined;
        if (!text) return;
        observedAX = true;
        if (text === "[unchanged]") return;
        lastAXText = text;
        // The client's canonical baseline excludes focus and selection footers.
        const tree = text.split(/\n(?:The focused UI element is |Selected text: )/, 1)[0];
        if (checkBrowser && requestedPR && axTree && tree?.startsWith("TREE:") && tree !== axTree && isBrowser(basisFrame, tree)) {
          const id = currentPullRequest(tree);
          if (id && (!requestedPR[1] || id === requestedPR[1]) && currentPullRequest(axTree) !== id) {
            progress = { kind: hasFollowUp ? "info" : "success", text: `已打开 PR #${id}`, commandId: inspection.commandId };
          }
        }
        if (text.startsWith("DIFF:") || (axTree && tree !== axTree)) clicks.length = 0;
        axTree = text.startsWith("TREE:") ? tree : undefined;
      };
      observeAX(initialInspect);
      if (!reference && !axTree && isBrowser(basisFrame, initialAxSnapshot) && initialAxSnapshot &&
          (initialAxSnapshot === "[unchanged]" || initialAxSnapshot.startsWith("DIFF:"))) {
        observeAX(await this.tryFastInspectSnapshot(basisFrame, signal, this.postActionFrameWaitMs, true, timing));
        signal.throwIfAborted();
      }
      const unchangedRoutineFrame = () => {
        signal.throwIfAborted();
        const frame = this.getValidLatestFrame();
        if (!frame || visualChange(basisFrame, frame)) throw new Error("The routine target changed.");
        return frame;
      };

      let lastInjectedMemoryGeneration: number | undefined;
      let cleanupRevision = this.taskStore?.cleanupRevision;
      const memoryReads = new Map<string, number>();
      let taskOwner = params.taskOwner;
      let correctingEmptyTurn = false;

      let context: Parameters<typeof formatSkydivePromptMetadata>[0];
      const metadataForTurn = (state: typeof context) => {
        if (recovery) {
          context = state;
          if (state.partialTypedText !== undefined) recovery.dispatchedWrite();
        }
        return formatSkydivePromptMetadata(state);
      };
      let localRoutineStep: number | undefined;
      let stepIdx = 0;
      let first: PreparedFirst | undefined;
      let checkStream: (() => void) | undefined;
      let turnLineage: string | undefined;
      // A reply can arrive while the model is still deciding to wait. Retain boxes only until its decision.
      const duringDecision: Pick<RecordedFrame, "changedRect" | "busyAnimation">[] = [];
      let leftTarget = false;
      const rememberChange = (frame: RecordedFrame) => {
        if (this.getValidLatestFrame()?.frameId !== frame.frameId) return;
        if (!sameTaskSurface(frame, basisFrame)) {
          leftTarget = true;
          if (correctingEmptyTurn) abortController.abort("target_changed");
        } else if (frame.changedRect) {
          duringDecision.push({ changedRect: frame.changedRect, busyAnimation: frame.busyAnimation });
        }
      };
      let document: WorkObservation | undefined;
      let verifiedCount = work?.verified.length;
      let createFrom: string | undefined;
      let beforeDocumentAction: RecordedFrame | undefined;
      const inspectDocument = async (work: DocumentWork) => {
        const { pending, destination, source } = work;
        const returning = document ? document.ref === source.ref : resuming;
        const lastWrite = !pending && (returning || destination.recheck) ? destination.lastWrite : undefined;
        const writeCommandId = pending?.kind === "write" ? pending.commandId : lastWrite?.commandId;
        const changed = beforeDocumentAction ? visualChange(beforeDocumentAction, basisFrame)
          : pending?.frameId !== undefined && this.fence.changedSince(pending.frameId);
        const current = await readDocument(writeCommandId);
        document = current && { ...current, bundleId: basisFrame.frontmostBundleId };
        // A blank tab first seen after a takeover cannot be attributed to our create command.
        if (pending?.kind === "create" && pending.revision !== this.fence.getLatestNackRevision()) {
          documentPause = "无法确认本次新建的空白文档，请检查已打开的文档";
          return;
        }
        if (resuming && basisFrame === initialFrame && source.ref && !destination.ref && !pending &&
            (document?.ref !== source.ref || source.bundleId !== document?.bundleId)) {
          documentPause = "请切回原来的资料后继续";
          return;
        }
        if (destination.ref) {
          const documentBundle = document?.ref === destination.ref ? destination.bundleId :
            document?.ref === source.ref ? source.bundleId : undefined;
          if (!document || !documentBundle || documentBundle !== basisFrame.frontmostBundleId ||
              basisFrame.isPeekingDisplay || basisFrame.activeDisplayId !== initialFrame.activeDisplayId) {
            documentPause = "请切回原来的资料或目标文档后继续";
            return;
          }
          if (document.ref === source.ref) {
            destination.recheck = false;
            if (!nextWorkStep(work)) destination.recheck = true;
          } else if (!destination.lastWrite && !pending) {
            if (document.empty === false) documentPause = "新建文档已有内容，未继续写入";
            if (returning) destination.recheck = document.empty === undefined;
          } else if (lastWrite && !recheckDocumentWrite(work, document)) {
            documentPause = "上一段内容已变化，未继续写入";
            return;
          } else if (lastWrite && lastWrite !== destination.lastWrite) params.onVerified?.();
        }
        if (document && pending?.frameId !== undefined && basisFrame.frameId > pending.frameId) {
          document = { ...document, commandId: pending.commandId, changed };
          verifyDocumentAction(work, document);
          if (!work.pending) params.onVerified?.();
        }
      };
      const retry = (reason?: string) => {
        if (task) task.retries = (task.retries ?? 0) + 1;
        log?.({ stage: "model.retry", reason });
      };
      const keyboardSurfaceChanged = (basis: RecordedFrame) => {
        const latest = this.fence.latestFrame();
        return latest && !sameTaskSurface(latest, basis);
      };
      const nextTurn = async (request: CuaTurnRequest, inspected = false): Promise<CuaTurnResponse | undefined> => {
        if (routine) {
          signal.throwIfAborted();
          // A local replay can resolve controls without making a model request.
          if (timing) localRoutineStep = stepsExecuted;
          const adapter: CuaModelAdapter = timing ? {
            modelName: this.adapter.modelName,
            nextTurn: async input => {
              localRoutineStep = undefined;
              const reply = await this.adapter.nextTurn({ ...input, onTiming: timing.beginAttempt() });
              if (!signal.aborted) timing.mark("turnAccepted", { count: reply.calls.length });
              return reply;
            },
          } : this.adapter;
          const turn = await routine.nextTurn(stepsExecuted, request, basisFrame, adapter, async () => {
            const result = await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
              basisFrame, action: { kind: "inspect", localOnly: true }, signal, onTiming: timing?.command(),
            }));
            // Check the model's original frame before advancing to the inspected frame.
            const frame = unchangedRoutineFrame();
            const snapshot = this.ax.current(frame);
            if (result.status !== "ok" || snapshot?.bundleId !== routine.bundleId) {
              throw new Error("Cannot verify the routine's app and controls.");
            }
            basisFrame = frame;
            return snapshot.controls;
          });
          unchangedRoutineFrame();
          return turn;
        }
        checkVisual?.();
        if (visual && !request.regroundAfterPointer) {
          turnLineage = this.fence.latestFrame()?.frameId === basisFrame.frameId
            ? this.ax.current(basisFrame)?.lineageId : undefined;
        }
        const revision = this.fence.getLatestNackRevision();
        if (work && task) {
          if (!inspected) {
            await inspectDocument(work);
            log?.(documentProgress(work, document));
          }
          if (documentPause || !nextWorkStep(work) && !task.steering) return;
          // A completed item is the only safe boundary for dropping the old tool history.
          if (verifiedCount !== work.verified.length && !work.pending && !heldFrame) {
            verifiedCount = work.verified.length;
            recentConfirmedCommands.length = 0;
            task.confirmedCommands = [];
            request = {
              goal: task.goal, promptMetadata: metadataForTurn({ frame: basisFrame, cursorPosition, recentCommands: [] }),
              screenshot: { dataBase64: basisFrame.jpegBase64, mimeType: "image/jpeg" }, abortSignal: signal,
            };
          }
          request.workContext = workContext(work, task.goal, document, task.openedApp);
        }
        // Moving a held pointer invalidates the AX cache. Keep the origin window until the drop.
        if (task && !(heldFrame && task.target?.lineageId && sameTaskSurface(basisFrame, heldFrame))) task.target = {
          bundleId: basisFrame.frontmostBundleId, displayGeneration: basisFrame.displayGeneration,
          displayId: basisFrame.activeDisplayId, lineageId: this.ax.current(basisFrame)?.lineageId,
        };
        if (lookForList && task && !task.scope && observedAX && observedTree && !basisFrame.busyAnimation) {
          observeListSelection(task, observedTree);
        }
        const attempt = recovery?.begin(basisFrame, revision, this.ax.current(basisFrame));
        let accepted = false;
        const expired = () => accepted || this.activeAbortController !== abortController;
        let guard: (() => void) | undefined;
        let candidate: PreparedFirst | null | undefined;
        awaitingInput = work?.awaitingInput;
        appliedSteering = task?.steering;
        const revised = appliedGoal !== currentGoal();
        appliedGoal = currentGoal();
        if (task && (tracking() || revised)) {
          request.promptMetadata = [tracking() ? goalContext(task, !request.goal) : "Updated goal: " + appliedGoal, request.promptMetadata].join("\n");
          request.verifyGoal = tracking();
        }
        if (request.regroundAfterPointer) retry();
        const prompt = appliedSteering ? `User clarification for this task: ${appliedSteering}\n${request.promptMetadata ?? ""}` : request.promptMetadata;
        const attachMemory = (input: CuaTurnRequest) => {
          if (routine || !this.taskStore) return;
          const generation = this.taskStore.getGeneration();
          if (generation !== lastInjectedMemoryGeneration || request.regroundAfterPointer || correctingEmptyTurn) {
            lastInjectedMemoryGeneration = generation;
            const memory = this.taskStore.buildBootstrapMemoryContext(taskOwner);
            input.promptMetadata = memory ? [prompt, memory].join("\n") : prompt;
            input.memorySuffixLength = memory ? memory.length + 1 : undefined;
          }
          if (cleanupRevision === this.taskStore.cleanupRevision) return;
          cleanupRevision = this.taskStore.cleanupRevision;
          request.clearPriorMemory = input.clearPriorMemory = true;
          // A cleanup may finish during another tool in this batch or a model retry.
          for (const fr of input.functionResults ?? []) {
            if (memoryReads.has(fr.callId) && memoryReads.get(fr.callId) !== cleanupRevision) {
              fr.result = { status: "changed", detail: "Local memory changed. Use the current notes." };
            }
          }
        };
        if (task) {
          task.requests = (task.requests ?? 0) + 1;
          task.rounds = (task.rounds ?? 0) + 1;
        }
        params.onModelRequest?.();
        const startedAt = performance.now();
        const input: CuaTurnRequest = {
          ...request,
          promptMetadata: prompt,
          onRetry: attempt => {
            if (task) task.requests = (task.requests ?? 0) + 1;
            retry();
            if (cleanupRevision !== this.taskStore?.cleanupRevision) attachMemory(attempt);
          },
          ...(attempt && { abortSignal: attempt.signal, awaitStreamDrain: true }),
          ...(timing && { onTiming: timing.beginAttempt() }),
          ...(prepare && { onFirstCandidate: (call: CuaFunctionCall) => {
            if (!guard || signal.aborted || expired() || (attempt && !recovery!.current(attempt))) return;
            guard();
            candidate = candidate === undefined ? prepareFirst(call, {
              frameId: basisFrame.frameId, displayGeneration: basisFrame.displayGeneration, revision,
            }, performance.now()) ?? null : null;
          } }),
          onStreamStart: () => {
            if (signal.aborted || expired() || (attempt && !recovery!.current(attempt))) return;
            if (prepare) {
              // The complete batch keeps its original authority even if the candidate is discarded.
              const { frameId, displayGeneration } = basisFrame;
              guard = () => {
                if (this.callbacks.isActive?.() === false || revision !== this.fence.getLatestNackRevision() ||
                    displayGeneration !== this.fence.getCurrentDisplayGeneration() || frameId < this.fence.getMinimumValidFrameId()) {
                  abortController.abort("stale_stream");
                }
                signal.throwIfAborted();
              };
            }
            if (attempt) attempt.streaming = true;
            this.streamGeneration = basisFrame.displayGeneration;
            if (revision !== this.fence.getLatestNackRevision() ||
                basisFrame.displayGeneration !== this.fence.getCurrentDisplayGeneration()) {
              abortController.abort("stale_stream");
            }
          },
          onToolPreview: ({ op, action, intent }) => {
            if (correctingEmptyTurn && checkedField) return;
            if (params.restarting || reference === "selection" || inspecting || task?.pendingEffect || previousEdit && action.kind === "type" || signal.aborted || !this.callbacks.updatePreview || expired() || (attempt && !recovery!.current(attempt))) return;
            // Only a ready command checks requiredBundleId on the client.
            if (action.kind === "type" && (work || resuming || tracking() && focusedField(lastAXText ?? "")?.identity?.startsWith("AXTextArea") ||
                openedApp && localizedApplications.has(openedApp.name))) return;
            if (action.kind === "type" && !action.point && keyboardSurfaceChanged(basisFrame)) {
              abortController.abort("target_changed");
              return;
            }
            guard?.();
            checkVisual?.();
            if (op === "begin") {
              if (action.kind === "type" && action.point && forbidsSubmission(currentGoal())) {
                // A positioned preview can click before the completed call is checked.
                const hits = controlsAt(this.ax.current(basisFrame), action.point);
                if (!hits.some(c => editableRole.test(c.role)) || hits.some(c => submissionLabel.test(c.title))) return;
              }
              if (steeringChanged() || preview || heldFrame || isHighRiskIntent(action, intent).highRisk ||
                  !this.fence.validateDispatch(basisFrame.frameId, basisFrame.displayGeneration, action).allowed) return;
              const id = `cmd_${crypto.randomUUID()}`;
              recovery?.checkActive();
              recovery?.dispatchedWrite();
              const result = this.callbacks.dispatchAndAwaitResult({
                onTiming: timing?.command(0, 0),
                ...((visual || recovery?.guardsWrites) && { onUncertainEffect: uncertain ?? recovery!.uncertain }),
                preview: { id, timeout: () => abortController.abort("preview_timeout") },
                basisFrame, action, intent, signal: attempt?.signal ?? signal,
              });
              preview = { id, result, action, intent, ready: false, text: "", sent: 0, deferred: false };
              this.previewReceipt = result.then(reply => {
                this.previewReceipt = undefined;
                recordOcclusion(reply);
                if (reply.partialTypedText !== undefined) rememberPartial(reply.partialTypedText);
                if (!preview?.ready || reply.status === "skipped_stale" ||
                    (recovery?.guardsWrites && (reply.status !== "ok" || reply.partialTypedText !== undefined))) {
                  abortController.abort("preview_rejected");
                }
              });
            } else if (preview && !preview.deferred) {
              if (action.kind === "type") {
                preview.text += action.text;
                if (/[\x00-\x1f]/.test(action.text) || isHighRiskIntent({ ...action, text: preview.text }, preview.intent).highRisk) {
                  preview.deferred = true;
                  return;
                }
                if (holdTypingPreview(preview.text)) return;
                action = { ...action, text: preview.text.slice(preview.sent) };
                preview.sent = preview.text.length;
              }
              this.callbacks.updatePreview(preview.id, "delta", action);
            }
          },
        };
        attachMemory(input);
        duringDecision.length = 0;
        leftTarget = false;
        if (work || request.verifyGoal || correctingEmptyTurn || checkedField) this.frameListeners.add(rememberChange);
        const pending = this.adapter.nextTurn(input);
        const timed = (attempt && recovery ? recovery.wait(pending) : pending).finally(() => {
          this.frameListeners.delete(rememberChange);
          if (task) task.activeMs = (task.activeMs ?? 0) + performance.now() - startedAt;
        });
        let turn: CuaTurnResponse | undefined;
        if (attempt && recovery) {
          try {
            turn = await timed;
          } catch (error) {
            // A plugin can redact the provider error. Only our own pointer cancellation permits a retry.
            if (!attempt.movement) throw error;
          }
          attempt.closed = true;
          recovery.checkActive();
          if (attempt.movement) {
            if (task && timeSpent() >= activeTimeBudget) {
              task.paused = "active_time";
              log?.({ stage: "automation.limit", reason: "active_time", step: stepIdx + 1 });
              return;
            }
            basisFrame = await recovery.verify(
              attempt, () => this.getValidLatestFrame(),
              after => this.waitForNewerValidFrame(after, this.freshFrameTimeoutMs, signal),
              frame => this.callbacks.dispatchAndAwaitResult({
                basisFrame: frame, action: { kind: "inspect", localOnly: true }, signal, onTiming: timing?.command(),
              }),
            );
            recovery.checkActive();
            if (stepIdx + 1 >= maxSteps()) {
              abortController.abort("pointer");
              signal.throwIfAborted();
            }
            stepIdx += 1;
            // verify matched the recovery frame's local window against this exact target.
            if (visual) turnLineage = attempt.target?.lineageId;
            axTree = undefined;
            observedAX = false;
            timing?.mark("basisSelected");
            const screenshot = { dataBase64: basisFrame.jpegBase64, mimeType: "image/jpeg" } as const;
            return nextTurn({
              ...request,
              regroundAfterPointer: { goal: currentGoal() },
              promptMetadata: formatSkydivePromptMetadata({
                ...context, frame: basisFrame, initialAxSnapshot: undefined, userPoint: undefined, sawStaleInterruption: true,
              }),
              ...(request.screenshot && { screenshot }),
              ...(request.functionResults && { functionResults: request.functionResults.map(({ reticle, result, ...fr }) => {
                const { axSnapshot, ...record } = result;
                if (fr.name === "take_screenshot") record.frameId = basisFrame.frameId;
                return { ...fr, result: record, screenshot };
              }) }),
            });
          }
        } else {
          turn = await timed;
        }
        accepted = true;
        if (prepare) {
          checkStream = guard;
          checkStream?.();
          first = candidate ?? undefined;
          if (guard && turn!.calls.length && MODEL_REFUSAL.test(turn!.outputText ?? "")) {
            throw new Error("Refused CUA stream");
          }
          if (first && (turn!.unverifiedFirst || !matchesFirst(first, turn!.calls[0]))) first = undefined;
        }
        checkVisual?.();
        if (!work && !preview && !signal.aborted) this.streamGeneration = undefined;
        if (!signal.aborted) timing?.mark("turnAccepted", { count: turn!.calls.length });
        return turn!;
      };
      const canCorrectInitialTurn = () => {
        const latest = this.getValidLatestFrame();
        return stepIdx === 0 && !routine && !resuming && !preview &&
          (params.afterFrameId === undefined || !!checkedField && !leftTarget) &&
          !work?.pending && !task?.pendingEffect && !task?.lastCommand && !task?.submitted && !task?.completed &&
          !!latest && sameTaskSurface(latest, basisFrame) && isDesktopActionRequest(checkedField ? userGoal : currentGoal()) &&
          applicationReceipt(openGoal(), latest, initialAxSnapshot).kind !== "success";
      };
      const initialRequest: CuaTurnRequest = {
        goal: currentGoal(),
        acceptEmptyTurn: () => !!task && !preview && !steeringChanged() &&
          (correctingEmptyTurn || canCorrectInitialTurn()),
        promptMetadata: metadataForTurn({
          frame: basisFrame,
          cursorPosition,
          userPoint: reference ? initialInspect?.userPoint : undefined,
          recentCommands: recentConfirmedCommands,
          initialAxSnapshot,
          partialTypedText: routine || work ? undefined : prefix ?? takePartialTypedText(task?.goal),
          sawStaleInterruption: !!resuming,
        }),
        screenshot: {
          dataBase64: basisFrame.jpegBase64,
          mimeType: "image/jpeg",
        },
        abortSignal: signal,
      };
      let turn = await nextTurn({ ...initialRequest });

      for (; stepIdx < maxSteps(); stepIdx += 1) {
        if (signal.aborted) {
          return {
            status: "cancelled_by_user",
            summary: "Desktop automation cancelled.",
            stepsExecuted,
            skippedStaleCount,
          };
        }

        if (!turn) return finish();
        const refused = turn.calls.length === 0 && MODEL_REFUSAL.test(turn.outputText ?? "");
        consecutiveRefusals = refused ? consecutiveRefusals + 1 : 0;
        if (refused && (consecutiveRefusals === 3 || stepIdx + 1 >= maxSteps())) {
          return {
            status: "blocked_safety",
            summary: consecutiveRefusals === 3
              ? "Desktop automation stopped after 3 consecutive model refusals."
              : "The model refused the request and no automation steps remain.",
            stepsExecuted,
            skippedStaleCount,
          };
        }
        // Clear only the clarification actually incorporated by this accepted decision.
        if (task && appliedSteering && !refused && !steeringChanged()) {
          task.checklist = undefined;
          const satisfied = !work && applyGoalScope(task, appliedSteering, observedAX ? lastAXText : undefined);
          task.steering = appliedSteering = undefined;
          if (satisfied) {
            task.completed = true;
            return finish();
          }
        }
        if (!refused && !steeringChanged() && turn.calls.length === 0) {
          if (correctingEmptyTurn) {
            const summary = "未执行，未取得下一步操作";
            if (task && sustained()) task.paused = "goal_check";
            return { status: "ok", executed: false, summary, receipt: { kind: task?.paused ? "paused" : "info", text: summary },
              stepsExecuted, skippedStaleCount };
          }
          // Only recover the initial decision, never a report after a tool or a resumed effect.
          if (canCorrectInitialTurn()) {
            if (checkedField && this.fence.changedSince(fieldFrame)) {
              const outcome = await recheckField();
              if (outcome) return outcome;
            }
            const field = checkedField ?? (initialAxSnapshot ? requestedField(currentGoal(), initialAxSnapshot) : undefined);
            if (field?.matches) return fieldSatisfied();
            // A tool-less legacy response with no text may simply close a standalone observation.
            const reply = turn.outputText?.trim();
            if (stepIdx + 1 < maxSteps() && (reply === undefined ? task : promisesAction(reply))) {
              if (task && timeSpent() >= activeTimeBudget) {
                task.paused = "active_time";
                log?.({ stage: "automation.limit", reason: "active_time", step: stepIdx + 1 });
                return finish();
              }
              correctingEmptyTurn = true;
              retry("no_action");
              turn = await nextTurn({
                ...initialRequest, promptMetadata: [initialRequest.promptMetadata,
                  "No action was taken. Use this observation to take the next step, verify an already satisfied goal, or identify the specific blocker."].join("\n"),
              });
              continue;
            }
          }
          return await finishAction(turn.outputText);
        }

        const fieldCorrection = correctingEmptyTurn && checkedField;
        if (fieldCorrection && (turn.calls.length !== 1 || !["type", "type_text_at"].includes(turn.calls[0]!.name.trim()))) return finish();
        const functionResults: CuaFunctionResult[] = [];
        memoryReads.clear();
        const turnBasis = basisFrame;
        let keyboardBasis = turnBasis;
        let beforeAX = lastAXText;
        const turnAXRevision = this.ax.currentRevision;
        let submissionAX: string | undefined;
        let submissionId: string | undefined;
        let sawStaleThisTurn = false;
        let requiredNextDisplayGeneration: number | undefined;
        let allCallsSucceeded = true;
        let attempt: DesktopAction | undefined;
        let correcting: DesktopAction["kind"] | undefined;
        let gesturePart = false;
        let terminalDoneRequested = false;
        let performedMutatingGuiAction: GoalObservation["action"];
        let selectedIndex: number | undefined;
        const selecting = lookForList && task?.scope?.keys ? new Set<string>() : undefined;
        const listControls = selecting && this.ax.current(turnBasis);
        let mutationCount = 0;
        let expectedLabel: string | undefined;
        let recheckedTail = false;
        let needsNewFrame = false;
        const observeAfterAction = async (waitMs = Math.max(this.postActionFrameWaitMs, this.freshFrameTimeoutMs)) => {
          const fresh = await this.waitForValidFrame(waitMs, signal);
          signal.throwIfAborted();
          if (!fresh) {
            return { status: "skipped_stale", reason: "post_action_frame_timeout", summary: "No frame captured after the action.", stepsExecuted, skippedStaleCount } as const;
          }
          if (fresh.frameId > basisFrame.frameId) timing?.mark("postFrame");
          basisFrame = fresh;
          needsNewFrame = false;
        };
        const feedback: string[] = [];
        checkBrowser = false;
        let browserClick: NormalizedPoint | undefined;
        let changedAX = false;
        let checkLayout = false;
        let visualAction: { completedAtNtpMs: number; target?: ObservationTarget; revision: number } | undefined;
        const visualRevision = visual && this.fence.getLatestNackRevision();
        const checkObservation = () => {
          checkVisual!();
          const current = this.fence.latestFrame();
          if (visualRevision !== this.fence.getLatestNackRevision() ||
              current?.displayGeneration !== turnBasis.displayGeneration ||
              current.activeDisplayId !== turnBasis.activeDisplayId ||
              !!current.isPeekingDisplay !== !!turnBasis.isPeekingDisplay) abortController.abort("stale_observation");
          signal.throwIfAborted();
          return true;
        };
        const changedLayout = (positioned = true) => {
          const latest = this.getValidLatestFrame();
          const lineage = latest && turnLineage && this.ax.current(latest)?.lineageId;
          return changedAX || !!(lineage && lineage !== turnLineage) || !!latest && (
            latest.frontmostBundleId !== turnBasis.frontmostBundleId ||
            latest.activeDisplayId !== turnBasis.activeDisplayId || (positioned && visualChange(turnBasis, latest)));
        };
        const canInspect = (frame: RecordedFrame) => visualAction?.revision === this.ax.currentRevision &&
          frame.frameId === this.getValidLatestFrame()?.frameId && !this.ax.current(frame);
        const observeVisual = async (beforePosition: boolean) => {
          const { completedAtNtpMs, target } = visualAction!;
          const inspect = !beforePosition && checkBrowser && axTree && !observedAX && isBrowser(basisFrame, axTree);
          this.observation = abortController;
          const result = await observePostAction({
            basis: beforePosition ? turnBasis : basisFrame, completedAtNtpMs, signal, waitMs: this.postActionFrameWaitMs,
            stillCurrent: checkObservation, changed: visualChange, getLatest: () => this.getValidLatestFrame(),
            waitNewer: (id, ms, child) => this.waitForNewerValidFrame(id, ms, child),
            target,
            inspectLocal: inspect ? (frame, child) => canInspect(frame) ? this.callbacks.dispatchAndAwaitResult({
              basisFrame: frame, action: { kind: "inspect", localOnly: true }, signal: child,
              discardLocal: true, onTiming: timing?.command(),
            }) : Promise.resolve(undefined) : undefined,
          });
          checkObservation();
          if (beforePosition) this.observation = undefined;
          return result;
        };
        const inspectingWrite = inspecting && work?.pending?.kind === "write";
        const inspectingResult = inspecting && resultLabels?.length ? resultLabels : undefined;
        let onlyMemoryCallsThisTurn = turn.calls.length > 0;
        let waited = false;
        let failedTarget: "window" | "field" | undefined;
        const failedWrite = (kind: DesktopAction["kind"]) => {
          failedTarget = kind === "authorize_open" ? "window" : "field";
          failure = kind === "type" && typing.partialTypedText
            ? { kind: "paused", text: "仅输入了部分内容" }
            : { kind: "error", text: kind === "authorize_open" ? "未能打开" : kind === "type" ? "未能输入" : "操作未完成" };
        };

        for (const [callIndex, call] of turn.calls.entries()) {
          const ordinal = localRoutineStep === undefined ? callIndex : undefined;
          checkStream?.();
          checkVisual?.();
          if (signal.aborted) {
            return {
              status: "cancelled_by_user",
              summary: "Desktop automation cancelled by user interruption.",
              stepsExecuted,
              skippedStaleCount,
            };
          }

          if (log) {
            const name = call.name.trim();
            const tool = name === "work_step" || name === "goal_step" || name === "type_text_at" || OPENAI_CUA_TOOLS.some(t => t.function.name === name)
              ? name : "unknown";
            const action = tool === "work_step" ? WorkStepSchema.options.find(o => o.shape.op.value === call.args.op)?.shape.op.value : undefined;
            log({ stage: "model.tool", tool, action });
          }
          // Keep dispatched actions and their receipts. Return unstarted calls for replanning.
          if ((waited || steeringChanged()) && !preview && call.name !== "release") {
            skipped(waited ? "reobserve" : "steering");
            allCallsSucceeded = false;
            skippedStaleCount++;
            functionResults.push({ callId: call.id, name: call.name,
              result: { status: "skipped_stale", detail: waited ? "Observe the new state first." : "User clarified the target before dispatch." } });
            continue;
          }
          const creating = createFrom;
          createFrom = undefined;
          if (work && (performedMutatingGuiAction || creating && creating !== document?.ref)) sawStaleThisTurn = true;
          if (task?.pendingEffect && !sawStaleThisTurn && !["goal_step", "inspect_active_window", "take_screenshot", "wait", "release"].includes(call.name)) {
            const latest = this.getValidLatestFrame();
            let view = goalView;
            if (callIndex !== 0 || inspecting || leftTarget || !latest || latest.busyAnimation ||
                view?.frameId !== basisFrame.frameId || !sameTaskSurface(latest, basisFrame)) return pause(unverifiedAction);
            // A receipt may arrive while the model plans the next action. Discard coordinates from the old screen.
            if (changedLayout()) {
              const fresh = await this.tryFastInspectSnapshot(latest, signal, this.postActionFrameWaitMs, true, timing);
              signal.throwIfAborted();
              if (!fresh || !task.target?.lineageId || this.ax.current(latest)?.lineageId !== task.target.lineageId) return pause(unverifiedAction);
              observeAX(fresh);
              view = { ...view, frameId: latest.frameId, after: fresh.axSnapshot };
              sawStaleThisTurn = true;
            }
            if (!verifyVisibleEffect(task, view)) {
              const failed = submissionFailure(view);
              if (failed) return failedSubmission(failed);
              skipped("unconfirmed_effect");
              return pause(unverifiedAction);
            }
            task.facts!.add(goalFact(task.lastVerified));
            params.onVerified?.();
            goalView = undefined;
            log?.({ stage: "goal.check", status: "verified" });
          }
          if ((sawStaleThisTurn || requiredNextDisplayGeneration !== undefined) && call.name !== "release") {
            skipped("stale_frame");
            if (sawStaleThisTurn) skippedStaleCount += 1;
            functionResults.push({
              callId: call.id,
              name: call.name,
              result: {
                status: "skipped_stale",
                detail: sawStaleThisTurn
                  ? "Skipped because basis frame became stale."
                  : "Display switched via thumbnail peek; inspect the fresh peeked frame before acting.",
              },
            });
            continue;
          }

          if (inspectingWrite
            ? callIndex !== 0 || call.name !== "work_step" || call.args.op !== "observe" || !call.args.visibleText
            : inspectingResult ? callIndex !== 0 || call.name !== "goal_step"
            : (inspecting || reference === "selection") && !["goal_step", "inspect_active_window", "take_screenshot", "release"].includes(call.name)) {
            skipped("observation_only");
            if (inspectingResult) functionResults.push({ callId: call.id, name: call.name,
              result: { status: "skipped_stale", detail: "Read-only check. Action not executed." } });
            continue;
          }
          if (call.name === "goal_step" && task && tracking()) {
            onlyMemoryCallsThisTurn = false;
            const labels = resultLabels?.length && !leftTarget && !changedLayout() ? resultLabels : undefined;
            const evidence = typeof call.args.evidence === "string" ? call.args.evidence.trim() : "";
            const cited = labels && !task.pendingEffect && call.args.complete === false ? citedGoalResult(evidence, labels) : undefined;
            const verified = !performedMutatingGuiAction && goalView?.frameId === basisFrame.frameId &&
              (!inspectingResult || labels?.includes(cited ?? evidence)) &&
              verifyGoalStep(task, cited ? { ...call.args, evidence: cited } : call.args, goalView);
            log?.({ stage: "goal.check", status: verified ? "verified" : "unconfirmed" });
            if (verified) {
              task.facts!.add(goalFact(task.lastVerified));
              params.onVerified?.();
              goalView = undefined;
              if (call.args.complete === true && canFinishGoal(task, "verified")) {
                task.completed = true;
                return finish();
              }
            }
            functionResults.push({ callId: call.id, name: call.name,
              result: { status: verified ? "ok" : "unconfirmed" } });
            if (!verified && /成功(?:后|再|才)|\b(?:after|if|once)\b.*\bsucce(?:ss|eds?)\b/iu.test(currentGoal())) {
              return pause("未能核实上一步结果，已停止后续操作");
            }
            continue;
          }

          if (work && call.name === "work_step") {
            onlyMemoryCallsThisTurn = false;
            const step = WorkStepSchema.safeParse(call.args);
            if (step.success && document && !work.awaitingInput) {
              if (step.data.op === "create") {
                // A new template chooser can still require an explicit click on Blank.
                const chooser = work.pending?.kind === "create" && document.bodyFocused === false &&
                  document.ref !== work.pending.beforeRef && document.ref !== work.source.ref;
                if (work.source.ref && !work.destination.ref && (!work.pending || chooser)) createFrom = document.ref;
                else {
                  skipped("create_not_ready");
                  sawStaleThisTurn = true;
                }
              } else {
                const checkingTail = work.destination.recheck && !!work.destination.tail;
                const pending = work.pending;
                recordWorkStep(work, step.data, document);
                if (pending && !work.pending) params.onVerified?.();
                if (checkingTail && !work.destination.recheck) recheckedTail = true;
                // The last coverage marker may arrive on the source after all items were written.
                if (document.ref === work.source.ref && !nextWorkStep(work)) work.destination.recheck = true;
              }
              const next = nextWorkStep(work);
              if (!next) return finish();
              functionResults.push({ callId: call.id, name: call.name, result: { next } });
            } else {
              skipped(work.awaitingInput ? "await_input" : step.success ? "unknown_document" : "invalid_step");
              functionResults.push({ callId: call.id, name: call.name, isError: true,
                result: { error: work.awaitingInput ? "Wait for the full instruction." :
                  step.success ? "Inspect the intended document first." : "Missing work step fields." } });
            }
            continue;
          }
          if (params.restarting && task?.checklist && ["open_application_or_url", "vfs_memory", "manage_task"].includes(call.name)) {
            return pause("请核对剩余选项，未执行其他操作");
          }
          if (call.name === "vfs_memory" || call.name === "manage_task") {
            if (work || !this.taskStore) {
              skipped("memory_disabled");
              allCallsSucceeded = false;
              terminalDoneRequested = false;
              functionResults.push({
                callId: call.id,
                name: call.name,
                isError: true,
                result: {
                  status: "error",
                  error: "TaskCheckpointStore is not configured.",
                },
              });
              continue;
            }
            try {
              if (call.name === "vfs_memory" && ["list", "read", "search"].includes(String(call.args.action).trim().toLowerCase())) {
                memoryReads.set(call.id, this.taskStore.cleanupRevision);
              } else if (recovery) {
                recovery.checkActive();
                recovery.dispatchedWrite();
              }
              const out =
                call.name === "vfs_memory"
                  ? executeVfsMemoryToolCall(this.taskStore, call.args, taskOwner)
                  : executeManageTaskToolCall(this.taskStore, call.args, taskOwner);
              if (call.name === "manage_task" && taskOwner !== undefined) {
                taskOwner = call.args.action === "activate" ? (out.task as { id: number }).id : null;
              }
              stepsExecuted += 1;
              recentConfirmedCommands.push(
                `${call.name}(${String(call.args.action ?? "")}) [ok]`,
              );
              functionResults.push({
                callId: call.id,
                name: call.name,
                result: out,
              });
            } catch (err) {
              skipped("memory_failed");
              allCallsSucceeded = false;
              terminalDoneRequested = false;
              functionResults.push({
                callId: call.id,
                name: call.name,
                isError: true,
                result: {
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                },
              });
            }
            continue;
          }

          onlyMemoryCallsThisTurn = false;

          if (call.name === "open_application_or_url") {
            if (work?.awaitingInput || work?.pending?.kind === "create") {
              skipped(work.awaitingInput ? "await_input" : "create_pending");
              sawStaleThisTurn = true;
              functionResults.push({ callId: call.id, name: call.name,
                result: { status: "skipped_stale", detail: nextWorkStep(work) } });
              continue;
            }
            if (edit) return pause("无法核实原输入框或已有内容，已停止输入");
            const appName =
              typeof call.args.appName === "string" ? canonicalApplicationName(call.args.appName.trim()) : "";
            const url = typeof call.args.url === "string" ? call.args.url.trim() : "";
            if (!url && openedApp?.name === appName) {
              terminalDoneRequested = call.args.done === true;
              functionResults.push({ callId: call.id, name: call.name, result: { status: "ok", detail: "Launch already requested." } });
              continue;
            }
            try {
              recovery?.checkActive();
              recovery?.dispatchedWrite();
              const { status, detail, receipt, searchStopped } = await this.openApplicationOrUrl(
                call.args, turnBasis, signal, timing?.command(ordinal, 0), recovery,
                visual ? () => { checkStream?.(); checkVisual!(); } : checkStream, uncertain,
              );
              if (status === "blocked_safety" || status === "cancelled_by_user") {
                return { status, summary: detail ?? "Application open denied.", stepsExecuted, skippedStaleCount };
              }
              if (searchStopped) {
                return { status, summary: detail!, receipt, stepsExecuted, skippedStaleCount };
              }
              if (status === "skipped_stale") {
                sawStaleThisTurn = true;
                skippedStaleCount += 1;
                functionResults.push({ callId: call.id, name: call.name, result: { status, detail } });
                continue;
              }
              if (status === "error") throw new Error(detail ?? "Application open failed.");
              visualAction = undefined;
              // Authorization precedes the launch. Use completion of the local launcher.
              if (basisFrame.sentAtNtpMs !== undefined) {
                this.afterAction = { frameId: basisFrame.frameId, completedAtNtpMs: Date.now() };
              }
              await new Promise((r) => setTimeout(r, 450));
              stepsExecuted += 1;
              guiActionsExecuted += 1;
              performedMutatingGuiAction = "open";
              mutationCount++;
              needsNewFrame = true;
              clicks.length = 0;
              checkBrowser = url.length > 0;
              observedAX = false;
              failedTarget = undefined;
              if (allCallsSucceeded) failure = undefined;
              reportActionOnly = true;
              progress = url ? { kind: "info", text: "已请求打开页面" } : openedReceipt(appName);
              openedApp = url ? undefined : { name: appName, receipt: progress };
              if (task) {
                task.openedApp = openedApp?.name;
                rememberCommand(url ? "open_application_or_url() [ok]" : "open_application_or_url(" + appName + ") [ok]");
              }
              terminalDoneRequested = call.args.done === true;
              recentConfirmedCommands.push(
                `open_application_or_url(${[appName, url].filter(Boolean).join(", ")}) [ok]`,
              );
              functionResults.push({
                callId: call.id,
                name: call.name,
                result: { status: "ok" },
              });
            } catch (err) {
              if (checkStream) signal.throwIfAborted();
              skipped("open_failed");
              failedWrite("authorize_open");
              allCallsSucceeded = false;
              terminalDoneRequested = false;
              functionResults.push({
                callId: call.id,
                name: call.name,
                isError: true,
                result: {
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                },
              });
            }
            continue;
          }

          const target = annotationTargetDescription(call.name, call.args);
          if (needsNewFrame && this.afterAction && (target || call.name === "take_screenshot" ||
              call.name === "inspect" || call.name === "inspect_active_window")) {
            const stale = await observeAfterAction();
            checkStream?.();
            if (stale) return stale;
          }
          const bounds = target ? await this.annotationBounds(target, signal, timing?.command()) : undefined;
          const resolvedFrame = bounds ? this.getValidLatestFrame() : null;
          const matched = resolvedFrame && this.ax.current(resolvedFrame);
          const mapped = mapCuaCallToDesktopActions(call.name, call.args, {
            maxWaitMs: this.maxWaitMs,
            axBounds: matched ? bounds : undefined,
          });

          if (
            mapped.safetyDecision?.decision === "block" ||
            mapped.safetyDecision?.decision === "blocked"
          ) {
            return {
              status: "blocked_safety",
              summary:
                mapped.safetyDecision.explanation ??
                "Blocked by Gemini Computer Use safety policy.",
              stepsExecuted,
              skippedStaleCount,
            };
          }

          if (call.name === "wait" && call.args.until !== undefined) {
            terminalDoneRequested = false;
            waited = true;
            if (stepIdx + 1 >= maxSteps() || timeSpent() >= activeTimeBudget) break;
            const pauseWait = (summary: string): CuaRunOutcome => {
              if (task) task.paused = task.submitted ? "uncertain" : "waiting";
              return { status: "ok", summary, receipt: { kind: "paused", text: summary }, stepsExecuted, skippedStaleCount };
            };
            const condition = WaitCondition.safeParse(call.args.until);
            if (!condition.success || routine || heldFrame || this.confirmActions && mapped.safetyDecision?.decision === "require_confirmation") {
              return pauseWait("需要先明确等待条件和目标区域");
            }
            const { expected, region, label, next } = condition.data;
            const target = task?.pendingEffect?.target ?? task?.target;
            if (leftTarget || target && (target.bundleId !== basisFrame.frontmostBundleId ||
                target.displayGeneration !== basisFrame.displayGeneration || target.displayId !== basisFrame.activeDisplayId ||
                target.lineageId && task?.target?.lineageId && target.lineageId !== task.target.lineageId)) {
              return pauseWait("请切回原来的窗口后继续");
            }
            const alreadyVisible = !!label && observedAX && !needsNewFrame && hasWaitLabel(lastAXText, label, region);
            if (alreadyVisible && this.getValidLatestFrame()?.frameId === basisFrame.frameId) {
              if (!goalView && !task?.pendingEffect) goalView = { frameId: basisFrame.frameId, after: label };
            } else {
              const unsupported = "当前连接不支持持续等待，状态变化后请继续";
              if (params.onTaskWait?.("waiting") === false) return pauseWait(unsupported);
              const clock = waiting ??= { start: performance.now(), notified: false };
              const elapsed = performance.now() - clock.start;
              const controller = this.taskWait = new AbortController();
              const revision = this.fence.getLatestNackRevision();
              let inspection: CommandResultEnvelope | undefined;
              log?.({ stage: "task.wait", status: "waiting" });
              const change = await waitForTaskChange({
                basis: basisFrame, region, signal: AbortSignal.any([signal, controller.signal]),
                duringDecision: needsNewFrame ? undefined : duringDecision, checkLatest: alreadyVisible, hasLabel: !!label,
                timeoutMs: taskWaitMs(currentGoal()) - elapsed, noticeMs: 120_000 - elapsed,
                stillCurrent: () => !steeringChanged() && this.activeAbortController === abortController &&
                  this.callbacks.isActive?.() !== false && revision === this.fence.getLatestNackRevision(),
                getLatest: () => this.getValidLatestFrame(),
                subscribe: cb => {
                  const observe = () => { const frame = this.getValidLatestFrame(); if (frame) cb(frame); };
                  this.frameListeners.add(observe);
                  return () => this.frameListeners.delete(observe);
                },
                onNotice: () => {
                  if (!clock.notified) params.onTaskWait?.("still_waiting");
                  clock.notified = true;
                },
                inspect: (target?.lineageId || label) ? async (frame, child) => {
                  const read = (basisFrame: RecordedFrame) => this.callbacks.dispatchAndAwaitResult({
                    basisFrame, action: { kind: "inspect", localOnly: true }, signal: child, discardLocal: true,
                  });
                  let result = await read(frame);
                  // macOS omits its window snapshot if a heartbeat overtakes an in-flight inspection.
                  const latest = this.getValidLatestFrame();
                  if (!child.aborted && !result.axControls && latest && latest.frameId > frame.frameId) {
                    frame = latest;
                    result = await read(frame);
                  }
                  if (child.aborted) return "unavailable";
                  const ax = result.axControls;
                  if (target?.lineageId && (ax?.lineageId !== target.lineageId || ax.frameId !== frame.frameId ||
                      ax.displayGeneration !== frame.displayGeneration || ax.bundleId !== target.bundleId ||
                      target.displayId !== undefined && target.displayId !== ax.activeDisplayId)) return "different_window";
                  if (label && result.axSnapshot?.startsWith("TREE:") && !hasWaitLabel(result.axSnapshot, label, region) &&
                      !(goalView && submissionFailure({ ...goalView, after: result.axSnapshot }))) return "unmatched";
                  inspection = result;
                  return result.axSnapshot ? "matched" : "unavailable";
                } : undefined,
              }).finally(() => { if (this.taskWait === controller) this.taskWait = undefined; });
              signal.throwIfAborted();
              log?.({ stage: "task.wait", status: change.status });
              if (controller.signal.reason === "unsupported") return pauseWait(unsupported);
              if (change.status === "expired") return pauseWait("等待时间已到，尚未确认“" + expected + "”，可继续任务");
              if (change.status === "cancelled" && !steeringChanged()) return pauseWait("请切回原来的窗口后继续");
              if (change.status === "changed") {
                basisFrame = change.frame;
                needsNewFrame = false;
                visualAction = undefined;
                observedAX = false;
                if (inspection) observeAX(await this.ax.inspect(Promise.resolve(inspection)));
                if (task) task.waited = true;
                if (task && tracking()) {
                  // A heartbeat can confirm which window is visible, but never proves an older submission.
                  const before = task.pendingEffect && goalView?.commandId === task.pendingEffect.commandId
                    ? goalView.before : task.pendingEffect || change.changed ? beforeAX : undefined;
                  goalView = { frameId: basisFrame.frameId, before, after: observedAX ? lastAXText : undefined,
                    changed: change.changed, action: performedMutatingGuiAction ?? goalView?.action,
                    matchedLabel: label && observedAX && hasWaitLabel(lastAXText, label, region) && !hasWaitLabel(before, label, region)
                      ? label : undefined,
                    commandId: submissionId ?? goalView?.commandId };
                  const failed = submissionFailure(goalView);
                  if (failed) return failedSubmission(failed);
                }
              }
            }
            feedback.push("Recheck " + expected + " on this screen before proceeding: " + next);
            functionResults.push({ callId: call.id, name: call.name, result: {
              status: steeringChanged() ? "skipped_stale" : "changed",
            } });
            continue;
          }

          // A fresh click can select another field, but a failed launch leaves the entire window untrusted.
          if (failedTarget && mapped.actions.some(action => failedTarget === "window" ? isMutatingAction(action) :
              action.kind === "type" || action.kind === "hotkey" || action.kind === "hold")) {
            skipped("preceding_action_failed");
            functionResults.push({
              callId: call.id, name: call.name, isError: true,
              result: { status: "error", detail: "Not executed because the preceding action failed." },
            });
            continue;
          }

          if (preview) {
            const first = mapped.actions[0];
            const start = preview.action;
            if (!first || first.kind !== start.kind ||
                (first.kind === "type" && start.kind === "type" &&
                  (mapped.safetyDecision?.decision !== "allow" || mapped.intent !== preview.intent ||
                    first.clearFirst !== false || first.pressEnter !== false ||
                    first.point?.x !== start.point?.x || first.point?.y !== start.point?.y ||
                    !first.text.startsWith(preview.text))) ||
                (first.kind === "ink" && start.kind === "ink" &&
                  (first.tool !== start.tool || first.canvasId !== start.canvasId || first.id !== start.id || first.op))) {
              throw new Error("Tool arguments changed after preview began.");
            }
          }

          if (mapped.unsupportedReason) {
            skipped("invalid_tool");
            if (!heldFrame && turn.calls.length === 1 && call.name === "hold") invalidHoldRound = stepIdx;
            if (call.name.trim() === "open_application_or_url") failedWrite("authorize_open");
            else if (!failedTarget && ["type", "type_text_at"].includes(call.name.trim())) failedWrite("type");
            allCallsSucceeded = false;
            terminalDoneRequested = false;
            functionResults.push({
              callId: call.id,
              name: call.name,
              isError: true,
              result: { status: "error", error: mapped.unsupportedReason },
            });
            continue;
          }

          if (mapped.isScreenshotOnly) {
            terminalDoneRequested = false;
            const latest: RecordedFrame =
              (await this.waitForValidFrame(this.freshFrameTimeoutMs, signal)) ?? basisFrame;
            basisFrame = latest;
            functionResults.push({
              callId: call.id,
              name: call.name,
              result: { status: "ok", frameId: latest.frameId },
              screenshot: {
                dataBase64: latest.jpegBase64,
                mimeType: "image/jpeg",
              },
            });
            continue;
          }

          const firstAction = mapped.actions[0];
          if (fieldCorrection) {
            if (firstAction?.kind !== "type" || firstAction.text !== fieldCorrection.text ||
                firstAction.point && !fieldCorrection.identity.endsWith("@(" + firstAction.point.x + "," + firstAction.point.y + ")")) return finish();
            // The field is already focused and empty. A correction must not click, clear or submit.
            delete firstAction.point;
            firstAction.clearFirst = firstAction.pressEnter = false;
          }
          if (task?.scope?.keys && !task.checklist && firstAction?.kind === "click" && lastAXText) {
            const point = firstAction.point;
            const control = controlsAt(listControls, point).find(c => c.role === "AXCheckBox");
            const key = selectionAt(task, lastAXText, point, control);
            const outside = key && (!task.scope.keys.includes(key) || task.verifiedItems?.has(key));
            if (outside && !mutationCount) return pause("请核对剩余选项，未重复点击");
            // Read back a valid prefix before accepting any more selections in this batch.
            if (outside || selecting && (key && selecting.has(key) || (verifiedSelectionCount(task) ?? 0) + mutationCount >= task.scope.total)) {
              skipped("reobserve");
              functionResults.push({ callId: call.id, name: call.name,
                result: { status: "skipped", detail: "Check the requested items before selecting more." } });
              continue;
            }
            if (key) selecting?.add(key);
          }
          const draft = firstAction && forbidsSubmission(currentGoal());
          const identifySubmit = !draft && task?.lastEdit && (firstAction?.kind === "click" || firstAction?.kind === "double_click") &&
            submissionLabel.test(currentGoal().replace(quotedText, ""));
          if ((draft || identifySubmit) && needsNewFrame && this.afterAction &&
              ("point" in firstAction || firstAction.kind === "drag" || pressesEnter(firstAction))) {
            const stale = await observeAfterAction();
            if (stale) return stale;
          }
          if (!observedAX && (identifySubmit || draft && pressesEnter(firstAction) && (draftControls || lastAXText))) {
            observeAX(await this.tryFastInspectSnapshot(basisFrame, signal, this.postActionFrameWaitMs, true, timing));
            signal.throwIfAborted();
          }
          const search = firstAction && isSearchNavigation(firstAction, mapped.intent, observedAX || !draft ? lastAXText : undefined,
            draft ? { index: this.ax.current(basisFrame) } : undefined);
          if (draft && (firstAction.kind === "click" || firstAction.kind === "double_click" || firstAction.kind === "drag" ||
              firstAction.kind === "type" && firstAction.point || firstAction.kind === "hotkey" || firstAction.kind === "hold")) {
            const reason = firstAction.kind !== "type" && !search && submissionLabel.test([mapped.intent, call.args.expected_result].join(" "))
              ? "user_restriction" : await this.draftControl(firstAction, signal, draftControls, observedAX ? lastAXText : undefined);
            if (reason) {
              skipped(reason);
              functionResults.push({ callId: call.id, name: call.name,
                result: { status: "skipped", detail: reason === "layout_changed" ? "Recheck the current controls before clicking." :
                  "The user explicitly prohibited submission. Leave the draft unsent." } });
              continue;
            }
          }
          if (firstAction && pressesEnter(firstAction) && isFillWithoutEnter(task?.goal ?? params.goal, search)) {
            if (firstAction.kind === "type") firstAction.pressEnter = false;
            else {
              terminalDoneRequested = mapped.isTerminalDone === true;
              functionResults.push({ callId: call.id, name: call.name,
                result: { status: "skipped", detail: "Not executed because the user requested no Enter." } });
              continue;
            }
          }
          if (search && firstAction?.kind === "type" && firstAction.pressEnter && previousEdit?.text === firstAction.text &&
              !firstAction.point && observedAX && lastAXText) {
            const field = focusedField(lastAXText);
            if (field?.identity && field.identity === previousEdit.field && field.value === firstAction.text) {
              mapped.actions[0] = { kind: "hotkey", keys: ["Return"] };
            }
          }
          const requiresModelSafetyAck =
            mapped.safetyDecision?.decision === "require_confirmation";
          let acknowledgedModelSafety = false;
          let userConfirmedCall = false;
          let callStatus: CommandResultEnvelope["status"] = "ok";
          let callDetail: string | undefined;
          let callAxSnapshot: string | undefined;
          let reticle: CuaFunctionResult["reticle"];
          let callNewDisplayGeneration: number | undefined;

          for (const [index, action] of mapped.actions.entries()) {
            const actionIndex = localRoutineStep ?? index;
            if (!edit && action.kind === "type" && previousEdit?.text === action.text &&
                previousEdit.target?.bundleId === task?.target?.bundleId && previousEdit.target?.lineageId === task?.target?.lineageId &&
                previousEdit.field === focusedField(lastAXText ?? "")?.identity &&
                (!action.point || previousEdit.field?.endsWith("@(" + action.point.x + "," + action.point.y + ")") ||
                  previousEdit.point?.x === action.point.x && previousEdit.point?.y === action.point.y)) {
              skipped("duplicate_input");
              if (previousEdit === resumedEdit && !action.pressEnter) {
                callDetail = "Already present in the original field. Continue with the remaining steps.";
                continue;
              }
              return pause("检测到相同输入，未重复写入");
            }
            const appending = action.kind === "type" && !action.point && !action.clearFirst && !action.pressEnter && !action.text.includes("\t");
            if (task?.checklist && isMutatingAction(action) && action.kind !== "move") {
              const index = checklistIndex(task, action);
              const key = task.checklist.keys[index];
              if (index >= 0 && (!key || task.verifiedItems?.has(key)) ||
                  params.restarting && (index < 0 || performedMutatingGuiAction || changedLayout())) {
                return pause("请核对剩余选项，未重复点击");
              }
              if (key) selectedIndex = index;
            }
            if (work && isMutatingAction(action)) {
              const invalidOptions = action.kind === "type" && !appending;
              const invalidInput = action.kind === "type" && (invalidOptions || !document || !canWriteDocument(work, action.text, document));
              if (invalidInput || action.kind === "hold" ||
                  creating && !work.pending && action.kind !== "hotkey" ||
                  action.kind === "hotkey" && !documentShortcut(action.keys, !!creating) ||
                  action.kind !== "move" && (work.awaitingInput ||
                    work.pending?.kind === "create" && !(creating && action.kind === "click"))) {
                skippedStaleCount++;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                skipped(invalidOptions ? "type_options" : invalidInput ? "write_not_ready" :
                  work.awaitingInput ? "await_input" : work.pending?.kind === "create" ? "create_pending" : "unsupported_action");
                callDetail = invalidInput ? "Use type on the new document body without coordinates, clearing, or Enter. " +
                  nextWorkStep(work) : nextWorkStep(work);
                break;
              }
              if (action.kind === "type") action.clearFirst = action.pressEnter = false;
            }
            if (edit && isMutatingAction(action)) {
              if (action.kind !== "type" || action.text !== edit.requested && action.text !== edit.remaining ||
                  this.getValidLatestFrame()?.frontmostBundleId !== original?.bundleId) {
                return pause("无法核实原输入框或已有内容，已停止输入");
              }
              action.text = edit.remaining;
              action.clearFirst = false;
              action.pressEnter = false;
              delete action.point;
            }
            if (action.kind === "inspect") {
              const inspectResult = await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
                onTiming: timing?.command(ordinal, actionIndex),
                basisFrame,
                action,
                intent: mapped.intent,
                signal,
              }));
              callStatus = inspectResult.status;
              callDetail = inspectResult.detail;
              callAxSnapshot = inspectResult.axSnapshot;
              if (inspectResult.status === "ok") {
                if (checkLayout && callAxSnapshot && callAxSnapshot !== "[unchanged]" && lastAXText) {
                  changedAX ||= callAxSnapshot !== lastAXText;
                }
                observeAX(inspectResult);
                if (action.point && inspectResult.reticleJpegBase64) {
                  reticle = {
                    caption: `320×240 native crop. The magenta crosshair marks @(${action.point.x},${action.point.y}) on the full desktop. Keep using full desktop coordinates.`,
                    dataBase64: inspectResult.reticleJpegBase64,
                  };
                }
                guiActionsExecuted += 1;
                recentConfirmedCommands.push("inspect_active_window() [ok]");
              }
              continue;
            }

            if (action.kind === "click" && clicks.length) {
              const last = clicks.at(-1)!;
              if (needsNewFrame && this.afterAction && nearby(last.point, action.point, basisFrame)) {
                const stale = await observeAfterAction();
                checkStream?.();
                if (stale) return stale;
              }
              const current = this.getValidLatestFrame() ?? basisFrame;
              if (!nearby(last.point, action.point, current) ||
                  last.revision !== this.fence.getLatestNackRevision() || visualChange(last.frame, current)) {
                clicks.length = 0;
              } else if (!observedAX && (this.autoInspectOnStart || axTree || current.sentAtNtpMs !== undefined)) {
                observeAX(await this.tryFastInspectSnapshot(current, signal, this.postActionFrameWaitMs, true, timing));
                signal.throwIfAborted();
              }
              if (clicks.length === 2 && clicks.every(c => nearby(c.point, action.point, current)) &&
                  !visualChange(last.frame, this.getValidLatestFrame() ?? current)) {
                callStatus = "error";
                skipped("repeated_click");
                callDetail = "repeated_click";
                feedback.push("Two clicks within 24px produced no visual or AX change. Use a keyboard shortcut, inspect_active_window with x and y to zoom in, or choose another path.");
                break;
              }
            }

            const positioned = visual && isMutatingAction(action) &&
              (action.kind === "drag" || ("point" in action && action.point));

            const documentBundle = work?.destination.ref && document?.bundleId;
            const expectedApp = !documentBundle && openedApp && isMutatingAction(action) && localizedApplications.get(openedApp.name);
            const keyboard = action.kind === "hotkey" || action.kind === "type" && !action.point;
            const fillAfterClick = (keyboard || expectedApp && action.kind === "type") &&
              (performedMutatingGuiAction === "click" || performedMutatingGuiAction === "double_click" || performedMutatingGuiAction === "right_click");
            if (fillAfterClick) {
              if (needsNewFrame && this.afterAction) {
                const stale = await observeAfterAction();
                checkStream?.();
                if (stale) return stale;
              }
              keyboardBasis = basisFrame;
            }
            // The model saw the original turn basis, even if an in-batch observation advanced the frame.
            const fenceCheck = this.fence.validateDispatch(
              turnBasis.frameId,
              turnBasis.displayGeneration,
              action,
            );
            const requiredBundleId = expectedApp ? turnBasis.frontmostBundleId : documentBundle ?? original?.bundleId;
            const latest = expectedApp || documentBundle ? this.getValidLatestFrame() : null;
            const changedApp = keyboard && keyboardSurfaceChanged(turnBasis) ||
              (expectedApp || documentBundle) && (turnBasis.isPeekingDisplay ||
              expectedApp && requiredBundleId?.toLowerCase() !== expectedApp.bundleId.toLowerCase() ||
              latest?.frontmostBundleId !== requiredBundleId ||
              (documentBundle || fillAfterClick) && (latest?.isPeekingDisplay || latest?.activeDisplayId !== turnBasis.activeDisplayId));
            if (!fenceCheck.allowed || changedApp || (positioned && checkLayout && changedLayout())) {
              skippedStaleCount += 1;
              if (fillAfterClick) return clarify("未能确认原窗口，未输入");
              sawStaleThisTurn = true;
              callStatus = "skipped_stale";
              skipped(changedApp ? "changed_app" : "stale_frame");
              callDetail = changedApp
                ? "The active window changed. Locate the intended target on the fresh frame before acting."
                : "Frame invalidated by physical user input or display switch; skipping stale action.";
              break;
            }

            // 2. Evaluate per-step intent ONLY (never overall goal) + model safety_decision!
            const risk = isHighRiskIntent(action, mapped.intent);
            const title = routine?.recordingTitle;
            if (this.confirmActions && title && (requiresModelSafetyAck || risk.highRisk) && !isHighRiskIntent(action, title).highRisk) {
              throw new Error("This confirmation cannot be reproduced from the control's label.");
            }
            if (this.confirmActions && ((requiresModelSafetyAck && !acknowledgedModelSafety) || risk.highRisk)) {
              const confirmId = `cfm_${crypto.randomUUID()}`;
              const confirmPoint = targetPointForConfirm(action);
              const confirmTitle = mapped.safetyDecision?.explanation ?? risk.summary;
              const confirmFence = this.fence.validateDispatch(
                basisFrame.frameId,
                basisFrame.displayGeneration,
                {
                  kind: "confirm",
                  confirmId,
                  point: confirmPoint,
                  title: confirmTitle,
                  timeoutMs: this.confirmTimeoutMs,
                },
              );
              if (!confirmFence.allowed) {
                skippedStaleCount += 1;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                callDetail = "Frame invalidated before confirmation pill could be shown.";
                break;
              }

              recovery?.checkActive();
              recovery?.dispatchedWrite();
              timing?.mark("confirmStart", { ordinal, actionIndex });
              checkStream?.();
              const decision = await this.callbacks.dispatchConfirmAndAwaitDecision({
                basisFrame,
                confirmId,
                point: confirmPoint,
                title: confirmTitle,
                timeoutMs: this.confirmTimeoutMs,
                signal,
              });
              timing?.mark("confirmEnd", { ordinal, actionIndex, status: decision });
              if (recovery?.guardsWrites || visual) signal.throwIfAborted();

              if (decision === "skipped_stale") {
                skippedStaleCount += 1;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                callDetail =
                  "Confirmation pill invalidated by physical user input or display switch; re-evaluating on fresh frame.";
                break;
              }

              if (decision === "blocked_safety") {
                return {
                  status: "blocked_safety",
                  summary: `Blocked by safety guard: ${confirmTitle}`,
                  stepsExecuted,
                  skippedStaleCount,
                };
              }

              if (decision !== "approved") {
                if (timing && decision === "timeout") timing.timedOut = true;
                return {
                  status: "cancelled_by_user",
                  summary:
                    decision === "timeout"
                      ? `Confirmation timed out for: ${confirmTitle}`
                      : `User rejected high-risk action: ${confirmTitle}`,
                  stepsExecuted,
                  skippedStaleCount,
                };
              }

              userConfirmedCall = true;
              if (requiresModelSafetyAck) {
                acknowledgedModelSafety = true;
              }

              // Re-verify fence after user approved confirmation!
              if (correctingEmptyTurn && keyboardSurfaceChanged(turnBasis)) {
                abortController.abort("target_changed");
                signal.throwIfAborted();
              }
              const postConfirmFence = this.fence.validateDispatch(
                basisFrame.frameId,
                basisFrame.displayGeneration,
                action,
              );
              if (!postConfirmFence.allowed || keyboard && keyboardSurfaceChanged(turnBasis)) {
                skippedStaleCount += 1;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                callDetail = "Frame invalidated while awaiting confirmation.";
                break;
              }
            }

            if (fieldCorrection && this.fence.changedSince(fieldFrame)) {
              const outcome = await recheckField();
              if (outcome) return outcome;
            }
            // A screenshot can precede a delayed paint. A confirmation can outlive its target.
            if ((positioned && checkLayout) || (visual && userConfirmedCall)) {
              if (positioned && visualAction && !changedLayout()) {
                const observation = await observeVisual(true);
                if (!observation.frame) {
                  const stale = await observeAfterAction(Math.max(0, this.freshFrameTimeoutMs - this.postActionFrameWaitMs));
                  if (stale) return stale;
                }
              }
              checkObservation();
              if (changedLayout(!!positioned)) {
                skippedStaleCount++;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                skipped("layout_changed");
                callDetail = "Layout changed since the model's original frame.";
                break;
              }
            }

            // 3. Dispatch validated action to macOS client
            if (routine) unchangedRoutineFrame();
            recovery?.checkActive();
            checkStream?.();
            checkVisual?.();
            if (resuming && creating && this.fence.latestFrame()?.frameId !== basisFrame.frameId &&
                (await readDocument())?.ref !== creating) return pause("请切回原来的资料后继续");
            const field = action.kind === "type" && !work ? focusedField(lastAXText ?? "") : undefined;
            const area = field?.identity?.startsWith("AXTextArea");
            const created = area && task?.createdBody?.bundleId === basisFrame.frontmostBundleId &&
              (!task?.createdBody?.field || task.createdBody.field === field?.identity)
              ? task?.createdBody : undefined;
            const priorRef = task?.lastEdit?.ref ?? created?.ref;
            // A local identity read protects resume across identical tabs. Only a bound body requires append semantics.
            const body = area && tracking() && action.kind === "type" && !action.point && (appending || priorRef)
              ? await readDocument() : undefined;
            const expectedRef = work?.destination.ref ?? (body?.bodyFocused || !appending ? body?.ref : undefined);
            if (action.kind === "type" && priorRef && priorRef !== expectedRef) {
              return pause("请切回原文档后继续");
            }
            if (created && body?.bodyFocused) {
              created.field = field?.identity;
              created.ref = body.ref;
            }
            const addressed = /(?:向|给)([^，,。；;\s]{1,24}?)发送/u;
            const recipient = task && !work && (action.kind === "click" || pressesEnter(action))
              ? addressed.exec(mapped.intent ?? task.goal)?.[1] : undefined;
            const enter = pressesEnter(action);
            const button = action.kind === "click" || action.kind === "double_click"
              ? controlsAt(this.ax.current(basisFrame), action.point).find(c => /^(?:AXButton|AXMenuItem|AXLink)$/.test(c.role) &&
                submissionLabel.test(c.title))?.title : undefined;
            const intent = button ?? mapped.intent ?? "";
            const expected = task && !work && !search && (action.kind !== "type" || enter)
              ? expectedResult(action, mapped.intent, call.args.expected_result) ?? button ?? (recipient && "发送") : undefined;
            const hint = enter ? intent + " " + currentGoal().replace(quotedText, "") : intent;
            const key = effectKey(expected ?? "");
            const kind = recipient || /发送|\bsend\b/iu.test(hint) || /^(?:发送|sent)$/iu.test(key) ? "发送" :
              /发布|\bpublish\b/iu.test(hint) || /^(?:发布|published)$/iu.test(key) ? "发布" :
              /^(?:提交|submitted)$/iu.test(key) || /提交表单|按下?回车键?提交|\bsubmit form\b/iu.test(hint) ? "提交" : undefined;
            const submitting = userConfirmedCall || !!expected || enter && !search;
            const targetRecipient = recipient ?? (submitting && task ? addressed.exec(task.goal)?.[1] : undefined);
            // A click, Return and a combined type can submit the same edit. A status label can also
            // be shared by two different messages, so compare the edit while it is still known.
            const prior = lastSubmission?.submission;
            const repeated = kind && prior?.kind === kind && (action.kind !== "type" || prior.text !== undefined)
              ? submitting && (action.kind !== "type" || prior.text === action.text)
              : expected && lastSubmission?.expected && effectKey(lastSubmission.expected) === key;
            if (repeated && lastSubmission?.recipient === targetRecipient) {
              callDetail = "Already completed. Continue with the remaining steps.";
              continue;
            }
            // A selection or hover in this batch may already have produced the expected result.
            if (submitting && task?.target?.lineageId && tracking() && beforeAX?.startsWith("TREE:") &&
                (mutationCount || turnAXRevision !== this.ax.currentRevision)) {
              if (!observedAX || !observedTree) {
                this.observation = abortController;
                const stale = await observeAfterAction(this.postActionFrameWaitMs);
                if (stale) return stale;
                observeAX(await this.tryFastInspectSnapshot(basisFrame, signal, this.postActionFrameWaitMs, true, timing));
                signal.throwIfAborted();
                this.observation = undefined;
                checkStream?.();
                checkVisual?.();
              }
              const latest = this.getValidLatestFrame();
              if (!observedTree || !latest || latest.busyAnimation || this.callbacks.isActive?.() === false ||
                  !sameTaskSurface(latest, turnBasis) || visualChange(basisFrame, latest) ||
                  this.ax.current(basisFrame)?.lineageId !== task.target.lineageId) return pause("无法核实原窗口，未提交");
              // Compare control growth at submission, but reject evidence seen earlier in the batch.
              submissionAX = observedTree;
              const earlier = new Set([beforeAX, submissionAX]);
              for (const { result } of functionResults) if (typeof result.axSnapshot === "string") earlier.add(result.axSnapshot);
              beforeAX = [...earlier].join("\n");
              mutationCount = 0;
            }
            if (steeringChanged() && !preview && action.kind !== "release") {
              skippedStaleCount++;
              callStatus = "skipped_stale";
              skipped("steering");
              callDetail = "User clarified the target before dispatch.";
              break;
            }
            const writing = action.kind !== "wait" && action.kind !== "canvas_list";
            if (task && submitting) task.submitted = true;
            const pendingEffect = task && !work && (expected || (tracking() || kind) && submitting) ? (commandId: string) => {
              lastSubmission = task.pendingEffect = {
                commandId, frameId: basisFrame.frameId, target: task.target, expected: expected ?? kind, recipient: targetRecipient,
                submission: kind && { kind, text: kind === "提交" ? undefined : action.kind === "type" ? action.text :
                  task.lastEdit?.expected ?? focusedField(lastAXText ?? "")?.value },
              };
            } : undefined;
            const fieldEdit = task && !work && action.kind === "type" && !submitting ? {
              text: edit?.requested ?? action.text, field: field?.identity, ref: expectedRef, target: task.target, point: action.point, frameId: basisFrame.frameId,
              expected: action.clearFirst ? action.text : (field?.value ?? "") + action.text,
            } : undefined;
            if (writing) recovery?.dispatchedWrite();
            const observe = visual && isMutatingAction(action) && action.kind !== "hold" &&
              !preview && !basisFrame.busyAnimation && !basisFrame.isPeekingDisplay;
            const origin = observe && !heldFrame && this.fence.latestFrame()?.frameId === basisFrame.frameId &&
              this.ax.current(basisFrame);
            const target = origin && origin.bundleId && origin.bundleId === basisFrame.frontmostBundleId &&
              (basisFrame.activeDisplayId !== undefined || (basisFrame.displays?.length ?? 0) < 2)
              ? { activeDisplayId: origin.activeDisplayId, bundleId: origin.bundleId, lineageId: origin.lineageId } : undefined;
            if (isMutatingAction(action)) {
              // After dispatch, a takeover can invalidate the receipt even if the action took effect.
              if (lookForList || tracking() || task && !work && action.kind !== "move" && action.kind !== "hold") {
                this.observation = abortController;
              }
              if (draft && action.kind !== "move") {
                if (action.kind === "type") draftControls = this.ax.current(basisFrame) ?? null;
                else if (draftControls !== undefined || lastAXText && submissionLabel.test(lastAXText)) draftControls = null;
              }
              this.ax.invalidate();
            }
            const inputRevision = this.fence.getLatestNackRevision();
            let axRevision: number | undefined;
            let execResult: CommandResultEnvelope;
            let dispatchAction = action;
            if (preview) {
              preview.ready = true;
              this.callbacks.updatePreview!(preview.id, "ready", action, userConfirmedCall);
              execResult = await preview.result;
              preview = undefined;
              signal.throwIfAborted();
              this.streamGeneration = undefined;
            } else {
              if (action.kind === "hold" && !finishHoldCleanup) {
                // A new task cannot use the keyboard until this hold's receipt and release are settled.
                this.holdCleanup = new Promise(resolve => { finishHoldCleanup = resolve; });
              }
              if (creditWait && first?.name === "wait" && callIndex === 0 && index === 0 &&
                  action.kind === "wait" && !heldFrame && !userConfirmedCall && matchesFirst(first, call)) {
                const elapsed = Math.floor(performance.now() - first.atMs);
                if (elapsed > 0) dispatchAction = { ...action, milliseconds: Math.max(0, action.milliseconds - elapsed) };
              }
              const pending = this.callbacks.dispatchAndAwaitResult({
                onTiming: timing?.command(ordinal, actionIndex),
                ...(writing && (uncertain || recovery?.guardsWrites) && { onUncertainEffect: uncertain ?? recovery!.uncertain }),
                basisFrame: keyboard ? keyboardBasis : matched ? resolvedFrame! : positioned ? turnBasis : basisFrame,
                action: dispatchAction,
                ...(expectedRef && appending && (work || created || priorRef) && { documentCheck: { expectedRef } }),
                ...(pendingEffect && { onDispatched: pendingEffect }),
                ...(fieldEdit && { onDispatched: () => { task!.lastEdit = fieldEdit; } }),
                ...(work && (action.kind === "type" || creating &&
                  (action.kind === "click" || action.kind === "hotkey")) && {
                  onDispatched: (commandId: string) => {
                    beforeDocumentAction = this.fence.latestFrame() ?? turnBasis;
                    const frameId = beforeDocumentAction.frameId;
                    work.pending = action.kind === "type" ? { kind: "write", commandId, frameId, text: action.text } :
                      { kind: "create", commandId, frameId, beforeRef: creating!, revision: this.fence.getLatestNackRevision() };
                  },
                }),
                intent: mapped.intent,
                requiredBundleId: routine?.bundleId ?? requiredBundleId,
                ...(documentBundle && !routine && action.kind === "hotkey" && documentWindowShortcut(action.keys) &&
                  { targetMode: "documentNavigation" as const }),
                ...(userConfirmedCall ? { userConfirmed: true } : {}),
                signal,
              });
              // Dispatch invalidates the shared index synchronously. A later Live update owns its snapshot.
              if (observe) axRevision = this.ax.currentRevision;
              execResult = await pending;
              if (!work && !signal.aborted && action.kind === "type" && execResult.partialTypedText !== undefined) {
                rememberPartial(execResult.partialTypedText);
              }
            }

            if (pendingEffect && !task?.pendingEffect && !signal.aborted) pendingEffect(execResult.commandId);
            // A late receipt can still require cleanup, but cannot replace the new owner's frame fence.
            const released = execResult.status === "ok" && action.kind === "release" && !!heldFrame;
            if (execResult.status === "ok" && action.kind === "hold" && !heldFrame) {
              heldFrame = basisFrame;
              movedWhileHeld = false;
              gesturePart = true;
            }
            if (execResult.status === "ok" && action.kind === "move" && heldFrame && !movedWhileHeld) {
              movedWhileHeld = true;
              gesturePart = true;
            }
            if (released) heldFrame = undefined;
            if (execResult.status === "ok" && (heldFrame || released) && inputRevision !== this.fence.getLatestNackRevision()) {
              abortController.abort("stale_observation");
              signal.throwIfAborted();
            }
            if (sustained() || lookForList) signal.throwIfAborted();
            if (work?.pending?.kind === "create" && work.pending.commandId === execResult.commandId &&
                (execResult.status === "skipped_stale" || execResult.detail === "target_occluded")) {
              work.pending = undefined;
            }
            checkVisual?.();
            callStatus = execResult.status;
            callDetail = execResult.detail;
            if (released || isMutatingAction(action) && action.kind !== "hold" && !(action.kind === "move" && heldFrame)) {
              if (correction?.observed && !attempt && !submitting) {
                correcting = action.kind;
                const reason = released ? "gesture" : isDeepStrictEqual(action, correction.action) ? "repeat" :
                  action.kind === correction.action.kind ? "adjusted" : action.kind === "hotkey" ? "shortcut" : "changed_action";
                log?.({ stage: "automation.correction", status: "attempted", action: action.kind, reason });
              }
              attempt = action;
            }
            if (task && submitting && (callStatus === "skipped_stale" || callStatus === "error")) {
              task.paused = "uncertain";
              const summary = unverifiedAction;
              return { status: callStatus, summary, receipt: { kind: "paused", text: summary }, stepsExecuted, skippedStaleCount };
            }

            if (execResult.status === "ok") {
              if (pendingEffect) submissionId = execResult.commandId;
              needsNewFrame = true;
              if (isMutatingAction(action)) {
                mutationCount++;
                observedAX = false;
                if (action.kind === "click" && !execResult.newDisplayGeneration) {
                  if (clicks.length === 2) clicks.shift();
                  clicks.push({ point: action.point, frame: basisFrame, revision: this.fence.getLatestNackRevision() });
                } else {
                  clicks.length = 0;
                }
                checkBrowser = action.kind === "click" || (action.kind === "type" && action.pressEnter === true) ||
                  (action.kind === "hotkey" && action.keys.some(key => /^(?:enter|return|\[|\]|r|w|t)$/i.test(key)));
                browserClick = action.kind === "click" ? action.point : undefined;
              }
              if (visual && isMutatingAction(action)) {
                checkLayout ||= action.kind !== "hold" || !action.button;
                visualAction = axRevision !== undefined && execResult.actionCompletedAtNtpMs !== undefined && !execResult.newDisplayGeneration
                  ? { completedAtNtpMs: execResult.actionCompletedAtNtpMs, target, revision: axRevision } : undefined;
              } else if (visualAction) {
                // A wait or release cannot make coordinates from the previous layout valid again.
                visualAction.target = undefined;
              }
              if (execResult.actionCompletedAtNtpMs !== undefined) {
                this.afterAction = { frameId: basisFrame.frameId, completedAtNtpMs: execResult.actionCompletedAtNtpMs };
              } else if (dispatchAction !== action || work && isMutatingAction(action)) {
                // Without a client clock, wait for a frame newer than the receipt.
                const latest = this.fence.latestFrame()!;
                this.afterAction = { frameId: latest.frameId, completedAtNtpMs: latest.captureNtpMs };
              } else if (routine) {
                throw new Error("Missing completion time for the routine click.");
              }
              if (action.kind === "hold") {
                heldModifiers.push(...(action.keys ?? []).flatMap((key) => key.split("+"))
                  .map((key) => key.trim())
                  .filter((key) => /^(?:(?:left|right)?(?:meta|command|shift|control|option|alt)|[lr]?(?:cmd|shift)|super|ctrl|opt|[⌘⇧⌃⌥])$/i.test(key)));
              }
              if (action.kind === "release") {
                heldModifiers = [];
              }
              stepsExecuted += 1;
              guiActionsExecuted += 1;
              if (
                typeof execResult.newDisplayGeneration === "number" &&
                execResult.newDisplayGeneration >= 1
              ) {
                // Zero-Move Thumbnail Peek: preserve cursorPosition off the bottom strip
                // and await a frame from the newly peeked displayGeneration before the next turn!
                callNewDisplayGeneration = execResult.newDisplayGeneration;
                requiredNextDisplayGeneration = Math.max(
                  requiredNextDisplayGeneration ?? 0,
                  execResult.newDisplayGeneration,
                );
                recentConfirmedCommands.push(
                  `${summarizeExecutedAction(action, mapped.intent)} [peek gen=${execResult.newDisplayGeneration}]`,
                );
                break;
              } else {
                cursorPosition = cursorAfterDesktopAction(action, cursorPosition, basisFrame);
                if (action.kind === "click" || action.kind === "double_click") failedTarget = undefined;
                const result = actionReceipt(action, execResult.commandId, clickOnly);
                if (action.kind === "hold" && !result && !task?.submitted) {
                  heldReceipt = { kind: "info", text: "已按下" };
                  progress = heldReceipt;
                }
                if (released && !task?.submitted) {
                  observedAX = false;
                  performedMutatingGuiAction ??= "release";
                  if (heldReceipt && progress === heldReceipt) {
                    progress = { kind: "info", text: movedWhileHeld ? "已移动并松开" : "已按下并松开" };
                  }
                }
                if (action.kind === "move" && !heldFrame && !task?.submitted) {
                  progress ??= { kind: "info", text: "已移动指针" };
                }
                if (result) {
                  if (action.kind === "click" && /开关|开启|关闭|启用|停用|禁用|勾选|点选|选中|选择|\b(?:switch|turn on|turn off|enable|disable|select|check)\b/i.test(userGoal)) {
                    result.commandId = execResult.commandId;
                  }
                  progress = result;
                  searchReceiptFrame = action.kind === "type" && !action.point && !action.pressEnter &&
                    field?.identity && isSearchField(field.identity) ? basisFrame : undefined;
                  if (allCallsSucceeded) failure = undefined;
                  if (userConfirmedCall || action.kind === "hotkey" || action.kind === "type") reportActionOnly = true;
                }
                if (task && fieldEdit) previousEdit = task.lastEdit = fieldEdit;
                else if (task?.lastEdit && isMutatingAction(action) && action.kind !== "move") task.lastEdit = undefined;
                if (isMutatingAction(action) && action.kind !== "move") {
                  if (!submitting) lastSubmission = undefined;
                  performedMutatingGuiAction = action.kind;
                  if (task?.pendingEffect?.commandId === execResult.commandId && typeof call.args.expected_result === "string") {
                    const label = call.args.expected_result.trim();
                    if (!beforeAX?.includes(label) && !lastAXText?.includes(label)) expectedLabel = label;
                  }
                  if (work?.destination.lastWrite && document?.ref === work.destination.ref && !work.pending) {
                    work.destination.recheck = true;
                  }
                }
                recentConfirmedCommands.push(
                  `${summarizeExecutedAction(action, mapped.intent)} [ok]`,
                );
                if (task && isMutatingAction(action) && !["move", "hold", "release"].includes(action.kind)) {
                  if (action.kind === "hotkey" && documentShortcut(action.keys, true) && tracking()) {
                    task.createdBody = { bundleId: basisFrame.frontmostBundleId };
                  }
                  rememberCommand(recentConfirmedCommands.at(-1)!);
                  if (action.kind === "scroll" && !action.deltaX) task.scrollDeltaY = action.deltaY;
                }
                if (edit && action.kind === "type") {
                  typing.partialTypedText = undefined;
                  edit = undefined;
                  prefix = undefined;
                  if (!tracking() && !task?.steering) return finish();
                }
              }
            } else if (execResult.status === "skipped_stale" ||
                       (execResult.status === "error" && execResult.detail === "target_occluded")) {
              recordOcclusion(execResult);
              skippedStaleCount += 1;
              sawStaleThisTurn = true;
              break;
            } else if (execResult.status === "blocked_safety") {
              return {
                status: "blocked_safety",
                summary:
                  execResult.detail ?? "Blocked by macOS sensitive-window / Secure Input guard.",
                stepsExecuted,
                skippedStaleCount,
              };
            } else if (execResult.status === "cancelled_by_user") {
              return {
                status: "cancelled_by_user",
                summary: execResult.detail ?? "Cancelled by user.",
                stepsExecuted,
                skippedStaleCount,
              };
            } else {
              break;
            }
          }

          if (recovery?.guardsWrites || visual) signal.throwIfAborted();
          if (routine) {
            if (callStatus !== "ok" || callNewDisplayGeneration !== undefined) {
              throw new Error(callDetail ?? "The routine click could not be completed.");
            }
            const stale = await observeAfterAction();
            if (stale) return stale;
          }
          if (callStatus === "ok") {
            terminalDoneRequested =
              callNewDisplayGeneration === undefined && mapped.isTerminalDone === true;
          } else {
            const action = mapped.actions[0];
            if (callStatus === "error" && action && isMutatingAction(action) && !sawStaleThisTurn) failedWrite(action.kind);
            allCallsSucceeded = false;
            terminalDoneRequested = false;
          }

          functionResults.push({
            callId: call.id,
            name: call.name,
            isError: callStatus === "error",
            ...(reticle ? { reticle } : {}),
            result: {
              status: callStatus,
              ...(callDetail ? { detail: callDetail } : {}),
              ...(callAxSnapshot !== undefined ? { axSnapshot: callAxSnapshot } : {}),
              ...(callNewDisplayGeneration !== undefined
                ? { newDisplayGeneration: callNewDisplayGeneration }
                : {}),
              ...(acknowledgedModelSafety && callStatus === "ok"
                ? { safety_acknowledgement: true }
                : {}),
            },
          });
        }

        recovery?.finishBatch();
        if (inspectingWrite && work?.pending) return finish();
        if (refused || sawStaleThisTurn || requiredNextDisplayGeneration !== undefined || !allCallsSucceeded || steeringChanged()) {
          await releaseHeldInputs();
        }
        if (fieldCorrection) return await finishAction();

        if (onlyMemoryCallsThisTurn) {
          consecutiveMemoryOnlyTurns += 1;
          if (consecutiveMemoryOnlyTurns > 4) {
            log?.({ stage: "automation.error", reason: "memory_loop" });
            return {
              status: "error",
              summary:
                "Aborted desktop automation after >4 consecutive memory-only turns without GUI progress.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
        } else {
          consecutiveMemoryOnlyTurns = 0;
        }

        // Fast-path exit when the model flagged a single/final step `done: true` and all actions succeeded!
        const done =
          !sawStaleThisTurn &&
          requiredNextDisplayGeneration === undefined &&
          guiActionsExecuted > 0 &&
          stepsExecuted > 0 &&
          allCallsSucceeded &&
          terminalDoneRequested && !work && !task?.pendingEffect?.submission && !steeringChanged(true) && (!task || canFinishGoal(task, "action", priorApp));
        if (done && !lookForList) return await finishAction();

        // Avoid wasting a post-action frame wait + unused extra LLM round-trip on the final allowed step.
        if (!work && visual && sawStaleThisTurn && stepIdx + 1 >= maxSteps()) {
          return { status: "skipped_stale", summary: "No steps remain to refresh a stale target.", stepsExecuted, skippedStaleCount };
        }
        if (!sustained() && recovery?.recovered && stepIdx + 1 >= maxSteps()) {
          return { status: "skipped_stale", summary: "Recovery exhausted the remaining automation steps.", stepsExecuted, skippedStaleCount };
        }
        if (!sustained() && !task?.pendingEffect?.submission && !sawStaleThisTurn && stepIdx + 1 >= maxSteps()) {
          break;
        }

        let visualChanged: boolean | undefined;

        // Obtain the freshest post-action or post-NACK valid frame for the next turn
        let nextFrame: RecordedFrame | null = null;
        let observation: ObservationResult | undefined;
        if (sawStaleThisTurn) {
          if (signal.aborted) {
            return {
              status: "cancelled_by_user",
              summary: "Automation aborted by user interruption.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
          nextFrame = await this.waitForValidFrame(this.freshFrameTimeoutMs, signal);
          if (!nextFrame) {
            if (signal.aborted) {
              return {
                status: "cancelled_by_user",
                summary: "Automation cancelled while waiting for fresh frame.",
                stepsExecuted,
                skippedStaleCount,
              };
            }
            if (timing) timing.timedOut = true;
            if (work) return finish();
            return {
              status: "skipped_stale",
              summary:
                "Skipped stale automation step after user input interruption; no fresh post-NACK frame arrived before timeout.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
          if (!work && stepIdx + 1 >= maxSteps()) break;
        } else if (requiredNextDisplayGeneration !== undefined) {
          nextFrame = await this.waitForDisplayGenerationFrame(
            requiredNextDisplayGeneration,
            this.freshFrameTimeoutMs,
            signal,
          );
          if (!nextFrame) {
            if (signal.aborted) {
              return {
                status: "cancelled_by_user",
                summary: "Automation cancelled while waiting for peeked display frame.",
                stepsExecuted,
                skippedStaleCount,
              };
            }
            if (timing) timing.timedOut = true;
            return {
              status: "error",
              summary: `Timed out waiting for peeked display frame (displayGeneration >= ${requiredNextDisplayGeneration}).`,
              stepsExecuted,
              skippedStaleCount,
            };
          }
          visualChanged = true;
        } else if (!needsNewFrame) {
          nextFrame =
            this.getValidLatestFrame() ??
            (await this.waitForValidFrame(this.freshFrameTimeoutMs, signal)) ??
            basisFrame;
        } else {
          if (visualAction && !heldFrame && performedMutatingGuiAction) {
            observation = await observeVisual(false);
            nextFrame = observation.frame;
          } else {
            nextFrame =
              (await this.waitForNewerValidFrame(
                basisFrame.frameId,
                this.postActionFrameWaitMs,
                signal,
              )) ?? this.getValidLatestFrame();
            if (
              nextFrame &&
              performedMutatingGuiAction &&
              this.postActionFrameWaitMs >= 200 &&
              !visualChange(basisFrame, nextFrame)
            ) {
              // Give slow web/menu/dialog transitions one additional frame interval (~280ms) to paint.
              const settledFrame = await this.waitForNewerValidFrame(
                nextFrame.frameId,
                Math.min(320, this.postActionFrameWaitMs),
                signal,
              );
              if (settledFrame) {
                nextFrame = settledFrame;
              }
            }
          }
          if (!nextFrame) {
            nextFrame = await this.waitForValidFrame(this.freshFrameTimeoutMs, signal);
          }
          if (!nextFrame) {
            if (signal.aborted) {
              return {
                status: "cancelled_by_user",
                summary: "Automation cancelled.",
                stepsExecuted,
                skippedStaleCount,
              };
            }
            if (work) return finish();
            return {
              status: "skipped_stale",
              reason: "post_action_frame_timeout",
              summary: "No valid screen frame captured after the action.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
          if (performedMutatingGuiAction) {
            visualChanged = visualChange(basisFrame, nextFrame);
          }
        }

        if (needsNewFrame && nextFrame.frameId > basisFrame.frameId) timing?.mark("postFrame");
        if (observation) checkObservation();
        else checkVisual?.();
        const switchedApp = observation && nextFrame.frontmostBundleId !== turnBasis.frontmostBundleId;
        if (checkBrowser && !switchedApp && !sawStaleThisTurn && requiredNextDisplayGeneration === undefined &&
            isBrowser(nextFrame, axTree) && axTree && !observedAX && (!observation || canInspect(nextFrame))) {
          const previous = axTree;
          if (!observation || observation.needsInspect) {
            const inspection = await this.tryFastInspectSnapshot(nextFrame, signal, this.postActionFrameWaitMs, true, timing);
            if (observation) checkObservation();
            if (!observation || this.getValidLatestFrame()?.frameId === nextFrame.frameId) observeAX(inspection);
          } else if (observation.local && visualAction) {
            const local = await this.ax.inspect(Promise.resolve(observation.local));
            checkObservation();
            if (visualAction.revision + 1 === this.ax.currentRevision) observeAX(local);
          }
          signal.throwIfAborted();
          if (observedAX && axTree) feedback.push(...browserChanges(previous, axTree, browserClick));
        }
        if (observation) nextFrame = this.getValidLatestFrame() ?? nextFrame;
        basisFrame = nextFrame;
        let inspected = false;
        let added: string[] | undefined;
        const soleTool = turn.calls.length === 1 ? turn.calls[0]!.name : "";
        resultLabels = undefined;
        let navigated = false;
        if (task?.submitted) correcting = undefined;
        if (correcting === "move" && !heldFrame && allCallsSucceeded) performedMutatingGuiAction ??= "move";
        let corrected = false;
        if (task && (tracking() || lookForList || task.pendingEffect || correcting) && performedMutatingGuiAction && !sawStaleThisTurn && nextFrame.frameId > turnBasis.frameId) {
          if (this.autoInspectOnStart && !observedAX) {
            const result = await this.tryFastInspectSnapshot(nextFrame, signal, this.postActionFrameWaitMs, true, timing);
            signal.throwIfAborted();
            observeAX(result);
          }
          const after = observedAX ? lastAXText : undefined;
          const previousAX = goalView?.before;
          goalView = { frameId: nextFrame.frameId, action: performedMutatingGuiAction, before: beforeAX, after,
            matchedLabel: waited ? goalView?.matchedLabel : undefined,
            changed: waited ? goalView?.changed : nextFrame.busyAnimation ? undefined : nextFrame.changedRect };
          const sameWindow = sameTaskSurface(nextFrame, turnBasis) &&
            (!task.target?.lineageId || task.target.lineageId === this.ax.current(nextFrame)?.lineageId);
          if (lookForList && !task.scope && sameWindow && after && !nextFrame.busyAnimation && observeListSelection(task, after)) {
            task.facts!.add("selection:scope");
          }
          if (task.checklist && selectedIndex !== undefined) {
            const current = sameWindow && after && identifyChecklist(task, after, params.singleWindow);
            if (!current || current.scope !== task.checklist.scope ||
                !current.checked[selectedIndex] && !isDeepStrictEqual(current.checked, task.checklist.checked)) {
              return pause("选项或列表已变化，请核对后继续");
            }
            // A miss on the same list can still use the existing correction path with fresh positions.
            if (!current.checked[selectedIndex]) selectedIndex = undefined;
            task.checklist = current;
          }
          if (sameWindow && task.pendingEffect) {
            goalView.commandId = submissionId;
            unobservedSubmission = mutationCount > 1 ? task.pendingEffect : undefined;
            if (stalls === 2 && mutationCount === 1 && expectedLabel && allCallsSucceeded && beforeAX && after && task.target?.lineageId &&
                !nextFrame.busyAnimation && !task.facts!.has(goalFact(expectedLabel)) &&
                newGoalResults(task, submissionAX ?? beforeAX, after, previousAX).includes(expectedLabel)) resultLabels = [expectedLabel];
          }
          if (sameWindow && !task.pendingEffect && allCallsSucceeded && !nextFrame.busyAnimation && beforeAX && after && beforeAX !== after) {
            navigated = navigationChanged(beforeAX, after, visited);
            if (correcting) {
              const field = focusedField(after)?.identity;
              corrected = !!field && field !== focusedField(beforeAX)?.identity && !visited.has("focus:" + field);
              if (corrected) visited.add("focus:" + field);
              else if (navigated) corrected = newGoalResults(task, beforeAX, after, previousAX).length > 0;
            }
          }
          if (sameWindow && !task.pendingEffect && allCallsSucceeded && beforeAX && after && tracking()) {
            // Count the two complementary opening views together only once the first ordinary click succeeds.
            if (openingViews?.size === 2 && stalls === 2 && !task.submitted && ["click", "click_at", "left_click"].includes(soleTool)) stalls--;
            const selection = task.checklist && selectedIndex !== undefined
              ? reconcileChecklist(task) === "complete" : readSelection(task, beforeAX, after);
            if (selection !== undefined) {
              params.onVerified?.();
              goalView = undefined;
            } else if (task.target?.lineageId && !nextFrame.busyAnimation) {
              // A corrected drop may replace a label in place. Offer a read-only check, not progress credit.
              added = newGoalResults(task, beforeAX, after, previousAX, !!correcting && navigated && stalls === 2)
                .filter(label => !task.facts!.has(goalFact(label)));
              if (stalls === 2) resultLabels = added;
            }
            if (selection && !steeringChanged() && canFinishGoal(task, "verified")) {
              task.completed = true;
              return finish();
            }
          }
        }
        if (this.observation === abortController) {
          signal.throwIfAborted();
          this.observation = undefined;
        }
        if (done && !tracking()) return finish();
        // Without an intermediate snapshot, the first readable result (even after a wait) only establishes the baseline.
        if (unobservedSubmission && goalView?.after && goalView.commandId === unobservedSubmission.commandId) {
          goalView.before = goalView.after;
          goalView.matchedLabel = undefined;
          if (unobservedSubmission.target) unobservedSubmission.target.lineageId ??= this.ax.current(nextFrame)?.lineageId;
          unobservedSubmission = undefined;
        }
        if (task?.pendingEffect?.submission && goalView) {
          const failed = submissionFailure(goalView);
          if (failed) return failedSubmission(failed);
          if (!tracking() && terminalDoneRequested) {
            if (!verifyVisibleEffect(task, goalView)) return pause(unverifiedAction);
            params.onVerified?.();
            task.completed = true;
            const text = task.lastVerified!;
            return { status: "ok", summary: text, receipt: { kind: "success", text }, evidence: "goal", stepsExecuted, skippedStaleCount };
          }
        }
        if (task && !routine && params.afterFrameId === undefined) {
          if (!work && !task.submitted && allCallsSucceeded && performedMutatingGuiAction && visualChanged &&
              !nextFrame.busyAnimation && (!observedAX || !/AX(?!Window)\w+ /.test(lastAXText ?? "")) && task.lastCommand && sameTaskSurface(nextFrame, turnBasis)) {
            const action = task.lastCommand.split(" — ", 1)[0]!;
            navigated = !visited.has(action);
            visited.add(action);
          }
          if (openingViews && !onlyMemoryCallsThisTurn) {
            if (allCallsSucceeded && (soleTool === "take_screenshot" || soleTool === "inspect_active_window")) openingViews.add(soleTool);
            else openingViews = undefined;
          }
          let returnedRef: string | undefined;
          if (work) {
            const previousRef = performedMutatingGuiAction && work.destination.ref && document?.ref;
            await inspectDocument(work);
            signal.throwIfAborted();
            log?.(documentProgress(work, document));
            inspected = true;
            if (documentPause) return finish();
            if (previousRef && document?.bodyFocused && previousRef !== document.ref) returnedRef = document.ref;
          }
          if (openedApp && openedReceipt(openedApp.name).kind === "success") task.facts!.add("opened:" + openedApp.name);
          const recheckedRef = recheckedTail && !performedMutatingGuiAction && document?.bodyFocused && !document.empty
            ? document.ref : undefined;
          const count = recordProgress(task, returnedRef, recheckedRef);
          // Let the model use the observation it requested after a miss. A second read still counts.
          const observationOnly = allCallsSucceeded && !inspecting &&
            ["inspect_active_window", "inspect", "take_screenshot", "wait", "wait_5_seconds"].includes(soleTool);
          // One isolated rename can be a transient status. A second distinct change establishes navigation.
          if (navigated) transitions++;
          const advanced = count > progressCount || corrected || navigated && transitions > 1;
          if (correcting) log?.({ stage: "automation.correction", action: correcting,
            status: sawStaleThisTurn ? "stale" : !allCallsSucceeded ? "failed" : advanced ? "progress" : "unverified" });
          if (advanced || steeringChanged()) {
            stalls = 0;
            waiting = undefined;
            correction = undefined;
          } else if (gesturePart && heldFrame && allCallsSucceeded && !attempt && !work && !task.submitted) {
            // Count the gesture at release. Only its start and first move are intermediate.
            if (soleTool === "hold" && invalidHoldRound === stepIdx - 1 && stalls) stalls--;
            log?.({ stage: "automation.gesture", status: "held", action: movedWhileHeld ? "move" : "hold" });
          } else if (observationOnly && correction && !correction.observed) {
            correction.observed = true;
            log?.({ stage: "automation.correction", status: "rechecked", action: correction.action.kind, reason: soleTool });
          } else if (!refused && !onlyMemoryCallsThisTurn) {
            stalls++;
            correction = attempt && !work && !task.submitted && !sawStaleThisTurn
              ? { action: attempt, observed: false } : undefined;
          }
          progressCount = count;
          const round = stepIdx + 1;
          const decision = decideContinuation({
            round, limit: maxSteps(), complete: !!work && !nextWorkStep(work) && !steeringChanged(), advanced: count > checkpoint, stalls,
            inspecting, holding: !!heldFrame, pending: !!task.submitted, documentPending: !!work?.pending, inspectGoal: !!resultLabels?.length,
            inspectWrite: performedMutatingGuiAction === "type" && work?.pending?.kind === "write" && !work.pending.mismatch &&
              !work.awaitingInput && !steeringChanged() && document?.changed === true && document.bodyFocused === true &&
              document.ref === work.destination.ref && !document.writeMatch && !document.empty,
            timeSpent: timeSpent(),
          });
          if (decision.action === "finish") return finish();
          if (decision.action === "pause") {
            if (decision.reason === "document_check") return finish();
            if (decision.reason === "step_limit") {
              if (!work) break;
              const result = finish();
              if (task.paused === "document_check") task.paused = "step_limit";
              log?.({ stage: "automation.limit", reason: "step_limit", step: round });
              return result;
            }
            task.paused = decision.reason;
            task.completed = false;
            log?.({ stage: "automation.limit", reason: task.paused, step: round,
              status: task.paused === "stalled" ? !allCallsSucceeded ? "failed" : attempt ? "no_progress" : "observation_only" : undefined });
            const summary = task.paused === "uncertain" ? unverifiedAction :
              task.paused === "active_time" ? timeNotice :
              (work ? nextWorkStep(work) : task.remaining?.[0] ?? progressSummary()) + "，未能确认新进展，已暂停";
            return { status: failure ? "error" : "ok", summary, receipt: { kind: "paused", text: summary }, stepsExecuted, skippedStaleCount };
          }
          inspecting = decision.action === "inspect";
          // A takeover also cancels non-streaming observations and unfinished gestures.
          if (heldFrame || correction || inspecting && resultLabels?.length) this.streamGeneration = basisFrame.displayGeneration;
          if (round % reviewInterval === 0) {
            checkpoint = count;
            log?.({ stage: "automation.review", status: decision.action, step: round });
          }
          if (inspecting) feedback.push(work?.pending
            ? "Use only work_step(op=observe) once. Read the actual addition from the new screenshot into visibleText for the current item. Do not act."
            : resultLabels?.length ? "Use goal_step once. In evidence copy only one newly added result label verbatim from the screenshot. Do not act."
            : "Check the current result once using read-only observation. Do not act.");
          else if (heldFrame) feedback.push("Input is held. Finish the gesture with move if needed, then release before checking the result.");
          else if (added?.length && !steeringChanged()) {
            resultLabels = added;
            feedback.push("Call goal_step first. In evidence copy only one new result label verbatim from the screenshot. If unfinished, set complete=false and list pending steps in remaining. The next action may follow in the same batch.");
          }
          else if (correction?.observed) feedback.push("Use this observation now. If the action worked, continue from the current state. Otherwise use corrected coordinates, adjust the drag endpoints or scroll direction, or switch to a keyboard shortcut. Do not repeat text or submissions.");
          else if (stalls === 2 && correction) feedback.push("No new result twice. Check the target and focus. If missed, inspect the control or try a different method.");
          else if (stalls === 2) feedback.push("No new result twice. Use a different method, or stop and explain the blocker.");
          else if (stalls === 1) feedback.push("Check the new screen against the goal before continuing. Do not repeat an unverified action.");
        }
        const screenshotPayload: CuaScreenshot = {
          dataBase64: basisFrame.jpegBase64,
          mimeType: "image/jpeg",
        };
        for (const fr of functionResults) {
          fr.screenshot = screenshotPayload;
        }

        if (heldFrame && heldFrame.displayGeneration !== basisFrame.displayGeneration) {
          await releaseHeldInputs();
        }
        correctingEmptyTurn = false;
        turn = await nextTurn({
          previousInteractionId: turn.interactionId,
          ...(turn.calls.length === 0 ? { goal: currentGoal(), screenshot: screenshotPayload } : {}),
          promptMetadata: metadataForTurn({
            frame: basisFrame,
            cursorPosition,
            heldModifiers,
            recentCommands: recentConfirmedCommands,
            visualChanged,
            feedback,
            sawStaleInterruption: sawStaleThisTurn,
            partialTypedText: routine || work ? undefined : prefix ?? takePartialTypedText(),
            ...(consecutiveMemoryOnlyTurns >= 2
              ? { memoryLoopNudge: true }
              : {}),
          }),
          functionResults,
          abortSignal: signal,
        }, inspected);
      }

      if (routine) throw new Error("Routine stopped before completion.");
      log?.({ stage: "automation.limit", reason: "step_limit", step: maxSteps() });
      if (task && !failure) task.paused = task.submitted ? "uncertain" : "step_limit";
      const summary = `已达步数上限（${maxSteps()}），${progressSummary()}`;
      return {
        status: failure || !task && guiActionsExecuted === 0 ? "error" : "ok",
        summary,
        receipt: { kind: "paused", text: summary },
        stepsExecuted,
        skippedStaleCount,
      };
    } catch (error) {
      if (signal.aborted) {
        const timedOut = signal.reason === "preview_timeout";
        if (timing && (timedOut || signal.reason === "pointer_timeout")) timing.timedOut = true;
        return {
          status: timedOut ? "error" : "cancelled_by_user",
          summary: timedOut ? "Command timed out waiting for preview result." : "Desktop automation aborted.",
          stepsExecuted,
          skippedStaleCount,
        };
      }
      if (log) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        const reason = ["model_empty", "model_incomplete", "model_invalid_json", "model_invalid_tool", "model_request"]
          .find(value => value === code) ?? "execution";
        log({ stage: work ? "document.error" : "automation.error", reason });
      }
      if (task && inspecting && work?.pending?.kind === "write") task.paused = "document_check";
      return {
        status: "error",
        summary: error instanceof Error ? error.message : String(error),
        stepsExecuted,
        skippedStaleCount,
      };
    } finally {
      if (task?.pendingEffect && !task.completed && !signal.aborted) task.paused = "uncertain";
      if (task && !task.completed && (["pointer", "keyboard", "click", "pointer_timeout", "target_changed", "unverified_target"].includes(signal.reason) ||
          work && ["uncertain_effect", "stale_stream", "stale_observation", "display_changed"].includes(signal.reason) ||
          signal.reason === "uncertain_effect" && task.lastEdit ||
          signal.reason === "preview_rejected" && typing.partialTypedText)) {
        task.paused = task.submitted ? "uncertain" : "takeover";
      }
      params.signal?.removeEventListener("abort", onExternalAbort);
      recovery?.dispose();
      if (this.pointerRecovery === recovery) this.pointerRecovery = undefined;
      if (this.observation === abortController) this.observation = undefined;
      if (preview) {
        abortController.abort("unfinished_preview");
        await preview.result;
      }
      try {
        await releaseHeldInputs();
      } finally {
        if (trackWait) this.unsettledRuns--;
        if (finishHoldCleanup) {
          this.holdCleanup = undefined;
          finishHoldCleanup();
        }
      }
      if (this.activeAbortController === abortController) {
        this.routineTarget = undefined;
        this.streamGeneration = undefined;
        this.activeAbortController = null;
      }
    }
  }

  public async inspectReference(frame: RecordedFrame, reference: UserReference, request: Promise<CommandResultEnvelope>): Promise<CommandResultEnvelope> {
    // The reference read only covers the pointed control. Never cache it as the whole AX window.
    const local = new SemanticResolver();
    const result = await local.inspect(request);
    const { commandId, axSnapshot, userPoint } = result;
    const base = { type: "command.result", commandId } as const;
    const latest = this.getValidLatestFrame();
    const controls = latest && local.current(latest);
    if (result.status !== "ok" || latest?.frameId !== frame.frameId || !controls) {
      return { ...base, status: "skipped_stale" };
    }
    const selection = axSnapshot?.match(/(?:^|\n)(Selected text: ```\n[\s\S]+?\n```)$/u)?.[1];
    if (reference === "selection") {
      return selection ? { ...base, status: "ok", axSnapshot: selection }
        : { ...base, status: "skipped_stale", detail: "请重新选择要解释的内容" };
    }
    if (reference === "here" && (selection || axSnapshot === "[selection_present]")) {
      return { ...base, status: "skipped_stale", detail: "请说明是指选中的内容还是鼠标所指的位置" };
    }
    if (!userPoint) return { ...base, status: "skipped_stale", detail: "请指出具体的对象" };
    const hits = controls.controls.filter(({ bounds }) => bounds.x1 <= userPoint.x && userPoint.x <= bounds.x2 &&
      bounds.y1 <= userPoint.y && userPoint.y <= bounds.y2);
    const hit = hits.length === 1 && hits[0];
    return { ...base, status: "ok", userPoint,
      ...(hit && { axSnapshot: `${hit.role} ${JSON.stringify(hit.title)} @(${userPoint.x},${userPoint.y})` }) };
  }

  private async tryFastInspectSnapshot(
    basisFrame: RecordedFrame,
    outerSignal: AbortSignal,
    timeoutMs: number,
    localOnly = false,
    timing?: ExecutionTiming,
    reference?: UserReference,
  ): Promise<CommandResultEnvelope | undefined> {
    const inspectController = new AbortController();
    const onOuterAbort = (): void => inspectController.abort();
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => inspectController.abort(), timeoutMs);
    timer.unref?.();

    try {
      const record = timing?.command();
      const pending = this.callbacks.dispatchAndAwaitResult({
        onTiming: record && ((stage, status) => record(stage,
          stage === "effectUnknown" && inspectController.signal.aborted && !outerSignal.aborted ? "timeout" : status)),
        basisFrame,
        action: { kind: "inspect", ...(localOnly ? { localOnly: true } : {}), ...(reference && { includeUserReference: true }) },
        ...(reference && { intent: reference }),
        signal: inspectController.signal,
      });
      if (reference) return await this.inspectReference(basisFrame, reference, pending);
      const res = await this.ax.inspect(pending);
      if (res.status === "ok" && typeof res.axSnapshot === "string" && res.axSnapshot.length > 0) {
        return res;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }

  private getValidLatestFrame(): RecordedFrame | null {
    const latest = this.fence.latestFrame(this.afterAction);
    if (!latest) {
      return null;
    }
    const currentGen = this.fence.getCurrentDisplayGeneration();
    if (
      currentGen !== null &&
      latest.displayGeneration === currentGen &&
      latest.frameId >= this.fence.getMinimumValidFrameId()
    ) {
      return latest;
    }
    return null;
  }

  public async waitForValidFrame(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<RecordedFrame | null> {
    const existing = this.getValidLatestFrame();
    if (existing) {
      return existing;
    }
    if (signal.aborted) {
      return null;
    }

    return await new Promise<RecordedFrame | null>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.frameListeners.delete(onFrame);
        signal.removeEventListener("abort", onAbort);
      };

      const onFrame = (): void => {
        const valid = this.getValidLatestFrame();
        if (valid) {
          cleanup();
          resolve(valid);
        }
      };

      const onAbort = (): void => {
        cleanup();
        resolve(null);
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve(this.getValidLatestFrame());
      }, timeoutMs);
      timer.unref?.();

      this.frameListeners.add(onFrame);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async waitForDisplayGenerationFrame(
    minDisplayGeneration: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<RecordedFrame | null> {
    const existing = this.getValidLatestFrame();
    if (existing && existing.displayGeneration >= minDisplayGeneration) {
      return existing;
    }
    if (signal.aborted || timeoutMs <= 0) {
      return null;
    }

    return await new Promise<RecordedFrame | null>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.frameListeners.delete(onFrame);
        signal.removeEventListener("abort", onAbort);
      };

      const onFrame = (): void => {
        const valid = this.getValidLatestFrame();
        if (valid && valid.displayGeneration >= minDisplayGeneration) {
          cleanup();
          resolve(valid);
        }
      };

      const onAbort = (): void => {
        cleanup();
        resolve(null);
      };

      const timer = setTimeout(() => {
        cleanup();
        const valid = this.getValidLatestFrame();
        resolve(
          valid && valid.displayGeneration >= minDisplayGeneration ? valid : null,
        );
      }, timeoutMs);
      timer.unref?.();

      this.frameListeners.add(onFrame);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async waitForNewerValidFrame(
    previousFrameId: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<RecordedFrame | null> {
    const existing = this.getValidLatestFrame();
    if (existing && existing.frameId > previousFrameId) {
      return existing;
    }
    if (signal.aborted || timeoutMs <= 0) {
      return null;
    }

    return await new Promise<RecordedFrame | null>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.frameListeners.delete(onFrame);
        signal.removeEventListener("abort", onAbort);
      };

      const onFrame = (): void => {
        const valid = this.getValidLatestFrame();
        if (valid && valid.frameId > previousFrameId) {
          cleanup();
          resolve(valid);
        }
      };

      const onAbort = (): void => {
        cleanup();
        resolve(null);
      };

      const timer = setTimeout(() => {
        cleanup();
        const valid = this.getValidLatestFrame();
        resolve(valid && valid.frameId > previousFrameId ? valid : null);
      }, timeoutMs);
      timer.unref?.();

      this.frameListeners.add(onFrame);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

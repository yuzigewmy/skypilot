import crypto from "node:crypto";
import type { ToolPreview } from "./tool-stream-parser.js";
import { GoogleGenAI, type Interactions } from "@google/genai";
import { z } from "zod";
import { CausalFrameFence, type RecordedFrame } from "./frame-fence.js";
import { SemanticResolver } from "./ax-resolver.js";
import { launchMacApplication, launchMacUrl } from "./macos-open.js";
import {
  isSymbolicHotkey,
  isMutatingAction,
  NormalizedCoordinateSchema,
  NormalizedPointSchema,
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
import { CUA_INPUT_TOOLS } from "./openai-cua.js";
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
  isError?: boolean;
}

export interface CuaTurnRequest {
  goal?: string;
  promptMetadata?: string;
  previousInteractionId?: string;
  screenshot?: CuaScreenshot;
  functionResults?: CuaFunctionResult[];
  abortSignal?: AbortSignal;
  onStreamStart?: () => void;
  onToolPreview?: (preview: ToolPreview) => void;
}

export interface CuaTurnResponse {
  interactionId: string;
  calls: CuaFunctionCall[];
  outputText?: string;
}

export interface CuaModelAdapter {
  readonly modelName: string;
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

const DEFAULT_CUA_SYSTEM_INSTRUCTION = [
  "You are SkyPilot's macOS background GUI automation specialist powered by Gemini 4 Hydrogen.",
  "All screen coordinates use integer normalized 0..1000 space (0,0 top-left; 1000,1000 bottom-right).",
  "Use vfs_memory and manage_task to read or update persistent user preferences (preferences.md) and task notes (notes.md, task<N>/<slug>.md).",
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
  public readonly modelName: string;
  private readonly ai: Pick<GoogleGenAI, "interactions">;
  private environment: "desktop" | "browser";
  private readonly systemInstruction: string;

  public constructor(options: Gemini4HydrogenCuaAdapterOptions = {}) {
    this.modelName = options.modelName ?? "gemini-4-hydrogen";
    this.environment = options.environment ?? "desktop";
    this.systemInstruction = options.systemInstruction ?? DEFAULT_CUA_SYSTEM_INSTRUCTION;
    this.ai =
      options.client ??
      new GoogleGenAI({
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      });
  }

  public async nextTurn(request: CuaTurnRequest): Promise<CuaTurnResponse> {
    const input = this.buildInput(request);
    const reqOptions = request.abortSignal ? { signal: request.abortSignal } : undefined;

    let interaction: Interactions.Interaction;
    try {
      interaction = await this.ai.interactions.create(
        {
          model: this.modelName,
          system_instruction: this.systemInstruction,
          ...(request.previousInteractionId
            ? { previous_interaction_id: request.previousInteractionId }
            : {}),
          input,
          tools: [
            {
              type: "computer_use",
              environment: this.environment,
              enable_prompt_injection_detection: true,
              excluded_predefined_functions: excludedFunctionsForEnvironment(
                this.environment,
              ),
            },
            ...GEMINI_CUA_MEMORY_TOOLS,
            ...CUA_INPUT_TOOLS.map((tool) => ({ type: "function" as const, ...tool })),
          ],
        },
        reqOptions,
      );
    } catch (error) {
      // Graceful fallback to "browser" environment if the caller's API tier restricts "desktop".
      if (this.environment === "desktop" && isUnsupportedEnvironmentError(error)) {
        this.environment = "browser";
        interaction = await this.ai.interactions.create(
          {
            model: this.modelName,
            system_instruction: this.systemInstruction,
            ...(request.previousInteractionId
              ? { previous_interaction_id: request.previousInteractionId }
              : {}),
            input,
            tools: [
              {
                type: "computer_use",
                environment: "browser",
                enable_prompt_injection_detection: true,
                excluded_predefined_functions: excludedFunctionsForEnvironment(
                  "browser",
                ),
              },
              ...GEMINI_CUA_MEMORY_TOOLS,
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

const MODEL_REFUSAL = /^\s*(?:(?:i(?:['’]m| am) sorry[,!.\s]+)?i (?:cannot|can['’]t)\b|(?:很?抱歉|对不起)[，,！。\s]*我(?:无法|不能))/i;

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
        ...(actions.length === 0 ? { unsupportedReason: "Invalid " + name + " arguments" } : {}),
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
        actions: [{ kind: "inspect" }],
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

export function formatSkydivePromptMetadata(params: {
  frame: RecordedFrame;
  cursorPosition: NormalizedPoint | null;
  heldModifiers?: string[];
  recentCommands: string[];
  visualChanged?: boolean;
  sawStaleInterruption?: boolean;
  memoryLoopNudge?: boolean;
  initialAxSnapshot?: string;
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

  lines.push("Held modifiers: " + (params.heldModifiers?.join("+") || "none"));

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
      "Visual change since previous frame: minimal/unchanged — the target window or control may not have activated or the click missed slightly. Call inspect_active_window to read exact @(x,y) element coordinates or use a keyboard shortcut rather than blindly repeating the exact same click.",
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
  updatePreview?: (commandId: string, op: "delta" | "ready", action: DesktopAction, userConfirmed?: boolean) => void;
  dispatchAndAwaitResult: (params: {
    preview?: { id: string; timeout: () => void };
    basisFrame: RecordedFrame;
    action: DesktopAction;
    intent?: string;
    userConfirmed?: boolean;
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

export interface CuaRunOutcome extends Record<string, unknown> {
  status: "ok" | "skipped_stale" | "blocked_safety" | "cancelled_by_user" | "error";
  summary: string;
  stepsExecuted: number;
  skippedStaleCount: number;
}

export class CuaRunner {
  public readonly ax = new SemanticResolver();
  private readonly adapter: CuaModelAdapter;
  private readonly fence: CausalFrameFence;
  private readonly callbacks: DispatchActionCallbacks;
  private readonly taskStore?: TaskCheckpointStore;
  private readonly freshFrameTimeoutMs: number;
  private readonly postActionFrameWaitMs: number;
  private readonly confirmTimeoutMs: number;
  private readonly maxWaitMs: number;
  private readonly autoInspectOnStart: boolean;

  private activeAbortController: AbortController | null = null;
  private streamGeneration?: number;
  private partialTypedText?: string;
  private previewReceipt?: Promise<void>;
  private readonly frameListeners = new Set<(frame: RecordedFrame) => void>();

  public constructor(options: CuaRunnerOptions) {
    this.adapter = options.adapter;
    this.fence = options.fence;
    this.callbacks = options.callbacks;
    this.taskStore = options.taskStore;
    this.freshFrameTimeoutMs = options.freshFrameTimeoutMs ?? 3000;
    this.postActionFrameWaitMs = options.postActionFrameWaitMs ?? 650;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 10000;
    const cmdTimeout = options.commandTimeoutMs ?? 15000;
    this.maxWaitMs = Math.max(0, Math.min(10_000, cmdTimeout - 1000));
    this.autoInspectOnStart = options.autoInspectOnStart ?? false;
  }

  public async annotationBounds(description: string, signal: AbortSignal): Promise<NormalizedRect | undefined> {
    const frame = this.getValidLatestFrame();
    if (!frame) return;
    if (!this.ax.current(frame)) {
      await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
        basisFrame: frame, action: { kind: "inspect", localOnly: true }, signal,
      }));
    }
    const current = this.ax.current(this.getValidLatestFrame());
    if (current && !signal.aborted) return SemanticResolver.resolve(description, current.controls)?.bounds;
  }

  public notifyFrameRecorded(frame: RecordedFrame): void {
    if (this.streamGeneration !== undefined && frame.displayGeneration > this.streamGeneration) {
      this.activeAbortController?.abort("display_changed");
    }
    for (const listener of [...this.frameListeners]) {
      listener(frame);
    }
  }

  public notifyNack(nack: InputNackEnvelope): void {
    this.ax.invalidate();
    if (nack.scope === "escape" || this.streamGeneration !== undefined) {
      this.activeAbortController?.abort(nack.scope);
    }
  }

  public abortActive(reason: CuaAbortReason = "teardown"): void {
    this.activeAbortController?.abort(reason);
    this.activeAbortController = null;
  }

  public async run(params: {
    goal: string;
    maxSteps?: number;
    signal?: AbortSignal;
  }): Promise<CuaRunOutcome> {
    if (this.activeAbortController) {
      this.activeAbortController.abort("superseded" satisfies CuaAbortReason);
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.streamGeneration = undefined;
    const { signal } = abortController;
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

    const maxSteps = Math.max(1, Math.min(50, Math.round(params.maxSteps ?? 12)));
    let stepsExecuted = 0;
    let skippedStaleCount = 0;
    let heldFrame: RecordedFrame | undefined;
    let heldModifiers: string[] = [];
    const releaseHeldInputs = async (): Promise<void> => {
      if (!heldFrame) return;
      const result = await this.callbacks.dispatchAndAwaitResult({
        basisFrame: heldFrame,
        action: { kind: "release" },
        signal: new AbortController().signal,
      });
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
      const initialFrame = await this.waitForValidFrame(this.freshFrameTimeoutMs, signal);
      if (!initialFrame) {
        if (signal.aborted) {
          return {
            status: "cancelled_by_user",
            summary: "Desktop automation cancelled before initial frame.",
            stepsExecuted,
            skippedStaleCount,
          };
        }
        return {
          status: "error",
          summary: "No valid screen capture frame available to start desktop automation.",
          stepsExecuted,
          skippedStaleCount,
        };
      }
      let basisFrame: RecordedFrame = initialFrame;
      let cursorPosition: NormalizedPoint | null = null;
      const recentConfirmedCommands: string[] = [];
      let guiActionsExecuted = 0;
      let consecutiveMemoryOnlyTurns = 0;
      let consecutiveRefusals = 0;

      let initialAxSnapshot: string | undefined;
      if (this.autoInspectOnStart && !signal.aborted) {
        initialAxSnapshot = await this.tryFastInspectSnapshot(basisFrame, signal, 550);
      }

      let lastInjectedMemoryGeneration = this.taskStore
        ? this.taskStore.getGeneration()
        : -1;
      const bootstrapMemory = this.taskStore?.buildBootstrapMemoryContext();

      const nextTurn = async (request: CuaTurnRequest): Promise<CuaTurnResponse> => {
        const revision = this.fence.getLatestNackRevision();
        const turn = await this.adapter.nextTurn({
          ...request,
          onStreamStart: () => {
            if (signal.aborted) return;
            this.streamGeneration = basisFrame.displayGeneration;
            if (revision !== this.fence.getLatestNackRevision() ||
                basisFrame.displayGeneration !== this.fence.getCurrentDisplayGeneration()) {
              abortController.abort("stale_stream");
            }
          },
          onToolPreview: ({ op, action, intent }) => {
            if (signal.aborted || !this.callbacks.updatePreview) return;
            if (op === "begin") {
              if (preview || heldFrame || isHighRiskIntent(action, intent).highRisk ||
                  !this.fence.validateDispatch(basisFrame.frameId, basisFrame.displayGeneration, action).allowed) return;
              const id = `cmd_${crypto.randomUUID()}`;
              const result = this.callbacks.dispatchAndAwaitResult({
                preview: { id, timeout: () => abortController.abort("preview_timeout") },
                basisFrame, action, intent, signal,
              });
              preview = { id, result, action, intent, ready: false, text: "", sent: 0, deferred: false };
              this.previewReceipt = result.then(reply => {
                this.previewReceipt = undefined;
                if (reply.partialTypedText !== undefined) this.partialTypedText = reply.partialTypedText;
                if (!preview?.ready || reply.status === "skipped_stale") abortController.abort("preview_rejected");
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
        });
        if (!preview && !signal.aborted) this.streamGeneration = undefined;
        return turn;
      };
      let turn = await nextTurn({
        goal: params.goal,
        promptMetadata: formatSkydivePromptMetadata({
          frame: basisFrame,
          cursorPosition,
          recentCommands: recentConfirmedCommands,
          initialAxSnapshot,
          partialTypedText: this.takePartialTypedText(),
          ...(bootstrapMemory ? { memoryContext: bootstrapMemory } : {}),
        }),
        screenshot: {
          dataBase64: basisFrame.jpegBase64,
          mimeType: "image/jpeg",
        },
        abortSignal: signal,
      });

      for (let stepIdx = 0; stepIdx < maxSteps; stepIdx += 1) {
        if (signal.aborted) {
          return {
            status: "cancelled_by_user",
            summary: "Desktop automation cancelled.",
            stepsExecuted,
            skippedStaleCount,
          };
        }

        const refused = turn.calls.length === 0 && MODEL_REFUSAL.test(turn.outputText ?? "");
        consecutiveRefusals = refused ? consecutiveRefusals + 1 : 0;
        if (refused && (consecutiveRefusals === 3 || stepIdx + 1 >= maxSteps)) {
          return {
            status: "blocked_safety",
            summary: consecutiveRefusals === 3
              ? "Desktop automation stopped after 3 consecutive model refusals."
              : "The model refused the request and no automation steps remain.",
            stepsExecuted,
            skippedStaleCount,
          };
        }
        if (!refused && turn.calls.length === 0) {
          return {
            status: "ok",
            summary: turn.outputText ?? `Completed desktop automation for: ${params.goal}`,
            stepsExecuted,
            skippedStaleCount,
          };
        }

        const functionResults: CuaFunctionResult[] = [];
        let sawStaleThisTurn = false;
        let requiredNextDisplayGeneration: number | undefined;
        let allCallsSucceeded = true;
        let terminalDoneRequested = false;
        let performedMutatingGuiAction = false;
        let onlyMemoryCallsThisTurn = turn.calls.length > 0;
        let lastExecutedIntent: string | undefined;

        for (const call of turn.calls) {
          if (signal.aborted) {
            return {
              status: "cancelled_by_user",
              summary: "Desktop automation cancelled by user interruption.",
              stepsExecuted,
              skippedStaleCount,
            };
          }

          if ((sawStaleThisTurn || requiredNextDisplayGeneration !== undefined) && call.name !== "release") {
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

          if (call.name === "vfs_memory" || call.name === "manage_task") {
            const intent =
              typeof call.args.intent === "string" &&
              call.args.intent.trim().length > 0
                ? call.args.intent.trim()
                : undefined;
            if (!this.taskStore) {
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
              const out =
                call.name === "vfs_memory"
                  ? executeVfsMemoryToolCall(this.taskStore, call.args)
                  : executeManageTaskToolCall(this.taskStore, call.args);
              stepsExecuted += 1;
              lastExecutedIntent = intent ?? lastExecutedIntent;
              recentConfirmedCommands.push(
                `${call.name}(${String(call.args.action ?? "")}) [ok]`,
              );
              functionResults.push({
                callId: call.id,
                name: call.name,
                result: out,
              });
            } catch (err) {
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
            this.ax.invalidate();
            const appName =
              typeof call.args.appName === "string" ? call.args.appName.trim() : "";
            const url = typeof call.args.url === "string" ? call.args.url.trim() : "";
            const intent =
              typeof call.args.intent === "string" ? call.args.intent.trim() : undefined;
            try {
              if (url.length > 0) {
                await launchMacUrl(url, appName || undefined);
              } else if (appName.length > 0) {
                await launchMacApplication(appName);
              } else {
                throw new Error("Provide appName and/or url.");
              }
              await new Promise((r) => setTimeout(r, 450));
              stepsExecuted += 1;
              guiActionsExecuted += 1;
              performedMutatingGuiAction = true;
              lastExecutedIntent = intent ?? lastExecutedIntent;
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
          const mapped = mapCuaCallToDesktopActions(call.name, call.args, {
            maxWaitMs: this.maxWaitMs,
            axBounds: target ? await this.annotationBounds(target, signal) : undefined,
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

          const requiresModelSafetyAck =
            mapped.safetyDecision?.decision === "require_confirmation";
          let acknowledgedModelSafety = false;
          let userConfirmedCall = false;
          let callStatus: CommandResultEnvelope["status"] = "ok";
          let callDetail: string | undefined;
          let callAxSnapshot: string | undefined;
          let callNewDisplayGeneration: number | undefined;

          for (const action of mapped.actions) {
            if (action.kind === "inspect") {
              const inspectResult = await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
                basisFrame,
                action,
                intent: mapped.intent,
                signal,
              }));
              callStatus = inspectResult.status;
              callDetail = inspectResult.detail;
              callAxSnapshot = inspectResult.axSnapshot;
              if (inspectResult.status === "ok") {
                guiActionsExecuted += 1;
                recentConfirmedCommands.push("inspect_active_window() [ok]");
              }
              continue;
            }

            // 1. Validate CausalFrameFence BEFORE any confirm or mutating dispatch!
            const fenceCheck = this.fence.validateDispatch(
              basisFrame.frameId,
              basisFrame.displayGeneration,
              action,
            );
            if (!fenceCheck.allowed) {
              skippedStaleCount += 1;
              sawStaleThisTurn = true;
              callStatus = "skipped_stale";
              callDetail =
                "Frame invalidated by physical user input or display switch; skipping stale action.";
              break;
            }

            // 2. Evaluate per-step intent ONLY (never overall goal) + model safety_decision!
            const risk = isHighRiskIntent(action, mapped.intent);
            if ((requiresModelSafetyAck && !acknowledgedModelSafety) || risk.highRisk) {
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

              const decision = await this.callbacks.dispatchConfirmAndAwaitDecision({
                basisFrame,
                confirmId,
                point: confirmPoint,
                title: confirmTitle,
                timeoutMs: this.confirmTimeoutMs,
                signal,
              });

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
              const postConfirmFence = this.fence.validateDispatch(
                basisFrame.frameId,
                basisFrame.displayGeneration,
                action,
              );
              if (!postConfirmFence.allowed) {
                skippedStaleCount += 1;
                sawStaleThisTurn = true;
                callStatus = "skipped_stale";
                callDetail = "Frame invalidated while awaiting confirmation.";
                break;
              }
            }

            // 3. Dispatch validated action to macOS client
            let execResult: CommandResultEnvelope;
            if (preview) {
              preview.ready = true;
              this.callbacks.updatePreview!(preview.id, "ready", action, userConfirmedCall);
              execResult = await preview.result;
              preview = undefined;
              signal.throwIfAborted();
              this.streamGeneration = undefined;
            } else {
              execResult = await this.callbacks.dispatchAndAwaitResult({
                basisFrame,
                action,
                intent: mapped.intent,
                ...(userConfirmedCall ? { userConfirmed: true } : {}),
                signal,
              });
            }

            callStatus = execResult.status;
            callDetail = execResult.detail;

            if (execResult.status === "ok") {
              if (action.kind === "hold") {
                heldFrame = basisFrame;
                heldModifiers.push(...(action.keys ?? []).flatMap((key) => key.split("+"))
                  .map((key) => key.trim())
                  .filter((key) => /^(?:(?:left|right)?(?:meta|command|shift|control|option|alt)|[lr]?(?:cmd|shift)|super|ctrl|opt|[⌘⇧⌃⌥])$/i.test(key)));
              }
              if (action.kind === "release") {
                heldFrame = undefined;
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
                if (isMutatingAction(action) && action.kind !== "move") {
                  performedMutatingGuiAction = true;
                }
                recentConfirmedCommands.push(
                  `${summarizeExecutedAction(action, mapped.intent)} [ok]`,
                );
              }
            } else if (execResult.status === "skipped_stale") {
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

          if (callStatus === "ok") {
            lastExecutedIntent = mapped.intent ?? lastExecutedIntent;
            terminalDoneRequested =
              callNewDisplayGeneration === undefined && mapped.isTerminalDone === true;
          } else {
            allCallsSucceeded = false;
            terminalDoneRequested = false;
          }

          functionResults.push({
            callId: call.id,
            name: call.name,
            isError: callStatus === "error",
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

        if (refused || sawStaleThisTurn || requiredNextDisplayGeneration !== undefined) {
          await releaseHeldInputs();
        }

        if (onlyMemoryCallsThisTurn) {
          consecutiveMemoryOnlyTurns += 1;
          if (consecutiveMemoryOnlyTurns > 4) {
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
        if (
          !sawStaleThisTurn &&
          requiredNextDisplayGeneration === undefined &&
          guiActionsExecuted > 0 &&
          stepsExecuted > 0 &&
          allCallsSucceeded &&
          terminalDoneRequested
        ) {
          return {
            status: "ok",
            summary: lastExecutedIntent
              ? `Completed: ${lastExecutedIntent}`
              : `Completed desktop automation for: ${params.goal}`,
            stepsExecuted,
            skippedStaleCount,
          };
        }

        // Avoid wasting a post-action frame wait + unused extra LLM round-trip on the final allowed step.
        if (!sawStaleThisTurn && stepIdx + 1 >= maxSteps) {
          break;
        }

        const previousBasisBase64 = basisFrame.jpegBase64;
        let visualChanged: boolean | undefined;

        // Obtain the freshest post-action or post-NACK valid frame for the next turn
        let nextFrame: RecordedFrame | null = null;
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
            return {
              status: "skipped_stale",
              summary:
                "Skipped stale automation step after user input interruption; no fresh post-NACK frame arrived before timeout.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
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
            return {
              status: "error",
              summary: `Timed out waiting for peeked display frame (displayGeneration >= ${requiredNextDisplayGeneration}).`,
              stepsExecuted,
              skippedStaleCount,
            };
          }
          visualChanged = true;
        } else if (refused || onlyMemoryCallsThisTurn) {
          nextFrame =
            this.getValidLatestFrame() ??
            (await this.waitForValidFrame(this.freshFrameTimeoutMs, signal)) ??
            basisFrame;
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
            !hasMeaningfulFrameChange(previousBasisBase64, nextFrame.jpegBase64)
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
            return {
              status: "skipped_stale",
              summary: "No valid screen frame available after user interruption.",
              stepsExecuted,
              skippedStaleCount,
            };
          }
          if (performedMutatingGuiAction) {
            visualChanged = hasMeaningfulFrameChange(
              previousBasisBase64,
              nextFrame.jpegBase64,
            );
          }
        }

        basisFrame = nextFrame;
        const screenshotPayload: CuaScreenshot = {
          dataBase64: basisFrame.jpegBase64,
          mimeType: "image/jpeg",
        };
        for (const fr of functionResults) {
          fr.screenshot = screenshotPayload;
        }

        let refreshedMemoryContext: string | undefined;
        if (this.taskStore) {
          const currentMemGen = this.taskStore.getGeneration();
          if (currentMemGen !== lastInjectedMemoryGeneration) {
            lastInjectedMemoryGeneration = currentMemGen;
            refreshedMemoryContext = this.taskStore.buildBootstrapMemoryContext();
          }
        }

        if (heldFrame && heldFrame.displayGeneration !== basisFrame.displayGeneration) {
          await releaseHeldInputs();
        }
        turn = await nextTurn({
          previousInteractionId: turn.interactionId,
          ...(refused ? { goal: params.goal, screenshot: screenshotPayload } : {}),
          promptMetadata: formatSkydivePromptMetadata({
            frame: basisFrame,
            cursorPosition,
            heldModifiers,
            recentCommands: recentConfirmedCommands,
            visualChanged,
            sawStaleInterruption: sawStaleThisTurn,
            partialTypedText: this.takePartialTypedText(),
            ...(consecutiveMemoryOnlyTurns >= 2
              ? { memoryLoopNudge: true }
              : {}),
            ...(refreshedMemoryContext
              ? { memoryContext: refreshedMemoryContext }
              : {}),
          }),
          functionResults,
          abortSignal: signal,
        });
      }

      if (
        guiActionsExecuted === 0 &&
        (!turn.outputText || turn.outputText.trim().length === 0)
      ) {
        return {
          status: "error",
          summary: `Exhausted step limit (${maxSteps}) without executing any GUI actions for: ${params.goal}`,
          stepsExecuted,
          skippedStaleCount,
        };
      }

      return {
        status: "ok",
        summary:
          turn.outputText ??
          `Reached step limit (${maxSteps}) while automating: ${params.goal}`,
        stepsExecuted,
        skippedStaleCount,
      };
    } catch (error) {
      if (signal.aborted) {
        const timedOut = signal.reason === "preview_timeout";
        return {
          status: timedOut ? "error" : "cancelled_by_user",
          summary: timedOut ? "Command timed out waiting for preview result." : "Desktop automation aborted.",
          stepsExecuted,
          skippedStaleCount,
        };
      }
      return {
        status: "error",
        summary: error instanceof Error ? error.message : String(error),
        stepsExecuted,
        skippedStaleCount,
      };
    } finally {
      params.signal?.removeEventListener("abort", onExternalAbort);
      if (preview) {
        abortController.abort("unfinished_preview");
        await preview.result;
      }
      await releaseHeldInputs();
      if (this.activeAbortController === abortController) {
        this.streamGeneration = undefined;
        this.activeAbortController = null;
      }
    }
  }

  private takePartialTypedText(): string | undefined {
    const prefix = this.partialTypedText;
    this.partialTypedText = undefined;
    return prefix;
  }

  private async tryFastInspectSnapshot(
    basisFrame: RecordedFrame,
    outerSignal: AbortSignal,
    timeoutMs: number,
  ): Promise<string | undefined> {
    const inspectController = new AbortController();
    const onOuterAbort = (): void => inspectController.abort();
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => inspectController.abort(), timeoutMs);
    timer.unref?.();

    try {
      const res = await this.ax.inspect(this.callbacks.dispatchAndAwaitResult({
        basisFrame,
        action: { kind: "inspect" },
        signal: inspectController.signal,
      }));
      if (res.status === "ok" && typeof res.axSnapshot === "string" && res.axSnapshot.length > 0) {
        return res.axSnapshot;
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
    const latest = this.fence.latestFrame();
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

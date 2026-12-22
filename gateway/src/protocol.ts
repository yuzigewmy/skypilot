import { z } from "zod";

export const NormalizedCoordinateSchema = z.number().int().min(0).max(1000);

export const NormalizedPointSchema = z.object({
  x: NormalizedCoordinateSchema,
  y: NormalizedCoordinateSchema,
});
export type NormalizedPoint = z.infer<typeof NormalizedPointSchema>;

export const NormalizedRectSchema = z.object({
  x1: NormalizedCoordinateSchema,
  y1: NormalizedCoordinateSchema,
  x2: NormalizedCoordinateSchema,
  y2: NormalizedCoordinateSchema,
});
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const DisplayGeometrySchema = z.object({
  id: z.number().int().min(0).max(0xffffffff),
  originX: z.number().finite().default(0),
  originY: z.number().finite().default(0),
  widthPoints: z.number().finite().positive(),
  heightPoints: z.number().finite().positive(),
  scaleFactor: z.number().finite().positive(),
});
export type DisplayGeometry = z.infer<typeof DisplayGeometrySchema>;

export const DisplaySummarySchema = z.object({
  id: z.number().int().min(0).max(0xffffffff),
  originX: z.number().finite().default(0),
  originY: z.number().finite().default(0),
  widthPoints: z.number().finite().positive(),
  heightPoints: z.number().finite().positive(),
  scaleFactor: z.number().finite().positive().optional(),
  thumbnailRect: NormalizedRectSchema.optional(),
});
export type DisplaySummary = z.infer<typeof DisplaySummarySchema>;

export const CursorSpeedPresetSchema = z.enum(["deliberate", "balanced", "fast"]);
export type CursorSpeedPreset = z.infer<typeof CursorSpeedPresetSchema>;

export const MouseButtonSchema = z.enum(["left", "right", "middle"]);
export type MouseButton = z.infer<typeof MouseButtonSchema>;

export const InkToolSchema = z.enum(["pen", "highlighter", "eraser"]);
export type InkTool = z.infer<typeof InkToolSchema>;

export const ShapeKindSchema = z.enum([
  "circle",
  "box",
  "arrow",
  "line",
  "polyline",
]);
export type ShapeKind = z.infer<typeof ShapeKindSchema>;

export const InterruptionScopeSchema = z.enum([
  "pointer",
  "keyboard",
  "click",
  "escape",
]);
export type InterruptionScope = z.infer<typeof InterruptionScopeSchema>;

export const CommandResultStatusSchema = z.enum([
  "ok",
  "skipped_stale",
  "blocked_safety",
  "cancelled_by_user",
  "error",
]);
export type CommandResultStatus = z.infer<typeof CommandResultStatusSchema>;

export const CommandDispatchOpSchema = z.enum([
  "begin",
  "delta",
  "ready",
  "cancelled",
]);
export type CommandDispatchOp = z.infer<typeof CommandDispatchOpSchema>;

export const InteractionStatusSchema = z.enum(["IN_PROGRESS", "IDLE"]);
export type InteractionStatus = z.infer<typeof InteractionStatusSchema>;

export const MoveActionSchema = z.object({
  kind: z.literal("move"),
  point: NormalizedPointSchema,
  preset: CursorSpeedPresetSchema.optional(),
});

export const ClickActionSchema = z.object({
  kind: z.literal("click"),
  point: NormalizedPointSchema,
  button: MouseButtonSchema.optional(),
  clickCount: z.number().int().min(1).max(3).optional(),
});

export const DoubleClickActionSchema = z.object({
  kind: z.literal("double_click"),
  point: NormalizedPointSchema,
});

export const RightClickActionSchema = z.object({
  kind: z.literal("right_click"),
  point: NormalizedPointSchema,
});

export const DragActionSchema = z.object({
  kind: z.literal("drag"),
  from: NormalizedPointSchema,
  to: NormalizedPointSchema,
  waypoints: z.array(NormalizedPointSchema).optional(),
});

export const ScrollActionSchema = z.object({
  kind: z.literal("scroll"),
  point: NormalizedPointSchema,
  deltaX: z.number().int().safe(),
  deltaY: z.number().int().safe(),
});

export const TypeActionSchema = z.object({
  kind: z.literal("type"),
  point: NormalizedPointSchema.optional(),
  text: z.string(),
  pressEnter: z.boolean().optional(),
  clearFirst: z.boolean().optional(),
});

// Keep in step with KeyCodeMapper.expandSymbolicHotKeyName on macOS.
const SYMBOLIC_HOTKEY_NAMES = new Set([
  "spotlight", "spotlightwindow", "finderspotlight", "missioncontrol", "applicationwindows",
  "appexpose", "showdesktop", "focusmenubar", "focusdock", "focusnextwindow", "nextwindow",
  "spaceleft", "spaceright", "switchapp", "nextapp", "characterviewer", "emoji", "lookupword",
]);

export function isSymbolicHotkey(key: string): boolean {
  return SYMBOLIC_HOTKEY_NAMES.has(key.toLowerCase().replace(/[\s_-]/g, ""));
}

export const HotkeyActionSchema = z.object({
  kind: z.literal("hotkey"),
  keys: z.array(z.string()).min(1),
});

export const HoldActionSchema = z.object({
  kind: z.literal("hold"),
  point: NormalizedPointSchema,
  button: MouseButtonSchema.optional(),
  keys: z.array(z.string().min(1)).optional(),
});

export const ReleaseActionSchema = z.object({
  kind: z.literal("release"),
});

export const AngleActionSchema = z.object({
  kind: z.literal("angle"),
  degrees: z.number().finite().min(-360).max(360),
});

export const WaitActionSchema = z.object({
  kind: z.literal("wait"),
  milliseconds: z.number().int().safe().nonnegative(),
});

export const InspectActionSchema = z.object({
  kind: z.literal("inspect"),
});

export const ConfirmActionSchema = z.object({
  kind: z.literal("confirm"),
  confirmId: z.string().min(1),
  point: NormalizedPointSchema,
  title: z.string(),
  timeoutMs: z.number().int().safe().positive(),
});

export const InkActionSchema = z.object({
  kind: z.literal("ink"),
  id: z.string().optional(),
  tool: InkToolSchema,
  points: z.array(NormalizedPointSchema).min(1),
  colorHex: z.string().optional(),
  lineWidth: z.number().finite().positive().optional(),
});

export const ShapeActionSchema = z.object({
  kind: z.literal("shape"),
  id: z.string().optional(),
  shape: ShapeKindSchema,
  rect: NormalizedRectSchema.optional(),
  points: z.array(NormalizedPointSchema).min(2).optional(),
  colorHex: z.string().optional(),
  fillHex: z.string().optional(),
  lineWidth: z.number().finite().positive().optional(),
});

export const PlatterActionSchema = z.object({
  kind: z.literal("platter"),
  id: z.string().optional(),
  rect: NormalizedRectSchema,
  title: z.string(),
  body: z.string(),
  tintHex: z.string().optional(),
  cornerRadius: z.number().finite().nonnegative().optional(),
});

export const LabelActionSchema = z.object({
  kind: z.literal("label"),
  id: z.string().optional(),
  point: NormalizedPointSchema,
  text: z.string(),
  style: z.string().optional(),
  colorHex: z.string().optional(),
  emphasized: z.boolean().optional(),
});

export const ClearAnnotationsActionSchema = z.object({
  kind: z.literal("clear_annotations"),
  targetId: z.string().optional(),
});

export const DesktopActionSchema = z
  .discriminatedUnion("kind", [
    MoveActionSchema,
    ClickActionSchema,
    DoubleClickActionSchema,
    RightClickActionSchema,
    DragActionSchema,
    ScrollActionSchema,
    TypeActionSchema,
    HotkeyActionSchema,
    HoldActionSchema,
    ReleaseActionSchema,
    AngleActionSchema,
    WaitActionSchema,
    InspectActionSchema,
    ConfirmActionSchema,
    InkActionSchema,
    ShapeActionSchema,
    PlatterActionSchema,
    LabelActionSchema,
    ClearAnnotationsActionSchema,
  ])
  .superRefine((action, ctx) => {
    if ((action.kind === "hold" || (action.kind === "hotkey" && action.keys.length > 1)) &&
        action.keys?.some(isSymbolicHotkey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Use a symbolic hotkey on its own" });
    }
    if (action.kind === "hold" && !action.button && !action.keys?.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "hold requires a button or keys" });
    }
    if (action.kind !== "shape") {
      return;
    }
    if (action.shape === "polyline") {
      if (action.points === undefined && action.rect === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["points"],
          message: 'polyline shape requires either "points" (>= 2) or "rect"',
        });
      }
    } else if (action.rect === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rect"],
        message: `${action.shape} shape requires "rect"`,
      });
    }
  });
export type DesktopAction = z.infer<typeof DesktopActionSchema>;

export const SessionStartEnvelopeSchema = z.object({
  type: z.literal("session.start"),
  sessionId: z.string().min(1),
  display: DisplayGeometrySchema,
  customInstructions: z.string().optional(),
  voiceName: z.string().optional(),
});
export type SessionStartEnvelope = z.infer<typeof SessionStartEnvelopeSchema>;

export const MediaAudioEnvelopeSchema = z.object({
  type: z.literal("media.audio"),
  pcm16Base64: z.string().min(1),
  sampleRate: z.literal(16000),
});
export type MediaAudioEnvelope = z.infer<typeof MediaAudioEnvelopeSchema>;

export const MediaAudioEndEnvelopeSchema = z.object({
  type: z.literal("media.audio_end"),
});
export type MediaAudioEndEnvelope = z.infer<typeof MediaAudioEndEnvelopeSchema>;

export const MediaFrameEnvelopeSchema = z.object({
  type: z.literal("media.frame"),
  frameId: z.number().int().safe().positive(),
  captureNtpMs: z.number().int().safe().nonnegative(),
  displayGeneration: z.number().int().safe().positive(),
  widthPx: z.number().int().safe().positive(),
  heightPx: z.number().int().safe().positive(),
  jpegBase64: z.string().min(1),
  displays: z.array(DisplaySummarySchema).optional(),
  activeDisplayId: z.number().int().min(0).max(0xffffffff).optional(),
  mouseDisplayId: z.number().int().min(0).max(0xffffffff).optional(),
  isPeekingDisplay: z.boolean().optional(),
});
export type MediaFrameEnvelope = z.infer<typeof MediaFrameEnvelopeSchema>;

export const InputTextEnvelopeSchema = z.object({
  type: z.literal("input.text"),
  text: z.string().min(1).max(8192),
});
export type InputTextEnvelope = z.infer<typeof InputTextEnvelopeSchema>;

export const InputNackEnvelopeSchema = z.object({
  type: z.literal("input.nack"),
  revision: z.number().int().safe().positive(),
  scope: InterruptionScopeSchema,
  observedAtNtpMs: z.number().int().safe().nonnegative(),
  latestValidFrameId: z.number().int().safe().nonnegative(),
});
export type InputNackEnvelope = z.infer<typeof InputNackEnvelopeSchema>;

export const CommandResultEnvelopeSchema = z.object({
  type: z.literal("command.result"),
  commandId: z.string().min(1),
  status: CommandResultStatusSchema,
  detail: z.string().optional(),
  axSnapshot: z.string().optional(),
  newDisplayGeneration: z.number().int().safe().positive().optional(),
});
export type CommandResultEnvelope = z.infer<typeof CommandResultEnvelopeSchema>;

export const ConfirmDecisionEnvelopeSchema = z.object({
  type: z.literal("confirm.decision"),
  confirmId: z.string().min(1),
  approved: z.boolean(),
});
export type ConfirmDecisionEnvelope = z.infer<typeof ConfirmDecisionEnvelopeSchema>;

export const ClientEnvelopeSchema = z.discriminatedUnion("type", [
  SessionStartEnvelopeSchema,
  MediaAudioEnvelopeSchema,
  MediaAudioEndEnvelopeSchema,
  MediaFrameEnvelopeSchema,
  InputTextEnvelopeSchema,
  InputNackEnvelopeSchema,
  CommandResultEnvelopeSchema,
  ConfirmDecisionEnvelopeSchema,
]);
export type ClientEnvelope = z.infer<typeof ClientEnvelopeSchema>;

export const SessionReadyEnvelopeSchema = z.object({
  type: z.literal("session.ready"),
  sessionId: z.string().min(1),
  modelLive: z.string().min(1),
  modelCua: z.string().min(1),
});
export type SessionReadyEnvelope = z.infer<typeof SessionReadyEnvelopeSchema>;

export const VoiceAudioEnvelopeSchema = z.object({
  type: z.literal("voice.audio"),
  pcm24Base64: z.string().min(1),
});
export type VoiceAudioEnvelope = z.infer<typeof VoiceAudioEnvelopeSchema>;

export const VoiceTranscriptEnvelopeSchema = z.object({
  type: z.literal("voice.transcript"),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  final: z.boolean(),
});
export type VoiceTranscriptEnvelope = z.infer<typeof VoiceTranscriptEnvelopeSchema>;

export const VoiceInterruptedEnvelopeSchema = z.object({
  type: z.literal("voice.interrupted"),
});
export type VoiceInterruptedEnvelope = z.infer<typeof VoiceInterruptedEnvelopeSchema>;

export const SessionStatusEnvelopeSchema = z.object({
  type: z.literal("session.status"),
  interactionStatus: InteractionStatusSchema,
  activeTask: z.string().optional(),
});
export type SessionStatusEnvelope = z.infer<typeof SessionStatusEnvelopeSchema>;

export const CommandDispatchSchema = z.object({
  type: z.literal("command.dispatch"),
  commandId: z.string().min(1),
  basisFrameId: z.number().int().safe().nonnegative(),
  basisCaptureNtpMs: z.number().int().safe().nonnegative(),
  displayGeneration: z.number().int().safe().nonnegative(),
  op: CommandDispatchOpSchema,
  intent: z.string().optional(),
  userConfirmed: z.boolean().optional(),
  action: DesktopActionSchema,
});
export type CommandDispatch = z.infer<typeof CommandDispatchSchema>;

export const SessionErrorEnvelopeSchema = z.object({
  type: z.literal("session.error"),
  code: z.string().min(1),
  message: z.string(),
});
export type SessionErrorEnvelope = z.infer<typeof SessionErrorEnvelopeSchema>;

export const ServerEnvelopeSchema = z.discriminatedUnion("type", [
  SessionReadyEnvelopeSchema,
  VoiceAudioEnvelopeSchema,
  VoiceTranscriptEnvelopeSchema,
  VoiceInterruptedEnvelopeSchema,
  SessionStatusEnvelopeSchema,
  CommandDispatchSchema,
  SessionErrorEnvelopeSchema,
]);
export type ServerEnvelope = z.infer<typeof ServerEnvelopeSchema>;

export type ActionFenceCategory = "exempt" | "annotation" | "mutating";

export function getActionFenceCategory(action: DesktopAction): ActionFenceCategory {
  switch (action.kind) {
    case "clear_annotations":
    case "inspect":
    case "wait":
    case "release":
      return "exempt";
    case "ink":
    case "shape":
    case "platter":
    case "label":
    case "angle":
      return "annotation";
    case "move":
    case "click":
    case "double_click":
    case "right_click":
    case "drag":
    case "scroll":
    case "type":
    case "hotkey":
    case "hold":
    case "confirm":
      return "mutating";
    default: {
      const exhaustiveCheck: never = action;
      throw new Error(`Unhandled DesktopAction: ${JSON.stringify(exhaustiveCheck)}`);
    }
  }
}

export function isMutatingAction(action: DesktopAction): boolean {
  return getActionFenceCategory(action) === "mutating";
}

export function isVisualAnnotationAction(action: DesktopAction): boolean {
  return getActionFenceCategory(action) === "annotation";
}

export function isFenceExemptAction(action: DesktopAction): boolean {
  return getActionFenceCategory(action) === "exempt";
}

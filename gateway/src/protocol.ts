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

export const InkToolSchema = z.enum([
  "pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "highlighter", "eraser", "selection", "bg", "text1",
]);
export type InkTool = z.infer<typeof InkToolSchema>;

export const ShapeKindSchema = z.enum([
  "circle",
  "box",
  "arrow",
  "line",
  "polyline",
  "rect",
  "fill",
  "arc",
  "spotlight",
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
  requiredBrowserBundleId: z.string().min(1).optional(),
});

export const AuthorizeOpenActionSchema = z.object({
  kind: z.literal("authorize_open"),
  appName: z.string().min(1).max(80),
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
  localOnly: z.literal(true).optional(),
  includeUserReference: z.literal(true).optional(),
  point: NormalizedPointSchema.optional(),
});

export const ConfirmActionSchema = z.object({
  kind: z.literal("confirm"),
  confirmId: z.string().min(1),
  point: NormalizedPointSchema,
  title: z.string(),
  timeoutMs: z.number().int().safe().positive(),
});

export const LABEL_STYLES = [
  "largeTitle", "title1", "title2", "title3", "headline", "body",
  "callout", "subheadline", "footnote", "caption1", "caption2",
];
const canvasId = z.string().min(1);
const drawing = { id: z.string().optional(), canvasId: canvasId.optional() };
const area = NormalizedRectSchema.refine(
  r => r.x1 < r.x2 && r.y1 < r.y2, "Use nonempty top-left to bottom-right corners.",
);
export const CanvasActionSchema = z.object({
  kind: z.literal("canvas"),
  action: z.enum(["open", "close", "clear", "focus"]),
  canvasId,
  title: z.string().optional(),
  rect: area.optional(),
});
export const CanvasListActionSchema = z.object({ kind: z.literal("canvas_list") });

export const InkActionSchema = z.object({
  kind: z.literal("ink"),
  ...drawing,
  tool: InkToolSchema,
  points: z.array(NormalizedPointSchema),
  op: z.enum(["begin", "delta", "ready", "move", "down", "lift", "on", "off"]).optional(),
  speed: z.number().min(1).max(10000).optional(),
  text: z.string().optional(),
  selectionEdit: z.enum(["copy", "cut", "paste"]).optional(),
  pasteAt: NormalizedPointSchema.optional(),
  colorHex: z.string().optional(),
  lineWidth: z.number().finite().positive().optional(),
});

export const ShapeActionSchema = z.object({
  kind: z.literal("shape"),
  ...drawing,
  shape: ShapeKindSchema,
  center: NormalizedPointSchema.optional(),
  radius: z.number().int().positive().max(1000).optional(),
  startAngleDeg: z.number().finite().optional(),
  endAngleDeg: z.number().finite().optional(),
  windowTarget: z.literal("frontmost").optional(),
  dimOpacity: z.number().min(0).max(1).optional(),
  rect: NormalizedRectSchema.optional(),
  points: z.array(NormalizedPointSchema).min(2).optional(),
  colorHex: z.string().optional(),
  fillHex: z.string().optional(),
  lineWidth: z.number().finite().positive().optional(),
});

export const PlatterActionSchema = z.object({
  kind: z.literal("platter"),
  ...drawing,
  rect: NormalizedRectSchema,
  title: z.string(),
  body: z.string(),
  tintHex: z.string().optional(),
  cornerRadius: z.number().finite().nonnegative().optional(),
});

export const LabelActionSchema = z.object({
  kind: z.literal("label"),
  ...drawing,
  point: NormalizedPointSchema,
  text: z.string(),
  style: z.string().transform(style =>
    LABEL_STYLES.find(s => s.toLowerCase() === style.toLowerCase()) ?? style
  ).optional(),
  backgroundHex: z.string().optional(),
  colorHex: z.string().optional(),
  emphasized: z.boolean().optional(),
});

export const ClearAnnotationsActionSchema = z.object({
  kind: z.literal("clear_annotations"),
  canvasId: canvasId.optional(),
  targetId: z.string().optional(),
});

const ActionFields = z
  .discriminatedUnion("kind", [
    MoveActionSchema,
    ClickActionSchema,
    DoubleClickActionSchema,
    RightClickActionSchema,
    DragActionSchema,
    ScrollActionSchema,
    TypeActionSchema,
    HotkeyActionSchema,
    AuthorizeOpenActionSchema,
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
    CanvasActionSchema,
    CanvasListActionSchema,
  ]);

function validateAction(action: z.infer<typeof ActionFields>, ctx: z.RefinementCtx, op?: CommandDispatchOp): void {
  const invalid = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if ((action.kind === "hold" || (action.kind === "hotkey" && action.keys.length > 1)) &&
      action.keys?.some(isSymbolicHotkey)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Use a symbolic hotkey on its own" });
  }
  if (action.kind === "hold" && !action.button && !action.keys?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "hold requires a button or keys" });
  }
  if (action.kind === "ink") {
    const background = action.op === "on" || action.op === "off";
    const marker = background || action.op === "move" || action.op === "down" || action.op === "lift";
    if (marker && action.tool !== "bg") invalid("Only bg accepts move, down, lift, on and off.");
    if (background && (action.points.length || action.speed || action.lineWidth || (action.op === "off" && action.colorHex))) {
      invalid("Use bg on with optional color or bg off without arguments.");
    }
    if (action.selectionEdit && (action.tool !== "selection" || action.points.length || action.op)) {
      invalid("Use selection copy, cut or paste without drawing points.");
    }
    if (action.pasteAt && action.selectionEdit !== "paste") invalid("Only selection paste accepts pasteAt.");
    if (action.tool === "selection" && (action.colorHex !== undefined || action.speed || action.lineWidth)) {
      invalid("Selection does not accept color, size or speed.");
    }
    if (action.tool === "text1") {
      if (action.points.length !== 1 || !action.text || action.speed) invalid("Use text1 with one point and text.");
    } else if (action.text !== undefined) invalid("Only text1 accepts text.");
    if (!action.points.length && op !== "begin" && op !== "cancelled" && action.op !== "begin" && !action.selectionEdit &&
        !background && action.op !== "lift" && action.op !== "down") {
      invalid("Supply at least one drawing point.");
    }
  }
  if (action.kind !== "shape") return;
  if (action.shape === "arc") {
    if (!action.center || !action.radius || action.startAngleDeg === undefined || action.endAngleDeg === undefined) {
      invalid("Arc requires center, radius, startAngleDeg and endAngleDeg.");
    }
  } else if (action.shape === "spotlight") {
    if (action.rect ? !area.safeParse(action.rect).success || action.windowTarget : !action.windowTarget) {
      invalid("Use a nonempty spotlight rectangle or windowTarget frontmost.");
    }
  } else if (action.shape === "rect" || action.shape === "fill") {
    const [a, b] = action.points ?? [];
    if (action.rect ? !area.safeParse(action.rect).success :
        !a || !b || action.points?.length !== 2 || a.x >= b.x || a.y >= b.y) {
      invalid("Specify a nonempty rect or two top-left to bottom-right points.");
    }
  } else if (action.shape === "polyline") {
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
}

export const DesktopActionSchema = ActionFields.superRefine(validateAction);
export type DesktopAction = z.infer<typeof DesktopActionSchema>;

export const SessionStartEnvelopeSchema = z.object({
  type: z.literal("session.start"),
  sessionId: z.string().min(1),
  display: DisplayGeometrySchema,
  customInstructions: z.string().optional(),
  voiceName: z.string().optional(),
  singleWindow: z.boolean().optional(),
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

const playbackId = z.string().min(1).max(256);
export const MediaPlayedEnvelopeSchema = z.object({
  type: z.literal("media.played"),
  playbackId,
});

export const MediaFrameEnvelopeSchema = z.object({
  type: z.literal("media.frame"),
  frameId: z.number().int().safe().positive(),
  captureNtpMs: z.number().int().safe().nonnegative(),
  sentAtNtpMs: z.number().int().safe().nonnegative().optional(),
  displayGeneration: z.number().int().safe().positive(),
  widthPx: z.number().int().safe().positive(),
  heightPx: z.number().int().safe().positive(),
  jpegBase64: z.string().min(1),
  changedRect: area.optional(),
  busyAnimation: z.boolean().optional(),
  frontmostBundleId: z.string().min(1).optional(),
  activeBrowser: z.string().min(1).optional(),
  supportsApplicationOpened: z.boolean().optional(),
  displays: z.array(DisplaySummarySchema).optional(),
  activeDisplayId: z.number().int().min(0).max(0xffffffff).optional(),
  mouseDisplayId: z.number().int().min(0).max(0xffffffff).optional(),
  isPeekingDisplay: z.boolean().optional(),
});
export type MediaFrameEnvelope = z.infer<typeof MediaFrameEnvelopeSchema>;

export const InputTextEnvelopeSchema = z.object({
  type: z.literal("input.text"),
  inputId: z.string().uuid().optional(),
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

const AXControlsSchema = z.object({
  frameId: MediaFrameEnvelopeSchema.shape.frameId,
  displayGeneration: MediaFrameEnvelopeSchema.shape.displayGeneration,
  activeDisplayId: DisplayGeometrySchema.shape.id,
  lineageId: z.string().min(1),
  bundleId: z.string().min(1).optional(),
  controls: z.array(z.object({
    role: z.string().min(1),
    title: z.string().min(1),
    enabled: z.boolean(),
    bounds: area,
  })),
});
export type AXControls = z.infer<typeof AXControlsSchema>;
export type AXControl = AXControls["controls"][number];

export const CommandResultEnvelopeSchema = z.object({
  type: z.literal("command.result"),
  commandId: z.string().min(1),
  status: CommandResultStatusSchema,
  detail: z.string().optional(),
  actionCompletedAtNtpMs: z.number().int().safe().nonnegative().optional(),
  reticleJpegBase64: z.string().min(1).optional(),
  axSnapshot: z.string().optional(),
  axControls: AXControlsSchema.optional(),
  document: z.object({
    ref: z.string().min(1),
    bodyFocused: z.boolean(),
    empty: z.boolean().optional(),
    writeMatch: z.enum(["full", "prefix", "mismatch"]).optional(),
    prefixLength: z.number().int().positive().optional(),
  }).optional(),
  userPoint: NormalizedPointSchema.optional(),
  partialTypedText: z.string().optional(),
  newDisplayGeneration: z.number().int().safe().positive().optional(),
});
export type CommandResultEnvelope = z.infer<typeof CommandResultEnvelopeSchema>;

export const ConfirmDecisionEnvelopeSchema = z.object({
  type: z.literal("confirm.decision"),
  confirmId: z.string().min(1),
  approved: z.boolean(),
});
export type ConfirmDecisionEnvelope = z.infer<typeof ConfirmDecisionEnvelopeSchema>;

const taskNumber = z.number().int().safe().nonnegative();
export const TaskActivitySchema = z.enum(["open", "search", "edit", "organize", "read", "submit", "other"]);
export const TaskViewSchema = z.object({
  inputId: z.string().uuid().optional(),
  runId: taskNumber, taskId: taskNumber.optional(), revision: taskNumber,
  phase: z.enum(["accepted", "thinking", "acting", "checking", "waiting", "paused", "done", "failed", "stopped"]),
  activity: TaskActivitySchema,
  verified: taskNumber.optional(), total: taskNumber.optional(),
  reason: z.enum(["external", "loading", "model", "takeover", "uncertain", "missing_target", "stalled", "active_time",
    "step_limit", "goal_check", "document_check", "offline", "user"]).optional(),
});
export type TaskView = z.infer<typeof TaskViewSchema>;

export const PendingTaskSchema = z.object({
  taskId: taskNumber, activity: TaskActivitySchema, state: z.enum(["queued", "paused"]),
  verified: taskNumber.optional(), total: taskNumber.optional(), afterTaskId: taskNumber.optional(),
});
export type PendingTask = z.infer<typeof PendingTaskSchema>;

export const TaskControlSchema = z.object({
  type: z.literal("task.control"),
  action: z.enum(["pause", "resume", "dismiss"]),
  taskId: taskNumber.optional(), runId: taskNumber.optional(),
});
export type TaskControl = z.infer<typeof TaskControlSchema>;

const MemoryControlSchema = z.object({
  type: z.literal("memory.control"),
  action: z.enum(["list", "clearCompleted", "deleteNote"]),
  path: z.string().min(1).optional(),
}).strict();

const MemoryResultSchema = z.object({
  type: z.literal("memory.result"),
  deleted: taskNumber,
  notes: z.array(z.string()),
}).strict();

export const ClientEnvelopeSchema = z.discriminatedUnion("type", [
  SessionStartEnvelopeSchema,
  MediaAudioEnvelopeSchema,
  MediaAudioEndEnvelopeSchema,
  MediaPlayedEnvelopeSchema,
  MediaFrameEnvelopeSchema,
  InputTextEnvelopeSchema,
  TaskControlSchema,
  MemoryControlSchema,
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
  features: z.array(z.enum(["task-control", "task-list", "memory-control"])).optional(),
});
export type SessionReadyEnvelope = z.infer<typeof SessionReadyEnvelopeSchema>;

export const VoiceAudioEnvelopeSchema = z.object({
  type: z.literal("voice.audio"),
  pcm24Base64: z.string().min(1),
  playbackId: playbackId.optional(),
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
  task: TaskViewSchema.optional(),
  pendingTasks: z.array(PendingTaskSchema).optional(),
  inputId: z.string().uuid().optional(),
  receipt: z.object({
    kind: z.enum(["success", "info", "paused", "error"]),
    text: z.string(),
    commandId: z.string().optional(),
  }).optional(),
});
export type SessionStatusEnvelope = z.infer<typeof SessionStatusEnvelopeSchema>;

export const ApplicationOpenedEnvelopeSchema = z.union([
  z.object({ type: z.literal("application.opened"), appName: AuthorizeOpenActionSchema.shape.appName }).strict(),
  z.object({ type: z.literal("application.opened"), urlScheme: z.enum(["http", "https"]) }).strict(),
]);
export type ApplicationOpenedEnvelope = z.infer<typeof ApplicationOpenedEnvelopeSchema>;

export const CommandDispatchSchema = z.object({
  type: z.literal("command.dispatch"),
  commandId: z.string().min(1),
  basisFrameId: z.number().int().safe().nonnegative(),
  basisCaptureNtpMs: z.number().int().safe().nonnegative(),
  displayGeneration: z.number().int().safe().nonnegative(),
  op: CommandDispatchOpSchema,
  intent: z.string().optional(),
  userConfirmed: z.boolean().optional(),
  requiredBundleId: z.string().min(1).optional(),
  targetMode: z.enum(["focused", "documentNavigation"]).optional(),
  documentCheck: z.object({
    expectedRef: z.string().min(1).optional(),
    writeCommandId: z.string().min(1).optional(),
  }).optional(),
  action: ActionFields,
}).superRefine((dispatch, ctx) => validateAction(dispatch.action, ctx, dispatch.op));
export type CommandDispatch = z.infer<typeof CommandDispatchSchema>;

export const SessionErrorEnvelopeSchema = z.object({
  type: z.literal("session.error"),
  inputId: z.string().uuid().optional(),
  code: z.string().min(1),
  message: z.string(),
});
export type SessionErrorEnvelope = z.infer<typeof SessionErrorEnvelopeSchema>;

export const ServerEnvelopeSchema = z.union([
  SessionReadyEnvelopeSchema,
  VoiceAudioEnvelopeSchema,
  VoiceTranscriptEnvelopeSchema,
  VoiceInterruptedEnvelopeSchema,
  SessionStatusEnvelopeSchema,
  MemoryResultSchema,
  ApplicationOpenedEnvelopeSchema,
  CommandDispatchSchema,
  SessionErrorEnvelopeSchema,
]);
export type ServerEnvelope = z.infer<typeof ServerEnvelopeSchema>;

export type ActionFenceCategory = "exempt" | "annotation" | "mutating";

export function getActionFenceCategory(action: DesktopAction): ActionFenceCategory {
  switch (action.kind) {
    case "canvas_list":
    case "clear_annotations":
    case "inspect":
    case "wait":
    case "release":
      return "exempt";
    case "canvas":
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
    case "authorize_open":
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

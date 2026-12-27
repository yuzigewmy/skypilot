import {
  Behavior,
  Type,
  type FunctionDeclaration,
  type Schema,
} from "@google/genai";
import {
  CanvasActionSchema,
  DesktopActionSchema,
  InkToolSchema,
  LABEL_STYLES,
  NormalizedPointSchema,
  NormalizedRectSchema,
  ShapeKindSchema,
  type DesktopAction,
  type NormalizedPoint,
  type NormalizedRect,
  type ShapeKind,
} from "./protocol.js";

const NORMALIZED_POINT_SCHEMA: Schema = {
  type: Type.OBJECT,
  description: "Normalized 0..1000 integer screen coordinate relative to active captured display.",
  properties: {
    x: {
      type: Type.INTEGER,
      description: "Horizontal coordinate from 0 (left) to 1000 (right).",
    },
    y: {
      type: Type.INTEGER,
      description: "Vertical coordinate from 0 (top) to 1000 (bottom).",
    },
  },
  required: ["x", "y"],
};

const NORMALIZED_RECT_SCHEMA: Schema = {
  type: Type.OBJECT,
  description: "Normalized 0..1000 integer bounding rectangle {x1, y1, x2, y2}.",
  properties: {
    x1: { type: Type.INTEGER, description: "Start/left X coordinate (0..1000)." },
    y1: { type: Type.INTEGER, description: "Start/top Y coordinate (0..1000)." },
    x2: { type: Type.INTEGER, description: "End/right X coordinate (0..1000)." },
    y2: { type: Type.INTEGER, description: "End/bottom Y coordinate (0..1000)." },
  },
  required: ["x1", "y1", "x2", "y2"],
};

const CANVAS_ID: Schema = {
  type: Type.STRING,
  description: "Open canvas ID for canvas-local 0..1000 coordinates. Omit for the active desktop.",
};

export const LIVE_DRAWING_TOOLS: FunctionDeclaration[] = [
  {
    name: "draw_screen_annotation",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Draw on the desktop or a canvas in normalized 0..1000 coordinates. Use two corners or rect for rect/fill. Arc requires center, radius and both angles. Spotlight visually dims outside rect or the frontmost window.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        canvasId: CANVAS_ID,
        targetDescription: {
          type: Type.STRING,
          description: "Original on-screen control label for a desktop shape (not ink or arc). Include rect or points from the current picture when known. A unique enabled match takes precedence. Add a visual ordinal such as 第二个 to disambiguate.",
        },
        kind: {
          type: Type.STRING,
          enum: [...ShapeKindSchema.options, "ink"],
          description: "Visual annotation geometry to draw.",
        },
        id: {
          type: Type.STRING,
          description: "Optional annotation identifier so it can be replaced or cleared later.",
        },
        rect: NORMALIZED_RECT_SCHEMA,
        tool: {
          type: Type.STRING,
          enum: InkToolSchema.options,
          description: "Ink defaults to pen. Selection needs a closed lasso back to its first point, no style or speed. Use text1 with one anchor and text.",
        },
        op: { type: Type.STRING, enum: ["begin", "delta", "ready", "move", "down", "lift", "on", "off"],
          description: "Optional ink phase. For bg, move to position, down to start marker, move to draw and lift to finish. Use on (optional colorHex) or off for text backgrounds." },
        selectionEdit: { type: Type.STRING, enum: ["copy", "cut", "paste"],
          description: "Edit selected ink on the same surface without points. Paste accepts optional pasteAt." },
        pasteAt: NORMALIZED_POINT_SCHEMA,
        speed: { type: Type.NUMBER, minimum: 1, maximum: 10000, description: "Pen, marker or eraser playback multiplier 1..10000 (default 4)." },
        text: { type: Type.STRING, description: "Label text for text1." },
        center: NORMALIZED_POINT_SCHEMA,
        radius: { type: Type.INTEGER, description: "Positive arc radius in thousandths of the shorter surface edge." },
        startAngleDeg: { type: Type.NUMBER },
        endAngleDeg: { type: Type.NUMBER },
        windowTarget: { type: Type.STRING, enum: ["frontmost"] },
        dimOpacity: { type: Type.NUMBER, minimum: 0, maximum: 1 },
        fillHex: { type: Type.STRING, description: "Optional fill color. colorHex sets the stroke." },
        lineWidth: { type: Type.NUMBER, description: "Positive stroke width or text1 size in points." },
        colorHex: {
          type: Type.STRING,
          description: "Optional hex color such as '#4DA3FF' or '#FFCC00'.",
        },
        points: {
          type: Type.ARRAY,
          items: NORMALIZED_POINT_SCHEMA,
          description: "Ordered control points in 0..1000 space for ink or polyline strokes. For a pen or highlighter specify kind, destination, tool and style before points. Omit op for a complete stroke.",
        },
        label: {
          type: Type.STRING,
          description:
            "Optional floating caption attached near the annotation; supports inline [[sf:symbol.name]] SF Symbols.",
        },
      },
      required: ["kind"],
    },
  },
  {
    name: "show_glass_platter",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Display a translucent floating glass callout card (platter) on screen at a normalized 0..1000 rectangle. Use inline [[sf:symbol.name]] tokens in title or body for native macOS SF Symbols.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        canvasId: CANVAS_ID,
        id: {
          type: Type.STRING,
          description: "Optional platter identifier.",
        },
        rect: NORMALIZED_RECT_SCHEMA,
        title: {
          type: Type.STRING,
          description:
            "Concise card heading; encourage leading inline SF Symbols such as '[[sf:sparkles]] Tip'.",
        },
        body: {
          type: Type.STRING,
          description: "Helpful instructional body text (supports inline [[sf:symbol.name]] tokens).",
        },
        tintHex: {
          type: Type.STRING,
          description: "Optional glass accent tint hex color (e.g. '#4DA3FF').",
        },
      },
      required: ["rect", "title", "body"],
    },
  },
  {
    name: "show_screen_label",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Place a rich floating typography badge/label on screen at normalized 0..1000 coordinates {x, y}. Supports inline [[sf:symbol.name]] SF Symbols.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        canvasId: CANVAS_ID,
        id: {
          type: Type.STRING,
          description: "Optional label identifier.",
        },
        x: {
          type: Type.INTEGER,
          description: "Horizontal normalized coordinate (0..1000).",
        },
        y: {
          type: Type.INTEGER,
          description: "Vertical normalized coordinate (0..1000).",
        },
        point: NORMALIZED_POINT_SCHEMA,
        text: {
          type: Type.STRING,
          description: "Label text with optional inline [[sf:symbol.name]] icons.",
        },
        style: {
          type: Type.STRING,
          description: "Case-insensitive typography style: " + LABEL_STYLES.join(", "),
        },
        colorHex: {
          type: Type.STRING,
          description: "Optional hex text/accent color.",
        },
        backgroundHex: { type: Type.STRING, description: "Badge background hex color or off for transparent." },
        emphasized: {
          type: Type.BOOLEAN,
          description: "Whether to emphasize the badge visually.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "clear_screen_annotations",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Clear all co-pilot visual annotations/platters on the user's screen, or clear a specific annotation by targetId.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        canvasId: CANVAS_ID,
        targetId: {
          type: Type.STRING,
          description: "Optional specific annotation/platter ID to dismiss; omit to clear all.",
        },
      },
    },
  },
  {
    name: "canvas",
    behavior: Behavior.NON_BLOCKING,
    description: "Open, focus (bring forward), clear or close one of up to 32 floating whiteboards. Use canvasId on subsequent drawing calls.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: { type: Type.STRING, enum: ["open", "close", "clear", "focus"] },
        canvasId: { type: Type.STRING },
        title: { type: Type.STRING },
        rect: NORMALIZED_RECT_SCHEMA,
      },
      required: ["action", "canvasId"],
    },
  },
  {
    name: "canvas_list",
    behavior: Behavior.NON_BLOCKING,
    description: "List open whiteboards, IDs, titles and their drawings.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
];

export const DOCUMENT_DELIVERABLE: Schema = {
  type: Type.OBJECT,
  description: "Describe the source material and the new document requested. Preserve the requested scope, exclusions and format in goal.",
  properties: {
    source: { type: Type.STRING },
    destination: { type: Type.STRING },
  },
  required: ["source", "destination"],
};

// These can help with a request but cannot replace a requested desktop action.
export function isAuxiliaryLiveTool(name: string): boolean {
  return name === "inspect_active_window" || name === "manage_task" || name === "vfs_memory" ||
    LIVE_DRAWING_TOOLS.some(tool => tool.name === name);
}

export const LIVE_COPILOT_TOOLS: FunctionDeclaration[] = [
  ...LIVE_DRAWING_TOOLS,
  {
    name: "inspect_active_window",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Inspect the pruned macOS Accessibility (AXUIElement) hierarchy of the frontmost application window for crisp UI element titles, roles, values, and links.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "open_application_or_url",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Directly launch or bring a macOS application (e.g. 'Safari', 'Google Chrome', 'Calculator', 'Notes') to the foreground and/or open an http(s) URL, even when the Dock is auto-hidden or another app is full-screen.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appName: {
          type: Type.STRING,
          description: "Optional macOS application name such as 'Safari' or 'Google Chrome'.",
        },
        url: {
          type: Type.STRING,
          description: "Optional http:// or https:// URL to open.",
        },
      },
    },
  },
  {
    name: "run_desktop_automation",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Execute a single click, typing into a field, a search or a multi-step GUI task. Call in the same turn, including retries. For producing a NEW document from material, always include deliverable={source: material, destination: new document} alongside goal. Omit deliverable otherwise.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        goal: {
          type: Type.STRING,
          description:
            "Clear description of the desktop GUI task to execute (e.g. 'Click Export and choose PDF').",
        },
        deliverable: DOCUMENT_DELIVERABLE,
        maxSteps: {
          type: Type.INTEGER,
          description: "Omit unless the user explicitly limits execution turns (1–50). Never use an item count as a turn limit.",
        },
      },
      required: ["goal"],
    },
  },
  {
    name: "vfs_memory",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Persist or query durable user preferences (preferences.md, memory.md, preferences/<slug>.md) and per-task markdown notes (notes.md, task<N>/<slug>.md) via list, read, write, append, search, or *** Begin Patch ... *** End Patch.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          enum: ["list", "read", "write", "append", "search", "patch"],
          description: "VFS memory operation to perform.",
        },
        path: {
          type: Type.STRING,
          description:
            "VFS file path such as 'preferences.md', 'notes.md', or 'task1/notes.md' (used by read, write, append).",
        },
        contents: {
          type: Type.STRING,
          description: "Markdown text to write or append.",
        },
        offset: {
          type: Type.INTEGER,
          description: "Optional 1-based starting line number for read.",
        },
        limit: {
          type: Type.INTEGER,
          description: "Optional max line count for read or max match count for search.",
        },
        query: {
          type: Type.STRING,
          description: "Search query text for action='search'.",
        },
        characters: {
          type: Type.INTEGER,
          description: "Optional maximum snippet excerpt length in characters for search.",
        },
        patch: {
          type: Type.STRING,
          description:
            "Patch payload enclosed in '*** Begin Patch' and '*** End Patch' for action='patch'.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_task",
    behavior: Behavior.NON_BLOCKING,
    description:
      "Create, switch, pause, dismiss, or finish persistent user tasks tracked in the checkpoint database.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          enum: ["activate", "pause", "dismiss", "finish"],
          description: "Lifecycle transition to apply.",
        },
        taskId: {
          type: Type.INTEGER,
          description:
            "Optional task ID to resume, pause, dismiss, or finish; omit on activate to create a new active task.",
        },
        title: {
          type: Type.STRING,
          description: "Human-readable task title when activating or renaming a task.",
        },
        summary: {
          type: Type.STRING,
          description: "Optional progress or completion note recorded in task history.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "hold",
    behavior: Behavior.NON_BLOCKING,
    description: "Hold a mouse button and/or keys at the target until release. Release before typing or shortcuts.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        point: NORMALIZED_POINT_SCHEMA,
        button: { type: Type.STRING, enum: ["left", "right", "middle"] },
        keys: { type: Type.ARRAY, items: { type: Type.STRING } },
        intent: { type: Type.STRING },
      },
      required: ["point", "intent"],
    },
  },
  {
    name: "release",
    behavior: Behavior.NON_BLOCKING,
    description: "Release all held mouse buttons and keys.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "angle",
    behavior: Behavior.NON_BLOCKING,
    description: "Set the AI cursor rotation in degrees (-360 through 360) until changed.",
    parameters: {
      type: Type.OBJECT,
      properties: { degrees: { type: Type.NUMBER, minimum: -360, maximum: 360 } },
      required: ["degrees"],
    },
  },
];

export function clampNormalizedCoord(value: unknown, fallback = 500): number {
  let numeric = Number.NaN;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string" && value.trim().length > 0) {
    numeric = Number(value);
  } else if (Array.isArray(value) && value.length > 0) {
    const nums = value.map((v) => Number(v)).filter((n) => Number.isFinite(n));
    if (nums.length >= 2) {
      numeric = (nums[0]! + nums[1]!) / 2;
    } else if (nums.length === 1) {
      numeric = nums[0]!;
    }
  }
  const base = Number.isFinite(numeric)
    ? numeric
    : Number.isFinite(fallback)
      ? fallback
      : 500;
  const clamped = Math.max(0, Math.min(1000, Math.round(base)));
  return clamped === 0 ? 0 : clamped;
}

export function clampNormalizedPoint(
  raw: unknown,
  fallbackX = 500,
  fallbackY = 500,
): NormalizedPoint {
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    return {
      x: clampNormalizedCoord(rec.x, fallbackX),
      y: clampNormalizedCoord(rec.y, fallbackY),
    };
  }
  return {
    x: clampNormalizedCoord(fallbackX, 500),
    y: clampNormalizedCoord(fallbackY, 500),
  };
}

export function clampNormalizedRect(
  raw: unknown,
  topLevelFallback?: Record<string, unknown>,
): NormalizedRect | undefined {
  const source =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : topLevelFallback &&
          (topLevelFallback.x1 !== undefined ||
            topLevelFallback.y1 !== undefined ||
            topLevelFallback.x2 !== undefined ||
            topLevelFallback.y2 !== undefined)
        ? topLevelFallback
        : null;

  if (!source) {
    return undefined;
  }

  return {
    x1: clampNormalizedCoord(source.x1, 400),
    y1: clampNormalizedCoord(source.y1, 400),
    x2: clampNormalizedCoord(source.x2, 600),
    y2: clampNormalizedCoord(source.y2, 600),
  };
}

function parsePointsList(rawPoints: unknown): NormalizedPoint[] {
  if (!Array.isArray(rawPoints)) {
    return [];
  }
  return rawPoints
    .filter((item) => item && typeof item === "object")
    .map((item) => clampNormalizedPoint(item));
}

function optionalNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function canvasDestination(value: unknown): { canvasId?: string } {
  return value === undefined ? {} : { canvasId: CanvasActionSchema.shape.canvasId.parse(value) };
}

function synthesizeRectFromPoints(points: NormalizedPoint[]): NormalizedRect {
  if (points.length >= 2) {
    const p0 = points[0]!;
    const p1 = points[points.length - 1]!;
    return { x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y };
  }
  const center = points[0] ?? { x: 500, y: 500 };
  return {
    x1: clampNormalizedCoord(center.x - 30),
    y1: clampNormalizedCoord(center.y - 30),
    x2: clampNormalizedCoord(center.x + 30),
    y2: clampNormalizedCoord(center.y + 30),
  };
}

export function annotationTargetDescription(name: string, args: Record<string, unknown>): string | undefined {
  if (name === "draw_screen_annotation" && args.canvasId === undefined && args.kind !== "ink" && args.kind !== "arc") {
    return optionalNonEmptyString(args.targetDescription);
  }
}

function annotationFallback(kind: string, args: Record<string, unknown>) {
  const directed = ["line", "arrow", "polyline"].includes(kind);
  const drawable = (r: NormalizedRect) => directed
    ? r.x1 !== r.x2 || r.y1 !== r.y2
    : r.x1 < r.x2 && r.y1 < r.y2;
  const rect = NormalizedRectSchema.safeParse(args.rect ?? args).data;
  const explicit = rect && drawable(rect) ? { rect } : undefined;
  if (explicit && !directed) return explicit;
  const points = NormalizedPointSchema.array().safeParse(args.points).data;
  if (!points?.length || (points.length === 1 && kind !== "box" && kind !== "circle")) return explicit;
  const bounds = synthesizeRectFromPoints(points);
  if (kind === "polyline" && points.some(p => p.x !== bounds.x1 || p.y !== bounds.y1)) return { points };
  return drawable(bounds) ? { rect: bounds, points } : explicit;
}

export function mapLiveToolCallToDesktopActions(
  name: string,
  args: Record<string, unknown>,
  axBounds?: NormalizedRect,
): DesktopAction[] {
  switch (name) {
    case "hold":
    case "angle":
    case "release": {
      const parsed = DesktopActionSchema.safeParse({ ...args, kind: name });
      return parsed.success ? [parsed.data] : [];
    }

    case "canvas":
    case "canvas_list":
      return [DesktopActionSchema.parse({ ...args, kind: name })];

    case "draw_screen_annotation": {
      const rawKind = typeof args.kind === "string" ? args.kind.trim() : "circle";
      if (args.targetDescription !== undefined) {
        const geometry = axBounds ? { rect: axBounds }
          : annotationTargetDescription(name, args) && annotationFallback(rawKind, args);
        if (!geometry) throw new Error("No unique enabled desktop control matched targetDescription. Supply rect or points from the current picture.");
        const { points, rect, windowTarget, ...style } = args;
        args = { ...style, ...geometry };
      }
      const id = optionalNonEmptyString(args.id);
      const colorHex = optionalNonEmptyString(args.colorHex);
      const caption = optionalNonEmptyString(args.label);
      const points = parsePointsList(args.points);
      const rect = clampNormalizedRect(args.rect, args);
      const actions: DesktopAction[] = [];

      if (["rect", "fill", "arc", "spotlight"].includes(rawKind)) {
        actions.push(DesktopActionSchema.parse({ ...args, kind: "shape", shape: rawKind }));
      } else if (rawKind === "ink" && args.tool !== undefined &&
                 args.tool !== "pen" && args.tool !== "highlighter" && args.tool !== "eraser") {
        actions.push(DesktopActionSchema.parse({ points: [], ...args, kind: "ink" }));
      } else if (rawKind === "ink") {
        const inkPoints = points.length || !rect ? points : [
          { x: rect.x1, y: rect.y1 }, { x: rect.x2, y: rect.y2 },
        ];
        actions.push(DesktopActionSchema.parse({
          ...args, kind: "ink", tool: args.tool ?? "pen", points: inkPoints,
        }));
      } else {
        const parsedShape = ShapeKindSchema.safeParse(rawKind);
        const shape: ShapeKind = parsedShape.success ? parsedShape.data : "circle";
        const geometry = shape === "polyline"
          ? { points: points.length >= 2 ? points : rect
              ? [{ x: rect.x1, y: rect.y1 }, { x: rect.x2, y: rect.y2 }]
              : [{ x: 450, y: 500 }, { x: 550, y: 500 }], ...(rect ? { rect } : {}) }
          : {
              rect: rect ?? synthesizeRectFromPoints(points),
              ...(points.length >= 2 ? { points } : {}),
            };
        const { points: rawPoints, rect: rawRect, ...style } = args;
        actions.push(DesktopActionSchema.parse({ ...style, kind: "shape", shape, ...geometry }));
      }

      if (caption) {
        const anchorPoint: NormalizedPoint = rect
          ? { x: rect.x1, y: clampNormalizedCoord(Math.min(rect.y1, rect.y2) - 24) }
          : points[0] ?? { x: 500, y: 500 };
        actions.push({
          kind: "label",
          ...(id ? { id: `${id}_label` } : {}),
          ...canvasDestination(args.canvasId),
          point: anchorPoint,
          text: caption,
          ...(colorHex ? { colorHex } : {}),
        });
      }

      return actions;
    }

    case "show_glass_platter": {
      const id = optionalNonEmptyString(args.id);
      const tintHex = optionalNonEmptyString(args.tintHex);
      const rect = clampNormalizedRect(args.rect, args) ?? {
        x1: 620,
        y1: 80,
        x2: 940,
        y2: 240,
      };
      const title = typeof args.title === "string" ? args.title : "SkyPilot";
      const body = typeof args.body === "string" ? args.body : "";
      return [
        {
          kind: "platter",
          ...canvasDestination(args.canvasId),
          ...(id ? { id } : {}),
          rect,
          title,
          body,
          ...(tintHex ? { tintHex } : {}),
        },
      ];
    }

    case "show_screen_label": {
      const id = optionalNonEmptyString(args.id);
      const style = optionalNonEmptyString(args.style);
      const colorHex = optionalNonEmptyString(args.colorHex);
      const point =
        args.point && typeof args.point === "object"
          ? clampNormalizedPoint(args.point)
          : {
              x: clampNormalizedCoord(args.x, 500),
              y: clampNormalizedCoord(args.y, 500),
            };
      const text =
        typeof args.text === "string"
          ? args.text
          : typeof args.label === "string"
            ? args.label
            : "";
      return [
        DesktopActionSchema.parse({
          kind: "label",
          ...canvasDestination(args.canvasId),
          ...(typeof args.backgroundHex === "string" ? { backgroundHex: args.backgroundHex } : {}),
          ...(id ? { id } : {}),
          point,
          text,
          ...(style ? { style } : {}),
          ...(colorHex ? { colorHex } : {}),
          ...(typeof args.emphasized === "boolean" ? { emphasized: args.emphasized } : {}),
        }),
      ];
    }

    case "clear_screen_annotations": {
      const targetId = optionalNonEmptyString(args.targetId);
      return [
        {
          kind: "clear_annotations",
          ...canvasDestination(args.canvasId),
          ...(targetId ? { targetId } : {}),
        },
      ];
    }

    case "inspect_active_window": {
      return [{ kind: "inspect" }];
    }

    case "run_desktop_automation": {
      // Delegated asynchronously to CuaRunner by the session orchestrator.
      return [];
    }

    default:
      return [];
  }
}

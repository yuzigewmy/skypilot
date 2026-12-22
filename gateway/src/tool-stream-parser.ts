import { z } from "zod";
import { InkActionSchema, NormalizedPointSchema, type DesktopAction } from "./protocol.js";

type PreviewAction = Extract<DesktopAction, { kind: "type" | "ink" }>;

export interface ToolPreview {
  op: "begin" | "delta";
  action: PreviewAction;
  intent?: string;
}

const typing = z.object({
  clear_before_typing: z.literal(false),
  press_enter: z.literal(false),
  safety_decision: z.object({ decision: z.literal("allow") }).strict(),
  intent: z.string().trim().min(1),
}).strict();

const ink = InkActionSchema.pick({
  kind: true, tool: true, id: true, canvasId: true, colorHex: true, lineWidth: true, speed: true,
}).extend({
  tool: z.enum(["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "highlighter"]),
}).strict();

// JSON.parse keeps only the last occurrence. Type and its safety_decision have distinct keys.
export function hasRepeatedTypingKey(raw: string): boolean {
  const keys = new Set<string>();
  for (const [, quoted, colon] of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
    if (!colon) continue;
    const key = JSON.parse(quoted!);
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

/** Only the literal tail of an already validated top-level argument object can be previewed. */
export class IncrementalToolArgStreamer {
  private header = "";
  private pending = "";
  private highSurrogate = "";
  private stopped = false;
  private begin?: ToolPreview;
  private started = false;

  public constructor(private readonly name: string) {}

  public push(fragment: string): ToolPreview[] {
    if (this.stopped) return [];
    if (!this.begin) {
      const isType = this.name === "type";
      const delimiter = isType ? '"' : "[";
      for (let i = 0; i < fragment.length; i++) {
        this.header += fragment[i];
        if (fragment[i] !== delimiter ||
            !(isType ? /"text"\s*:\s*"$/.test(this.header) : /"points"\s*:\s*\[$/.test(this.header))) continue;
        // Parsing the complete prefix rejects nested, escaped and quoted lookalike keys.
        let fields;
        try {
          fields = JSON.parse(this.header + (isType ? '"}' : "]}"));
        } catch {
          this.stopped = true;
          return [];
        }
        if (isType) {
          const { x, y, text, ...controls } = fields;
          const point = x === undefined && y === undefined ? undefined : NormalizedPointSchema.safeParse({ x, y });
          const safe = typing.safeParse(controls);
          const expected = [...(point ? ["x", "y"] : []), ...Object.keys(typing.shape), "text"];
          if (safe.success && (!point || point.success) && !hasRepeatedTypingKey(this.header) &&
              Object.keys(fields).join() === expected.join()) {
            this.begin = {
              op: "begin", intent: safe.data.intent,
              action: { kind: "type", text: "", ...(point ? { point: point.data } : {}), clearFirst: false, pressEnter: false },
            };
          }
        } else {
          const { points, ...style } = fields;
          const parsed = ink.safeParse(style);
          if (parsed.success) this.begin = { op: "begin", action: { ...parsed.data, points: [] } };
        }
        fragment = fragment.slice(i + 1);
        this.stopped = !this.begin;
        break;
      }
      if (!this.begin) return [];
    }

    this.pending += fragment;
    const action = this.begin.action;
    let delta: PreviewAction;
    if (action.kind === "type") {
      const text = this.takeText();
      if (!text) return [];
      delta = { ...action, text };
    } else {
      const points = [];
      const close = this.pending.indexOf("]");
      if (close >= 0) {
        this.stopped = true;
        this.pending = this.pending.slice(0, close);
      }
      let end: number;
      while ((end = this.pending.indexOf("}")) !== -1) {
        const raw = this.pending.slice(0, end + 1).replace(/^\s*,/, "");
        points.push(NormalizedPointSchema.strict().parse(JSON.parse(raw)));
        this.pending = this.pending.slice(end + 1);
      }
      if (!points.length) return [];
      delta = { ...action, points };
    }
    const events = this.started ? [] : [this.begin];
    this.started = true;
    events.push({ op: "delta", action: delta });
    return events;
  }

  private takeText(): string {
    let end = 0;
    while (end < this.pending.length) {
      const ch = this.pending[end];
      if (ch === '"') {
        // Hold the closing fragment until its entire tail is known. Only done may follow text.
        if (!/^"\s*(?:,\s*"done"\s*:\s*(?:true|false)\s*)?\}\s*$/.test(this.pending.slice(end))) return "";
        this.stopped = true;
        break;
      }
      const size = ch === "\\" ? (this.pending[end + 1] === "u" ? 6 : 2) : 1;
      if (end + size > this.pending.length) break;
      end += size;
    }
    const decoded = this.highSurrogate + JSON.parse('"' + this.pending.slice(0, end) + '"');
    this.pending = this.pending.slice(end);
    this.highSurrogate = /[\uD800-\uDBFF]$/.test(decoded) ? decoded.slice(-1) : "";
    const text = this.highSurrogate ? decoded.slice(0, -1) : decoded;
    const stop = text.search(/[\x00-\x1F\uD800-\uDFFF]/u);
    if (stop < 0) return text;
    this.stopped = true;
    return text.slice(0, stop);
  }
}

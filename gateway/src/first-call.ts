import type { CuaFunctionCall } from "./cua-runner.js";

export const MODEL_REFUSAL = /^\s*(?:(?:i(?:['’]m| am) sorry[,!.\s]+)?i (?:cannot|can['’]t)\b|(?:很?抱歉|对不起)[，,！。\s]*我(?:无法|不能))/i;

type Basis = { frameId: number; displayGeneration: number; revision: number };
export type PreparedFirst = Readonly<Basis & {
  id: string;
  name: string;
  args: Readonly<CuaFunctionCall["args"]>;
  atMs: number;
}>;

function coordinate(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1000;
}

function eligible({ id, name, args }: CuaFunctionCall): boolean {
  if (!id.trim() || id !== id.trim() || typeof args.intent !== "string" ||
      !args.intent.trim() || /[\uD800-\uDFFF]/u.test(args.intent)) return false;
  const count = Object.keys(args).length;
  if (name === "wait") {
    const ms = args.milliseconds;
    return count === 2 && typeof ms === "number" && Number.isInteger(ms) && ms >= 100 && ms <= 5000;
  }
  if (name === "inspect_active_window" && count === 1) return true;
  if (!coordinate(args.x) || !coordinate(args.y)) return false;
  if (name === "click") return count === 3 || (count === 4 && typeof args.done === "boolean");
  return count === 3 && (name === "move" || name === "inspect_active_window");
}

// Scan only new characters in the adapter's existing buffer. A candidate is always flat.
export class FirstCallScanner {
  private opened = false;
  private quoted = false;
  private escaped = false;
  private fields = 0;
  private stopped = false;

  public push(id: string, name: string, raw: string, fragment: string): CuaFunctionCall | undefined {
    if (this.stopped || raw.length > 4096) {
      this.stopped = true;
      return;
    }
    for (const ch of fragment) {
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') this.quoted = false;
      } else if (ch === '"') this.quoted = true;
      else if (ch === "[" || (ch === "{" && this.opened)) {
        this.stopped = true;
        return;
      } else if (ch === "{") this.opened = true;
      else if (ch === ":") this.fields++;
      else if (ch === "}") {
        this.stopped = true;
        if (!this.opened || Buffer.byteLength(raw) > 4096) return;
        let args;
        try {
          args = JSON.parse(raw);
        } catch {
          // Leave malformed calls to the ordinary end-of-stream validation.
          return;
        }
        // JSON.parse collapses duplicate keys, including different escape spellings.
        const call = { id, name, args };
        if (Object.keys(args).length !== this.fields || !eligible(call)) return;
        return call;
      }
    }
  }
}

export function prepareFirst(call: CuaFunctionCall, basis: Basis, nowMs: number): PreparedFirst | undefined {
  if (!eligible(call)) return;
  return Object.freeze({
    id: call.id, name: call.name, args: Object.freeze({ ...call.args }), atMs: nowMs,
    frameId: basis.frameId, displayGeneration: basis.displayGeneration, revision: basis.revision,
  });
}

export function matchesFirst(first: PreparedFirst, call: CuaFunctionCall | undefined): boolean {
  return call?.id === first.id && call.name === first.name &&
    Object.keys(call.args).length === Object.keys(first.args).length &&
    Object.keys(first.args).every(key => first.args[key] === call.args[key]);
}

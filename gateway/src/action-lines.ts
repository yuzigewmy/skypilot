import type { CuaFunctionCall } from "./cua-runner.js";

type Terminal = { kind: "finish"; outputText: string } | { kind: "unsupported" };

export class ActionLineBlockedError extends Error {
  public readonly safety_decision = { decision: "block" } as const;
}

function check(valid: boolean): void {
  if (!valid) throw new SyntaxError("Invalid SKY1 batch");
}

const forbidden = /[\p{Cc}\p{Cs}\u2028\u2029]/u;

function parseLine(line: string, id: string): CuaFunctionCall | Terminal {
  if (line === "unsupported") return { kind: "unsupported" };
  check(!forbidden.test(line));
  let at = 0;
  function word(): string {
    const end = line.indexOf(" ", at);
    check(end > at);
    const value = line.slice(at, end);
    at = end + 1;
    return value;
  }
  function integer(min = 0, max = 1000): number {
    const token = word();
    check(/^(0|[1-9][0-9]{0,3})$/.test(token));
    const value = Number(token);
    check(value >= min && value <= max);
    return value;
  }
  function quoted(limit: number): string {
    const start = at;
    check(line[at++] === '"');
    while (at < line.length) {
      const ch = line[at++];
      if (ch === "\\") at++;
      else if (ch === '"') {
        const value: string = JSON.parse(line.slice(start, at));
        check(value.length > 0 && Buffer.byteLength(value) <= limit && !forbidden.test(value));
        return value;
      }
    }
    throw new SyntaxError("Unclosed SKY1 string");
  }

  let name = word();
  const args: CuaFunctionCall["args"] = {};
  let risk: string | undefined;
  switch (name) {
    case "move":
    case "click":
    case "type":
    case "scroll":
      if (name === "type" && line.startsWith("focus ", at)) {
        at += "focus ".length;
      } else {
        args.x = integer();
        args.y = integer();
      }
      if (name === "scroll") {
        const direction = word();
        check(["up", "down", "left", "right"].includes(direction));
        args.direction = direction;
        args.magnitude_in_pixels = integer(1);
      }
      risk = word();
      check(risk === "allow" || risk === "confirm" || risk === "block");
      break;
    case "inspect":
      name = "inspect_active_window";
      if (line[at] !== '"') {
        args.x = integer();
        args.y = integer();
      }
      break;
    case "observe":
      name = "take_screenshot";
      break;
    case "wait":
      args.milliseconds = integer(100, 5000);
      break;
    case "finish":
      break;
    default:
      throw new SyntaxError("Unknown SKY1 verb");
  }

  const intent = quoted(256).trim();
  check(intent.length > 0);
  if (name === "type") {
    check(line[at++] === " ");
    args.clear_before_typing = false;
    args.press_enter = false;
    args.text = quoted(1024);
  }
  check(at === line.length);
  if (name === "finish") return { kind: "finish", outputText: intent };
  if (risk === "block") throw new ActionLineBlockedError("Blocked SKY1 batch");
  if (risk) args.safety_decision = risk === "confirm"
    ? { decision: "require_confirmation", explanation: intent }
    : { decision: "allow" };
  args.intent = intent;
  return { id, name, args };
}

// The transport must flush a UTF-8 TextDecoder with fatal and ignoreBOM enabled before finish().
export class ActionLineDecoder {
  private state: "SKY1" | "body" | "END" | "ended" | "closed" = "SKY1";
  private line = "";
  private lineBytes = 0;
  private bytes = 0;
  private cr = false;
  private readonly calls: CuaFunctionCall[] = [];
  private pending?: Terminal;
  public terminal?: Terminal;

  public push(chunk: string): readonly CuaFunctionCall[] {
    const first = this.calls.length;
    try {
      check(this.state !== "closed" && chunk.length <= 8192 - this.bytes);
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i]!;
        check(this.state !== "ended" && (!this.cr || ch === "\n"));
        const code = chunk.charCodeAt(i);
        // A surrogate pair costs four bytes, even when split between chunks.
        const width = code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
        this.bytes += width;
        check(this.bytes <= 8192);
        if (ch === "\r") this.cr = true;
        else if (ch === "\n") {
          this.acceptLine();
          this.line = "";
          this.lineBytes = 0;
          this.cr = false;
        } else {
          this.lineBytes += width;
          check(this.lineBytes <= 2048);
          this.line += ch;
          if (this.state === "body" && this.line === "END") {
            check(this.calls.length > 0);
            this.state = "END";
          }
          if (this.state === "SKY1" || this.state === "END") check(this.state.startsWith(this.line));
        }
      }
    } catch (error) {
      this.state = "closed";
      throw error;
    }
    return first === this.calls.length ? [] : structuredClone(this.calls.slice(first));
  }

  private acceptLine(): void {
    if (this.state === "SKY1" || this.state === "END") {
      check(this.line === this.state);
      this.state = this.state === "SKY1" ? "body" : "ended";
    } else {
      const call = parseLine(this.line, `line-${this.calls.length + 1}`);
      if ("kind" in call) {
        check(this.calls.length === 0);
        this.pending = call;
        this.state = "END";
      } else {
        this.calls.push(call);
        if (call.name !== "wait" || this.calls.length === 4) this.state = "END";
      }
    }
  }

  public finish(): readonly CuaFunctionCall[] {
    const complete = this.state === "ended" || (this.state === "END" && this.line === "END" && !this.cr);
    this.state = "closed";
    check(complete);
    this.terminal = this.pending;
    return this.calls;
  }
}

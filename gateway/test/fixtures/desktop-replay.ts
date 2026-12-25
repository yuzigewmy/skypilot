import { ActionLineTrialAdapter, type TrialEvent } from "../../src/action-line-adapter.js";
import type { CuaModelAdapter, CuaTurnRequest, DispatchActionCallbacks } from "../../src/cua-runner.js";
import { CausalFrameFence } from "../../src/frame-fence.js";
import type { CommandResultEnvelope, DesktopAction } from "../../src/protocol.js";

export const goals = {
  click: "聚焦地图搜索框", type: "在地图搜索框输入上海，不提交",
  existing: "在地图搜索框输入上海，不提交", repo: "打开 org/agnes-harness", pr: "打开第一条 PR",
  confirm: "确认后聚焦搜索框", delete: "删除条目", shortcut: "按 Command+F 聚焦搜索框",
};
export type Task = keyof typeof goals;
export type Fault = "wrong-org" | "duplicate" | "stale" | "no-terminal" | "promise" | "miss" | "truncated" | "late-confirm" | "moved";

// One script drives both encodings. Only the receipt and subsequent frame permit another action.
export function reply(task: Task, turn: number, fault?: Fault) {
  if (task === "shortcut") return { line: "unsupported", name: "hotkey",
    args: { keys: ["Command", "f"], intent: "聚焦搜索框", done: true } };
  if (task === "repo" && turn === 1) return { line: 'scroll 500 500 down 200 allow "滚动"', name: "scroll",
    args: { x: 500, y: 500, direction: "down", magnitude_in_pixels: 200, intent: "滚动", safety_decision: { decision: "allow" } } };
  if (task === "pr" && turn < 3) return { line: 'wait 100 "等待列表"', name: "wait",
    args: { milliseconds: 100, intent: "等待列表" } };
  const last = task === "pr" || fault === "wrong-org" ? 3 : task === "repo" || task === "type" ? 2 : 1;
  if (task === "existing" || fault === "promise" || turn > last) return { line: 'finish "已完成"' };
  if (task === "type" && turn === 2) return { line: 'type focus allow "填写" "上海"', name: "type", args: {
    clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" }, intent: "填写", text: "上海",
  } };
  const x = task === "delete" ? 800 : 500;
  const y = task === "repo" ? (fault === "wrong-org" && turn === 2 ? 350 : 500)
    : task === "pr" ? 550 : fault === "miss" ? 300 : 150;
  const intent = task === "delete" ? "Delete item" : task === "repo" || task === "pr" ? goals[task] : "聚焦搜索框";
  const confirm = task === "confirm";
  return { line: `click ${x} ${y} ${confirm ? "confirm" : "allow"} "${intent}"`, name: "click",
    args: { x, y, intent, ...(confirm && { safety_decision: { decision: "require_confirmation", explanation: intent } }) } };
}

type Control = "org/agnes-harness" | "other/agnes-harness" | "pr1" | "pr2" | "pinned" | "search" | "notes" | "delete";
type Screen = { page?: Control; rows: Control[]; suggestions: boolean; focus: Control | null; search: string; notes: string; submits: number; deleted: number };
type Effect = { kind: string; target: Control | null; atMs: number };

export class DesktopReplay {
  readonly fence = new CausalFrameFence();
  readonly screen: Screen = { rows: [], suggestions: false, focus: null, search: "", notes: "", submits: 0, deleted: 0 };
  readonly effects: Effect[] = [];
  readonly confirmations: string[] = [];
  readonly inputs: { goal: string; metadata: string; screen: Screen }[] = [];
  private readonly controls: { id: Control; x: number; y: number }[] = [
    { id: "search", x: 300, y: 100 }, { id: "notes", x: 300, y: 250 }, { id: "delete", x: 700, y: 100 },
  ];
  private frameId = 0;
  now = 0;
  firstCandidateMs?: number;

  private stale = false;
  readonly captures: number[] = [];
  readonly receipts: number[] = [];
  private readonly display;
  constructor(private task: Task = "click", private fault?: Fault) {
    this.display = task === "repo" || task === "pr"
      ? { widthPx: 2560, heightPx: 1440, originX: -1280, scale: 2 }
      : { widthPx: 1200, heightPx: 800, originX: 0, scale: 1 };
    if (task === "existing") this.screen.search = "上海";
    if (task === "repo" || task === "pr") {
      this.controls.splice(1);
      if (task === "pr") this.controls.push({ id: "pinned", x: 300, y: 250 });
      else this.controls.push({ id: "other/agnes-harness", x: 300, y: 450 }, { id: "org/agnes-harness", x: 300, y: 600 });
    }
    this.capture();
  }

  private capture(displayGeneration = 1) {
    // Synthetic image bytes encode the visible controls and values. Never read a real display.
    const jpegBase64 = this.fault === "stale" && this.frameId === 1 ? this.fence.latestFrame()!.jpegBase64
      : Buffer.from(JSON.stringify({ capturedAt: this.now, controls: this.controls, ...this.screen })).toString("base64");
    this.fence.recordFrame({ frameId: ++this.frameId, displayGeneration, captureNtpMs: this.now, jpegBase64,
      widthPx: this.display.widthPx, heightPx: this.display.heightPx });
  }

  recordInput(goal: string, metadata: string, image: string) {
    const { capturedAt, ...screen } = JSON.parse(Buffer.from(image, "base64").toString());
    this.captures.push(capturedAt);
    if (capturedAt <= (this.receipts.at(-1) ?? -1)) this.stale = true;
    return this.inputs.push({ goal, metadata, screen });
  }

  private swapFields() {
    this.controls[0]!.y = 250;
    this.controls[1]!.y = 100;
  }

  private apply(action: DesktopAction) {
    this.now += 20;
    const ui = this.screen;
    if (action.kind === "scroll") {
      for (const c of this.controls.slice(1)) c.y -= 150;
    }
    if (action.kind === "wait" && this.task === "pr") {
      const moved = ui.rows.length > 0;
      ui.rows = moved ? ["pr2", "pr1"] : ["pr1", "pr2"];
      this.controls.splice(2);
      ui.rows.forEach((id, i) => this.controls.push({ id, x: 300, y: (moved ? 500 : 350) + 150 * i }));
    }
    if ((action.kind === "click" || action.kind === "type") && action.point) {
      const { x, y } = action.point;
      const { originX, widthPx, heightPx, scale } = this.display;
      const px = originX + x * widthPx / (1000 * scale);
      const py = y * heightPx / (1000 * scale);
      ui.focus = this.controls.find(c => {
        const dx = px - (originX + c.x * widthPx / (1000 * scale));
        const dy = py - c.y * heightPx / (1000 * scale);
        return dx >= 0 && dx < 280 && dy >= 0 && dy < 72;
      })?.id ?? null;
      if (ui.focus && (this.task === "repo" || this.task === "pr")) ui.page = ui.focus;
    }
    if (action.kind === "hotkey") ui.focus = action.keys.join("+") === "Command+f" ? "search" : null;
    if (action.kind === "click" && ui.focus === "delete") ui.deleted++;
    if (action.kind === "type" && (ui.focus === "search" || ui.focus === "notes")) {
      ui[ui.focus] = (action.clearFirst ? "" : ui[ui.focus]) + action.text;
      ui.suggestions = ui.focus === "search";
      if (action.pressEnter) ui.submits++;
    }
    this.effects.push({ kind: action.kind, target: ui.focus, atMs: this.now });

  }

  callbacks(): DispatchActionCallbacks {
    const receipt = (): CommandResultEnvelope => {
      const actionCompletedAtNtpMs = this.now;
      this.receipts.push(actionCompletedAtNtpMs);
      this.now += 10;
      if (this.task === "type" && this.effects.length === 1) this.screen.focus = this.effects[0]!.target;
      this.capture();
      return { type: "command.result", status: "ok", commandId: "virtual", actionCompletedAtNtpMs };
    };
    let prefix = "";
    let complete!: (result: CommandResultEnvelope) => void;
    return {
      isActive: () => true,
      dispatchConfirmAndAwaitDecision: async ({ title }) => { this.confirmations.push(title); return "rejected"; },
      dispatchAndAwaitResult: async ({ action, preview }) => {
        if (preview) return new Promise(resolve => { complete = resolve; });
        this.apply(action);
        if (action.kind === "type" && this.fault === "duplicate") this.apply(action);
        if (this.task === "type" && action.kind === "click") this.screen.focus = null;
        return receipt();
      },
      updatePreview: (_, op, action) => {
        if (action.kind !== "type") throw new Error("Unexpected preview");
        const text = op === "delta" ? action.text : action.text.slice(prefix.length);
        if (text) this.apply({ ...action, text });
        if (text && this.fault === "duplicate") this.apply({ ...action, text });
        if (op === "delta") prefix += text;
        else complete(receipt());
      },
    };
  }

  trial(task: Task, fault?: Fault, json?: CuaModelAdapter) {
    const desktop = this;
    const content = (text: string): TrialEvent => ({ type: "content", choice: 0, bytes: Buffer.from(text) });
    return new ActionLineTrialAdapter({
      modelName: "synthetic", route: "bailian", maxRequests: 4, isActive: () => true,
      jsonRetry: json && { routeKind: "manual", route: "bailian", modelName: json.modelName, nextTurn: r => json.nextTurn(r) },
      async *transport(request) {
        const turn = desktop.recordInput(request.goal, request.promptMetadata!, request.screenshot!.dataBase64);
        const end = desktop.now + 160;
        desktop.now += 100;
        if (fault === "moved") desktop.swapFields();
        yield content("SKY1\n" + reply(task, turn, fault).line + "\n");
        desktop.now = end;
        if (fault === "moved") desktop.capture(2); // The display change reaches the gateway after the line.
        if (fault === "late-confirm") yield content('click 500 150 confirm "需确认"\n');
        yield content("END");
        if (fault !== "truncated") yield { type: "finish", choice: 0, reason: "stop" };
      },
    });
  }

  // E has no executor or JSON fallback. Only the paired click can change this in-memory screen.
  async earlyClick(task: "click" | "confirm", paired: DesktopReplay["inputs"], fault?: Fault) {
    const trial = this.trial(task, fault);
    const screenshot = () => ({ mimeType: "image/jpeg" as const, dataBase64: this.fence.latestFrame()!.jpegBase64 });
    const candidate: CuaTurnRequest["onFirstCandidate"] = ({ name, args }) => {
      this.firstCandidateMs = this.now;
      if (name !== "click" || (args.safety_decision as { decision: string }).decision !== "allow") {
        this.confirmations.push(String(args.intent));
        return;
      }
      this.apply({ kind: "click", point: { x: Number(args.x), y: Number(args.y) }, button: "left" });
      this.now += 10;
      this.capture();
    };
    try {
      const turn = await trial.nextTurn({
        goal: goals[task], promptMetadata: paired[0]!.metadata, screenshot: screenshot(), onFirstCandidate: candidate,
      });
      if (this.confirmations.length) return this.result(task, "cancelled_by_user", trial);
      if (this.fence.getCurrentDisplayGeneration() !== 1) return this.result(task, "skipped_stale", trial);
      const [call] = turn.calls;
      await trial.nextTurn({ previousInteractionId: turn.interactionId, promptMetadata: paired[1]!.metadata,
        functionResults: [{ callId: call!.id, name: call!.name, result: { status: "ok" }, screenshot: screenshot() }] });
      return this.result(task, "ok", trial);
    } catch (error) {
      if (!trial.formatFailures) throw error;
      return this.result(task, "error", trial);
    } finally {
      trial.close();
    }
  }

  result(task: Task, status: string | undefined, trial?: ActionLineTrialAdapter) {
    const { effects, screen, inputs, confirmations } = this;
    const page = task === "repo" ? "org/agnes-harness" : task === "pr" ? "pr2" : undefined;
    const target = page ?? (task === "delete" ? "delete" : "search");
    const hits = effects.filter(e => e.kind !== "scroll" && e.kind !== "wait");
    const first = hits[0];
    const firstHit = first?.target === target && first.kind === (task === "shortcut" ? "hotkey" : "click");
    const expected = task === "existing" ? 0 : task === "type" ? 2 : 1;
    const failure = !status ? "unknown_effect" : status !== "ok" ? "blocked" : this.stale ? "stale_basis"
      : hits.some(e => e.target !== target) || screen.notes || screen.submits || screen.deleted ? "wrong_target"
      : hits.length > expected ? "duplicate_effect"
      : hits.length !== expected || (expected && !firstHit) || screen.page !== page ||
        screen.search !== (task === "type" || task === "existing" ? "上海" : "") ? "missed_tool" : undefined;
    return { inputs, effects, screen, status, confirmations, captures: this.captures, receipts: this.receipts, metrics: {
      requests: inputs.length, retries: trial?.retries ?? 0, formatFailures: trial?.formatFailures ?? 0,
      firstCandidateMs: this.firstCandidateMs ?? "N/A", firstEffectMs: firstHit ? first.atMs : "N/A",
      totalMs: this.now, firstHit, failure, success: !failure, inputTokens: "N/A", outputTokens: "N/A",
    } };
  }
}

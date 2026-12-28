import { CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DesktopTaskProgress,
  type DispatchActionCallbacks } from "../../src/cua-runner.js";
import { CausalFrameFence, type RecordedFrame } from "../../src/frame-fence.js";
import type { AXControl, CommandResultEnvelope, NormalizedPoint } from "../../src/protocol.js";

type Command = Parameters<DispatchActionCallbacks["dispatchAndAwaitResult"]>[0];
type Screen = { app: string; window: string; labels: string[] };
const region = { x1: 100, y1: 100, x2: 900, y2: 900 };
export const call = (name: string, args: CuaFunctionCall["args"]) => ({ id: name, name, args });
export const waitFor = (label: string, next: string) =>
  call("wait", { intent: "等待" + label, until: { label, expected: label, region, next } });
export const verify = (evidence: string, complete = false) =>
  call("goal_step", { evidence, complete, remaining: [] });

// Only the screenshot sent by CuaRunner is visible to the scripted model. Local reads
// and writes go to the independent desktop, including when a late response arrives.
export function replay<T extends Screen>(progress: DesktopTaskProgress, desktop: {
  view: () => T;
  decide: (screen: T, request: CuaTurnRequest) => CuaFunctionCall[];
  apply: (action: Command["action"], id: string) => void | "error" | Promise<void>;
  tree?: () => string;
  controls?: AXControl[];
  capture?: () => Pick<RecordedFrame, "changedRect" | "busyAnimation">;
  confirmActions?: boolean;
  document?: (id?: string) => CommandResultEnvelope["document"];
}) {
  const fence = new CausalFrameFence();
  const controller = new AbortController();
  const requests: CuaTurnRequest[] = [];
  const actions: Command[] = [];
  const phases: string[] = [];
  const reviews: number[] = [];
  const events: Parameters<NonNullable<Parameters<CuaRunner["run"]>[0]["onOperation"]>>[0][] = [];
  let frameId = 0, commands = 0;
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 5, confirmActions: desktop.confirmActions,
    adapter: {
      modelName: "offline",
      async nextTurn(request) {
        requests.push(request);
        const frame = request.screenshot ?? request.functionResults![0]!.screenshot!;
        const screen: T = JSON.parse(Buffer.from(frame.dataBase64, "base64").toString());
        return { interactionId: String(requests.length), calls: desktop.decide(screen, request) };
      },
    },
    callbacks: {
      async dispatchConfirmAndAwaitDecision() { throw new Error("Unexpected confirmation"); },
      async dispatchAndAwaitResult(command) {
        const { action, documentCheck, onDispatched, basisFrame } = command;
        const commandId = String(++commands);
        const result = { type: "command.result", commandId, status: "ok" } as const;
        if (action.kind === "inspect") {
          if (documentCheck) return { ...result, document: desktop.document!(documentCheck.writeCommandId) };
          const { app, window, labels } = desktop.view();
          return { ...result, axSnapshot: desktop.tree?.() ?? "TREE:\n" + labels.map(s => 'AXStaticText "' + s + '" @(500,500)').join("\n"),
            axControls: { frameId: basisFrame.frameId, displayGeneration: 1, activeDisplayId: 1,
              bundleId: app, lineageId: window, controls: desktop.controls ?? [] } };
        }
        actions.push(command);
        onDispatched?.(commandId);
        const actionCompletedAtNtpMs = frameId * 10 + 1;
        const receipt = desktop.apply(action, commandId);
        show();
        return { ...result, status: await receipt ?? "ok", actionCompletedAtNtpMs };
      },
    },
  });
  function show(changes: Partial<RecordedFrame> = {}) {
    const screen = desktop.view();
    const frame = { frameId: ++frameId, displayGeneration: 1, activeDisplayId: 1,
      frontmostBundleId: screen.app, captureNtpMs: frameId * 10, widthPx: 1440, heightPx: 900,
      jpegBase64: Buffer.from(JSON.stringify(screen)).toString("base64"), changedRect: region, ...desktop.capture?.(), ...changes };
    fence.recordFrame(frame);
    runner.notifyFrameRecorded(frame);
  }
  show();
  return {
    runner, progress, actions, requests, phases, reviews, events, controller, show,
    takeover() {
      const nack = { type: "input.nack", revision: 1, scope: "click", latestValidFrameId: frameId + 1,
        observedAtNtpMs: frameId * 10 + 1 } as const;
      fence.recordNack(nack);
      runner.notifyNack(nack);
    },
    run(maxSteps?: number) {
      return runner.run({ goal: progress.goal, progress, maxSteps, signal: controller.signal,
        onTaskWait: phase => { phases.push(phase); return true; },
        onOperation: e => { events.push(e); if (e.stage === "automation.review") reviews.push(e.step!); } });
    },
  };
}

// On a synthetic 9 × 10 board the referee checks endpoints against a fixed score sheet.
// The player never sees it and must derive a rook's next square from the current view.
const path = [
  0, 1, 2, 3, 4, 5, 6, 7, 8,
  17, 16, 15, 14, 13, 12, 11, 10, 9,
  18, 19, 20, 21, 22, 23, 24, 25, 26,
  35, 34, 33, 32, 31, 30,
];
export class Match {
  readonly moves: string[] = [];
  private readonly route: number[];
  pawn?: number;
  replies = 0;
  clock = 600;
  window = "game";
  selectedOnly = false;
  constructor(readonly side: "红" | "黑", readonly ending: string, readonly fastOnly = false) {
    this.route = path.map(square => side === "红" ? 89 - square : square);
    this.pawn = this.route[13];
  }

  get finished() { return this.moves.length === this.route.length - 1; }
  get ours() { return !this.finished && this.moves.length + Number(this.side === "黑") === this.replies; }
  get flipped() { return (this.side === "黑") !== (this.replies >= 7 && this.replies < 22); }
  get layout() { return this.replies < 13 ? { x: 160, y: 130, step: 80 } : { x: 290, y: 180, step: 70 }; }

  view = () => ({
    app: "offline.board", window: this.window, clock: this.clock, side: this.side, ours: this.ours,
    flipped: this.flipped, layout: this.layout, rook: this.route[this.moves.length]!, pawn: this.pawn,
    labels: [
      this.finished ? this.ending : this.ours ? "己方行棋" : "对方思考中",
      this.selectedOnly ? "已选中" : this.finished ? this.moves.at(-1) + " " + this.ending : this.moves.at(-1) ?? "",
      this.replies ? "对方车至 " + (89 - this.route[this.replies]!) : "",
    ],
  });

  reply() {
    if (this.finished || this.ours) throw new Error("Unexpected reply");
    this.replies++;
  }

  apply = (action: Command["action"]) => {
    if (action.kind !== "drag" || !this.ours || this.window !== "game") throw new Error("Out of turn");
    const square = (point: NormalizedPoint) => {
      const { x, y, step } = this.layout;
      const col = (point.x - x) / step, row = (point.y - y) / step;
      if (![col, row].every(Number.isInteger) || col < 0 || col > 8 || row < 0 || row > 9) throw new Error("Off board");
      const cell = col + 9 * row;
      return this.flipped ? 89 - cell : cell;
    };
    const from = square(action.from), to = square(action.to);
    if (from !== this.route[this.moves.length] || to !== this.route[this.moves.length + 1]) {
      throw new Error("Wrong move " + from + "-" + to);
    }
    const capture = to === this.pawn;
    if (capture) this.pawn = undefined;
    this.moves.push(from + "-" + to + (capture ? " 吃子" : ""));
    if (!this.finished && (this.fastOnly || this.moves.length % 4 === 0)) this.reply();
  };

  decide = (screen: ReturnType<Match["view"]>, request: CuaTurnRequest) => {
    const [status, record, opponent] = screen.labels;
    if (status!.startsWith("终局")) return [verify(record!, true)];
    const calls: CuaFunctionCall[] = [];
    if (request.functionResults?.some(r => r.name === "drag") && record !== "已选中") calls.push(verify(record!));
    else if (request.functionResults?.some(r => r.name === "wait")) calls.push(verify(opponent!));
    if (!screen.ours) return [...calls, waitFor("己方行棋", "确认棋谱和方向")];
    const { rook, layout, flipped, side } = screen;
    const row = Math.floor(rook / 9), col = rook % 9;
    const dx = row % 2 ? -1 : 1;
    const next = col + dx < 0 || col + dx > 8 ? rook + (side === "红" ? -9 : 9) : rook + dx;
    const point = (cell: number) => ({
      x: layout.x + (flipped ? 8 - cell % 9 : cell % 9) * layout.step,
      y: layout.y + (flipped ? 9 - Math.floor(cell / 9) : Math.floor(cell / 9)) * layout.step,
    });
    const from = point(rook), to = point(next);
    return [...calls, call("drag", { start_x: from.x, start_y: from.y, end_x: to.x, end_y: to.y,
      intent: "落子", expected_result: rook + "-" + next })];
  };
}

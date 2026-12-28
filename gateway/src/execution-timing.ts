import type { CommandResultStatus } from "./protocol.js";
import type { CuaRunOutcome, DesktopTaskProgress } from "./cua-runner.js";

// A successful command acknowledges input delivery. Only a readback closes the goal.
export function operationOutcome(result: CuaRunOutcome, task: DesktopTaskProgress) {
  if (task.paused === "uncertain" || task.pendingEffect) return { status: "uncertain", reason: "uncertain" };
  if (task.paused) return { status: "paused", reason: task.paused };
  if (result.status !== "ok") return { status: result.status, reason: result.reason ?? result.status };
  if (result.evidence) return { status: "success", reason: "completed", evidence: result.evidence };
  return result.executed === false || !task.lastCommand && !result.stepsExecuted
    ? { status: "not_executed", reason: "no_action" }
    : { status: "uncertain", reason: "uncertain" };
}

export type RouteKind = "manual" | "reuse" | "gemini" | "live";
export type ModelStage = "firstDelta" | "candidate" | "streamEnd";
type CommandStage = "dispatch" | "previewBegin" | "previewDelta" | "previewReady" | "result" | "effectUnknown";
type TimingStatus = CommandResultStatus | "approved" | "rejected" | "timeout";
export type CommandTiming = (stage: CommandStage, status?: TimingStatus) => void;

export type TimingSample = Readonly<{
  run: number;
  attempt: number;
  ordinal?: number;
  actionIndex?: number;
  routeKind: RouteKind;
  stage: ModelStage | CommandStage | "textAccepted" | "transcriptFinal" | "liveTool" |
    "runStart" | "basisSelected" | "inferStart" | "turnAccepted" | "confirmStart" |
    "confirmEnd" | "postFrame" | "nextInfer" | "runEnd";
  atMs: number;
  status?: TimingStatus;
  count?: number;
}>;

// The test harness owns one collector per connection. The gateway retains no samples.
export class TimingCollector {
  private readonly events: TimingSample[] = [];
  private next = 0;

  public readonly record = (sample: TimingSample): void => {
    this.events[this.next] = sample;
    this.next = (this.next + 1) % 256;
  };

  public get samples(): readonly TimingSample[] {
    return this.events.slice(this.next).concat(this.events.slice(0, this.next));
  }
}

let nextRun = 0;

export class ExecutionTiming {
  private readonly run = ++nextRun;
  private attempt = 0;
  private accepted = false;
  private closed = false;
  public timedOut = false;

  public constructor(
    private readonly record: (sample: TimingSample) => void,
    private readonly routeKind: RouteKind,
  ) {}

  public mark(
    stage: TimingSample["stage"],
    fields?: Pick<TimingSample, "ordinal" | "actionIndex" | "status" | "count">,
  ): void {
    if (this.closed) return;
    if (stage === "turnAccepted") this.accepted = true;
    if (stage === "runEnd") this.closed = true;
    try {
      this.record({
        run: this.run, attempt: this.attempt, routeKind: this.routeKind, stage, atMs: performance.now(),
        ordinal: fields?.ordinal, actionIndex: fields?.actionIndex, status: fields?.status, count: fields?.count,
      });
    } catch {
      // Measurement must never fail or replay a desktop operation.
    }
  }

  public beginAttempt(): (stage: ModelStage, ordinal?: number) => void {
    const attempt = ++this.attempt;
    this.accepted = false;
    if (attempt > 1) this.mark("nextInfer");
    this.mark("inferStart");
    return (stage, ordinal) => {
      if (this.attempt === attempt && !this.accepted) this.mark(stage, { ordinal });
    };
  }

  public command(ordinal?: number, actionIndex?: number): CommandTiming {
    const attempt = this.attempt;
    let deltaSeen = false;
    return (stage, status) => {
      if (this.attempt !== attempt) return;
      if (stage === "previewDelta") {
        if (deltaSeen) return;
        deltaSeen = true;
      }
      this.mark(stage, { ordinal, actionIndex, status });
    };
  }
}

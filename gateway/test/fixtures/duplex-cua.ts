import { isDeepStrictEqual } from "node:util";
import { isHighRiskIntent, mapCuaCallToDesktopActions, type CuaAbortReason, type CuaFunctionCall } from "../../src/cua-runner.js";
import type { RecordedFrame } from "../../src/frame-fence.js";
import type { CommandResultEnvelope, DesktopAction, InterruptionScope } from "../../src/protocol.js";
import { DesktopReplay } from "./desktop-replay.js";

type Stop = CuaAbortReason | InterruptionScope | "unsupported" | "revoked" | "disconnect" | "closed" | "profile" | "scope";
type Call = CuaFunctionCall & { ordinal: number };
type Identity = Pick<RecordedFrame, "frameId" | "displayGeneration" | "captureNtpMs">;
type Candidate = { basis: Identity; action: DesktopAction; confirm?: string };
type Outcome = CommandResultEnvelope | "unknown";

let runId = 0;

// Synthetic peer and client only. Each callback belongs to one inference, even if ordinals repeat.
export class DuplexCua {
  readonly desktop = new DesktopReplay();
  private readonly run = ++runId;
  private readonly fence = this.desktop.fence;
  private readonly identities: Identity[] = [];
  private transmitting?: RecordedFrame;
  private waiting?: RecordedFrame;
  private offered = 0;
  private changed = 0;
  private after = -1;
  private next = 1;
  private candidate?: Candidate;
  private result?: CommandResultEnvelope;
  private stopped?: Stop;
  private held = false;
  attempt = this.stream(1);
  writer?: { execute(prefix?: string): CommandResultEnvelope | undefined };
  confirmation?: { decide(approved: boolean): boolean };

  get sending() { return this.transmitting?.frameId; }
  get pending() { return this.waiting?.frameId; }
  get received() { return this.identities.slice(); }

  // Drive DesktopReplay's synthetic clock, controls and client independently of its scripted transport.
  capture(generation = this.fence.getCurrentDisplayGeneration()!) {
    this.desktop.now++;
    this.desktop["capture"](generation);
    return this.fence.latestFrame()!;
  }

  scroll() {
    this.desktop["swapFields"]();
    const frame = this.capture();
    this.changed = frame.frameId;
    return frame;
  }

  private stream(id: number) {
    const revision = this.fence.getLatestNackRevision();
    const active = (): boolean => this.attempt.id === id && !this.stopped && this.fence.getLatestNackRevision() === revision;
    return {
      id, active,
      onCandidate: (call: Call, basisId: number): boolean => active() && this.prepare(call, basisId),
      onCommit: (ordinal: number, basisId: number): boolean => active() && this.commit(ordinal, basisId),
      // A cancelled stream can still settle its own outstanding command.
      ack: (ordinal: number, outcome: Outcome): boolean => this.attempt.id === id && this.settle(ordinal, outcome),
      cancelAttempt: (reason: Stop) => { if (this.attempt.id === id) this.stop(reason); },
    };
  }

  private canOffer(frame: RecordedFrame) {
    return frame.frameId > this.offered && frame.captureNtpMs > this.after && !frame.isPeekingDisplay &&
      !frame.busyAnimation && isDeepStrictEqual(frame, this.fence.latestFrame());
  }

  offerFrame(frame: RecordedFrame, attempt: DuplexCua["attempt"]) {
    if (attempt !== this.attempt || !attempt.active() || attempt.id !== 1 || !this.canOffer(frame)) return false;
    this.enqueue(frame);
    return true;
  }

  private enqueue(frame: RecordedFrame) {
    this.offered = frame.frameId;
    if (this.transmitting) this.waiting = { ...frame };
    else this.transmitting = { ...frame };
  }

  receive(frameId: number, attempt: DuplexCua["attempt"], complete = true) {
    const sent = this.transmitting;
    if (attempt !== this.attempt || !attempt.active() || !sent || sent.frameId !== frameId) return false;
    this.transmitting = this.waiting;
    this.waiting = undefined;
    if (!complete) return false;
    const { captureNtpMs, displayGeneration } = sent;
    this.identities.push(Object.freeze({ frameId, captureNtpMs, displayGeneration }));
    if (this.identities.length > 16) this.identities.shift();
    return true;
  }

  private valid({ basis, action }: Candidate) {
    return basis.captureNtpMs > this.after && basis.frameId >= this.changed && !this.fence.changedSince(basis.frameId) &&
      this.fence.validateDispatch(basis.frameId, basis.displayGeneration, action).allowed;
  }

  private prepare(call: Call, basisId: number) {
    if (this.writer || this.confirmation || this.candidate || call.ordinal !== this.next) return false;
    const basis = this.identities.find(frame => frame.frameId === basisId);
    if (!basis) return false;
    const { actions, intent, safetyDecision } = mapCuaCallToDesktopActions(call.name, structuredClone(call.args));
    const [action] = actions;
    if (actions.length !== 1 || !action || !this.valid({ basis, action }) ||
        (safetyDecision && !["allow", "require_confirmation"].includes(safetyDecision.decision))) return false;
    const risk = isHighRiskIntent(action, intent);
    const confirm = risk.highRisk || safetyDecision?.decision === "require_confirmation";
    this.candidate = { basis, action, confirm: confirm ? safetyDecision?.explanation ?? risk.summary : undefined };
    return true;
  }

  private commit(ordinal: number, basisId: number) {
    const candidate = this.candidate;
    if (!candidate || ordinal !== this.next || candidate.basis.frameId !== basisId) return false;
    this.candidate = undefined;
    if (!this.identities.includes(candidate.basis) || !this.valid(candidate)) return false;
    if (candidate.confirm === undefined) return this.dispatch(candidate);
    this.desktop.confirmations.push(candidate.confirm);
    const prompt = { decide: (approved: boolean): boolean => {
      if (this.confirmation !== prompt) return false;
      this.confirmation = undefined;
      if (!approved) this.stop("tool_cancelled");
      return approved && this.attempt.active() && this.identities.includes(candidate.basis) &&
        this.valid(candidate) && this.dispatch(candidate);
    } };
    this.confirmation = prompt;
    return true;
  }

  private dispatch(candidate: Candidate) {
    const commandId = [this.run, this.attempt.id, this.next].join("/");
    const { action } = candidate;
    const command = { execute: (prefix?: string): CommandResultEnvelope | undefined => {
      if (this.writer !== command || this.result) return;
      if (prefix !== undefined && (action.kind !== "type" || !action.text.startsWith(prefix))) return;
      const valid = this.attempt.active() && this.valid(candidate);
      if (valid) {
        this.desktop["apply"](action.kind === "type" && prefix !== undefined ? { ...action, text: prefix } : action);
        if (action.kind === "hold" || action.kind === "release") this.held = action.kind === "hold";
      }
      this.result = { type: "command.result", commandId, status: valid ? "ok" : "skipped_stale",
        actionCompletedAtNtpMs: this.desktop.now, ...(prefix !== undefined && { partialTypedText: prefix }) };
      return { ...this.result };
    } };
    this.writer = command;
    return true;
  }

  private settle(ordinal: number, outcome: Outcome) {
    if (!this.writer || ordinal !== this.next || (outcome !== "unknown" && !isDeepStrictEqual(outcome, this.result))) return false;
    this.writer = undefined;
    this.result = undefined;
    this.next++;
    if (outcome === "unknown" || outcome.status !== "ok" || outcome.partialTypedText !== undefined) {
      this.stop("tool_cancelled");
    } else {
      this.after = outcome.actionCompletedAtNtpMs!;
      if (this.stopped || this.attempt.id === 2) this.stop(this.stopped ?? "closed");
    }
    return true;
  }

  private stop(reason: Stop) {
    if (!this.stopped || this.stopped === "unsupported") this.stopped = reason;
    this.transmitting = this.waiting = this.candidate = this.confirmation = undefined;
    this.identities.length = 0;
    // Client cleanup is independent of receipt delivery. The command still owns its writer slot.
    if (this.held) {
      this.desktop["apply"]({ kind: "release" });
      this.held = false;
    }
    this.after = this.desktop.now;
  }

  fallback(frame: RecordedFrame): DuplexCua["attempt"] | undefined {
    if (this.writer || this.stopped !== "unsupported" || this.attempt.id !== 1 ||
        this.fence.getLatestNackRevision() || !this.canOffer(frame)) return;
    this.stopped = undefined;
    this.next = 1;
    this.attempt = this.stream(2);
    this.enqueue(frame);
    return this.attempt;
  }
}

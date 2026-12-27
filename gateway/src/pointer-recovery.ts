import type { RecordedFrame } from "./frame-fence.js";
import type { AXControls, CommandResultEnvelope, InputNackEnvelope } from "./protocol.js";

interface Attempt {
  ordinal: number;
  basis: RecordedFrame;
  revision: number;
  controller: AbortController;
  signal: AbortSignal;
  streaming: boolean;
  closed: boolean;
  target?: Pick<AXControls, "activeDisplayId" | "bundleId" | "lineageId">;
  movement?: { revision: number; observedAtNtpMs: number; quietAt: number };
}

// One owner per opted-in manual task. The model and the task have separate cancellation lifetimes.
export class PointerRecovery {
  private attempt?: Attempt;
  private deadline?: NodeJS.Timeout;
  private expiresAt = 0;
  private phase: "original" | "retry" | "after" = "original";
  private dispatched = false;

  public constructor(
    private readonly parent: AbortController,
    private readonly maxSteps: () => number,
    private readonly timeoutMs: number,
    private readonly changed: (before: RecordedFrame, after: RecordedFrame) => boolean,
    private readonly isActive?: () => boolean,
  ) {}

  public begin(basis: RecordedFrame, revision: number, ax?: AXControls): Attempt {
    this.checkActive();
    const controller = new AbortController();
    const ordinal = (this.attempt?.ordinal ?? 0) + 1;
    const attempt: Attempt = {
      basis, revision, ordinal, controller, streaming: false, closed: false,
      signal: AbortSignal.any([this.parent.signal, controller.signal]),
    };
    if (!this.dispatched && !this.recovered && ordinal < this.maxSteps() && !basis.isPeekingDisplay &&
        !basis.busyAnimation && (basis.sentAtNtpMs ?? basis.captureNtpMs) >= basis.captureNtpMs &&
        basis.frontmostBundleId && ax?.bundleId === basis.frontmostBundleId &&
        (basis.activeDisplayId !== undefined || (basis.displays?.length ?? 0) < 2)) {
      const { activeDisplayId, bundleId, lineageId } = ax;
      attempt.target = { activeDisplayId, bundleId, lineageId };
    }
    this.attempt = attempt;
    return attempt;
  }

  public current(attempt: Attempt): boolean {
    if (this.attempt !== attempt || attempt.closed || attempt.signal.aborted) return false;
    this.checkPermission();
    return !attempt.signal.aborted;
  }

  public get guardsWrites(): boolean {
    return this.attempt?.streaming === true || this.recovered;
  }

  public get recovered(): boolean {
    return this.phase !== "original";
  }

  private get recovering(): boolean {
    return !!this.attempt?.movement || this.recovered;
  }

  public checkPermission(): void {
    if ((this.recovering || this.guardsWrites) && this.isActive && !this.isActive()) this.parent.abort("teardown");
  }

  public checkActive(): void {
    if (this.deadline && performance.now() >= this.expiresAt) this.parent.abort("pointer_timeout");
    this.checkPermission();
    this.parent.signal.throwIfAborted();
  }

  public dispatchedWrite(): void {
    this.dispatched = true;
  }

  public finishBatch(): void {
    if (this.guardsWrites) this.checkActive();
    if (this.phase === "retry") this.phase = "after";
  }

  public readonly uncertain = (): void => this.parent.abort("uncertain_effect");

  public observe(frame: RecordedFrame): void {
    const attempt = this.attempt;
    if (!attempt || (this.dispatched && this.phase !== "retry")) return;
    const { basis } = attempt;
    if (this.changed(basis, frame) || frame.isPeekingDisplay || frame.busyAnimation ||
        frame.activeDisplayId !== basis.activeDisplayId || frame.mouseDisplayId !== basis.mouseDisplayId ||
        frame.widthPx !== basis.widthPx || frame.heightPx !== basis.heightPx ||
        JSON.stringify(frame.displays) !== JSON.stringify(basis.displays)) {
      attempt.target = undefined;
      if (this.recovering) this.parent.abort("target_changed");
    }
  }

  public interrupt(nack: InputNackEnvelope): boolean {
    const attempt = this.attempt;
    if (!attempt || this.parent.signal.aborted || ((!attempt.streaming || attempt.closed) && !this.recovering)) return false;
    if (nack.scope === "pointer" && nack.revision <= (attempt.movement?.revision ?? attempt.revision)) return true;
    if (this.recovered || nack.scope !== "pointer" || !attempt.target || this.dispatched ||
        nack.observedAtNtpMs < (attempt.movement?.observedAtNtpMs ?? attempt.basis.captureNtpMs)) {
      if (this.recovering) this.parent.abort(nack.scope);
      return false;
    }
    const now = performance.now();
    if (!attempt.movement) {
      const budget = Math.min(3000, this.timeoutMs);
      this.expiresAt = now + budget;
      this.deadline = setTimeout(() => this.parent.abort("pointer_timeout"), budget);
    }
    attempt.movement = { revision: nack.revision, observedAtNtpMs: nack.observedAtNtpMs, quietAt: now + 600 };
    attempt.controller.abort("pointer");
    return true;
  }

  // A provider can ignore abort. Keep its settlement observed, but never overlap it with a retry.
  public async wait<T>(pending: Promise<T>): Promise<T> {
    const { signal } = this.parent;
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([pending, cancelled]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  public async verify(
    attempt: Attempt,
    latest: () => RecordedFrame | null,
    newer: (after: number) => Promise<RecordedFrame | null>,
    inspect: (frame: RecordedFrame) => Promise<CommandResultEnvelope>,
  ): Promise<RecordedFrame> {
    let frame: RecordedFrame | null;
    for (;;) {
      this.checkActive();
      const movement = attempt.movement!;
      const remaining = movement.quietAt - performance.now();
      if (remaining > 0) {
        let timer!: NodeJS.Timeout;
        try {
          await this.wait(new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); }));
        } finally {
          clearTimeout(timer);
        }
        continue;
      }
      frame = latest();
      if (frame && frame.frameId > attempt.basis.frameId && frame.captureNtpMs > movement.observedAtNtpMs &&
          (frame.sentAtNtpMs ?? frame.captureNtpMs) >= frame.captureNtpMs) break;
      await newer(frame?.frameId ?? attempt.basis.frameId);
    }
    this.observe(frame);
    this.checkActive();
    const target = attempt.target!;
    const movement = attempt.movement;
    const { status, axControls: ax } = await this.wait(inspect(frame));
    this.checkActive();
    if (status !== "ok" || ax?.frameId !== frame.frameId || ax.displayGeneration !== frame.displayGeneration ||
        ax.activeDisplayId !== target.activeDisplayId || ax.bundleId !== target.bundleId || ax.lineageId !== target.lineageId ||
        movement !== attempt.movement || latest()?.frameId !== frame.frameId) {
      this.parent.abort("unverified_target");
      this.parent.signal.throwIfAborted();
    }
    this.dispose();
    this.phase = "retry";
    return frame;
  }

  public dispose(): void {
    clearTimeout(this.deadline);
    this.deadline = undefined;
    if (this.attempt) this.attempt.closed = true;
  }
}

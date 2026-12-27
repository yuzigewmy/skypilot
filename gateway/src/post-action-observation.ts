import type { RecordedFrame } from "./frame-fence.js";
import type { AXControls, CommandResultEnvelope, NormalizedRect } from "./protocol.js";

export type ObservationTarget = Pick<AXControls, "activeDisplayId" | "lineageId" | "bundleId">;

export type ObservationInput = Readonly<{
  basis: RecordedFrame;
  completedAtNtpMs: number;
  waitMs: number;
  signal: AbortSignal;
  target?: ObservationTarget;
  getLatest: () => RecordedFrame | null;
  waitNewer: (after: number, ms: number, signal: AbortSignal) => Promise<RecordedFrame | null>;
  stillCurrent: () => boolean;
  changed: (before: RecordedFrame, after: RecordedFrame) => boolean;
  inspectLocal?: (frame: RecordedFrame, signal: AbortSignal) => Promise<CommandResultEnvelope | undefined>;
}>;

export interface ObservationResult {
  frame: RecordedFrame | null;
  local?: CommandResultEnvelope;
  needsInspect: boolean;
  reason: "timeout" | "immediate" | "serial" | "overlap" | "replaced" | "discarded";
}

export function sameTaskSurface(frame: RecordedFrame, basis: RecordedFrame): boolean {
  return frame.displayGeneration === basis.displayGeneration && frame.activeDisplayId === basis.activeDisplayId &&
    frame.frontmostBundleId === basis.frontmostBundleId && !frame.isPeekingDisplay;
}

type TaskChange = { status: "changed"; frame: RecordedFrame; changed?: NormalizedRect } | { status: "expired" | "cancelled" };

export function waitForTaskChange(input: Pick<ObservationInput, "basis" | "signal" | "getLatest" | "stillCurrent"> & {
  region: NormalizedRect;
  checkLatest?: boolean;
  hasLabel?: boolean;
  duringDecision?: Pick<RecordedFrame, "changedRect" | "busyAnimation">[];
  timeoutMs: number;
  noticeMs?: number;
  subscribe: (cb: (frame: RecordedFrame) => void) => () => void;
  onNotice: () => void;
  inspect?: (frame: RecordedFrame, signal: AbortSignal) => Promise<"matched" | "unmatched" | "different_window" | "unavailable">;
}): Promise<TaskChange> {
  const { basis, region, signal, inspect } = input;
  const current = () => !signal.aborted && input.stillCurrent();
  return new Promise<TaskChange>(resolve => {
    let latest = basis;
    let settled: NodeJS.Timeout | undefined;
    let reading: AbortController | undefined;
    let unsubscribe: (() => void) | undefined;
    let finished = false;
    const finish = (result: TaskChange) => {
      finished = true;
      clearTimeout(settled);
      clearTimeout(notice);
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
      unsubscribe?.();
      reading?.abort();
      resolve(result);
    };
    const cancel = () => finish({ status: "cancelled" });
    const deadline = setTimeout(() => finish({ status: current() ? "expired" : "cancelled" }), input.timeoutMs);
    const notice = setTimeout(() => current() ? input.onNotice() : cancel(), input.noticeMs ?? 120_000);

    const check = async (changed?: NormalizedRect) => {
      if (!current()) return cancel();
      const read = reading = new AbortController();
      const state = await inspect?.(latest, read.signal).catch(() => "unavailable");
      if (read.signal.aborted) return;
      if (!current() || state === "different_window") return cancel();
      if (state === "matched" || changed && state !== "unmatched") finish({ status: "changed", frame: latest, changed });
    };
    const consider = (frame: Pick<RecordedFrame, "changedRect" | "busyAnimation">) => {
      const rect = frame.changedRect;
      if (!rect || rect.x1 >= region.x2 || rect.x2 <= region.x1 || rect.y1 >= region.y2 || rect.y2 <= region.y1) return;
      // FrameChangeGate uses a 16 × 10 grid. Ignore pointer-sized deltas below a capture block.
      if (rect.x2 - rect.x1 < 1000 / 16 && rect.y2 - rect.y1 < 1000 / 10) return;
      clearTimeout(settled);
      reading?.abort();
      // Static samples are suppressed. One quiet heartbeat also filters once-a-second updates.
      if (!frame.busyAnimation) settled = setTimeout(check, 1500, rect);
      else if (input.hasLabel) settled = setTimeout(check, 1500);
    };
    const observe = (frame: RecordedFrame | null) => {
      if (finished) return;
      if (!current()) return cancel();
      if (!frame || frame.frameId <= latest.frameId) return;
      if (!sameTaskSurface(frame, basis)) return cancel();
      latest = frame;
      consider(frame);
    };
    input.duringDecision?.forEach(consider);
    signal.addEventListener("abort", cancel, { once: true });
    observe(input.getLatest());
    if (finished) return;
    unsubscribe = input.subscribe(observe);
    if (finished) return unsubscribe();
    observe(input.getLatest());
    if (!finished && input.checkLatest && latest.frameId > basis.frameId && !latest.busyAnimation) {
      clearTimeout(settled);
      void check();
    }
  });
}

// The runner supplies only frames admitted by its CausalFrameFence, including the client completion clock.
export async function observePostAction(input: ObservationInput): Promise<ObservationResult> {
  const { basis, signal, target, inspectLocal, waitMs } = input;
  const latest = () => {
    if (signal.aborted || !input.stillCurrent()) return null;
    const frame = input.getLatest();
    return frame && frame.frameId > basis.frameId && frame.captureNtpMs > input.completedAtNtpMs &&
      frame.displayGeneration === basis.displayGeneration && frame.activeDisplayId === basis.activeDisplayId
      ? frame : null;
  };
  const timeout = { frame: null, reason: "timeout", needsInspect: true } as const;
  if (!latest() && !signal.aborted) await input.waitNewer(basis.frameId, waitMs, signal);
  const first = latest();
  if (!first) return timeout;
  if (waitMs < 200 || input.changed(basis, first)) {
    return { frame: first, reason: "immediate", needsInspect: true };
  }

  const settling = input.waitNewer(first.frameId, Math.min(320, waitMs), signal);
  const sameWindow = (frame: RecordedFrame) => !frame.busyAnimation && !frame.isPeekingDisplay &&
    frame.frontmostBundleId === target?.bundleId &&
    (frame.activeDisplayId === target?.activeDisplayId ||
      (frame.activeDisplayId === undefined && (frame.displays?.length ?? 0) < 2));
  if (!target || !inspectLocal || !sameWindow(first)) {
    await settling;
    return { frame: latest(), reason: "serial", needsInspect: true };
  }

  // Keep private reads out of SemanticResolver until the selected frame and window are verified.
  // Both reads share the same deadline. A late reply cannot install a snapshot or reject unobserved.
  const child = new AbortController();
  const readSignal = AbortSignal.any([signal, child.signal]);
  const timer = setTimeout(() => child.abort(), waitMs);
  const cancelled = new Promise<undefined>(resolve =>
    readSignal.addEventListener("abort", () => resolve(undefined), { once: true }));
  const speculative = new AbortController();
  const read = (frame: RecordedFrame, signal: AbortSignal) => Promise.race([
    inspectLocal(frame, signal).catch(() => undefined), cancelled,
  ]);
  try {
    const pending = read(first, AbortSignal.any([readSignal, speculative.signal]));
    await settling;
    const selected = latest();
    if (!selected) return timeout;
    const replaced = selected.frameId !== first.frameId;
    if (replaced) speculative.abort();
    const result = !sameWindow(selected) || readSignal.aborted ? undefined :
      await (replaced ? read(selected, readSignal) : pending);
    const frame = latest();
    const ax = result?.axControls;
    if (!frame || frame.frameId !== selected.frameId || readSignal.aborted ||
        result?.status !== "ok" || !result.axSnapshot ||
        ax?.frameId !== frame.frameId || ax.displayGeneration !== frame.displayGeneration ||
        ax.activeDisplayId !== target.activeDisplayId || ax.lineageId !== target.lineageId ||
        ax.bundleId !== target.bundleId) {
      return { frame, reason: "discarded", needsInspect: false };
    }
    return { frame, local: result, reason: replaced ? "replaced" : "overlap", needsInspect: false };
  } finally {
    clearTimeout(timer);
    child.abort();
  }
}

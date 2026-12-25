import type { RecordedFrame } from "./frame-fence.js";
import type { AXControls, CommandResultEnvelope } from "./protocol.js";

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

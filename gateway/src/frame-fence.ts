import {
  getActionFenceCategory,
  type DesktopAction,
  type DisplaySummary,
  type InterruptionScope,
  type NormalizedRect,
} from "./protocol.js";

export interface RecordedFrame {
  frameId: number;
  captureNtpMs: number;
  sentAtNtpMs?: number;
  displayGeneration: number;
  jpegBase64: string;
  widthPx: number;
  heightPx: number;
  changedRect?: NormalizedRect;
  busyAnimation?: boolean;
  frontmostBundleId?: string;
  activeBrowser?: string;
  supportsApplicationOpened?: boolean;
  displays?: DisplaySummary[];
  activeDisplayId?: number;
  mouseDisplayId?: number;
  isPeekingDisplay?: boolean;
}

export interface RecordedNack {
  revision: number;
  latestValidFrameId: number;
  scope?: InterruptionScope;
  observedAtNtpMs?: number;
}

export type FenceValidationResult =
  | { allowed: true }
  | { allowed: false; reason: "skipped_stale" };

export class CausalFrameFence {
  private currentFrame: RecordedFrame | null = null;
  private currentDisplayGeneration: number | null = null;
  private currentGenerationMinFrameId = 1;
  private minimumValidFrameId = 1;
  private lastEscapeMinimumFrameId = 0;
  private latestNackRevision = 0;
  private lastChangedFrameId = 0;

  public recordFrame(meta: RecordedFrame): void {
    if (
      !Number.isSafeInteger(meta.frameId) ||
      meta.frameId < 1 ||
      !Number.isSafeInteger(meta.displayGeneration) ||
      meta.displayGeneration < 1 ||
      !Number.isSafeInteger(meta.captureNtpMs) ||
      meta.captureNtpMs < 0
    ) {
      return;
    }

    if (this.currentFrame !== null && meta.frameId <= this.currentFrame.frameId) {
      return;
    }

    if (
      this.currentDisplayGeneration !== null &&
      meta.displayGeneration < this.currentDisplayGeneration
    ) {
      return;
    }

    if (
      this.currentDisplayGeneration === null ||
      meta.displayGeneration > this.currentDisplayGeneration
    ) {
      this.currentDisplayGeneration = meta.displayGeneration;
      this.currentGenerationMinFrameId = meta.frameId;
      this.minimumValidFrameId = Math.max(this.minimumValidFrameId, meta.frameId);
    }

    if (meta.changedRect) this.lastChangedFrameId = meta.frameId;
    this.currentFrame = { ...meta };
  }

  public recordNack(nack: RecordedNack): void {
    if (
      !Number.isSafeInteger(nack.revision) ||
      nack.revision < 1 ||
      !Number.isSafeInteger(nack.latestValidFrameId) ||
      nack.latestValidFrameId < 0
    ) {
      return;
    }

    if (nack.revision > this.latestNackRevision) {
      this.latestNackRevision = nack.revision;
    }

    this.minimumValidFrameId = Math.max(
      this.minimumValidFrameId,
      nack.latestValidFrameId,
    );
    if (nack.scope === "escape") {
      this.lastEscapeMinimumFrameId = Math.max(
        this.lastEscapeMinimumFrameId,
        nack.latestValidFrameId,
      );
    }
  }

  public validateDispatch(
    basisFrameId: number,
    displayGeneration: number,
    action: DesktopAction,
  ): FenceValidationResult {
    const category = getActionFenceCategory(action);
    if (category === "exempt") {
      return { allowed: true };
    }

    if (
      this.currentDisplayGeneration === null ||
      !Number.isSafeInteger(displayGeneration) ||
      displayGeneration !== this.currentDisplayGeneration ||
      !Number.isSafeInteger(basisFrameId) ||
      basisFrameId < this.currentGenerationMinFrameId
    ) {
      return { allowed: false, reason: "skipped_stale" };
    }

    if (category === "annotation") {
      if (basisFrameId < this.lastEscapeMinimumFrameId) {
        return { allowed: false, reason: "skipped_stale" };
      }
      return { allowed: true };
    }

    if (basisFrameId < this.minimumValidFrameId) {
      return { allowed: false, reason: "skipped_stale" };
    }

    return { allowed: true };
  }

  public latestFrame(after?: { frameId: number; completedAtNtpMs: number }): RecordedFrame | null {
    const frame = this.currentFrame;
    if (!frame) return null;
    if (after) {
      // Both timestamps come from the client. Transport can deliver an old capture after completion.
      const sent = frame.sentAtNtpMs ?? frame.captureNtpMs;
      const captureLag = Math.max(0, sent - frame.captureNtpMs);
      if (frame.frameId <= after.frameId || sent - after.completedAtNtpMs <= captureLag) return null;
    }
    return { ...frame };
  }

  public changedSince(frameId: number): boolean {
    return this.lastChangedFrameId > frameId;
  }

  public getMinimumValidFrameId(): number {
    return this.minimumValidFrameId;
  }

  public getCurrentGenerationMinFrameId(): number {
    return this.currentGenerationMinFrameId;
  }

  public getLastEscapeMinimumFrameId(): number {
    return this.lastEscapeMinimumFrameId;
  }

  public getCurrentDisplayGeneration(): number | null {
    return this.currentDisplayGeneration;
  }

  public getLatestNackRevision(): number {
    return this.latestNackRevision;
  }
}

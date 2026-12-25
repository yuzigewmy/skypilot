import type { TimingSample } from "./execution-timing.js";

export type ExecutionPolicy = Readonly<{
  timing?: (sample: TimingSample) => void;
  recoverPointer?: boolean;
  prepareFirst?: boolean;
  creditRenderWait?: boolean;
  visualOverlap?: boolean;
}>;

export type TrialOutput = "json" | "dsl-shadow" | "dsl-trial";

import { expect, it, vi } from "vitest";
import { CuaRunner } from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));

it.each(["unique", "ambiguous", "cancelled", "interrupted", "denied"] as const)(
  "uses the Spotlight index after a localized application name misses (%s)", async scenario => {
    const fence = new CausalFrameFence();
    const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 10, widthPx: 1440, heightPx: 900,
      jpegBase64: "desktop", frontmostBundleId: "com.apple.finder", supportsApplicationOpened: true };
    fence.recordFrame(frame);
    const controller = new AbortController();
    const path = "/Applications/Example Player.app";
    run.mockReset().mockRejectedValueOnce(Object.assign(new Error("open failed"), {
      stderr: "Unable to find application named '示例 播放器'\n",
    })).mockImplementationOnce(async () => {
      if (scenario === "cancelled") controller.abort();
      if (scenario === "interrupted") fence.recordNack({ revision: 1, latestValidFrameId: 1 });
      return { stdout: path + "\0" + (scenario === "ambiguous" ? "/Applications/Other.app\0" : "") };
    }).mockResolvedValue({});
    const dispatch = vi.fn(async () => ({ type: "command.result", commandId: "c",
      status: scenario === "denied" ? "blocked_safety" : "ok" } as const));
    const applicationOpened = vi.fn();
    const runner = new CuaRunner({ fence, freshFrameTimeoutMs: 5, adapter: { modelName: "test", nextTurn: vi.fn() },
      callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn(), applicationOpened } });
    const result = await runner.openApplicationOrUrl({ appName: "示例 播放器" }, frame, controller.signal);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(scenario === "denied" ? 0 : scenario === "unique" ? 3 : 2);
    if (scenario !== "denied") {
      expect(run.mock.calls[1]![0]).toBe("/usr/bin/mdfind");
      const query = run.mock.calls[1]![1].at(-1);
      expect(query).toContain("com.apple.application-bundle");
      expect(query).toContain("示例 播放器");
      expect(query).toContain("示例播放器");
    }
    if (scenario === "unique") {
      expect(run.mock.calls[2]!.slice(0, 2)).toEqual(["/usr/bin/open", ["-a", path]]);
      expect(result.status).toBe("ok");
      expect(applicationOpened).toHaveBeenCalledOnce();
    } else {
      expect(result.status).not.toBe("ok");
      expect(applicationOpened).not.toHaveBeenCalled();
      if (scenario === "ambiguous") expect(result.detail).toContain("多个同名应用");
    }
  },
);

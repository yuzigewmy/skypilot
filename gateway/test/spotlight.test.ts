import { expect, it, vi } from "vitest";
import { CuaRunner } from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));

it.each(["launching", "ready", "peeking", "failed"])("openThenInspect uses direct open without Spotlight (%s)", async phase => {
  const fence = new CausalFrameFence();
  const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 10, widthPx: 1440, heightPx: 900,
    jpegBase64: "desktop", frontmostBundleId: "com.apple.finder", supportsApplicationOpened: true };
  fence.recordFrame(frame);
  run.mockReset().mockImplementation(async () => {
    if (phase === "failed") throw new Error("Launch Services refused the request");
    if (phase !== "launching") fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 20,
      frontmostBundleId: "com.apple.Maps", isPeekingDisplay: phase === "peeking" });
    return {};
  });
  const dispatch = vi.fn(async () => ({ type: "command.result", status: "ok", commandId: "authorize" } as const));
  const applicationOpened = vi.fn();
  const nextTurn = vi.fn();
  const runner = new CuaRunner({ fence, adapter: { modelName: "test", nextTurn },
    callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn(), applicationOpened } });
  const result = runner.openApplicationOrUrl({ appName: "地图" }, frame, new AbortController().signal);
  if (phase === "failed") await expect(result).rejects.toThrow("Launch Services refused");
  else expect((await result).receipt).toEqual(phase === "ready"
    ? { kind: "success", text: "地图已打开" } : { kind: "info", text: "已请求打开地图" });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: { kind: "authorize_open", appName: "Maps" } }));
  expect(run.mock.calls.map(c => c.slice(0, 2))).toEqual([["/usr/bin/open", ["-a", "Maps"]]]);
  expect(applicationOpened).toHaveBeenCalledTimes(phase === "failed" ? 0 : 1);
  expect(nextTurn).not.toHaveBeenCalled();
});

it.each(["unique", "ambiguous", "same name", "cancelled", "interrupted", "denied"] as const)(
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
      return { stdout: path + "\0" + (scenario === "ambiguous" ? "/Applications/Other.app\0" :
        scenario === "same name" ? "/System/Applications/Example Player.app\0" : "") };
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
      if (scenario === "ambiguous" || scenario === "same name") expect(result.detail).toContain("多个同名应用");
    }
  },
);

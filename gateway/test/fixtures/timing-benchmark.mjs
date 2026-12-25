// Run after "npm --prefix gateway run build". Every response, picture and click is local and synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { CuaRunner } from "../../dist/cua-runner.js";
import { TimingCollector } from "../../dist/execution-timing.js";
import { CausalFrameFence } from "../../dist/frame-fence.js";
import { Gpt62SolCuaAdapter } from "../../dist/openai-cua.js";

const rounds = 1000;
const warmup = 10;
const click = { index: 0, id: "target", function: {
  name: "click", arguments: JSON.stringify({ x: 315, y: 422, intent: "Select row", done: true }),
} };
const body = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [click] } }] }) +
  '\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n';

async function measure(enabled) {
  const controller = new AbortController();
  const collector = new TimingCollector();
  const fence = new CausalFrameFence();
  const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 100, widthPx: 1440, heightPx: 900, jpegBase64: "QUJD" };
  let requests = 0, images = 0, effects = 0, ends = 0;
  const runner = new CuaRunner({
    fence,
    execution: enabled ? { timing(sample) {
      collector.record(sample);
      if (sample.stage === "runEnd") ends++;
    } } : undefined,
    adapter: new Gpt62SolCuaAdapter({
      apiKey: "fixture", modelName: "fixture", baseUrl: "https://example.invalid", reasoningEffort: "low",
      requireCompleteResponse: true,
      async fetchImpl(_url, init) {
        requests++;
        images += init.body.split("data:image/jpeg;base64,QUJD").length - 1;
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    }),
    callbacks: {
      async dispatchAndAwaitResult({ action, onTiming }) {
        assert.equal(action.kind, "click");
        onTiming?.("dispatch");
        if (action.point.x === 315 && action.point.y === 422) effects++;
        onTiming?.("result", "ok");
        return { type: "command.result", status: "ok", commandId: "test" };
      },
      dispatchConfirmAndAwaitDecision: assert.fail,
    },
  });
  const step = async () => {
    fence.recordFrame({ ...frame, frameId: requests + 1 });
    const start = performance.now();
    const result = await runner.run({ goal: "Select row", signal: controller.signal });
    const elapsed = performance.now() - start;
    assert.equal(result.status, "ok");
    return elapsed;
  };
  const cold = await step();
  for (let i = 1; i < warmup; i++) await step();
  await setImmediate();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const cpu = process.cpuUsage();
  const times = [];
  for (let i = 0; i < rounds; i++) {
    times.push(await step());
    await setImmediate();
  }
  const used = process.cpuUsage(cpu);
  global.gc();
  const heapDelta = process.memoryUsage().heapUsed - before;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(process.getActiveResourcesInfo().includes("Timeout"), false);
  for (const count of [requests, images, effects]) assert.equal(count, rounds + warmup);
  assert.equal(ends, enabled ? rounds + warmup : 0);
  assert.equal(collector.samples.length, enabled ? 256 : 0);
  times.sort((a, b) => a - b);
  return { enabled, rounds, cold, p50: times[rounds / 2 - 1], p95: times[rounds * 0.95 - 1],
    cpuMs: (used.user + used.system) / 1000, peakKiB: process.resourceUsage().maxRSS, heapDelta };
}

if (process.argv[2]) {
  console.log(JSON.stringify(await measure(process.argv[2] === "on")));
} else {
  for (const mode of ["off", "on", "on", "off"]) {
    const output = execFileSync(process.execPath, ["--expose-gc", import.meta.filename, mode], { encoding: "utf8" });
    process.stdout.write(output);
  }
}

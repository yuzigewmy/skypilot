import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CuaRunner, Gemini4HydrogenCuaAdapter, type ConfirmDecisionOutcome, type CuaFunctionCall, type CuaModelAdapter,
  type CuaTurnRequest, type CuaTurnResponse, type DesktopTaskProgress, type DispatchActionCallbacks,
} from "../src/cua-runner.js";
import { createDocumentWork, recordWorkStep, verifyDocumentAction } from "../src/document-work.js";
import { applyGoalScope, citedGoalResult, readSelection, requiresGoalVerification, requestedItems, requestedScope, verifyGoalStep } from "../src/goal-progress.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
import type { TimingSample } from "../src/execution-timing.js";
import { launchMacApplication, launchMacUrl } from "../src/macos-open.js";
import type { CommandResultEnvelope, InputNackEnvelope } from "../src/protocol.js";
import { TaskCheckpointStore } from "../src/task-store.js";
import { Gpt62SolCuaAdapter } from "../src/openai-cua.js";

vi.mock("../src/macos-open.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/macos-open.js")>(),
  launchMacApplication: vi.fn(), launchMacUrl: vi.fn(),
}));

type Dispatch = Parameters<DispatchActionCallbacks["dispatchAndAwaitResult"]>[0];
const frame: RecordedFrame = {
  frameId: 10, captureNtpMs: 100, sentAtNtpMs: 105, displayGeneration: 1,
  frontmostBundleId: "test.maps", widthPx: 1440, heightPx: 900, jpegBase64: "picture-10",
};
const call = (name: string, args: CuaFunctionCall["args"] = {}) => ({ id: name, name, args });
const click = (x: number, done = true) => call("click", { x, y: 300, done });
const reply = (...calls: CuaFunctionCall[]): CuaTurnResponse => ({ interactionId: "batch", calls });
const receipt = (changes: Partial<CommandResultEnvelope> = {}): CommandResultEnvelope =>
  ({ type: "command.result", commandId: "synthetic", status: "ok", ...changes });
const ax = (basis: RecordedFrame) => ({
  frameId: basis.frameId, displayGeneration: basis.displayGeneration, activeDisplayId: 7,
  lineageId: "private-window", bundleId: basis.frontmostBundleId, controls: [],
});
const typed = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function desktop(options: {
  adapter?: CuaModelAdapter;
  routeKind?: CuaModelAdapter["routeKind"];
  stream?: boolean;
  enabled?: boolean;
  timing?: (sample: TimingSample) => void;
  initial?: Partial<RecordedFrame>;
  freshFrameTimeoutMs?: number;
  taskStore?: TaskCheckpointStore;
  callbacks?: Partial<DispatchActionCallbacks>;
} = {}) {
  const fence = new CausalFrameFence();
  fence.recordFrame({ ...frame, ...options.initial });
  const turns: (CuaTurnRequest & ReturnType<typeof deferred<CuaTurnResponse>>)[] = [];
  const commands: Dispatch[] = [];
  const writes: number[][] = [];
  const controller = new AbortController();
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, freshFrameTimeoutMs: options.freshFrameTimeoutMs,
    postActionFrameWaitMs: 5, execution: { recoverPointer: options.enabled ?? true, timing: options.timing },
    taskStore: options.taskStore,
    adapter: options.adapter ?? {
      modelName: "test", routeKind: options.routeKind ?? "manual",
      nextTurn(request) {
        const next = { ...request, ...deferred<CuaTurnResponse>() };
        turns.push(next);
        if (options.stream !== false) request.onStreamStart?.();
        return next.promise;
      },
    },
    callbacks: {
      dispatchConfirmAndAwaitDecision: async () => "approved",
      ...options.callbacks,
      async dispatchAndAwaitResult(command) {
        commands.push(command);
        const { basisFrame, action } = command;
        if (action.kind === "click") writes.push([basisFrame.frameId, action.point.x]);
        const custom = options.callbacks?.dispatchAndAwaitResult?.(command);
        if (custom) return custom;
        return receipt(action.kind === "inspect" ? {
          axControls: ax(basisFrame), axSnapshot: "TREE: private-" + basisFrame.frameId,
          reticleJpegBase64: "old-crop",
        } : {});
      },
    },
  });
  function show(frameId = 11, changes: Partial<RecordedFrame> = {}) {
    const next = { ...frame, ...options.initial, frameId, captureNtpMs: frameId * 10,
      sentAtNtpMs: frameId * 10 + 5, jpegBase64: "picture-" + frameId, ...changes };
    fence.recordFrame(next);
    runner.notifyFrameRecorded(next);
  }
  function nack(revision = 1, scope: InputNackEnvelope["scope"] = "pointer", latestValidFrameId = 11, observedAtNtpMs = 108 + revision) {
    const event = { type: "input.nack", revision, latestValidFrameId, scope, observedAtNtpMs } as const;
    fence.recordNack(event);
    runner.notifyNack(event);
  }
  const start = (maxSteps = 3, allowPointerRecovery = true) =>
    runner.run({ goal: "Find the map", signal: controller.signal, maxSteps, allowPointerRecovery });
  return { controller, runner, turns, commands, writes, show, nack, start };
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); });
afterEach(() => {
  const remaining = vi.getTimerCount();
  vi.useRealTimers();
  expect(remaining).toBe(0);
});

it.each([
  ["点击所有蓝色按钮", true], ["按顺序点击列表中的项目，最多执行12步", true], ["勾选这些选项", true],
  ["不要保存，先勾选14个选项", true], ["不要发送，把这些文件按月份归类", true],
  ["选中一个目录里的14个文件", true], ["然后再点一下第一个结果", false],
  ["点击第一个结果，告诉我作者是谁", true], ["点击第一个结果，向下滚动", true],
  ["然后再点一下第一个结果，然后导出", true], ["then click the first item", false],
] as const)("recognizes the actual remaining request in %s", (goal, expected) => {
  expect(requiresGoalVerification(goal)).toBe(expected);
});

it("counts distinct same-title controls once on the same surface", () => {
  const task: DesktopTaskProgress = { goal: "不要提交，勾选一个组中的两个选项" };
  expect(requestedItems(task.goal)).toBe(2);
  const rows = (state: number) => [200, 300].map(y => 'AXCheckBox "启用" value="' + state + '" @(200,' + y + ')').join("\n");
  expect(readSelection(task, rows(0), rows(1))).toBe(true);
  expect(task.verifiedItems?.size).toBe(2);
});

it.each([
  ["选择前两项并导出", "导出失败", false],
  ["选择前两项并导出", "请选择保存位置", false],
  ["选择前两项并导出", "导出中", false],
  ["打开资料，找到作者，再查看作品列表", "张三的作品列表正在加载", false],
  ["选择前两项并导出", "已导出", true],
  ["打开地图并搜索上海", "网络断开", false],
  ["点击第一项，向下滚动", "文档内容", false],
  ["点击第一项，告诉我作者是谁", "文档内容", false],
  ["点击第一项，告诉我作者是谁", "作者：张三", true],
  ["打开地图并搜索上海", "上海搜索结果", true],
  ["打开资料，找到作者，再查看作品列表", "李四的作品列表", false],
  ["打开资料，找到作者，再查看作品列表", "张三的作品列表", true],
  ["导出14份报告", "已导出1份", false],
  ["导出14份报告", "已导出14份", true],
] as const)("checks the final visible result of %s against %s", (goal, evidence, expected) => {
  const task: DesktopTaskProgress = { goal, lastVerified: goal.includes("找到作者") ? "作者：张三" : undefined };
  if (goal.startsWith("选择")) {
    const rows = (value: number) => ["alpha", "beta"].map(t => 'AXRow "' + t + '" value="' + value + '"').join("\n");
    expect(readSelection(task, rows(0), rows(1))).toBe(false);
    expect(task.remaining?.join("")).toContain("导出");
  }
  expect(verifyGoalStep(task, { complete: true, remaining: [], evidence }, {
    frameId: 12, action: "click", after: 'TREE:\nAXStaticText "' + evidence + '"',
  })).toBe(expected);
});

it("keeps the original multi-part goal and thirteen outstanding items despite first-click done", async () => {
  const progress: DesktopTaskProgress = { goal: "依次勾选十四个选项", currentStep: "点击第一项" };
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      return action.kind === "inspect" ? receipt({
        axSnapshot: 'TREE:\nAXCheckBox "alpha" value="' + (basisFrame.frameId === 10 ? "0" : "1") + '"',
        axControls: ax(basisFrame),
      }) : receipt({ actionCompletedAtNtpMs: 105 });
    },
  } });
  const result = d.runner.run({ goal: progress.currentStep!, progress });
  await tick();
  expect(d.turns[0]!.goal).toBe(progress.goal);
  d.turns[0]!.resolve(reply(click(200)));
  d.show();
  await tick(10);
  expect(d.turns[1]!.promptMetadata).toContain("13");
  expect(d.turns[1]!.promptMetadata).toContain(progress.goal);
  expect(progress.completed).not.toBe(true);
  d.turns[1]!.resolve({ ...reply(), outputText: "都完成了" });
  expect((await result).receipt?.kind).toBe("paused");
  expect(d.writes).toEqual([[10, 200]]);
});

it.each([
  ["visible", "资料", "作者作品列表", "作者作品列表", "查看作品列表", true],
  ["unrelated", "资料", "资料", "作者作品列表", "查看作品列表", false],
  ["stale", "作者作品列表", "作者作品列表", "作者作品列表", "查看作品列表", false],
  ["different author", "资料", "李四的作品列表", "李四的作品列表", "查看张三的作品列表", false],
  ["matching author", "资料", "张三的作品列表", "张三的作品列表", "查看张三的作品列表", true],
  ["unrelated change", "资料", "网络断开", "网络断开", "查看作品列表", false],
  ["trailing restriction", "资料", "网络断开", "网络断开", "查看作品列表，不要发送。", false],
  ["no selection", "资料", "网络断开", "网络断开", "勾选前14个选项", false],
] as const)("requires a current visible result for the whole goal (%s)", async (_, before, after, evidence, last, complete) => {
  const progress: DesktopTaskProgress = { goal: "打开资料，找到作者，再" + last };
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      return action.kind === "inspect" ? receipt({
        axControls: ax(basisFrame),
        axSnapshot: 'TREE:\nAXWindow "' + (basisFrame.frameId > 10 ? after : before) + '"',
      }) : receipt({ actionCompletedAtNtpMs: 105 });
    },
  } });
  const result = d.runner.run({ goal: progress.goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(click(300)));
  d.show(11, { changedRect: { x1: 5, x2: 80, y1: 5, y2: 80 } });
  await tick(10);
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence, x: 20, y: 20, complete: true })));
  await tick(10);
  d.turns[2]?.resolve(reply());
  const outcome = await result;
  expect(outcome.receipt?.kind).toBe(complete ? "success" : "paused");
  expect(progress.completed).toBe(complete);
  expect(d.writes).toHaveLength(1);
});

it.each(["伪造完成", "后续操作", "目标切换"])("will not finish on an intermediate selection (%s)", async mode => {
  const goal = mode === "伪造完成" ? "勾选前 14 个选项" : "勾选前 2 个选项，然后将结果导出";
  const progress: DesktopTaskProgress = { goal };
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      const checked = basisFrame.frameId > 10;
      const snapshot = ["alpha", "beta"].map(item => 'AXCheckBox "' + item + '" value="' + (checked ? "1" : "0") + '"').join("\n");
      return action.kind === "inspect" ? receipt({
        axSnapshot: "TREE:\n" + snapshot,
        axControls: { ...ax(basisFrame), lineageId: mode === "目标切换" && checked ? "new" : "old" },
      }) : receipt({ actionCompletedAtNtpMs: 105 });
    },
  } });
  const result = d.runner.run({ goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(click(100)));
  d.show();
  await tick(10);
  expect(d.turns).toHaveLength(2);
  if (mode === "目标切换") expect(progress.lastVerified).toBeUndefined();
  if (mode !== "目标切换") {
    d.turns[1]!.resolve(reply(call("goal_step", { evidence: 'AXCheckBox "alpha" value="1"', remaining: [], complete: true })));
    await tick(10);
    d.turns[2]?.resolve(reply());
  } else d.turns[1]!.resolve(reply());
  expect((await result).receipt?.kind).toBe("paused");
  expect(progress.completed).toBe(false);
});

function checkList(total: number, maxSteps?: number, fault?: "same" | "alternate" | "errors") {
  const progress: DesktopTaskProgress = { goal: "依次勾选前 " + total + " 个选项" };
  const selected = new Set<number>();
  const events: { stage: string; reason?: string }[] = [];
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      if (action.kind === "inspect") {
        const rows = Array.from({ length: total }, (_, i) =>
          'AXCheckBox "item-' + i + '" value="' + (selected.has(i) ? "1" : "0") + '" @(100,' + (i * 10 + 10) + ')');
        return receipt({ axControls: ax(basisFrame), axSnapshot: "TREE:\n" + rows.join("\n") });
      }
      if (action.kind === "click" && !fault) {
        if (action.point.x === 950) for (let i = 0; i < total; i++) selected.add(i);
        else selected.add((action.point.x - 50) / 15);
      }
      return receipt({ status: fault === "errors" ? "error" : "ok", actionCompletedAtNtpMs: basisFrame.captureNtpMs + 5 });
    },
  } });
  const result = d.runner.run({ goal: progress.goal, maxSteps, progress, allowPointerRecovery: true,
    signal: d.controller.signal, onOperation: e => events.push(e) });
  async function advance(i: number, last = false) {
    const callIndex = fault === "same" ? 0 : fault === "alternate" ? i % 2 : i;
    const turn = d.turns.at(-1)!;
    turn.resolve(reply(click(50 + 15 * callIndex, last)));
    d.show(11 + i);
    await tick(10);
  }
  return { ...d, result, selected, progress, events, advance };
}

it.each([[12, undefined, 12], [14, undefined, 14], [30, undefined, 30], [54, undefined, 54],
  [14, 12, 12], [12, 12, 12], [54, 72, 50]] as const)(
  "checks every result in a batch of %s with explicit limit %s", async (total, limit, expected) => {
    const d = checkList(total, limit);
    await tick();
    for (let i = 0; i < expected && d.turns[i]; i++) await d.advance(i);
    expect(d.turns).toHaveLength(expected);
    const result = await d.result;
    expect(result.receipt?.kind).toBe(total === expected ? "success" : "paused");
    expect(d.progress.paused).toBe(total === expected ? undefined : "step_limit");
    expect(d.progress.verifiedItems?.size).toBe(expected);
    expect(d.selected.size).toBe(expected);
    expect(d.writes).toHaveLength(expected);
    expect(d.progress.requests).toBe(expected);
  },
);

it.each(["same", "alternate", "errors"] as const)("pauses a stalled batch early (%s)", async fault => {
  const d = checkList(30, undefined, fault);
  await tick();
  for (let i = 0; i < 3 && d.turns[i]; i++) await d.advance(i);
  expect(d.turns.length).toBeLessThanOrEqual(3);
  expect(d.turns[2]?.promptMetadata).toMatch(/different|another|换/u);
  expect((await d.result).receipt?.kind).toBe("paused");
  expect(d.progress.paused).toBe("stalled");
  expect(d.events).toContainEqual(expect.objectContaining({ stage: "automation.limit", reason: "stalled" }));
});

it.each([
  ["screenshot first", 5, 2], ["inspect first", 5, 2], ["manage", 6, 2],
  ["three reads", 3, 0], ["repeated read", 3, 1], ["failed read", 3, 1],
  ["no result", 4, 2], ["failed click", 3, 1], ["window", 3, 1],
  ["pending", 3, 1], ["limit", 3, 1], ["time", 3, 1],
] as const)("counts complementary opening views once before selecting a source and destination (%s)", async (mode, rounds, clicks) => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    const progress: DesktopTaskProgress = { goal: "选择素材，放入目录，然后打开预览" };
    let selected = false, placed = false;
    const d = desktop({ taskStore, callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame, onDispatched }) {
        if (action.kind === "inspect") return receipt({
          status: mode === "failed read" && d.turns.length === 2 ? "error" : "ok",
          axControls: { ...ax(basisFrame), lineageId: mode === "window" && selected ? "other" : "list" },
          axSnapshot: 'TREE:\nAXButton "素材"' + (placed ? '\nAXButton "预览已打开"' : ""),
        });
        onDispatched?.("synthetic");
        if (action.kind === "click" && action.point.x === 100) selected = true;
        if (action.kind === "click" && action.point.x === 200 && selected && mode !== "no result") placed = true;
        return receipt({ status: mode === "failed click" ? "error" : "ok", actionCompletedAtNtpMs: basisFrame.captureNtpMs + 5 });
      },
    } });
    const shot = call("take_screenshot"), inspect = call("inspect_active_window");
    const plan = mode === "inspect first" ? [inspect, shot] : [shot, mode === "repeated read" ? shot : inspect];
    if (mode === "manage") plan.push(call("manage_task", { action: "activate", title: "整理素材" }));
    if (mode === "three reads") plan.push(shot);
    plan.push(mode === "pending" ? call("click", { x: 100, y: 300, expected_result: "已提交" }) : click(100, false),
      click(200, false), call("goal_step", { evidence: "预览已打开", complete: true }));
    const done = d.runner.run({ goal: progress.goal, progress, maxSteps: mode === "limit" ? 3 : undefined });
    await tick();
    for (const [i, step] of plan.entries()) {
      if (!d.turns[i]) break;
      if (i === 2 && mode === "time") await tick(600_001);
      if (step.name === "click") expect(progress.facts?.size).toBe(0);
      d.turns[i]!.resolve(reply(step));
      await tick();
      if (step.name === "click") d.show(11 + i);
      await tick(10);
    }
    const result = await done;
    expect(d.turns).toHaveLength(rounds);
    expect(progress.requests).toBe(rounds);
    expect(d.writes).toHaveLength(clicks);
    if (rounds >= 5) expect(result.receipt?.kind).toBe("success");
    else expect(progress.paused).toBe(mode === "pending" ? "uncertain" :
      mode === "limit" ? "step_limit" : mode === "time" ? "active_time" : "stalled");
  } finally {
    taskStore.close();
  }
});

it("distinguishes a negated citation from a label or a separate clause containing a negation", () => {
  const labels = ["清单甲", "未归档清单"];
  expect(citedGoalResult("尚未结束。新增“清单甲”“未归档清单”。", labels)).toBe("未归档清单");
  expect(citedGoalResult("列表无“未归档清单”。", labels)).toBeUndefined();
});

it.each(["verified", "quoted", "ignored", "unconfirmed", "processing", "unchanged", "pending"])(
  "prompts for new results after activating a task and two clicks (%s)", async mode => {
    const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
    try {
      const progress: DesktopTaskProgress = { goal: "选择目录，生成清单，最后打开预览" };
      const verified = mode === "verified" || mode === "quoted";
      const labels = ["目录"];
      const d = desktop({ taskStore, callbacks: {
        async dispatchAndAwaitResult({ action, basisFrame, onDispatched }) {
          if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame),
            axSnapshot: "TREE:\n" + labels.map(label => 'AXButton "' + label + '"').join("\n") });
          onDispatched?.("synthetic");
          if (action.kind === "click" && action.point.x === 200 && mode !== "unchanged") {
            labels.push(...(mode === "processing" ? ["处理中"] : mode === "pending" ? ["已提交"] : ["清单甲", "清单乙"]));
          }
          if (action.kind === "click" && action.point.x === 300 && verified) labels.push("预览已打开");
          return receipt({ actionCompletedAtNtpMs: basisFrame.captureNtpMs + 5 });
        },
      } });
      const done = d.runner.run({ goal: progress.goal, progress });
      await tick();
      d.turns[0]!.resolve(reply(call("manage_task", { action: "activate", title: "整理目录" })));
      await tick(10);
      expect(d.turns[1]!.functionResults?.[0]?.result.status).toBe("ok");
      async function advance(i: number, ...calls: CuaFunctionCall[]) {
        d.turns[i]!.resolve(reply(...calls));
        await tick();
        d.show(10 + i, { changedRect: { x1: 10, x2: 900, y1: 30, y2: 800 } });
        await tick(10);
      }
      await advance(1, click(100, false));
      await advance(2, mode === "pending" ? call("click", { x: 200, y: 300, expected_result: "已提交" }) : click(200, false));
      const prompt = d.turns[3]!.promptMetadata!;
      expect(progress.lastVerified).toBeUndefined();
      expect(prompt).not.toMatch(/AXButton|清单甲|清单乙/);
      if (verified || mode === "ignored" || mode === "unconfirmed") {
        expect(prompt).toMatch(/goal_step first.*verbatim.*remaining.*same batch/i);
        expect(prompt).not.toContain("No new result twice");
      } else expect(prompt).toContain("No new result twice");
      if (verified) {
        const evidence = mode === "quoted" ? "新增“清单甲”“清单乙”，可以继续。" : "清单甲";
        await advance(3, call("goal_step", { evidence, complete: false, remaining: ["核对预览"] }), click(300, false));
        expect(progress.lastVerified).toBe(mode === "quoted" ? "清单乙" : "清单甲");
        expect(d.turns[4]!.promptMetadata).toContain("核对预览");
        expect(d.turns[4]!.promptMetadata).toContain("goal_step first");
        d.turns[4]!.resolve(reply(call("goal_step", { evidence: "预览已打开", complete: true, remaining: [] })));
      } else if (mode === "unconfirmed" || mode === "pending") {
        const evidence = mode === "pending" ? "新增“已提交”。" : "未出现的条目";
        await advance(3, call("goal_step", { evidence, complete: false }), click(300, false));
        expect(progress.lastVerified).toBeUndefined();
      } else await advance(3, click(300, false));
      expect((await done).receipt?.kind).toBe(verified ? "success" : "paused");
      expect(d.turns).toHaveLength(verified ? 5 : 4);
      expect(d.writes).toHaveLength(mode === "pending" ? 2 : 3);
    } finally {
      taskStore.close();
    }
  });

it.each([
  "exact", "same batch", "wrong evidence", "wrapped", "retry", "cancel", "takeover",
  "earlier click", "earlier hover", "after inspect", "visible at inspect", "after goal_step",
  "wrong result", "partial", "stale", "seen", "processing", "inferred", "window", "command", "failed", "limit", "time",
])("checks a pending submission once at the stall boundary only for its new literal result (%s)", async mode => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    const progress: DesktopTaskProgress = { goal: "选择目录，生成清单，最后打开预览" };
    const label = mode === "inferred" ? "提交" : mode === "processing" ? "处理中" : "已生成清单甲";
    if (mode === "seen") progress.facts = new Set(["test.maps:list:" + label]);
    const labels = mode === "stale" ? ["目录", label] : ["目录"];
    const d = desktop({ taskStore, stream: false, callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame, onDispatched }) {
        if (action.kind === "inspect") return receipt({
          axControls: { ...ax(basisFrame), lineageId: mode === "window" && labels.length > 1 ? "other" : "list" },
          axSnapshot: "TREE:\n" + labels.map(text => 'AXButton "' + text + '"').join("\n"),
        });
        const submit = action.kind === "click" && action.point.x === 200;
        onDispatched?.(submit ? "submit" : "select");
        const earlier = action.kind === "move" || action.kind === "click" && action.point.x === 150;
        if (earlier || submit && !mode.startsWith("earlier") && mode !== "visible at inspect") labels.push(label, "其他条目");
        return receipt({ commandId: submit ? mode === "command" ? "unrelated" : "submit" : "select",
          status: submit && mode === "failed" ? "error" : "ok", actionCompletedAtNtpMs: basisFrame.captureNtpMs + 5 });
      },
    } });
    const done = d.runner.run({ goal: progress.goal, progress, signal: d.controller.signal, maxSteps: mode === "limit" ? 4 : undefined });
    await tick();
    d.turns[0]!.resolve(reply(call("take_screenshot")));
    await tick(10);
    d.turns[1]!.resolve(reply(call("manage_task", { action: "activate", title: "整理目录" })));
    await tick(10);
    d.turns[2]!.resolve(reply(click(100, false)));
    d.show(11);
    await tick(10);
    if (mode === "time") await tick(600_001);
    const submit = call("click", { x: 200, y: 300, intent: "提交",
      expected_result: mode === "inferred" ? undefined : mode === "wrong result" ? "已生成清单乙" : mode === "partial" ? "已生成" : label });
    if (mode === "visible at inspect") labels.push(label, "其他条目");
    const before = mode === "earlier click" ? click(150, false) : mode === "earlier hover" ? call("move", { x: 150, y: 300 }) :
      mode.endsWith("inspect") ? call("inspect_active_window") : mode === "after goal_step" ? call("goal_step", { evidence: "目录" }) : undefined;
    d.turns[3]!.resolve(before ? reply(before, submit) : reply(submit));
    d.show(12);
    if (mode.startsWith("earlier")) {
      await tick();
      d.show(13);
    }
    await tick(10);
    expect(progress.lastVerified).toBeUndefined();
    expect(progress.facts?.size).toBe(mode === "seen" ? 1 : 0);
    expect(progress.pendingEffect?.commandId).toBe("submit");
    const verified = ["exact", "same batch", "after inspect", "after goal_step"].includes(mode);
    const check = verified || ["wrong evidence", "wrapped", "retry", "cancel", "takeover"].includes(mode);
    expect(d.turns).toHaveLength(check ? 5 : 4);
    if (check) {
      expect(d.turns[4]!.promptMetadata).toContain("Use goal_step once");
      expect(d.turns[4]!.promptMetadata).not.toMatch(/AXButton|其他条目/);
      if (mode === "cancel") d.controller.abort("tool_cancelled");
      if (mode === "takeover") d.nack(1, "click", 13, 125);
      const evidence = mode === "wrapped" ? "新增“" + label + "”。" : mode === "wrong evidence" ? "其他条目" : label;
      const verify = call("goal_step", { evidence, complete: false, remaining: ["打开预览"] });
      d.turns[4]!.resolve(mode === "retry" ? reply(submit, verify) : mode === "same batch" ? reply(verify, submit) : reply(verify));
      await tick(10);
    }
    if (verified) {
      expect(progress.pendingEffect).toBeUndefined();
      expect(progress.lastVerified).toBe(label);
      if (mode === "same batch") expect(d.turns[5]!.functionResults?.[1]?.result.status).toBe("skipped_stale");
      d.turns[5]!.resolve(reply());
    } else {
      expect(progress.pendingEffect?.commandId).toBe("submit");
      expect(progress.lastVerified).toBeUndefined();
    }
    const result = await done;
    expect(d.turns).toHaveLength(verified ? 6 : check ? 5 : 4);
    expect(d.writes).toEqual([[10, 100], ...mode === "earlier click" ? [[11, 150]] : [], [mode.startsWith("earlier") ? 12 : 11, 200]]);
    if (mode === "cancel" || mode === "takeover") expect(result.status).toBe("cancelled_by_user");
    else if (!verified) expect(progress.paused).toBe("uncertain");
  } finally {
    taskStore.close();
  }
});

it.each(["stop", "takeover", "steer", "window", "app", "inactive", "changed", "unavailable", "unchanged", "heartbeat", "visual", "ordinary",
  "explicit diff", "explicit unchanged"])(
  "rechecks ownership after the local observation before a batched submission (%s)", async mode => {
    const progress: DesktopTaskProgress = { goal: "选择报表，再提交到资料夹" };
    const explicit = mode.startsWith("explicit");
    const localReads: boolean[] = [];
    const d = desktop({ stream: false, callbacks: {
      isActive: () => mode !== "inactive" || !localReads.length,
      async dispatchAndAwaitResult({ action, basisFrame }) {
        if (action.kind !== "inspect") {
          d.show(10 + d.writes.length + Number(mode === "heartbeat" && d.writes.length === 2));
          return receipt({ actionCompletedAtNtpMs: basisFrame.captureNtpMs + 1 });
        }
        if (d.writes.length === 1) {
          localReads.push(!!action.localOnly);
          if (explicit && !action.localOnly) return receipt({
            axControls: { ...ax(basisFrame), lineageId: "list" }, axSnapshot: mode === "explicit diff" ? "DIFF: selected" : "[unchanged]",
          });
          if (mode === "stop") d.controller.abort("tool_cancelled");
          if (mode === "takeover") d.nack(1, "click", 12, 115);
          if (mode === "steer") progress.steering = "先别提交";
          if (mode === "unavailable") return receipt({ status: "error" });
          if (mode === "heartbeat") d.show(12);
          if (mode === "changed") d.show(12, { changedRect: { x1: 100, x2: 350, y1: 210, y2: 320 } });
          if (mode === "app") d.show(12, { frontmostBundleId: "other" });
        }
        if (mode === "visual") return receipt();
        return receipt({ axSnapshot: mode === "unchanged" && d.writes.length === 1 ? "[unchanged]" : 'TREE:\nAXButton "报表"', axControls: {
          ...ax(basisFrame), lineageId: mode === "window" && d.writes.length ? "other" : "list",
        } });
      },
    } });
    const done = d.runner.run({ goal: progress.goal, progress, signal: d.controller.signal, maxSteps: 2 });
    await tick();
    const second = mode === "ordinary" ? click(200, false) : call("click", { x: 200, y: 300, expected_result: "已提交" });
    d.turns[0]!.resolve(reply(click(100, false), ...(explicit ? [call("inspect_active_window")] : []), second));
    await tick(10);
    const submitted = mode === "visual" || mode === "heartbeat" || explicit;
    expect(d.writes.map(w => w[1])).toEqual(submitted || mode === "ordinary" ? [100, 200] : [100]);
    expect(localReads).toEqual(mode === "visual" || mode === "ordinary" ? [] : explicit ? [false, true] : [true]);
    expect(progress.pendingEffect?.expected).toBe(submitted ? "已提交" : undefined);
    if (mode === "steer") expect(d.turns[1]!.promptMetadata).toContain("先别提交");
    d.turns[1]?.resolve(reply());
    const result = await done;
    if (mode === "stop" || mode === "takeover") expect(result.status).toBe("cancelled_by_user");
    else expect(result.receipt?.kind).toBe("paused");
  });

it("counts active model time, checks the last effect and asks before continuing a costly task", async () => {
  const d = checkList(30);
  await tick(600_001);
  await d.advance(0);
  expect(d.turns).toHaveLength(1);
  expect(d.progress.verifiedItems?.size).toBe(1);
  expect((await d.result).receipt?.kind).toBe("paused");
  expect(d.progress.paused).toBe("active_time");
  expect(d.progress.activeMs).toBeGreaterThanOrEqual(600_000);
});

it.each([11, 12, 13, 49, 50, 51])("keeps interruption and correction ownership at round %s", async boundary => {
  for (const change of ["stop", "correct", "pointer"]) {
    const d = checkList(60);
    await tick();
    for (let i = 0; i < boundary - 1 && d.turns[i]; i++) await d.advance(i);
    expect(d.turns).toHaveLength(boundary);
    if (change === "stop") d.controller.abort("tool_cancelled");
    else if (change === "correct") d.progress.steering = "改成左边那一组";
    else d.nack(1, "pointer", 9 + boundary, 96 + 10 * boundary);
    d.turns.at(-1)!.resolve(reply(click(970)));
    await tick(10);
    if (change === "correct") {
      expect(d.turns.at(-1)!.promptMetadata).toContain(d.progress.steering);
      d.turns.at(-1)!.resolve(reply());
    }
    const result = await d.result;
    expect(result.receipt?.kind).not.toBe("success");
    expect(d.writes).toHaveLength(boundary - 1);
  }
});

it.each(["sent", "unrelated", "other window", "same batch", "opponent", "navigation", "navigation then count", "lost reply"])(
  "binds a one-time effect to the original target before the next action (%s)", async mode => {
    const navigation = mode.startsWith("navigation");
    const progress: DesktopTaskProgress = { goal: navigation
      ? mode === "navigation" ? "搜索蓝图，然后点击第一项" : "搜索蓝图，然后勾选前2个选项" : "提交当前操作，然后点击第一项" };
    const expected = navigation ? "蓝图" : mode === "opponent" ? "等待对方" : "已发送";
    const label = mode === "unrelated" || mode === "opponent" ? "其他消息" : navigation ? "蓝图搜索结果" : expected;
    const d = desktop({ callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame, onDispatched }) {
        if (action.kind !== "inspect") {
          onDispatched?.("command-1");
          return receipt({ commandId: "command-1", status: mode === "lost reply" ? "error" : "ok", actionCompletedAtNtpMs: 105 });
        }
        return receipt({
          axControls: { ...ax(basisFrame), lineageId: mode === "other window" && basisFrame.frameId > 10 ? "unrelated" : "primary" },
          axSnapshot: 'TREE:\nAXStaticText "' + (basisFrame.frameId === 10 ? "ready" : label) + '"',
        });
      },
    } });
    const result = d.runner.run({ goal: progress.goal, progress, maxSteps: 3 });
    await tick();
    const submit = navigation ? call("type", { text: "蓝图", press_enter: true, intent: "搜索蓝图" }) :
      call("click", { x: 50, y: 300, intent: mode === "opponent" ? "完成这一步落子" : "确认发送", expected_result: expected });
    d.turns[0]!.resolve(reply(submit, ...mode === "same batch" ? [submit] : []));
    d.show(11);
    await tick(8);
    if (d.turns[1]) {
      expect(progress.pendingEffect?.commandId).toBe(navigation ? undefined : "command-1");
      d.turns[1].resolve(reply(call("goal_step", { evidence: label, complete: false }), click(400, false)));
      d.show(12);
      await tick(8);
    }
    d.turns[2]?.resolve(reply());
    await tick(10);
    const outcome = await result;
    const verified = mode === "sent" || navigation;
    expect(d.commands.filter(c => c.action.kind !== "inspect")).toHaveLength(verified ? 2 : 1);
    if (verified) {
      expect(progress.submitted).toBeFalsy();
      expect(progress.pendingEffect).toBeUndefined();
    } else {
      expect(outcome.receipt?.kind).toBe("paused");
      expect(progress.paused).toBe("uncertain");
    }
  },
);

it.each([
  ["点击提交", "未提交成功"], ["发送这条消息", "发送中"], ["点击提交", "提交失败"], ["点击提交", "提交按钮"],
  ["确认支付订单", "未支付"], ["落子到D4", "落子失败"], ["发送", "已发送失败", "已发送"],
] as const)("does not replay %s on a non-result (%s)", async (intent, evidence, expected_result?: string) => {
  const progress: DesktopTaskProgress = { goal: "先处理当前项目，然后查看结果" };
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      return action.kind === "inspect" ? receipt({
        axSnapshot: 'TREE:\nAXStaticText "' + (basisFrame.frameId === 10 ? "ready" : evidence) + '"',
        axControls: ax(basisFrame),
      }) : receipt({ actionCompletedAtNtpMs: 105 });
    },
  } });
  const result = d.runner.run({ goal: progress.goal, progress, maxSteps: 2 });
  const send = call("click", { x: 300, y: 300, intent, expected_result });
  await tick();
  d.turns[0]!.resolve(reply(send));
  d.show(11);
  await tick(10);
  d.turns[1]?.resolve(reply(call("goal_step", { evidence, complete: false }), send));
  d.show(12);
  await tick(30);
  const outcome = await result;
  expect(d.writes).toHaveLength(1);
  expect(outcome.receipt?.kind).toBe("paused");
  expect(progress.paused).toBe("uncertain");
  expect(progress.lastVerified).toBeUndefined();
});

it.each(["single", "timer", "stale", "text", "wrong recipient"])(
  "does not keep trying an unchanged outcome (%s)", async mode => {
    const goal = mode === "single" ? "点击第一个结果" : mode === "wrong recipient" ? "向张三发送消息，然后查看结果" :
      mode === "text" ? "输入测试结果，然后打开预览" : "依次勾选前14个选项";
    const progress: DesktopTaskProgress = { goal };
    const d = desktop({ callbacks: {
      async dispatchAndAwaitResult({ action, basisFrame }) {
        if (action.kind === "inspect") {
          const label = mode === "wrong recipient" && basisFrame.frameId > 10 ? "李四：已发送" : "倒计时" + (110 - basisFrame.frameId) + "秒";
          return receipt({ axControls: ax(basisFrame), axSnapshot: 'TREE:\nAXCheckBox "alpha" value="0"\nAXStaticText "' + label + '"' });
        }
        return receipt({ status: mode === "stale" ? "skipped_stale" : mode === "single" ? "error" : "ok" });
      },
    } });
    const result = d.runner.run({ goal, progress });
    await tick();
    for (let i = 0; i < 3 && d.turns[i]; i++) {
      const evidence = mode === "wrong recipient" ? "李四：已发送" : "倒计时" + (100 - i) + "秒";
      const step = mode === "text" ? call("type", { text: "测试结果", press_enter: false }) :
        mode === "wrong recipient" ? call("click", { x: 500, y: 300, intent: "向张三发送消息" }) : click(100 + i % 2 * 250, false);
      d.turns[i]!.resolve(reply(...(i && ["timer", "wrong recipient"].includes(mode)
        ? [call("goal_step", { evidence, complete: false })] : []), step));
      d.show(11 + i);
      await tick(20);
    }
    expect(d.turns.length).toBeLessThanOrEqual(3);
    const outcome = await result;
    expect(outcome.receipt?.kind).toBe("paused");
    if (mode === "text" || mode === "wrong recipient") expect(d.commands.filter(c => c.action.kind !== "inspect")).toHaveLength(1);
    if (mode === "timer") expect(progress.lastVerified).toBeUndefined();
  },
);

it("blocks duplicate submission within a single ordinary action batch", async () => {
  const progress: DesktopTaskProgress = { goal: "提交订单" };
  const d = desktop();
  const run = d.runner.run({ goal: progress.goal, progress, maxSteps: 1 });
  const submit = call("click", { x: 300, y: 300, intent: "点击提交", expected_result: "已提交", done: true });
  await tick();
  d.turns[0]!.resolve(reply(submit, submit));
  await tick(3000);
  expect(d.writes).toHaveLength(1);
  expect((await run).receipt?.kind).toBe("paused");
  expect(progress.paused).toBe("uncertain");
});

it.each([["send", "sent"], ["pay", "paid"], ["提交", "提交成功"]])(
  "matches confirmed %s to the current command", (expected, evidence) => {
    const task: DesktopTaskProgress = { goal: "处理这两项任务", pendingEffect: { commandId: "1", expected, frameId: 1 } };
    const view = { frameId: 2, after: evidence, commandId: "1" };
    expect(verifyGoalStep(task, { complete: false, evidence }, view)).toBe(true);
    expect(task.pendingEffect).toBeUndefined();
  },
);

it.each(["last allowed", "time spent"])("checks the original budget after pointer recovery (%s)", async mode => {
  const d = checkList(2, 2);
  if (mode === "time spent") d.progress.activeMs = 599_999;
  await tick(5);
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(150)));
  await tick(600);
  if (mode === "time spent") {
    expect(d.turns).toHaveLength(1);
    expect((await d.result).receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("active_time");
    return;
  }
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(click(950)));
  d.show(12);
  await tick(10);
  expect((await d.result).receipt?.kind).toBe("success");
  expect(d.progress.requests).toBe(2);
  expect(d.progress.retries).toBe(1);
  expect(d.writes).toEqual([[11, 950]]);
});

it.each(["observation", "new target"])("keeps a %s resumable at the explicit last step", async reason => {
  const progress: DesktopTaskProgress = { goal: "依次选中全部项目" };
  const d = desktop();
  const result = d.runner.run({ goal: progress.goal, progress, maxSteps: 1 });
  await tick();
  if (reason === "new target") progress.goal += "，然后查看详情";
  d.turns[0]!.resolve(reply(reason === "observation" ? call("take_screenshot") : click(50)));
  await tick(10);
  const outcome = await result;
  expect(d.turns).toHaveLength(1);
  expect(d.writes).toHaveLength(0);
  expect(outcome).toMatchObject({ status: "ok", receipt: { kind: "paused" } });
  expect(progress.paused).toBe("step_limit");
});

it.each(["frame timeout", "model error"])("keeps a submitted effect uncertain after %s", async fault => {
  const progress: DesktopTaskProgress = { goal: "先提交，然后查看状态" };
  const d = desktop({ freshFrameTimeoutMs: 10, callbacks: {
    async dispatchAndAwaitResult({ action, basisFrame }) {
      return action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) :
        receipt({ commandId: "commit", actionCompletedAtNtpMs: 105 });
    },
  } });
  const result = d.runner.run({ goal: progress.goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 500, y: 300, intent: "点击提交" })));
  if (fault === "model error") d.show();
  await tick(30);
  if (fault === "model error") d.turns[1]!.reject(new Error("model interrupted"));
  const outcome = await result;
  expect(outcome.status).toBe(fault === "model error" ? "error" : "skipped_stale");
  expect(progress.paused).toBe("uncertain");
  expect(d.writes).toHaveLength(1);
});

it("does not spend active time on a user's confirmation", async () => {
  const progress: DesktopTaskProgress = { goal: "删除旧草稿，然后查看回收站" };
  const confirm = deferred<ConfirmDecisionOutcome>();
  const d = desktop({ callbacks: { dispatchConfirmAndAwaitDecision: () => confirm.promise } });
  const result = d.runner.run({ goal: progress.goal, progress });
  await tick(50);
  d.turns[0]!.resolve(reply(call("click", { x: 80, y: 300, intent: "Delete" })));
  await tick(620_000);
  confirm.resolve("approved");
  await tick(10);
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply());
  await result;
  expect(progress.activeMs).toBeLessThan(60);
});

it("discards a pending decision when the final goal changes and keeps a single action fast", async () => {
  const progress: DesktopTaskProgress = { goal: "点击第一项" };
  const d = desktop();
  const result = d.runner.run({ goal: progress.goal, progress });
  await tick();
  progress.goal = "点击第二项";
  d.turns[0]!.resolve(reply(click(100)));
  await tick(10);
  expect(d.writes).toEqual([]);
  expect(d.turns[1]!.promptMetadata).toContain(progress.goal);
  d.turns[1]!.resolve(reply(click(350)));
  expect((await result).receipt?.kind).toBe("success");
  expect(d.writes).toEqual([[10, 350]]);
  expect(d.turns).toHaveLength(2);
});

it.each(["pointer", "empty"])("keepUnfinished never injects a deleted shared note again on a %s retry", async mode => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    taskStore.write("memory.md", "removedmarker");
    const d = desktop({ taskStore });
    const result = d.runner.run({ goal: "点击蓝色按钮", signal: d.controller.signal, maxSteps: 2, allowPointerRecovery: true });
    await tick();
    const initial = d.turns[0]!;
    expect(initial.promptMetadata).toContain("removedmarker");
    taskStore.deleteSharedNote("memory.md");
    if (mode === "pointer") {
      d.nack();
      d.show();
      initial.resolve(reply(click(200)));
      await tick(600);
    } else {
      initial.resolve({ ...reply(), outputText: "我来点击蓝色按钮。" });
      await tick();
    }
    const fresh = d.turns[1]!;
    fresh.resolve(reply(click(800)));
    expect(await result).toMatchObject({ status: "ok", stepsExecuted: 1 });
    expect(fresh.promptMetadata).not.toContain("removedmarker");
    expect(d.writes).toEqual([[mode === "pointer" ? 11 : 10, 800]]);
  } finally {
    taskStore.close();
  }
});

it.each(["read", "search", "list"])("keepUnfinished refreshes a %s result across local cleanup and pointer retry", async action => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  const path = "preferences/removedmarker.md";
  try {
    for (const phase of ["inspect", "pointer", "unchanged"]) {
      taskStore.write(path, "removedbody");
      const inspection = deferred<CommandResultEnvelope>();
      let calls = 0;
      const d = desktop({ taskStore, callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
        action.kind === "inspect" && ++calls === 2 ? inspection.promise : receipt({ axControls: ax(basisFrame) }) } });
      const result = d.start(3);
      await tick();
      const args = action === "read" ? { action, path } : action === "search" ? { action, query: "removedbody" } : { action };
      d.turns[0]!.resolve(reply(call("vfs_memory", args), call("inspect_active_window", { x: 200, y: 300 })));
      await tick();
      expect(calls).toBe(2);
      if (phase === "inspect") taskStore.deleteSharedNote(path);
      inspection.resolve(receipt({ axControls: ax(frame), axSnapshot: "TREE: example" }));
      await tick();
      const previous = d.turns[1]!;
      if (phase !== "inspect") {
        expect(JSON.stringify(previous.functionResults)).toContain("removedmarker");
        if (phase === "pointer") taskStore.deleteSharedNote(path);
        d.nack();
        d.show();
        previous.resolve(reply(click(210)));
        await tick(600);
      }
      const current = d.turns.at(-1)!;
      current.resolve(reply(click(810)));
      expect((await result).status).toBe("ok");
      expect(current.functionResults?.map(fr => fr.callId)).toEqual(["vfs_memory", "inspect_active_window"]);
      expect(current.functionResults?.[1]!.result.status).toBe("ok");
      if (phase === "unchanged") expect(JSON.stringify(current.functionResults)).toContain("removedmarker");
      else expect(JSON.stringify(current)).not.toMatch(/removedmarker|removedbody/);
    }
  } finally {
    taskStore.close();
  }
});

it.each(["read", "search", "list"])("keepUnfinished keeps a fresh %s after a write in the same batch", async action => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    const d = desktop({ taskStore });
    const result = d.start();
    await tick();
    const args = action === "read" ? { action, path: "memory.md" } : action === "search" ? { action, query: "currentmarker" } : { action };
    d.turns[0]!.resolve(reply(
      { ...call("vfs_memory", { action: "write", path: "memory.md", contents: "currentmarker" }), id: "write" },
      { ...call("vfs_memory", args), id: "read" }));
    await tick();
    const current = d.turns[1]!;
    current.resolve(reply(click(800)));
    await result;
    expect(current.functionResults?.map(fr => fr.result.status)).toEqual(["ok", "ok"]);
    expect(JSON.stringify(current.functionResults?.[1])).toContain("memory.md");
  } finally {
    taskStore.close();
  }
});

it.each(["initial", "read", "search", "after pointer", "untouched"])("keepUnfinished respects cleanup in outgoing model history (%s)", async action => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  const path = "preferences/test.md";
  try {
    taskStore.write(path, "needle:removedbody");
    taskStore.write("memory.md", "retainedmarker");
    const payloads: string[] = [];
    const pointer = action === "after pointer" || action === "untouched";
    const pending = deferred<void>();
    const adapter = new Gpt62SolCuaAdapter({ infer: async (messages, request) => {
      request.onStreamStart?.();
      payloads.push(JSON.stringify(messages));
      const index = payloads.length;
      const tools = (name: string, args: Record<string, unknown>) => ({ choices: [{ message: {
        tool_calls: [{ id: "id" + index, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      } }] });
      if (action !== "initial" && index === 1) return tools("vfs_memory", action === "search" ? { action, query: "needle" } : { action: "read", path });
      if (pointer && index === 2) return tools("inspect_active_window", { x: 200, y: 300 });
      if (pointer && index === 3) {
        await pending.promise;
        return tools("click", { x: 100, y: 300, done: true });
      }
      if (index === (pointer ? 4 : action === "initial" ? 1 : 2)) {
        if (action !== "untouched") taskStore.deleteSharedNote(path);
        return tools("inspect_active_window", { x: 200, y: 300 });
      }
      return tools("click", { x: 800, y: 300, done: true });
    } });
    const d = desktop({ taskStore, adapter });
    const done = d.start(6);
    if (pointer) {
      await tick();
      expect(payloads).toHaveLength(3);
      d.nack();
      d.show();
      pending.resolve();
    }
    await tick(1200);
    expect((await done).status).toBe("ok");
    expect(d.writes).toEqual([[pointer ? 11 : 10, 800]]);
    expect(payloads).toHaveLength(pointer ? 5 : action === "initial" ? 2 : 3);
    expect(payloads[0]).toContain("removedbody");
    const current = payloads.at(-1)!;
    expect(current.includes("removedbody")).toBe(action === "untouched");
    expect(current).toContain("retainedmarker");
    expect(current).toContain("Find the map");
    expect(current).toContain('"name":"inspect_active_window"');
    expect(current).toContain('"tool_call_id":"id1"');
  } finally {
    taskStore.close();
  }
});

it.each(["openai", "gemini"])("keepUnfinished refreshes only cleaned notes on the existing %s parameter retry", async provider => {
  for (const phase of ["initial", "search", "no cleanup"]) {
    const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
    try {
      taskStore.write("preferences/test.md", "needle:removedbody");
      taskStore.write("memory.md", "retainedmarker");
      const payloads: string[] = [];
      const rejected = phase === "initial" ? 1 : 2;
      const respond = (input: unknown) => {
        payloads.push(JSON.stringify(input));
        if (payloads.length === rejected && phase !== "no cleanup") taskStore.deleteSharedNote("preferences/test.md");
        return payloads.length < rejected ? call("vfs_memory", { action: "search", query: "needle" }) : click(800);
      };
      const adapter = provider === "gemini"
        ? new Gemini4HydrogenCuaAdapter({ client: { interactions: {
          async create(body: { input: unknown }) {
            const { id, name, args } = respond(body.input);
            if (payloads.length === rejected) throw new Error("Invalid environment");
            return { id, steps: [{ type: "function_call", id, name, arguments: args }] };
          },
        } } as never })
        : new Gpt62SolCuaAdapter({ modelName: "test", apiKey: "fixture", baseUrl: "https://test.invalid",
          async fetchImpl(_, init) {
            const { id, name, args } = respond(JSON.parse(String(init?.body)).messages);
            if (payloads.length === rejected) return new Response("reasoning_effort", { status: 400 });
            return Response.json({ choices: [{ message: { tool_calls: [
              { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
            ] } }] });
          },
        });
      const d = desktop({ taskStore, adapter });
      const done = d.start(4);
      await tick(1200);
      expect((await done).status).toBe("ok");
      expect(d.writes).toEqual([[10, 800]]);
      expect(payloads).toHaveLength(rejected + 1);
      expect(payloads[rejected - 1]).toContain("removedbody");
      if (phase === "no cleanup") expect(payloads[rejected]).toBe(payloads[rejected - 1]);
      else {
        expect(payloads[rejected]).not.toContain("removedbody");
        expect(payloads[rejected]).toContain("retainedmarker");
      }
    } finally {
      taskStore.close();
    }
  }
});

it("pointerReplansOnceFromNewPicture", async () => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  const old = d.turns[0]!;
  d.nack();
  d.show();
  expect(old.abortSignal?.aborted).toBe(true);
  expect(old.awaitStreamDrain).toBe(true);
  expect(d.controller.signal.aborted).toBe(false);
  old.resolve(reply(click(200)));
  await tick(599);
  expect(d.turns).toHaveLength(1);
  d.nack(); // Duplicate revision must not reset the quiet period.
  await tick(1);
  expect(d.turns).toHaveLength(2);
  expect(d.commands.map(({ basisFrame, action }) => [basisFrame.frameId, action]))
    .toEqual([[10, { kind: "inspect" }], [11, { kind: "inspect", localOnly: true }]]);
  const fresh = d.turns[1]!;
  expect(fresh.abortSignal?.aborted).toBe(false);
  expect(fresh.screenshot?.dataBase64).toBe("picture-11");
  expect(fresh.promptMetadata).toContain("Frame: #11");
  expect(fresh.promptMetadata).toContain("Interruption notice");
  expect(JSON.stringify(fresh)).not.toMatch(/picture-10|private-|old-crop/);
  fresh.resolve(reply(click(800)));
  expect(await result).toMatchObject({ status: "ok", stepsExecuted: 1 });
  expect(d.writes).toEqual([[11, 800]]);
});

it("refreshes each prior read-only result without duplicating its call or exposing AX", async () => {
  const d = desktop();
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("inspect_active_window", { x: 200, y: 300 }), call("take_screenshot")));
  await tick();
  const prior = d.turns[1]!;
  expect(prior.functionResults?.[0]?.reticle?.dataBase64).toBe("old-crop");
  d.nack();
  d.show();
  prior.reject(new Error("SkyPilot execution model request failed"));
  await tick(600);
  expect(d.turns).toHaveLength(3);
  const retry = d.turns[2]!;
  expect(retry.previousInteractionId).toBe("batch");
  expect(retry.goal).toBeUndefined();
  expect(prior.regroundAfterPointer).toBeUndefined();
  expect(retry.regroundAfterPointer).toEqual({ goal: "Find the map" });
  expect(retry.promptMetadata).toContain("inspect_active_window() [ok]");
  expect(retry.functionResults?.map(fr => [fr.callId, fr.result.status, fr.screenshot?.dataBase64]))
    .toEqual([["inspect_active_window", "ok", "picture-11"], ["take_screenshot", "ok", "picture-11"]]);
  expect(JSON.stringify(retry)).not.toMatch(/old-crop|private-|picture-10|Frame: #10/);
  expect(prior.functionResults?.[0]?.reticle?.dataBase64).toBe("old-crop");
  retry.resolve(reply(click(800, false)));
  await tick(10);
  expect(d.turns).toHaveLength(3); // The invalidated inference used one of three steps.
  expect((await result).stepsExecuted).toBe(1);
  expect(d.writes).toEqual([[11, 800]]);
});

it("waits from the last movement and for a capture strictly after it", async () => {
  const d = desktop();
  const result = d.start();
  await tick();
  d.nack();
  d.turns[0]!.reject(new Error("aborted"));
  await tick(400);
  d.nack(2);
  d.show(11); // capture == observedAtNtpMs
  await tick(599);
  expect(d.commands).toHaveLength(1);
  await tick(1);
  expect(d.turns).toHaveLength(1);
  d.show(12);
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(click(800)));
  await result;
  expect(d.writes).toEqual([[12, 800]]);
});

it("oldAttemptCannotCommit while cancellation drains or after the retry starts", async () => {
  const updatePreview = vi.fn();
  const d = desktop({ callbacks: { updatePreview } });
  const result = d.start();
  await tick();
  const old = d.turns[0]!;
  d.nack();
  d.show();
  await tick(750);
  expect(d.turns).toHaveLength(1);
  old.resolve(reply(click(200)));
  await tick();
  expect(d.turns).toHaveLength(2);
  old.onStreamStart?.();
  old.onToolPreview?.({ op: "begin", action: typed });
  old.onToolPreview?.({ op: "delta", action: { ...typed, text: "上" } });
  expect(updatePreview).not.toHaveBeenCalled();
  expect(d.commands.every(c => c.action.kind === "inspect")).toBe(true);
  d.nack(2, "pointer", 12);
  d.show(12);
  d.turns[1]!.resolve(reply(click(800)));
  await tick(3000);
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([]);
});

it.each(["storm", "old stream", "no frame", "slow inspect", "short budget"])(
  "pointerStormHasFixedDeadline (%s)", async mode => {
    const inspect = deferred<CommandResultEnvelope>();
    const d = desktop({
      freshFrameTimeoutMs: mode === "short budget" ? 750 : 5000,
      callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) => {
        if (mode === "slow inspect" && action.kind === "inspect" && action.localOnly) return inspect.promise;
        return receipt({ axControls: ax(basisFrame) });
      } },
    });
    const done = vi.fn();
    const result = d.start().then(done);
    await tick();
    const first = d.turns[0]!;
    d.nack();
    if (mode !== "old stream") first.reject(new Error("cancelled"));
    if (mode === "slow inspect" || mode === "old stream") d.show();
    if (mode === "storm") {
      for (let i = 2; i <= 6; i++) {
        await tick(500);
        d.nack(i);
        d.show(10 + i);
      }
    }
    await tick(mode === "storm" ? 499 : mode === "short budget" ? 749 : 2999);
    expect(done).not.toHaveBeenCalled();
    await tick(1);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ status: expect.stringMatching(/cancelled_by_user|skipped_stale/) }));
    await result;
    first.resolve(reply(click(200)));
    inspect.resolve(receipt({ axControls: ax(frame) }));
    await tick();
    expect(d.writes).toEqual([]);
    expect(d.turns).toHaveLength(1);
    if (mode === "slow inspect") expect(d.commands[1]?.signal.aborted).toBe(true);
  },
);

it.each(["old request", "quiet", "new frame", "inspect", "retry", "confirmation"])(
  "escWinsAtEveryAwait (%s)", async stage => {
    const inspection = deferred<CommandResultEnvelope>();
    const confirmation = deferred<ConfirmDecisionOutcome>();
    const d = desktop({ callbacks: {
      dispatchAndAwaitResult: async ({ basisFrame, action }) => {
        if (stage === "inspect" && action.kind === "inspect" && action.localOnly) return inspection.promise;
        return receipt({ axControls: ax(basisFrame) });
      },
      dispatchConfirmAndAwaitDecision: () => confirmation.promise,
    } });
    const done = vi.fn();
    const result = d.start().then(done);
    await tick();
    d.nack();
    if (stage !== "new frame") d.show();
    if (stage !== "old request") d.turns[0]!.resolve(reply(click(200)));
    await tick(stage === "quiet" ? 599 : 600);
    if (stage === "retry" || stage === "confirmation") expect(d.turns).toHaveLength(2);
    if (stage === "confirmation") {
      d.turns[1]!.resolve(reply(call("click", { x: 800, y: 300, intent: "Delete", done: true })));
      await tick();
    }
    expect(done).not.toHaveBeenCalled();
    d.nack(2, "escape");
    confirmation.resolve("approved");
    await tick();
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled_by_user" }));
    d.turns.at(-1)!.resolve(reply(click(800)));
    inspection.resolve(receipt({ axControls: ax(frame) }));
    await tick(3000);
    await result;
    expect(d.writes).toEqual([]);
  },
);

it("never lets a superseded stream or its cleanup affect the new owner", async () => {
  const d = desktop({ callbacks: { updatePreview: vi.fn() } });
  const first = d.start();
  await tick();
  d.nack();
  d.show();
  const second = d.start();
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[0]!.onToolPreview?.({ op: "begin", action: typed });
  d.turns[0]!.resolve(reply(click(200)));
  await tick();
  expect((await first).status).toBe("cancelled_by_user");
  d.nack(2, "pointer", 12);
  d.show(12);
  d.turns[1]!.resolve(reply(click(400)));
  await tick(600);
  expect(d.turns).toHaveLength(3);
  d.turns[2]!.resolve(reply(click(800)));
  expect((await second).status).toBe("ok");
  expect(d.writes).toEqual([[12, 800]]);
});

it.each(["click", "keyboard", "profile", "scope", "silent revoke", "animation"])(
  "abandons recovery when %s interrupts quiet time", async cause => {
    let current = true;
    const d = desktop({ callbacks: { isActive: () => current } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.reject(new Error("SkyPilot execution model request failed"));
    await tick(599);
    if (cause === "click" || cause === "keyboard") d.nack(2, cause);
    if (cause === "profile") d.controller.abort("profile_revoked");
    if (cause === "scope") d.runner.abortActive("teardown");
    if (cause === "silent revoke") current = false;
    if (cause === "animation") d.show(12, { busyAnimation: true });
    await tick(3000);
    expect(d.commands).toHaveLength(1);
    expect(d.turns).toHaveLength(1);
    expect((await result).status).not.toBe("ok");
    expect(d.runner["pointerRecovery"]).toBeUndefined();
  },
);

it.each(["no proof", "different window", "AX display", "stale AX", "switch back", "peek", "display", "resize", "visual", "late visual"])(
  "does not expose or act on another target (%s)", async reason => {
    const d = desktop({ callbacks: {
      dispatchAndAwaitResult: async ({ basisFrame, action }) => {
        if (reason === "no proof") return receipt();
        const controls = ax(basisFrame);
        if (action.kind === "inspect" && action.localOnly) {
          if (reason === "different window") controls.lineageId = "other";
          if (reason === "AX display") controls.activeDisplayId++;
          if (reason === "stale AX") controls.frameId--;
          if (reason === "late visual") d.show(12, { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } });
        }
        return receipt({ axControls: controls });
      },
    } });
    const result = d.start();
    await tick();
    d.nack();
    d.turns[0]!.resolve(reply(click(200)));
    d.show(11, {
      ...(reason === "switch back" ? { frontmostBundleId: "other" } : {}),
      ...(reason === "peek" ? { isPeekingDisplay: true } : {}),
      ...(reason === "display" ? { displayGeneration: 2 } : {}),
      ...(reason === "resize" ? { widthPx: 1600 } : {}),
      ...(reason === "visual" ? { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } } : {}),
    });
    if (reason === "switch back" || reason === "visual") d.show(12);
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect(d.writes).toEqual([]);
    expect((await result).status).not.toBe("ok");
  },
);

it.each(["disabled", "not opted in", "reuse", "gemini", "no steps", "before stream"])(
  "keeps the original interruption path for %s", async scenario => {
    const d = desktop({
      enabled: scenario !== "disabled", stream: scenario !== "before stream",
      routeKind: scenario === "reuse" || scenario === "gemini" ? scenario : "manual",
    });
    const result = d.start(scenario === "no steps" ? 1 : 2, scenario !== "not opted in");
    await tick();
    d.nack();
    d.show();
    if (scenario === "before stream") {
      expect(d.turns[0]!.abortSignal?.aborted).toBe(false);
      d.turns[0]!.onStreamStart?.();
    }
    d.turns[0]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect(d.writes).toEqual([]);
    expect((await result).status).toBe("cancelled_by_user");
  },
);

it("keeps non-stream stale re-evaluation without a second inspect", async () => {
  const d = desktop({ stream: false });
  const result = d.start();
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick();
  expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
  expect(d.commands).toHaveLength(1);
  d.turns[1]!.resolve(reply(click(800)));
  expect((await result).status).toBe("ok");
  expect(d.writes).toEqual([[11, 800]]);
});

it.each(["memory", "click", "hold"])("never restarts after a %s write in the same task", async kind => {
  const taskStore = new TaskCheckpointStore({ dbPath: ":memory:" });
  try {
    const d = desktop({ taskStore });
    const result = d.start();
    await tick();
    const first = kind === "memory" ? call("vfs_memory", { action: "write", path: "notes.md", contents: "note" })
      : kind === "click" ? click(400, false) : call("hold", { x: 100, y: 300, keys: ["shift"] });
    d.turns[0]!.resolve(reply(first, call("inspect_active_window")));
    await tick(10);
    expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("ok");
    d.nack();
    d.show();
    d.turns[1]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(2);
    expect((await result).status).toBe("cancelled_by_user");
    expect(d.writes).toEqual(kind === "click" ? [[10, 400]] : []);
    expect(d.commands.filter(c => c.action.kind === "release")).toHaveLength(kind === "hold" ? 1 : 0);
  } finally {
    taskStore.close();
  }
});

it("pendingConfirmationNeverTransfers to a replacement frame or a new approval", async () => {
  const old = deferred<ConfirmDecisionOutcome>();
  const decisions = vi.fn<DispatchActionCallbacks["dispatchConfirmAndAwaitDecision"]>()
    .mockReturnValueOnce(old.promise).mockResolvedValue("rejected");
  const d = desktop({ callbacks: { dispatchConfirmAndAwaitDecision: decisions } });
  const result = d.start();
  await tick();
  const risky = reply(call("click", { x: 200, y: 300, intent: "Delete", done: true }));
  d.turns[0]!.resolve(risky);
  await tick();
  expect(decisions).toHaveBeenCalledTimes(1);
  d.nack();
  d.show();
  old.resolve("approved");
  await tick();
  expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
  d.turns[1]!.resolve(risky);
  expect((await result).status).toBe("cancelled_by_user");
  expect(new Set(decisions.mock.calls.map(([c]) => c.confirmId)).size).toBe(2);
  expect(d.writes).toEqual([]);
});

it.each(["上", "🚀", ""] as const)("partialPrefixIsNeverRetyped (%j)", async prefix => {
  for (const order of ["receipt first", "NACK first", "ready first", "occluded", "missing"]) {
    const pending = deferred<CommandResultEnvelope>();
    const updatePreview = vi.fn();
    const d = desktop({ callbacks: {
      updatePreview,
      dispatchAndAwaitResult: async ({ basisFrame, action, signal }) => {
        if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
        if (order === "missing") signal.addEventListener("abort", () => {
          setTimeout(() => pending.resolve(receipt({ status: "cancelled_by_user" })), 1000);
        });
        return pending.promise;
      },
    } });
    const first = d.start();
    await tick();
    const old = d.turns[0]!;
    old.onToolPreview?.({ op: "begin", action: typed, intent: "Fill" });
    if (prefix) old.onToolPreview?.({ op: "delta", action: { ...typed, text: prefix } });
    const finish = () => old.resolve(reply(call("type", {
      clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" },
      intent: "Fill", text: prefix + "海", done: true,
    })));
    const deliver = () => pending.resolve(receipt({ partialTypedText: prefix, ...(order === "occluded"
      ? { status: "error" as const, detail: "target_occluded" }
      : { status: "skipped_stale" as const }) }));
    if (order === "receipt first") deliver();
    if (order === "ready first" || order === "occluded") finish();
    await tick();
    if (order !== "occluded") d.nack();
    d.show();
    finish();
    if (order !== "missing") deliver();
    if (order === "missing") {
      await tick(999);
      expect(d.turns).toHaveLength(1);
    }
    await tick(3000);
    expect(d.turns, order).toHaveLength(1);
    expect((await first).status).not.toBe("ok");
    expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
    expect(updatePreview.mock.calls.map(([, op]) => op)).toEqual([
      ...(prefix ? ["delta"] : []), ...(order === "ready first" || order === "occluded" ? ["ready"] : []),
    ]);
    for (let i = 1; i <= 2; i++) {
      const next = d.start();
      await tick();
      const metadata = d.turns[i]!.promptMetadata!;
      if (i === 1 && order !== "missing") expect(metadata).toContain("partialTypedText=" + JSON.stringify(prefix));
      else expect(metadata).not.toContain("partialTypedText=");
      d.turns[i]!.resolve(reply());
      await next;
    }
  }
});

it("orders cancellation, model completion and frame delivery over 100 fixed seeds", async () => {
  for (let seed = 1; seed <= 100; seed++) {
    let state = seed;
    const delay = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % limit;
    };
    const d = desktop({ callbacks: { updatePreview: vi.fn() } });
    const finished = vi.fn();
    const result = d.start().then(finished);
    await tick();
    const old = d.turns[0]!;
    const drained = delay(1000);
    const picture = delay(1000);
    const answer = Math.max(drained, picture, 600) + 1 + delay(300);
    const stop = seed % 3 === 0 ? delay(600) : seed % 3 === 1 ? answer + 1 : answer - delay(250);
    d.nack();
    setTimeout(() => d.show(), picture);
    setTimeout(() => seed % 2 ? old.resolve(reply(click(200))) : old.reject(new Error("cancelled")), drained);
    setTimeout(() => old.onToolPreview?.({ op: "begin", action: typed }), delay(1500));
    setTimeout(() => d.controller.abort("superseded"), stop);
    setTimeout(() => d.turns[1]?.resolve(reply(click(800))), answer);
    await tick(3000);
    expect(finished, "seed " + seed).toHaveBeenCalledTimes(1);
    await result;
    expect(d.writes, "seed " + seed).toEqual(stop > answer ? [[11, 800]] : []);
    expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("stops on unknown write effects instead of feeding synthetic stale results to the model", async () => {
  const d = desktop({ callbacks: {
    dispatchAndAwaitResult: async ({ basisFrame, action, onUncertainEffect }) => {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
      onUncertainEffect?.();
      return receipt({ status: "skipped_stale" });
    },
  } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(click(200), click(200)));
  await tick();
  expect(d.turns).toHaveLength(1);
  expect((await result).status).not.toBe("ok");
  expect(d.writes).toEqual([[10, 200]]);
});

it("never dispatches after approval and cancellation on the same tick", async () => {
  const confirmation = deferred<ConfirmDecisionOutcome>();
  const d = desktop({ callbacks: { dispatchConfirmAndAwaitDecision: () => confirmation.promise } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 200, y: 300, intent: "Delete", done: true })));
  await tick();
  confirmation.resolve("approved");
  d.controller.abort("tool_cancelled");
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([]);
});

it.each(["old NACK", "older movement", "capture after send"])(
  "requires consistent client timestamps (%s)", async scenario => {
    const d = desktop({ initial: scenario === "old NACK" ? { captureNtpMs: 115, sentAtNtpMs: 116 } : {} });
    const result = d.start();
    await tick();
    d.nack();
    if (scenario === "older movement") d.nack(2, "pointer", 11, 108);
    d.show(12, scenario === "capture after send" ? { sentAtNtpMs: 119 } : {});
    d.turns[0]!.resolve(reply(click(200)));
    await tick(3000);
    expect(d.turns).toHaveLength(1);
    expect((await result).status).not.toBe("ok");
    expect(d.writes).toEqual([]);
  },
);

it.each(["layout", "permission", "second NACK"])(
  "keeps checking %s while a retried action awaits confirmation", async cause => {
    let active = true;
    const approved = deferred<ConfirmDecisionOutcome>();
    const confirm = vi.fn(() => approved.promise);
    const d = desktop({ callbacks: { isActive: () => active, dispatchConfirmAndAwaitDecision: confirm } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    d.turns[1]!.resolve(reply(call("click", { x: 800, y: 300, intent: "Delete", done: true })));
    await tick();
    expect(confirm).toHaveBeenCalledOnce();
    if (cause === "layout") d.show(12, { changedRect: { x1: 0, y1: 0, x2: 800, y2: 800 } });
    if (cause === "permission") active = false;
    if (cause === "second NACK") d.nack(2);
    approved.resolve("approved");
    expect((await result).status).toBe("cancelled_by_user");
    expect(d.writes).toEqual([]);
  },
);

it("does not spend an extra model step on stale results after recovery", async () => {
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : receipt({ status: "skipped_stale" }) } });
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(click(800)));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("skipped_stale");
});

it("checks the elapsed monotonic deadline before dispatching AX and records the timeout", async () => {
  const events: TimingSample[] = [];
  const d = desktop({ timing: event => events.push(event) });
  const result = d.start();
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(599);
  const clock = vi.spyOn(performance, "now").mockReturnValue(3000);
  await tick(1);
  clock.mockRestore();
  expect(d.commands).toHaveLength(1);
  expect((await result).status).not.toBe("ok");
  expect(events.at(-1)).toMatchObject({ stage: "runEnd", status: "timeout" });
});

it("cancels a replaced task even during the initial AX read", async () => {
  const pending = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: () => pending.promise } });
  const result = d.start();
  await tick();
  expect(d.commands[0]?.action.kind).toBe("inspect");
  d.runner.stopPointerRecovery();
  pending.resolve(receipt({ axControls: ax(frame) }));
  await tick();
  expect(d.turns).toHaveLength(0);
  expect((await result).status).toBe("cancelled_by_user");
});

it("records and releases a matched hold when cancellation wins the same tick", async () => {
  const held = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "hold" ? held.promise : receipt({ axControls: ax(basisFrame) }) } });
  const result = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("hold", { x: 100, y: 300, keys: ["shift"], done: true })));
  await tick();
  held.resolve(receipt());
  d.controller.abort("superseded");
  expect(await result).toMatchObject({ status: "cancelled_by_user", stepsExecuted: 1 });
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect", "hold", "release"]);
});

it("finishes old held-input cleanup before a superseding run can act", async () => {
  const held = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { dispatchAndAwaitResult: async ({ action, basisFrame }) =>
    action.kind === "hold" ? held.promise : receipt({ axControls: ax(basisFrame) }) } });
  const first = d.start();
  await tick();
  d.turns[0]!.resolve(reply(call("hold", { x: 100, y: 300, keys: ["shift"], done: true })));
  await tick();
  const second = d.start();
  await tick();
  d.turns[1]?.resolve(reply(click(800)));
  await tick();
  held.resolve(receipt());
  await tick();
  d.turns[1]!.resolve(reply(click(800)));
  await Promise.all([first, second]);
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect", "hold", "release", "inspect", "click"]);
});

it("retains uncertainty protection when a streaming endpoint retries in JSON mode", async () => {
  const d = desktop({ stream: false, callbacks: {
    dispatchAndAwaitResult: async ({ action, basisFrame, onUncertainEffect }) => {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame) });
      onUncertainEffect?.();
      return receipt({ status: "skipped_stale" });
    },
  } });
  const result = d.start(4);
  await tick();
  d.turns[0]!.onStreamStart?.();
  d.nack();
  d.show();
  d.turns[0]!.reject(new Error("cancelled"));
  await tick(600);
  d.turns[1]!.resolve(reply(click(800)));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await result).status).not.toBe("ok");
  expect(d.writes).toEqual([[11, 800]]);
});

it.each(["preview", "batch", "revoked"])(
  "prevents more effects on a replaced target during recovery (%s)", async flow => {
    const held = deferred<CommandResultEnvelope>();
    const updatePreview = vi.fn();
    let active = true;
    const d = desktop({ callbacks: {
      isActive: () => active, updatePreview,
      dispatchAndAwaitResult: async ({ action, basisFrame }) =>
        action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : held.promise,
    } });
    const result = d.start();
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    const fresh = d.turns[1]!;
    if (flow === "batch") fresh.resolve(reply(click(600, false), click(800)));
    else fresh.onToolPreview?.({ op: "begin", action: typed, intent: "Fill" });
    await tick();
    if (flow === "revoked") active = false;
    else d.show(12, { frontmostBundleId: "other" });
    if (flow !== "batch") fresh.onToolPreview?.({ op: "delta", action: { ...typed, text: "上海" } });
    fresh.resolve(reply());
    held.resolve(receipt({ status: flow === "batch" ? "ok" : "cancelled_by_user" }));
    expect((await result).status).toBe("cancelled_by_user");
    expect(updatePreview).not.toHaveBeenCalled();
    expect(d.writes).toEqual(flow === "batch" ? [[11, 600]] : []);
  },
);

it("stops a recovered task if the keyboard takes over during post-action capture", async () => {
  const d = desktop();
  const result = d.start(4);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(click(600, false)));
  await tick();
  d.nack(2, "keyboard", 12);
  d.show(12);
  await tick(10);
  expect(d.turns).toHaveLength(2);
  expect((await result).status).toBe("cancelled_by_user");
  expect(d.writes).toEqual([[11, 600]]);
});

it.each(["click", "inspect"])("never reports completion for an unfinished final recovery %s", async action => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(action === "click" ? click(800, false) : call("inspect_active_window")));
  expect((await result).status).toBe("skipped_stale");
  expect(d.turns).toHaveLength(2);
});

it.each([{ appName: "Fixture" }, { url: "https://test.invalid/" }])(
  "checks permission again between authorization and the local launcher (%j)", async args => {
    let active = true;
    const grant = deferred<CommandResultEnvelope>();
    const d = desktop({ callbacks: {
      isActive: () => active,
      dispatchAndAwaitResult: async ({ action, basisFrame }) =>
        action.kind === "inspect" ? receipt({ axControls: ax(basisFrame) }) : grant.promise,
    } });
    const result = d.start(2);
    await tick();
    d.nack();
    d.show();
    d.turns[0]!.resolve(reply(click(200)));
    await tick(600);
    d.turns[1]!.resolve(reply(call("open_application_or_url", { ...args, done: true })));
    await tick();
    expect(d.commands.at(-1)?.action.kind).toBe("authorize_open");
    active = false;
    grant.resolve(receipt());
    await tick(450);
    expect(launchMacApplication).not.toHaveBeenCalled();
    expect(launchMacUrl).not.toHaveBeenCalled();
    expect((await result).status).toBe("cancelled_by_user");
  },
);

it("preserves a completed mock launch but reports cancellation during its settle delay", async () => {
  const d = desktop();
  const result = d.start(2);
  await tick();
  d.nack();
  d.show();
  d.turns[0]!.resolve(reply(click(200)));
  await tick(600);
  d.turns[1]!.resolve(reply(call("open_application_or_url", { appName: "Fixture", done: true })));
  await tick();
  expect(launchMacApplication).toHaveBeenCalledOnce();
  d.nack(2, "escape", 12);
  await tick(450);
  expect(await result).toMatchObject({ status: "cancelled_by_user", stepsExecuted: 1 });
});

const source = { ref: "notes", bodyFocused: false, bundleId: "test.reader" };
const destination = { ref: "list", bodyFocused: true, empty: true, bundleId: "test.editor" };
const append = (text: string) => call("type", { text, clear_before_typing: false, press_enter: false,
  safety_decision: { decision: "allow" } });

function documentTask(onAction?: (command: Dispatch) => Promise<CommandResultEnvelope>) {
  const work = createDocumentWork({ source: "会议记录", destination: "新文档" });
  recordWorkStep(work, { op: "source", location: "p1", selectedIds: ["A", "B"] }, source);
  recordWorkStep(work, { op: "read", item: "A", location: "p1", facts: "初稿" }, source);
  const progress: DesktopTaskProgress = { goal: "整理会议记录到新文档", work, paused: "step_limit",
    target: { bundleId: source.bundleId, displayGeneration: 1, displayId: 7, lineageId: "source-window" } };
  let document: CommandResultEnvelope["document"] = source;
  const d = desktop({ stream: false, initial: { activeDisplayId: 7, frontmostBundleId: source.bundleId },
    callbacks: {
      async dispatchAndAwaitResult(command) {
        const { action, basisFrame, documentCheck, onDispatched } = command;
        if (action.kind === "inspect") return receipt(documentCheck ? { document } : {
          axControls: { ...ax(basisFrame), lineageId: document === source ? "source-window" : "other-window" },
        });
        onDispatched?.("synthetic");
        return onAction ? onAction(command) : receipt({ actionCompletedAtNtpMs: basisFrame.captureNtpMs + 1 });
      },
    } });
  return {
    ...d, work, progress,
    bind() {
      work.pending = { kind: "create", beforeRef: "chooser", commandId: "new" };
      const created = { ...destination, commandId: "new" };
      verifyDocumentAction(work, created);
    },
    focus(frameId: number, value: NonNullable<typeof document> & { bundleId: string }, changes?: Partial<RecordedFrame>) {
      document = value;
      d.show(frameId, { frontmostBundleId: value.bundleId, ...changes });
    },
    run(maxSteps = 1) { return d.runner.run({ goal: progress.goal, progress, maxSteps }); },
  };
}

it("re-identifies both documents before changing the required bundle on a resumed round trip", async () => {
  const d = documentTask();
  d.bind();
  d.focus(11, destination);
  const run = d.run(3);
  await tick();
  expect(d.turns).toHaveLength(1);
  d.turns[0]!.resolve(reply(click(100)));
  await tick();
  d.focus(12, source);
  await tick();
  d.turns[1]!.resolve(reply(click(700), append("旧坐标")));
  await tick();
  d.focus(13, destination);
  await tick();
  d.turns[2]!.resolve(reply(append("初稿")));
  await tick();
  d.focus(14, { ...destination, empty: false, writeMatch: "full" });
  await tick();
  await run;
  expect(d.commands.filter(c => c.action.kind !== "inspect").map(c =>
    [c.basisFrame.frameId, c.requiredBundleId, c.documentCheck?.expectedRef]))
    .toEqual([[11, destination.bundleId, undefined], [12, source.bundleId, undefined], [13, destination.bundleId, destination.ref]]);
  expect(d.work.verified.map(v => v.item)).toEqual(["A"]);
});

it.each(["other", "wrong owner", "peek", "display", "generation"])(
  "keeps the previous target without mutating an unverified window (%s)", async reason => {
    const d = documentTask();
    d.bind();
    d.focus(11, { ...destination, ...(reason === "other" && { ref: "old" }),
      ...(reason === "wrong owner" && { bundleId: "other" }) }, {
      isPeekingDisplay: reason === "peek", activeDisplayId: reason === "display" ? 8 : 7,
      displayGeneration: reason === "generation" ? 2 : 1,
    });
    const result = d.run();
    await tick();
    expect(d.turns).toEqual([]);
    expect((await result).receipt?.kind).toBe("paused");
    expect(d.progress.target?.bundleId).toBe(source.bundleId);
    expect(d.commands.every(c => c.action.kind === "inspect")).toBe(true);
    if (reason === "other") expect(d.commands.some(c => c.documentCheck)).toBe(true);
  },
);

it("preserves an interrupted create without adopting an unrelated blank tab on either continue", async () => {
  const pending = deferred<CommandResultEnvelope>();
  const d = documentTask(() => pending.promise);
  const started = d.run();
  await tick();
  d.turns[0]!.resolve(reply(call("work_step", { op: "create" }), call("hotkey", { keys: "Command+N" })));
  await tick();
  expect(d.work.pending?.kind).toBe("create");
  d.nack(1, "click");
  pending.resolve(receipt({ status: "skipped_stale" }));
  d.focus(11, { ...destination, bundleId: source.bundleId, ref: "old" });
  await tick();
  await started;
  expect(d.progress.paused).toBe("takeover");
  for (let i = 0; i < 2; i++) {
    const resumed = d.run();
    await tick();
    expect(d.turns).toHaveLength(1);
    expect((await resumed).receipt?.kind).toBe("paused");
    expect(d.work.pending?.kind).toBe("create");
    expect(d.work.destination.ref).toBeUndefined();
  }
  expect(d.commands.filter(c => c.action.kind !== "inspect")).toHaveLength(1);
});

it.each(["mismatch", "visual", "full"] as const)("rechecks the last addition before appending (%s)", async match => {
  const d = documentTask();
  d.bind();
  d.work.pending = { kind: "write", commandId: "previous", text: "初稿" };
  verifyDocumentAction(d.work, { ...destination, commandId: "previous", writeMatch: "full" });
  recordWorkStep(d.work, { op: "read", item: "B", location: "p1", facts: "复核" }, source);
  d.progress.target = { bundleId: destination.bundleId, displayGeneration: 1, displayId: 7 };
  d.focus(11, { ...destination, empty: false, writeMatch: match === "visual" ? undefined : match });
  const run = d.run(match === "visual" ? 2 : 1);
  await tick();
  expect(d.commands.at(-1)?.documentCheck).toEqual({ writeCommandId: "previous" });
  if (match === "mismatch") {
    expect(d.turns).toHaveLength(0);
    expect((await run).receipt?.kind).toBe("paused");
    return;
  }
  if (match === "visual") {
    d.turns[0]!.resolve(reply(append("复核")));
    await tick();
    expect(d.commands.every(c => c.action.kind === "inspect")).toBe(true);
    d.turns[1]!.resolve(reply(call("work_step", { op: "observe", visibleEnd: "初稿" }), append("复核")));
  } else d.turns[0]!.resolve(reply(append("复核")));
  await tick();
  d.focus(12, { ...destination, empty: false, writeMatch: "full" });
  await tick();
  expect((await run).receipt?.kind).toBe("success");
  expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
});

it("keeps a timed-out write resumable and checks its late effect before asking for another action", async () => {
  const d = documentTask(async ({ onUncertainEffect }) => {
    onUncertainEffect?.();
    return receipt({ status: "error", detail: "Command timed out" });
  });
  d.bind();
  d.work.scope.selectedIds = ["A"];
  d.progress.target = { bundleId: destination.bundleId, displayGeneration: 1, displayId: 7 };
  d.focus(11, destination);
  const started = d.run();
  await tick();
  d.turns[0]!.resolve(reply(append("初稿")));
  await tick();
  await started;
  expect(d.progress.paused).toBeTruthy();
  expect(d.work.pending?.kind).toBe("write");
  d.focus(12, { ...destination, empty: false, writeMatch: "full" });
  const resumed = await d.run();
  expect(resumed.receipt?.kind).toBe("success");
  expect(d.turns).toHaveLength(1);
  expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
});

it("recognizes a late creation without a takeover and binds the first write to that editor", async () => {
  const d = documentTask(async ({ action, onUncertainEffect }) => {
    if (action.kind === "hotkey") {
      onUncertainEffect?.();
      return receipt({ status: "error", detail: "Command timed out" });
    }
    return receipt({ actionCompletedAtNtpMs: 111 });
  });
  const started = d.run();
  await tick();
  d.turns[0]!.resolve(reply(call("work_step", { op: "create" }), call("hotkey", { keys: "Command+N" })));
  await tick();
  await started;
  expect(d.work.pending?.kind).toBe("create");
  const editor = { ...destination, bundleId: source.bundleId };
  d.focus(11, editor);
  const resumed = d.run();
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(append("初稿")));
  await tick();
  d.focus(12, { ...editor, empty: false, writeMatch: "full" });
  await tick();
  await resumed;
  expect(d.commands.filter(c => c.action.kind !== "inspect")).toMatchObject([
    { action: { kind: "hotkey" } }, { action: { kind: "type" }, requiredBundleId: editor.bundleId },
  ]);
  expect(d.work.verified).toHaveLength(1);
});

it("binds a visually confirmed new target to its actual application on the first write", async () => {
  const d = documentTask();
  d.progress.paused = undefined;
  const started = d.run(2);
  await tick();
  d.turns[0]!.resolve(reply(call("work_step", { op: "create" }), call("hotkey", { keys: "Command+N" })));
  await tick();
  d.focus(11, { ...destination, empty: undefined }, { changedRect: { x1: 0, y1: 0, x2: 400, y2: 400 } });
  await tick();
  d.turns[1]!.resolve(reply(call("work_step", { op: "observe", blank: true }), append("初稿")));
  await tick();
  d.focus(12, { ...destination, empty: false, writeMatch: "full" });
  await tick();
  await started;
  expect(d.commands.find(c => c.action.kind === "type")?.requiredBundleId).toBe(destination.bundleId);
});

it("rechecks the previous tail again after returning from the source", async () => {
  const d = documentTask();
  d.bind();
  d.work.pending = { kind: "write", commandId: "previous", text: "初稿" };
  verifyDocumentAction(d.work, { ...destination, commandId: "previous", writeMatch: "full" });
  d.focus(11, { ...destination, empty: false, writeMatch: "full" });
  const run = d.run(3);
  await tick();
  d.turns[0]!.resolve(reply(click(100)));
  await tick();
  d.focus(12, source);
  await tick();
  d.turns[1]!.resolve(reply(call("work_step", { op: "read", item: "B", location: "p1", facts: "复核" }), click(700)));
  await tick();
  d.focus(13, { ...destination, empty: false, writeMatch: "mismatch" });
  await tick();
  expect(d.work.current?.item).toBe("B");
  expect(d.commands.at(-1)?.documentCheck).toEqual({ writeCommandId: "previous" });
  expect(d.turns).toHaveLength(2);
  expect((await run).receipt?.kind).toBe("paused");
});

it("preserves a paused task when the first continue has no valid frame", async () => {
  const d = documentTask();
  d.nack(1, "keyboard");
  const result = d.run();
  await tick(3000);
  expect((await result).receipt?.kind).toBe("paused");
  expect(d.progress.paused).toBeTruthy();
  expect(d.commands).toHaveLength(0);
});

it("does not launch another application after a denied authorization on resume", async () => {
  const d = documentTask(async () => receipt({ status: "blocked_safety" }));
  d.bind();
  const result = d.run();
  await tick();
  d.turns[0]!.resolve(reply(call("open_application_or_url", { appName: "Fixture" })));
  await tick();
  expect((await result).status).toBe("blocked_safety");
  expect(launchMacApplication).not.toHaveBeenCalled();
});

it("records the source's final page on resume but does not finish until the target tail matches", async () => {
  const d = documentTask();
  d.bind();
  d.work.scope.selectedIds = undefined;
  d.work.pending = { kind: "write", commandId: "previous", text: "初稿" };
  verifyDocumentAction(d.work, { ...destination, commandId: "previous", writeMatch: "full" });
  const run = d.run();
  await tick();
  d.turns[0]!.resolve(reply(call("work_step", { op: "source", location: "p1", pageComplete: true, endEvidence: "结束" })));
  await tick();
  expect((await run).receipt?.kind).toBe("paused");
  expect(d.work.scope.pages).toEqual([1]);
  d.focus(11, { ...destination, empty: false, writeMatch: "full" });
  expect((await d.run()).receipt?.kind).toBe("success");
  expect(d.turns).toHaveLength(1);
  expect(d.commands.at(-1)?.documentCheck).toEqual({ writeCommandId: "previous" });
});

const watchRegion = { x1: 200, y1: 200, x2: 800, y2: 800 };
const until = { expected: "导出完成", region: watchRegion, next: "打开文件" };
const waitFor = (condition: object = until) => call("wait", { intent: "等待结果", until: condition });

it("does not poll while waiting and re-observes before accepting any more calls", async () => {
  const d = desktop();
  const phases: string[] = [];
  const progress: DesktopTaskProgress = { goal: "等导出完成再打开文件" };
  const done = d.runner.run({ goal: progress.goal, progress, onTaskWait: phase => !!phases.push(phase) });
  await tick();
  d.turns[0]!.resolve(reply(waitFor(), click(850)));
  await tick();
  for (let i = 0; i < 300; i++) {
    d.show(11 + i, { changedRect: { x1: 0, x2: 180, y1: 300, y2: 600 } });
    await tick(400);
  }
  expect(phases).toEqual(["waiting", "still_waiting"]);
  expect(d.turns).toHaveLength(1);
  expect(d.commands).toHaveLength(1);
  d.show(311, { changedRect: watchRegion });
  await tick(2000);
  expect(d.writes).toEqual([]);
  expect(d.turns).toHaveLength(2);
  expect(d.turns[1]!.functionResults?.map(r => r.result.status)).toEqual(["changed", "skipped_stale"]);
  expect(d.turns[1]!.functionResults?.[0]?.screenshot?.dataBase64).toBe("picture-311");
  expect(d.turns[1]!.promptMetadata).toContain("导出完成");
  expect(progress.activeMs).toBeLessThan(1000);
  d.turns[1]!.resolve(reply());
  expect((await done).receipt?.kind).toBe("paused");
});

it.each(["escape", "click", "keyboard", "pointer", "abort"] as const)("stops before a late wake on %s", async scope => {
  const d = desktop();
  const progress = { goal: "等导出完成" };
  const done = d.runner.run({ goal: progress.goal, progress, signal: d.controller.signal, allowPointerRecovery: true });
  await tick();
  d.turns[0]!.resolve(reply(waitFor(), click(300)));
  await tick();
  d.show(11, { changedRect: watchRegion });
  if (scope === "abort") d.controller.abort();
  else d.nack(1, scope);
  await tick(2000);
  expect((await done).status).toBe("cancelled_by_user");
  expect(d.turns).toHaveLength(1);
  expect(d.writes).toEqual([]);
});

it.each([["等待导出完成", 300_000], ["最多等3秒导出", 3000], ["等待两分钟", 120_000],
  ["wait up to 17 seconds for export", 17_000]] as const)("honors the deadline for %s", async (goal, ms) => {
  const d = desktop();
  const progress: DesktopTaskProgress = { goal, lastVerified: "已选好目录" };
  const done = d.runner.run({ goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(waitFor()));
  await tick(ms - 1);
  expect(progress.paused).toBeUndefined();
  expect(d.turns).toHaveLength(1);
  await tick(1);
  expect((await done).receipt?.kind).toBe("paused");
  expect(progress.lastVerified).toBe("已选好目录");
  expect(progress.paused).toBe("waiting");
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect"]);
});

it.each(["app", "window", "display"] as const)("never resumes the original wait in a different %s", async change => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axSnapshot: "TREE: 页面", axControls: { ...ax(basisFrame), lineageId: String(basisFrame.frameId) } });
  } } });
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor(), click(320)));
  await tick();
  d.show(11, { changedRect: watchRegion, ...(change === "app" ? { frontmostBundleId: "test.other" } :
    change === "display" ? { displayGeneration: 2 } : {}) });
  await tick(2000);
  expect((await done).receipt?.kind).toBe("paused");
  expect(d.turns).toHaveLength(1);
  expect(d.writes).toEqual([]);
});

it("only wakes for the requested readable status and verifies it against the fresh view", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axControls: ax(basisFrame), axSnapshot: basisFrame.frameId >= 12 ? "TREE: 导出完成" : "TREE: 处理中" });
  } } });
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "导出完成" })));
  await tick();
  d.show(11, { changedRect: watchRegion });
  await tick(2000);
  expect(d.turns).toHaveLength(1);
  d.show(12, { changedRect: watchRegion });
  await tick(2000);
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "导出完成", complete: true, remaining: [] })));
  expect((await done).receipt?.kind).toBe("success");
  expect(d.writes).toEqual([]);
});

it("does not miss an external result that arrived during inference", async () => {
  const d = desktop();
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.show(11, { changedRect: watchRegion });
  d.turns[0]!.resolve(reply(waitFor(), click(440)));
  await tick(2000);
  expect(d.writes).toEqual([]);
  expect(d.turns[1]?.functionResults?.[0]?.result.status).toBe("changed");
  d.turns[1]!.resolve(reply());
  await done;
});

it("replans a clarification without waiting for screen activity", async () => {
  const d = desktop();
  const progress: DesktopTaskProgress = { goal: "等导出完成再打开文件" };
  const done = d.runner.run({ goal: progress.goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(waitFor(), click(440)));
  await tick();
  progress.steering = "不用打开了，只看状态";
  d.runner.interruptWait();
  await tick();
  expect(d.turns[1]?.promptMetadata).toContain(progress.steering);
  d.turns[1]!.resolve(reply());
  await done;
  expect(d.writes).toHaveLength(0);
});

it.each(["provider", "shape", "empty", "expression", "limit"])("pauses an unsupported event wait (%s) without a timed action", async kind => {
  const d = desktop();
  const goal = "等待对方回复后打开会话";
  const done = d.runner.run({ goal, progress: { goal }, maxSteps: kind === "limit" ? 1 : undefined,
    onTaskWait: () => kind !== "provider" });
  await tick();
  d.turns[0]!.resolve(reply(waitFor(kind === "shape" ? { ...until, region: { ...watchRegion, x2: 0 } } :
    kind === "empty" ? { ...until, next: " " } : kind === "expression" ? { ...until, script: "run()" } : until), click(20)));
  await tick();
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect"]);
  expect((await done).receipt?.kind).toBe("paused");
  expect(d.turns).toHaveLength(1);
});

it("keeps the verified change area when the newest frame is only a heartbeat", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult() { return receipt(); } } });
  const goal = "等待导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor()));
  await tick();
  d.show(11, { changedRect: watchRegion });
  await tick(1200);
  d.show(12);
  await tick(700);
  expect(d.turns[1]?.functionResults?.[0]?.screenshot?.dataBase64).toBe("picture-12");
  d.turns[1]!.resolve(reply(call("goal_step", { x: 400, y: 500, evidence: "导出完成", complete: true, remaining: [] })));
  expect((await done).receipt?.kind).toBe("success");
});

it("does not grant a fresh five minutes for ambiguous changes to the same condition", async () => {
  const goal = "等待导出完成";
  const d = desktop();
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor()));
  await tick(245_000);
  d.show(11, { changedRect: watchRegion });
  await tick(2000);
  d.turns[1]!.resolve(reply(waitFor()));
  await tick(53_000);
  expect(vi.getTimerCount()).toBe(0);
  expect((await done).receipt?.kind).toBe("paused");
});

it("settles the wait on a late unsupported live tool", async () => {
  const goal = "等待导出完成";
  const d = desktop();
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor()));
  await tick();
  d.runner.interruptWait("unsupported");
  expect((await done).receipt?.text).toContain("不支持");
});

it.each(["heartbeat", "outside"])("retains an instant reply followed by %s before wait registration", async mode => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axSnapshot: basisFrame.frameId === 10 ? "TREE: 处理中" : "TREE: 导出完成", axControls: ax(basisFrame) });
  } } });
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.show(11, { changedRect: watchRegion });
  d.show(12, { changedRect: mode === "outside" ? { x1: 1, x2: 135, y1: 10, y2: 110 } : undefined });
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "导出完成" })));
  await tick(2000);
  expect(d.turns[1]?.functionResults?.[0]?.screenshot?.dataBase64).toBe("picture-12");
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "导出完成", complete: true, remaining: [] })));
  expect((await done).receipt?.kind).toBe("success");
});

it("does not reuse a visible label after the window changed during inference", async () => {
  const d = desktop();
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.show(11, { frontmostBundleId: "test.other" });
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "private-10" }), click(100)));
  await tick(2000);
  expect(d.turns).toHaveLength(1);
  expect((await done).receipt?.kind).toBe("paused");
});

it("does not attribute another app's earlier change to the original target", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult() { return receipt(); } } });
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.show(11, { changedRect: watchRegion, frontmostBundleId: "test.other" });
  d.show(12);
  d.turns[0]!.resolve(reply(waitFor()));
  await tick(2000);
  expect(d.turns).toHaveLength(1);
  expect((await done).receipt?.kind).toBe("paused");
});

it("can verify a requested label present on the same initial frame without repeating a prior commit", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axSnapshot: "TREE: 导出完成", axControls: ax(basisFrame) });
  } } });
  const goal = "等导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "导出完成" })));
  await tick();
  expect(d.turns).toHaveLength(2);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "导出完成", complete: true })));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await done).receipt?.kind).toBe("success");
  expect(d.writes).toEqual([]);
});

it.each(["unattributed", "single", "visual", "wrong receipt", "new after wait", "old after wait", "wrong receipt after wait",
  "inline", "single inline", "first tree after wait", "other window after wait", "visual after wait"])(
  "does not credit an entire batch to its last command when the first tree arrives after submission (%s)", async mode => {
    const progress: DesktopTaskProgress = { goal: "选择报表，等待导出完成" };
    const wrong = mode.startsWith("wrong");
    const label = "导出完成";
    const d = desktop({ callbacks: { async dispatchAndAwaitResult({ action, basisFrame, onDispatched }) {
      if (action.kind === "inspect") {
        if (basisFrame.frameId === 10 || mode.startsWith("visual") || mode === "first tree after wait" && basisFrame.frameId === 11) return receipt();
        const delayed = mode.endsWith("wait") && mode !== "old after wait" && basisFrame.frameId === 11;
        const controls = ax(basisFrame);
        if (mode === "other window after wait" && basisFrame.frameId === 12) controls.lineageId = "another";
        return receipt({ axControls: controls, axSnapshot: 'TREE:\nAXButton "' + (delayed ? "处理中" : label) + '" @(400,500)' });
      }
      const submit = action.kind === "click" && action.point.x === 200;
      onDispatched?.(submit ? "submit" : "select");
      return receipt({ commandId: submit && !wrong ? "submit" : "select", actionCompletedAtNtpMs: 105 });
    } } });
    const done = d.runner.run({ goal: progress.goal, progress, maxSteps: 3 });
    await tick();
    const submit = call("click", { x: 200, y: 300, expected_result: label });
    const single = mode.startsWith("single") || wrong;
    const batch = single ? [submit] : [click(150, false), submit];
    if (mode.endsWith("inline")) batch.push(waitFor({ ...until, label }));
    d.turns[0]!.resolve(reply(...batch));
    d.show(11, { changedRect: watchRegion });
    await tick(2000);
    expect(d.commands.map(c => c.action.kind)).toEqual(single ? ["inspect", "click", "inspect"] : ["inspect", "click", "click", "inspect"]);
    if (mode.endsWith("wait")) {
      d.show(12, { changedRect: watchRegion });
      d.turns[1]!.resolve(reply(waitFor({ ...until, label })));
      await tick(2000);
    }
    d.turns.at(-1)!.resolve(reply(call("goal_step", { evidence: label, complete: true, x: 400, y: 500 })));
    await tick(10);
    d.turns[2]?.resolve(reply());
    const verified = mode.startsWith("single") || mode.startsWith("visual") || mode === "new after wait";
    expect((await done).receipt?.kind).toBe(verified ? "success" : "paused");
    expect(progress.lastVerified).toBe(verified ? label : undefined);
    expect(progress.pendingEffect?.commandId).toBe(verified ? undefined : "submit");
  });

it("keeps the change evidence after a click and wait in one batch", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ action, onDispatched }) {
    if (action.kind === "click") onDispatched?.("export");
    return receipt({ commandId: "export", actionCompletedAtNtpMs: 105 });
  } } });
  const goal = "提交导出任务，等导出完成";
  const progress: DesktopTaskProgress = { goal };
  const done = d.runner.run({ goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 150, y: 250, intent: "提交", expected_result: "导出完成" }), waitFor()));
  await tick();
  d.show(11, { changedRect: watchRegion });
  await tick(1200);
  d.show(12);
  await tick(700);
  expect(d.turns[1]?.functionResults?.[0]?.screenshot?.dataBase64).toBe("picture-12");
  d.turns[1]!.resolve(reply(call("goal_step", { x: 400, y: 500, evidence: "导出完成", complete: true, remaining: [] })));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await done).receipt?.kind).toBe("success");
  expect(progress.pendingEffect).toBeUndefined();
  expect(d.writes).toHaveLength(1);
});

it.each(["app", "display", "generation"])("only confirms a pending action on its original %s after a wait", async mode => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ action, onDispatched }) {
    if (action.kind === "click") onDispatched?.("submit");
    return receipt({ commandId: "submit", actionCompletedAtNtpMs: 105 });
  } } });
  const progress: DesktopTaskProgress = { goal: "提交后等待结果，再打开回执" };
  const done = d.runner.run({ goal: progress.goal, progress });
  const other = mode === "app" ? { frontmostBundleId: "test.other" } : mode === "display" ? { activeDisplayId: 3 } : { displayGeneration: 2 };
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 150, y: 250, intent: "提交", expected_result: "已提交" })));
  await tick();
  d.show(11, other);
  await tick(10);
  d.turns[1]?.resolve(reply(waitFor()));
  await tick();
  d.show(12, { ...other, changedRect: watchRegion });
  await tick(2000);
  expect(d.turns.length).toBeLessThanOrEqual(2);
  expect((await done).receipt?.kind).toBe("paused");
  expect(progress.pendingEffect?.commandId).toBe("submit");
  expect(d.writes).toHaveLength(1);
});

it("reads the current window once more when a heartbeat invalidates the native accessibility read", async () => {
  const pending = deferred<CommandResultEnvelope>();
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    if (basisFrame.frameId === 11) return pending.promise;
    return receipt({ axSnapshot: basisFrame.frameId === 10 ? "TREE: 处理中" : "TREE: 导出完成", axControls: ax(basisFrame) });
  } } });
  const goal = "等待导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "导出完成" })));
  await tick();
  d.show(11, { changedRect: watchRegion });
  await tick(1500);
  d.show(12);
  pending.resolve(receipt());
  await tick();
  expect(d.commands.map(c => c.basisFrame.frameId)).toEqual([10, 11, 12]);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "导出完成", complete: true })));
  expect((await done).receipt?.kind).toBe("success");
});

it.each(["same", "heartbeat", "other"])("checks the exact label before waiting (%s)", async mode => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({
      axSnapshot: 'TREE:\nAXStaticText "' + (mode === "same" ? "尚未完成" : "完成") + '"',
      axControls: { ...ax(basisFrame), lineageId: mode === "other" ? String(basisFrame.frameId) : "window" },
    });
  } } });
  const goal = "等待任务完成";
  const done = d.runner.run({ goal, progress: { goal }, signal: d.controller.signal });
  await tick();
  if (mode !== "same") d.show(11);
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "完成" })));
  await tick(2000);
  if (mode === "heartbeat") {
    expect(d.turns).toHaveLength(2);
    d.turns[1]!.resolve(reply(call("goal_step", { evidence: "完成", complete: true })));
    await tick();
    expect(d.turns).toHaveLength(2);
    expect((await done).receipt?.kind).toBe("success");
    return;
  }
  expect(d.turns).toHaveLength(1);
  if (mode === "same") d.controller.abort();
  expect(vi.getTimerCount()).toBe(0);
  expect((await done).status).toBe(mode === "same" ? "cancelled_by_user" : "ok");
});

it.each(["negative", "removed", "other row"])("observes the requested label changing in the correct area (%s)", async mode => {
  const completed = 'AXStaticText "完成" @(300,300)';
  const before = mode === "negative" ? 'TREE:\nAXStaticText "尚未完成" @(300,300)' : mode === "removed"
    ? 'DIFF:\n- ' + completed + '\n+ AXStaticText "处理中" @(300,300)'
    : 'TREE:\nAXStaticText "完成" @(900,900)\nAXStaticText "处理中" @(300,300)';
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axControls: ax(basisFrame), axSnapshot: basisFrame.frameId === 10 ? before : "TREE:\n" + completed });
  } } });
  const goal = "等待任务完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "完成" })));
  await tick();
  expect(d.turns).toHaveLength(1);
  d.show(11, { changedRect: watchRegion });
  await tick(2000);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "完成", complete: true })));
  await tick();
  expect(d.turns).toHaveLength(2);
  expect((await done).receipt?.kind).toBe("success");
});

it("checks an exact status once when a long animation ends on a static screen", async () => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame }) {
    return receipt({ axControls: ax(basisFrame), axSnapshot: basisFrame.frameId >= 12 ? "TREE: 导出完成" : "TREE: 处理中" });
  } } });
  const goal = "等待导出完成";
  const done = d.runner.run({ goal, progress: { goal } });
  await tick();
  d.turns[0]!.resolve(reply(waitFor({ ...until, label: "导出完成" })));
  await tick();
  d.show(11, { changedRect: watchRegion, busyAnimation: true });
  await tick(800);
  d.show(12);
  await tick(1600);
  expect(d.commands.map(c => c.basisFrame.frameId)).toEqual([10, 12]);
  d.turns[1]!.resolve(reply(call("goal_step", { evidence: "导出完成", complete: true })));
  expect((await done).receipt?.kind).toBe("success");
});

it.each(["old", "new"])("retains the original submission evidence through an idle frame (%s status)", async mode => {
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ action, onDispatched, basisFrame }) {
    if (action.kind === "click") onDispatched?.("submit");
    return receipt({ commandId: "submit", actionCompletedAtNtpMs: 105, axControls: ax(basisFrame),
      axSnapshot: mode === "old" || basisFrame.frameId > 10 ? "TREE: 已提交" : "TREE: 处理中" });
  } } });
  const progress: DesktopTaskProgress = { goal: "等待提交完成" };
  const done = d.runner.run({ goal: progress.goal, progress, maxSteps: 3 });
  await tick();
  d.turns[0]!.resolve(reply(call("click", { x: 150, y: 250, intent: "提交", expected_result: "已提交" })));
  await tick();
  d.show(11);
  await tick(10);
  d.show(12);
  d.turns[1]!.resolve(reply(waitFor({ ...until, label: "已提交" })));
  await tick(2000);
  d.turns[2]!.resolve(reply(call("goal_step", { evidence: "已提交", complete: true })));
  await tick(10);
  expect((await done).receipt?.kind).toBe(mode === "old" ? "paused" : "success");
  expect(!progress.pendingEffect).toBe(mode === "new");
});

it.each(["model", "receipt"])("lastSecondCorrectionSurvivesDone during the %s", async moment => {
  const d = checkList(3);
  await tick();
  if (moment === "model") {
    await d.advance(0);
    d.progress.steering = "只做第一项";
    d.turns[1]!.resolve(reply(click(65)));
  } else {
    d.turns[0]!.resolve(reply(click(50)));
    await tick();
    d.progress.steering = "只做第一项";
    d.show(11);
  }
  await tick(10);
  const revised = d.turns.at(-1)!;
  expect(revised.promptMetadata).toContain("只做第一项");
  expect(d.progress.steering).toBe("只做第一项");
  expect(d.progress.verifiedItems?.size).toBe(1);
  revised.resolve(reply());
  await tick(10);
  expect(d.progress.steering).toBeUndefined();
  expect((await d.result).receipt).toMatchObject({ kind: "success", text: "已选中 1/1 项", commandId: "synthetic" });
  expect(d.writes).toEqual([[10, 50]]);
});

it("applies a revised subset without treating other completed items as the requested ones", async () => {
  const d = checkList(4);
  await tick();
  await d.advance(0);
  d.progress.steering = "只保留第 1、3 项";
  d.turns[1]!.resolve(reply(click(65)));
  await tick(10);
  expect(d.turns[2]!.promptMetadata).toContain("只保留第 1、3 项");
  await d.advance(2, true);
  expect(d.progress.steering).toBeUndefined();
  expect(d.turns).toHaveLength(3);
  expect((await d.result).receipt?.kind).toBe("success");
  expect([...d.selected]).toEqual([0, 2]);
});

it("retains an unconsumed correction over a failed request and does not resend it after acknowledgement", async () => {
  const d = desktop();
  const progress: DesktopTaskProgress = { goal: "导出两个文件", steering: "按日期排" };
  const run = () => d.runner.run({ goal: progress.goal, progress });
  const first = run();
  await tick();
  d.turns[0]!.reject(new Error("offline"));
  expect((await first).status).toBe("error");
  expect(progress.steering).toBe("按日期排");
  progress.paused = "takeover";
  const second = run();
  await tick();
  expect(d.turns[1]!.promptMetadata).toContain("按日期排");
  d.turns[1]!.resolve(reply(click(400, false)));
  d.show(11);
  await tick(10);
  expect(progress.steering).toBeUndefined();
  expect(d.turns[2]!.promptMetadata).not.toContain("User clarification for this task:");
  d.turns[2]!.resolve(reply());
  await second;
});

it("respects a last-second clarification when the previous write completed the document", async () => {
  const d = documentTask();
  d.bind();
  d.work.scope.selectedIds = ["A"];
  d.focus(11, destination);
  const run = d.run(4);
  await tick();
  d.turns[0]!.resolve(reply(append("初稿")));
  await tick();
  d.progress.steering = "后面只要结论";
  d.focus(12, { ...destination, empty: false, writeMatch: "full" });
  await tick(10);
  expect(d.turns[1]?.promptMetadata).toContain("后面只要结论");
  expect(d.work.verified.map(v => v.item)).toEqual(["A"]);
  d.turns[1]!.resolve(reply());
  expect((await run).receipt?.kind).toBe("success");
  expect(d.progress.steering).toBeUndefined();
  expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
});

it.each(["same", "changed", "unknown", "window", "field", "lost receipt", "point"])(
  "resumeAfterUncertainWrite reads the field before another edit (%s)", async state => {
    const progress: DesktopTaskProgress = { goal: "输入蓝图，然后点击下一项" };
    let resumed = false;
    const d = desktop({ callbacks: { async dispatchAndAwaitResult({ action, basisFrame, onUncertainEffect, onDispatched }) {
      if (action.kind === "inspect") {
        const value = basisFrame.frameId === 10 ? "" : resumed && state === "changed" ? "蓝" : "蓝图";
        const field = resumed && state === "field" ? "标题" : "内容";
        const lineageId = resumed && state === "window" ? "second" : "first";
        return receipt({ axControls: { ...ax(basisFrame), lineageId }, axSnapshot: resumed && state === "unknown" ? "[unchanged]" :
          'TREE:\nAXTextField "' + field + '" value="' + value + '" [focused] @(200,300)' });
      }
      onDispatched?.("edit");
      if (!resumed && state === "lost receipt") {
        onUncertainEffect?.();
        return receipt({ status: "error" });
      }
      return receipt({ commandId: "edit", actionCompletedAtNtpMs: basisFrame.captureNtpMs + 1 });
    } } });
    const run = (maxSteps: number) => d.runner.run({ goal: progress.goal, progress, maxSteps, allowPointerRecovery: true });
    const first = run(1);
    await tick();
    d.turns[0]!.resolve(reply(append("蓝图")));
    await tick();
    d.show(11);
    await tick(10);
    await first;
    expect(progress.paused).toBeDefined();
    progress.lastVerified = "作者：张三";
    resumed = true;
    d.show(12);
    const second = run(2);
    await tick();
    if (d.turns[1]) {
      expect(progress.lastVerified).toBe("作者：张三");
      const retry = append("蓝图");
      if (state === "point") Object.assign(retry.args, { x: 200, y: 300 });
      d.turns[1].resolve(reply(retry, click(500)));
      await tick();
      d.show(13);
      await tick(10);
      d.turns[2]?.resolve(reply());
    }
    const outcome = await second;
    expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(1);
    if (state === "same" || state === "lost receipt" || state === "point") {
      expect(d.writes).toEqual([[12, 500]]);
    } else {
      expect(d.turns).toHaveLength(1);
      expect(d.writes).toEqual([]);
      expect(outcome.receipt?.kind).toBe("paused");
    }
  });

it("uses each export only after the corresponding output appears", async () => {
  const files: string[] = [];
  const progress: DesktopTaskProgress = { goal: "分别导出两份图表，确认全部导出完成" };
  const d = desktop({ callbacks: { async dispatchAndAwaitResult({ basisFrame, action, onDispatched }) {
    if (action.kind === "inspect") return receipt({
      axSnapshot: "TREE:\n" + files.map(f => 'AXStaticText "' + f + '" @(430,460)').join("\n"), axControls: ax(basisFrame),
    });
    const id = "export-" + files.length;
    onDispatched?.(id);
    return receipt({ commandId: id, actionCompletedAtNtpMs: basisFrame.captureNtpMs + 1 });
  } } });
  const exportOne = (x: number, name: string) => [
    call("click", { x, y: 300, intent: "导出图表", expected_result: name }),
    waitFor({ ...until, expected: "已导出 " + name, label: name, next: "确认文件" }),
  ];
  const done = d.runner.run({ goal: progress.goal, progress });
  await tick();
  d.turns[0]!.resolve(reply(...exportOne(100, "overview.png")));
  await tick();
  for (const [i, file] of ["overview.png", "details.png"].entries()) {
    d.show(11 + i * 2, { changedRect: watchRegion });
    await tick(2500);
    expect(d.turns).toHaveLength(i + 1);
    expect(d.writes).toHaveLength(i + 1);
    files.push(file);
    d.show(12 + i * 2, { changedRect: watchRegion });
    await tick(2500);
    expect(d.turns).toHaveLength(i + 2);
    d.turns[i + 1]!.resolve(reply(call("goal_step", { evidence: file, complete: i === 1,
      remaining: i ? [] : ["导出明细"] }), ...(i ? [] : exportOne(400, "details.png"))));
    await tick();
  }
  expect((await done).receipt?.kind).toBe("success");
  expect(progress.pendingEffect).toBeUndefined();
  expect(d.writes).toEqual([[10, 100], [12, 400]]);
});

it("checks the selected value again when a user takes over before narrowing the task", async () => {
  const d = checkList(3, 1);
  await tick();
  await d.advance(0);
  await d.result;
  d.selected.clear();
  d.progress.steering = "只做第一项";
  d.show(12);
  const resumed = d.runner.run({ goal: d.progress.goal, progress: d.progress, maxSteps: 1 });
  await tick();
  d.turns[1]!.resolve(reply());
  expect((await resumed).receipt?.kind).toBe("paused");
  expect(d.progress.verifiedItems?.size).toBe(0);
});

it.each([
  ["只做第三题", 1, [3], false], ["只做 1、3", 2, [1, 3], false],
  ["只保留第 1、3 项，不要发送", 2, [1, 3], false], ["只处理前两项", 2, [2], false],
  ["只保留最后两项", 2, [2], true], ["只选后两项", 2, [2], true],
] as const)("keeps only user-selected positions for %s", (text, total, numbers, last) => {
  expect(requestedScope(text)).toMatchObject({ total, numbers, last });
});

it("remembers a clarification without certifying a pending effect", () => {
  const progress: DesktopTaskProgress = { goal: "依次提交三份资料", pendingEffect: { commandId: "first", frameId: 10 } };
  expect(applyGoalScope(progress, "只做第一项")).toBe(false);
  expect(progress.pendingEffect?.commandId).toBe("first");
  expect(progress.scope?.total).toBe(1);
});

it("keeps an unread format correction on a final write at the user's round limit", async () => {
  const d = documentTask();
  d.bind();
  d.work.scope.selectedIds = ["A"];
  d.focus(11, destination);
  const run = d.run(1);
  await tick();
  d.turns[0]!.resolve(reply(append("初稿")));
  await tick();
  d.progress.steering = "格式改成表格";
  d.focus(12, { ...destination, empty: false, writeMatch: "full" });
  await tick();
  expect((await run).receipt?.kind).toBe("paused");
  expect(d.progress.steering).toBe("格式改成表格");
  expect(d.turns).toHaveLength(1);
});

it.each(["蓝", "蓝图"])("continues the rest of a multi-step goal after a partial edit reads back %s", async value => {
  const progress: DesktopTaskProgress = { goal: "输入蓝图，然后点击下一项" };
  const d = desktop({ callbacks: {
    updatePreview: vi.fn(),
    async dispatchAndAwaitResult({ action, basisFrame, preview }) {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame), axSnapshot:
        'TREE:\nAXTextField "内容" value="' + (basisFrame.frameId === 10 ? "" : value) + '" [focused] @(200,300)' });
      if (preview) return receipt({ status: "skipped_stale", partialTypedText: "蓝" });
      return receipt({ actionCompletedAtNtpMs: basisFrame.captureNtpMs + 1 });
    },
  } });
  const run = () => d.runner.run({ goal: progress.goal, progress, maxSteps: 2, allowPointerRecovery: true });
  const first = run();
  await tick();
  const old = d.turns[0]!;
  old.onToolPreview?.({ op: "begin", action: typed, intent: "Fill" });
  old.onToolPreview?.({ op: "delta", action: { ...typed, text: "蓝" } });
  old.resolve(reply(call("type", { clear_before_typing: false, press_enter: false,
    safety_decision: { decision: "allow" }, intent: "Fill", text: "蓝图", done: true })));
  await tick(10);
  await first;
  expect(progress.paused).toBe("takeover");
  d.show(11);
  const second = run();
  await tick();
  d.turns[1]?.resolve(reply(append("蓝图"), click(500)));
  await tick();
  d.show(12);
  await tick(10);
  d.turns[2]?.resolve(reply());
  await tick();
  await second;
  expect(d.commands.filter(c => !c.preview && c.action.kind === "type").map(c => (c.action as { text: string }).text))
    .toEqual(value === "蓝" ? ["图"] : []);
  expect(d.writes).toEqual([[11, 500]]);
});

it("does not post a preview or a click while explaining the user's selection", async () => {
  const d = desktop({ callbacks: {
    updatePreview: vi.fn(),
    async dispatchAndAwaitResult({ action, basisFrame }) {
      if (action.kind === "inspect") return receipt({ axControls: ax(basisFrame),
        axSnapshot: "[unchanged]\nSelected text: ```\n只读资料\n```" });
      return receipt();
    },
  } });
  const result = d.runner.run({ goal: "解释我选中的这段", maxSteps: 1 });
  await tick();
  expect(d.turns[0]?.promptMetadata).toContain("只读资料");
  d.turns[0]!.onToolPreview?.({ op: "begin", action: typed, intent: "write" });
  d.turns[0]!.resolve(reply(click(200)));
  await tick(10);
  await result;
  expect(d.commands.map(c => c.action.kind)).toEqual(["inspect"]);
});

it.each(["submit", "unknown", "field", "focused"])("draftButtonBounds checks the target before the first preview write (%s)", async target => {
  const updatePreview = vi.fn();
  const d = desktop({ initial: { activeDisplayId: 7 }, callbacks: {
    updatePreview,
    async dispatchAndAwaitResult({ action, basisFrame }) {
      if (action.kind !== "inspect") return receipt();
      const field = target === "field";
      return receipt({ axControls: { ...ax(basisFrame), controls: target === "unknown" ? [] : [{
        role: field ? "AXTextField" : "AXButton", title: field ? "内容" : "发送", enabled: true,
        bounds: { x1: 350, y1: 390, x2: 450, y2: 410 },
      }] } });
    },
  } });
  const run = d.runner.run({ goal: "填写草稿，不要发送", maxSteps: 1 });
  await tick();
  const point = target === "focused" ? undefined : { x: 401, y: 400 };
  const turn = d.turns[0]!;
  turn.onToolPreview!({ op: "begin", action: { ...typed, point }, intent: "输入" });
  turn.onToolPreview!({ op: "delta", action: { ...typed, point, text: "草稿" } });
  turn.resolve(reply(call("type", { ...point, text: "草稿", clear_before_typing: false, press_enter: false, intent: "输入",
    safety_decision: { decision: "allow" }, done: true })));
  await tick(30);
  await run;
  const streamed = target === "field" || target === "focused";
  expect(updatePreview.mock.calls.some(([, op]) => op === "delta")).toBe(streamed);
  expect(d.commands.filter(c => c.preview)).toHaveLength(streamed ? 1 : 0);
  if (target === "submit") expect(d.commands.filter(c => c.action.kind === "type")).toHaveLength(0);
});

it.each(["sent", "failed", "other"])("draftIsNotDelivery reads the result after waiting for a send (%s)", async mode => {
  const d = desktop({ callbacks: {
    async dispatchAndAwaitResult({ action, onDispatched, basisFrame }) {
      if (action.kind === "type") onDispatched?.("send");
      const fresh = basisFrame.frameId >= 12;
      const other = fresh && mode === "other" ? '  AXGroup "同事"\n    AXStaticText "明天见"\n    AXStaticText "已发送"\n' : "";
      const current = !fresh ? (basisFrame.frameId === 10 ? "" : '    AXStaticText "明天见 发送中"\n') :
        mode === "sent" ? '    AXStaticText "明天见"\n    AXStaticText "已发送"\n' : '    AXStaticText "明天见 发送失败"\n';
      return receipt({ commandId: "send", actionCompletedAtNtpMs: 105, axControls: ax(basisFrame),
        axSnapshot: 'TREE:\nAXGroup "会话列表"\n' + other + '  AXGroup "朋友"\n' + current + '    AXTextField "消息" [focused]' });
    },
  } });
  const progress: DesktopTaskProgress = { goal: "发送明天见，成功后关闭窗口" };
  const done = d.runner.run({ goal: progress.goal, progress, maxSteps: 3 });
  await tick();
  d.turns[0]!.resolve(reply(call("type", { text: "明天见", press_enter: true })));
  d.show(11);
  await tick(10);
  d.turns[1]!.resolve(reply(waitFor({ ...until, expected: "已发送", label: "已发送" })));
  await tick();
  d.show(12, { changedRect: watchRegion });
  await tick(2000);
  d.turns[2]?.resolve(reply(call("hotkey", { keys: ["Command", "w"] })));
  d.show(13);
  await tick(310_000);
  const result = await done;
  expect(d.commands.filter(c => c.action.kind === "hotkey")).toHaveLength(mode === "sent" ? 1 : 0);
  if (mode !== "sent") expect(result.receipt?.text).toContain("发送失败");
});

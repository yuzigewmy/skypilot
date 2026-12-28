import { expect, it } from "vitest";
import type { DesktopTaskProgress } from "../src/cua-runner.js";
import { planRequest, verifyGoalStep } from "../src/goal-progress.js";
import { call, replay, verify } from "./fixtures/continuous-task.js";

it.each([
  ["怎么导出这个文件为 PDF", "answer", "single"],
  ["圈出下一步按钮", "annotate", "single"],
  ["暂停一下", "pause", "single"], ["停一下", "stop", "single"], ["继续", "steer", "single"],
  ["帮我处理一下", "clarify", "single"], ["点击第一个结果", "act", "single"],
  ["输入‘最多执行三轮，直到暂停’", "act", "single"],
  ["把这张表按金额从大到小排好", "act", "verify"],
  ["下一盘象棋，最多执行三轮", "act", "sustained", 3],
  ["点击一盘水果", "act", "single"],
] as const)("plans the request separately from its verification scope: %s", (text, intent, goalMode, stepLimit?: number) => {
  expect(planRequest(text)).toEqual({ intent, goalMode, stepLimit });
});

it.each([
  ["尚未导出成功", "导出成功", false],
  ["导出失败：报表.pdf", "报表.pdf", false],
  ["已提交，等待处理中", "已提交", false],
  ["提交成功后关闭此窗口", "提交成功", false],
  ["提交成功后关闭此窗口", "提交成功后关闭此窗口", false],
  ["订单 12", "订单 1", false],
  ["报表.pdf", "报表.pdf", true],
  ["导出成功", "导出成功", true],
] as const)("checks the whole visible result %s before accepting %s", (label, evidence, ok) => {
  const task: DesktopTaskProgress = {
    goal: "处理资料，等待确认",
    pendingEffect: { commandId: "save", frameId: 1, expected: evidence },
  };
  const view = {
    frameId: 2, commandId: "save", before: 'TREE:\nAXButton "导出"',
    after: 'TREE:\nAXStaticText "' + label + '" @(200,200)',
    changed: { x1: 100, x2: 300, y1: 100, y2: 300 },
  };
  expect(verifyGoalStep(task, { evidence, complete: true, x: 200, y: 200 }, view)).toBe(ok);
  expect(task.pendingEffect?.commandId).toBe(ok ? undefined : "save");
  expect(task.lastVerified).toBe(ok ? evidence : undefined);
});

it.each([
  ["订单 1", "订单 12", false],
  ["报表.pdf", "正在导出报表.pdf", false],
  ["报表.pdf", "导出成功：报表.pdf", true],
  ["提交成功", "提交成功后关闭此窗口", false],
] as const)("binds %s to the whole receipt %s", (expected, evidence, ok) => {
  const task: DesktopTaskProgress = {
    goal: "处理资料，等待确认",
    pendingEffect: { commandId: "save", frameId: 1, expected },
  };
  expect(verifyGoalStep(task, { evidence }, {
    frameId: 2, commandId: "save", after: 'TREE:\nAXStaticText "' + evidence + '"',
  })).toBe(ok);
});

it.each([
  ['AXRow "报表.pdf" value="导出失败"', false],
  ['AXRow "处理中" value="报表.pdf"', false],
  ['AXRow "导出成功" value="报表.pdf"', true],
  ['AXStaticText "导出失败"\nAXRow "报表.pdf"', true],
  ['AXRow id="报表.pdf"', false],
  ['AXLink [报表.pdf](url#3) value="导出失败"', false],
  ['AXLink [处理中] value="报表.pdf"', false],
  ['AXLink [导出失败：报表.pdf](url#3)', false],
  ['AXLink [报表.pdf](url#3) @(300,400)', true],
] as const)("checks title and value on the same control (%s)", (row, ok) => {
  const evidence = "报表.pdf";
  const task: DesktopTaskProgress = {
    goal: "导出报表", pendingEffect: { commandId: "save", frameId: 1, expected: evidence },
  };
  expect(verifyGoalStep(task, { evidence }, { frameId: 2, commandId: "save", after: "TREE:\n" + row })).toBe(ok);
});

it.each([
  ["TREE:\n  AXLink [agnes-harness](url#1) (actions: press)", "agnes-harness", true],
  ["TREE:\nAXLink [agnes-harness] [focused] @(300,200)", "agnes-harness", true],
  ["TREE:\nAXLink [[WIP] Launch Checklist] (actions: press)", "[WIP] Launch Checklist", true],
  ["TREE:\nAXLink [[WIP] [UI] Launch] [selected]", "[WIP] [UI] Launch", true],
  ["DIFF:\n+   AXStaticText [agnes-harness](url#2)", "agnes-harness", true],
  ["DIFF:\n- AXLink [agnes-harness](url#1)", "agnes-harness", false],
  ["TREE:\nAXLink [agnes-harness-tools](url#1)", "agnes-harness", false],
  ["TREE:\nAXLink [agnes-harness](url#1)", "url#1", false],
] as const)("checks the complete visible link name in %s", (after, evidence, ok) => {
  const task = { goal: "搜索仓库，然后打开结果" };
  expect(verifyGoalStep(task, { evidence }, { frameId: 2, after })).toBe(ok);
  expect(verifyGoalStep(task, { evidence }, { frameId: 3, before: after, after: 'TREE:\nAXLink "' + evidence + '"' })).toBe(!ok);
});

it.each([
  ["报表", "尚未导出成功", 1],
  ["报表", "导出成功后打开目录", 1],
  ["尚未导出成功", "导出成功", 2],
] as const)("only closes the editor after the result changes from %s to %s", async (before, after, count) => {
  let label: string = before;
  const d = replay({ goal: "导出报表，成功后关闭编辑器" }, {
    view: () => ({ app: "offline.editor", window: "main", labels: [label] }),
    decide() {
      if (d.requests.length === 1) return [call("click", { x: 300, y: 300, expected_result: "导出成功" })];
      if (d.requests.length === 2) return [verify("导出成功"), call("click", { x: 50, y: 20, intent: "关闭编辑器" })];
      return [];
    },
    apply() { label = after; },
  });
  await d.run(5);
  expect(d.actions).toHaveLength(count);
  expect(d.progress.lastVerified).toBe(count === 2 ? "导出成功" : undefined);
});

it.each(["导出失败：报表.pdf", "尚未导出成功", "导出成功"])("checks a dependent action even if expected_result was omitted (%s)", async label => {
  let exported = false;
  const d = replay({ goal: "导出报表，成功后关闭编辑器" }, {
    view: () => ({ app: "editor", window: "main", labels: [exported ? label : "文件"] }),
    decide() {
      if (d.requests.length === 1) return [call("click", { x: 100, y: 100, intent: "点击导出" })];
      if (d.requests.length === 2) return [verify(label.includes("pdf") ? "报表.pdf" : "导出成功"), call("click", { x: 50, y: 20, intent: "关闭编辑器" })];
      return [];
    },
    apply() { exported = true; },
  });
  await d.run(5);
  expect(d.actions).toHaveLength(label === "导出成功" ? 2 : 1);
});

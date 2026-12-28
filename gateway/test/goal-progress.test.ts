import { expect, it } from "vitest";
import type { DesktopTaskProgress } from "../src/cua-runner.js";
import { applyGoalScope, observeListSelection, planRequest, readSelection, verifyGoalStep } from "../src/goal-progress.js";
import { progressCounts } from "../src/task-checkpoint.js";
import { call, replay, verify } from "./fixtures/continuous-task.js";

it.each(["只做 3 项", "只做前三项"])("counts only verified items in the revised selection: %s", instruction => {
  const task: DesktopTaskProgress = { goal: "勾选清单里的项目" };
  const tree = (...selected: number[]) => 'TREE:\nAXList "清单"\n' + [1, 2, 3, 4, 5].map(i =>
    '  AXCheckBox "item ' + i + '" value="' + Number(selected.includes(i)) + '" @(' + i * 100 + ',300)').join("\n");
  expect(observeListSelection(task, tree())).toBe(true);
  expect(readSelection(task, tree(), tree(4, 5))).toBe(false);
  expect(applyGoalScope(task, instruction, tree(4, 5))).toBe(false);
  const first = instruction.includes("前");
  expect(task.verifiedItems?.size).toBe(2);
  expect(progressCounts(task)).toEqual({ verified: first ? 0 : 2, total: 3 });
  expect(task.lastVerified).toBe(first ? "已选中 0/3 项" : "已选中 2/3 项");
  expect(readSelection(task, tree(4, 5), tree(4, 5, 1))).toBe(!first);
  if (first) expect(readSelection(task, tree(4, 5, 1), tree(4, 5, 1, 2, 3))).toBe(true);
  expect(task.lastVerified).toBe("已选中 3/3 项");
});

it.each(['  AXCheckBox value="0" @(300,300)', '  AXList "nested"\n    AXCheckBox "C" value="0" @(300,300)',
  '  AXCheckBox "C" @(300,300)', '… (7 lines omitted)'])("does not infer a complete list with %s", row => {
  const task: DesktopTaskProgress = { goal: "勾选清单里的项目" };
  const tree = 'TREE:\nAXList "清单"\n  AXCheckBox "A" value="0" @(100,300)\n  AXCheckBox "B" value="0" @(200,300)\n' + row;
  expect(observeListSelection(task, tree)).toBe(false);
  expect(task.scope).toBeUndefined();
});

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

it.each([
  ["draft", false], ["cleared", false], ["old", false], ["pending", false], ["failed", false], ["failed draft", false],
  ["failed elsewhere", true], ["new", true], ["duplicate text", true], ["incoming", false],
  ["existing draft sent", true], ["switched", false], ["editable receipt", false],
] as const)("draftIsNotDelivery gates dependent close on the new outgoing result (%s)", async (mode, close) => {
  const message = "晚点到";
  const draft = '  AXTextArea "消息" value="' + message + '" [focused] @(500,880)';
  const bubble = '  AXStaticText "' + message + '" @(780,730)';
  const other = 'AXGroup "其他会话"\n  AXStaticText "发送失败" @(110,100)\n';
  let sent = 0, closed = 0;
  const d = replay({ goal: "发送“晚点到”，成功后关闭窗口" }, {
    confirmActions: false,
    view: () => ({ app: "chat", window: sent && mode === "switched" ? "other" : "room", labels: [] }),
    tree: () => {
      const rows = ['AXGroup "当前对话"'];
      if (mode === "old" || mode === "duplicate text") rows.push(bubble);
      if (sent) {
        if (mode === "draft" || mode === "failed draft") rows.push(draft);
        else if (mode === "editable receipt") rows.push('  AXTextField "标题" value="晚点到"');
        else if (mode === "incoming") rows.push('  AXGroup "对方"\n  ' + bubble);
        else if (mode !== "old" && mode !== "cleared") rows.push(bubble);
        if (mode === "pending") rows.push('  AXStaticText "发送中" @(780,755)');
        if (mode === "failed" || mode === "failed draft") rows.push('  AXStaticText "发送失败" @(780,755)');
      } else if (mode === "existing draft sent") rows.push(draft);
      return "TREE:\n" + (mode === "failed elsewhere" && sent ? other : "") + rows.join("\n");
    },
    decide() {
      if (d.requests.length === 1) return [call("type", { text: message, press_enter: true, intent: "发送消息" })];
      if (d.requests.length === 2) return [verify(message), call("hotkey", { keys: ["Command", "w"] })];
      return [];
    },
    apply(action) { if (action.kind === "type") sent++; else closed++; },
  });
  const result = await d.run(4);
  expect(result.status).not.toBe("error");
  expect(sent).toBe(1);
  expect(closed).toBe(Number(close));
  expect(Boolean(d.progress.pendingEffect)).toBe(!close);
  if (mode === "failed draft") expect(result.receipt?.text).toContain("发送失败，草稿已保留");
});

it.each(["draft", "old", "failed", "sent", "pending"])("draftIsNotDelivery checks automatic observations (%s)", async mode => {
  let sent = false;
  const d = replay({ goal: "发送留言，成功后关闭窗口" }, {
    confirmActions: false,
    view: () => ({ app: "chat", window: "room", labels: [] }),
    tree: () => "TREE:\n" + (!sent && mode !== "old" ? 'AXButton "发送"' : mode === "draft" ? 'AXTextArea "稿" value="再见"' :
      'AXStaticText "再见"' + (mode === "pending" ? '\nAXStaticText "发送中"' : mode === "failed" ? '\nAXStaticText "发送失败"' : "")),
    decide: () => !sent ? [call("type", { text: "再见", press_enter: true })] :
      [call("hotkey", { keys: ["Command", "w"], done: true })],
    apply() { sent = true; },
  });
  await d.run(2);
  expect(d.actions.map(c => c.action.kind)).toEqual(mode === "sent" ? ["type", "hotkey"] : ["type"]);
});

it.each(["sent", "draft", "failed", "pending", "unknown", "ordinary Enter"])(
  "draftIsNotDelivery does not promote a single done call to business success (%s)", async mode => {
    let sent = false;
    const ordinary = mode === "ordinary Enter";
    const goal = ordinary ? "在表格输入甲并按回车" : "发送消息“甲”";
    const d = replay({ goal }, {
      confirmActions: false,
      view: () => ({ app: "editor", window: "a", labels: [] }),
      tree: () => !sent ? 'TREE:\nAXTextField "内容" [focused]' : "TREE:\n" + (mode === "unknown" ? "" :
        mode === "draft" ? 'AXTextField "内容" value="甲"' : 'AXStaticText "甲"' +
        (mode === "failed" ? '\nAXStaticText "发送失败"' : mode === "pending" ? '\nAXStaticText "发送中"' : "")),
      decide: () => [call("type", { text: "甲", press_enter: true, intent: ordinary ? "按回车" : "发送", done: true })],
      apply() { sent = true; },
    });
    const result = await d.run(3);
    expect(d.actions).toHaveLength(1);
    expect(d.requests).toHaveLength(1);
    expect(!!d.progress.completed).toBe(ordinary || mode === "sent");
    if (ordinary) expect(result.receipt?.text).toBe("已输入，已按回车");
    else if (mode === "sent") expect(result.receipt).toMatchObject({ kind: "success", text: "已发送" });
    else expect(result.receipt?.kind).toBe("paused");
  });

it.each(["matching", "other", "same name prefix", "other failure", "other success", "reordered"])(
  "draftIsNotDelivery matches the recipient and the current message (%s)", async mode => {
    let sent = false;
    const current = 'AXGroup "小王"\n  AXTextArea "消息" [focused]';
    const bubble = '\n  AXStaticText "收到"';
    const d = replay({ goal: "给小王发送“收到”，成功后关闭" }, {
      confirmActions: false,
      view: () => ({ app: "chat", window: "a", labels: [] }),
      tree: () => {
        const other = mode === "same name prefix" ? 'AXGroup "小王同事"' : 'AXGroup "张三"';
        if (!sent) return "TREE:\n" + current + (mode === "reordered" ? bubble : "");
        if (mode === "other" || mode === "same name prefix") return "TREE:\n" + current + "\n" + other + bubble;
        return "TREE:\n" + other + bubble + (mode === "other failure" ? '\n  AXStaticText "发送失败"' : "") + "\n" + current + bubble +
          (mode === "other success" ? '\n  AXStaticText "发送失败"' : "");
      },
      decide: () => !sent ? [call("type", { text: "收到", intent: "发送消息", press_enter: true })] :
        [verify("收到"), call("hotkey", { keys: ["Cmd", "W"] })],
      apply() { sent = true; },
    });
    await d.run(2);
    expect(d.actions).toHaveLength(mode === "matching" || mode === "other failure" ? 2 : 1);
  });

it.each([
  ["click", "new", true], ["Return", "new", true], ["generic", "draft", false], ["generic", "failed", false],
  ["generic", "new", true], ["click", "other", false], ["click", "time", false], ["click", "nested", false],
  ["click", "old failure", true], ["click", "grouped", false], ["click", "heading", false], ["click", "parent status", false], ["misleading", "draft", false], ["declared", "failed", false], ["declared", "new", true],
] as const)("draftIsNotDelivery follows an edit through %s and %s", async (mode, state, close) => {
  const message = "我到了";
  const draft = '  AXTextArea "内容" value="我到了" [focused]';
  const bubble = '  AXStaticText "我到了" @(700,500)';
  const failed = '  AXStaticText "发送失败" @(700,540)';
  let sent = false, closed = false;
  const d = replay({ goal: "填写留言并发送，成功后关闭窗口" }, {
    confirmActions: false,
    view: () => ({ app: "chat", window: "main", labels: [] }),
    document: () => undefined,
    controls: [{ role: "AXButton", title: "发送", enabled: true, bounds: { x1: 780, y1: 787, x2: 820, y2: 813 } }],
    tree: () => {
      const rows = ["TREE:", 'AXGroup "旁边"'];
      if (sent && (state === "other" || state === "grouped")) rows.push(bubble);
      rows.push('AXGroup "会话"');
      if (state === "old failure") rows.push(bubble, failed);
      if (!sent) rows.push(d.actions.length ? draft : '  AXTextArea "内容" [focused]');
      else if (state === "draft" || state === "failed" || state === "other" || state === "grouped") rows.push(draft);
      else if (state === "heading") rows.push(draft, '  AXHeading "我到了"');
      else if (state === "parent status") rows.push('  AXGroup "发出"', "  " + bubble, failed);
      else rows.push(bubble);
      if (sent && mode === "misleading") rows.push('  AXStaticText "消息框"');
      if (state === "grouped") return 'TREE:\nAXGroup "聊天列表"\n  ' + rows.slice(1).join("\n  ");
      if (sent && state === "time") rows.push('  AXStaticText "10:30"', failed);
      if (sent && state === "nested") rows.push("  " + failed);
      if (sent && (state === "failed" || state === "other")) rows.push(failed);
      return rows.join("\n");
    },
    decide() {
      if (!d.actions.length) return [call("type", { text: message })];
      if (!sent) return [mode === "Return" ? call("hotkey", { keys: ["Return"] }) :
        call("click", { x: 800, y: 800, intent: mode === "generic" ? "点击右侧" : "点击发送",
          expected_result: mode === "declared" ? "发送成功" : mode === "misleading" ? "消息框" : undefined })];
      return [...mode === "generic" || mode === "misleading" ? [] : [verify(message)], call("hotkey", { keys: ["Command", "W"] })];
    },
    apply(a) { if (sent) closed = true; else if (a.kind !== "type") sent = true; },
  });
  const result = await d.run(3);
  expect(sent).toBe(true);
  expect(closed).toBe(close);
  if (state === "failed") expect(result.receipt?.text).toContain("发送失败，草稿已保留");
});

it.each([
  ["AXStaticText", "发送成功", true], ["AXRow", "10:03 发送成功", true],
  ["AXStaticText", "发送失败", false], ["AXRow", "10:03 发送失败", false],
  ["AXStaticText", "发送中", false], ["AXStaticText", "新增正文 发送成功", false],
] as const)("draftIsNotDelivery recognizes a pruned %s containing the status %s", async (role, marker, close) => {
  let submitted = false;
  const d = replay({ goal: "发送“晚点到”，成功后关闭窗口" }, {
    confirmActions: false,
    view: () => ({ app: "chat", window: "one", labels: [] }),
    tree: () => "TREE:\n" + (submitted ? role + ' "晚点到 ' + marker + '" @(700,500)' : 'AXTextField "消息" [focused]'),
    decide: () => !submitted ? [call("type", { text: "晚点到", press_enter: true })] : [call("hotkey", { keys: ["Command", "W"] })],
    apply() { submitted = true; },
  });
  const result = await d.run(2);
  expect(d.actions).toHaveLength(close ? 2 : 1);
  if (marker.endsWith("失败")) expect(result.receipt?.text).toContain("发送失败");
});

it.each(["draft", "sending", "failed", "sent", "separate groups"])(
  "draftIsNotDelivery identifies an unnamed submit click in the edit batch (%s)", async mode => {
    let edited = false, sent = false;
    const separate = mode === "separate groups";
    const d = replay({ goal: "填写留言并发送，成功后关闭窗口" }, {
      confirmActions: false,
      view: () => ({ app: "chat", window: "one", labels: [] }),
      controls: [{ role: "AXButton", title: "发送", enabled: true, bounds: { x1: 780, y1: 787, x2: 820, y2: 813 } }],
      tree() {
        const rows = ['TREE:', 'AXGroup "王明"'];
        if (sent && mode !== "draft") {
          if (separate) rows.push('  AXGroup "消息列表"');
          rows.push((separate ? "    " : "  ") + 'AXStaticText "晚点到' +
            (mode === "failed" ? " 发送失败" : mode === "sending" ? " 发送中" : "") + '"');
        }
        if (separate) rows.push('  AXGroup "编辑区"');
        rows.push((separate ? "    " : "  ") + 'AXTextField "留言" value="' + (edited && (!sent || mode === "draft") ? "晚点到" : "") + '" [focused]');
        return rows.join("\n");
      },
      decide: () => !edited ? [call("type", { text: "晚点到" }), call("click", { x: 800, y: 800, intent: "点击右侧" })] :
        [call("hotkey", { keys: ["Command", "w"] })],
      apply(a) { if (a.kind === "type") edited = true; if (a.kind === "click") sent = true; },
    });
    await d.run(2);
    expect(sent).toBe(true);
    expect(d.actions.filter(c => c.action.kind === "hotkey")).toHaveLength(mode === "sent" || separate ? 1 : 0);
  });

it.each([["Sent", true], ["Unsent", false], ["Present", false], ["Not sent", false], ["Send failed", false]] as const)(
  "draftIsNotDelivery distinguishes a whole send status from %s", (evidence, ok) => {
    const task: DesktopTaskProgress = { goal: "Send, then close", pendingEffect: {
      commandId: "send", frameId: 1, expected: "sent", submission: { kind: "发送" },
    } };
    expect(verifyGoalStep(task, { evidence }, {
      frameId: 2, commandId: "send", before: 'TREE:\nAXButton "Send"', after: 'TREE:\nAXStaticText "' + evidence + '"',
    })).toBe(ok);
  });

it.each([["Unsent", false], ["Not yet sent", false], ["未发送", false], ["Sending", false], ["Sent", true], ["已发送", true]] as const)(
  "draftIsNotDelivery checks the outgoing row's child status %s", (status, ok) => {
    const task: DesktopTaskProgress = { goal: "发送留言后关闭", pendingEffect: {
      commandId: "send", frameId: 1, expected: "晚点到", submission: { kind: "发送", text: "晚点到" },
    } };
    expect(verifyGoalStep(task, { evidence: "晚点到" }, {
      frameId: 2, commandId: "send", before: 'TREE:\nAXButton "发送"',
      after: 'TREE:\nAXGroup "当前对话"\n  AXRow "晚点到"\n    AXStaticText "' + status + '"',
    })).toBe(ok);
  });

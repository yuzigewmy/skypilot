import { expect, it } from "vitest";
import { call, replay, verify } from "./fixtures/continuous-task.js";

const click = (x: number, intent?: string) => call("click", { x, y: 200, intent });

it.each(["miss", "error", "screenshot", "single goal", "shortcut", "untitled"])("uses a post-click observation to correct the target and continue (%s)", async mode => {
  const tool = mode === "screenshot" ? "take_screenshot" : "inspect_active_window";
  const single = mode === "single goal";
  const retry = mode === "shortcut" ? call("hotkey", { keys: ["Command", "f"] }) : click(500);
  let focused = false, found = false;
  const plan = [call("inspect_active_window", {}), click(100), call(tool, {}), retry,
    call("type", { text: "地图", press_enter: false, done: single }), verify("地图详情", true)];
  const d = replay({ goal: single ? "在搜索框输入地图" : "点击搜索框，然后搜索地图" }, {
    view: () => ({ app: "com.google.Chrome", window: "main", labels: found ? ["地图详情"] : ["搜索"] }),
    tree: () => 'TREE:\nAXSearchField' + (mode === "untitled" ? "" : ' "搜索"') + (focused ? " [focused]" : "") + ' @(500,200)' +
      (found ? '\nAXStaticText "地图详情"' : ""),
    decide: () => plan.length ? [plan.shift()!] : [],
    apply(action) {
      if (mode === "error" && action.kind === "click" && action.point.x === 100) return "error";
      if (action.kind === "click") focused = action.point.x === 500;
      if (action.kind === "hotkey") focused = true;
      if (action.kind === "type") found = focused;
    },
  });
  const result = await d.run(8);
  expect(d.requests[3]?.functionResults?.[0]).toMatchObject({ name: tool, screenshot: { mimeType: "image/jpeg" } });
  expect(d.requests[3]?.promptMetadata).toMatch(/corrected coordinates|shortcut/i);
  expect(d.actions.map(c => c.action.kind === "click" ? c.action.point.x : c.action.kind)).toEqual([100, mode === "shortcut" ? "hotkey" : 500, "type"]);
  expect(found).toBe(true);
  expect(result.receipt?.kind).toBe(single ? "info" : "success");
});

it("stops alternating clicks and inspections when none of the attempts work", async () => {
  let round = 0;
  const d = replay({ goal: "点击菜单，然后打开详情" }, {
    view: () => ({ app: "browser", window: "main", labels: ["菜单"] }),
    decide: () => [++round % 2 ? click(100 * round) : call("inspect_active_window", {})],
    apply() {},
  });
  await d.run(8);
  expect(d.progress.paused).toBe("stalled");
  expect(d.actions).toHaveLength(3);
  expect(d.requests).toHaveLength(5);
});

it("uses the screen after waiting for search suggestions without typing again", async () => {
  let opened = false;
  const plan = [click(100), call("type", { text: "目的地", press_enter: false }), call("wait", { milliseconds: 50 }),
    click(300), verify("路线详情", true)];
  const d = replay({ goal: "搜索目的地，然后打开路线详情" }, {
    view: () => ({ app: "maps", window: "main", labels: opened ? ["搜索", "路线详情"] : ["搜索"] }),
    decide: () => plan.length ? [plan.shift()!] : [],
    apply(action) { if (action.kind === "click" && action.point.x === 300) opened = true; },
  });
  expect((await d.run(7)).receipt?.kind).toBe("success");
  expect(d.actions.map(c => c.action.kind)).toEqual(["click", "type", "wait", "click"]);
});

it.each(["unchanged", "pending", "limit", "cancel"])("bounds correction after a click (%s)", async mode => {
  const inspect = call("inspect_active_window", {});
  const plan = [inspect, click(100, mode === "pending" ? "点击提交" : "打开详情"), inspect];
  const d = replay({ goal: "打开详情，然后查看进度" }, {
    view: () => ({ app: "browser", window: "main", labels: ["详情"] }),
    decide() {
      if (plan.length) return [plan.shift()!];
      if (mode === "cancel") d.controller.abort();
      return [mode === "unchanged" ? inspect : click(500)];
    },
    apply() {},
  });
  const result = await d.run(mode === "limit" ? 3 : 8);
  expect(d.actions).toHaveLength(1);
  expect(d.requests).toHaveLength(mode === "pending" || mode === "limit" ? 3 : 4);
  if (mode === "cancel") expect(result.status).toBe("cancelled_by_user");
  else expect(d.progress.paused).toBe(mode === "limit" ? "step_limit" : mode === "pending" ? "uncertain" : "stalled");
});

it.each(["type and enter", "separate return", "suggestion"])("continues a search without asking whether it was submitted (%s)", async mode => {
  const goal = "搜索 Agnes Harness，然后打开仓库";
  const enter = mode === "type and enter";
  const plan = [click(100), call("type", { text: "Agnes Harness", press_enter: enter, intent: "输入搜索词" }),
    ...(mode === "separate return" ? [call("hotkey", { keys: ["Return"], intent: "提交搜索" })] : []),
    click(200, "打开结果"), verify("仓库首页", true)];
  let stage = 0;
  const d = replay({ goal }, {
    view: () => ({ app: "browser", window: "page", labels: [] }),
    tree: () => 'TREE:\nAXSearchField "搜索" value="' + (stage >= 2 ? "Agnes Harness" : "") + '"' +
      (stage === 1 || stage === 2 ? ' [focused]' : '') + ' @(100,200)\nAXStaticText "' +
      (stage === 4 ? "仓库首页" : stage === 3 ? "匹配结果" : stage === 2 ? "搜索建议" : "搜索") + '"',
    decide: () => plan.length ? [plan.shift()!] : [],
    apply(action) {
      if (action.kind === "click" && action.point.x === 200) stage = 4;
      else stage += action.kind === "type" && action.pressEnter ? 2 : 1;
    },
  });
  const result = await d.run(8);
  expect(stage).toBe(4);
  expect(result.receipt).toMatchObject({ kind: "success", text: "仓库首页" });
  expect(d.progress.pendingEffect).toBeUndefined();
});

it.each(["tree", "no AX", "sparse", "growing", "unchanged", "bounce"])("keeps working through distinct navigation states without rewarding loops (%s)", async mode => {
  let step = 0;
  const labels = ["搜索", "目的地", "路线", "出发时间", "路线详情"];
  const value = () => labels[mode === "bounce" ? step % 2 : mode === "unchanged" ? 0 : step]!;
  const d = replay({ goal: "查找目的地，然后打开路线详情" }, {
    view: () => ({ app: "offline", window: "main", labels: [value()] }),
    tree: () => mode === "sparse" && step < 4 ? 'TREE:\nAXWindow "地图"' :
      mode === "growing" ? 'TREE:\n' + labels.slice(0, step + 1).map(label => 'AXStaticText "' + label + '"').join("\n") :
      mode === "no AX" && step < 4 ? "" : 'TREE:\nAXStaticText "' + value() + '"',
    decide: () => step < 4 ? [click(100 + step * 100)] : [verify("路线详情", true)],
    apply() { step++; },
  });
  const result = await d.run(8);
  if (mode !== "unchanged" && mode !== "bounce") {
    expect(result.receipt).toMatchObject({ kind: "success", text: "路线详情" });
    expect(step).toBe(4);
  } else {
    expect(result.receipt?.kind).toBe("paused");
    expect(result.summary).not.toContain("请检查目标后继续");
    expect(step).toBeLessThan(4);
  }
});

it.each(["导出成功", "尚未导出成功", "导出失败", "处理中"])("checks the result before continuing without a manual prompt (%s)", async label => {
  let step = 0;
  const plan = [call("click", { x: 100, y: 200, expected_result: "导出成功" }), click(200, "打开预览"), verify("预览已打开", true)];
  const d = replay({ goal: "导出文件，成功后打开预览" }, {
    view: () => ({ app: "editor", window: "main", labels: [step === 0 ? "文件" : step === 1 ? label : "预览已打开"] }),
    decide: () => plan.length ? [plan.shift()!] : [],
    apply() { step++; },
  });
  const result = await d.run(6);
  expect(step).toBe(label === "导出成功" ? 2 : 1);
  expect(result.receipt?.kind).toBe(label === "导出成功" ? "success" : "paused");
  expect(result.summary).not.toContain("请先确认");
});

it.each(["提交搜索", "点击搜索按钮", "按回车"])("does not track a search action as a one-time effect (%s)", async intent => {
  const search = intent === "按回车" ? call("hotkey", { keys: ["Return"], intent }) :
    call("click", { x: 100, y: 200, intent, expected_result: "搜索结果" });
  const plan = [call("type", { text: "Agnes Harness", press_enter: false, expected_result: "Agnes Harness" }),
    search, click(300, "打开第一项"), verify("仓库首页", true)];
  let step = 0;
  const d = replay({ goal: "在 GitHub 搜索 Agnes Harness，然后打开仓库，不要发布评论" }, {
    view: () => ({ app: "browser", window: "github", labels: [] }),
    tree: () => 'TREE:\nAXSearchField "搜索" value="' + (step ? "Agnes Harness" : "") + '" [focused] @(500,500)' +
      (step < 2 ? "" : step === 2 ? '\nAXLink [agnes-harness](url#1)' : '\nAXStaticText "仓库首页"'),
    decide: () => plan.length ? [plan.shift()!] : [],
    apply() { step++; },
  });
  expect((await d.run(7)).receipt?.kind).toBe("success");
  expect(step).toBe(3);
});

it.each(["不要回车", "不要发送", "然后回复他"])("respects the current field and instruction after a search (%s)", async suffix => {
  const allowed = suffix === "然后回复他";
  const search = suffix === "不要回车";
  let step = 0;
  const d = replay({ goal: "搜索好友，" + suffix }, {
    view: () => ({ app: "chat", window: "room", labels: [] }),
    tree: () => 'TREE:\n' + (search ? 'AXSearchField "搜索"' : 'AXTextArea "聊天"') + ' [focused] @(500,500)',
    decide: () => [call("hotkey", { keys: ["Return"], intent: "按回车", expected_result: search ? "搜索结果" : "已回复" })],
    apply() { step++; },
  });
  await d.run(5);
  expect(step).toBe(allowed ? 1 : 0);
});

it.each(["automatic", "explicit", "late", "late in other window"])("checks the full result once and discards repeated submits (%s)", async mode => {
  let round = 0, submitted = false, complete = false, late = mode.startsWith("late");
  const d = replay({ goal: "提交表单，然后打开预览" }, {
    view: () => ({ app: "editor", window: mode === "late in other window" && !late ? "other" : "main",
      labels: [complete ? "预览已打开" : !submitted ? "表单" : late ? "处理中" : "已提交"] }),
    decide() {
      switch (++round) {
        case 1: return [click(100, "点击提交")];
        case 2:
          if (late) { late = false; d.show(); return [click(304, "旧位置")]; }
          return [...mode === "explicit" ? [verify("已提交")] : [], click(101, "点击提交"), click(100, "点击提交")];
        case 3: return [click(100, "打开预览")];
        case 4: return [verify("预览已打开", true)];
        default: return [];
      }
    },
    apply() {
      if (submitted) complete = true;
      submitted = true;
    },
  });
  const result = await d.run(7);
  const blocked = mode === "late in other window";
  expect(d.actions.map(c => c.action.kind === "click" && c.action.point.x)).toEqual(blocked ? [100] : [100, 100]);
  expect(result.receipt?.kind).toBe(blocked ? "paused" : "success");
});

it.each(['AXComboBox "Search or jump to…"', 'AXTextField "搜索仓库"', 'AXSearchField "搜索"'])(
  "finishes a search when the model resends the filled query with Return in %s", async field => {
    let step = 0;
    const plan = [call("type", { text: "Agnes", press_enter: false }), call("type", { text: "Agnes", press_enter: true }),
      click(300, "打开第一项"), verify("仓库首页", true)];
    const d = replay({ goal: "在浏览器搜索 Agnes，然后打开仓库" }, {
      view: () => ({ app: "browser", window: "github", labels: [] }),
      tree: () => 'TREE:\n' + field + ' value="' + (step ? "Agnes" : "") + '" [focused] @(500,500)' +
        (step < 2 ? "" : step === 2 ? '\nAXLink [agnes-harness](url#1)' : '\nAXStaticText "仓库首页"'),
      decide: () => plan.length ? [plan.shift()!] : [],
      apply() { step++; },
    });
    const result = await d.run(7);
    expect(d.actions.map(c => c.action.kind)).toEqual(["type", "hotkey", "click"]);
    expect(result.receipt?.kind).toBe("success");
  });

it.each([
  ["给王明发送消息，然后查看回复", "点击发送", "已发送", "已发送给王明", "已发送"],
  ["提交表单，然后查看结果", "点击提交", "已提交", "已提交", undefined],
  ["提交表单，然后查看结果", "点击提交", undefined, "已提交", "提交成功"],
  ["Submit form, then check results", "Submit", "submitted", "submitted", undefined],
] as const)("does not repeat a verified effect for %s when model wording changes (%s / %s)", async (goal, intent, first, label, next) => {
  let step = 0, round = 0;
  const submit = (expected_result?: string) => call("click", { intent, expected_result, x: 200, y: 200 });
  const d = replay({ goal }, {
    confirmActions: false,
    view: () => ({ app: "offline", window: "main", labels: [step ? label : "准备"] }),
    decide: () => ++round === 1 ? [submit(first)] : round === 2 ? [verify(label), submit(next)] : [],
    apply() { step++; },
  });
  await d.run(5);
  expect(d.progress.lastVerified).toBe(label);
  expect(step).toBe(1);
});

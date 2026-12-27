import { expect, it } from "vitest";
import { call, replay, verify } from "./fixtures/continuous-task.js";

const click = (x: number, intent?: string) => call("click", { x, y: 200, intent });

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

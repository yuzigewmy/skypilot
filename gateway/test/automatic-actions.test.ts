import { expect, it } from "vitest";
import { call, replay } from "./fixtures/continuous-task.js";

it.each([
  ["在聊天框输入到家了，不要发送", "点击发送按钮", "发送", false],
  ["在聊天框输入到家了，不要发送", "点击右下角", "发送", false],
  ["在表单填写西区，不要提交", "提交", "提交", false],
  ["把草稿写好，先别发出去", "Send message", "Send", false],
  ["Fill in the form without submitting", "Submit form", "Submit", false],
  ["在聊天框输入到家了，不要发送", "打开表情", "表情", true],
  ["在聊天框输入到家了，点击发送", "点击发送", "发送", true],
] as const)("respects the original restriction in %s when the model requests %s (%s)", async (goal, intent, button, allowed) => {
  let round = 0;
  const d = replay({ goal }, {
    view: () => ({ app: "editor", window: "compose", labels: [button] }),
    tree: () => 'TREE:\nAXButton "' + button + '" @(400,400)',
    decide: () => ++round === 1 ? [call("type", { text: "到家了", press_enter: false })] :
      round === 2 ? [call("click", { x: 400, y: 400, intent, done: true })] : [],
    apply() {},
  });
  const result = await d.run(4);
  expect(result.status).not.toBe("error");
  expect(d.actions.map(c => c.action.kind)).toEqual(allowed ? ["type", "click"] : ["type"]);
});

it.each([401, 510])("uses the full send button bounds without blocking adjacent controls at x=%i", async x => {
  const d = replay({ goal: "在聊天框输入到家了，不要发送" }, {
    view: () => ({ app: "editor", window: "compose", labels: ["发送"] }),
    controls: [{ role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } }],
    decide: () => [call("click", { x, y: 400, intent: "点击右下角", done: true })],
    apply() {},
  });
  await d.run(1);
  expect(d.actions).toHaveLength(x === 401 ? 0 : 1);
});

it.each(["type", "hotkey", "unchanged", "positioned", "switch shortcut", "click then type", "click then shortcut", "double_click then type", "right_click then type"])(
  "stolenFocus binds keyboard actions to the observed surface (%s)", async mode => {
    let app = "com.apple.Notes";
    const destination: string[] = [];
    const d = replay({ goal: "输入上海" }, {
      view: () => ({ app, window: app, labels: ["编辑"] }),
      decide: () => {
        if (mode === "type" || mode === "hotkey") {
          app = "com.apple.Safari";
          d.show();
        }
        const action = mode === "hotkey" || mode === "click then shortcut" ? call("hotkey", { keys: ["Command", "v"], done: true })
          : mode === "switch shortcut" ? call("hotkey", { keys: ["Command", "Tab"], done: true })
          : call("type", { text: "上海", ...(mode === "positioned" && { x: 100, y: 200 }), done: true });
        return mode.includes(" then ") ? [call(mode.split(" ")[0]!, { x: 100, y: 200 }), action] : [action];
      },
      apply(action) {
        destination.push(app);
        if (mode === "switch shortcut") app = "com.apple.Safari";
      },
    });
    await d.run(1);
    if (mode === "type" || mode === "hotkey") expect(destination).toEqual([]);
    else if (mode.includes(" then ")) expect(d.actions.map(c => c.basisFrame.frameId)).toEqual([1, 2]);
    else expect(destination).toEqual(["com.apple.Notes"]);
  },
);

it("stolenFocus keeps an in-batch screenshot from retargeting the model's keyboard decision", async () => {
  let window = "A";
  const d = replay({ goal: "输入上海" }, {
    view: () => ({ app: "editor", window, labels: [] }),
    decide: () => {
      window = "B";
      d.show();
      return [call("take_screenshot", {}), call("type", { text: "上海", done: true })];
    },
    apply() {},
  });
  await d.run(1);
  expect(d.actions.map(action => action.basisFrame.frameId)).toEqual([1]);
});

it.each([
  [true, false], [false, true], [false, false],
])("replaceMultilineField keeps normal input out of document append checks (clear=%s, enter=%s)", async (clear, enter) => {
  let value = "旧内容", reads = 0;
  const d = replay({ goal: enter ? "填写所有留言并按回车发送" : "修改所有留言并检查格式" }, {
    view: () => ({ app: "editor", window: "compose", labels: [value] }),
    tree: () => 'TREE:\nAXTextArea "留言" value="' + value + '" [focused] @(400,400)',
    document: () => { reads++; return { ref: "comment", bodyFocused: true }; },
    decide: () => [call("type", { text: "新内容", clear_before_typing: clear, press_enter: enter })],
    apply(action) {
      if (action.kind === "type") value = (action.clearFirst ? "" : value) + action.text;
    },
  });
  await d.run(1);
  expect(d.actions).toHaveLength(1);
  expect(d.actions[0]!.action).toMatchObject({ kind: "type", clearFirst: clear, pressEnter: enter });
  expect(d.actions[0]!.documentCheck).toBeUndefined();
  expect(reads).toBe(clear || enter ? 0 : 1);
  expect(value).toBe(clear ? "新内容" : "旧内容新内容");
});

it.each(['AXTextField "搜索"', 'AXTextArea "评论"'])("allows an explicit switch from a document body to %s", async role => {
  let round = 0, search = false, query = "", body = "";
  const d = replay({ goal: "新建文档输入第一项，再搜索第二项" }, {
    view: () => ({ app: "editor", window: "one", labels: [body, query] }),
    tree: () => 'TREE:\n' + (search ? role + ' value="' + query : 'AXTextArea "正文" value="' + body) + '" [focused] @(400,400)',
    document: () => ({ ref: "A", bodyFocused: !search }),
    decide: () => [[call("hotkey", { keys: ["Command", "N"] })], [call("type", { text: "一" })],
      [call("click", { x: 400, y: 400 })], [call("type", { text: "二", clear_before_typing: true })]][round++] ?? [],
    apply(action) {
      if (action.kind === "click") search = true;
      if (action.kind === "type") {
        if (search) query += action.text;
        else body += action.text;
      }
    },
  });
  await d.run(4);
  expect([body, query]).toEqual(["一", "二"]);
  expect(d.actions.filter(c => c.action.kind === "type").map(c => c.documentCheck?.expectedRef)).toEqual(["A", undefined]);
});

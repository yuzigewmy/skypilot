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

it.each([
  [400, 400, false], [401, 400, false], [450, 410, false], [451, 400, true],
])("draftButtonBounds rechecks the submit control after editing at (%i,%i)", async (x, y, allowed) => {
  let round = 0, value = "";
  const d = replay({ goal: "写好这条留言，先别发送" }, {
    view: () => ({ app: "editor", window: "compose", labels: ["发送", "表情", value] }),
    tree: () => 'TREE:\nAXTextArea "草稿" value="' + value + '" [focused] @(200,400)\nAXButton "发送" @(400,400)\nAXButton "表情" @(480,400)',
    controls: [
      { role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } },
      { role: "AXButton", title: "表情", enabled: true, bounds: { x1: 451, y1: 390, x2: 510, y2: 410 } },
    ],
    decide: () => ++round === 1 ? [call("type", { text: "晚点到", press_enter: false })] :
      [call("click", { x, y, intent: "点击右下角", done: true })],
    apply(action) { if (action.kind === "type") value = action.text; },
  });
  expect((await d.run(2)).status).not.toBe("error");
  expect(d.actions.map(c => c.action.kind)).toEqual(allowed ? ["type", "click"] : ["type"]);
});

it.each(["moved", "now adjacent", "batch", "space", "hold", "double click", "changed window", "no new index"])(
  "draftButtonBounds follows current controls and window (%s)", async mode => {
    let value = "", round = 0;
    const submit = { role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } };
    const other = { ...submit, title: "表情" };
    const write = call("type", { text: "草稿", press_enter: false });
    const action = mode === "space" ? call("hotkey", { keys: ["Space"], done: true }) :
      call(mode === "hold" ? "hold" : mode === "double click" ? "double_click" : "click",
        { x: 402, y: 409, button: "left", intent: "点击右下角", done: true });
    const d = replay({ goal: "在聊天框输入草稿，先别发" }, {
      view: () => ({ app: "editor", window: mode === "changed window" && value ? "other" : "draft", labels: [value] }),
      tree: () => 'TREE:\nAXButton "发送" ' + (mode === "space" && value ? "[focused] " : "") + "@(400,400)",
      get controls() {
        if (mode === "no new index" && value) return [];
        return [mode === "moved" && !value || (mode === "now adjacent" || mode === "changed window") && value ? other : submit];
      },
      decide: () => mode === "batch" ? [write, action] : ++round === 1 ? [write] : [action],
      apply(a) { if (a.kind === "type") value = a.text; },
    });
    expect((await d.run(mode === "batch" ? 1 : 2)).status).not.toBe("error");
    expect(d.actions.map(c => c.action.kind)).toEqual(mode === "now adjacent" ? ["type", "click"] : ["type"]);
  },
);

it("draftButtonBounds permits a new search result after leaving the chat instead of retaining the old window", async () => {
  let round = 0, searching = false;
  const d = replay({ goal: "先输入草稿不要发送，再打开搜索选结果" }, {
    view: () => ({ app: "editor", window: searching ? "search" : "draft", labels: [searching ? "第一条" : "发送"] }),
    get controls() {
      return [{ role: "AXButton", title: searching ? "第一条" : "发送", enabled: true,
        bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } }];
    },
    decide: () => [[call("type", { text: "草稿" })], [call("hotkey", { keys: ["Command", "f"] })],
      [call("click", { x: 401, y: 400, intent: "选择第一条", done: true })]][round++] ?? [],
    apply(a) { if (a.kind === "hotkey") searching = true; },
  });
  await d.run(3);
  expect(d.actions.map(c => c.action.kind)).toEqual(["type", "hotkey", "click"]);
});

it.each([
  ["footer", call("hotkey", { keys: ["Space"] })],
  ["combined", call("hold", { point: { x: 480, y: 400 }, button: "left", keys: ["Space"] })],
  ["overlap", call("click", { x: 401, y: 400 })],
  ["partial index", call("click", { x: 401, y: 400 })],
  ["positioned", call("type", { x: 401, y: 400, text: "补充" })],
  ["drag", call("drag", { x: 401, y: 400, end_x: 401, end_y: 400 })],
  ["message", call("hotkey", { keys: ["Return"], intent: "提交搜索" })],
  ["submit", call("hotkey", { keys: ["Command", "Return"], intent: "提交搜索" })],
] as const)("draftButtonBounds checks the actual activation target (%s)", async (mode, action) => {
  let round = 0, value = "";
  const submit = { role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } };
  const other = { ...submit, title: "表情", bounds: { x1: 451, y1: 390, x2: 510, y2: 410 } };
  const d = replay({ goal: "填写草稿，不要发送" }, {
    view: () => ({ app: "editor", window: "compose", labels: [value] }),
    tree: () => 'TREE:\nAXButton "发送" ' + (mode === "submit" ? "[focused] " : "") + '@(400,400)\n' +
      (mode === "message" ? 'AXTextField "消息" [focused] @(200,400)' : 'The focused UI element is AXButton "发送" @(400,400)'),
    get controls() {
      if (mode === "partial index" && value) return [other];
      return mode === "overlap" ? [{ ...submit, role: "AXLink", title: "附件" }, submit] : [submit, other];
    },
    decide: () => ++round === 1 ? [call("type", { text: "草稿" })] : [action],
    apply(a) { if (a.kind === "type") value = a.text; },
  });
  expect((await d.run(2)).status).not.toBe("error");
  expect(d.actions.map(c => c.action.kind)).toEqual(["type"]);
});

it.each(["hotkey", "type", "search"])("draftButtonBounds uses the new focus after an in-batch click (%s)", async mode => {
  let clicked = false;
  const d = replay({ goal: "搜索联系人，再填写草稿，不要发送" }, {
    view: () => ({ app: "chat", window: "compose", labels: [] }),
    tree: () => "TREE:\n" + (clicked === (mode === "search") ? 'AXSearchField "搜索"' : 'AXTextArea "聊天"') + " [focused] @(200,400)",
    document: () => undefined,
    decide: () => [call("click", { x: 200, y: 400 }), call("type", { text: "甲", press_enter: mode !== "hotkey" }),
      ...mode === "hotkey" ? [call("hotkey", { keys: ["Return"] })] : []],
    apply(a) { if (a.kind === "click") clicked = true; },
  });
  expect((await d.run(1)).status).not.toBe("error");
  expect(d.actions.map(c => c.action.kind)).toEqual(["click", "type"]);
  expect(d.actions[1]!.action).toMatchObject({ pressEnter: mode === "search" });
});

it.each([true, false])("draftButtonBounds reacquires controls after focus and typing in the same batch (Tab=%s)", async tab => {
  const d = replay({ goal: "只填写草稿" }, {
    view: () => ({ app: "editor", window: "compose", labels: ["发送"] }),
    controls: [{ role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } }],
    decide: () => [call("click", { x: 230, y: 400 }), call("type", { text: "草稿" }),
      ...tab ? [call("hotkey", { keys: ["Tab"] })] : [], call("click", { x: 401, y: 400 })],
    apply() {},
  });
  await d.run(1);
  expect(d.actions.map(c => c.action.kind)).toEqual(tab ? ["click", "type", "hotkey"] : ["click", "type"]);
});

it.each([150, 230])("draftButtonBounds uses the addressed field for positioned Return at x=%i", async x => {
  const d = replay({ goal: "搜索好友，在聊天框输入草稿不要发送" }, {
    view: () => ({ app: "chat", window: "compose", labels: [] }),
    tree: () => 'TREE:\nAXSearchField "搜索" ' + (x === 230 ? "[focused] " : "") + '@(150,400)\nAXTextArea "消息" ' +
      (x === 150 ? "[focused] " : "") + "@(230,400)",
    decide: () => [call("type", { x, y: 400, text: "甲", press_enter: true })],
    apply() {},
  });
  await d.run(1);
  expect(d.actions.map(c => c.action)).toMatchObject([{ kind: "type", pressEnter: x === 150 }]);
});

it.each(['AXTextField "地址栏"', 'AXComboBox "地址栏"', "AXTextField"])("keeps ordinary navigation after a search in %s", async field => {
  let turn = 0;
  const d = replay({ goal: "在浏览器搜索上海天气，然后打开第一条" }, {
    view: () => ({ app: "browser", window: "one", labels: [] }),
    tree: () => 'TREE:\n' + field + ' [focused] @(200,400)',
    decide: () => [[call("type", { text: "上海天气" })], [call("hotkey", { keys: ["Return"], intent: "提交搜索" })],
      [call("click", { x: 300, y: 400, intent: "打开第一条" })]][turn++] ?? [],
    apply() {},
  });
  await d.run(3);
  expect(d.actions.map(c => c.action.kind)).toEqual(["type", "hotkey", "click"]);
});

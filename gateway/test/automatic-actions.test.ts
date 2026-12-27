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

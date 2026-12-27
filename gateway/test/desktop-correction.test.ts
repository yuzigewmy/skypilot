import { expect, it } from "vitest";
import { call, replay, verify } from "./fixtures/continuous-task.js";

const inspect = call("inspect_active_window", {});
const point = { x: 125, y: 205, intent: "private target" };
const drag = (x: number) => call("drag", { start_x: x, start_y: 205, end_x: 750, end_y: 620 });
const shortcut = call("hotkey", { keys: ["Command", "f"] });
const goal = "选中素材，然后打开详情";
const view = () => ({ app: "offline", window: "list", labels: ["素材"] });

it.each(["click", "double_click", "right_click", "scroll", "move", "hotkey", "drag", "failed drag", "type"])(
  "returns observations and a fresh choice after %s", async kind => {
    const action = kind.endsWith("drag") ? drag(125) : kind === "hotkey" ? shortcut :
      kind === "type" ? call("type", { text: "private text", press_enter: false }) : call(kind, point);
    const retry = kind === "drag" ? drag(250) : call("click", { x: 250, y: 205 });
    const plan = [inspect, action, inspect, retry, verify("详情已打开", true)];
    let attempts = 0;
    const d = replay({ goal, paused: "stalled" }, {
      view: () => attempts === 2 ? { ...view(), labels: ["素材", "详情已打开"] } : view(),
      decide: () => plan.length ? [plan.shift()!] : [],
      apply() { if (++attempts === 1 && kind === "failed drag") return "error"; },
    });
    const result = await d.run(8);
    expect(d.requests[3]?.functionResults?.[0]?.name).toBe("inspect_active_window");
    expect(d.actions.map(c => c.action.kind)).toEqual([action.name, retry.name]);
    expect(result.receipt?.kind).toBe("success");
    const events = d.events.filter(e => e.stage === "automation.correction");
    expect(events).toMatchObject([
      { status: "rechecked", action: action.name },
      { status: "attempted", action: retry.name, reason: action.name === retry.name ? "adjusted" : "changed_action" },
      { status: "progress" },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/private|125|素材|205/);
  });

it.each(["unchanged", "pending", "limit", "cancel"])("bounds drag correction (%s)", async mode => {
  const first = drag(125);
  if (mode === "pending") first.args.expected_result = "已落子";
  const plan = [inspect, first, inspect, shortcut];
  const d = replay({ goal }, {
    view,
    decide() {
      if (mode === "cancel" && plan.length === 1) d.controller.abort();
      return plan.length ? [plan.shift()!] : [];
    },
    apply() {},
  });
  const result = await d.run(mode === "limit" ? 3 : 8);
  expect(d.actions.map(c => c.action.kind)).toEqual(mode === "unchanged" ? ["drag", "hotkey"] : ["drag"]);
  if (mode === "cancel") expect(result.status).toBe("cancelled_by_user");
  else expect(d.progress.paused).toBe(mode === "limit" ? "step_limit" : mode === "pending" ? "uncertain" : "stalled");
  if (mode === "unchanged") {
    expect(d.events).toContainEqual(expect.objectContaining({ stage: "automation.correction", reason: "shortcut" }));
    expect(d.events).toContainEqual(expect.objectContaining({ stage: "automation.limit", reason: "stalled", status: "no_progress" }));
  }
});

it.each(["hover", "batch"])("observes the correction and reports the initiating action (%s)", async mode => {
  const hover = mode === "hover";
  const retry = hover ? [call("move", { x: 250, y: 205 })] :
    [call("click", point), call("type", { text: "private text", press_enter: false })];
  const plan = [[inspect], [hover ? call("move", point) : drag(125)], [inspect], retry, [verify("详情已打开", true)]];
  let attempts = 0;
  const d = replay({ goal: hover ? "把鼠标移到素材图标上，直到显示详情" : goal, paused: "stalled" }, {
    view: () => attempts > retry.length ? { ...view(), labels: ["素材", "详情已打开"] } : view(),
    decide: () => plan.shift() ?? [],
    apply() { attempts++; },
  });
  expect((await d.run(8)).receipt?.kind).toBe("success");
  expect(d.events.filter(e => e.stage === "automation.correction").slice(1)).toMatchObject([
    { status: "attempted", action: retry[0]!.name },
    { status: "progress", action: retry[0]!.name },
  ]);
});

it("does not retry after user takeover during a non-streaming recheck", async () => {
  const plan = [inspect, drag(125), inspect, drag(250)];
  const d = replay({ goal }, {
    view,
    decide() {
      if (plan.length === 2) { d.takeover(); d.show(); }
      return plan.length ? [plan.shift()!] : [];
    },
    apply() {},
  });
  const result = await d.run(8);
  expect(d.actions.map(c => c.action.kind)).toEqual(["drag"]);
  expect(result.status).toBe("cancelled_by_user");
});

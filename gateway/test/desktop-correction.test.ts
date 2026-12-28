import { expect, it, vi } from "vitest";
import { call, replay, verify, waitFor } from "./fixtures/continuous-task.js";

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

it("correctFromObservation uses a field focus change with no screen delta", async () => {
  let focused = false, value = "";
  const d = replay({ goal: "点进输入框，然后填写留言" }, {
    view, capture: () => ({ changedRect: undefined }),
    tree: () => 'TREE:\nAXTextField "留言" value="' + value + '" ' + (focused ? "[focused] " : "") + "@(125,205)",
    decide(_, request) {
      if (!request.functionResults) return [call("click", point)];
      if (request.functionResults[0]?.name === "click") return [inspect];
      if (request.functionResults[0]?.result.axSnapshot?.toString().includes("[focused]")) return [call("type", { text: "今天" })];
      return [];
    },
    apply(action) {
      if (action.kind === "click") focused = true;
      if (action.kind === "type" && focused) value += action.text;
    },
  });
  await d.run(5);
  expect(value).toBe("今天");
  expect(d.actions.map(c => c.action.kind)).toEqual(["click", "type"]);
});

it.each(["neighbor", "partial drag"])("correctFromObservation relocates a %s from the latest controls", async mode => {
  const dragging = mode === "partial drag";
  let location = 125, finished = false;
  const d = replay({ goal }, {
    view: () => ({ ...view(), labels: finished ? ["详情已打开"] : ["素材"] }),
    capture: () => ({ changedRect: { x1: 120, y1: 200, x2: 131, y2: 210 } }),
    tree: () => 'TREE:\nAXButton "素材" @(' + location + ',205)' + (finished ? '\nAXStaticText "详情已打开"' : ""),
    decide(screen, request) {
      if (screen.labels.includes("详情已打开")) return [verify("详情已打开", true)];
      if (!request.functionResults) return [dragging ? drag(point.x) : call("click", point)];
      const tree = request.functionResults[0]?.result.axSnapshot;
      const next = typeof tree === "string" && /"素材" @\((\d+),/.exec(tree)?.[1];
      return next ? [dragging ? drag(+next) : call("click", { ...point, x: +next })] : [inspect];
    },
    apply(action) {
      const source = action.kind === "click" ? action.point : action.kind === "drag" ? action.from : undefined;
      if (source?.x !== location) return "error";
      if (location === point.x) location = dragging ? 460 : 250;
      else finished = true;
    },
  });
  const result = await d.run(6);
  expect(d.actions.map(c => c.action.kind === "drag" ? c.action.from.x : c.action.kind === "click" && c.action.point.x))
    .toEqual([125, dragging ? 460 : 250]);
  expect(result.receipt?.kind).toBe("success");
});

it("correctFromObservation waits for the target window to load without repeating its opening click", async () => {
  vi.useFakeTimers();
  try {
    let open = false, ready = false;
    const d = replay({ goal: "打开页面，等到加载完成后查看详情" }, {
      view: () => ({ ...view(), labels: ready ? ["详情已打开"] : open ? ["加载中"] : ["入口"] }),
      capture: () => ({ busyAnimation: open && !ready }),
      decide(screen) {
        if (screen.labels.includes("入口")) return [call("click", point)];
        if (screen.labels.includes("加载中")) return [waitFor("详情已打开", "核实页面")];
        return [verify("详情已打开", true)];
      },
      apply() { open = true; },
    });
    const run = d.run(5);
    await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 4; i++) { d.show(); await vi.advanceTimersByTimeAsync(2000); }
    expect(d.requests).toHaveLength(2);
    ready = true;
    d.show();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await run).receipt?.kind).toBe("success");
    expect(d.actions).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["unknown", "same", "alternative", "Return", "other expected", "different message", "different message same receipt"])(
  "correctFromObservation never replays a submission on a near-identical screen (%s)", async mode => {
    const sent: string[] = [];
    const another = mode.startsWith("different message");
    const d = replay({ goal: another ? "发送甲，再发送乙" : "发送甲，然后查看回复" }, {
      confirmActions: false, view, capture: () => ({ changedRect: undefined }),
      tree: () => 'TREE:\nAXButton "发送" @(125,205)' + (!sent.length || mode === "unknown" ? "" : '\nAXStaticText "甲"'),
      decide() {
        if (sent.length && mode === "alternative") return [call("click", { ...point, intent: "点击发送" })];
        if (sent.length && mode === "Return") return [call("hotkey", { keys: ["Return"] })];
        const expected = mode === "different message same receipt" || mode === "other expected" && sent.length;
        return [call("type", { text: another && sent.length ? "乙" : "甲", intent: "发送消息", press_enter: true,
          expected_result: expected ? "已发送" : undefined })];
      },
      apply(action) { sent.push(action.kind === "type" ? action.text : "click"); },
    });
    await d.run(2);
    expect(sent).toEqual(another ? ["甲", "乙"] : ["甲"]);
  },
);

it.each(["click", "Return", "type"])("correctFromObservation preserves receipts with no prior edit text (%s)", async first => {
  const submit = { intent: "提交表单", expected_result: "已提交" };
  const type = call("type", { ...submit, text: "甲", press_enter: true });
  let count = 0;
  const d = replay({ goal: "提交表单，然后打开预览" }, {
    confirmActions: false, view: () => ({ ...view(), labels: [count ? "已提交" : "表单"] }),
    decide: () => count || first === "type" ? [type] : [first === "click" ? call("click", { ...point, ...submit }) :
      call("hotkey", { ...submit, keys: ["Return"] })],
    apply() { count++; },
  });
  await d.run(2);
  expect(count).toBe(1);
});

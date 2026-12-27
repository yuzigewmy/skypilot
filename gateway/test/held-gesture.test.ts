import { expect, it } from "vitest";
import { call, replay, verify } from "./fixtures/continuous-task.js";

const goal = "把素材拖到归档区，然后确认已归档";
const inspect = call("inspect_active_window", {});
const start = { x: 200, y: 300 };
const hold = call("hold", { ...start, button: "left" });
const move = call("move", { x: 700, y: 600 });
const release = call("release", {});
const view = () => ({ app: "offline", window: "organizer", labels: ["素材"] });

it.each(["invalid hold", "missed drop"])("checks the result of a complete gesture after %s", async mode => {
  const retry = call("drag", { start_x: 200, start_y: 300, end_x: 750, end_y: 600 });
  const plan = mode === "invalid hold" ? [inspect, call("hold", start), hold, move, release]
    : [inspect, hold, move, release, inspect, retry];
  let archived = false;
  const d = replay({ goal }, {
    view: () => archived ? { ...view(), labels: ["素材已归档"] } : view(),
    decide(screen) {
      if (screen.labels.includes("素材已归档")) return [verify("素材已归档", true)];
      return plan.length ? [plan.shift()!] : [];
    },
    apply(action) {
      if (action.kind === (mode === "invalid hold" ? "release" : "drag")) archived = true;
    },
  });
  const result = await d.run(10);
  expect(d.actions.map(c => c.action.kind)).toEqual(mode === "invalid hold" ?
    ["hold", "move", "release"] : ["hold", "move", "release", "drag"]);
  expect(result.receipt?.kind).toBe("success");
});

it("releases once on interruption without resuming the gesture", async () => {
  const plan = [hold, move, release];
  const d = replay({ goal }, {
    view,
    decide() {
      if (plan.length === 1) d.controller.abort();
      return [plan.shift()!];
    },
    apply() {},
  });
  expect((await d.run(8)).status).toBe("cancelled_by_user");
  expect(d.actions.map(c => c.action.kind)).toEqual(["hold", "move", "release"]);
});

it.each([move, release])("bounds repeated hold/$name without progress", async action => {
  let turn = 0;
  const d = replay({ goal }, {
    view,
    decide: () => [turn++ % 2 === 0 ? hold : action],
    apply() {},
  });
  await d.run(16);
  expect(d.progress.paused).toBe("stalled");
  expect(d.actions.at(-1)?.action.kind).toBe("release");
});

it("does not reward alternating malformed holds and cleanup releases", async () => {
  let turn = 0;
  const d = replay({ goal }, {
    view,
    decide: () => [turn++ % 2 === 0 ? call("hold", start) : hold],
    apply() {},
  });
  const result = await d.run(16);
  expect(d.progress.paused).toBe("stalled");
  expect(result.summary).not.toContain("未执行桌面操作");
  expect(d.events).toContainEqual({ stage: "automation.gesture", action: "release", status: "ok", reason: "cleanup" });
});

it("can correct a missed gesture even after repairing a malformed hold", async () => {
  const plan = [inspect, call("hold", start), hold, move, release, inspect, hold, move, release, verify("素材已归档", true)];
  let drops = 0;
  const d = replay({ goal }, {
    view: () => drops === 2 ? { ...view(), labels: ["素材已归档"] } : view(),
    decide: () => plan.length ? [plan.shift()!] : [],
    apply(action) { if (action.kind === "release") drops++; },
  });
  expect((await d.run(14)).receipt?.kind).toBe("success");
  expect(d.actions.map(c => c.action.kind)).toEqual(["hold", "move", "release", "hold", "move", "release"]);
  expect(d.events).toContainEqual({ stage: "automation.correction", action: "release", status: "attempted", reason: "gesture" });
});

it("stops on user takeover between move and release and only cleans up once", async () => {
  const cycle = [hold, move, release];
  let turn = 0;
  const d = replay({ goal }, {
    view,
    decide() {
      if (turn === 2) { d.takeover(); d.show(); }
      return [cycle[turn++ % 3]!];
    },
    apply() {},
  });
  const result = await d.run(12);
  expect(d.actions.map(c => c.action.kind)).toEqual(["hold", "move", "release"]);
  expect(result.status).toBe("cancelled_by_user");
});

it("keeps a late hold receipt for cleanup when the user takes over during dispatch", async () => {
  const plan = [hold, move, release];
  const d = replay({ goal }, {
    view,
    decide: () => plan.length ? [plan.shift()!] : [],
    apply(action) {
      if (action.kind === "hold") { d.takeover(); d.show(); }
    },
  });
  const result = await d.run(8);
  expect(d.actions.map(c => c.action.kind)).toEqual(["hold", "release"]);
  expect(result.status).toBe("cancelled_by_user");
});

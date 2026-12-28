import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isGuidanceOnly, resolveInputDisposition } from "../src/instant-router.js";
import { createDocumentWork } from "../src/document-work.js";
import { planRequest } from "../src/goal-progress.js";
import { call, Match, replay, verify, waitFor } from "./fixtures/continuous-task.js";

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const goal = "继续这盘离线中国象棋，直到终局";

async function wake(d: ReturnType<typeof replay>, update: () => void) {
  const counts = [d.requests.length, d.actions.length];
  d.show({ busyAnimation: true });
  await tick(2000);
  expect([d.requests.length, d.actions.length]).toEqual(counts);
  update();
  d.show();
  await tick(1600);
}

describe("continuous desktop tasks", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    const pending = vi.getTimerCount();
    vi.useRealTimers();
    expect(pending).toBe(0);
  });

  it("follows consecutive replies in the same capture beyond the first review", async () => {
    const game = new Match("红", "终局红胜", true);
    const d = replay({ goal }, game);
    const result = await d.run();
    expect(game.moves, result.summary).toHaveLength(32);
    expect(result.receipt).toEqual({ kind: "success", text: "58-59 终局红胜" });
    expect(d.actions).toHaveLength(32);
    expect(d.requests).toHaveLength(33);
  });

  it.each([["红", "终局和棋", 24], ["黑", "终局黑负", 25]] as const)(
    "plays 32 turns as %s through flips, resizing and delayed replies (%s)", async (side, ending, waits) => {
      const game = new Match(side, ending);
      const d = replay({ goal }, game);
      const done = d.run();
      await tick();
      for (let i = 0; i < waits; i++) {
        expect(d.phases.filter(p => p === "waiting")).toHaveLength(i + 1);
        const counts = [d.requests.length, d.actions.length];
        game.clock--;
        d.show({ changedRect: { x1: 0, y1: 0, x2: 98, y2: 98 } });
        await tick(i ? 2000 : 120_001);
        expect([d.requests.length, d.actions.length]).toEqual(counts);
        await wake(d, () => game.reply());
      }
      const result = await done;
      expect(game.finished, result.summary).toBe(true);
      expect(result.receipt).toEqual({ kind: "success", text: game.moves.at(-1) + " " + ending });
      expect(game.replies).toBe(side === "红" ? 31 : 32);
      expect(new Set(game.moves).size).toBe(32);
      expect(game.moves[12]).toContain("吃子");
      expect(game.pawn).toBeUndefined();
      expect(d.actions).toHaveLength(32);
      expect(d.requests).toHaveLength(33 + waits);
      expect(d.reviews).toEqual([12, 24, 36, 48]);
      expect(d.phases.filter(p => p === "still_waiting")).toHaveLength(1);
      expect(d.progress.pendingEffect).toBeUndefined();
    },
  );

  it("honors a 12-round limit even with immediate replies and a move pending verification", async () => {
    const game = new Match("红", "终局红胜", true);
    const d = replay({ goal }, game);
    expect((await d.run(12)).receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("uncertain");
    expect(d.requests).toHaveLength(12);
    expect(game.moves).toHaveLength(12);
    expect(d.progress.pendingEffect?.expected).toBe(game.moves.at(-1));
  });

  it("never replays a drag when only selection appeared despite a successful receipt", async () => {
    const game = new Match("红", "终局红胜");
    game.apply = () => { game.selectedOnly = true; };
    const d = replay({ goal }, game);
    expect((await d.run()).receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("uncertain");
    expect(d.progress.pendingEffect?.expected).toBe("89-88");
    expect(d.actions).toHaveLength(1);
    expect(game.moves).toEqual([]);
  });

  it("rejects a claimed win when the score contains only a confirmed move", async () => {
    const game = new Match("红", "终局红胜");
    const decide = game.decide;
    game.decide = (s, r) => s.ours ? decide(s, r) :
      r.functionResults?.[0]?.name === "goal_step" ? [] : [verify("89-88 终局红胜", true)];
    const d = replay({ goal }, game);
    expect((await d.run()).receipt?.kind).toBe("paused");
    expect(game.finished).toBe(false);
    expect(game.moves).toEqual(["89-88"]);
    expect(d.actions).toHaveLength(1);
  });

  it("resynchronizes after a user plays the first move during takeover", async () => {
    const game = new Match("黑", "终局和棋", true);
    const d = replay({ goal }, game);
    const done = d.run();
    await tick();
    d.takeover();
    game.reply();
    game.apply({ kind: "drag", from: { x: 800, y: 850 }, to: { x: 720, y: 850 } });
    d.show();
    await tick(2000);
    expect((await done).status).toBe("cancelled_by_user");
    expect(d.progress.paused).toBe("takeover");
    expect(d.actions).toHaveLength(0);
    expect((await d.run()).receipt?.kind).toBe("success");
    expect(d.actions).toHaveLength(31);
    expect(game.moves.slice(0, 2)).toEqual(["0-1", "1-2"]);
    expect(game.finished).toBe(true);
  });

  it.each(["stop", "window", "timeout"])("drops a late reply after %s while waiting", async change => {
    const game = new Match("红", "终局红胜");
    const d = replay({ goal }, game);
    const done = d.run();
    await tick();
    expect(d.phases).toEqual(["waiting"]);
    if (change === "timeout") await tick(300_000);
    if (change === "stop") d.controller.abort("escape");
    if (change === "window") game.window = "different-game";
    game.reply();
    d.show();
    await tick(2000);
    const result = await done;
    if (change === "stop") expect(result.status).toBe("cancelled_by_user");
    else expect(result.receipt?.kind).toBe("paused");
    expect(d.actions.map(c => c.action.kind)).toEqual(["drag"]);
    expect(d.requests).toHaveLength(2);
  });

  it.each(["waiting", "round 12"])("keeps the new task in control when switching during %s", async stage => {
    const game = new Match("红", "终局红胜", stage === "round 12");
    const { decide, apply } = game;
    let scrolled = 0, release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    game.decide = (s, r) => r.goal === "向下滚动"
      ? [call("scroll", { x: 500, y: 500, direction: "down", intent: "向下滚动", done: true })] : decide(s, r);
    game.apply = action => {
      if (action.kind === "scroll") scrolled += action.deltaY;
      else {
        apply(action);
        if (game.moves.length === 12) return delayed;
      }
    };
    const d = replay({ goal }, game);
    const old = d.run();
    await tick();
    const count = stage === "waiting" ? 1 : 12;
    expect(game.moves).toHaveLength(count);
    expect(d.phases).toEqual(stage === "waiting" ? ["waiting"] : []);
    expect((await d.runner.run({ goal: "向下滚动" })).stepsExecuted).toBe(1);
    expect(scrolled).toBe(-300);
    if (stage === "waiting") game.reply();
    d.show();
    release();
    await tick(2000);
    expect((await old).status).toBe("cancelled_by_user");
    expect(d.actions).toHaveLength(count + 1);
    expect(d.actions.at(-1)?.action.kind).toBe("scroll");
    expect(d.requests.at(-1)?.goal).toBe("向下滚动");
  });

  it.each(["deciding", "dispatched"])("stops at review 12 while %s", async stage => {
    const game = new Match("红", "终局红胜", true);
    const d = replay({ goal }, game);
    const { decide, apply } = game;
    game.decide = (s, r) => {
      if (stage === "deciding" && d.requests.length === 12) d.controller.abort("escape");
      return decide(s, r);
    };
    game.apply = action => {
      apply(action);
      if (stage === "dispatched" && game.moves.length === 12) d.controller.abort("escape");
    };
    expect((await d.run()).status).toBe("cancelled_by_user");
    expect(d.requests).toHaveLength(12);
    expect(d.actions).toHaveLength(stage === "deciding" ? 11 : 12);
    expect(game.moves.length).toBe(d.actions.length);
  });

  it("reads a correction at round 12 before committing the proposed move", async () => {
    const game = new Match("红", "终局和棋", true);
    const d = replay({ goal }, game);
    const correction = "只读棋谱，先不要继续走";
    const decide = game.decide;
    game.decide = (s, r) => {
      if (d.requests.length === 12) d.progress.steering = correction;
      return r.promptMetadata?.includes(correction) ? [] : decide(s, r);
    };
    expect((await d.run()).receipt?.kind).toBe("paused");
    expect(d.requests).toHaveLength(13);
    expect(d.requests[12]!.promptMetadata).toContain(correction);
    expect(d.actions).toHaveLength(11);
    expect(game.moves).toHaveLength(11);
  });

  it.each(["single", "select", "hover", "inspect", "select + inspect", "middle inspect", "submit", "submit + inspect", "other receipt", "window",
    "boundary select", "boundary submit", "boundary submit + inspect", "boundary other receipt", "boundary old receipt"])(
    "attributes a new receipt to the submitting command inside a batch (%s)", async mode => {
      const label = "Receipt 251";
      const boundary = mode.startsWith("boundary");
      const labels = mode === "boundary old receipt" ? ["Choose", label] : ["Choose"];
      const click = (x: number) => call("click", { x, y: 240 });
      let window = "list", reads = 0, round = boundary ? -1 : 0;
      const d = replay({ goal: "选择报表，导出到资料夹，查看 Receipt 251" }, {
        view: () => ({ app: "offline.catalog", window, labels }),
        tree() {
          reads++;
          return "TREE:\n" + labels.map(text => 'AXButton "' + text + '"').join("\n");
        },
        decide() {
          round++;
          if (!round) return [call("take_screenshot", {})];
          if (round === 1) return [click(100)];
          if (round === 2) {
            const batch = [];
            if (mode === "inspect") labels.push(label);
            else if (mode === "hover") batch.push(call("move", { x: 150, y: 240 }));
            else if (mode !== "single") batch.push(click(150));
            if (mode.includes("inspect")) batch.push(call("inspect_active_window", {}));
            if (mode === "middle inspect") batch.push(click(175));
            return [...batch, call("click", { x: 200, y: 240, expected_result: label })];
          }
          return round === 3 ? [verify(label, true)] : [];
        },
        apply(action) {
          if (action.kind !== "move" && action.kind !== "click") throw new Error("Unexpected dispatch");
          if (action.point.x === 150) {
            if (mode === "window") window = "another";
            if (mode === "boundary old receipt") labels.pop();
            if (mode.endsWith("other receipt")) labels.push("Receipt 252");
            if (mode.includes("select") || mode === "hover" || mode === "middle inspect") labels.push(label);
          }
          if (action.point.x === 175) labels.pop();
          if (action.point.x === 200 && !labels.includes(label)) labels.push(label);
        },
      });
      const done = d.run(4);
      await tick(100);
      const verified = mode === "single" || mode.includes("submit") || mode.endsWith("other receipt");
      expect((await done).receipt?.kind).toBe(verified ? "success" : "paused");
      expect(d.progress.lastVerified).toBe(verified ? label : undefined);
      if (mode === "window") expect(d.actions).toHaveLength(2);
      else {
        expect(d.requests).toHaveLength(boundary && verified ? 4 : 3);
        expect(reads).toBe(mode === "single" ? 3 : mode === "middle inspect" ? 5 : 4);
        expect(d.progress.pendingEffect?.expected).toBe(verified ? undefined : label);
        if (mode.endsWith("other receipt")) expect(JSON.stringify(d.requests.at(-1))).not.toContain("Receipt 252");
      }
    });

  const transientLabels = ["倒计时 59秒", "+2", "2", "２", "٢", "00:04.9", "4.0", "1,000", "倒计时 ４.９ 秒",
    "处理中", "请稍候", "Processing", "Please wait"];
  function buildList(mode: string, check?: ReturnType<typeof verify>) {
    const click = (x: number) => call("click", { x, y: 240 });
    const items = ["清单甲", "清单乙"];
    let round = 0, stage = 0;
    const labels = () => {
      if (stage === 3) return ["预览已打开"];
      if (stage === 2 && transientLabels.includes(mode)) return ["目录", mode];
      if (stage === 2 && mode !== "pixels" || mode === "bounce" && !stage) return ["目录", ...items];
      return ["目录"];
    };
    const d = replay({ goal: "选择目录，生成清单，最后打开预览" }, {
      view: () => ({ app: "offline.catalog", window: stage === 2 && mode === "window" ? "other" : "list", labels: labels() }),
      tree: () => "TREE:\n" + labels().map(label => '  AXButton "' + label + '"').join("\n") +
        '\n  AXTextField value="' + stage + '"',
      decide(screen) {
        switch (++round) {
          case 1: return [call("inspect_active_window", {})];
          case 2: return [click(100)];
          case 3: return [mode === "pending" || mode === "unmatched pending"
            ? call("click", { x: 200, y: 240, expected_result: mode === "pending" ? items[0] : "清单丙" }) : click(200)];
          case 4:
            if (check) return [check];
            if (mode === "stop") d.controller.abort("escape");
            if (mode === "takeover") d.takeover();
            if (mode === "switch") d.show({ frontmostBundleId: "other" });
            if (mode === "replay") return [click(200), verify(items[0]!)];
            if (mode === "wrong") return [verify("错误的清单"), verify(items[0]!)];
            if (mode === "partial") return [verify("清单")];
            return [verify(screen.labels[1]!), click(200)];
          case 5: return [click(300)];
          case 6: return [verify(screen.labels[0]!, true)];
          default: return [];
        }
      },
      apply(action) {
        if (action.kind !== "click" || action.point.x !== (stage + 1) * 100) throw new Error("Unexpected dispatch");
        stage++;
        if (stage === 2 && mode === "time") d.progress.activeMs = 600_000;
        if (stage === 2 && mode === "error") return "error";
      },
    });
    return d;
  }

  it.each(["complete", "pending"])("checks a newly added result once after inspection and two clicks, then resumes only after verification (%s)", async mode => {
    const d = buildList(mode);
    const done = d.run();
    await tick(100);
    expect((await done).receipt?.kind).toBe("success");
    expect(d.requests).toHaveLength(6);
    expect(d.requests[3]!.promptMetadata).toMatch(/goal_step.*verbatim/i);
    expect(JSON.stringify(d.requests[3])).not.toMatch(mode === "pending" ? /AXButton|清单乙/ : /AXButton|清单甲|清单乙/);
    expect(d.requests[4]!.promptMetadata).toContain("清单甲");
    expect(d.requests[4]!.functionResults).toMatchObject([
      { name: "goal_step", result: { status: "ok" } }, { name: "click", result: { status: "skipped_stale" } },
    ]);
    expect(d.actions.map(({ action }) => action.kind === "click" && action.point.x)).toEqual([100, 200, 300]);
    expect(d.progress.pendingEffect).toBeUndefined();
  });

  it.each([
    ["右侧列表新增第3组：“清单甲”“清单乙”。后台已回应，可以继续。", "清单乙"],
    ['New results: "清单乙", "清单甲". Ready for review.', "清单甲"],
    ["出现了「清单乙」，任务未完成。", "清单乙"],
    ["新增“清单甲”。尚未结束。", "清单甲"],
    ["新结果：清单甲、清单乙。", "清单乙"],
  ])("keeps only the last complete new label quoted in %s", async (evidence, label) => {
    const d = buildList("complete", verify(evidence));
    const done = d.run();
    await tick(100);
    expect((await done).receipt?.kind).toBe("success");
    expect(d.requests[4]!.promptMetadata).toContain("Last verified: " + label);
    expect([...d.progress.facts!].filter(fact => fact.includes("清单"))).toEqual(["offline.catalog:list:" + label]);
  });

  it.each([
    "新增“清单”", "新增“清单甲乙”", "并未出现“清单甲”", 'No "清单乙" appeared.', "“清单甲”不存在。",
    "看不到“清单乙”", "找不到“清单乙”", "并无“清单乙”", "列表无“清单乙”", "列表新增：清单甲、清单丙。",
    "新增“清单甲”“清单丙”", "已看到“目录”", "新结果：清单乙副本。",
  ])("rejects incomplete, stale or contradicted citations in %s", async evidence => {
    const d = buildList("complete", verify(evidence));
    const done = d.run();
    await tick(100);
    expect((await done).receipt?.kind).toBe("paused");
    expect(d.requests).toHaveLength(4);
    expect(d.progress.lastVerified).toBeUndefined();
  });

  it("does not use a cited intermediate result to certify completion", async () => {
    const d = buildList("complete", verify("已打开预览，列表中显示“清单甲”。", true));
    const done = d.run();
    await tick(100);
    expect((await done).receipt?.kind).toBe("paused");
    expect(d.progress.lastVerified).toBeUndefined();
  });

  it.each(["replay", "wrong", "partial", "stop", "takeover", "switch"])("ends the read-only result check on %s", async mode => {
    const d = buildList(mode);
    const done = d.run();
    await tick(10_000);
    const result = await done;
    expect(d.requests).toHaveLength(4);
    expect(d.actions).toHaveLength(2);
    expect(d.progress.lastVerified).toBeUndefined();
    if (mode === "stop" || mode === "takeover") expect(result.status).toBe("cancelled_by_user");
    else expect(d.progress.paused).toBe("stalled");
  });

  it.each([...transientLabels, "pixels", "bounce", "window", "unmatched pending", "time", "limit", "error"])(
    "does not extend the third stalled turn for %s", async mode => {
      const d = buildList(mode);
      const done = d.run(mode === "limit" ? 3 : undefined);
      await tick(100);
      expect((await done).receipt?.kind).toBe("paused");
      expect(d.requests).toHaveLength(3);
      expect(d.actions).toHaveLength(2);
      expect(d.progress.lastVerified).toBeUndefined();
      if (mode === "unmatched pending") expect(d.progress.pendingEffect?.expected).toBe("清单丙");
    });

  it.each([
    [goal, "炮二平五", false],
    [goal, "本局胜率 63%", false],
    [goal, "第 4 手，等待对方", false],
    [goal, "暂未分胜负", false],
    [goal, "尚未到终局", false],
    [goal, "等待终局", false],
    [goal, "红胜", true],
    [goal, "黑负", true],
    ["继续比赛，直到明确胜负或和棋。只在比赛区域操作", "和棋", true],
    ["继续比赛，直到明确胜负或和棋。只在比赛区域操作", "第一轮", false],
    ["继续检查，直到出现已完成", "批次甲", false],
    ["继续检查，直到出现已完成", "出现新条目", false],
    ["点击刷新直到出现已完成", "已刷新", false],
    ["点击刷新直到出现已完成", "已完成", true],
    ["Click Refresh until ready", "Refreshed", false],
    ["Click Refresh until ready", "Ready", true],
    ["继续检查，直到出现已完成", "已完成", true],
    ["Continue until ready", "Batch A", false],
    ["Continue until ready", "Not ready", false],
    ["Continue until ready", "Ready", true],
  ] as const)("checks the requested end state of %s against %s", async (goal, label, complete) => {
    let clicks = 0, round = 0;
    const d = replay({ goal }, {
      view: () => ({ app: "offline.progress", window: "results", labels: clicks === 2 ? ["记录", label] : ["记录"] }),
      decide() {
        if (++round === 1) return [call("inspect_active_window", {})];
        if (round < 4) return [call("click", { x: round * 100, y: 240 })];
        return [verify(label, true)];
      },
      apply() { clicks++; },
    });
    const result = await d.run();
    expect(result.receipt?.kind).toBe(complete ? "success" : "paused");
    expect(d.requests).toHaveLength(4);
    expect(clicks).toBe(2);
  });

  const previews = ['AXImage "摘要"', 'AXImage "明细"'];
  const reports = ['AXButton "核对完成"', 'AXButton "下载报表"'];
  it.each([
    ["added", previews, reports, 4, true],
    ["fewer controls", previews, ['AXStaticText "核对完成"'], 4, true],
    ["unverified", previews, reports, 4, false],
    ["renamed", ['AXButton "摘要"', 'AXButton "明细"'], reports, 3, false],
    ["reordered", [...reports].reverse(), reports, 3, false],
    ["counter", ['AXButton "摘要"'], ['AXButton "核对完成"', 'AXStaticText "42"'], 3, false],
    ["bounce", previews, reports, 3, false],
  ] as const)("checks only new results in growing control roles (%s)", async (mode, before, after, rounds, complete) => {
    let clicks = 0, round = 0;
    const rows = () => clicks === 2 || mode === "bounce" && !clicks ? after : before;
    const d = replay({ goal: "刷新报表，直到出现核对完成" }, {
      view: () => ({ app: "offline.reports", window: "list", labels: rows().map(row => row.split('"')[1]!) }),
      tree: () => 'TREE:\nAXButton "刷新"\n' + rows().join("\n"),
      decide() {
        if (++round === 1) return [call("inspect_active_window", {})];
        if (round < 4) return [call("click", { x: round * 100, y: 240 })];
        return [verify(mode === "unverified" ? "不存在的报表" : "核对完成", true)];
      },
      apply() { clicks++; },
    });
    expect((await d.run()).receipt?.kind).toBe(complete ? "success" : "paused");
    expect(d.requests).toHaveLength(rounds);
    expect(d.progress.lastVerified).toBe(complete ? "核对完成" : undefined);
    expect(clicks).toBe(2);
  });

  it("matches each queued export to its own output before starting the next", async () => {
    const names = Array.from({ length: 14 }, (_, i) => "chart-" + (i + 1) + ".png");
    const queued: string[] = [], files: string[] = [];
    const d = replay({ goal: "依次导出14份图表" }, {
      view: () => ({ app: "offline.plot", window: "exports", files, names,
        labels: [...files, "已排队" + queued.length + "份", "已导出" + files.length + "份图表 " + (files.at(-1) ?? "")] }),
      decide({ files, names, labels }) {
        const next = names[files.length];
        if (!next) return [verify(labels.at(-1)!, true)];
        const calls = files.length ? [verify(files.at(-1)!)] : [];
        return [...calls, call("click", { x: 400, y: 150 + 40 * files.length, intent: "导出图表", expected_result: next }),
          waitFor(next, "核对文件")];
      },
      apply(action) {
        if (action.kind !== "click" || action.point.x !== 400) throw new Error("Expected an export");
        queued.push(names[(action.point.y - 150) / 40]!);
      },
    });
    const result = d.run();
    await tick();
    for (const [i, name] of names.entries()) {
      expect(queued).toEqual(names.slice(0, i + 1));
      expect(d.progress.pendingEffect?.expected).toBe(name);
      await wake(d, () => files.push(queued[i]!));
    }
    expect((await result).receipt?.kind).toBe("success");
    expect(files).toEqual(names);
    expect(d.requests).toHaveLength(15);
    expect(d.actions).toHaveLength(14);
  });

  it("waits for each page in a reader and appends it once to a new document in another app", async () => {
    const pages = ["甲组已交稿。", "乙组尚待复核。", "丙组下月交付。", "丁组未提供日期。"];
    const work = createDocumentWork({ source: "进展", destination: "汇总" });
    const tabText = { source: "", chooser: "原有文件", draft: "" };
    let tab: keyof typeof tabText = "source";
    let page = 0, creates = 0;
    let insertion: { id: string; offset: number; text: string } | undefined;
    const step = (op: string, args = {}) => ({ id: op, name: "work_step", args: { op, ...args } });
    const d = replay({ goal: "逐页读取进展，抄到一份新文档，不保存", work }, {
      view: () => ({ app: tab === "source" ? "offline.reader" : "offline.editor", window: tab,
        labels: [tabText[tab] ? "已加载" : "加载中", tabText[tab]], page: page + 1, total: pages.length }),
      decide({ window, labels, page, total }, request) {
        const { created, current } = JSON.parse(request.workContext!);
        if (window === "source") {
          if (!labels[1]) return [waitFor("已加载", "读取本页")];
          const item = "页" + page;
          return [
            step("source", { location: item, page, pageCount: total, pageComplete: true,
              items: [item], endEvidence: page === total ? "末页" : undefined }),
            step("read", { location: item, item, facts: labels[1] }),
            call("click", { x: 800, y: 50, intent: "切到编辑器" }),
          ];
        }
        if (!created) return [step("create"), call("hotkey", { keys: ["Command", "N"], intent: "新建文档" })];
        if (!current) return [call("click", { x: 200, y: 50, intent: "回到下一页" })];
        return [call("type", { clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" },
          intent: "追加本页", text: current.facts })];
      },
      apply(action, id) {
        if (action.kind === "click" && action.point.x === 200) {
          tab = "source";
          tabText.source = "";
          page++;
        } else if (action.kind === "click") tab = creates ? "draft" : "chooser";
        else if (action.kind === "hotkey" && action.keys.includes("N")) {
          creates++;
          tab = "draft";
        } else if (action.kind === "type") {
          insertion = { id, offset: tabText[tab].length, text: action.text };
          tabText[tab] += action.text;
        }
      },
      document(id) {
        const match = insertion && id === insertion.id && tabText[tab].slice(insertion.offset) === insertion.text;
        return { ref: tab, empty: !tabText[tab], bodyFocused: tab === "draft", writeMatch: match ? "full" : undefined };
      },
    });
    const done = d.run();
    await tick();
    for (const [i, text] of pages.entries()) {
      expect(page).toBe(i);
      expect(tabText.draft).toBe(pages.slice(0, i).join(""));
      await wake(d, () => { tabText.source = text; });
    }
    expect(insertion).toBeDefined();
    expect((await done).receipt).toEqual({ kind: "success", text: "已将 4 项写入新文档，未保存", commandId: insertion?.id });
    expect(creates).toBe(1);
    expect(tabText).toEqual({ source: pages.at(-1), chooser: "原有文件", draft: pages.join("") });
    expect(d.actions.filter(c => c.action.kind === "type").map(c => c.documentCheck?.expectedRef))
      .toEqual(pages.map(() => "draft"));
    expect(d.reviews).toEqual([12]);
  });

  it.each([["complete", 16], ["bounce", 13], ["unfocused", 10], ["unchanged", 10]] as const)(
    "counts a verified return to the document needed for the next item once (%s)", async (mode, rounds) => {
      const work = createDocumentWork({ source: "资料", destination: "摘录" });
      const text = { source: "甲乙", draft: "" };
      let tab: keyof typeof text = "source";
      const step = (op: string, args = {}) => call("work_step", { op, ...args });
      const source = step("source", { location: "首页", selectedIds: ["甲", "乙"] });
      const read = (item: string) => step("read", { item, location: "首页", facts: item });
      const write = (text: string) => call("type", { text, clear_before_typing: false, press_enter: false });
      const toSource = call("click", { x: 200, y: 50 });
      const toDraft = call("click", { x: 700, y: 50 });
      // The first write is visually verified on turn 7. Two mistaken reads in the
      // draft precede the genuine return to the source on turn 10.
      const plan = [
        source, read("甲"), step("create"), call("hotkey", { keys: ["Command", "N"] }),
        step("observe", { blank: true }), write("甲"), step("observe", { item: "甲", visibleText: "甲" }),
        source, read("乙"), toSource,
        ...(mode === "bounce" ? [toDraft, toSource, toDraft] : [
          read("乙"), source, source, toDraft,
          [step("observe", { visibleEnd: "甲" }), write("乙")], step("observe", { item: "乙", visibleText: "乙" }),
        ]),
      ];
      const d = replay({ goal: "摘录两项到新文档", work }, {
        view: () => ({ app: "offline.editor", window: tab, labels: [text[tab]] }),
        decide: () => plan.splice(0, 1).flat(),
        apply(action) {
          if (action.kind === "hotkey") tab = "draft";
          if (action.kind === "type") text[tab] += action.text;
          if (action.kind === "click" && mode !== "unchanged") tab = action.point.x === 200 ? "source" : "draft";
        },
        document: () => ({ ref: tab, bodyFocused: !(mode === "unfocused" && tab === "source" && text.draft) }),
      });
      const result = await d.run();
      expect(d.requests, result.summary).toHaveLength(rounds);
      expect(d.progress.paused).toBe(mode === "complete" ? undefined : "stalled");
      expect(result.receipt?.kind).toBe(mode === "complete" ? "success" : "paused");
      expect(text).toEqual({ source: "甲乙", draft: mode === "complete" ? "甲乙" : "甲" });
    },
  );

  it.each(["early done", "default", "explicit 18", "all failed"])("checks fourteen distinct controls with %s", async mode => {
    const boxes = Array.from({ length: 14 }, (_, i) => ({ x: 150 + 40 * i, selected: false }));
    const failed = mode === "all failed";
    const d = replay({ goal: "依次点击十四个不同的选项" }, {
      view: () => ({ app: "offline.survey", window: "choices", labels: [], boxes }),
      tree: () => "TREE:\n" + boxes.map((b, i) =>
        `AXCheckBox "item ${i + 1}" value="${Number(b.selected)}" @(${b.x},312)`).join("\n"),
      decide({ boxes }) {
        const next = boxes.findIndex(b => !b.selected);
        return next < 0 ? [] : [call("click", { x: boxes[next]!.x, y: 312, done: mode === "early done" || next === 13 })];
      },
      apply(action) {
        if (failed) return "error";
        if (action.kind !== "click" || action.point.y !== 312) throw new Error("Unexpected control");
        const box = boxes.find(b => b.x === action.point.x)!;
        box.selected = !box.selected;
      },
    });
    const result = await d.run(mode === "explicit 18" ? 18 : undefined);
    expect(result.status).toBe(failed ? "error" : "ok");
    expect(boxes.filter(b => b.selected)).toHaveLength(failed ? 0 : 14);
    expect(d.requests).toHaveLength(failed ? 3 : 14);
    if (failed) expect(d.progress.paused).toBe("stalled");
    else expect(d.actions).toHaveLength(14);
  });

  it.each(["default", "early done", "只做三项", "只做 3 项", "最多三步", "stalled", "active_time"] as const)(
    "promoteObservedWork finds the unfinished items only after expanding a list (%s)", async mode => {
      const limited = mode.startsWith("只做");
      const goal = "勾选清单里未勾选的项目" + (limited || mode === "最多三步" ? "，" + mode : "");
      const plan = planRequest(goal);
      if (!limited) expect(plan.goalMode).toBe("single");
      const boxes = Array.from({ length: 15 }, (_, i) => i === 0);
      let open = false;
      const d = replay({ goal, stepLimit: plan.stepLimit, activeMs: 597_000 }, {
        view: () => ({ app: "offline.list", window: "survey", labels: [], boxes, open }),
        tree: () => 'TREE:\nAXWindow "调查"\n' + (open ? '  AXList "清单"\n' + boxes.map((checked, i) =>
          '    AXCheckBox "item ' + i + '" value="' + Number(checked) + '" @(' + (150 + 40 * i) + ',312)').join("\n")
          : '  AXButton "展开清单" @(100,100)'),
        decide({ boxes, open }) {
          if (!open) return [call("click", { x: 100, y: 100, done: mode === "early done" })];
          const next = boxes.indexOf(false);
          if (mode === "active_time") vi.advanceTimersByTime(3001);
          return next < 0 ? [] : [call("click", { x: 150 + next * 40, y: 312, done: true })];
        },
        apply(action) {
          if (action.kind !== "click") throw new Error("Expected a click");
          if (action.point.y === 100) open = true;
          else if (mode !== "stalled") boxes[(action.point.x - 150) / 40] = true;
        },
      });
      const result = await d.run();
      expect(d.progress.goal).toBe(goal);
      expect(d.requests[1]?.verifyGoal).toBe(true);
      if (mode === "default" || mode === "early done" || limited) {
        const verified = limited ? 3 : 14;
        expect(d.progress.verifiedItems?.size).toBe(verified);
        expect(d.requests).toHaveLength(verified + 1);
        expect(result.receipt?.kind).toBe("success");
        expect(d.reviews).toEqual(verified === 14 ? [12] : []);
      } else {
        expect(d.progress.paused).toBe(mode === "最多三步" ? "step_limit" : mode);
        expect(d.requests.length).toBe(mode === "最多三步" ? 3 : mode === "active_time" ? 2 : 4);
        expect(d.progress.verifiedItems?.size ?? 0).toBe(mode === "最多三步" ? 2 : mode === "active_time" ? 1 : 0);
      }
    });

  it.each(["勾选同意", "勾选清单里的第一项", "点击“勾选清单里的选项”"])(
    "promoteObservedWork leaves a single request alone amid checkboxes (%s)", async goal => {
      const d = replay({ goal }, {
        view: () => ({ app: "offline.list", window: "settings", labels: [] }),
        tree: () => 'TREE:\nAXList "清单"\n  AXCheckBox "同意" value="0" @(150,312)\n  AXCheckBox "订阅" value="0" @(200,312)',
        decide: () => [call("click", { x: 150, y: 312, done: true, intent: "还要继续勾选清单里的选项" })],
        apply() {},
      });
      await d.run();
      expect(d.requests).toHaveLength(1);
      expect(d.progress.scope).toBeUndefined();
    });

  it.each(["batch", "off-center", "prechecked", "offset prechecked", "bounds prechecked", "repeat in batch"])("promoteObservedWork verifies the actual limited set (%s)", async mode => {
    const selected = [0];
    const d = replay({ goal: "勾选清单里的选项，只做三项" }, {
      view: () => ({ app: "offline.list", window: "tasks", labels: [], selected }),
      controls: [{ role: "AXCheckBox", title: "task 0", enabled: true, bounds: { x1: 75, x2: 125, y1: 280, y2: 320 } }],
      tree: () => 'TREE:\nAXList "清单"\n' + Array.from({ length: 6 }, (_, i) =>
        '  AXCheckBox "task ' + i + '" value="' + Number(selected.includes(i)) + '" @(' + (100 + 50 * i) + ',300)').join("\n"),
      decide({ selected }) {
        const order = mode === "off-center" ? [4, 5, 1, 2, 3] : mode === "repeat in batch" ? [4, 4, 1, 2] : [1, 2, 3, 4, 5];
        const remaining = order.filter(i => !selected.includes(i));
        if (mode === "prechecked" && selected.length === 2) remaining.unshift(1);
        if (mode.endsWith(" prechecked")) remaining.unshift(0);
        return remaining.slice(0, mode === "batch" ? 4 : mode === "repeat in batch" ? 3 : 1).map((i, j) =>
          ({ ...call("click", { x: mode === "bounds prechecked" ? 120 : 100 + 50 * i + Number(mode === "off-center" || mode === "offset prechecked"), y: 300, done: true }),
            id: String(j) }));
      },
      apply(action) {
        if (action.kind !== "click") throw new Error("Expected a click");
        selected.push(Math.round((action.point.x - 100) / 50));
      },
    });
    const result = await d.run();
    if (mode.endsWith("prechecked")) {
      expect(selected).toEqual(mode === "prechecked" ? [0, 1] : [0]);
      expect(result.receipt?.kind).toBe("paused");
    } else {
      expect(selected).toEqual(mode === "batch" ? [0, 1, 2, 3] : mode === "repeat in batch" ? [0, 4, 1, 2] : [0, 4, 5, 1]);
      expect(d.progress.verifiedItems?.size).toBe(3);
      expect(result.receipt?.kind).toBe("success");
    }
  });

  it.each([true, false])("waitWithoutPollingModel handles 32 external updates at one location (expectation: %s)", async explicit => {
    const goal = "下载收件箱里的附件";
    expect(planRequest(goal).goalMode).toBe("single");
    const files = Array.from({ length: 32 }, (_, i) => "报告-" + (i + 1) + ".pdf");
    const downloads: number[] = [];
    let received = 0;
    const d = replay({ goal }, {
      view: () => ({ app: "offline.files", window: "downloads", labels: [files[received - 1] ?? "附件"], received }),
      decide({ received, labels }) {
        if (received === files.length) return [verify(labels[0]!, true)];
        const name = files[received]!;
        return [...(received ? [verify(labels[0]!)] : []),
          call("click", { x: 500, y: 500, intent: "下载附件", ...(explicit && { expected_result: name }) }),
          waitFor(name, "核对附件")];
      },
      apply() { downloads.push(received); },
    });
    const done = d.run();
    await tick();
    for (const [i] of files.entries()) {
      expect(d.phases.filter(p => p === "waiting")).toHaveLength(i + 1);
      const before = [d.requests.length, d.actions.length, d.progress.activeMs];
      d.show();
      d.show({ changedRect: { x1: 0, y1: 0, x2: 50, y2: 50 } });
      await tick(i === 0 ? 120_001 : 1500);
      expect([d.requests.length, d.actions.length, d.progress.activeMs]).toEqual(before);
      await wake(d, () => { received++; });
    }
    expect((await done).receipt?.kind).toBe("success");
    d.show();
    await tick(5000);
    expect(d.phases.filter(p => p === "still_waiting")).toHaveLength(1);
    expect(downloads).toEqual(files.map((_, i) => i));
    expect(d.requests).toHaveLength(33);
  });

  it("waitWithoutPollingModel keeps a single click terminal after a labeled wait", async () => {
    let ready = false;
    const d = replay({ goal: "点击下一步" }, {
      view: () => ({ app: "offline.list", window: "setup", labels: ready ? ["下一步"] : [] }),
      decide: ({ labels }) => labels.length ? [call("click", { x: 500, y: 500, done: true })] : [waitFor("下一步", "点击下一步")],
      apply() {},
    });
    const done = d.run();
    await tick();
    await wake(d, () => { ready = true; });
    expect((await done).receipt?.kind).toBe("success");
    expect(d.requests).toHaveLength(2);
    expect(d.actions).toHaveLength(1);
  });

  it("waitWithoutPollingModel names the missed condition without losing progress", async () => {
    const d = replay({ goal: "最多等3秒导出", lastVerified: "已选好目录" }, {
      view: () => ({ app: "offline.plot", window: "exports", labels: [] }),
      decide: () => [waitFor("图表已导出", "打开文件")],
      apply() {},
    });
    const done = d.run();
    await tick(3000);
    expect((await done).receipt?.text).toContain("图表已导出");
    expect(d.progress.lastVerified).toBe("已选好目录");
    expect(d.requests).toHaveLength(1);
    expect(d.actions).toHaveLength(0);
  });

  it("keeps the author and checks the works page after a shortened tool goal", async () => {
    const pages = ["第一个结果", "详情页", "作者：梅岚", "梅岚的作品列表"];
    let page = 0;
    const currentStep = "点击第一个结果";
    const goal = "点击第一个结果，然后在详情页找到作者并查看他的作品列表";
    const d = replay({ goal, currentStep }, {
      view: () => ({ app: "offline.catalog", window: "reader", labels: [pages[page]!], page }),
      decide({ page, labels }) {
        if (page === 3) return [verify(labels[0]!, true)];
        return [...(page ? [verify(labels[0]!)] : []), call("click", { x: 130 + 80 * page, y: 312, done: true })];
      },
      apply(action) {
        if (action.kind !== "click" || action.point.x !== [130, 210, 290][page]) throw new Error("Wrong page");
        page++;
      },
    });
    const result = await d.runner.run({ goal: currentStep, progress: d.progress });
    expect(d.requests[0]?.goal).toBe(goal);
    expect(page).toBe(3);
    expect(result.receipt).toEqual({ kind: "success", text: pages[3] });
  });
});

describe("continuous task voice intents", () => {
  const samples = [
    ["reference", "act", ["帮我下一盘象棋", "帮我把这些文件按月份归类", "能帮我点击第一个结果吗？", "点击第一个结果", "打开象棋，然后和电脑下一盘", "帮我做完这份试卷", "根据这份会议记录新建一个文档写入摘要"]],
    ["reference", "answer", ["只告诉我点击哪里，不要帮我操作", "我刚才点击了第一个结果", "怎么打开地图？"]],
    ["request", "act", ["替我双击右侧的演示文稿", "麻烦把下载目录里的录音按日期排序", "可不可以帮我选中第二条记录？", "请在昵称输入框填入北辰", "请把列表滚动到最下方"]],
    ["question", "answer", ["点击归档会删掉原件吗？", "怎样打开资源面板？", "下载列表在什么位置？", "请告诉我从哪儿打开历史记录", "能帮我解释一下保存草稿是什么意思吗？"]],
    ["report", "answer", ["我已经保存了批注", "刚刚提交过这张表", "之前在搜索框里输入过雨林", "我上午打开了预览窗口", "我刚才点了右边的圆点"]],
    ["prohibition", "answer", ["请别替我点击下载", "不要在标题输入框中输入任何内容", "暂时不要打开附件", "这一步禁止提交表单", "不用帮我删除旧照片"]],
    ["annotation", "annotate", ["帮我在左下角圈出帮助图标", "框出标题栏的关闭键", "请用箭头指向下载目录", "麻烦标出工具栏里的撤销", "把同步图标指给我看"]],
    ["ambiguous", "clarify", ["帮我处理一下那个", "能替我弄一下吗？", "麻烦你搞定它", "可以给我操作一下这个吗？", "请帮我弄一下它"]],
    ["correction", "steer", ["不对，选左下角那条", "不是这个，换到上一页", "改成只保留第四项", "格式改成两列", "剩下的按编号排序"]],
    ["stop", "stop", ["停下，后面我自己来", "别操作，我来接手", "取消，先到这里", "马上停止当前操作", "请停止操作"]]
  ] as const;
  for (const [group, expected, texts] of samples) {
    it.each([...texts])(`${group} → ${expected} for %s`, text => {
      expect(resolveInputDisposition(text)).toBe(expected);
      if (group === "question" || group === "prohibition") expect(isGuidanceOnly(text)).toBe(true);
    });
  }
});

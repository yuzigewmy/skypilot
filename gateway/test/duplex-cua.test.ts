import { expect, it, vi } from "vitest";
import { CuaRunner, formatSkydivePromptMetadata, type CuaTurnRequest } from "../src/cua-runner.js";
import { reply } from "./fixtures/desktop-replay.js";
import { DuplexCua } from "./fixtures/duplex-cua.js";

vi.mock("../src/macos-open.js", () => ({
  browserForBundleId: () => undefined, canonicalApplicationName: (name: string) => name, localizedApplications: new Map(),
}));

it("humanPointNeverUsesAgentCursor", () => {
  const frame = new DuplexCua().capture();
  const state = { frame, cursorPosition: { x: 811, y: 219 }, recentCommands: [] };
  const metadata = formatSkydivePromptMetadata({ ...state, userPoint: { x: 101, y: 220 } });
  expect(metadata).toContain("AI cursor position: (811, 219)");
  expect(metadata).toContain("User pointer position: (101, 220)");
  expect(formatSkydivePromptMetadata(state)).not.toContain("User pointer");
});

it.each(["点击保存", "输入“我鼠标指的这个是什么”", "click Save", "设置鼠标速度", "选中这段文字",
  "什么是选区羽化？", "如何取消选区？", "What is the selection tool?", "在搜索框输入选区工具", "帮我把选区工具放到右侧",
  "解释如何清除选中内容", "解释选中文本的快捷键", "Explain how to copy the selected text", "What is selected text formatting?",
  "解释选中文字为什么会变蓝", "解释选中文本为什么不能复制", "解释选中的文本为什么不能编辑",
  "What is selected text in HTML?", "What is the selection in Photoshop?", "点击保存（我的鼠标指向删除）",
  "怎么清除选中的内容？", "选中的文本如何加粗？", "解释选区工具", "请点保存，我鼠标指着删除", "鼠标指着删除，点保存",
  "请点击我的收藏，鼠标指着删除", "请按下保存按钮，鼠标指着删除", "把这个拖到归档文件夹",
  "鼠标指着删除，点击保存", "Change my mouse settings", "如何更改鼠标指针颜色", "清除选区", "这里有几个按钮"])(
  "noReferenceForNormalTask (%s)", async goal => {
    const desktop = new DuplexCua().desktop;
    const dispatch = vi.fn(async () => ({ type: "command.result", commandId: "ax", status: "ok" } as const));
    const nextTurn = vi.fn(async () => ({ interactionId: "one", calls: [] }));
    const runner = new CuaRunner({ fence: desktop.fence, adapter: { modelName: "offline", nextTurn },
      callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn() } });
    await runner.run({ goal });
    expect(dispatch).not.toHaveBeenCalled();
    expect(nextTurn).toHaveBeenCalledOnce();
  });

it.each(["解释我选中的这段", "翻译当前选中文本", "读一下我选中的这行", "帮我总结选区内容", "描述选区中的文字",
  "解释这段选中文字", "帮我解释我现在选中的句子", "选中的文字是什么意思", "Translate the selected text",
  "解释我选中的这段话", "翻译选中文字为英文", "Translate the selected text into English", "Translate my selection in French",
  "把我选中的这段翻译成英文", "请概括刚才选取的段落", "告诉我我选了什么", "Translate my selection",
  "What does the selected text mean?", "What did I select?"])("reads just the current selection (%s)", async goal => {
  const d = new DuplexCua();
  const frame = d.capture();
  const nextTurn = vi.fn(async (_request: CuaTurnRequest) => ({ interactionId: "one", calls: [] }));
  const dispatch = vi.fn(async () => ({
    type: "command.result" as const, commandId: "ax", status: "ok" as const, userPoint: { x: 200, y: 300 },
    axSnapshot: "TREE:\n" + "unrelated".repeat(300) + "\nSelected text: ```\nfirst\n```",
    axControls: { frameId: frame.frameId, displayGeneration: frame.displayGeneration, activeDisplayId: 1,
      lineageId: "window", bundleId: frame.frontmostBundleId, controls: [] },
  }));
  const runner = new CuaRunner({ fence: d.desktop.fence, adapter: { modelName: "offline", nextTurn },
    callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn() } });
  await runner.run({ goal });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: { kind: "inspect", includeUserReference: true } }));
  const metadata = nextTurn.mock.calls[0]?.[0].promptMetadata;
  expect(metadata).toContain("first");
  expect(metadata).not.toMatch(/unrelated|User pointer/);
  expect(runner.ax.current(frame)).toBeUndefined();
});

it.each(["把这个拖到那里", "把这个拖到那里去", "把这个拖到那里吧", "把这个拖拽到那里"])("asks for a missing drag endpoint (%s)", async goal => {
  const d = new DuplexCua();
  d.capture();
  const dispatch = vi.fn(async () => ({ type: "command.result", commandId: "bad", status: "ok" } as const));
  const nextTurn = vi.fn(async () => ({ interactionId: "bad", calls: [
    { id: "drag", name: "drag", args: { x1: 100, y1: 200, x2: 950, y2: 500, done: true } },
  ] }));
  const runner = new CuaRunner({ fence: d.desktop.fence, adapter: { modelName: "offline", nextTurn },
    callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn() } });
  const outcome = await runner.run({ goal });
  expect(outcome.summary).toMatch(/拖到|终点/);
  expect(dispatch).not.toHaveBeenCalled();
  expect(nextTurn).not.toHaveBeenCalled();
});

function call(ordinal = 1, task: "click" | "type" | "confirm" | "delete" = "click") {
  const { name, args } = reply(task, task === "type" ? 2 : 1);
  return { ordinal, id: "call-" + ordinal, name: name!, args: { ...args! } };
}

const hold = { ordinal: 1, id: "hold", name: "hold", args: { x: 100, y: 100, keys: ["shift"] } };

it("consumes only the clarification read by the accepted decision", async () => {
  const d = new DuplexCua();
  d.capture();
  const progress = { goal: "点击按钮", steering: "左边那个" };
  const dispatch = vi.fn(async () => ({ type: "command.result", commandId: "click", status: "ok" } as const));
  const nextTurn = vi.fn(async (request: CuaTurnRequest) => {
    const first = !request.previousInteractionId;
    expect(request.promptMetadata).toContain(first ? "左边那个" : "右边那个");
    if (first) progress.steering = "右边那个";
    return { interactionId: first ? "left" : "right", calls: [
      { id: "click", name: "click", args: { x: first ? 100 : 900, y: 300, done: true } },
    ] };
  });
  const runner = new CuaRunner({ fence: d.desktop.fence, adapter: { modelName: "offline", nextTurn },
    callbacks: { dispatchAndAwaitResult: dispatch, dispatchConfirmAndAwaitDecision: vi.fn() } });
  const outcome = await runner.run({ goal: progress.goal, progress });
  expect(outcome.status).toBe("ok");
  expect(nextTurn).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: expect.objectContaining({ point: { x: 900, y: 300 } }),
  }));
  expect(progress.steering).toBeUndefined();
});

function deliver(d: DuplexCua, frame = d.capture()) {
  expect(d.offerFrame(frame, d.attempt)).toBe(true);
  expect(d.receive(frame.frameId, d.attempt)).toBe(true);
  return frame.frameId;
}

it("doesNotRunOnAnUnsentOrPreActionFrame", () => {
  const d = new DuplexCua();
  const a = d.attempt;
  const f1 = d.capture();
  expect(d.offerFrame(f1, a)).toBe(true);
  expect(a.onCandidate(call(), f1.frameId)).toBe(false);
  expect(d.receive(f1.frameId, a)).toBe(true);
  expect(a.onCandidate(call(), f1.frameId)).toBe(true);

  const f2 = deliver(d, d.scroll()); // The same point now hits notes.
  expect(a.onCommit(1, f2)).toBe(false);
  expect(a.onCommit(1, f1.frameId)).toBe(false);
  expect(d.desktop.effects).toEqual([]);
  const current = { ...call(), args: { ...call().args, y: 300 } };
  expect(a.onCandidate(current, f2)).toBe(true);
  current.args.y = 150;
  expect(d.writer).toBeUndefined();
  expect(a.onCommit(1, f2)).toBe(true);
  const f3 = deliver(d);
  const result = d.writer!.execute()!;
  expect(d.desktop.screen.focus).toBe("search");
  expect(a.ack(1, result)).toBe(true);
  expect(a.onCandidate(call(2, "type"), f3)).toBe(false);
  expect(a.onCommit(2, f3)).toBe(false);
  const f4 = deliver(d);
  expect(a.onCandidate(call(2, "type"), f4)).toBe(true);
  expect(a.onCommit(2, f4)).toBe(true);
  expect(a.ack(2, d.writer!.execute()!)).toBe(true);
  expect(d.desktop.screen).toMatchObject({ search: "上海", notes: "", deleted: 0, submits: 0 });
});

it("coalescesFramesUnderBackpressure", () => {
  const d = new DuplexCua();
  const a = d.attempt;
  const ids: number[] = [];
  for (let i = 1; i <= 1000; i++) {
    const frame = d.capture();
    expect(d.offerFrame(frame, a)).toBe(true);
    if (i === 1) ids.push(frame.frameId);
    expect(d.sending).toBe(ids.at(-1));
    expect(d.pending).toBe(i === 1 ? undefined : frame.frameId);
    expect(d.receive(frame.frameId + 1, a)).toBe(false);
    expect(a.onCandidate(call(), frame.frameId)).toBe(false);
    if (i % 40 === 0) {
      expect(d.receive(ids.at(-1)!, a)).toBe(true);
      ids.push(frame.frameId);
    }
  }
  expect(d.receive(ids.at(-1)!, a)).toBe(true);
  expect(d.sending).toBeUndefined();
  expect(d.pending).toBeUndefined();
  expect(d.received).toEqual(ids.slice(-16).map(frameId =>
    ({ frameId, captureNtpMs: frameId - 1, displayGeneration: 1 })));
  expect(a.onCandidate(call(), ids[0]!)).toBe(false);
  expect(a.onCandidate(call(), ids.at(-1)! - 1)).toBe(false);
  expect(a.onCandidate(call(), ids.at(-1)!)).toBe(true);
  expect(a.onCommit(1, ids.at(-1)!)).toBe(true);
  expect(a.ack(1, d.writer!.execute()!)).toBe(true);
  expect(d.desktop.effects.map(e => e.target)).toEqual(["search"]);
});

it("rejects incomplete, substituted and out-of-order images, including a switch back", () => {
  const d = new DuplexCua();
  const a = d.attempt;
  const old = d.capture();
  expect(d.offerFrame({ ...old, jpegBase64: "" }, a)).toBe(false);
  expect(d.offerFrame({ ...old, jpegBase64: "other" }, a)).toBe(false);
  expect(d.offerFrame({ ...old, isPeekingDisplay: true }, a)).toBe(false);
  expect(d.offerFrame(old, a)).toBe(true);
  expect(d.receive(old.frameId, a, false)).toBe(false);
  expect(a.onCandidate(call(), old.frameId)).toBe(false);
  const first = deliver(d);
  expect(d.offerFrame(old, a)).toBe(false);
  expect(a.onCandidate(call(), first)).toBe(true);
  const second = deliver(d, d.capture(2));
  const third = deliver(d, d.capture(3));
  expect(a.onCommit(1, first)).toBe(false);
  expect(a.onCandidate(call(), second)).toBe(false);
  expect(a.onCandidate(call(), third)).toBe(true);
  expect(a.onCommit(1, third)).toBe(true);
  expect(a.ack(1, d.writer!.execute()!)).toBe(true);
  expect(d.desktop.effects).toHaveLength(1);
});

it("oneWriterAcrossCancellation", () => {
  const d = new DuplexCua();
  const a = d.attempt;
  const frame = deliver(d);
  expect(a.onCandidate(call(2), frame)).toBe(false);
  expect(a.onCandidate(call(), frame)).toBe(true);
  expect(a.onCandidate(call(1, "delete"), frame)).toBe(false);
  expect(a.onCommit(2, frame)).toBe(false);
  expect(a.onCommit(1, frame)).toBe(true);
  const writer = d.writer!;
  expect(a.onCommit(1, frame)).toBe(false);
  expect(a.onCandidate(call(2), deliver(d))).toBe(false);
  const result = writer.execute()!;
  expect(writer.execute()).toBeUndefined();
  expect(a.ack(2, result)).toBe(false);
  expect(a.ack(1, { ...result, commandId: "unrelated" })).toBe(false);
  a.cancelAttempt("unsupported");
  expect(d.fallback(d.capture())).toBeUndefined();
  expect(d.writer).toBe(writer);
  expect(a.ack(1, result)).toBe(true);
  expect(a.ack(1, result)).toBe(false);
  const fresh = d.capture();
  const b = d.fallback(fresh)!;
  expect(d.receive(fresh.frameId, b)).toBe(true);
  expect(b.onCandidate(call(), fresh.frameId)).toBe(true);
  expect(b.onCommit(1, fresh.frameId)).toBe(true);
  expect(a.ack(1, result)).toBe(false);
  expect(b.ack(1, result)).toBe(false);
  expect(b.ack(1, d.writer!.execute()!)).toBe(true);
  expect(d.desktop.effects.map(e => e.target)).toEqual(["search", "search"]);
});

it("fallsBackWithoutReplaying", () => {
  const d = new DuplexCua();
  const a = d.attempt;
  const frame = deliver(d);
  expect(a.onCandidate(call(), frame)).toBe(true);
  expect(a.onCommit(1, frame)).toBe(true);
  expect(a.ack(1, d.writer!.execute()!)).toBe(true);
  const stale = d.capture();
  expect(d.offerFrame(stale, a)).toBe(true);
  a.cancelAttempt("unsupported");
  expect(d.fallback(stale)).toBeUndefined();
  const fresh = d.capture();
  const b = d.fallback(fresh)!;
  expect(d.receive(stale.frameId, a)).toBe(false);
  expect(d.receive(fresh.frameId, a)).toBe(false);
  expect(a.onCandidate(call(2), fresh.frameId)).toBe(false);
  expect(a.onCommit(2, fresh.frameId)).toBe(false);
  a.cancelAttempt("escape");
  expect(b.onCandidate(call(1, "type"), fresh.frameId)).toBe(false);
  expect(d.receive(fresh.frameId, b)).toBe(true);
  expect(b.onCandidate(call(1, "type"), frame)).toBe(false);
  expect(d.desktop.effects).toHaveLength(1);
  expect(b.onCandidate(call(1, "type"), fresh.frameId)).toBe(true);
  expect(b.onCommit(1, fresh.frameId)).toBe(true);
  expect(b.ack(1, d.writer!.execute()!)).toBe(true);
  expect(d.offerFrame(d.capture(), b)).toBe(false);
  b.cancelAttempt("unsupported");
  expect(d.fallback(d.capture())).toBeUndefined();
  expect(d.desktop.effects.map(e => e.kind)).toEqual(["click", "type"]);
  expect(d.desktop.screen.search).toBe("上海");
});

it.each(["pointer", "click", "keyboard", "escape", "superseded", "tool_cancelled", "teardown",
  "revoked", "disconnect", "closed", "profile", "scope"] as const)(
  "drops pending work and releases held input once on %s", reason => {
    for (const late of [true, false]) {
      const d = new DuplexCua();
      const a = d.attempt;
      const first = deliver(d);
      expect(a.onCandidate(hold, first)).toBe(true);
      expect(a.onCommit(1, first)).toBe(true);
      const result = d.writer!.execute()!;
      if (!late) {
        expect(a.ack(1, result)).toBe(true);
        expect(a.onCandidate(call(2), deliver(d))).toBe(true);
      }
      const next = d.capture();
      expect(d.offerFrame(next, a)).toBe(true);
      expect(d.offerFrame(d.capture(), a)).toBe(true);
      a.cancelAttempt(reason);
      a.cancelAttempt("unsupported");
      expect(d.sending).toBeUndefined();
      expect(d.pending).toBeUndefined();
      expect(d.received).toEqual([]);
      expect(d.receive(next.frameId, a)).toBe(false);
      expect(a.ack(1, result)).toBe(late);
      expect(a.onCommit(2, next.frameId)).toBe(false);
      expect(d.fallback(d.capture())).toBeUndefined();
      expect(d.desktop.effects.map(e => e.kind)).toEqual(["hold", "release"]);
      expect(d.writer).toBeUndefined();
    }
  },
);

it.each(["delete", "confirm"] as const)("reviews %s locally and binds approval to its candidate", task => {
  const d = new DuplexCua();
  const a = d.attempt;
  const frame = deliver(d);
  expect(a.onCandidate(call(1, task), frame)).toBe(true);
  expect(a.onCommit(1, frame)).toBe(true);
  expect(d.writer).toBeUndefined();
  const old = d.confirmation!;
  expect(a.onCommit(1, frame)).toBe(false);
  a.cancelAttempt("unsupported");
  const fresh = d.capture();
  const b = d.fallback(fresh)!;
  expect(d.receive(fresh.frameId, b)).toBe(true);
  expect(b.onCandidate(call(1, "confirm"), fresh.frameId)).toBe(true);
  expect(b.onCommit(1, fresh.frameId)).toBe(true);
  expect(old.decide(true)).toBe(false);
  expect(d.writer).toBeUndefined();
  expect(d.confirmation!.decide(true)).toBe(true);
  expect(b.ack(1, d.writer!.execute()!)).toBe(true);
  expect(d.desktop.effects.map(e => e.target)).toEqual(["search"]);
});

it.each(["scroll", "generation", "nack", "reject", "revoked"])("rechecks approval after %s", change => {
  const d = new DuplexCua();
  const a = d.attempt;
  const frame = deliver(d);
  expect(a.onCandidate(call(1, "delete"), frame)).toBe(true);
  expect(a.onCommit(1, frame)).toBe(true);
  const prompt = d.confirmation!;
  if (change === "scroll") d.scroll();
  if (change === "generation") d.capture(2);
  if (change === "nack") d.desktop.fence.recordNack({ revision: 1, scope: "pointer", latestValidFrameId: 1 });
  if (change === "revoked") a.cancelAttempt("revoked");
  expect(prompt.decide(change !== "reject")).toBe(false);
  expect(prompt.decide(true)).toBe(false);
  expect(d.writer).toBeUndefined();
  expect(d.desktop.effects).toEqual([]);
});

it("preserves model blocks and local mapping checks", () => {
  for (const invalid of [
    { ...call(), args: { x: 500, y: 150, safety_decision: { decision: "block" } } },
    { ...call(), name: "type", args: { text: "上海", press_enter: "yes" } },
    { ...call(), name: "unsupported" },
  ]) {
    const d = new DuplexCua();
    const frame = deliver(d);
    expect(d.attempt.onCandidate(invalid, frame)).toBe(false);
    expect(d.attempt.onCommit(1, frame)).toBe(false);
    expect(d.writer).toBeUndefined();
  }
});

it.each(["partial", "unknown", "missing"])("stops after a %s typing result", reason => {
  const d = new DuplexCua();
  const a = d.attempt;
  const first = deliver(d);
  expect(a.onCandidate(call(), first)).toBe(true);
  expect(a.onCommit(1, first)).toBe(true);
  expect(a.ack(1, d.writer!.execute()!)).toBe(true);
  const frame = deliver(d);
  expect(a.onCandidate(call(2, "type"), frame)).toBe(true);
  expect(a.onCommit(2, frame)).toBe(true);
  const result = d.writer!.execute(reason === "partial" ? "上" : undefined)!;
  a.cancelAttempt("unsupported");
  if (reason !== "missing") expect(a.ack(2, reason === "unknown" ? "unknown" : result)).toBe(true);
  expect(d.fallback(d.capture())).toBeUndefined();
  if (reason === "missing") expect(a.ack(2, "unknown")).toBe(true);
  expect(d.writer).toBeUndefined();
  expect(a.ack(2, result)).toBe(false);
  expect(a.onCommit(2, frame)).toBe(false);
  expect(d.desktop.screen.search).toBe(reason === "partial" ? "上" : "上海");
  expect(d.desktop.effects.map(e => e.kind)).toEqual(["click", "type"]);
});

it("isolates identical ordinals and timestamps across runs", () => {
  const runs = [new DuplexCua(), new DuplexCua()];
  const receipts = runs.map(d => {
    const frame = deliver(d);
    d.attempt.onCandidate(call(), frame);
    d.attempt.onCommit(1, frame);
    return d.writer!.execute()!;
  });
  for (const [index, d] of runs.entries()) {
    expect(d.attempt.ack(1, receipts[1 - index]!)).toBe(false);
    expect(d.attempt.ack(1, receipts[index]!)).toBe(true);
  }
});

it.each(["nack", "revoked", "escape"] as const)("rechecks %s at the client before applying a write", reason => {
  const d = new DuplexCua();
  const a = d.attempt;
  const frame = deliver(d);
  a.onCandidate(call(), frame);
  a.onCommit(1, frame);
  if (reason === "nack") d.desktop.fence.recordNack({ revision: 1, scope: "pointer", latestValidFrameId: frame });
  else a.cancelAttempt(reason);
  const result = d.writer!.execute()!;
  expect(result.status).toBe("skipped_stale");
  expect(a.ack(1, result)).toBe(true);
  expect(d.desktop.effects).toEqual([]);
});

it("releases a held key on disconnect before the missing receipt times out", () => {
  const d = new DuplexCua();
  const frame = deliver(d);
  const a = d.attempt;
  a.onCandidate(hold, frame);
  a.onCommit(1, frame);
  const writer = d.writer!;
  writer.execute();
  a.cancelAttempt("disconnect");
  expect(d.desktop.effects.map(e => e.kind)).toEqual(["hold", "release"]);
  expect(d.writer).toBe(writer);
  expect(a.ack(1, "unknown")).toBe(true);
  expect(d.writer).toBeUndefined();
  expect(d.desktop.effects).toHaveLength(2);
});

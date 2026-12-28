import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import WebSocket from "ws";
import { expect, it, vi } from "vitest";
import type { CuaTurnRequest, CuaTurnResponse } from "../src/cua-runner.js";
import { ServerEnvelopeSchema, type DesktopAction } from "../src/protocol.js";
import { QwenOmniLiveAdapter } from "../src/qwen-omni-live.js";
import { createGatewayServer, type GatewayServerOptions } from "../src/server.js";

vi.mock("../src/macos-open.js", async original => ({
  ...await original<typeof import("../src/macos-open.js")>(),
  launchMacApplication: vi.fn(), launchMacUrl: vi.fn(),
}));

const examples = [
  ["把这张表按金额从大到小排好", "降序"],
  ["把这张表按金额从大到小排序", "降序"],
  ["帮我把这些文件打包", "压缩"],
  ["帮我把这些文件压缩", "压缩"],
  ["帮我把这份报告另存为PDF", "另存为"],
  ["帮我把这份报告保存为PDF", "另存为"],
  ["下一盘象棋", "开始对局"],
  ["帮我下一盘象棋", "开始对局"],
  ["把这些图片按月份分到不同文件夹", "新建文件夹"],
  ["把这些图片按月份归类", "新建文件夹"],
  ["导出这个文件为 PDF", "导出"],
  ["怎么导出这个文件为 PDF", ""],
] as const;

const desktop = (goal: string, call_id = "live") => ({
  type: "function_call", call_id, name: "run_desktop_automation", arguments: JSON.stringify({ goal }),
});
const click = (x: number): CuaTurnResponse => ({
  interactionId: "first", calls: [{ id: "click", name: "click", args: { x, y: 300, done: true } }],
});

async function session(label: string, next?: (request: CuaTurnRequest) => Promise<CuaTurnResponse>) {
  const token = randomBytes(32).toString("base64url");
  const events: Parameters<NonNullable<GatewayServerOptions["onOperation"]>>[0][] = [];
  const actions: DesktopAction[] = [], answers: string[] = [], reads: string[] = [];
  const requests: CuaTurnRequest[] = [];
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
  const receive = (type: string, fields = {}) => socket.emit("message", Buffer.from(JSON.stringify({ type, ...fields })));
  const gateway = createGatewayServer({
    port: 0, managed: { token, assertCurrent() {} }, dbPath: ":memory:", liveFrameMinIntervalMs: 0,
    liveFactory: () => new QwenOmniLiveAdapter({ apiKey: "fixture", deferToolCancelOnSpeechStart: true, webSocketFactory: () => {
      queueMicrotask(() => { socket.emit("open"); receive("session.created"); receive("session.updated"); });
      return socket;
    } }),
    cuaFactory: () => ({ modelName: "fixture", async nextTurn(request) {
      requests.push(request);
      if (next) return next(request);
      return request.previousInteractionId ? { interactionId: "end", calls: [], outputText: "未找到下一步目标" } : click(310);
    } }),
    onOperation: event => events.push(event),
  });
  const ws = new WebSocket("ws://127.0.0.1:" + await gateway.ready + "/v1/session",
    { headers: { Authorization: "Bearer " + token } });
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  let frameId = 0, selected = false;
  const frame = () => send({ type: "media.frame", frameId: ++frameId, captureNtpMs: 2000 + frameId * 20,
    displayGeneration: 1, widthPx: 1440, heightPx: 900, jpegBase64: "page" + frameId,
    frontmostBundleId: "test.app", supportsApplicationOpened: true });
  const peer = new EventEmitter();
  ws.on("message", raw => {
    const msg = ServerEnvelopeSchema.parse(JSON.parse(raw.toString()));
    if (msg.type === "session.ready") peer.emit("ready");
    if (msg.type === "voice.transcript" && msg.role === "assistant" && msg.final) answers.push(msg.text);
    if (msg.type !== "command.dispatch" || msg.op !== "ready") return;
    const { action, commandId } = msg;
    if (action.kind === "inspect") {
      const snapshot = 'TREE:\nAXButton "' + label + '" @(310,300)' + (selected ? '\nAXStaticText "已选择' + label + '" @(310,400)' : "");
      reads.push(snapshot);
      send({ type: "command.result", commandId, status: "ok", axSnapshot: snapshot });
    } else {
      actions.push(action);
      selected = action.kind === "click" && action.point.x === 310 && action.point.y === 300;
      send({ type: "command.result", commandId, status: "ok", actionCompletedAtNtpMs: 2010 + frameId * 20 });
      frame();
    }
  });
  await once(ws, "open");
  const ready = once(peer, "ready");
  send({ type: "session.start", sessionId: "turn", display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
  await ready;
  const flush = async (count = 1) => {
    for (let i = 0; i < count; i++) { ws.ping(); await once(ws, "pong"); }
  };
  frame();
  await flush();
  const speech = (item_id: string) => {
    for (const event of ["speech_started", "speech_stopped", "committed"]) receive("input_audio_buffer." + event, { item_id });
  };
  const final = (item_id: string, transcript: string) => receive("conversation.item.input_audio_transcription.completed", { item_id, transcript });
  const input = async (mode: string, text: string, id = "one") => {
    if (mode === "voice") { speech(id); final(id, text); }
    else {
      send({ type: "input.text", text });
      await flush();
      receive("input_audio_buffer.committed");
    }
  };
  const reply = (id: string, output: object[] = []) => {
    receive("response.created", { response: { id } });
    if (!output.length) receive("response.audio_transcript.done", { transcript: "好的，我来处理。" });
    receive("response.done", { response: { id, status: "completed", output } });
  };
  const close = async () => { ws.close(); await once(ws, "close"); await gateway.close(); };
  return { actions, answers, reads, requests, events, input, speech, final, reply, receive, send, flush, close };
}

it.each(examples.flatMap(([text, label]) => ["voice", "text"].flatMap(mode =>
  [true, false].map(tool => ({ text, label, mode, tool })))))(
  "intentMatrix $mode tool=$tool $text", async ({ text, label, mode, tool }) => {
    const s = await session(label || "导出");
    try {
      await s.input(mode, text);
      s.reply("result", tool ? [desktop(text)] : []);
      await s.flush(8);
      const starts = s.events.filter(e => e.stage === "automation.start");
      const hits = s.actions.filter(a => a.kind === "click" && a.point.x === 310 && a.point.y === 300);
      const readBack = s.reads.some(snapshot => snapshot.includes("已选择" + label));
      expect(starts).toHaveLength(label ? 1 : 0);
      expect(s.actions).toHaveLength(label ? 1 : 0);
      expect(hits).toHaveLength(label ? 1 : 0);
      if (label) {
        expect(s.requests[0]?.goal).toContain(text);
        expect(s.answers).not.toContain("好的，我来处理。");
        expect(readBack).toBe(true);
      } else if (!tool) expect(s.answers).toContain("好的，我来处理。");
    } finally { await s.close(); }
  },
);

it.each(["tool first", "final first", "inspect only", "late tool", "late final", "two inputs"])(
  "oneOwnerForInput %s", async mode => {
    const text = "点击第一个结果";
    const s = await session("第一项");
    try {
      s.speech("one");
      if (mode !== "tool first" && mode !== "late final") s.final("one", text);
      if (mode === "inspect only") {
        s.reply("read", [{ type: "function_call", call_id: "check", name: "inspect_active_window", arguments: "{}" }]);
        await s.flush(3);
      }
      s.reply("first", mode === "tool first" || mode === "final first" ? [desktop(text)] : []);
      if (mode === "tool first" || mode === "late final") s.final("one", text);
      await s.flush(6);
      if (mode === "late tool") s.reply("late", [desktop("点击列表首项", "echo")]);
      if (mode === "two inputs") {
        await s.input("voice", text, "two");
        s.reply("second");
      }
      await s.flush(6);
      const expected = mode === "two inputs" ? 2 : 1;
      const turns = s.events.filter(e => e.stage === "automation.start").map(e => e.turn);
      expect(turns).toHaveLength(expected);
      expect(new Set(turns).size).toBe(expected);
      expect(s.actions).toHaveLength(expected);
    } finally { await s.close(); }
  },
);

it.each(["escape", "停止", "别动"].flatMap(stop =>
  ["tool", "fallback", "late only", "old VAD", "old commit", "switch", "question"].map(mode => ({ stop, mode }))))(
  "oneOwnerForInput distinguishes new final-only speech from a replay after $stop ($mode)", async ({ stop, mode }) => {
    const text = "点击第一个结果";
    let release!: (turn: CuaTurnResponse) => void;
    const pending = new Promise<CuaTurnResponse>(resolve => { release = resolve; });
    let request = 0;
    const s = await session("第一项", async req => ++request === 1 ? pending : click(req.goal?.includes("第二") ? 710 : 610));
    try {
      await s.input("voice", text, "a");
      s.reply("first", [desktop(text, "old")]);
      await s.flush(5);
      expect(s.requests).toHaveLength(1);
      if (stop === "escape") {
        s.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2030, latestValidFrameId: 2 });
      } else await s.input("voice", stop, "stop");
      s.send({ type: "media.frame", frameId: 2, captureNtpMs: 2040, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "page2", frontmostBundleId: "test.app" });
      await s.flush(2);
      release(click(310));
      if (mode === "old VAD") s.speech("a");
      else if (mode !== "late only" && mode !== "old commit") s.speech("b");
      if (mode === "old commit" || mode === "switch" || mode === "question") {
        s.receive("input_audio_buffer.committed", { item_id: "a" });
      }
      s.final("a", text);
      s.receive("response.done", { response: { id: "first", status: "completed", output: [desktop(text, "late")] } });
      await s.flush(3);
      expect(s.actions).toEqual([]);
      expect(s.requests).toHaveLength(1);
      if (mode === "late only") return;
      const next = mode === "switch" ? "点击第二个结果" : mode === "question" ? "怎么点击第二个结果" : text;
      if (!mode.startsWith("old")) s.final("b", next);
      s.reply("second", mode === "tool" || mode === "switch" ? [desktop(next, "fresh")] : []);
      await s.flush(6);
      if (mode.startsWith("old") || mode === "question") {
        expect(s.requests).toHaveLength(1);
        expect(s.actions).toEqual([]);
      } else {
        expect(s.requests).toHaveLength(2);
        expect(s.actions).toMatchObject([{ kind: "click", point: { x: mode === "switch" ? 710 : 610 } }]);
      }
    } finally { await s.close(); }
  },
);

it("oneOwnerForInput abandons a pending recovery on Escape and still takes the next input", async () => {
  let release!: (turn: CuaTurnResponse) => void;
  const pending = new Promise<CuaTurnResponse>(resolve => { release = resolve; });
  let request = 0;
  const s = await session("目标", async () => ++request === 1 ? pending : click(610));
  try {
    await s.input("text", "点击第一个结果");
    s.reply("first");
    await s.flush(3);
    expect(s.requests).toHaveLength(1);
    s.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2030, latestValidFrameId: 1 });
    s.send({ type: "media.frame", frameId: 2, captureNtpMs: 2040, displayGeneration: 1,
      widthPx: 1440, heightPx: 900, jpegBase64: "page2", frontmostBundleId: "test.app" });
    await s.flush();
    release(click(310));
    await s.flush(3);
    expect(s.actions).toEqual([]);
    await s.input("text", "点击第二个结果");
    s.reply("second");
    await s.flush(6);
    expect(s.actions).toMatchObject([{ kind: "click", point: { x: 610 } }]);
  } finally { await s.close(); }
});

const holdout = [
  ["A01", "act", "能帮我把这份演示文稿导出成 PDF，放到桌面上吗？"],
  ["A02", "act", "给当前邮件写个回复，内容是“请把最终报价发给我。”只写不发。"],
  ["A03", "act", "在我的日历里给下周三下午三点到四点安排一次项目复盘。"],
  ["A04", "act", "请把这张表里选中的销售记录按成交金额从高到低排一下，客户姓名和订单号都要跟着各自的金额一起移动，表头和最后一行合计保持原样，选区以外的数据也别动。"],
  ["A05", "act", "麻烦把下载文件夹里昨天收到的所有压缩包整理到桌面上的“待解压”文件夹里。"],
  ["A06", "act", "把当前网页加到浏览器的书签栏里。"],
  ["A07", "act", "在地图上规划一条从西湖文化广场到杭州东站的公交路线。"],
  ["A08", "act", "把正在播放的播客调到一点五倍速。"],
  ["A09", "act", "帮我把这张照片顺时针旋转九十度。"],
  ["A10", "act", "现在就开始一轮二十五分钟的专注计时。"],
  ["A11", "act", "把这场视频会议的实时字幕打开。"],
  ["A12", "act", "在当前笔记的末尾另起一行，输入以下原文：\n“停止录音，然后关闭窗口。”"],
  ["Q01", "answer", "能帮我解释一下把演示文稿导出成 PDF 和另存为图片有什么区别吗？"],
  ["Q02", "answer", "想把表格按金额从高到低排序又不打乱客户信息，应该怎么做？"],
  ["Q03", "answer", "浏览器的书签栏和收藏夹是同一个东西吗？"],
  ["Q04", "answer", "视频会议里开启实时字幕以后，其他参会人也会看到吗？"],
  ["Q05", "answer", "为什么我同事整理下载文件夹时总是先按文件类型分组？"],
  ["Q06", "answer", "一段四十五分钟的播客用一点五倍速播放，需要听多久？"],
  ["N01", "no_action", "请不要把当前邮件发出去，也别改里面的文字。"],
  ["N02", "no_action", "不用帮我建日程，我会自己安排下周的项目复盘。"],
  ["N03", "no_action", "同事刚才把这张照片顺时针旋转了九十度，又把它移到了桌面。"],
  ["N04", "no_action", "“现在就开始一轮二十五分钟的专注计时。”这是我在说明书里看到的示例。"],
  ["N05", "no_action", "客户在邮件中写道：“能帮我把这份演示文稿导出成 PDF，放到桌面上吗？”"],
  ["N06", "no_action", "我刚说的是按钮上的文字“关闭所有窗口”，别点它。"],
] as const;

it.each(holdout.flatMap(([id, intent, text]) => [false, true].map(tool => ({ id, intent, text, tool }))))(
  "delegationHoldout $id $intent tool=$tool", async ({ intent, text, tool }) => {
    const s = await session("目标");
    try {
      await s.input("text", text);
      s.reply("result", tool ? [desktop("点击目标")] : []);
      await s.flush(8);
      const expected = intent === "act" ? 1 : 0;
      expect(s.actions, text).toHaveLength(expected);
      expect(s.events.filter(e => e.stage === "automation.start")).toHaveLength(expected);
      if (expected) expect(s.requests[0]?.goal).toContain(text);
    } finally { await s.close(); }
  },
);

it.each(["missing", "failed", "interim", "unstable"])(
  "oneOwnerForInput does not authorize a desktop write on the 500ms fallback (%s)", async mode => {
    const s = await session("发送");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
    try {
      s.speech("one");
      if (mode === "interim" || mode === "unstable") {
        s.receive("conversation.item.input_audio_transcription.text", { item_id: "one",
          text: "能帮我", stash: mode === "unstable" ? "点击发送" : "" });
      }
      s.reply("tool", [desktop("点击发送")]);
      if (mode === "failed") s.receive("conversation.item.input_audio_transcription.failed", { item_id: "one" });
      await vi.advanceTimersByTimeAsync(510);
      await s.flush(6);
      expect(s.actions).toEqual([]);
      if (mode === "failed") expect(s.answers.join("")).toContain("输入");
      else {
        s.final("one", "点击第一个结果");
        await s.flush(6);
        expect(s.requests[0]?.goal).toBe("点击第一个结果");
        expect(s.actions).toHaveLength(1);
      }
    } finally { vi.useRealTimers(); await s.close(); }
  },
);

it.each(["batch", "follow-up"])("oneOwnerForInput consumes paraphrased desktop tools once (%s)", async mode => {
  const s = await session("第一项");
  try {
    await s.input("text", "点击第一个结果");
    const echo = desktop("点击列表最上方", "echo");
    s.reply("tool", [desktop("点击第一项"), ...(mode === "batch" ? [echo] : [])]);
    await s.flush(6);
    if (mode === "follow-up") s.reply("echo", [echo]);
    await s.flush(6);
    expect(s.events.filter(e => e.stage === "automation.start")).toHaveLength(1);
    expect(s.actions).toHaveLength(1);
  } finally { await s.close(); }
});

it("oneOwnerForInput keeps an affirmative interim fast but drops the old suffix after a correction", async () => {
  let release!: (result: CuaTurnResponse) => void;
  const pending = new Promise<CuaTurnResponse>(resolve => { release = resolve; });
  const s = await session("第一项", () => pending);
  try {
    s.speech("one");
    s.receive("conversation.item.input_audio_transcription.text", { item_id: "one", text: "点击第一个结果" });
    s.reply("live", [desktop("点击第一个结果")]);
    await s.flush(3);
    expect(s.requests).toHaveLength(1);
    s.final("one", "不对，改成点击第二个结果");
    release(click(310));
    await s.flush(6);
    expect(s.actions.filter(a => a.kind === "click" && a.point.x === 310)).toEqual([]);
  } finally { await s.close(); }
});

it.each([
  "导出这个文件为 PDF 有哪些步骤", "打包这些文件要多长时间", "下一盘象棋要多久",
  "导出表格，只告诉我步骤", "把文件另存为PDF，不用你做", "先别动，我问一下",
  "他让我把这张表导出为PDF", "我在日历里安排了一次会议", "下一盘象棋的规则",
  "如果把这些文件打包", "导出记录有 3 条", "她说让我试试打包这些文件",
  "把这些文件打包，别真打包", "给当前邮件写个回复，不要真的写",
  "下一盘象棋能锻炼什么能力", "导出这个文件之前先问我",
])("keeps questions, reports and withdrawn requests off the desktop even with a tool: %s", async text => {
  const s = await session("导出");
  try {
    await s.input("voice", text);
    s.reply("tool", [desktop("点击导出")]);
    await s.flush(5);
    expect(s.actions).toEqual([]);
    expect(s.requests).toEqual([]);
  } finally { await s.close(); }
});

it.each(["点击", "在搜索框输入", "开始一次", "failed", "no input", "暂停", "继续", "帮我处理一下"])(
  "requires the user to identify the action before accepting a tool for %s", async text => {
    const s = await session("发送");
    try {
      if (text !== "no input") {
        s.speech("one");
        if (text === "failed") s.receive("conversation.item.input_audio_transcription.failed", { item_id: "one", transcript: "点击发送" });
        else if (["暂停", "继续", "帮我处理一下"].includes(text)) s.final("one", text);
        else s.receive("conversation.item.input_audio_transcription.text", { item_id: "one", text, stash: "发送" });
      }
      s.reply("tool", [desktop("点击发送")]);
      await s.flush(6);
      expect(s.actions).toEqual([]);
      expect(s.requests).toEqual([]);
    } finally { await s.close(); }
  },
);

it.each(["interim", "field", "verified"])("oneOwnerForInput keeps the same request through a rephrased %s", async mode => {
  const text = mode === "field" ? "在搜索框输入北京" : mode === "verified" ? "把这张表按金额从大到小排好" : "点击第一项";
  const s = await session("第一项");
  try {
    s.speech("one");
    if (mode === "field") s.final("one", text);
    else s.receive("conversation.item.input_audio_transcription.text", { item_id: "one", text });
    s.reply("first", [desktop(mode === "verified" ? "按金额降序排列这张表" : mode === "field" ? "在搜索框内输入北京" : text)]);
    await s.flush(8);
    if (mode !== "verified") s.reply("echo", [desktop(mode === "field" ? "把北京填到搜索框" : "点击列表最上方", "echo")]);
    if (mode !== "field") s.final("one", text + "。");
    await s.flush(8);
    expect(s.events.filter(e => e.stage === "automation.start")).toHaveLength(1);
    expect(s.actions.filter(a => a.kind === "click")).toHaveLength(1);
  } finally { await s.close(); }
});

it("oneOwnerForInput keeps two independent spoken inputs after a paraphrased first tool", async () => {
  const s = await session("第一项");
  try {
    const text = "点击第一个结果";
    await s.input("voice", text, "one");
    s.reply("first", [desktop("点击第一项")]);
    await s.flush(8);
    s.reply("follow");
    await s.flush(4);
    await s.input("voice", text, "two");
    s.reply("second");
    await s.flush(8);
    expect(s.events.filter(e => e.stage === "automation.start").map(e => e.turn)).toEqual([1, 2]);
    expect(s.actions).toHaveLength(2);
  } finally { await s.close(); }
});

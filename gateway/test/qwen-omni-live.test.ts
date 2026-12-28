import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { QwenOmniLiveAdapter } from "../src/qwen-omni-live.js";
import { CausalFrameFence, type RecordedFrame } from "../src/frame-fence.js";
import type { LiveToolCall } from "../src/live-session.js";

async function screenTurn(latestFrame?: () => RecordedFrame | null) {
  const sent: Record<string, any>[] = [], calls: LiveToolCall[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, send: (data: string) => sent.push(JSON.parse(data)), close: vi.fn(),
  });
  const receive = (type: string, fields = {}) => socket.emit("message", Buffer.from(JSON.stringify({ type, ...fields })));
  const adapter = new QwenOmniLiveAdapter({ apiKey: "fixture", webSocketFactory: () => socket });
  const connecting = adapter.connect({ latestFrame, callbacks: { onToolCall: items => calls.push(...items) } });
  socket.emit("open");
  receive("session.created");
  receive("session.updated");
  await connecting;
  const done = (id: string, name = "hold") => receive("response.done", { response: { id, status: "completed", output: [
    { type: "function_call", call_id: id, name, arguments: '{"point":{"x":10,"y":20}}' },
  ] } });
  return { adapter, socket, receive, sent, calls, done };
}

const seven = { frameId: 7, captureNtpMs: 700, displayGeneration: 1 };
const eight = { frameId: 8, captureNtpMs: 800, displayGeneration: 2 };

it.each(["cancelled", "completed", "before created", "no active response"])("secondQuestionGetsFrameTwo (%s)", async mode => {
  const { adapter, receive, sent, calls, done } = await screenTurn();
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  adapter.sendText("上一页是什么");
  receive("input_audio_buffer.committed");
  if (mode !== "before created") receive("response.created", { response: { id: "old" } });
  const start = sent.length;
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  adapter.sendText("新页面是什么");
  if (mode === "before created") receive("response.created", { response: { id: "old" } });
  expect(sent.at(start)?.type).toBe("response.cancel");
  if (mode === "no active response") receive("error", { error: { code: "response_cancel_not_active", message: "no active response" } });
  else if (mode === "completed") done("old");
  else receive("response.done", { response: { id: "old", status: "cancelled" } });
  const image2Index = sent.findIndex(e => e.image === "eight");
  const question2Index = sent.findIndex(e => e.item?.content?.[0].text === "新页面是什么");
  expect(image2Index).toBeGreaterThan(start);
  expect(question2Index).toBeGreaterThan(image2Index);
  expect(sent.slice(start + 1).map(e => e.type)).toEqual([
    "session.update", "input_audio_buffer.append", "input_image_buffer.append", "input_audio_buffer.commit",
    "conversation.item.create", "response.create", "session.update",
  ]);
  expect(sent.at(-1)?.session.turn_detection.type).toBe("server_vad");
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "new" } });
  done("new");
  expect(calls.map(c => [c.id, c.basis])).toEqual([["new", eight]]);
  adapter.close();
});

it.each(["third", "stop", "stop after cancel", "speech"])("never revives the replaced screen question after %s", async mode => {
  const { adapter, receive, sent } = await screenTurn();
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  adapter.sendText("一");
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "a" } });
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  adapter.sendText("二");
  if (mode === "third") {
    adapter.sendVideoFrame("nine", "image/jpeg", { ...eight, frameId: 9 });
    adapter.sendText("三");
  } else if (mode.startsWith("stop")) adapter.cancelActiveToolCalls();
  else receive("input_audio_buffer.speech_started", { item_id: "fresh" });
  if (mode === "stop after cancel") receive("error", { error: { code: "response_cancel_not_active", message: "no active response" } });
  else receive("response.cancelled", { response: { id: "a" } });
  expect(sent.filter(e => e.type === "response.cancel")).toHaveLength(1);
  expect(sent.flatMap(e => e.item?.content?.[0].text ?? [])).toEqual(mode === "third" ? ["一", "三"] : ["一"]);
  if (mode === "third") expect(sent.filter(e => e.image).at(-1)?.image).toBe("nine");
  if (mode.startsWith("stop")) {
    adapter.sendText("新问");
    expect(sent.flatMap(e => e.item?.content?.[0].text ?? [])).toEqual(["一", "新问"]);
  }
  adapter.close();
});

it.each(["cancelled", "completed"])("ignores an already retired %s before the replacement response is created", async status => {
  const { adapter, receive, calls, done } = await screenTurn();
  adapter.sendText("第一问");
  receive("response.created", { response: { id: "old" } });
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  adapter.sendText("第二问");
  receive("error", { error: { code: "response_cancel_not_active", message: "no active response" } });
  if (status === "completed") done("old");
  else receive("response.cancelled", { response: { id: "old" } });
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "new" } });
  done("new");
  expect(calls.map(c => [c.id, c.basis])).toEqual([["new", eight]]);
  adapter.close();
});

it.each(["vad", "cleared", "manual", "speaking"])("sends a fresh screen question once across an audio boundary (%s)", async mode => {
  const { adapter, receive, sent, done, calls } = await screenTurn();
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  if (mode === "manual") {
    adapter.sendAudio(Buffer.alloc(9600).toString("base64"));
    adapter.sendAudioEnd();
  } else {
    receive("input_audio_buffer.speech_started");
    if (mode !== "speaking") receive("input_audio_buffer.speech_stopped");
  }
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  const start = sent.length;
  adapter.sendText("新页面是什么");
  if (mode === "cleared") receive("input_audio_buffer.cleared");
  else if (mode !== "speaking") {
    receive("input_audio_buffer.committed", { item_id: "voice" });
    receive("response.created", { response: { id: "voice" } });
    done("voice");
  }
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "new" } });
  done("new");
  expect(sent.slice(start).filter(e => e.item?.role === "user")).toHaveLength(1);
  if (mode === "speaking") expect(sent.slice(start).some(e => e.type === "session.update")).toBe(false);
  expect(calls.map(c => [c.id, c.basis])).toEqual([["new", eight]]);
  adapter.close();
});

it.each(["speech", "manual", "text"])("drops an image explicitly rejected by Qwen (%s)", async mode => {
  const { adapter, receive, calls, done } = await screenTurn();
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  if (mode === "speech") receive("input_audio_buffer.speech_started");
  if (mode === "text") adapter.sendText("按住");
  if (mode === "manual") {
    adapter.sendAudio(Buffer.alloc(9600).toString("base64"));
    adapter.sendAudioEnd();
  }
  receive("error", { error: { message: "Error append image before append audio." } });
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "rejected" } });
  done("rejected");
  expect(calls[0]?.basis).toBeNull();
  adapter.close();
});

it("keeps the frame committed by manual audio while its acknowledgement is in flight", async () => {
  const { adapter, receive, calls, done } = await screenTurn();
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  adapter.sendAudio(Buffer.alloc(9600).toString("base64"));
  adapter.sendAudioEnd();
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "manual" } });
  done("manual");
  expect(calls[0]?.basis).toEqual(seven);
  adapter.close();
});

it.each(["sequential", "interrupted"])("matches consecutive manual commits to their own frames (%s)", async mode => {
  const { adapter, receive, calls, done } = await screenTurn();
  for (const basis of [seven, eight]) {
    adapter.sendVideoFrame(String(basis.frameId), "image/jpeg", basis);
    adapter.sendAudio(Buffer.alloc(9600).toString("base64"));
    adapter.sendAudioEnd();
  }
  receive("input_audio_buffer.committed", { item_id: "a" });
  receive("response.created", { response: { id: "a" } });
  if (mode === "sequential") done("a");
  receive("input_audio_buffer.committed", { item_id: "b" });
  if (mode === "interrupted") done("a");
  receive("response.created", { response: { id: "b" } });
  done("b");
  expect(calls.map(c => c.basis)).toEqual(mode === "sequential" ? [seven, eight] : [eight]);
  adapter.close();
});

it("does not reuse an earlier image after the screen becomes unavailable", async () => {
  let frame: RecordedFrame | null = { ...seven, widthPx: 800, heightPx: 450, jpegBase64: "seven" };
  const { adapter, receive, calls, done } = await screenTurn(() => frame);
  adapter.sendText("第一问");
  receive("input_audio_buffer.committed");
  receive("response.created", { response: { id: "first" } });
  done("first");
  frame = null;
  adapter.sendText("第二问");
  receive("response.created", { response: { id: "next" } });
  done("next");
  expect(calls.map(c => c.basis)).toEqual([seven, null]);
  adapter.close();
});

it.each(["input_image_buffer.append", "input_audio_buffer.commit"])("does not tag a tool when the %s socket write failed", async type => {
  const { adapter, socket, receive, done, calls } = await screenTurn();
  const send = socket.send;
  socket.send = data => {
    if (JSON.parse(data).type === type) throw new Error("socket closed");
    return send(data);
  };
  adapter.sendVideoFrame("seven", "image/jpeg", seven);
  adapter.sendText("按住");
  receive("response.created", { response: { id: "failed" } });
  done("failed");
  expect(calls[0]?.basis).toBeNull();
  adapter.close();
});

it.each(["text", "speech", "active speech", "manual"])("basisFollowsSentImage after takeover and a display switch (%s)", async mode => {
  const fence = new CausalFrameFence();
  const { adapter, receive, sent, calls, done } = await screenTurn(() => fence.latestFrame());
  const size = { widthPx: 800, heightPx: 450 };
  fence.recordFrame({ ...seven, ...size, jpegBase64: "seven" });
  if (mode === "speech" || mode === "active speech") receive("input_audio_buffer.speech_started");
  if (mode === "manual") adapter.sendVideoFrame("seven", "image/jpeg", seven);
  if (mode === "speech") receive("input_audio_buffer.speech_stopped");
  if (mode === "manual" || mode === "speech") receive("input_audio_buffer.committed");
  else adapter.sendText("按住第一项");
  receive("response.created", { response: { id: "old" } });
  fence.recordNack({ revision: 1, latestValidFrameId: 8 });
  fence.recordFrame({ ...eight, ...size, jpegBase64: "eight" });
  adapter.sendVideoFrame("eight", "image/jpeg", eight);
  done("old");
  expect(sent.filter(e => e.image).map(e => e.image)).toEqual(["seven"]);
  expect(calls[0]?.basis).toEqual(seven);
  adapter.sendText("按住第二项");
  receive("response.created", { response: { id: "new" } });
  done("new");
  expect(calls[1]?.basis).toEqual(eight);
  expect(calls.map(({ basis }) => fence.validateDispatch(basis!.frameId, basis!.displayGeneration,
    { kind: "hold", point: { x: 10, y: 20 }, button: "left" }).allowed)).toEqual([false, true]);
  adapter.close();
});

it.each(["hold", "draw_screen_annotation", "show_screen_label", "show_glass_platter"])(
  "requires a fresh image for %s when the response had none", async name => {
    const { adapter, receive, calls, done } = await screenTurn();
    adapter.sendText("这里");
    receive("response.created", { response: { id: "empty" } });
    adapter.sendVideoFrame("eight", "image/jpeg", eight);
    done("empty", name);
    expect(calls[0]?.basis).toBeNull();
    adapter.close();
  },
);

it.each(["speech", "typed", "unnumbered"])(
  "keeps a stopped Qwen turn retired until the manual audio commit arrives (%s)", async mode => {
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
    const receive = (type: string, fields = {}) => socket.emit("message", Buffer.from(JSON.stringify({ type, ...fields })));
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "fixture", deferToolCancelOnSpeechStart: true, webSocketFactory: () => socket,
    });
    const calls: string[] = [], transcripts: string[] = [];
    const connecting = adapter.connect({ callbacks: {
      onTranscript: event => transcripts.push(event.text),
      onToolCall: items => calls.push(...items.map(item => item.id)),
    } });
    const done = (id: string | undefined, call_id: string) =>
      receive("response.done", { response: { id, status: "completed", output: [
        { type: "function_call", name: "run_desktop_automation", call_id },
      ] } });
    try {
      socket.emit("open");
      receive("session.created");
      receive("session.updated");
      await connecting;
      const id = mode === "unnumbered" ? undefined : "old";
      if (mode === "typed") adapter.sendText("点击第一项");
      else {
        receive("input_audio_buffer.speech_started", { item_id: id });
        receive("input_audio_buffer.speech_stopped", { item_id: id });
        receive("input_audio_buffer.committed", { item_id: id });
      }
      receive("response.created", { response: { id } });
      adapter.cancelActiveToolCalls();
      adapter.sendAudio(Buffer.alloc(9600).toString("base64"));
      adapter.sendAudioEnd();
      if (mode !== "typed") {
        receive("conversation.item.input_audio_transcription.completed", { item_id: id, transcript: "点击第一项" });
      }
      done(id, "stale");
      expect(calls).toEqual([]);
      expect(transcripts).toEqual([]);

      receive("input_audio_buffer.committed", { item_id: "manual" });
      receive("conversation.item.input_audio_transcription.completed", { item_id: "manual", transcript: "点击第二项" });
      receive("response.created", { response: { id: "new" } });
      done("new", "fresh");
      expect(transcripts).toEqual(["点击第二项"]);
      expect(calls).toEqual(["fresh"]);
    } finally {
      adapter.close();
    }
  },
);

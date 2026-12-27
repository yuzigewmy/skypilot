import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { QwenOmniLiveAdapter } from "../src/qwen-omni-live.js";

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

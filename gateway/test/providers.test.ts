import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  CuaRunner,
  Gemini4HydrogenCuaAdapter,
  formatSkydivePromptMetadata,
  hasMeaningfulFrameChange,
} from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import { LiveSessionSupervisor } from "../src/live-session.js";
import {
  Gpt62SolCuaAdapter,
  OPENAI_CUA_TOOLS,
  pruneHistoricalImages,
  resolveOpenAiChatCompletionsUrl,
} from "../src/openai-cua.js";
import {
  DEFAULT_ALIYUN_VAD_SILENCE_MS,
  MAX_QWEN_IMAGE_BASE64_BYTES,
  QwenOmniLiveAdapter,
  buildQwenRealtimeTools,
  resolveAliyunRealtimeWsUrl,
  type RealtimeWebSocketLike,
} from "../src/qwen-omni-live.js";
import {
  createGatewayServer,
  resolveCuaProvider,
  resolveLiveProvider,
} from "../src/server.js";

class FakeRealtimeSocket extends EventEmitter implements RealtimeWebSocketLike {
  public readyState: number = WebSocket.OPEN;
  public readonly sentPayloads: Array<Record<string, unknown>> = [];
  public closedCode?: number;

  public send(data: string): void {
    this.sentPayloads.push(JSON.parse(data) as Record<string, unknown>);
  }

  public close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closedCode = code ?? 1000;
    this.emit("close", this.closedCode, Buffer.from(reason ?? "", "utf8"));
  }

  public serverEmit(payload: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(payload), "utf8"));
  }
}

describe("Alibaba Cloud Qwen-Omni Live & GPT-6.2-Sol CUA Providers", () => {
  it("only rejects truncated JSON completions when the managed adapter requires a complete turn", async () => {
    const options = { apiKey: "synthetic", fetchImpl: async () => Response.json({
      choices: [{ finish_reason: "length", message: { content: "Partial" } }],
    }) };
    expect((await new Gpt62SolCuaAdapter(options).nextTurn({})).outputText).toBe("Partial");
    const managed = new Gpt62SolCuaAdapter({ ...options, requireCompleteResponse: true });
    await expect(managed.nextTurn({})).rejects.toThrow("Incomplete CUA response");
  });

  it("allows host inference to reuse CUA history, crops and typing checks without HTTP credentials", async () => {
    const hostCalls = [{ name: "type", toolUseId: "tool-1", args: { text: "地图🌏" }, ordinal: 0 }];
    const adapter = new Gpt62SolCuaAdapter({
      modelName: "host-model",
      apiKey: "",
      async infer(messages, request) {
        if (request.previousInteractionId) {
          const previous = messages.find((m) => m.role === "assistant");
          expect(previous?.hostCalls).toBe(hostCalls);
          expect(messages.slice(-2)).toMatchObject([
            { role: "tool", tool_call_id: "tool-1", isError: true },
            { role: "user", content: [
              { type: "text" }, { type: "image_url", image_url: { url: "data:image/png;base64,second" } },
              { type: "text", text: "crop" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,crop" } },
            ] },
          ]);
        }
        const args = request.previousInteractionId ? {} : { text: "地图🌏" };
        const tool_calls = [{ id: "tool-1", function: { name: "type", arguments: JSON.stringify(args) } }];
        return { choices: [{ message: { tool_calls, hostCalls } }] };
      },
    });
    const first = await adapter.nextTurn({ goal: "type", screenshot: { mimeType: "image/png", dataBase64: "first" } });
    expect(first.calls).toEqual([{ id: "tool-1", name: "type", args: { text: "地图🌏" } }]);
    await expect(adapter.nextTurn({
      previousInteractionId: first.interactionId,
      functionResults: [{ callId: "tool-1", name: "type", result: {}, isError: true,
        screenshot: { mimeType: "image/png", dataBase64: "second" }, reticle: { caption: "crop", dataBase64: "crop" } }],
    })).rejects.toThrow("Invalid typing text");
  });

  it("derives Bailian workspace Realtime WebSocket URL and lowercase JSON Schema tools", () => {
    const wsUrl = resolveAliyunRealtimeWsUrl(
      "https://llm-pw47x8fn6gl7dphb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      "qwen3.8-omni-flash-realtime",
    );
    expect(wsUrl).toBe(
      "wss://llm-pw47x8fn6gl7dphb.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime",
    );

    const tools = buildQwenRealtimeTools();
    expect(tools.map((t) => t.name)).toEqual([
      "draw_screen_annotation",
      "show_glass_platter",
      "show_screen_label",
      "clear_screen_annotations",
      "canvas",
      "canvas_list",
      "inspect_active_window",
      "open_application_or_url",
      "run_desktop_automation",
      "vfs_memory",
      "manage_task",
      "hold",
      "release",
      "angle",
    ]);
    for (const tool of tools) {
      expect(tool.type).toBe("function");
      expect(tool.parameters.type).toBe("object");
    }
    const drawProps = tools[0]?.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(drawProps.kind?.type).toBe("string");
    expect(drawProps.rect?.type).toBe("object");
    expect(drawProps.targetDescription?.type).toBe("string");
    const draw = OPENAI_CUA_TOOLS.find(t => t.function.name === "draw_screen_annotation");
    expect(draw?.function.parameters).toMatchObject({ properties: { targetDescription: { type: "string" } } });
  });

  it("handles QwenOmniLiveAdapter handshake, audio priming, frame size cap, barge-in, cumulative transcripts, and deferred tool response serialization", async () => {
    const createdSockets: FakeRealtimeSocket[] = [];
    let capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";

    const adapter = new QwenOmniLiveAdapter({
      apiKey: "test-aliyun-key",
      baseUrl:
        "https://llm-pw47x8fn6gl7dphb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      modelName: "qwen3.8-omni-flash-realtime",
      webSocketFactory: (url, opts) => {
        capturedUrl = url;
        capturedHeaders = opts.headers;
        const sock = new FakeRealtimeSocket();
        createdSockets.push(sock);
        queueMicrotask(() => {
          sock.emit("open");
          sock.serverEmit({
            type: "session.created",
            session: { id: "sess_1" },
          });
        });
        return sock;
      },
    });

    const audioChunks: string[] = [];
    const transcripts: Array<{
      role: "user" | "assistant";
      text: string;
      final: boolean;
    }> = [];
    const toolCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
    }> = [];
    const statuses: string[] = [];
    const withoutTools: boolean[] = [];
    let interruptedCount = 0;

    const connectPromise = adapter.connect({
      customInstructions: "Speak concisely in Chinese.",
      callbacks: {
        onAudio: (b64) => audioChunks.push(b64),
        onTranscript: (ev) => transcripts.push(ev),
        onInterrupted: () => {
          interruptedCount += 1;
        },
        onInteractionStatus: (st, speechOnly) => {
          statuses.push(st);
          if (st === "IDLE") withoutTools.push(speechOnly === true);
        },
        onToolCall: (calls) => toolCalls.push(...calls),
      },
    });

    await new Promise((r) => setTimeout(r, 5));
    expect(capturedUrl).toContain(
      "/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime",
    );
    expect(capturedHeaders.Authorization).toBe("Bearer test-aliyun-key");
    const createdSocket = createdSockets[0]!;
    expect(createdSocket.sentPayloads[0]?.type).toBe("session.update");

    createdSocket.serverEmit({
      type: "session.updated",
      session: { id: "sess_1" },
    });
    await connectPromise;
    expect(adapter.isOpen()).toBe(true);
    expect(DEFAULT_ALIYUN_VAD_SILENCE_MS).toBe(600);
    expect(createdSocket.sentPayloads[0]?.session).toMatchObject({
      instructions: expect.stringMatching(/Chinese.*original.*English.*targetDescription/i),
    });
    const session = createdSocket.sentPayloads[0]?.session as { instructions: string };
    expect(session.instructions).toMatch(/run_desktop_automation.*same (?:turn|response)/i);
    expect(session.instructions).toMatch(/skipped_stale.*retry.*only.*unfinished/i);
    expect(buildQwenRealtimeTools().find(tool => tool.name === "run_desktop_automation")?.description)
      .toMatch(/single.*typ/i);

    // Immediately primed 40ms silent PCM16 before any video frame can be sent
    expect(createdSocket.sentPayloads[1]?.type).toBe(
      "input_audio_buffer.append",
    );

    // Valid frame is appended; oversized (>255KB) frame is safely dropped
    adapter.sendVideoFrame("valid_small_jpeg_b64");
    adapter.sendVideoFrame("A".repeat(MAX_QWEN_IMAGE_BASE64_BYTES + 100));
    const imageEvents = createdSocket.sentPayloads.filter(
      (p) => p.type === "input_image_buffer.append",
    );
    expect(imageEvents).toHaveLength(1);
    expect(imageEvents[0]?.image).toBe("valid_small_jpeg_b64");

    // Sub-100ms audio does NOT emit input_audio_buffer.commit; >=100ms (3200 bytes) DOES commit
    adapter.sendAudio(Buffer.alloc(800).toString("base64"));
    adapter.sendAudioEnd();
    expect(
      createdSocket.sentPayloads.some(
        (p) => p.type === "input_audio_buffer.commit",
      ),
    ).toBe(false);

    adapter.sendAudio(Buffer.alloc(3_600).toString("base64"));
    adapter.sendAudioEnd();
    expect(
      createdSocket.sentPayloads.some(
        (p) => p.type === "input_audio_buffer.commit",
      ),
    ).toBe(true);

    // Simulate assistant tool call response followed by spoken audio response
    createdSocket.serverEmit({ type: "response.created" });
    createdSocket.serverEmit({
      type: "response.function_call_arguments.done",
      call_id: "call_draw_1",
      name: "draw_screen_annotation",
      arguments: JSON.stringify({ kind: "circle" }),
    });
    // Tool call is flushed cleanly on response.done so responseInProgress is false
    expect(toolCalls).toHaveLength(0);
    createdSocket.serverEmit({ type: "response.done", response: { output: [] } });
    expect(toolCalls).toEqual([
      {
        id: "call_draw_1",
        name: "draw_screen_annotation",
        args: { kind: "circle" },
      },
    ]);

    adapter.sendToolResponse([
      {
        id: "call_draw_1",
        name: "draw_screen_annotation",
        response: { status: "ok" },
      },
    ]);
    const tailTypes = createdSocket.sentPayloads.slice(-2).map((p) => p.type);
    expect(tailTypes).toEqual(["conversation.item.create", "response.create"]);

    createdSocket.serverEmit({ type: "response.created" });
    createdSocket.serverEmit({
      type: "response.audio_transcript.delta",
      delta: "圆圈",
    });
    createdSocket.serverEmit({
      type: "response.audio_transcript.delta",
      delta: "已画好。",
    });
    createdSocket.serverEmit({
      type: "response.audio.delta",
      delta: "PCM24_CHUNK_1",
    });
    createdSocket.serverEmit({
      type: "response.audio_transcript.done",
      transcript: "圆圈已画好。",
    });
    createdSocket.serverEmit({ type: "response.done" });

    expect(audioChunks).toEqual(["PCM24_CHUNK_1"]);
    expect(transcripts).toEqual([
      { role: "assistant", text: "圆圈", final: false },
      { role: "assistant", text: "圆圈已画好。", final: false },
      { role: "assistant", text: "圆圈已画好。", final: true },
    ]);
    expect(statuses).toEqual(["IN_PROGRESS", "IDLE", "IN_PROGRESS", "IDLE"]);
    adapter.sendText("在搜索框里输入上海");
    createdSocket.serverEmit({ type: "response.created" });
    createdSocket.serverEmit({ type: "response.done", response: { status: "completed" } });
    adapter.sendText("在搜索框里输入杭州");
    createdSocket.serverEmit({ type: "response.cancelled" });
    adapter.sendText("在搜索框里输入宁波");
    createdSocket.serverEmit({ type: "response.done", response: { status: "failed" } });
    expect(withoutTools).toEqual([false, false, true, false, false]);

    // User barge-in speech_started emits onInterrupted
    createdSocket.serverEmit({ type: "input_audio_buffer.speech_started" });
    expect(interruptedCount).toBe(1);
    createdSocket.serverEmit({ type: "conversation.item.input_audio_transcription.delta", delta: "往下滚" });
    createdSocket.serverEmit({ type: "conversation.item.input_audio_transcription.completed", transcript: "往下滚然后阅读" });
    expect(transcripts.slice(-2)).toEqual([
      { role: "user", text: "往下滚", final: false },
      { role: "user", text: "往下滚然后阅读", final: true },
    ]);
    createdSocket.serverEmit({ type: "response.created" });
    createdSocket.serverEmit({ type: "response.done" });
    expect(withoutTools.at(-1)).toBe(true);

    adapter.close();
    expect(adapter.isOpen()).toBe(false);
  });

  async function qwenTurn(active = false, onUser?: (text: string) => void) {
    const ws = new FakeRealtimeSocket();
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "synthetic", deferToolCancelOnSpeechStart: true,
      webSocketFactory: () => {
        queueMicrotask(() => {
          ws.emit("open");
          ws.serverEmit({ type: "session.created" });
          ws.serverEmit({ type: "session.updated" });
        });
        return ws;
      },
    });
    const idle: boolean[] = [], inspections: boolean[] = [], transcripts: object[] = [], calls: string[] = [];
    await adapter.connect({ callbacks: {
      hasActiveDesktopTask: () => active,
      onTranscript: ev => {
        if (ev.role !== "user") return;
        transcripts.push(ev);
        onUser?.(ev.text);
      },
      onInteractionStatus: (status, noTools, _id, inspectOnly) => {
        if (status === "IDLE") {
          idle.push(noTools === true);
          inspections.push(inspectOnly === true);
        }
      },
      onToolCall: items => calls.push(...items.map(item => item.id)),
    } });
    const start = (item_id?: string) => ws.serverEmit({ type: "input_audio_buffer.speech_started", item_id });
    const commit = (item_id?: string) => {
      ws.serverEmit({ type: "input_audio_buffer.speech_stopped", item_id });
      ws.serverEmit({ type: "input_audio_buffer.committed", item_id });
    };
    const final = (item_id?: string) => ws.serverEmit({
      type: "conversation.item.input_audio_transcription.completed", item_id, transcript: "点击第一个结果",
    });
    const create = (id?: string) => ws.serverEmit({ type: "response.created", response: { id } });
    const done = (id?: string, status = "completed", output: object[] = []) =>
      ws.serverEmit({ type: "response.done", response: { id, status, output } });
    return { adapter, ws, start, commit, final, create, done, transcripts, calls, idle, inspections };
  }

  it.each(["replay", "fresh-first", "fresh-last"])("acknowledges Qwen tool echoes without looping (%s)", async order => {
    const q = await qwenTurn();
    const echo = { id: "echo", name: "run_desktop_automation", response: { status: "error" }, replayed: true };
    const read = { id: "read", name: "inspect_active_window", response: { status: "ok" } };
    const batch = order === "replay" ? [echo] : order === "fresh-first" ? [read, echo] : [echo, read];
    q.create("tools");
    q.done("tools", "completed", batch.map(r => ({ type: "function_call", call_id: r.id, name: r.name })));
    const before = q.ws.sentPayloads.length;
    for (const result of batch) q.adapter.sendToolResponse([result]);
    const sent = q.ws.sentPayloads.slice(before);
    expect(sent.map(v => v.type)).toEqual([
      ...batch.map(() => "conversation.item.create"), ...(order === "replay" ? [] : ["response.create"]),
    ]);
    expect(JSON.stringify(sent)).not.toContain("replayed");
    if (order === "replay") {
      q.adapter.sendText("换一个任务");
      expect(q.ws.sentPayloads.at(-1)?.type).toBe("response.create");
    }
    q.adapter.close();
  });

  it.each(["speech", "text", "escape"])("allows one Qwen annotation correction and a fresh retry after %s", async input => {
    const q = await qwenTurn();
    const draw = (id: string, status: string) => {
      const name = "draw_screen_annotation";
      q.create(id);
      q.done(id, "completed", [{ type: "function_call", call_id: id, name }]);
      const before = q.ws.sentPayloads.length;
      q.adapter.sendToolResponse([{ id, name, response: { status } }]);
      const messages = q.ws.sentPayloads.slice(before);
      expect(messages[0]).toMatchObject({ type: "conversation.item.create", item: {
        type: "function_call_output", call_id: id, output: JSON.stringify({ status }),
      } });
      return messages.slice(1).map(m => m.type);
    };
    expect(draw("miss", "error")).toEqual(["response.create"]);
    expect(draw("correction", "skipped_stale")).toEqual([]);
    if (input === "text") q.adapter.sendText("标出另一个目标");
    else {
      if (input === "escape") q.adapter.cancelActiveToolCalls();
      q.start("next");
      q.commit("next");
      q.final("next");
    }
    expect(draw("new", "error")).toEqual(["response.create"]);
    expect(draw("corrected", "ok")).toEqual(["response.create"]);
    expect(draw("other", "error")).toEqual(["response.create"]);
    q.adapter.close();
  });

  it.each(["failed", "success", "mixed"])("handles Qwen annotation retries per response batch (%s)", async mode => {
    const q = await qwenTurn();
    const name = "draw_screen_annotation";
    const batch = (id: string, other: string, status: string) => {
      const results = [
        { id: id + "_1", name: other, response: { status } },
        { id: id + "_2", name, response: { status: "error" } },
      ];
      q.create(id);
      q.done(id, "completed", results.map(r => ({ type: "function_call", call_id: r.id, name: r.name })));
      const before = q.ws.sentPayloads.length;
      for (const result of results) q.adapter.sendToolResponse([result]);
      return q.ws.sentPayloads.slice(before).map(m => m.type);
    };
    const outputs = ["conversation.item.create", "conversation.item.create"];
    expect(batch("first", name, "error")).toEqual([...outputs, "response.create"]);
    const second = batch("next", mode === "mixed" ? "inspect_active_window" : name, mode === "success" ? "ok" : "error");
    expect(second).toEqual(mode === "failed" ? outputs : [...outputs, "response.create"]);
    q.adapter.close();
  });

  it.each(["可以的呀", "在谷歌里，对对对", "继续", "打开另一个应用", "停一下", "不对，点击第二项"])(
    "routes new Qwen speech before its tool echo during a desktop task (%s)", async text => {
      const q = await qwenTurn(true, value => {
        if (value === "停一下") q.adapter.cancelActiveToolCalls();
        if (value === "不对，点击第二项") q.adapter.cancelActiveToolCalls(true);
      });
      q.start("input");
      q.commit("input");
      q.create("echo");
      q.done("echo", "completed", [{ type: "function_call", call_id: "echo", name: "run_desktop_automation" }]);
      expect(q.calls).toEqual([]);
      q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "input", transcript: text });
      expect(q.transcripts).toEqual([{ role: "user", text, final: true }]);
      expect(q.calls).toEqual(text === "停一下" ? [] : ["echo"]);
      q.adapter.close();
    });

  it.each(["stop", "speaking", "escape", "tool arguments", "correction", "typed escape"])(
    "drops unissued Qwen tools for the stopped input only (%s)", async mode => {
      const q = await qwenTurn(true, value => {
        if (value === "停一下") q.adapter.cancelActiveToolCalls();
        if (value === "不对，点击第二项") q.adapter.cancelActiveToolCalls(true);
      });
      const tool = { type: "function_call", call_id: "old", name: "run_desktop_automation" };
      if (mode === "typed escape") q.adapter.sendText("点击第一项");
      else {
        q.start("first");
        if (mode === "speaking") q.adapter.cancelActiveToolCalls();
        q.commit("first");
      }
      if (mode === "stop" || mode === "correction") {
        q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "first",
          transcript: mode === "stop" ? "停一下" : "不对，点击第二项" });
      }
      q.create("old");
      if (mode === "tool arguments") q.ws.serverEmit({ ...tool, type: "response.function_call_arguments.done" });
      if (mode.includes("escape") || mode === "tool arguments") q.adapter.cancelActiveToolCalls();
      q.done("old", "completed", mode === "tool arguments" ? [] : [tool]);
      q.final("first");
      q.start("new");
      q.commit("new");
      q.final("new");
      q.create("new");
      q.done("new", "completed", [{ ...tool, call_id: "new" }]);
      expect(q.calls).toEqual(mode === "correction" ? ["old", "new"] : ["new"]);
      expect(q.transcripts).toHaveLength(mode === "stop" || mode === "correction" ? 2 : 1);
      q.adapter.close();
    });

  it.each(["ASR first", "tool first", "escape", "stop"])(
    "allows a completed Qwen correction after an interrupted partial transcript (%s)", async mode => {
      const q = await qwenTurn(false, text => {
        if (text === "不对" || text === "停一下") q.adapter.cancelActiveToolCalls();
      });
      q.start("input");
      q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.text", item_id: "input",
        text: mode === "stop" ? "停一下" : "不对" });
      if (mode === "escape") q.adapter.cancelActiveToolCalls();
      q.commit("input");
      q.create("correction");
      const done = () => q.done("correction", "completed", [
        { type: "function_call", call_id: "change", name: "run_desktop_automation" },
      ]);
      if (mode !== "ASR first") done();
      expect(q.calls).toEqual([]);
      q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "input",
        transcript: mode === "stop" ? "停一下。" : "不对，点击第二项" });
      expect(q.transcripts).toHaveLength(mode === "escape" ? 1 : 2);
      if (mode === "ASR first") done();
      expect(q.calls).toEqual(mode.endsWith("first") ? ["change"] : []);
      q.adapter.close();
    });

  it("accepts a fresh manual Qwen input with no VAD start after stopping an unnumbered turn", async () => {
    const q = await qwenTurn();
    q.start();
    q.commit();
    q.adapter.cancelActiveToolCalls();
    q.create();
    q.done();
    q.adapter.sendAudio(Buffer.alloc(4000).toString("base64"));
    q.adapter.sendAudioEnd();
    q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "manual" });
    q.final("manual");
    expect(q.transcripts).toHaveLength(1);
    q.adapter.close();
  });

  it.each(["empty", "failed", "missing", "cancel", "replace", "close"])(
    "settles Qwen desktop tools once when speech is unavailable or retired (%s)", async mode => {
      const q = await qwenTurn(true);
      vi.useFakeTimers();
      try {
        q.start("input");
        q.commit("input");
        q.create("echo");
        q.done("echo", "completed", [{ type: "function_call", call_id: "echo", name: "open_application_or_url" }]);
        expect(q.calls).toEqual([]);
        if (mode === "empty" || mode === "failed") {
          q.ws.serverEmit({ type: "conversation.item.input_audio_transcription." + (mode === "empty" ? "completed" : "failed"),
            item_id: "input", transcript: "" });
          expect(q.calls).toEqual(["echo"]);
        }
        if (mode === "cancel") q.adapter.cancelActiveToolCalls();
        if (mode === "replace") q.start("next");
        if (mode === "close") q.adapter.close();
        vi.advanceTimersByTime(1000);
        expect(q.calls).toEqual(["empty", "failed", "missing"].includes(mode) ? ["echo"] : []);
      } finally {
        vi.useRealTimers();
        q.adapter.close();
      }
    });

  it("retains ordinary Qwen transcripts and manual audio commits without speech_started", async () => {
    const q = await qwenTurn();
    q.final("ordinary");
    q.adapter.sendAudio(Buffer.alloc(4000).toString("base64"));
    q.adapter.sendAudioEnd();
    q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "manual" });
    q.create("reply");
    q.done("reply");
    q.final("manual");
    const final = { role: "user", text: "点击第一个结果", final: true };
    expect(q.transcripts).toEqual([final, { ...final, completedWithoutTools: true }]);
    q.adapter.close();
  });

  it("accepts a manual speech commit while Qwen is replying to typed input", async () => {
    const q = await qwenTurn();
    q.adapter.sendText("点击第一个结果");
    q.create("text");
    q.adapter.sendAudio(Buffer.alloc(4000).toString("base64"));
    q.adapter.sendAudioEnd();
    q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "manual" });
    q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "manual", transcript: "停止" });
    q.done("text", "completed", [{ type: "function_call", call_id: "stale", name: "run_desktop_automation" }]);
    expect(q.transcripts.at(-1)).toMatchObject({ text: "停止" });
    expect(q.calls).toEqual([]);
    q.adapter.close();
  });

  it("replaces the previous Qwen transcript when a new item commits without a VAD start", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.create("old");
    q.done("old");
    q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "second" });
    q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "second", transcript: "停止" });
    q.create("new");
    q.done("new");
    q.final("first");
    expect(q.transcripts).toEqual([{ role: "user", text: "停止", final: true }]);
    q.adapter.close();
  });

  it("discards old Qwen tools even when the old response is created during the next speech", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.start("second");
    q.create("old");
    q.done("old", "completed", [{ type: "function_call", call_id: "stale", name: "run_desktop_automation" }]);
    q.commit("second");
    q.final("second");
    q.create("new");
    q.done("new");
    expect(q.calls).toEqual([]);
    expect(q.transcripts).toEqual([{ role: "user", text: "点击第一个结果", final: true }]);
    expect(q.idle).toEqual([true]);
    q.adapter.close();
  });

  it("keeps the new manual audio commit while the previous Qwen response is active", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.final("first");
    q.create("old");
    q.commit("second");
    q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "second", transcript: "停一下" });
    q.done("old", "completed", [{ type: "function_call", call_id: "stale", name: "run_desktop_automation" }]);
    expect(q.transcripts.at(-1)).toMatchObject({ text: "停一下" });
    expect(q.calls).toEqual([]);
    q.adapter.close();
  });

  it("does not resume a cancelled Qwen action on a late transcript", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.create("old");
    q.done("old");
    q.adapter.cancelActiveToolCalls();
    q.final("first");
    expect(q.transcripts).toEqual([]);
    expect(q.idle).toEqual([false]);
    q.adapter.close();
  });

  it.each(["completed", "cancelled"])("keeps a new Qwen speech turn when an old response finishes (%s)", async status => {
    const q = await qwenTurn();
    q.create();
    q.start();
    q.done(undefined, status);
    q.commit();
    q.final();
    q.create();
    q.done();
    expect(q.idle.filter(Boolean)).toEqual([true]);
    expect(q.idle.at(-1)).toBe(true);
    q.adapter.close();
  });

  it("delivers the missing-tool signal on a late Qwen transcript once, without another IDLE", async () => {
    const q = await qwenTurn();
    q.start("voice");
    q.commit("voice");
    q.create("answer");
    q.done("answer");
    q.final("voice");
    q.final("voice");
    expect(q.transcripts).toEqual([
      { role: "user", text: "点击第一个结果", final: true, completedWithoutTools: true },
    ]);
    expect(q.idle).toEqual([false]);
    q.adapter.close();
  });

  it("referenceAfterSwitch keeps two Qwen pointing turns distinct with a late earlier transcript", async () => {
    const q = await qwenTurn();
    const finish = (item_id: string, transcript: string) => q.ws.serverEmit({
      type: "conversation.item.input_audio_transcription.completed", item_id, transcript,
    });
    q.start("a");
    q.adapter.sendVideoFrame("display-a", "image/jpeg", { frameId: 10, displayGeneration: 1, captureNtpMs: 100 });
    q.commit("a");
    finish("a", "这里是什么");
    q.create("answer-a");
    q.adapter.sendVideoFrame("display-b", "image/jpeg", { frameId: 11, displayGeneration: 2, captureNtpMs: 110 });
    q.adapter.sendAudio("AAAA");
    q.start("b");
    q.done("answer-a", "cancelled");
    finish("a", "点击这里");
    q.commit("b");
    finish("b", "这里是什么");
    q.create("answer-b");
    q.done("answer-b");
    expect(q.transcripts).toEqual([
      { role: "user", text: "这里是什么", final: true },
      { role: "user", text: "这里是什么", final: true },
    ]);
    expect(q.ws.sentPayloads.filter(p => p.type === "input_image_buffer.append").map(p => p.image))
      .toEqual(["display-a", "display-b"]);
    expect(q.calls).toEqual([]);
    q.adapter.close();
  });

  it("keeps a Qwen final when the first transcript precedes all VAD events", async () => {
    const q = await qwenTurn();
    q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.text", item_id: "input", text: "点击" });
    q.final("input");
    expect(q.transcripts).toMatchObject([{ text: "点击", final: false }, { text: "点击第一个结果", final: true }]);
    q.adapter.close();
  });

  it.each(["late commit", "late final", "unnumbered start", "manual"])(
    "does not let retired Qwen speech reclaim a new input (%s)", async mode => {
      const q = await qwenTurn();
      q.start("first");
      if (mode === "unnumbered start") q.commit("first");
      if (mode === "late final") q.final("first");
      q.adapter.cancelActiveToolCalls();
      if (mode === "manual") q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "second" });
      else if (mode === "unnumbered start") q.start();
      else q.start("second");
      if (mode !== "unnumbered start") q.ws.serverEmit({ type: "input_audio_buffer.committed", item_id: "first" });
      q.final("first");
      if (mode !== "manual") q.commit("second");
      q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.completed", item_id: "second", transcript: "怎么点击第二项" });
      expect(q.transcripts).toMatchObject([
        ...(mode === "late final" ? [{ text: "点击第一个结果", final: true }] : []), { text: "怎么点击第二项", final: true },
      ]);
      q.adapter.close();
    },
  );

  it("ignores stale Qwen item and response IDs without finishing the new request", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.create("old");
    q.start("second");
    q.commit("second");
    q.create("new");
    q.final("first");
    q.done("old", "completed", [{ type: "function_call", call_id: "stale", name: "run_desktop_automation" }]);
    q.final("second");
    q.done("new");
    expect(q.calls).toEqual([]);
    expect(q.transcripts).toEqual([{ role: "user", text: "点击第一个结果", final: true }]);
    expect(q.idle).toEqual([true]);
    q.adapter.close();
  });

  it.each(["completed", "cancelled"])("discards the superseded typed Qwen response before the replacement (%s)", async status => {
    const q = await qwenTurn();
    q.adapter.sendText("点击第一项");
    q.create("old");
    q.adapter.sendText("点击第二项");
    q.done("old", status, [{ type: "function_call", call_id: "old", name: "run_desktop_automation" }]);
    expect(q.idle).toEqual([]);
    expect(q.calls).toEqual([]);
    expect(q.ws.sentPayloads.at(-1)?.type).toBe("response.create");
    q.create("new");
    q.done("new");
    expect(q.idle).toEqual([true]);
    q.adapter.close();
  });

  it("drops queued Qwen text on cancellation but sends the next request", async () => {
    const ws = new FakeRealtimeSocket();
    const supervisor = new LiveSessionSupervisor({ liveFactory: () => new QwenOmniLiveAdapter({
      apiKey: "fixture", webSocketFactory: () => {
        queueMicrotask(() => {
          ws.emit("open");
          ws.serverEmit({ type: "session.created" });
          ws.serverEmit({ type: "session.updated" });
        });
        return ws;
      },
    }) });
    try {
      await supervisor.start({ callbacks: {} });
      const old = supervisor.sendText("点击第一项");
      supervisor.cancelActiveToolCalls();
      await Promise.all([old, supervisor.sendText("点击第二项")]);
      expect(ws.sentPayloads.filter(p => p.type === "conversation.item.create")).toMatchObject([
        { item: { content: [{ text: "点击第二项" }] } },
      ]);
    } finally {
      await supervisor.close();
    }
  });

  it("does not resume old Qwen speech after a typed replacement", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.commit("first");
    q.create("old");
    q.done("old");
    q.adapter.sendText("只解释一下");
    q.final("first");
    q.create("new");
    q.done("new");
    expect(q.transcripts).toEqual([]);
    expect(q.idle).toEqual([false, true]);
    q.adapter.close();
  });

  it.each(["hold", "release"])("holds a pending press but releases immediately during speech (%s)", async name => {
    const q = await qwenTurn();
    q.start("input");
    q.commit("input");
    q.create("response");
    q.done("response", "completed", [{ type: "function_call", call_id: "button", name }]);
    expect(q.calls).toEqual(name === "hold" ? [] : ["button"]);
    q.final("input");
    expect(q.calls).toEqual(["button"]);
    q.adapter.close();
  });

  it.each(["interim first", "tool first", "busy", "question", "no ASR"])(
    "starts early Qwen work only on an actionable interim or the existing fallback (%s)", async mode => {
      const q = await qwenTurn(mode === "busy");
      vi.useFakeTimers();
      try {
        q.start("input");
        q.commit("input");
        const interim = () => q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.text", item_id: "input",
          text: mode === "question" ? "点击这里会怎样？" : "点击第一个结果" });
        if (mode === "interim first") interim();
        q.create("answer");
        q.done("answer", "completed", [{ type: "function_call", call_id: "task", name: "run_desktop_automation" }]);
        if (mode !== "interim first") {
          expect(q.calls).toEqual([]);
          if (mode !== "no ASR") interim();
        }
        expect(q.calls).toEqual(mode.endsWith("first") ? ["task"] : []);
        if (mode !== "no ASR") q.final("input");
        vi.advanceTimersByTime(500);
        expect(q.calls).toEqual(["task"]);
      } finally {
        q.adapter.close();
        vi.useRealTimers();
      }
    });

  it("marks only the matching Qwen transcript after a desktop tool, including a spoken follow-up", async () => {
    const q = await qwenTurn();
    q.start("first");
    q.ws.serverEmit({ type: "conversation.item.input_audio_transcription.text", item_id: "first", text: "点击第一个结果" });
    q.commit("first");
    q.create("action");
    q.done("action", "completed", [{ type: "function_call", call_id: "task", name: "run_desktop_automation" }]);
    q.adapter.sendToolResponse([{ id: "task", name: "run_desktop_automation", response: { status: "ok" } }]);
    q.create("spoken");
    q.done("spoken");
    q.final("first");
    q.start("second");
    q.commit("second");
    q.final("second");
    const final = { role: "user", text: "点击第一个结果", final: true };
    expect(q.transcripts).toEqual([
      { ...final, final: false, stabilizedText: final.text }, { ...final, afterDesktopTool: true }, final,
    ]);
    expect(q.idle).toEqual([false, false]);
    q.adapter.close();
  });

  it.each([true, false])("settles an unrelated action once when Qwen annotation correction is spent (late %s)", async late => {
    const q = await qwenTurn();
    q.start();
    q.commit();
    if (!late) q.final();
    for (const id of ["draw", "retry"]) {
      const name = "draw_screen_annotation";
      q.create(id);
      q.done(id, "completed", [{ type: "function_call", call_id: id, name }]);
      q.adapter.sendToolResponse([{ id, name, response: { status: "error" } }]);
    }
    if (late) {
      q.final();
      expect(q.transcripts.at(-1)).toMatchObject({ completedWithoutTools: true });
    }
    expect(q.idle.filter(Boolean)).toHaveLength(late ? 0 : 1);
    q.adapter.close();
  });

  it.each(["vfs_memory", "manage_task", "draw_screen_annotation"])(
    "keeps the Qwen action check pending after %s alone", async name => {
      const q = await qwenTurn();
      q.start();
      q.commit();
      q.final();
      q.create();
      q.done(undefined, "completed", [{ type: "function_call", call_id: "aux", name }]);
      expect(q.inspections).toEqual([true]);
      q.adapter.sendToolResponse([{ id: "aux", name, response: { status: "ok" } }]);
      q.create();
      q.done();
      expect(q.idle).toEqual([false, true]);
      q.adapter.close();
    },
  );

  it.each(["spoken", "desktop", "cancelled", "late ASR"])(
    "only recovers after the final Qwen follow-up to a read-only inspection (%s)", async next => {
      const q = await qwenTurn();
      q.start();
      q.commit();
      if (next !== "late ASR") q.final();
      q.create();
      q.done(undefined, "completed", [{ type: "function_call", call_id: "read", name: "inspect_active_window" }]);
      expect(q.idle).toEqual([false]);
      expect(q.inspections).toEqual([true]);
      q.adapter.sendToolResponse([{ id: "read", name: "inspect_active_window", response: { status: "ok" } }]);
      q.create();
      if (next === "cancelled") q.adapter.cancelActiveToolCalls();
      q.done(undefined, "completed", next === "desktop" ?
        [{ type: "function_call", call_id: "go", name: "run_desktop_automation" }] : []);
      if (next === "late ASR") {
        q.final();
        expect(q.transcripts.at(-1)).toMatchObject({ completedWithoutTools: true });
      }
      expect(q.idle).toEqual([false, next === "spoken"]);
      expect(q.calls).toEqual(next === "desktop" ? ["read", "go"] : ["read"]);
      q.adapter.close();
    },
  );

  it("delivers a Qwen desktop request once and ignores its late result after barge-in and reconnect", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "synthetic",
      wsUrl: "wss://llm-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
      webSocketFactory: () => {
        const socket = new FakeRealtimeSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.emit("open");
          socket.serverEmit({ type: "session.created" });
          socket.serverEmit({ type: "session.updated" });
        });
        return socket;
      },
    });
    const calls: string[] = [];
    const cancelled: string[] = [];
    const audio: string[] = [];
    const connect = () => adapter.connect({
      callbacks: {
        onToolCall: (items) => calls.push(...items.map(item => item.id)),
        onToolCallCancellation: (ids) => cancelled.push(...ids),
        onAudio: (chunk) => audio.push(chunk),
      },
    });
    await connect();
    const first = sockets[0]!;
    const request = {
      call_id: "maps", name: "run_desktop_automation",
      arguments: JSON.stringify({ goal: "在地图输入框中输入上海" }),
    };
    const item = { type: "function_call", ...request };
    first.serverEmit({ type: "input_audio_buffer.speech_started" });
    first.serverEmit({ type: "response.created" });
    first.serverEmit({ type: "response.function_call_arguments.done", ...request });
    first.serverEmit({ type: "response.output_item.done", item });
    first.serverEmit({ type: "response.done", response: { output: [item] } });
    expect(calls).toEqual(["maps"]);

    first.serverEmit({ type: "input_audio_buffer.speech_started" });
    expect(cancelled).toEqual(["maps"]);
    const result = { id: "maps", name: request.name, response: { status: "ok" } };
    const sent = first.sentPayloads.length;
    adapter.sendToolResponse([result]);
    expect(first.sentPayloads).toHaveLength(sent);

    await connect();
    const second = sockets[1]!;
    const initial = second.sentPayloads.length;
    adapter.sendToolResponse([result]);
    expect(second.sentPayloads).toHaveLength(initial);
    first.serverEmit({ type: "response.audio.delta", delta: "old" });
    first.serverEmit({ type: "response.done", response: { output: [item] } });
    second.serverEmit({ type: "response.audio.delta", delta: "current" });
    expect(audio).toEqual(["current"]);
    expect(calls).toEqual(["maps"]);
    adapter.close();
  });

  it("waits for all parallel tool outputs before response.create, emits stabilizedText, and supports deferToolCancelOnSpeechStart", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const toolCalls: string[] = [];
    const cancelled: string[] = [];
    const transcripts: Array<{ text: string; final: boolean; stabilizedText?: string }> = [];
    let interrupted = 0;

    const adapter = new QwenOmniLiveAdapter({
      apiKey: "synthetic",
      wsUrl: "wss://llm-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
      deferToolCancelOnSpeechStart: true,
      webSocketFactory: () => {
        const socket = new FakeRealtimeSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.emit("open");
          socket.serverEmit({ type: "session.created" });
          socket.serverEmit({ type: "session.updated" });
        });
        return socket;
      },
    });

    await adapter.connect({
      callbacks: {
        onToolCall: (items) => toolCalls.push(...items.map((item) => item.id)),
        onToolCallCancellation: (ids) => cancelled.push(...ids),
        onInterrupted: () => { interrupted += 1; },
        onTranscript: (ev) => {
          if (ev.role === "user") {
            transcripts.push({
              text: ev.text,
              final: ev.final,
              ...(ev.stabilizedText ? { stabilizedText: ev.stabilizedText } : {}),
            });
          }
        },
      },
    });

    const ws = sockets[0]!;
    const callManage = {
      type: "function_call",
      call_id: "call_manage_1",
      name: "manage_task",
      arguments: JSON.stringify({ action: "activate", title: "Search weather" }),
    };
    const callCua = {
      type: "function_call",
      call_id: "call_cua_1",
      name: "run_desktop_automation",
      arguments: JSON.stringify({ goal: "在浏览器搜索天气" }),
    };

    ws.serverEmit({ type: "response.created" });
    ws.serverEmit({ type: "response.output_item.done", item: callManage });
    ws.serverEmit({ type: "response.output_item.done", item: callCua });
    ws.serverEmit({ type: "response.done", response: { output: [callManage, callCua] } });
    expect(toolCalls).toEqual(["call_manage_1", "call_cua_1"]);

    // Fast tool (`manage_task`) finishes first -> MUST NOT send premature response.create while `call_cua_1` is still running!
    const baselineLen = ws.sentPayloads.length;
    adapter.sendToolResponse([
      { id: "call_manage_1", name: "manage_task", response: { status: "ok" } },
    ]);
    expect(ws.sentPayloads.slice(baselineLen).map((p) => p.type)).toEqual([
      "conversation.item.create",
    ]);

    // User starts speaking continuation while `call_cua_1` is still running:
    // TTS interrupts immediately, stabilizedText is emitted, and `call_cua_1` is NOT cancelled prematurely.
    ws.serverEmit({ type: "input_audio_buffer.speech_started" });
    expect(interrupted).toBe(1);
    expect(cancelled).toEqual([]);

    ws.serverEmit({
      type: "conversation.item.input_audio_transcription.text",
      text: "然后再点一下",
      stash: "第一个结果",
    });
    expect(transcripts.at(-1)).toEqual({
      text: "然后再点一下第一个结果",
      final: false,
      stabilizedText: "然后再点一下",
    });

    // If `call_cua_1` finishes while user is mid-speech (`userSpeaking`), `function_call_output` is recorded
    // without colliding with an active user turn; server_vad `committed` then owns the next response!
    const beforeCuaOut = ws.sentPayloads.length;
    adapter.sendToolResponse([
      { id: "call_cua_1", name: "run_desktop_automation", response: { status: "ok" } },
    ]);
    expect(ws.sentPayloads.slice(beforeCuaOut).map((p) => p.type)).toEqual([
      "conversation.item.create",
    ]);
    ws.serverEmit({ type: "input_audio_buffer.speech_stopped" });
    ws.serverEmit({ type: "input_audio_buffer.committed" });
    ws.serverEmit({ type: "response.created" });
    ws.serverEmit({ type: "response.output_item.done", item: { ...callCua, call_id: "call_cua_2" } });
    ws.serverEmit({ type: "response.done", response: { output: [{ ...callCua, call_id: "call_cua_2" }] } });

    // Explicit voice abort cancels active tool calls on demand
    adapter.cancelActiveToolCalls();
    expect(cancelled).toEqual(["call_cua_2"]);

    // Retain frames received during responseInProgress, re-append on speech_started, and attach cached frame on sendText
    ws.serverEmit({ type: "response.created" });
    adapter.sendVideoFrame("frame_during_response_b64");
    ws.serverEmit({ type: "response.done", response: { output: [] } });

    const beforeStaticSpeech = ws.sentPayloads.length;
    ws.serverEmit({ type: "input_audio_buffer.speech_started" });
    expect(ws.sentPayloads.slice(beforeStaticSpeech)).toEqual([
      expect.objectContaining({
        type: "input_image_buffer.append",
        image: "frame_during_response_b64",
      }),
    ]);
    ws.serverEmit({ type: "input_audio_buffer.speech_stopped" });
    ws.serverEmit({ type: "input_audio_buffer.committed" });
    ws.serverEmit({ type: "response.created" });
    ws.serverEmit({ type: "response.done", response: { output: [] } });

    const beforeTypedWithFrame = ws.sentPayloads.length;
    adapter.sendText("看看现在屏幕上有什么");
    expect(ws.sentPayloads.slice(beforeTypedWithFrame).map((p) => p.type)).toEqual([
      "session.update",
      "input_audio_buffer.append",
      "input_image_buffer.append",
      "input_audio_buffer.commit",
      "conversation.item.create",
      "response.create",
      "session.update",
    ]);
    ws.serverEmit({ type: "input_audio_buffer.committed" });
    ws.serverEmit({ type: "response.created" });
    ws.serverEmit({ type: "response.done", response: { output: [] } });

    // Typing text while `speech_started` is active MUST commit under `server_vad` without
    // toggling `turn_detection: null` (which crashes DashScope with 1011 input-origin mismatch).
    ws.serverEmit({ type: "input_audio_buffer.speech_started" });
    const beforeTypedMidSpeech = ws.sentPayloads.length;
    adapter.sendText("换成打开B站搜影视飓风");
    expect(ws.sentPayloads.slice(beforeTypedMidSpeech).map((p) => p.type)).toEqual([
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
      "conversation.item.create",
      "response.create",
    ]);

    adapter.close();
  });

  it("serializes Qwen server_vad committed turns, cancels active responses on new text prompts, and suppresses active-response race errors", async () => {
    const sockets: FakeRealtimeSocket[] = [];
    const errors: Error[] = [];
    const cancelledToolIds: string[] = [];
    const adapter = new QwenOmniLiveAdapter({
      apiKey: "synthetic",
      wsUrl: "wss://llm-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime",
      deferToolCancelOnSpeechStart: true,
      webSocketFactory: () => {
        const socket = new FakeRealtimeSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.emit("open");
          socket.serverEmit({ type: "session.created" });
          socket.serverEmit({ type: "session.updated" });
        });
        return socket;
      },
    });
    await adapter.connect({
      callbacks: {
        onError: (err) => errors.push(err),
        onToolCallCancellation: (ids) => cancelledToolIds.push(...ids),
      },
    });
    const sock = sockets[0]!;

    // 1. server_vad input_audio_buffer.committed marks responseInProgress immediately (before response.created);
    //    a follow-up sendText MUST defer response.cancel until response.created arrives (avoiding
    //    DashScope's "Cannot cancel response before response.created"), then queue response.create.
    sock.serverEmit({ type: "input_audio_buffer.committed", item_id: "vad_1" });
    const beforeText = sock.sentPayloads.length;
    adapter.sendText("打开系统设置");
    expect(sock.sentPayloads.slice(beforeText).map((p) => p.type)).toEqual([
      "conversation.item.create",
    ]);

    sock.serverEmit({ type: "response.created" });
    expect(sock.sentPayloads.at(-1)?.type).toBe("response.cancel");

    sock.serverEmit({
      type: "response.done",
      response: {
        status: "cancelled",
        output: [{ type: "function_call", call_id: "stale_vad", name: "run_desktop_automation", arguments: "{}" }],
      },
    });
    expect(sock.sentPayloads.at(-1)?.type).toBe("response.create");

    // Once response.created has arrived, interrupting again sends response.cancel immediately.
    sock.serverEmit({ type: "response.created" });
    const beforeInterrupt = sock.sentPayloads.length;
    adapter.sendText("改成打开浏览器");
    expect(sock.sentPayloads.slice(beforeInterrupt).map((p) => p.type)).toEqual([
      "response.cancel",
      "conversation.item.create",
    ]);
    sock.serverEmit({ type: "response.done", response: { status: "cancelled" } });
    expect(sock.sentPayloads.at(-1)?.type).toBe("response.create");

    // 2. If an upstream race still returns "Conversation already has an active response",
    //    do NOT emit fatal onError; keep responseInProgress and flush response.create on response.done.
    sock.serverEmit({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Conversation already has an active response",
      },
    });
    expect(errors).toHaveLength(0);
    const beforeDone = sock.sentPayloads.length;
    sock.serverEmit({ type: "response.done", response: { status: "completed" } });
    expect(sock.sentPayloads.slice(beforeDone).map((p) => p.type)).toEqual([
      "response.create",
    ]);

    // 3. Benign cancel/frame-append/stale-tool races stay non-fatal and never re-issue
    //    a doomed `response.create` after a rejected `function_call_output`.
    for (const errPayload of [
      { message: "Cannot cancel response before response.created" },
      { code: "response_cancel_not_active", message: "Cancellation failed: no active response found" },
      { message: "Response request cancelled by new input" },
      { message: "Error append image before append audio." },
      { message: "Unknown function call id: call_expired" },
      {
        message:
          "Cannot create response after rejected function_call_output; submit valid input or retry for the current input",
      },
    ]) {
      sock.serverEmit({ type: "error", error: errPayload });
    }
    expect(errors).toHaveLength(0);

    // 4. When background speech commits a new turn while an earlier tool call is still executing
    //    (`deferToolCancelOnSpeechStart: true`), local execution is NOT cancelled, AND delayed
    //    `sendToolResponse` drops the Upstream-invalidated call_id instead of emitting a rejected
    //    `function_call_output` + `response.create`.
    sock.serverEmit({ type: "response.created" });
    sock.serverEmit({
      type: "response.done",
      response: {
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "call_cua_1",
            name: "run_desktop_automation",
            arguments: JSON.stringify({ goal: "搜新科大厦" }),
          },
        ],
      },
    });
    sock.serverEmit({ type: "input_audio_buffer.speech_started" });
    sock.serverEmit({ type: "input_audio_buffer.speech_stopped" });
    sock.serverEmit({ type: "input_audio_buffer.committed" });
    expect(cancelledToolIds).toHaveLength(0);
    sock.serverEmit({ type: "response.created" });
    sock.serverEmit({ type: "response.done", response: { status: "completed", output: [] } });

    const beforeLateToolResp = sock.sentPayloads.length;
    adapter.sendToolResponse([
      { id: "call_cua_1", name: "run_desktop_automation", response: { status: "ok" } },
    ]);
    expect(sock.sentPayloads.slice(beforeLateToolResp)).toHaveLength(0);
    expect(errors).toHaveLength(0);
    adapter.close();
  });

  it("drives multi-turn Gpt62SolCuaAdapter tool calls, prunes historical screenshots, and falls back if reasoning_effort is unsupported", async () => {
    expect(resolveOpenAiChatCompletionsUrl("https://www.yydsapi.uno")).toBe(
      "https://www.yydsapi.uno/v1/chat/completions",
    );
    expect(resolveOpenAiChatCompletionsUrl("https://www.yydsapi.uno/v1/")).toBe(
      "https://www.yydsapi.uno/v1/chat/completions",
    );

    const pruned = pruneHistoricalImages(
      [
        { role: "system", content: "sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "t1" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,1" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "t2" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,2" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "t3" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,3" } },
          ],
        },
      ],
      2,
    );
    expect(JSON.stringify(pruned)).toContain("[Earlier desktop screenshot omitted]");
    expect(JSON.stringify(pruned)).not.toContain("base64,1");
    expect(JSON.stringify(pruned)).toContain("base64,2");
    expect(JSON.stringify(pruned)).toContain("base64,3");

    const capturedBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const cua = new Gpt62SolCuaAdapter({
      apiKey: "test-yyds-key",
      baseUrl: "https://www.yydsapi.uno",
      modelName: "gpt-6.2-sol",
      fetchImpl: (async (_url, init) => {
        callIdx += 1;
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedBodies.push(parsed);

        if (callIdx === 1) {
          // Simulate relay rejecting reasoning_effort on first try -> verify automatic retry
          return new Response(
            JSON.stringify({
              error: { message: "Unsupported parameter: reasoning_effort" },
            }),
            { status: 400 },
          );
        }
        if (callIdx === 2) {
          return new Response(
            JSON.stringify({
              id: "resp_turn1",
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_click_1",
                        type: "function",
                        function: {
                          name: "click",
                          arguments: JSON.stringify({
                            x: 510,
                            y: 320,
                            intent: "Click Export button",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_turn2",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Export dialog opened.",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    let retries = 0;
    const t1 = await cua.nextTurn({
      onRetry: () => retries++,
      goal: "Open the Export dialog",
      screenshot: { dataBase64: "FRAME_1", mimeType: "image/jpeg" },
    });
    expect(capturedBodies).toHaveLength(2);
    expect(retries).toBe(1);
    expect(capturedBodies[0]?.reasoning_effort).toBe("low");
    expect(capturedBodies[1]?.reasoning_effort).toBeUndefined();
    expect(t1.calls).toEqual([
      {
        id: "call_click_1",
        name: "click",
        args: { x: 510, y: 320, intent: "Click Export button" },
      },
    ]);

    const t2 = await cua.nextTurn({
      previousInteractionId: t1.interactionId,
      functionResults: [
        {
          callId: "call_click_1",
          name: "click",
          result: { status: "ok" },
          screenshot: { dataBase64: "FRAME_2", mimeType: "image/jpeg" },
        },
      ],
    });
    expect(t2.calls).toEqual([]);
    expect(t2.outputText).toBe("Export dialog opened.");
  });

  it("auto-routes server providers to Aliyun + OpenAI/Qwen when keys are present, sends enable_thinking=false on Bailian, and short-circuits done=true single-step CUA", async () => {
    const onlyAliyunEnv: NodeJS.ProcessEnv = {
      ALIYUN_API_KEY: "sk-ws-test",
      ALIYUN_BASE_URL:
        "https://llm-pw47x8fn6gl7dphb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      ALIYUN_CUA_MODEL: "qwen3.6-flash",
    };
    expect(resolveCuaProvider(onlyAliyunEnv)).toMatchObject({
      provider: "aliyun",
      apiKey: "sk-ws-test",
      modelName: "qwen3.6-flash",
    });

    const autoAliyunEnv: NodeJS.ProcessEnv = {
      ALIYUN_API_KEY: "sk-ws-test",
      OPENAI_API_KEY: "sk-yyds-test",
    };
    expect(resolveLiveProvider(autoAliyunEnv)).toMatchObject({
      provider: "aliyun",
      apiKey: "sk-ws-test",
      modelName: "qwen3.8-omni-flash-realtime",
    });
    expect(resolveCuaProvider(autoAliyunEnv)).toMatchObject({
      provider: "openai",
      apiKey: "sk-yyds-test",
      modelName: "gpt-6.2-sol",
    });

    // Verify Bailian CUA sends enable_thinking: false and CuaRunner finishes in 1 LLM call when done: true!
    let llmCalls = 0;
    let capturedEnableThinking: unknown;
    const aliyunCua = new Gpt62SolCuaAdapter({
      apiKey: "sk-ws-test",
      baseUrl:
        "https://llm-pw47x8fn6gl7dphb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      modelName: "qwen3.6-flash",
      fetchImpl: (async (_url, init) => {
        llmCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedEnableThinking = body.enable_thinking;
        return new Response(
          JSON.stringify({
            id: "resp_qwen_1",
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call_fast_1",
                      type: "function",
                      function: {
                        name: "click",
                        arguments: JSON.stringify({
                          x: 500,
                          y: 500,
                          intent: "Click Settings button",
                          done: true,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1152,
      heightPx: 720,
      jpegBase64: "FRAME_1",
    });
    const runner = new CuaRunner({
      adapter: aliyunCua,
      fence,
      callbacks: {
        dispatchAndAwaitResult: async () => ({
          type: "command.result",
          commandId: "cmd_1",
          status: "ok",
        }),
        dispatchConfirmAndAwaitDecision: async () => "approved",
      },
    });
    const outcome = await runner.run({ goal: "Click Settings" });
    expect(capturedEnableThinking).toBe(false);
    expect(llmCalls).toBe(1);
    expect(outcome).toMatchObject({
      status: "ok",
      stepsExecuted: 1,
      summary: "已点击",
      receipt: { kind: "success", text: "已点击" },
    });

    expect(resolveLiveProvider({})).toMatchObject({
      provider: "gemini",
      apiKey: "",
      missingKeyMessage: "GEMINI_API_KEY environment variable is not set.",
    });
    expect(
      resolveLiveProvider({ SKYPILOT_LIVE_PROVIDER: "aliyun" }),
    ).toMatchObject({
      provider: "aliyun",
      apiKey: "",
      missingKeyMessage: "ALIYUN_API_KEY environment variable is not set.",
    });

    // Verify createGatewayServer spins up cleanly
    const handle = createGatewayServer({ port: 0 });
    const port = await handle.ready;
    expect(port).toBeGreaterThan(0);
    await handle.close();
  });

  it("singleClickReturnsWithoutExtraObservation", async () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({ frameId: 1, captureNtpMs: 100, displayGeneration: 1, widthPx: 1280, heightPx: 720,
      jpegBase64: "list", frontmostBundleId: "com.apple.Safari" });
    const requests: string[] = [];
    const actions: string[] = [];
    const adapter = new Gpt62SolCuaAdapter({ apiKey: "fixture", fetchImpl: async (_, init) => {
      requests.push(String(init!.body));
      return Response.json({ choices: [{ message: { tool_calls: [{ id: "one", type: "function", function: {
        name: "click", arguments: JSON.stringify({ x: 500, y: 250, intent: "打开 PR #957", done: true }),
      } }] } }] });
    } });
    const runner = new CuaRunner({ adapter, fence, execution: { visualOverlap: true }, callbacks: {
      dispatchAndAwaitResult: async ({ action }) => {
        actions.push(action.kind);
        return { type: "command.result", commandId: "row", status: "ok", actionCompletedAtNtpMs: 200 };
      },
      dispatchConfirmAndAwaitDecision: async () => "approved",
    } });
    const outcome = await runner.run({ goal: "打开 PR #957" });
    expect(requests).toHaveLength(1);
    expect(actions).toEqual(["click"]);
    expect(outcome).toMatchObject({ status: "ok", summary: "已点击", receipt: { kind: "info", text: "已点击" } });
    expect(JSON.stringify(outcome)).not.toMatch(/打开|957|Completed/);
  });

  it("supports Skydive-parity inspect_active_window in CUA loop, tracks AI cursor & confirmed commands in PromptMetadata, and flags unchanged frames", async () => {
    expect(
      OPENAI_CUA_TOOLS.some((t) => t.function.name === "inspect_active_window"),
    ).toBe(true);

    const frameA = "HEADER_" + "A".repeat(1200);
    const frameB = "HEADER_" + "A".repeat(600) + "B".repeat(600);
    expect(hasMeaningfulFrameChange(frameA, frameA)).toBe(false);
    expect(hasMeaningfulFrameChange(frameA, frameB)).toBe(true);

    const meta = formatSkydivePromptMetadata({
      frame: {
        frameId: 7,
        captureNtpMs: 2000,
        displayGeneration: 1,
        widthPx: 1152,
        heightPx: 720,
        jpegBase64: frameA,
      },
      cursorPosition: { x: 480, y: 62 },
      recentCommands: ["click(480, 62) — Focus URL bar [ok]"],
      visualChanged: false,
      sawStaleInterruption: true,
      initialAxSnapshot: 'TREE:\nAXWindow "Safari"\nThe focused UI element is AXTextField @(480,62)',
    });
    expect(meta).toContain("AI cursor position: (480, 62)");
    expect(meta).toContain("Visual change since previous frame: minimal/unchanged");
    expect(meta).toContain("Earlier commands may already have taken effect.");
    expect(meta).toContain("Confirmed commands:");
    expect(meta).toContain("Active Window Accessibility Snapshot:");

    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1152,
      heightPx: 720,
      jpegBase64: frameA,
    });

    const recordedPrompts: string[] = [];
    let turnIdx = 0;
    const cua = new Gpt62SolCuaAdapter({
      apiKey: "sk-ws-test",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      modelName: "qwen3.8-flash",
      fetchImpl: (async (_url, init) => {
        turnIdx += 1;
        const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
        recordedPrompts.push(JSON.stringify(body.messages));
        if (turnIdx === 1) {
          return new Response(
            JSON.stringify({
              id: "r1",
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "c_inspect",
                        type: "function",
                        function: {
                          name: "inspect_active_window",
                          arguments: JSON.stringify({ intent: "Read address bar coordinates" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: "r2",
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "c_type",
                      type: "function",
                      function: {
                        name: "type",
                        arguments: JSON.stringify({
                          x: 480,
                          y: 58,
                          text: "https://www.baidu.com",
                          clear_before_typing: true,
                          press_enter: true,
                          intent: "Navigate to Baidu",
                          done: true,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const dispatchedKinds: string[] = [];
    const runner = new CuaRunner({
      adapter: cua,
      fence,
      autoInspectOnStart: true,
      postActionFrameWaitMs: 20,
      callbacks: {
        dispatchAndAwaitResult: async ({ action }) => {
          dispatchedKinds.push(action.kind);
          if (action.kind === "inspect") {
            return {
              type: "command.result",
              commandId: "cmd_ax",
              status: "ok",
              axSnapshot:
                'TREE:\nAXWindow "Safari"\n  AXTextField "Address" [focused] @(480,58)',
            };
          }
          fence.recordFrame({
            frameId: 2,
            captureNtpMs: 1100,
            displayGeneration: 1,
            widthPx: 1152,
            heightPx: 720,
            jpegBase64: frameB,
          });
          return {
            type: "command.result",
            commandId: "cmd_type",
            status: "ok",
          };
        },
        dispatchConfirmAndAwaitDecision: async () => "approved",
      },
    });

    const res = await runner.run({ goal: "Open baidu.com in Safari" });
    expect(res.status).toBe("ok");
    expect(dispatchedKinds).toEqual(["inspect", "inspect", "type"]);
    expect(recordedPrompts[0]).toContain("@(480,58)");
    expect(recordedPrompts[1]).toContain("axSnapshot");
  });

  it("sends one vendor-specific non-thinking parameter on every turn", async () => {
    const sseReply = (toolCall: boolean) => {
      const choice = toolCall
        ? {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "click",
                    arguments: JSON.stringify({ x: 320, y: 240, intent: "Open item" }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          }
        : { index: 0, delta: { content: "Done." }, finish_reason: "stop" };
      return new Response(`data: ${JSON.stringify({ id: "sse_1", choices: [choice] })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const jsonReply = (toolCall: boolean) =>
      Response.json(
        toolCall
          ? {
              id: "json_1",
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "click",
                          arguments: JSON.stringify({ x: 320, y: 240, intent: "Open item" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : {
              id: "json_2",
              choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Done." } }],
            },
      );

    type WireExpectation = {
      label: string;
      options: NonNullable<ConstructorParameters<typeof Gpt62SolCuaAdapter>[0]>;
      useSse: boolean;
      assertBody: (body: Record<string, unknown>) => void;
    };

    const cases: WireExpectation[] = [
      ...[
        "https://api.deepseek.com",
        "https://api.deepseek.com/v1",
        "https://api.deepseek.com/chat/completions",
        "https://api.deepseek.com/v1/chat/completions",
      ].map((baseUrl, idx): WireExpectation => ({
        label: `deepseek ${baseUrl}`,
        options: {
          apiKey: "synthetic-ds",
          baseUrl,
          modelName: "deepseek-flash",
          thinkingOff: "deepseek",
          requireCompleteResponse: true,
        },
        useSse: idx % 2 === 0,
        assertBody(body) {
          expect(body.thinking).toEqual({ type: "disabled" });
          expect(Object.hasOwn(body, "reasoning_effort")).toBe(false);
          expect(Object.hasOwn(body, "enable_thinking")).toBe(false);
          expect(Object.hasOwn(body, "extra_body")).toBe(false);
        },
      })),
      ...["gpt-5.1", "gpt-5.2", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.5"].map(
        (modelName, idx): WireExpectation => ({
          label: `openai ${modelName}`,
          options: {
            apiKey: "synthetic-oa",
            baseUrl: idx % 2 === 0 ? "https://api.openai.com/v1" : "https://api.openai.com",
            modelName,
            thinkingOff: "openai",
            requireCompleteResponse: true,
          },
          useSse: idx % 2 === 0,
          assertBody(body) {
            expect(body.reasoning_effort).toBe("none");
            expect(Object.hasOwn(body, "thinking")).toBe(false);
            expect(Object.hasOwn(body, "enable_thinking")).toBe(false);
            expect(Object.hasOwn(body, "reasoning")).toBe(false);
            expect(Object.hasOwn(body, "extra_body")).toBe(false);
          },
        }),
      ),
      ...(["low", "medium", "high"] as const).map(
        (reasoningEffort, idx): WireExpectation => ({
          label: `compatible ${reasoningEffort}`,
          options: {
            apiKey: "synthetic-compat",
            baseUrl: "https://www.yydsapi.uno/v1",
            modelName: "gpt-6.2-sol",
            reasoningEffort,
            requireCompleteResponse: true,
          },
          useSse: idx % 2 === 0,
          assertBody(body) {
            expect(body.reasoning_effort).toBe(reasoningEffort);
            expect(Object.hasOwn(body, "thinking")).toBe(false);
            expect(Object.hasOwn(body, "enable_thinking")).toBe(false);
          },
        }),
      ),
      {
        label: "bailian disableThinking",
        options: {
          apiKey: "synthetic-aliyun",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          modelName: "qwen3.8-flash",
          reasoningEffort: "high",
          disableThinking: true,
          requireCompleteResponse: true,
        },
        useSse: true,
        assertBody(body) {
          expect(body.enable_thinking).toBe(false);
          expect(Object.hasOwn(body, "thinking")).toBe(false);
          expect(Object.hasOwn(body, "reasoning_effort")).toBe(false);
        },
      },
    ];

    for (const row of cases) {
      const bodies: Array<Record<string, unknown>> = [];
      const adapter = new Gpt62SolCuaAdapter({
        ...row.options,
        fetchImpl: (async (_url, init) => {
          const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bodies.push(parsed);
          const isFirstTurn = bodies.length === 1;
          return row.useSse ? sseReply(isFirstTurn) : jsonReply(isFirstTurn);
        }) as typeof fetch,
      });

      const first = await adapter.nextTurn({
        goal: `Verify ${row.label}`,
        screenshot: { dataBase64: "FRAME_A", mimeType: "image/jpeg" },
      });
      expect(first.calls).toHaveLength(1);
      const second = await adapter.nextTurn({
        previousInteractionId: first.interactionId,
        functionResults: [
          {
            callId: "call_1",
            name: "click",
            result: { status: "ok" },
            screenshot: { dataBase64: "FRAME_B", mimeType: "image/jpeg" },
          },
        ],
      });
      expect(second.outputText).toBe("Done.");
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect(body.model).toBe(row.options.modelName);
        expect(body.tool_choice).toBe("auto");
        expect(body.stream).toBe(true);
        expect(Array.isArray(body.tools) && body.tools.length).toBe(OPENAI_CUA_TOOLS.length);
        row.assertBody(body);
      }
    }

    const geminiBodies: Array<Record<string, unknown>> = [];
    const gemini = new Gemini4HydrogenCuaAdapter({
      modelName: "gemini-2.5-flash",
      client: {
        interactions: {
          async create(body: Record<string, unknown>) {
            geminiBodies.push(body);
            if (geminiBodies.length === 1) {
              return {
                id: "gem_1",
                status: "requires_action",
                steps: [{ type: "function_call", id: "g_call_1", name: "click_at", arguments: { x: 100, y: 200 } }],
              };
            }
            return { id: "gem_2", status: "completed", output_text: "Done.", steps: [] };
          },
        },
      } as never,
    });
    const gemTurn1 = await gemini.nextTurn({
      goal: "Verify Gemini Interactions",
      screenshot: { dataBase64: "FRAME_G1", mimeType: "image/jpeg" },
    });
    await gemini.nextTurn({
      previousInteractionId: gemTurn1.interactionId,
      functionResults: [{ callId: "g_call_1", name: "click_at", result: { status: "ok" } }],
    });
    expect(geminiBodies).toHaveLength(2);
    for (const body of geminiBodies) {
      expect(Object.hasOwn(body, "thinking")).toBe(false);
      expect(Object.hasOwn(body, "reasoning_effort")).toBe(false);
      expect(Object.hasOwn(body, "enable_thinking")).toBe(false);
    }
  });

  it("does not retry explicit off as provider default", async () => {
    for (const thinkingOff of ["openai", "deepseek"] as const) {
      const explicitBodies: Array<Record<string, unknown>> = [];
      let respondOk = false;
      const explicitOff = new Gpt62SolCuaAdapter({
        apiKey: "synthetic",
        baseUrl: thinkingOff === "openai" ? "https://api.openai.com/v1" : "https://api.deepseek.com/v1",
        modelName: thinkingOff === "openai" ? "gpt-5.4" : "deepseek-flash",
        thinkingOff,
        requireCompleteResponse: true,
        fetchImpl: (async (_url, init) => {
          explicitBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (!respondOk) {
            return Response.json(
              { error: { message: "Unsupported parameter: reasoning_effort" } },
              { status: 400 },
            );
          }
          return Response.json({
            id: "ok_after_400",
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          });
        }) as typeof fetch,
      });

      await expect(
        explicitOff.nextTurn({
          goal: "Should fail without stripping off",
          screenshot: { dataBase64: "FRAME", mimeType: "image/jpeg" },
        }),
      ).rejects.toThrow(/400/);
      expect(explicitBodies).toHaveLength(1);

      // Next call on same instance still sends the explicit non-thinking parameter (supportsReasoningEffort not mutated).
      respondOk = true;
      const okTurn = await explicitOff.nextTurn({
        goal: "Still sends explicit off",
        screenshot: { dataBase64: "FRAME", mimeType: "image/jpeg" },
      });
      expect(okTurn.outputText).toBe("OK");
      expect(explicitBodies).toHaveLength(2);
      if (thinkingOff === "openai") {
        expect(explicitBodies[0]?.reasoning_effort).toBe("none");
        expect(explicitBodies[1]?.reasoning_effort).toBe("none");
      } else {
        expect(explicitBodies[0]?.thinking).toEqual({ type: "disabled" });
        expect(explicitBodies[1]?.thinking).toEqual({ type: "disabled" });
      }
    }

    // Legacy low path still performs its single fallback retry and caches supportsReasoningEffort=false on turn 2.
    const legacyBodies: Array<Record<string, unknown>> = [];
    const legacyLow = new Gpt62SolCuaAdapter({
      apiKey: "synthetic",
      baseUrl: "https://www.yydsapi.uno/v1",
      modelName: "gpt-6.2-sol",
      reasoningEffort: "low",
      requireCompleteResponse: true,
      fetchImpl: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        legacyBodies.push(parsed);
        if (legacyBodies.length === 1) {
          return Response.json(
            { error: { message: "Unsupported parameter: reasoning_effort" } },
            { status: 400 },
          );
        }
        return Response.json({
          id: `ok_${legacyBodies.length}`,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        });
      }) as typeof fetch,
    });
    await legacyLow.nextTurn({ goal: "Turn 1", screenshot: { dataBase64: "F1", mimeType: "image/jpeg" } });
    expect(legacyBodies).toHaveLength(2);
    expect(legacyBodies[0]?.reasoning_effort).toBe("low");
    expect(Object.hasOwn(legacyBodies[1]!, "reasoning_effort")).toBe(false);
    await legacyLow.nextTurn({ goal: "Turn 2", screenshot: { dataBase64: "F2", mimeType: "image/jpeg" } });
    expect(legacyBodies).toHaveLength(3);
    expect(Object.hasOwn(legacyBodies[2]!, "reasoning_effort")).toBe(false);

    // 401, 403, abort, timeout, and truncated SSE stream never issue a second request or dispatch actions.
    for (const failureKind of ["401", "403", "abort", "timeout", "truncated"] as const) {
      let attempts = 0;
      let dispatched = 0;
      const controller = new AbortController();
      const adapter = new Gpt62SolCuaAdapter({
        apiKey: "synthetic",
        baseUrl: "https://api.openai.com/v1",
        modelName: "gpt-5.4",
        thinkingOff: "openai",
        requireCompleteResponse: true,
        fetchImpl: (async (_url, init) => {
          attempts += 1;
          if (failureKind === "401" || failureKind === "403") {
            return Response.json(
              { error: { message: "Auth error reasoning_effort" } },
              { status: Number(failureKind) },
            );
          }
          if (failureKind === "abort") {
            controller.abort();
            init?.signal?.throwIfAborted();
          }
          if (failureKind === "timeout") {
            const timeoutErr = new DOMException("The operation timed out.", "TimeoutError");
            throw timeoutErr;
          }
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"click","arguments":"{\\"x\\":100"}}]}}]}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }) as typeof fetch,
      });
      const fence = new CausalFrameFence();
      fence.recordFrame({
        frameId: 1,
        captureNtpMs: 100,
        displayGeneration: 1,
        widthPx: 800,
        heightPx: 600,
        jpegBase64: "FRAME",
      });
      const runner = new CuaRunner({
        adapter,
        fence,
        callbacks: {
          async dispatchAndAwaitResult() {
            dispatched += 1;
            return { type: "command.result", commandId: "c1", status: "ok" };
          },
          dispatchConfirmAndAwaitDecision: async () => "approved",
        },
      });
      const outcome = await runner.run({ goal: `Failure ${failureKind}`, signal: controller.signal });
      expect(outcome.status).not.toBe("ok");
      expect(attempts).toBe(1);
      expect(dispatched).toBe(0);
    }
  });

  it("shrinks static CUA instructions without dropping tool capabilities", async () => {
    const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const turn = {
      goal: "Synthetic verification",
      screenshot: { dataBase64: "AA==", mimeType: "image/jpeg" as const },
      abortSignal: new AbortController().signal,
    };
    const chatBodies: Array<Record<string, unknown>> = [];
    const adapter = new Gpt62SolCuaAdapter({
      apiKey: "stub",
      baseUrl: "https://example.invalid",
      modelName: "test",
      requireCompleteResponse: true,
      fetchImpl: (async (_url, opt) => {
        chatBodies.push(JSON.parse(String(opt?.body)) as Record<string, unknown>);
        if (chatBodies.length === 1) {
          return Response.json({
            id: "b_turn_1",
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call_b1",
                      type: "function",
                      function: { name: "click", arguments: JSON.stringify({ x: 400, y: 300, intent: "Select row" }) },
                    },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          id: "b_turn_2",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        });
      }) as typeof fetch,
    });
    const first = await adapter.nextTurn(turn);
    await adapter.nextTurn({
      previousInteractionId: first.interactionId,
      promptMetadata: "[Desktop State Metadata]\nAI cursor position: (400, 300)",
      functionResults: [
        {
          callId: "call_b1",
          name: "click",
          result: { status: "ok" },
          screenshot: { dataBase64: "BB==", mimeType: "image/jpeg" },
          reticle: { caption: "crop@(400,300)", dataBase64: "CC==" },
        },
      ],
    });

    let geminiBody: Record<string, unknown> | undefined;
    await new Gemini4HydrogenCuaAdapter({
      client: {
        interactions: {
          create: async (body: Record<string, unknown>) => {
            geminiBody = body;
            return { id: "test", status: "completed", output_text: "OK", steps: [] };
          },
        },
      } as never,
    }).nextTurn(turn);

    const chat = chatBodies[0]!;
    const manualTools = chat.tools as typeof OPENAI_CUA_TOOLS;
    const reuseTools = OPENAI_CUA_TOOLS.map((item) => item.function);
    const systemText = String((chat.messages as Array<{ content: string }>)[0]?.content ?? "");
    const geminiTools = (geminiBody?.tools ?? []) as unknown[];
    const geminiSystem = String(geminiBody?.system_instruction ?? "");

    // Static byte budgets (Section 7.1: >=8% tool shrink, system <= 2100, Gemini non-increasing & system unchanged)
    expect(manualTools).toHaveLength(25);
    expect(reuseTools).toHaveLength(25);
    expect(geminiTools).toHaveLength(13);
    expect(byteSize(manualTools)).toBeLessThanOrEqual(21113);
    expect(byteSize(reuseTools)).toBeLessThanOrEqual(20400);
    expect(Buffer.byteLength(systemText, "utf8")).toBeLessThanOrEqual(2100);
    expect(byteSize(geminiTools)).toBeLessThanOrEqual(11829);
    expect(Buffer.byteLength(geminiSystem, "utf8")).toBe(666);

    // Structural & semantic invariants across all 25 tools
    expect(reuseTools.map((t) => t.name)).toEqual([
      "click",
      "double_click",
      "triple_click",
      "right_click",
      "middle_click",
      "move",
      "drag",
      "scroll",
      "type",
      "hotkey",
      "wait",
      "open_application_or_url",
      "take_screenshot",
      "vfs_memory",
      "manage_task",
      "draw_screen_annotation",
      "show_glass_platter",
      "show_screen_label",
      "clear_screen_annotations",
      "canvas",
      "canvas_list",
      "inspect_active_window",
      "hold",
      "release",
      "angle",
    ]);

    for (const trimmedName of ["click", "double_click", "triple_click", "right_click", "middle_click", "move", "scroll"]) {
      const fn = reuseTools.find((t) => t.name === trimmedName)!;
      const props = fn.parameters.properties as Record<string, Record<string, unknown>>;
      expect(props.x).toEqual({ type: "integer" });
      expect(props.y).toEqual({ type: "integer" });
    }

    const dragProps = reuseTools.find((t) => t.name === "drag")!.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(dragProps.start_x?.description).toBe("Start X (0..1000).");
    expect(dragProps.end_y?.description).toBe("Destination Y (0..1000).");

    const inspectProps = reuseTools.find((t) => t.name === "inspect_active_window")!.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(inspectProps.x).toEqual({ type: "integer", minimum: 0, maximum: 1000 });
    expect(inspectProps.y).toEqual({ type: "integer", minimum: 0, maximum: 1000 });

    const typeFn = reuseTools.find((t) => t.name === "type")!;
    const typeProps = typeFn.parameters.properties as Record<string, Record<string, unknown>>;
    // Explicit key order check for streaming typing parser safety
    expect(Object.keys(typeProps)).toEqual([
      "x",
      "y",
      "clear_before_typing",
      "press_enter",
      "safety_decision",
      "intent",
      "text",
      "done",
    ]);
    expect(typeProps.x?.description).toContain("Optional X coordinate");
    expect(typeProps.y?.description).toContain("Optional Y coordinate");
    expect(typeProps.safety_decision?.description).toBe(
      "Use allow for safe typing. Specify safety and both boolean controls before text.",
    );

    const clickSafety = (reuseTools.find((t) => t.name === "click")!.parameters.properties as Record<
      string,
      Record<string, unknown>
    >).safety_decision as { properties: { decision: { enum: string[] } }; required: string[] };
    expect(clickSafety.properties.decision.enum).toEqual(["allow", "require_confirmation", "block"]);
    expect(clickSafety.required).toEqual(["decision"]);

    // Core semantic obligations in default system instruction
    for (const obligation of [
      "0..1000",
      "cyan tail dot",
      "[Desktop State Metadata]",
      "open_application_or_url",
      "inspect_active_window",
      "hotkey",
      "vfs_memory",
      "manage_task",
      "done=true",
      "require_confirmation",
      "clear_before_typing=false, press_enter=false, safety_decision={decision:'allow'}, intent, text",
      "password managers",
    ]) {
      expect(systemText).toContain(obligation);
    }

    // Turn 2 preserves followUpHeader, promptMetadata, tool result, screenshot, and reticle crop
    const turn2Messages = chatBodies[1]!.messages as Array<Record<string, unknown>>;
    expect(turn2Messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(JSON.stringify(turn2Messages.at(-1))).toContain("Latest macOS desktop screenshot");
    expect(JSON.stringify(turn2Messages.at(-1))).toContain("crop@(400,300)");

    // Caller-supplied systemInstruction remains untouched
    let customCaptured = "";
    await new Gpt62SolCuaAdapter({
      apiKey: "stub",
      baseUrl: "https://example.invalid",
      modelName: "test",
      systemInstruction: "CUSTOM_CALLER_SYSTEM_PROMPT",
      fetchImpl: (async (_url, opt) => {
        const parsed = JSON.parse(String(opt?.body)) as { messages: Array<{ content: string }> };
        customCaptured = parsed.messages[0]?.content ?? "";
        return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }] });
      }) as typeof fetch,
    }).nextTurn(turn);
    expect(customCaptured).toBe("CUSTOM_CALLER_SYSTEM_PROMPT");
  });
});

it("sends only current document progress and the same work tool on manual and Gemini requests", async () => {
  const requests: { tools: typeof OPENAI_CUA_TOOLS; messages: unknown[] }[] = [];
  const manual = new Gpt62SolCuaAdapter({
    apiKey: "demo", fetchImpl: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { tool_calls: [{
        id: "entry", function: { name: "work_step", arguments: '{"op":"source","location":"intro"}' },
      }] } }] });
    },
  });
  const first = { goal: "Build an action list", workContext: "inspect minutes", promptMetadata: "window-A" };
  const turn = await manual.nextTurn(first);
  expect(turn.calls[0]?.name).toBe("work_step");
  const next = {
    previousInteractionId: turn.interactionId, workContext: "owner: Lin", promptMetadata: "window-B",
    functionResults: [{ callId: "entry", name: "work_step", result: { status: "ok" } }],
  };
  await manual.nextTurn(next);
  await manual.nextTurn({ goal: "Click" });
  const workTool = requests[0]!.tools.find(t => t.function.name === "work_step")?.function;
  expect(workTool?.parameters.properties).toHaveProperty("selectedIds");
  expect(workTool?.description).toContain("Command+N");
  expect(workTool?.description).toContain("no placeholders");
  expect(workTool?.description).toContain("visibleEnd");
  expect(requests[0]!.tools.some(t => ["vfs_memory", "manage_task"].includes(t.function.name))).toBe(false);
  expect(JSON.stringify(requests[0]!.messages)).toContain("inspect minutes");
  expect(JSON.stringify(requests[0]!.messages)).not.toContain("optional x and y");
  expect(JSON.stringify(requests[2]!.messages)).toContain("optional x and y");
  expect(JSON.stringify(requests[1]!.messages)).not.toContain("inspect minutes");
  expect(JSON.stringify(requests[1]!.messages)).toContain("owner: Lin");
  expect(JSON.stringify(requests[1]!.messages)).toContain("window-B");
  expect(requests[2]!.tools).toEqual(OPENAI_CUA_TOOLS);
  expect(JSON.stringify(requests[2])).not.toContain("work_step");

  const attempts: { tools: { name?: string }[]; input: unknown }[] = [];
  const gemini = new Gemini4HydrogenCuaAdapter({ client: { interactions: {
    async create(body: typeof attempts[number]) {
      attempts.push(body);
      if (attempts.length === 1) throw new Error("Invalid environment");
      return { id: "item", steps: [] };
    },
  } } as never });
  await gemini.nextTurn(first);
  await gemini.nextTurn({ ...next, previousInteractionId: "item" });
  expect(attempts).toHaveLength(3);
  for (const [i, body] of attempts.entries()) {
    expect(body.tools.find(tool => tool.name === "work_step")).toEqual({ type: "function", ...workTool });
    expect(body.tools.some(t => t.name === "manage_task")).toBe(false);
    expect(JSON.stringify(body.input)).toContain(i < 2 ? first.workContext : next.workContext);
    expect(JSON.stringify(body.input)).toContain(i < 2 ? first.promptMetadata : next.promptMetadata);
  }
});

it("offers the same goal verification tool only for tracked desktop goals on both execution routes", async () => {
  const manualTools: (typeof OPENAI_CUA_TOOLS)[] = [];
  const nativeTools: { name?: string }[][] = [];
  const manual = new Gpt62SolCuaAdapter({ apiKey: "demo", fetchImpl: async (_, init) => {
    manualTools.push(JSON.parse(String(init?.body)).tools);
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  } });
  const native = new Gemini4HydrogenCuaAdapter({ client: { interactions: {
    async create(body: { tools: { name?: string }[] }) {
      nativeTools.push(body.tools);
      return { id: "item", steps: [] };
    },
  } } as never });
  for (const adapter of [manual, native]) {
    await adapter.nextTurn({ goal: "Find the title then show the index", verifyGoal: true });
    await adapter.nextTurn({ goal: "click the first result" });
  }
  for (const adapter of [manual, native]) await adapter.nextTurn({ goal: "transfer data", workContext: "document" });
  expect(manualTools[1]!.find(t => t.function.name === "wait")?.function.parameters).toMatchObject({
    required: ["milliseconds", "intent"],
  });
  expect(nativeTools[1]!.find(t => t.name === "wait")).toBeUndefined();
  for (const index of [0, 2]) {
    const tools = manualTools[index]!;
    const wait = tools.filter(t => t.function.name === "wait");
    expect(wait).toHaveLength(1);
    expect(wait[0]!.function.parameters).toMatchObject({ properties: {
      milliseconds: { type: "integer" }, until: { required: ["expected", "region", "next"] },
    } });
    expect(nativeTools[index]!.filter(t => t.name === "wait")).toEqual([{ type: "function", ...wait[0]!.function }]);
  }
  const definition = manualTools[0]!.find(t => t.function.name === "goal_step")?.function;
  expect(definition?.parameters).toBeDefined();
  expect(nativeTools[0]!.find(t => t.name === "goal_step")).toEqual({ type: "function", ...definition });
  expect(JSON.stringify([manualTools[1], nativeTools[1]])).not.toContain("goal_step");
});

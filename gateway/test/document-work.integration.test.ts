import { describe, expect, it } from "vitest";
import { CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DesktopTaskProgress } from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import type { DesktopAction } from "../src/protocol.js";

const goal = "打开会议记录，新建一份文档，写入两条行动项";
const first = "林青周三前交初稿。";
const second = "许宁复核，日期未定。";
const notes = "决议 A：林青负责初稿，周三截止。决议 B：许宁复核，尚未定日期。";
const unrelated = "原有周报";
const open = { id: "open", name: "double_click", args: { x: 200, y: 300 } };
const create = { id: "create", name: "hotkey", args: { keys: ["Command", "N"] } };
const write = (text: string) => ({ id: "write", name: "type", args: { text, press_enter: false } });

function desktop(dropWrites = false) {
  const fence = new CausalFrameFence();
  const progress: DesktopTaskProgress = { goal };
  const requests: CuaTurnRequest[] = [];
  const actions: DesktopAction[] = [];
  const documents = { home: "", source: notes, A: "", B: unrelated };
  let tab: keyof typeof documents = "home";
  let frameId = 0;
  let script: CuaFunctionCall[] = [];
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 1, freshFrameTimeoutMs: 50,
    adapter: {
      modelName: "script",
      async nextTurn(request) {
        requests.push(request);
        const call = script.shift();
        return { interactionId: String(requests.length), calls: call ? [call] : [], outputText: call ? undefined : "完成" };
      },
    },
    callbacks: {
      async dispatchAndAwaitResult({ action }) {
        actions.push(action);
        const result = { type: "command.result", status: "ok", commandId: String(actions.length) } as const;
        if (action.kind === "inspect") return {
          ...result, axSnapshot: 'TREE:\nAXWindow "Editor"',
          axControls: { frameId, displayGeneration: 1, activeDisplayId: 1,
            bundleId: "demo.editor", lineageId: "one-window", controls: [] },
        };
        if (action.kind === "double_click") tab = "source";
        if (action.kind === "hotkey" && action.keys.includes("N")) tab = "A";
        if (action.kind === "type" && !dropWrites) documents[tab] += action.text;
        capture();
        return result;
      },
      async dispatchConfirmAndAwaitDecision() { throw new Error("Unexpected confirmation"); },
    },
  });
  function capture() {
    const frame = {
      frameId: ++frameId, captureNtpMs: frameId * 50, displayGeneration: 1, activeDisplayId: 1,
      frontmostBundleId: "demo.editor", widthPx: 1440, heightPx: 900,
      jpegBase64: Buffer.from(tab + "/" + documents[tab]).toString("base64"),
    };
    fence.recordFrame(frame);
    runner.notifyFrameRecorded(frame);
  }
  capture();
  return {
    progress, requests, actions, documents,
    switchTab() { tab = "B"; capture(); },
    run(plan: CuaFunctionCall[], maxSteps?: number) {
      script = [...plan];
      return runner.run({ goal, progress, maxSteps });
    },
  };
}

// Legacy action-level success is not document delivery. Compare these gaps with the work-mode path.
describe("document delivery baseline without a work context", () => {
  it("observes a completed action after only opening the source", async () => {
    const d = desktop();
    const result = await d.run([open]);
    expect(d.requests.at(-1)?.functionResults?.[0]?.screenshot?.dataBase64)
      .toBe(Buffer.from("source/" + notes).toString("base64"));
    expect(d.actions.filter(a => a.kind !== "inspect")).toMatchObject([{ kind: "double_click" }]);
    expect(d.documents.A).toBe("");
    expect(result.status).toBe("ok");
    expect(d.progress.completed).toBe(true);
  });

  it("distinguishes a successful keyboard receipt from actual text", async () => {
    const d = desktop(true);
    const result = await d.run([open, create, write(first + second)]);
    expect(d.actions.filter(a => a.kind === "type")).toMatchObject([{ text: first + second }]);
    expect(d.documents.A).toBe("");
    expect(result.status).toBe("ok");
    expect(d.progress.completed).toBe(true);
  });

  it("observes where a resumed write goes after a tab change in the same window", async () => {
    const d = desktop();
    const pause = await d.run([open, create, write(first)], 3);
    expect(pause.receipt?.kind).toBe("paused");
    d.switchTab();
    const resumed = await d.run([write(second)]);
    expect(resumed.status).toBe("ok");
    expect(d.documents.A).toBe(first);
    expect(d.documents.B).toBe(unrelated + second);
  });

  it("resumes in the original tab without duplicating or changing unrelated text", async () => {
    const d = desktop();
    await d.run([open, create, write(first)], 3);
    const result = await d.run([write(second)]);
    expect(result.status).toBe("ok");
    expect(d.documents).toEqual({ home: "", source: notes, A: first + second, B: unrelated });
  });
});

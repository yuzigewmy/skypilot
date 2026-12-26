import { describe, expect, it } from "vitest";
import { CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DesktopTaskProgress } from "../src/cua-runner.js";
import { createDocumentWork } from "../src/document-work.js";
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

function desktop(dropWrites = false, afterOpen?: () => void) {
  const fence = new CausalFrameFence();
  const progress: DesktopTaskProgress = { goal };
  const requests: CuaTurnRequest[] = [];
  const actions: DesktopAction[] = [];
  const documents = { home: "", source: notes, A: "", B: unrelated };
  let tab: keyof typeof documents = "home";
  let frameId = 0;
  let script: (CuaFunctionCall | CuaFunctionCall[])[] = [];
  let whileThinking: (() => void) | undefined;
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 1, freshFrameTimeoutMs: 50,
    adapter: {
      modelName: "script",
      async nextTurn(request) {
        requests.push(request);
        whileThinking?.();
        whileThinking = undefined;
        const call = script.shift();
        return { interactionId: String(requests.length), calls: call ? [call].flat() : [], outputText: call ? undefined : "完成" };
      },
    },
    callbacks: {
      async dispatchAndAwaitResult({ action, documentCheck }) {
        actions.push(action);
        const result = { type: "command.result", status: "ok", commandId: String(actions.length) } as const;
        if (action.kind === "inspect" && action.localOnly && documentCheck) {
          return { ...result, document: { ref: tab, bodyFocused: tab === "A" || tab === "B", empty: !documents[tab] } };
        }
        if (action.kind === "inspect") return {
          ...result, axSnapshot: 'TREE:\nAXWindow "Editor"',
          axControls: { frameId, displayGeneration: 1, activeDisplayId: 1,
            bundleId: "demo.editor", lineageId: "one-window", controls: [] },
        };
        if (action.kind === "double_click") {
          tab = "source";
          afterOpen?.();
        }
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
    onRequest(fn: () => void) { whileThinking = fn; },
    switchTab() { tab = "B"; capture(); },
    run(plan: (CuaFunctionCall | CuaFunctionCall[])[], maxSteps?: number) {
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

const step = (args: Record<string, unknown>) => ({ id: String(args.op), name: "work_step", args });
const materials = step({ op: "source", location: "会议记录", items: ["A", "B"], pageComplete: true, endEvidence: "全文结束" });
const deliverable = { source: "会议记录", destination: "新的行动清单" };

it("retains the current source facts, pairs local results and never counts them as desktop edits", async () => {
  const d = desktop();
  d.progress.work = createDocumentWork(deliverable);
  const result = await d.run([open, [materials, step({ op: "read", item: "A", location: "决议", facts: "周三前交稿" })]]);
  const last = d.requests.at(-1)!;
  expect(last.workContext).toContain("周三前交稿");
  expect(last.workContext).toContain(goal);
  expect(last.workContext).not.toContain("commandId");
  expect(last.functionResults?.map(f => f.callId)).toEqual(["source", "read"]);
  expect(d.progress.work.source.ref).toBe("source");
  expect(result.stepsExecuted).toBe(1);
});

it("keeps the original tool set and skips document probes without a deliverable", async () => {
  const d = desktop();
  await d.run([open]);
  expect(d.requests.every(r => r.workContext === undefined)).toBe(true);
  expect(d.actions.some(a => a.kind === "inspect" && a.localOnly)).toBe(false);
});

it("starts the next item with the goal and a fresh frame, without orphaned tool results or the old draft", async () => {
  const work = createDocumentWork(deliverable);
  work.current = { item: "A", location: "P1", facts: "时间", draft: "第一项旧稿", offset: 0 };
  const d = desktop(false, () => {
    work.verified.push({ item: "A", location: "P1", evidence: "native" });
    work.current = undefined;
  });
  d.progress.work = work;
  await d.run([open]);
  expect(d.requests[0]?.workContext).toContain("第一项旧稿");
  const next = d.requests[1]!;
  expect(next.goal).toBe(goal);
  expect(next.screenshot?.dataBase64).toBe(Buffer.from("source/" + notes).toString("base64"));
  expect(next.previousInteractionId).toBeUndefined();
  expect(next.functionResults).toBeUndefined();
  expect(next.workContext).not.toContain("第一项旧稿");
  expect(JSON.parse(next.workContext!).verified).toEqual(["A"]);
});

it("replans instead of applying a provisional selection when speech finishes during model inference", async () => {
  const d = desktop();
  const work = d.progress.work = createDocumentWork(deliverable);
  work.awaitingInput = true;
  d.onRequest(() => {
    d.progress.goal = "只提取会议决议 B";
    delete work.awaitingInput;
  });
  await d.run([step({ op: "source", location: "记录", selectedIds: ["A"] })]);
  expect(work.scope.selectedIds).toBeUndefined();
  expect(d.requests[1]?.workContext).toContain(d.progress.goal);
  expect(d.requests[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
});

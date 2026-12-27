import type { DesktopAction } from "./protocol.js";
import type { DesktopTaskProgress } from "./cua-runner.js";

export const reviewInterval = 12;
export const activeTimeBudget = 10 * 60_000;

type Decision = { action: "finish" | "continue" | "inspect" } |
  { action: "pause"; reason: "step_limit" | "stalled" | "uncertain" | "active_time" | "document_check" };

export function decideContinuation(state: {
  complete: boolean; round: number; limit: number; advanced: boolean; stalls: number;
  inspecting: boolean; holding?: boolean; pending: boolean; documentPending: boolean; inspectWrite: boolean; inspectGoal: boolean; timeSpent: number;
}): Decision {
  if (state.complete) return { action: "finish" };
  const exhausted = state.round >= state.limit || state.timeSpent >= activeTimeBudget;
  if (exhausted || state.stalls >= 3 || state.inspecting && !state.advanced) {
    if (!exhausted && state.stalls === 3 && !state.inspecting && state.inspectGoal && !state.documentPending) return { action: "inspect" };
    if (state.pending) return { action: "pause", reason: "uncertain" };
    if (state.documentPending) return { action: "pause", reason: "document_check" };
    if (state.round >= state.limit) return { action: "pause", reason: "step_limit" };
    if (state.timeSpent >= activeTimeBudget) return { action: "pause", reason: "active_time" };
    return { action: "pause", reason: "stalled" };
  }
  if (state.round % reviewInterval === 0 && !state.holding) {
    if (state.documentPending) return state.inspectWrite ? { action: "inspect" } : { action: "pause", reason: "document_check" };
    if (!state.advanced) return { action: "inspect" };
  }
  return { action: "continue" };
}

// Keep identities, not screenshots or the steps the model intends to perform.
export function recordProgress(task: DesktopTaskProgress, returnedRef?: string, recheckedRef?: string): number {
  const seen = task.facts ??= new Set<string>();
  const work = task.work;
  if (work) {
    const { source, destination, scope, current, verified } = work;
    if (source.ref) {
      seen.add("source:" + source.ref);
      for (const item of scope.items) seen.add("item:" + source.ref + ":" + item);
      for (const page of scope.pages) seen.add("page:" + source.ref + ":" + page);
      if (current) seen.add("read:" + source.ref + ":" + current.item + ":" + current.offset);
    }
    if (destination.ref) {
      seen.add("target:" + destination.ref);
      const write = "write:" + destination.ref + ":";
      for (const item of verified) seen.add(write + item.item);
      if ((returnedRef || recheckedRef) && !work.pending && !work.awaitingInput && !scope.reselect) {
        const needed = current && !current.missing && !current.revise ? destination : source;
        const item = current?.item ?? (scope.selectedIds ?? scope.items).find(id => !seen.has(write + id));
        if (item && returnedRef === needed.ref) seen.add("return:" + returnedRef + ":" + item);
        if (needed === destination && recheckedRef === destination.ref) seen.add("recheck:" + recheckedRef + ":" + item);
      }
    }
  }
  if (task.verifiedItems) for (const id of task.verifiedItems) seen.add("selected:" + id);
  return seen.size;
}

// The expected result is a short UI fact, never permission to repeat a command.
export function expectedResult(action: DesktopAction, intent = "", expected?: unknown): string | undefined {
  if (typeof expected === "string" && expected.trim()) return expected.trim();
  if (action.kind === "type" && action.pressEnter) return action.text;
  if (action.kind !== "click" && action.kind !== "drag" && action.kind !== "hotkey") return;
  const commit = intent.match(/^(?:点击|点按|按下|确认|执行|完成|立即|最终|这一步|[“「"\s])*(发送|提交|支付|删除|覆盖|发布|落子|走子)|\b(send|submit|pay|delete|overwrite|publish|commit move)\b/iu);
  return commit?.[1] ?? commit?.[2];
}

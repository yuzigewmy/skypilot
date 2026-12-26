import { z } from "zod";
import type { TaskReceipt } from "./cua-runner.js";

type Evidence = "native" | "visual" | "partial";
type Item = { item: string; location: string };
type Reading = Item & { facts: string; missing?: string; draft?: string };

export interface DocumentWork {
  awaitingInput?: boolean;
  source: { description: string; ref?: string; location?: string };
  destination: { description: string; ref?: string; tail?: string };
  scope: { items: string[]; selectedIds?: string[]; pages: number[]; pageCount?: number; endEvidence?: string };
  current?: Reading & { offset: number; evidence?: Evidence };
  pending?: { commandId: string; frameId?: number } & (
    { kind: "create"; beforeRef: string } | { kind: "write"; text: string; mismatch?: boolean }
  );
  verified: (Item & { evidence: Evidence })[];
}

const label = z.string().trim().min(1);
export const WorkStepSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("source"), location: label, items: z.array(label).optional(), selectedIds: z.array(label).optional(),
    page: z.number().int().positive().optional(), pageCount: z.number().int().positive().optional(),
    pageComplete: z.boolean().optional(), endEvidence: label.optional(),
  }),
  z.object({ op: z.literal("create") }),
  z.object({
    op: z.literal("read"), item: label, location: label, facts: label, missing: z.string().optional(),
    draft: z.string().optional(),
  }),
  z.object({
    op: z.literal("observe"), blank: z.boolean().optional(), item: label.optional(),
    visibleText: z.string().optional(), visibleStart: z.string().optional(), visibleEnd: z.string().optional(),
  }),
]);
export type WorkStep = z.infer<typeof WorkStepSchema>;

// Supplied by the runner from the actual document and the post-action frame, never by the model.
export interface WorkObservation {
  ref: string;
  commandId?: string;
  bodyFocused?: boolean;
  empty?: boolean;
  writeMatch?: "full" | "prefix" | "mismatch";
  prefixLength?: number;
  changed?: boolean;
}

export function createDocumentWork({ source, destination }: { source: string; destination: string }): DocumentWork {
  return { source: { description: source }, destination: { description: destination },
    scope: { items: [], pages: [] }, verified: [] };
}

function remaining(work: DocumentWork): string | undefined {
  return (work.scope.selectedIds ?? work.scope.items).find(id => !work.verified.some(v => v.item === id));
}

export function recordWorkStep(work: DocumentWork, step: WorkStep, observation: WorkObservation): void {
  const { scope, source, destination, current } = work;
  const { ref, commandId } = observation;
  if (step.op === "observe") {
    verifyDocumentAction(work, observation, step);
    return;
  }
  if (work.pending) return;
  if (step.op === "create") {
    if (source.ref && !destination.ref && commandId) work.pending = { kind: "create", commandId, beforeRef: ref };
    return;
  }
  if (!ref || (source.ref && source.ref !== ref)) return;
  if (step.op === "source") {
    source.ref = ref;
    source.location = step.location;
    scope.items = [...new Set([...scope.items, ...step.items ?? []])];
    if (step.selectedIds?.length) scope.selectedIds ??= step.selectedIds;
    const page = step.page ?? 1;
    const pageCount = Math.max(page, step.pageCount ?? 0);
    if (pageCount > (scope.pageCount ?? 0)) {
      scope.pageCount = pageCount;
      scope.endEvidence = undefined;
    }
    if (step.pageComplete && !scope.pages.includes(page)) scope.pages.push(page);
    if (step.endEvidence && page === scope.pageCount) scope.endEvidence = step.endEvidence;
    return;
  }
  if (!source.ref || (current && (current.item !== step.item || current.offset > 0))) return;
  if (!scope.items.includes(step.item)) scope.items.push(step.item);
  if (remaining(work) !== step.item) return;
  source.location = step.location;
  work.current = {
    item: step.item, location: step.location, offset: 0, missing: step.missing, draft: step.draft,
    facts: current ? current.facts + "\n" + step.facts : step.facts,
  };
}

// Keep navigation available. Only the checked type action may edit the body.
export function documentShortcut(keys: string[], creating: boolean): boolean {
  const chord = keys.join("+").toLowerCase().replace(/command|meta|⌘/g, "cmd").replace("control", "ctrl");
  if (creating) return chord === "cmd+n";
  return /^(?:escape|esc|(?:arrow)?(?:up|down|left|right)|pageup|pagedown|home|end|(?:cmd|ctrl)\+(?:shift\+)?(?:tab|\x60)|cmd\+(?:o|up|down|left|right)|switchapp|nextwindow)$/.test(chord);
}

export function canWriteDocument(work: DocumentWork, text: string, target: WorkObservation): boolean {
  const { current, destination } = work;
  return !!current && !current.missing && !work.pending && !!text && !!destination.ref &&
    target.ref === destination.ref && target.bodyFocused === true &&
    (current.draft === undefined || current.draft.startsWith(text, current.offset) &&
      (current.offset + text.length === current.draft.length || text.endsWith("\n")));
}

export function verifyDocumentAction(
  work: DocumentWork, observation: WorkObservation, visible?: Extract<WorkStep, { op: "observe" }>,
): void {
  const { pending, current, destination } = work;
  const { ref, commandId, bodyFocused, writeMatch, prefixLength, changed } = observation;
  if (!pending || pending.commandId !== commandId || !ref) return;
  if (pending.kind === "create") {
    const blank = observation.empty ?? (changed && visible?.blank);
    if (blank && bodyFocused && ref !== pending.beforeRef && ref !== work.source.ref) {
      destination.ref = ref;
      work.pending = undefined;
    }
    return;
  }
  if (!current || destination.ref !== ref) return;
  const { text } = pending;
  if (writeMatch === "mismatch") pending.mismatch = true;
  let evidence: Evidence = "native";
  if (writeMatch === "prefix") {
    if (!prefixLength || prefixLength >= text.length || !bodyFocused) return;
    current.draft ??= text;
  } else if (!writeMatch && !pending.mismatch && changed && bodyFocused && !observation.empty && visible?.item === current.item) {
    if (visible.visibleText === text) evidence = "visual";
    else if (!visible.visibleText && visible.visibleStart && visible.visibleEnd &&
      text.startsWith(visible.visibleStart) && text.endsWith(visible.visibleEnd)) evidence = "partial";
    else return;
  } else if (writeMatch !== "full") return;

  const written = writeMatch === "prefix" ? text.slice(0, prefixLength) : text;
  current.offset += written.length;
  if (!current.evidence || current.evidence === "native" || evidence === "partial") current.evidence = evidence;
  destination.tail = written.slice(-32);
  work.pending = undefined;
  if (current.draft && current.offset < current.draft.length) return;
  work.verified.push({ item: current.item, location: current.location, evidence: current.evidence });
  work.current = undefined;
}

export function nextWorkStep(work: DocumentWork): string {
  const { pending, source, destination, scope, current } = work;
  if (pending?.kind === "create") return "请先核对新建的空白文档";
  if (pending) return "请先核对刚输入的段落，不要重复写入";
  if (!source.ref) return "尚未确认来源";
  if (!destination.ref) return "尚未建立目标文档";
  if (current?.missing) return `请补读${current.location}，缺少${current.missing}`;
  if (current) return `继续写入${current.item}`;
  const next = remaining(work);
  if (next) return `请读取${next}`;
  if (!scope.selectedIds) {
    for (let page = 1; page <= (scope.pageCount ?? 0); page++) {
      if (!scope.pages.includes(page)) return `请补读第 ${page} 页`;
    }
    if (!scope.endEvidence) return "请确认来源是否已读完";
  }
  return work.verified.length ? "" : "尚未找到需要写入的条目";
}

export function workReceipt(work: DocumentWork): TaskReceipt {
  const next = nextWorkStep(work);
  const count = work.verified.length;
  if (next) return { kind: "paused", text: count ? `已核对 ${count} 项。${next}` : next };
  if (work.verified.some(v => v.evidence === "partial")) {
    return { kind: "info", text: `共 ${count} 项，部分内容仅核对首尾，未逐字核验` };
  }
  return { kind: "success", text: `已将 ${count} 项写入新文档，未保存` };
}

export function workContext(work: DocumentWork, goal: string, observed?: WorkObservation, openedApp?: string): string {
  const { source, destination, scope, current, pending, verified } = work;
  const ref = observed?.ref;
  return JSON.stringify({
    goal, openedApp, source: source.description, location: source.location, destination: destination.description,
    created: !!destination.ref, tail: destination.tail, scope, current,
    verified: verified.map(v => v.item), pending: pending?.kind,
    active: !ref ? "unknown" : ref === source.ref ? "source" : ref === destination.ref ? "destination" : "other",
    bodyFocused: observed?.bodyFocused, empty: observed?.empty,
    next: work.awaitingInput ? "等待完整用户指令，仅查看" : nextWorkStep(work) || "已完成",
  });
}

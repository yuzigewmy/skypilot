import { z } from "zod";
import type { TaskReceipt } from "./cua-runner.js";
import { requestedScope } from "./goal-progress.js";
import { classifyTaskRefinement } from "./instant-router.js";

type Evidence = "native" | "visual" | "partial";
type Item = { item: string; location: string };
type Reading = Item & { facts: string; missing?: string; draft?: string };

export interface DocumentWork {
  awaitingInput?: boolean;
  source: { description: string; ref?: string; bundleId?: string; location?: string };
  destination: { description: string; ref?: string; bundleId?: string; tail?: string;
    lastWrite?: { commandId: string; prefix?: { item: string; text: string; length: number } }; recheck?: boolean };
  scope: { reselect?: string; format?: string[]; items: string[]; selectedIds?: string[]; pages: number[]; pageCount?: number; endEvidence?: string };
  current?: Reading & { offset: number; revise?: boolean; evidence?: Evidence };
  pending?: { commandId: string; frameId?: number } & (
    { kind: "create"; beforeRef: string; revision?: number } | { kind: "write"; text: string; mismatch?: boolean }
  );
  verified: (Item & { evidence: Evidence })[];
}

const label = z.string().trim().min(1);
const pageFields = {
  page: z.number().int().positive().optional(), pageCount: z.number().int().positive().optional(),
  pageComplete: z.boolean().optional(), endEvidence: label.optional(),
};
export const WorkStepSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("source"), location: label, items: z.array(label).optional(), selectedIds: z.array(label).optional(),
    ...pageFields,
  }),
  z.object({ op: z.literal("create") }),
  z.object({
    op: z.literal("read"), item: label, location: label, facts: label, missing: z.string().optional(),
    draft: z.string().optional(), ...pageFields,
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
  bundleId?: string;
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

// Only a user interjection may replace an established selection.
export function reviseDocumentWork(work: DocumentWork, text: string): boolean {
  const change = classifyTaskRefinement(text);
  if (!change) return false;
  if (change === "scope") work.scope.reselect = text;
  else work.scope.format = /^(?:再加上|also include )/i.test(text)
    ? [...new Set([...work.scope.format ?? [], text])] : [text];
  if (work.current) {
    if (work.current.offset || work.pending?.kind === "write") {
      if (change === "format") work.current.revise = true;
    } else if (change === "scope") work.current = undefined;
    else work.current.draft = undefined;
  }
  return true;
}

function remaining(work: DocumentWork): string[] {
  const verified = new Set(work.verified.map(v => v.item));
  return (work.scope.selectedIds ?? work.scope.items).filter(id => !verified.has(id));
}

function matchesSelection({ scope, verified, current }: DocumentWork, ids: string[]): boolean {
  if (!scope.reselect) return !scope.selectedIds && !verified.length && !current?.offset;
  const request = requestedScope(scope.reselect);
  if (!request) return true;
  const known = scope.selectedIds && scope.selectedIds.length > scope.items.length ? scope.selectedIds : scope.items;
  const expected = request.last ? known.slice(-request.total) : request.first ? known.slice(0, request.total)
    : request.numbers.map(n => known[n - 1]);
  return ids.length === request.total && new Set(ids).size === request.total &&
    ids.every((id, i) => expected[i] ? id === expected[i] : !verified.some(v => v.item === id));
}

function withoutItemBreak(work: DocumentWork, text: string): string {
  return work.verified.length && !work.current?.offset ? text.replace(/^\n+/, "") : text;
}

function visualText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

function recordPage(scope: DocumentWork["scope"], step: Extract<WorkStep, { op: "source" | "read" }>, lastItem?: boolean) {
  const page = step.page ?? (step.op === "source" ? 1 : undefined);
  if (step.op === "read" && step.pageCount && step.pageCount < Math.max(page ?? 0, scope.pageCount ?? 0)) return;
  const pageCount = Math.max(page ?? 0, step.pageCount ?? 0);
  if (pageCount > (scope.pageCount ?? 0)) {
    scope.pageCount = pageCount;
    scope.endEvidence = undefined;
  }
  if (!page) return;
  if (step.pageComplete && !scope.pages.includes(page)) scope.pages.push(page);
  if (step.endEvidence && page === scope.pageCount && (step.op === "source" || lastItem && step.pageComplete)) {
    scope.endEvidence = step.endEvidence;
  }
}

export function recordWorkStep(work: DocumentWork, step: WorkStep, observation: WorkObservation): void {
  const { scope, source, destination, current } = work;
  const { ref, commandId } = observation;
  if (destination.recheck && ref !== source.ref) {
    const tail = destination.tail && visualText(destination.tail);
    if (step.op === "observe" && ref === destination.ref && observation.bodyFocused &&
        (tail ? step.visibleEnd && visualText(step.visibleEnd).slice(-32) === tail : step.blank && observation.empty !== false)) {
      destination.recheck = false;
    }
    return;
  }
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
    source.bundleId = observation.bundleId;
    source.location = step.location;
    scope.items = [...new Set([...scope.items, ...step.items ?? []])];
    if (step.selectedIds?.length && matchesSelection(work, step.selectedIds)) {
      if (current && !step.selectedIds.includes(current.item)) work.current = undefined;
      scope.selectedIds = step.selectedIds;
      delete scope.reselect;
    }
    recordPage(scope, step);
    return;
  }
  if (scope.reselect || !source.ref || (current && current.item !== step.item)) return;
  if (current?.offset) {
    if (current.revise && !step.missing && current.draft && step.draft && step.draft.length > current.offset &&
        step.draft.startsWith(current.draft.slice(0, current.offset))) {
      current.draft = step.draft;
      delete current.revise;
    }
    return;
  }
  const known = scope.items.includes(step.item);
  if (!known) scope.items.push(step.item);
  const remainingItems = remaining(work);
  if (remainingItems[0] !== step.item) return;
  if (known && !scope.selectedIds && source.bundleId === observation.bundleId && !step.missing && (!current || current.missing)) {
    recordPage(scope, step, remainingItems.length === 1);
  }
  source.location = step.location;
  work.current = {
    item: step.item, location: step.location, offset: 0, missing: step.missing, draft: step.draft,
    facts: current ? current.facts + "\n" + step.facts : step.facts,
  };
}

function documentChord(keys: string[]): string {
  return keys.join("+").toLowerCase().replace(/command|meta|⌘/g, "cmd").replace("control", "ctrl");
}

export function documentWindowShortcut(keys: string[]): boolean {
  return /^(?:(?:cmd|ctrl)\+(?:shift\+)?(?:tab|\x60)|cmd\+o|switchapp|nextwindow)$/.test(documentChord(keys));
}

// Keep navigation available. Only the checked type action may edit the body.
export function documentShortcut(keys: string[], creating: boolean): boolean {
  const chord = documentChord(keys);
  if (creating) return chord === "cmd+n";
  return documentWindowShortcut(keys) || /^(?:escape|esc|(?:arrow)?(?:up|down|left|right)|pageup|pagedown|home|end|cmd\+(?:up|down|left|right))$/.test(chord);
}

export function canWriteDocument(work: DocumentWork, text: string, target: WorkObservation): boolean {
  const { current, destination } = work;
  return !!current && !work.scope.reselect && !current.revise && !current.missing && !work.pending && !!text && !!destination.ref &&
    !destination.recheck && target.ref === destination.ref && target.bodyFocused === true &&
    (current.draft === undefined || !current.offset && withoutItemBreak(work, text) === current.draft ||
      current.draft.startsWith(text, current.offset) &&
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
      destination.bundleId = observation.bundleId;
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
    if (!current.draft || withoutItemBreak(work, text) === current.draft) current.draft = text;
  } else if (!writeMatch && !pending.mismatch && changed && bodyFocused && !observation.empty && visible?.item === current.item) {
    const expected = visualText(text);
    const end = visible.visibleEnd && visualText(visible.visibleEnd);
    const actual = visible.visibleText && visualText(visible.visibleText);
    if (actual && (actual === expected || actual === withoutItemBreak(work, expected))) evidence = "visual";
    else if (!visible.visibleText && visible.visibleStart && end &&
      (text.startsWith(visible.visibleStart) || withoutItemBreak(work, text).startsWith(visible.visibleStart)) && expected.endsWith(end)) evidence = "partial";
    else return;
  } else if (writeMatch !== "full") return;

  recordWrite(work, commandId, text, evidence, prefixLength);
}

function recordWrite(work: DocumentWork, commandId: string, text: string, evidence: Evidence, prefixLength?: number, previous = 0) {
  const { destination } = work;
  const current = work.current!;
  const written = text.slice(0, prefixLength);
  destination.tail = (evidence === "native" ? written : withoutItemBreak(work, visualText(written))).slice(-32);
  current.offset += written.length - previous;
  if (!current.evidence || current.evidence === "native" || evidence === "partial") current.evidence = evidence;
  destination.lastWrite = { commandId, ...(prefixLength && { prefix: { item: current.item, text, length: prefixLength } }) };
  work.pending = undefined;
  if (current.draft && current.offset < current.draft.length) return;
  work.verified.push({ item: current.item, location: current.location, evidence: current.evidence });
  work.current = undefined;
}

// A delayed insertion can advance the same command while the user has control.
export function recheckDocumentWrite(work: DocumentWork, observation: WorkObservation): boolean {
  const { destination, current } = work;
  const { writeMatch, prefixLength } = observation;
  const { commandId, prefix } = destination.lastWrite!;
  if (observation.ref !== destination.ref || observation.empty || writeMatch === "mismatch") return false;
  destination.recheck = !writeMatch;
  if (!writeMatch) return true;
  if (!prefix) return writeMatch === "full";
  const end = writeMatch === "full" ? prefix.text.length : prefixLength;
  if (!end || end < prefix.length) return false;
  if (end === prefix.length) return true;
  if (!observation.bodyFocused || current?.item !== prefix.item ||
      !current.draft?.startsWith(prefix.text.slice(prefix.length, end), current.offset)) return false;
  recordWrite(work, commandId, prefix.text, "native", prefixLength, prefix.length);
  return true;
}

export function nextWorkStep(work: DocumentWork): string {
  const { pending, source, destination, scope, current } = work;
  if (pending?.kind === "create") return "请先核对新建的空白文档";
  if (pending) return "请先核对刚输入的段落，不要重复写入";
  if (destination.recheck) return destination.tail ? "请切回目标文档核对上一段末尾" : "请确认目标文档仍为空白";
  if (!source.ref) return "尚未确认来源";
  if (scope.reselect) return "请按最新要求重新确认资料范围";
  if (!destination.ref) return "尚未建立目标文档";
  if (current?.revise) return "请保留已写内容，按新要求重新拟定本项草稿";
  if (current?.missing) return `请补读${current.location}，缺少${current.missing}`;
  if (current) return `继续写入${current.item}`;
  const [next] = remaining(work);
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
  if (next) {
    const pending = work.scope.reselect ? [] : remaining(work);
    const left = pending.length > 1 || pending.length && work.pending ? `待核对 ${pending.join("、")}。` : "";
    return { kind: "paused", text: (count ? `已核对 ${count} 项。` : "") + left + next };
  }
  if (work.verified.some(v => v.evidence === "partial")) {
    return { kind: "info", text: `共 ${count} 项，部分内容仅核对首尾，未逐字核验` };
  }
  return { kind: "success", text: `已将 ${count} 项写入新文档，未保存`, commandId: work.destination.lastWrite?.commandId };
}

function activeDocument(work: DocumentWork, ref?: string) {
  return !ref ? "unknown" : ref === work.source.ref ? "source" : ref === work.destination.ref ? "destination" : "other";
}

export function documentProgress(work: DocumentWork, observed?: WorkObservation) {
  const { pending, destination, current } = work;
  const stage = work.awaitingInput ? "document.await_input"
    : pending ? pending.kind === "create" ? "document.verify_create" : "document.verify_write"
    : destination.recheck ? "document.recheck"
    : !work.source.ref || work.scope.reselect ? "document.source"
    : !destination.ref ? "document.create"
    : current && !current.missing && !current.revise ? "document.write"
    : nextWorkStep(work) ? "document.read" : "document.complete";
  return { stage, step: work.verified.length, target: activeDocument(work, observed?.ref),
    bodyFocused: observed?.bodyFocused, status: observed?.writeMatch };
}

export function workContext(work: DocumentWork, goal: string, observed?: WorkObservation, openedApp?: string): string {
  const { source, destination, scope, current, pending, verified } = work;
  const { stage, target: active } = documentProgress(work, observed);
  const switchTo = active === "destination" && source.ref && (stage === "document.read" || stage === "document.source")
    ? "来源文档" : active === "source" && stage === "document.write" ? "已创建的目标文档" : undefined;
  const spacing = "保留实际空格和符号，不要把汉字与数字或字母之间的自动排版间距抄成空格。看不清则暂停。";
  const next = work.awaitingInput ? "等待完整用户指令，仅查看"
    : destination.recheck && destination.tail
      ? "确认正文无选区且光标在文末后，直接用 observe 的 visibleEnd 完整抄录上次新增内容（较长时至少抄录最后 32 字）。" + spacing
    : pending?.kind === "write" && active === "destination" && !pending.mismatch && !observed?.writeMatch
      ? "用 observe 的 visibleText 逐字抄录刚输入的段落，不要重复写入。" + spacing
    : nextWorkStep(work) || "已完成";
  return JSON.stringify({
    goal, openedApp, source: source.description, location: source.location, destination: destination.description,
    created: !!destination.ref, scope, current,
    verified: verified.map(v => v.item), pending: pending?.kind,
    active, bodyFocused: observed?.bodyFocused, empty: observed?.empty,
    append: stage === "document.write" && active === "destination" && observed?.bodyFocused && verified.length && current?.offset === 0
      ? { rule: "按用户最新要求将分隔符写入 type.text，不能只写在 intent 里。若每项一行且光标在上行末，按例加换行。已在新行则不加，禁止单独按回车。",
          example: { text: "\n本项正文" } } : undefined,
    next: switchTo ? `先通过界面切回${switchTo}。work_step 不会切换界面。确认新画面后，${next}` : next,
  });
}

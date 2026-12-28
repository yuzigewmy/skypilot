import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesktopTaskProgress } from "../src/cua-runner.js";
import { identifyChecklist, projectCheckpoint, decideResume } from "../src/task-checkpoint.js";
import { createDocumentWork } from "../src/document-work.js";
import { TaskCheckpointStore, executeManageTaskToolCall, executeVfsMemoryToolCall } from "../src/task-store.js";

describe("task checkpoints", () => {
  let dir: string;
  let dbPath: string;
  let store: TaskCheckpointStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "skypilot-checkpoint-"));
    dbPath = path.join(dir, "tasks.sqlite");
  });
  afterEach(() => {
    store?.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });

  it("readLegacyTasks adds progress without replacing task history, VFS, routines or preferences", () => {
    const old = new DatabaseSync(dbPath);
    old.exec(
      "CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL," +
      "status TEXT NOT NULL CHECK(status IN ('active','paused','dismissed','finished')),summary TEXT," +
      "created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL);" +
      "CREATE TABLE history_entries (id INTEGER PRIMARY KEY,task_id INTEGER,action TEXT,from_status TEXT," +
      "to_status TEXT,title TEXT,summary TEXT,created_at_ms INTEGER);" +
      "CREATE TABLE routines (name TEXT PRIMARY KEY, steps TEXT NOT NULL);" +
      "CREATE TABLE note_files (task_id INTEGER,path TEXT,contents TEXT,touched INTEGER,updated_at_ms INTEGER,PRIMARY KEY(task_id,path));" +
      "INSERT INTO tasks VALUES(7,'旧任务','active',NULL,10,20);" +
      "INSERT INTO history_entries VALUES(1,7,'activate',NULL,'active','旧任务',NULL,10);" +
      "INSERT INTO note_files VALUES(7,'steps.md','原有笔记',1,10),(0,'preferences.md','使用简体中文',1,10);"
    );
    const routine = [{ bundleId: "local.example", role: "AXButton", title: "打开" }];
    old.prepare("INSERT INTO routines VALUES(?,?)").run("常用", JSON.stringify(routine));
    const schema = old.prepare("SELECT sql FROM sqlite_master WHERE name='tasks'").get();
    old.close();

    store = new TaskCheckpointStore({ dbPath });
    expect(store.getActiveTask()).toMatchObject({ id: 7, title: "旧任务" });
    expect(store.listHistoryEntries(7)).toMatchObject([{ action: "activate" }]);
    expect(store.read("task7/steps.md").contents).toBe("原有笔记");
    expect(store.read("preferences.md").contents).toBe("使用简体中文");
    expect(store.getRoutine("常用")).toEqual(routine);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const columns = reader.prepare("PRAGMA table_info(task_progress)").all().map(row => row.name);
    const after = reader.prepare("SELECT sql FROM sqlite_master WHERE name='tasks'").get();
    reader.close();
    expect(after).toEqual(schema);
    expect(columns).toEqual(["task_id", "revision", "payload"]);
    expect(store.readCheckpoint(7)).toBeNull();
  });

  it("checkpointPrivacy projects codes and counts and leaves the VFS and memory generation alone", () => {
    store = new TaskCheckpointStore({ dbPath });
    const secret = "private-sentinel-987654";
    const work = createDocumentWork({ source: secret, destination: secret });
    work.scope.items = [secret, "second"];
    work.scope.endEvidence = secret;
    work.verified = [{ item: secret, location: secret, evidence: "native" }];
    work.current = { item: secret, location: secret, facts: secret, draft: secret, offset: 10 };
    work.destination.ref = secret;
    const first = store.startTask(projectCheckpoint({
      goal: "抄写「" + secret + "」，不要发送，不保存", requests: 4, stepLimit: 10, activeMs: 420, work,
      verifiedItems: new Set([secret]), target: { bundleId: secret, displayGeneration: 1, lineageId: secret },
      currentStep: secret, lastCommand: secret, lastVerified: secret,
      pendingEffect: { commandId: secret, frameId: 22, recipient: secret, submission: { kind: "发送", text: secret } },
    }, "edit"));
    const generation = store.getGeneration();
    const saved = { ...first, revision: 2, pending: { effect: "write" as const, object: "item:2" } };
    store.saveCheckpoint(saved);
    expect(store.getGeneration()).toBe(generation);
    expect(store.readCheckpoint(first.taskId)).toEqual(saved);
    expect(saved).toMatchObject({ goal: { operation: "document", restrictions: ["no_submit", "no_save"], total: 2 },
      verified: ["item:1"], next: "item:2", budget: { rounds: 4, activeMs: 420, limit: 10 } });
    expect(decideResume(saved, "reselect")).toBe("seek_target");
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const rows = reader.prepare("SELECT * FROM task_progress").all();
    reader.close();
    expect(JSON.stringify([rows, store.listTasks(), store.listHistoryEntries(), store.getDiagnosticSnapshot(),
      store.buildBootstrapMemoryContext()])).not.toContain(secret);
    expect(store.search({ query: "sentinel" })).toEqual([]);
    expect(store.list().map(f => f.path)).toEqual(["preferences.md"]);
    expect(store.buildBootstrapMemoryContext()).not.toContain("item:2");
    store.close();
    store = new TaskCheckpointStore({ dbPath });
    expect(store.readCheckpoint(first.taskId)).toEqual(saved);
  });

  it("does not turn a narrowed or ambiguous list into permission to select the first rows", () => {
    const task: DesktopTaskProgress = { goal: "勾选前三项", target: { bundleId: "demo", displayGeneration: 1 } };
    const snapshot = 'TREE:\nAXWindow "列表"\nAXCheckBox "A" value="1" @(1,2)\nAXCheckBox "B" value="0" @(1,3)\nAXCheckBox "C" value="0" @(1,4)';
    task.checklist = identifyChecklist(task, snapshot, false)!;
    expect(task.checklist.keys).toHaveLength(3);
    expect(identifyChecklist(task, snapshot.replace('"B"', '"A"'), false)).toBeUndefined();
    expect(identifyChecklist(task, snapshot.replace("@(1,3)", "@(1,4)"), false)).toBeUndefined();
    task.verifiedItems = new Set(task.checklist.selected);
    task.scope = { instruction: "只要第二和第三项", keys: task.checklist.keys.slice(1), total: 2 };
    const saved = projectCheckpoint(task, "other");
    expect(saved.verified).toEqual([]);
    expect(saved.goal).toMatchObject({ total: 2, scope: "reselect" });
  });

  it("keepUnfinished preserves active and paused work, transitive queue dependencies and shared notes on reopen", () => {
    store = new TaskCheckpointStore({ dbPath });
    const work = projectCheckpoint({ goal: "整理一批文件" }, "organize");
    const done = store.startTask(work);
    store.write("notes.md", "completedmarker");
    store.transitionTask({ action: "finish", taskId: done.taskId }, { ...done, revision: 2 });
    const dismissed = store.manageTask({ action: "activate", title: "旧任务" }).task.id;
    store.write("notes.md", "dismissedmarker");
    store.manageTask({ action: "dismiss" });
    const first = store.startTask(work);
    store.write("notes.md", "dependencymarker");
    store.transitionTask({ action: "finish", taskId: first.taskId }, { ...first, revision: 2 });
    const second = store.createQueuedTask("第二项", { ...work, afterTaskId: first.taskId });
    store.manageTask({ action: "finish", taskId: second });
    const queued = store.createQueuedTask("第三项", { ...work, afterTaskId: second, queueOrder: 1 });
    const paused = store.startTask(work);
    store.write("notes.md", "pausedmarker");
    const active = store.startTask(work);
    store.write("notes.md", "activemarker");
    store.write("preferences.md", "sharedmarker");
    const history = store.listHistoryEntries().filter(entry => ![done.taskId, dismissed].includes(entry.taskId));
    const before = store.getGeneration();
    expect(store.clearCompletedHistory()).toBe(2);
    expect(store.clearCompletedHistory()).toBe(0);
    expect(store.getGeneration()).toBe(before + 1);
    store.close();
    store = new TaskCheckpointStore({ dbPath });
    expect(store.getTask(done.taskId)).toBeNull();
    expect(store.readCheckpoint(done.taskId)).toBeNull();
    expect(store.getTask(dismissed)).toBeNull();
    expect(store.listHistoryEntries()).toEqual(history);
    expect(store.getActiveTask()?.id).toBe(active.taskId);
    expect(store.readCheckpoint(active.taskId)).toEqual(active);
    expect(store.readCheckpoint(paused.taskId)).toEqual(paused);
    expect(store.readCheckpoint(queued)).toMatchObject({ afterTaskId: second, queueOrder: 1 });
    for (const marker of ["completedmarker", "dismissedmarker"]) {
      expect(store.search({ query: marker })).toEqual([]);
      expect(store.buildBootstrapMemoryContext()).not.toContain(marker);
    }
    expect(store.read("task" + first.taskId + "/notes.md").contents).toBe("dependencymarker");
    expect(store.read("task" + paused.taskId + "/notes.md").contents).toBe("pausedmarker");
    expect(store.read("notes.md").contents).toBe("activemarker");
    expect(store.read("preferences.md").contents).toBe("sharedmarker");
    store.manageTask({ action: "dismiss", taskId: queued });
    expect(store.clearCompletedHistory()).toBe(3);
    expect(store.search({ query: "dependencymarker" })).toEqual([]);
    expect(store.listTasks().map(task => task.id).sort()).toEqual([paused.taskId, active.taskId]);
  });

  it("keepUnfinished rolls back history, search and task deletion together", () => {
    store = new TaskCheckpointStore({ dbPath });
    const task = store.startTask(projectCheckpoint({ goal: "勾选前三项" }, "other"));
    store.write("notes.md", "atomicmarker");
    store.manageTask({ action: "finish" });
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TRIGGER busy BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'busy'); END");
    db.close();
    const before = store.getGeneration();
    expect(() => store.clearCompletedHistory()).toThrow("busy");
    expect(store.getGeneration()).toBe(before);
    expect(store.readCheckpoint(task.taskId)).toEqual(task);
    expect(store.listHistoryEntries(task.taskId)).toHaveLength(2);
    expect(store.search({ query: "atomicmarker" })).toHaveLength(1);
  });

  it("queues a dependent without activating it, changing the current run or adding its history", () => {
    store = new TaskCheckpointStore({ dbPath });
    const first = store.startTask(projectCheckpoint({ goal: "整理一批文件" }, "organize"));
    const history = store.listHistoryEntries();
    const generation = store.getGeneration();
    const work = { ...projectCheckpoint({ goal: "导出表格" }, "edit"), afterTaskId: first.taskId, queueOrder: 1 };
    const second = store.createQueuedTask("导出文件", work);
    expect(store.getActiveTask()?.id).toBe(first.taskId);
    expect(store.readCheckpoint(first.taskId)).toEqual(first);
    expect(store.getTask(second)?.status).toBe("paused");
    expect(store.readCheckpoint(second)).toEqual({ ...work, taskId: second });
    expect(store.listHistoryEntries()).toEqual(history);
    expect(store.getGeneration()).toBe(generation);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TRIGGER reject_next BEFORE INSERT ON task_progress BEGIN SELECT RAISE(ABORT, 'full'); END");
    expect(() => store.createQueuedTask("导出文件", work)).toThrow("full");
    db.exec("DROP TRIGGER reject_next");
    db.close();
    expect(store.listTasks()).toHaveLength(2);
    store.transitionTask({ action: "finish", taskId: first.taskId }, { ...first, revision: 2 });
    store.transitionTask({ action: "activate", taskId: second }, { ...work, taskId: second, revision: 2 });
    expect(store.listHistoryEntries(second).map(e => e.action)).toEqual(["activate"]);
  });

  it("taskMemoryScope binds implicit and explicit VFS operations, patches, search and management to the active ID", () => {
    store = new TaskCheckpointStore({ dbPath });
    const a = store.startTask(projectCheckpoint({ goal: "整理文件" }, "organize"));
    const access = (id: number | null, action: string, args = {}) => executeVfsMemoryToolCall(store, { action, ...args }, id);
    access(a.taskId, "write", { path: "notes.md", contents: "alpha 哨兵" });
    access(a.taskId, "write", { path: "preferences.md", contents: "shared 哨兵" });
    access(a.taskId, "write", { path: "memory.md", contents: "public 哨兵" });
    const b = store.startTask(projectCheckpoint({ goal: "整理文件" }, "organize"));
    access(b.taskId, "write", { path: "notes.md", contents: "beta 哨兵" });
    const other = "task" + a.taskId + "/notes.md";
    expect(JSON.stringify(access(b.taskId, "list"))).not.toContain(other);
    expect(JSON.stringify(access(null, "list"))).not.toContain("notes.md");
    expect(JSON.stringify(access(b.taskId, "search", { query: "alpha" }))).not.toContain("alpha");
    expect((access(b.taskId, "search", { query: "哨兵" }).matches as object[])).toHaveLength(3);
    expect((access(null, "search", { query: "哨兵" }).matches as object[])).toHaveLength(2);
    expect(access(b.taskId, "read", { path: "notes.md" }).contents).toContain("beta");
    expect(access(b.taskId, "read", { path: "preferences.md" }).contents).toContain("shared");
    expect(() => access(b.taskId, "list", { task_id: a.taskId })).toThrow();
    for (const action of ["read", "write", "append"]) {
      expect(() => access(b.taskId, action, { path: other, contents: "bad" })).toThrow();
      expect(() => access(a.taskId, action, { path: "notes.md", contents: "stale" })).toThrow();
    }
    expect(() => access(b.taskId, "patch", { patch: "*** Begin Patch\n*** Add File: b.md\n+test\n*** Delete File: " +
      other + "\n*** End Patch" })).toThrow();
    expect(() => store.read("b.md")).toThrow();
    for (const action of ["activate", "finish", "pause", "dismiss"]) {
      expect(() => executeManageTaskToolCall(store, { action, task_id: a.taskId }, b.taskId)).toThrow();
      expect(() => executeManageTaskToolCall(store, { action }, a.taskId)).toThrow();
    }
    expect(() => executeManageTaskToolCall(store, { action: "finish" }, b.taskId)).toThrow();
    expect(store.getActiveTask()?.id).toBe(b.taskId);
    expect(store.read(other).contents).toBe("alpha 哨兵");
    expect(store.buildBootstrapMemoryContext(b.taskId)).toContain("beta");
    expect(store.buildBootstrapMemoryContext(null)).not.toContain("beta");
  });

  it("rolls back progress, activation, history and generation together on a failed save or stale revision", () => {
    store = new TaskCheckpointStore({ dbPath });
    const initial = projectCheckpoint({ goal: "整理 8 项" }, "organize");
    const first = store.startTask(initial);
    const id = first.taskId;
    const writer = new DatabaseSync(dbPath);
    writer.exec("CREATE TRIGGER reject_progress BEFORE INSERT ON task_progress BEGIN SELECT RAISE(ABORT, 'full'); END");
    const generation = store.getGeneration();
    expect(() => store.startTask(initial)).toThrow("full");
    expect(() => store.transitionTask({ action: "finish", taskId: id }, { ...first, revision: 2 })).toThrow("full");
    writer.exec("DROP TRIGGER reject_progress");
    expect(store.listTasks()).toHaveLength(1);
    expect(store.getActiveTask()?.id).toBe(id);
    expect(store.listHistoryEntries()).toHaveLength(1);
    expect(store.getGeneration()).toBe(generation);
    store.saveCheckpoint({ ...first, revision: 2 });
    expect(() => store.transitionTask({ action: "finish", taskId: id }, { ...first, revision: 2 })).toThrow(/revision/);
    expect(store.getActiveTask()?.id).toBe(id);
    expect(store.listHistoryEntries()).toHaveLength(1);
    store.transitionTask({ action: "pause", taskId: id }, { ...first, revision: 3 });
    expect(store.getGeneration()).toBe(generation + 1);
    expect(store.getTask(id)?.status).toBe("paused");
    expect(store.listHistoryEntries(id).map(e => e.action)).toEqual(["activate", "pause"]);
    expect(store.readCheckpoint(id)?.revision).toBe(3);
    writer.exec("PRAGMA foreign_keys=ON");
    writer.prepare("DELETE FROM tasks WHERE id=?").run(id);
    writer.close();
    expect(store.readCheckpoint(id)).toBeNull();
  });
});

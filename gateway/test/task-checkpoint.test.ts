import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesktopTaskProgress } from "../src/cua-runner.js";
import { identifyChecklist, projectCheckpoint, decideResume } from "../src/task-checkpoint.js";
import { createDocumentWork } from "../src/document-work.js";
import { TaskCheckpointStore } from "../src/task-store.js";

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

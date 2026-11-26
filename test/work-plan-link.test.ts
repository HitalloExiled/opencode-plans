import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import {
  addWorkItemDep,
  createInitiative,
  createWorkItem,
  getPlan,
  getPlanByWorkItem,
  initSchema,
  savePlan,
  SCHEMA_VERSION,
  schemaVersion,
  setPlanWorkItem,
  setWorkItemStatus,
  type Db,
} from "../src/store";

const open = (): Db => {
  const db = new DatabaseSync(":memory:") as Db;
  initSchema(db);
  return db;
};

function setup() {
  const db = open();
  const project = createInitiative(db, { name: "App", repos: [{ directory: "/work/app" }] });
  if (!project.ok) throw new Error(project.error);
  const item = createWorkItem(db, { initiativeID: project.initiative.id, title: "Need" });
  if (!item.ok) throw new Error(item.error);
  return { db, item: item.item };
}

const plan = (db: Db, workItemID: string, extra: Record<string, unknown> = {}) =>
  savePlan(db, {
    title: "The plan",
    body: "# The plan\n\n- [ ] do it",
    projectID: "opencode-1",
    projectDirectory: "/work/app",
    sessionID: "session-1",
    workItemID,
    ...extra,
  });

describe("plan <-> work item link", () => {
  test("links a plan to the item and resolves it both ways", () => {
    const { db, item } = setup();
    const saved = plan(db, item.id);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    expect(saved.plan.work_item_id).toBe(item.id);
    expect(getPlan(db, saved.plan.id)?.work_item_id).toBe(item.id);
    expect(getPlanByWorkItem(db, item.id)?.id).toBe(saved.plan.id);
    expect(getPlanByWorkItem(db, "missing")).toBeUndefined();
  });

  test("rejects a second plan for the same item", () => {
    const { db, item } = setup();
    expect(plan(db, item.id).ok).toBe(true);
    expect(plan(db, item.id)).toEqual({
      ok: false,
      error: "este work item já tem um plano; edite o plano existente",
    });
  });

  test("rejects an unknown item and keeps the link on edit", () => {
    const { db, item } = setup();
    expect(plan(db, "missing").ok).toBe(false);

    const saved = plan(db, item.id);
    if (!saved.ok) throw new Error(saved.error);
    const edited = savePlan(db, {
      id: saved.plan.id,
      title: "Edited",
      body: "# Edited\n\n- [ ] do it",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
    });
    expect(edited.ok && edited.plan.work_item_id === item.id).toBe(true);

    const unlinked = savePlan(db, {
      id: saved.plan.id,
      title: "Unlinked",
      body: "# Unlinked",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
      workItemID: null,
    });
    expect(unlinked.ok && unlinked.plan.work_item_id === null).toBe(true);
  });

  test("editing a done plan with a new body reopens it as active", () => {
    const { db, item } = setup();
    const done = savePlan(db, {
      title: "Done plan",
      body: "# Done plan\n\n- [x] finished",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
      workItemID: item.id,
    });
    if (!done.ok) throw new Error(done.error);
    expect(done.plan.status).toBe("done");

    const reopened = savePlan(db, {
      id: done.plan.id,
      title: "Done plan",
      body: "# Done plan\n\n- [ ] new approach",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
    });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.plan.id).toBe(done.plan.id);
    expect(reopened.plan.status).toBe("active");
    expect(reopened.plan.work_item_id).toBe(item.id);
  });

  test("editing with its own workItemID keeps the link", () => {
    const { db, item } = setup();
    const saved = plan(db, item.id);
    if (!saved.ok) throw new Error(saved.error);

    const edited = plan(db, item.id, {
      id: saved.plan.id,
      title: "Still linked",
      body: "# Still linked\n\n- [ ] do it",
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(edited.plan.id).toBe(saved.plan.id);
    expect(edited.plan.work_item_id).toBe(item.id);
  });

  test("migrates a v4 database, adding the column and the unique index", () => {
    const db = new DatabaseSync(":memory:") as Db;
    db.prepare(
      `CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_directory TEXT NOT NULL,
        session_id TEXT NOT NULL,
        message_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      )`,
    ).run();
    db.prepare(
      `CREATE TABLE plan_steps (
        plan_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        step_id TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        PRIMARY KEY (plan_id, position)
      )`,
    ).run();
    db.prepare("PRAGMA user_version = 4").run();
    db.prepare(
      `INSERT INTO plans (id, project_id, project_directory, session_id, message_id, title, body, status, created_at, updated_at, completed_at)
       VALUES ('p1', 'opencode-1', '/work/app', 's1', NULL, 'Old', '# Old', 'active', '2026-01-01', '2026-01-01', NULL)`,
    ).run();

    initSchema(db);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(getPlan(db, "p1")?.title).toBe("Old");
    expect(getPlan(db, "p1")?.work_item_id).toBeNull();

    const columns = db.prepare("PRAGMA table_info(plans)").all() as { name: string }[];
    expect(columns.map((column) => column.name)).toContain("work_item_id");

    // The partial unique index is the final guard against two linked plans.
    const insert = (id: string) =>
      db
        .prepare(
          `INSERT INTO plans (id, project_id, project_directory, session_id, message_id, title, body, status, created_at, updated_at, completed_at, work_item_id)
           VALUES (?, 'opencode-1', '/work/app', 's1', NULL, 'T', '# T', 'active', '2026-01-01', '2026-01-01', NULL, 'item-1')`,
        )
        .run(id);
    insert("p2");
    expect(() => insert("p3")).toThrow();
  });
});

describe("planning gate: pending dependencies", () => {
  function setupWithDep() {
    const db = open();
    const project = createInitiative(db, { name: "App", repos: [{ directory: "/work/app" }] });
    if (!project.ok) throw new Error(project.error);
    const dep = createWorkItem(db, { initiativeID: project.initiative.id, title: "Dep" });
    if (!dep.ok) throw new Error(dep.error);
    const item = createWorkItem(db, { initiativeID: project.initiative.id, title: "Item" });
    if (!item.ok) throw new Error(item.error);
    const added = addWorkItemDep(db, { itemID: item.item.id, blocksID: dep.item.id });
    if (!added.ok) throw new Error(added.error);
    return { db, item: item.item, dep: dep.item };
  }

  const save = (db: Db, itemID: string, extra: Record<string, unknown> = {}) =>
    savePlan(db, {
      title: "The plan",
      body: "# The plan\n\n- [ ] do it",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
      workItemID: itemID,
      ...extra,
    });

  test("savePlan rejects an item whose dependency is not done or dropped", () => {
    const { db, item } = setupWithDep();
    expect(save(db, item.id)).toEqual({
      ok: false,
      error: "depende de Dep, que ainda não foi mergeado",
    });
  });

  test("savePlan accepts the item once the dependency is done or dropped", () => {
    const { db, item, dep } = setupWithDep();
    setWorkItemStatus(db, { id: dep.id, status: "dropped" });
    expect(save(db, item.id).ok).toBe(true);

    const fresh = setupWithDep();
    setWorkItemStatus(fresh.db, { id: fresh.dep.id, status: "ready" });
    setWorkItemStatus(fresh.db, { id: fresh.dep.id, status: "doing" });
    setWorkItemStatus(fresh.db, { id: fresh.dep.id, status: "done" });
    expect(save(fresh.db, fresh.item.id).ok).toBe(true);
  });

  test("savePlan accepts a body edit of a linked plan without re-checking deps", () => {
    const { db, item, dep } = setupWithDep();
    setWorkItemStatus(db, { id: dep.id, status: "ready" });
    setWorkItemStatus(db, { id: dep.id, status: "doing" });
    setWorkItemStatus(db, { id: dep.id, status: "done" });
    const saved = save(db, item.id);
    if (!saved.ok) throw new Error(saved.error);

    // The dependency moves back, but the edit keeps the link and does not
    // re-plan the item.
    setWorkItemStatus(db, { id: dep.id, status: "ready" });
    const edited = save(db, item.id, {
      id: saved.plan.id,
      title: "Edited",
      body: "# Edited\n\n- [ ] do it",
      workItemID: undefined,
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(edited.plan.work_item_id).toBe(item.id);
  });

  test("setPlanWorkItem rejects linking an item with a pending dependency", () => {
    const { db, item } = setupWithDep();
    const plan = savePlan(db, {
      title: "The plan",
      body: "# The plan\n\n- [ ] do it",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
    });
    if (!plan.ok) throw new Error(plan.error);
    expect(setPlanWorkItem(db, { id: plan.plan.id, workItemID: item.id })).toEqual({
      ok: false,
      error: "depende de Dep, que ainda não foi mergeado",
    });
  });

  test("setPlanWorkItem links when the dependency is done or dropped", () => {
    const { db, item, dep } = setupWithDep();
    setWorkItemStatus(db, { id: dep.id, status: "ready" });
    setWorkItemStatus(db, { id: dep.id, status: "doing" });
    setWorkItemStatus(db, { id: dep.id, status: "done" });
    const plan = savePlan(db, {
      title: "The plan",
      body: "# The plan\n\n- [ ] do it",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
    });
    if (!plan.ok) throw new Error(plan.error);
    expect(setPlanWorkItem(db, { id: plan.plan.id, workItemID: item.id })).toEqual({ ok: true });
    expect(getPlanByWorkItem(db, item.id)?.id).toBe(plan.plan.id);
  });

  test("setPlanWorkItem unlinks regardless of pending dependencies", () => {
    const { db, item, dep } = setupWithDep();
    setWorkItemStatus(db, { id: dep.id, status: "ready" });
    setWorkItemStatus(db, { id: dep.id, status: "doing" });
    setWorkItemStatus(db, { id: dep.id, status: "done" });
    const plan = savePlan(db, {
      title: "The plan",
      body: "# The plan\n\n- [ ] do it",
      projectID: "opencode-1",
      projectDirectory: "/work/app",
      sessionID: "session-1",
      workItemID: item.id,
    });
    if (!plan.ok) throw new Error(plan.error);
    expect(setPlanWorkItem(db, { id: plan.plan.id, workItemID: null })).toEqual({ ok: true });
  });
});

/**
 * Store tests — schema, parsing, and the plan/step lifecycle.
 *
 * Runs against an in-memory `node:sqlite` database (same backend as
 * production, `:memory:` path), so the schema is exercised exactly as it
 * runs on first open of a real plans.db.
 */

import { describe, expect, test } from "bun:test";

const { DatabaseSync } = (await import("node:sqlite")) as any;

import {
  addDiscussion,
  countPlans,
  createProduct,
  createRun,
  createRunItem,
  deletePlan,
  deriveStatus,
  diffSteps,
  extractTitle,
  getPlan,
  initSchema,
  inActiveRun,
  listPlans,
  listDiscussions,
  SCHEMA_VERSION,
  movePlan,
  parseSteps,
  planProgress,
  rehomePlansForSession,
  resolveDiscussion,
  reopenDiscussion,
  renderPlanFull,
  savePlan,
  schemaVersion,
  setRunStatus,
  setPlanStatus,
  setStep,
  updatePlan,
  type Db,
} from "../src/server/store";

const open = (): Db => {
  const db = new DatabaseSync(":memory:") as Db;
  initSchema(db);
  return db;
};

const base = {
  projectID: "project-1",
  projectDirectory: "/tmp/project-1",
  sessionID: "session-1",
  messageID: "message-1",
};

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

describe("parseSteps", () => {
  test("task-list items anywhere win", () => {
    const steps = parseSteps("# Plan\n\n- [ ] First\n- [x] Second\n- [~] Third\n");
    expect(steps).toEqual([
      { text: "First", status: "todo" },
      { text: "Second", status: "done" },
      { text: "Third", status: "doing" },
    ]);
  });

  test("numbered items under a plan heading", () => {
    const steps = parseSteps("# Plan\n\n## Steps\n1. Explore\n2. Implement\n3. Test\n");
    expect(steps.map((step) => step.text)).toEqual(["Explore", "Implement", "Test"]);
    expect(steps.every((step) => step.status === "todo")).toBe(true);
  });

  test("fenced code is ignored", () => {
    const steps = parseSteps("## Steps\n1. Run this:\n```bash\n1. not a step\n2. also not\n```\n2. Then test\n");
    expect(steps.map((step) => step.text)).toEqual(["Run this:", "Then test"]);
  });

  test("keeps the exact item text", () => {
    const steps = parseSteps("- [ ] **Bold** and `code` and [link](https://example.com)\n");
    expect(steps[0]?.text).toBe("**Bold** and `code` and [link](https://example.com)");
  });

  test("deduplicates and caps", () => {
    const body = Array.from({ length: 120 }, (_, index) => `- [ ] Step ${index % 100}`).join("\n");
    const steps = parseSteps(body);
    expect(steps.length).toBe(100);
  });
});

describe("extractTitle", () => {
  test("uses the first heading", () => {
    expect(extractTitle("## Ship the release\n\nbody")).toBe("Ship the release");
  });

  test("falls back to the first line", () => {
    expect(extractTitle("Implement the plans plugin\n\nbody")).toBe("Implement the plans plugin");
  });

  test("ignores fenced code", () => {
    expect(extractTitle("```\ncode\n```\n# Real title")).toBe("Real title");
  });

  test("fallback when empty", () => {
    expect(extractTitle("   ", "Fallback")).toBe("Fallback");
  });
});

describe("deriveStatus", () => {
  test("no steps -> active", () => {
    expect(deriveStatus([])).toBe("active");
  });

  test("all done -> done", () => {
    expect(deriveStatus([{ status: "done" }, { status: "done" }])).toBe("done");
  });

  test("a pending or doing step -> active", () => {
    expect(deriveStatus([{ status: "done" }, { status: "todo" }])).toBe("active");
    expect(deriveStatus([{ status: "done" }, { status: "doing" }])).toBe("active");
  });

  test("terminal states are preserved", () => {
    expect(deriveStatus([{ status: "todo" }], "archived")).toBe("archived");
    expect(deriveStatus([{ status: "todo" }], "superseded")).toBe("superseded");
  });

  test("running is preserved until every step is done", () => {
    expect(deriveStatus([{ status: "todo" }], "running")).toBe("running");
    expect(deriveStatus([{ status: "done" }, { status: "doing" }], "running")).toBe("running");
    expect(deriveStatus([{ status: "done" }, { status: "done" }], "running")).toBe("done");
  });
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

describe("plan lifecycle", () => {
  test("schema version is current", () => {
    expect(schemaVersion(open())).toBe(SCHEMA_VERSION);
  });

  test("migrates legacy 'abandoned' status to 'archived'", () => {
    const db = open();
    db.prepare(
      `INSERT INTO plans
         (id, project_id, project_directory, session_id, message_id, title, body, status,
          created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy",
      "p1",
      "/tmp/p1",
      "s1",
      null,
      "Legacy",
      "# Legacy",
      "abandoned",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      null,
    );
    db.prepare("PRAGMA user_version = 1").run();

    initSchema(db);

    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(getPlan(db, "legacy")?.status).toBe("archived");
  });

  test("save creates a plan with parsed steps", () => {
    const db = open();
    const result = savePlan(db, {
      ...base,
      body: "# Plan\n\n## Steps\n1. Explore\n2. Implement\n",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.title).toBe("Plan");
    expect(result.plan.project_id).toBe("project-1");
    expect(result.plan.project_directory).toBe("/tmp/project-1");
    expect(result.plan.session_id).toBe("session-1");
    expect(result.plan.status).toBe("active");
    expect(result.plan.steps.map((step) => step.text)).toEqual(["Explore", "Implement"]);
    expect(result.plan.steps[0]?.step_id).toBe("s1");
  });

  test("save with an id updates and preserves done steps", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n",
    });
    if (!created.ok) throw new Error(created.error);
    const first = setStep(db, { id: created.plan.id, stepID: "s1", status: "done" });
    if (!first.ok) throw new Error(first.error);

    const updated = savePlan(db, {
      ...base,
      id: created.plan.id,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n- [ ] Three\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.steps.map((step) => [step.text, step.status])).toEqual([
      ["One", "done"],
      ["Two", "todo"],
      ["Three", "todo"],
    ]);
  });

  test("setStep marks the plan done when all steps are done", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n",
    });
    if (!created.ok) throw new Error(created.error);

    const first = setStep(db, { id: created.plan.id, stepID: "s1", status: "done" });
    if (!first.ok) throw new Error(first.error);
    expect(first.plan.status).toBe("active");

    const second = setStep(db, { id: created.plan.id, stepID: "s2", status: "done" });
    if (!second.ok) throw new Error(second.error);
    expect(second.plan.status).toBe("done");
    expect(second.plan.completed_at).not.toBeNull();

    const reopened = setStep(db, { id: created.plan.id, stepID: "s1", status: "todo" });
    if (!reopened.ok) throw new Error(reopened.error);
    expect(reopened.plan.status).toBe("active");
    expect(reopened.plan.completed_at).toBeNull();
  });

  test("updatePlan changes status and title", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);

    const updated = updatePlan(db, {
      id: created.plan.id,
      title: "Renamed",
      status: "archived",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.title).toBe("Renamed");
    expect(updated.plan.status).toBe("archived");
  });

  test("list filters by project and status, newest first", () => {
    const db = open();
    const first = savePlan(db, { ...base, body: "# One\n\n- [ ] A\n" });
    const second = savePlan(db, { ...base, body: "# Two\n\n- [ ] B\n" });
    const other = savePlan(db, {
      ...base,
      projectID: "project-2",
      projectDirectory: "/tmp/project-2",
      body: "# Other\n\n- [ ] C\n",
    });
    if (!first.ok || !second.ok || !other.ok) throw new Error("save failed");

    const active = listPlans(db, { projectID: "project-1", status: "active" });
    expect(active.map((plan) => plan.title)).toEqual(["Two", "One"]);

    const all = listPlans(db, { projectID: "project-1", status: "all" });
    expect(all.length).toBe(2);

    const global = listPlans(db, { status: "all" });
    expect(global.length).toBe(3);
  });

  test("list filters by session", () => {
    const db = open();
    const mine = savePlan(db, { ...base, body: "# Mine\n\n- [ ] A\n" });
    const other = savePlan(db, {
      ...base,
      sessionID: "session-2",
      body: "# Other session\n\n- [ ] B\n",
    });
    if (!mine.ok || !other.ok) throw new Error("save failed");

    const session = listPlans(db, {
      projectID: "project-1",
      sessionID: "session-1",
      status: "all",
    });
    expect(session.map((plan) => plan.title)).toEqual(["Mine"]);

    const project = listPlans(db, { projectID: "project-1", status: "all" });
    expect(project.length).toBe(2);
  });

  test("list pages with offset and countPlans follows the same filters", () => {
    const db = open();
    for (const title of ["One", "Two", "Three"]) {
      const saved = savePlan(db, { ...base, body: `# ${title}\n\n- [ ] A\n` });
      if (!saved.ok) throw new Error(saved.error);
    }

    const first = listPlans(db, { status: "all", limit: 2, offset: 0 });
    const second = listPlans(db, { status: "all", limit: 2, offset: 2 });
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(1);
    expect([...first, ...second]).toHaveLength(3);

    expect(countPlans(db, { status: "all" })).toBe(3);
    expect(countPlans(db, { sessionID: "session-1", status: "active" })).toBe(3);
    expect(countPlans(db, { sessionID: "missing" })).toBe(0);
  });

  test("movePlan changes the session and keeps status/steps", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [x] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const before = getPlan(db, created.plan.id);
    if (!before) throw new Error("missing plan");

    const moved = movePlan(db, created.plan.id, "session-2");
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.plan.session_id).toBe("session-2");
    expect(moved.plan.status).toBe(before.status);
    expect(moved.plan.steps.map((step) => step.status)).toEqual(["done", "todo"]);

    expect(listPlans(db, { sessionID: "session-1", status: "all" })).toHaveLength(0);
    expect(listPlans(db, { sessionID: "session-2", status: "all" })).toHaveLength(1);
  });

  test("getPlan and deletePlan", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);

    expect(getPlan(db, created.plan.id)?.title).toBe("Plan");
    expect(getPlan(db, "missing")).toBeUndefined();

    const removed = deletePlan(db, created.plan.id);
    expect(removed.ok).toBe(true);
    expect(getPlan(db, created.plan.id)).toBeUndefined();
  });

  test("planProgress and renderPlanFull", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [x] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);

    expect(planProgress(created.plan)).toEqual({ done: 1, doing: 0, total: 2 });
    expect(created.plan.body).toContain("<!-- plans:steps -->");
    expect(created.plan.body).not.toContain("- [ ] One");

    const rendered = renderPlanFull(created.plan);
    expect(rendered).toContain("# Plan");
    expect(rendered).toContain("- [x] (s1) One");
    expect(rendered).toContain("- [ ] (s2) Two");
    expect(rendered).toContain("## Passos");
    expect(rendered).not.toContain("<!-- plans:steps -->");
    expect(rendered.match(/## Passos/g)).toHaveLength(1);
  });

  test("setStep keeps a single doing step per plan", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n- [ ] Three\n" });
    if (!created.ok) throw new Error(created.error);

    const first = setStep(db, { id: created.plan.id, stepID: "s1", status: "doing" });
    if (!first.ok) throw new Error(first.error);
    expect(first.plan.steps.map((step) => step.status)).toEqual(["doing", "todo", "todo"]);
    expect(planProgress(first.plan)).toEqual({ done: 0, doing: 1, total: 3 });

    const second = setStep(db, { id: created.plan.id, stepID: "s2", status: "doing" });
    if (!second.ok) throw new Error(second.error);
    expect(second.plan.steps.map((step) => step.status)).toEqual(["todo", "doing", "todo"]);
    expect(planProgress(second.plan)).toEqual({ done: 0, doing: 1, total: 3 });
  });

  test("save preserves doing steps", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const doing = setStep(db, { id: created.plan.id, stepID: "s2", status: "doing" });
    if (!doing.ok) throw new Error(doing.error);

    const updated = savePlan(db, {
      ...base,
      id: created.plan.id,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n- [ ] Three\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.steps.map((step) => step.status)).toEqual(["todo", "doing", "todo"]);
  });

  test("status-only update preserves steps and the template", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n\n## Objetivo\nX\n",
    });
    if (!created.ok) throw new Error(created.error);

    const updated = updatePlan(db, { id: created.plan.id, status: "archived" });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.steps.map((step) => step.text)).toEqual(["One", "Two"]);
    expect(updated.plan.body).toContain("<!-- plans:steps -->");
    expect(updated.plan.body).not.toContain("- [ ] One");
  });

  test("explicit steps with no body checklist get a template section", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plan\n\n## Objetivo\nX\n",
      steps: [{ text: "One" }, { text: "Two" }],
    });
    if (!created.ok) throw new Error(created.error);
    expect(created.plan.steps.map((step) => step.text)).toEqual(["One", "Two"]);
    expect(created.plan.body).toContain("## Passos");
    expect(created.plan.body).toContain("<!-- plans:steps -->");
  });

  test("a body update without a step section keeps the tracked steps", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n",
    });
    if (!created.ok) throw new Error(created.error);
    const done = setStep(db, { id: created.plan.id, stepID: "s1", status: "done" });
    if (!done.ok) throw new Error(done.error);

    const updated = updatePlan(db, {
      id: created.plan.id,
      body: "# Plan\n\n## Objetivo\nX\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.steps.map((step) => [step.text, step.status])).toEqual([
      ["One", "done"],
      ["Two", "todo"],
    ]);
    expect(updated.plan.body).toContain("## Passos");
    expect(updated.plan.body).toContain("<!-- plans:steps -->");
  });

  test("save keeps bullets from a section that mentions implementação", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: [
        "# Plano",
        "",
        "## Detalhes de implementação",
        "",
        "- Decisão A",
        "- Decisão B",
        "",
        "## Passos",
        "",
        "- Fazer X",
      ].join("\n"),
      steps: [{ text: "Fazer X" }],
    });
    if (!created.ok) throw new Error(created.error);
    expect(created.plan.steps.map((step) => step.text)).toEqual(["Fazer X"]);
    expect(created.plan.body).toContain("- Decisão A");
    expect(created.plan.body).toContain("- Decisão B");
    expect(created.plan.body.indexOf("<!-- plans:steps -->")).toBeGreaterThan(
      created.plan.body.indexOf("## Passos"),
    );
  });

  test("explicit steps with only a notes section get a Passos section", () => {
    const db = open();
    const created = savePlan(db, {
      ...base,
      body: "# Plano\n\n## Detalhes de implementação\n\n- Nota A\n",
      steps: [{ text: "Um" }],
    });
    if (!created.ok) throw new Error(created.error);
    expect(created.plan.steps.map((step) => step.text)).toEqual(["Um"]);
    expect(created.plan.body).toContain("- Nota A");
    expect(created.plan.body).toContain("## Passos");
    expect(created.plan.body.indexOf("<!-- plans:steps -->")).toBeGreaterThan(
      created.plan.body.indexOf("## Passos"),
    );
  });

  test("empty body is rejected", () => {
    const db = open();
    const result = savePlan(db, { ...base, body: "   " });
    expect(result.ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Re-home: a session that changed project takes its plans             */
/* ------------------------------------------------------------------ */

const newProject = { projectID: "project-2", projectDirectory: "/tmp/project-2" };

describe("rehomePlansForSession", () => {
  test("re-stamps the project and directory, leaving session and steps alone", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const first = setStep(db, { id: created.plan.id, stepID: "s1", status: "done" });
    if (!first.ok) throw new Error(first.error);

    expect(rehomePlansForSession(db, base.sessionID, newProject.projectID, newProject.projectDirectory)).toEqual([
      created.plan.id,
    ]);

    const plan = getPlan(db, created.plan.id);
    expect(plan?.project_id).toBe(newProject.projectID);
    expect(plan?.project_directory).toBe(newProject.projectDirectory);
    expect(plan?.session_id).toBe(base.sessionID);
    expect(plan?.steps.map((step) => [step.text, step.status])).toEqual([
      ["One", "done"],
      ["Two", "todo"],
    ]);
  });

  test("touches only the plans of the moved session", () => {
    const db = open();
    const moved = savePlan(db, { ...base, body: "# Moved\n" });
    const other = savePlan(db, { ...base, sessionID: "session-2", body: "# Stayed\n" });
    if (!moved.ok) throw new Error(moved.error);
    if (!other.ok) throw new Error(other.error);

    const rehomed = rehomePlansForSession(db, base.sessionID, newProject.projectID, newProject.projectDirectory);
    expect(rehomed).toEqual([moved.plan.id]);
    expect(getPlan(db, other.plan.id)?.project_id).toBe(base.projectID);
  });

  test("the same project is a no-op", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    expect(
      rehomePlansForSession(db, base.sessionID, base.projectID, base.projectDirectory),
    ).toEqual([]);
    expect(getPlan(db, created.plan.id)?.project_directory).toBe(base.projectDirectory);
  });

  test("a plan inside a live run keeps its stamp; a finished run releases it", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    const product = createProduct(db, { name: "App", repos: [{ directory: "/work/app" }] });
    if (!product.ok) throw new Error(product.error);
    const run = createRun(db, { productID: product.product.id, baseRef: "main" });
    if (!run.ok) throw new Error(run.error);
    const item = createRunItem(db, { runID: run.run.id, workItemID: "item-1", planID: created.plan.id });
    if (!item.ok) throw new Error(item.error);

    expect(inActiveRun(db, "plan", created.plan.id)).toBe(true);
    expect(rehomePlansForSession(db, base.sessionID, newProject.projectID, newProject.projectDirectory)).toEqual([]);
    expect(getPlan(db, created.plan.id)?.project_id).toBe(base.projectID);

    const cancelled = setRunStatus(db, { id: run.run.id, status: "cancelled" });
    if (!cancelled.ok) throw new Error(cancelled.error);
    expect(rehomePlansForSession(db, base.sessionID, newProject.projectID, newProject.projectDirectory)).toEqual([
      created.plan.id,
    ]);
  });
});

describe("movePlan re-stamps and project scope matches duplicate stamps", () => {
  test("movePlan re-stamps the plan to the destination stamp", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    const moved = movePlan(db, created.plan.id, "session-2", newProject);
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.plan.session_id).toBe("session-2");
    expect(moved.plan.project_id).toBe(newProject.projectID);
    expect(moved.plan.project_directory).toBe(newProject.projectDirectory);
  });

  test("movePlan without a stamp keeps the plan's stamp", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    const moved = movePlan(db, created.plan.id, "session-2");
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.plan.project_id).toBe(base.projectID);
    expect(moved.plan.project_directory).toBe(base.projectDirectory);
  });

  test("movePlan keeps the stamp when a live run owns the plan", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    const product = createProduct(db, { name: "App", repos: [{ directory: "/work/app" }] });
    if (!product.ok) throw new Error(product.error);
    const run = createRun(db, { productID: product.product.id, baseRef: "main" });
    if (!run.ok) throw new Error(run.error);
    createRunItem(db, { runID: run.run.id, workItemID: "item-1", planID: created.plan.id });

    const moved = movePlan(db, created.plan.id, "session-2", newProject);
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.plan.session_id).toBe("session-2");
    expect(moved.plan.project_id).toBe(base.projectID);
    expect(moved.plan.project_directory).toBe(base.projectDirectory);
  });

  test("listPlans matches a plan stamped with the duplicate directory entry", () => {
    const db = open();
    // Same directory as base, but a different project id (the duplicate stamp).
    const created = savePlan(db, {
      projectID: "project-other",
      projectDirectory: base.projectDirectory,
      sessionID: base.sessionID,
      body: "# Plan\n",
    });
    if (!created.ok) throw new Error(created.error);

    const byDirectory = listPlans(db, {
      projectID: base.projectID,
      projectDirectory: base.projectDirectory,
      status: "all",
    });
    expect(byDirectory.some((plan) => plan.id === created.plan.id)).toBe(true);

    // Without the directory, the id-only filter misses it.
    const byIdOnly = listPlans(db, { projectID: base.projectID, status: "all" });
    expect(byIdOnly.some((plan) => plan.id === created.plan.id)).toBe(false);

    expect(
      countPlans(db, { projectID: base.projectID, projectDirectory: base.projectDirectory, status: "all" }),
    ).toBe(byDirectory.length);
  });
});

describe("savePlan re-stamps the project", () => {
  test("saving an existing plan from another project follows the caller", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);

    const updated = savePlan(db, {
      ...base,
      id: created.plan.id,
      ...newProject,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.project_id).toBe(newProject.projectID);
    expect(updated.plan.project_directory).toBe(newProject.projectDirectory);
    expect(updated.plan.steps.map((step) => step.text)).toEqual(["One", "Two"]);
  });

  test("a live run keeps the stamp even on an explicit save", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n" });
    if (!created.ok) throw new Error(created.error);

    const product = createProduct(db, { name: "App", repos: [{ directory: "/work/app" }] });
    if (!product.ok) throw new Error(product.error);
    const run = createRun(db, { productID: product.product.id, baseRef: "main" });
    if (!run.ok) throw new Error(run.error);
    createRunItem(db, { runID: run.run.id, workItemID: "item-1", planID: created.plan.id });

    const updated = savePlan(db, {
      ...base,
      id: created.plan.id,
      ...newProject,
      body: "# Plan\n\n- [ ] One\n- [ ] Two\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.project_id).toBe(base.projectID);
    expect(updated.plan.project_directory).toBe(base.projectDirectory);
    expect(updated.plan.steps.map((step) => step.text)).toEqual(["One", "Two"]);
  });

  test("a status-only update keeps the project", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);

    const updated = updatePlan(db, { id: created.plan.id, status: "done" });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.project_id).toBe(base.projectID);
    expect(updated.plan.project_directory).toBe(base.projectDirectory);
    expect(updated.plan.status).toBe("done");
  });
});

/* ------------------------------------------------------------------ */
/* Revision diff and mark-by-text                                      */
/* ------------------------------------------------------------------ */

describe("diffSteps", () => {
  test("reports kept, added, removed and id remap", () => {
    const oldSteps = [
      { step_id: "s1", text: "One" },
      { step_id: "s2", text: "Two" },
      { step_id: "s3", text: "Three" },
    ];
    // Insert a new step at the top: One/Two/Three shift to s2/s3/s4.
    const next = [{ text: "New" }, { text: "One" }, { text: "Two" }, { text: "Three" }];
    const diff = diffSteps(oldSteps, next);
    expect(diff.kept).toBe(3);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.remapped).toEqual([
      { from: "s1", to: "s2", text: "One" },
      { from: "s2", to: "s3", text: "Two" },
      { from: "s3", to: "s4", text: "Three" },
    ]);
  });

  test("a no-op revision has no remap", () => {
    const oldSteps = [{ step_id: "s1", text: "One" }, { step_id: "s2", text: "Two" }];
    const diff = diffSteps(oldSteps, [{ text: "One" }, { text: "Two" }]);
    expect(diff).toEqual({ kept: 2, added: 0, removed: 0, remapped: [] });
  });

  test("a removed step is reported", () => {
    const oldSteps = [{ step_id: "s1", text: "One" }, { step_id: "s2", text: "Two" }];
    const diff = diffSteps(oldSteps, [{ text: "One" }]);
    expect(diff.kept).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.added).toBe(0);
  });

  test("text match is normalized (case/whitespace)", () => {
    const oldSteps = [{ step_id: "s1", text: "Do The Thing" }];
    const diff = diffSteps(oldSteps, [{ text: "do the thing" }]);
    expect(diff.kept).toBe(1);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
  });
});

describe("savePlan revision diff", () => {
  test("a create has no diff; a revision returns the step diff", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    expect(created.diff).toBeUndefined();

    const updated = savePlan(db, {
      ...base,
      id: created.plan.id,
      body: "# Plan\n\n- [ ] New\n- [ ] One\n- [ ] Two\n",
    });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.diff).toEqual({
      kept: 2,
      added: 1,
      removed: 0,
      remapped: [
        { from: "s1", to: "s2", text: "One" },
        { from: "s2", to: "s3", text: "Two" },
      ],
    });
  });
});

describe("setStep by text", () => {
  test("marks a step matched by normalized text", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);

    const result = setStep(db, { id: created.plan.id, stepText: "two", status: "done" });
    if (!result.ok) throw new Error(result.error);
    expect(result.plan.steps.map((step) => [step.text, step.status])).toEqual([
      ["One", "todo"],
      ["Two", "done"],
    ]);
  });

  test("stepID takes precedence over stepText", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const result = setStep(db, { id: created.plan.id, stepID: "s1", stepText: "Two", status: "done" });
    if (!result.ok) throw new Error(result.error);
    expect(result.plan.steps[0]?.status).toBe("done"); // s1 = One
  });

  test("unknown stepText is rejected", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const result = setStep(db, { id: created.plan.id, stepText: "Nope", status: "done" });
    expect(result.ok).toBe(false);
  });
});

describe("running plan guard", () => {
  test("a running plan's content cannot be revised", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const running = setPlanStatus(db, created.plan.id, "running");
    if (!running.ok) throw new Error(running.error);

    const revised = savePlan(db, {
      ...base,
      id: created.plan.id,
      body: "# Plan\n\n## Passos\n- [ ] Uno\n- [ ] Two\n",
    });
    expect(revised.ok).toBe(false);
    // The plan is untouched: still running, steps intact.
    const plan = getPlan(db, created.plan.id);
    expect(plan?.status).toBe("running");
    expect(plan?.steps.map((step) => step.text)).toEqual(["One", "Two"]);
  });

  test("progress and lifecycle stay free while running", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    if (!setPlanStatus(db, created.plan.id, "running").ok) throw new Error("running");

    // Step progress is not blocked.
    const step = setStep(db, { id: created.plan.id, stepID: "s1", status: "doing" });
    expect(step.ok).toBe(true);
    // A status-only update (the pause path) is not blocked.
    const paused = updatePlan(db, { id: created.plan.id, status: "active" });
    if (!paused.ok) throw new Error(paused.error);
    expect(paused.plan.status).toBe("active");
  });

  test("pausing a running plan unlocks content revision", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    if (!setPlanStatus(db, created.plan.id, "running").ok) throw new Error("running");

    const paused = setPlanStatus(db, created.plan.id, "active");
    if (!paused.ok) throw new Error(paused.error);
    expect(paused.plan?.status).toBe("active");

    const revised = savePlan(db, {
      ...base,
      id: created.plan.id,
      body: "# Plan\n\n## Passos\n- [ ] Uno\n- [ ] Two\n",
    });
    expect(revised.ok).toBe(true);
  });

  test("updatePlan status-only bypasses the content guard", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    if (!setPlanStatus(db, created.plan.id, "running").ok) throw new Error("running");
    const updated = updatePlan(db, { id: created.plan.id, status: "done" });
    if (!updated.ok) throw new Error(updated.error);
    expect(updated.plan.status).toBe("done");
  });
});

describe("setPlanStatus", () => {
  test("done marks every step done and stamps completed_at", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    const done = setPlanStatus(db, created.plan.id, "done");
    if (!done.ok) throw new Error(done.error);
    expect(done.plan.status).toBe("done");
    expect(done.plan.steps.every((step) => step.status === "done")).toBe(true);
    expect(done.plan.completed_at).toBeTruthy();
  });

  test("archived leaves the steps untouched", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n## Passos\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const archived = setPlanStatus(db, created.plan.id, "archived");
    if (!archived.ok) throw new Error(archived.error);
    expect(archived.plan.status).toBe("archived");
    expect(archived.plan.steps.map((step) => step.status)).toEqual(["todo"]);
  });

  test("a missing plan is rejected", () => {
    const db = open();
    const result = setPlanStatus(db, "nope", "running");
    expect(result.ok).toBe(false);
  });
});

describe("plan_discussions schema (v16)", () => {
  test("a fresh database is at schema 16 with the discussions table", () => {
    const db = open();
    expect(SCHEMA_VERSION).toBe(16);
    expect(schemaVersion(db)).toBe(16);
    // The table exists and is queryable.
    expect(listDiscussions(db, "nope")).toEqual([]);
  });

  test("initSchema is idempotent and re-creates a missing discussions table", () => {
    const db = open();
    // Simulate a database that predates v16: drop the table and the version,
    // then re-run initSchema (the path an existing plans.db takes on upgrade).
    db.prepare("DROP TABLE plan_discussions").run();
    db.prepare("PRAGMA user_version = 15").run();
    initSchema(db);
    expect(schemaVersion(db)).toBe(16);
    // The table is back and usable.
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "why?", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    expect(listDiscussions(db, created.plan.id)).toHaveLength(1);
  });
});

describe("plan discussions", () => {
  test("addDiscussion records an open discussion with provenance", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);

    const added = addDiscussion(db, {
      id: created.plan.id,
      text: "Should this use a worktree?",
      sessionID: "s1",
      stepID: "s2",
    });
    if (!added.ok) throw new Error(added.error);

    const discussions = listDiscussions(db, created.plan.id);
    expect(discussions).toHaveLength(1);
    expect(discussions[0]?.text).toBe("Should this use a worktree?");
    expect(discussions[0]?.status).toBe("open");
    expect(discussions[0]?.session_id).toBe("s1");
    expect(discussions[0]?.step_id).toBe("s2");
    expect(discussions[0]?.resolved_at).toBeNull();

    // getPlan embeds the discussions.
    const plan = getPlan(db, created.plan.id);
    expect(plan?.discussions).toHaveLength(1);
    expect(plan?.discussions?.[0]?.text).toBe("Should this use a worktree?");
  });

  test("addDiscussion rejects empty text and a missing plan", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);

    const empty = addDiscussion(db, { id: created.plan.id, text: "   ", sessionID: "s1" });
    expect(empty.ok).toBe(false);

    const missing = addDiscussion(db, { id: "nope", text: "x", sessionID: "s1" });
    expect(missing.ok).toBe(false);
  });

  test("addDiscussion without a step stores null provenance", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "open question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    expect(listDiscussions(db, created.plan.id)[0]?.step_id).toBeNull();
  });

  test("resolveDiscussion marks it resolved and stamps resolved_at", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    const resolved = resolveDiscussion(db, { id: created.plan.id, discussionID: first.id });
    if (!resolved.ok) throw new Error(resolved.error);

    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(0);
    const all = listDiscussions(db, created.plan.id);
    expect(all[0]?.status).toBe("resolved");
    expect(all[0]?.resolved_at).toBeTruthy();
  });

  test("resolveDiscussion is idempotent and rejects unknown ids", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    resolveDiscussion(db, { id: created.plan.id, discussionID: first.id });
    const again = resolveDiscussion(db, { id: created.plan.id, discussionID: first.id });
    expect(again.ok).toBe(true); // already resolved: no-op
    expect(listDiscussions(db, created.plan.id, "resolved")).toHaveLength(1);

    const missing = resolveDiscussion(db, { id: created.plan.id, discussionID: "nope" });
    expect(missing.ok).toBe(false);
  });

  test("reopenDiscussion marks it open again and clears resolved_at", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    resolveDiscussion(db, { id: created.plan.id, discussionID: first.id });
    const reopened = reopenDiscussion(db, { id: created.plan.id, discussionID: first.id });
    if (!reopened.ok) throw new Error(reopened.error);

    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(1);
    const all = listDiscussions(db, created.plan.id);
    expect(all[0]?.status).toBe("open");
    expect(all[0]?.resolved_at).toBeNull();
  });

  test("reopenDiscussion is idempotent and rejects unknown ids", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    const again = reopenDiscussion(db, { id: created.plan.id, discussionID: first.id });
    expect(again.ok).toBe(true); // already open: no-op
    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(1);

    const missing = reopenDiscussion(db, { id: created.plan.id, discussionID: "nope" });
    expect(missing.ok).toBe(false);
  });

  test("marking a step does not touch discussions", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n- [ ] Two\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });

    const step = setStep(db, { id: created.plan.id, stepID: "s1", status: "done" });
    if (!step.ok) throw new Error(step.error);
    expect(listDiscussions(db, created.plan.id)).toHaveLength(1);
    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(1);
  });

  test("listPlans embeds discussions for the card badge", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });

    const listed = listPlans(db);
    const found = listed.find((plan) => plan.id === created.plan.id);
    expect(found?.discussions).toHaveLength(1);
  });
});

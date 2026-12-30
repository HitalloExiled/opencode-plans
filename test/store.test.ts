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
  addComment,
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

  test("renderPlanFull with discussions='all' returns the full threads: root, comments, mentions, outcomes", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, {
      id: created.plan.id,
      text: "o botão está desalinhado",
      sessionID: "ses_aaaaaaaaaaaa",
      stepID: "s1",
    });
    const [first] = listDiscussions(db, created.plan.id);
    if (!first) throw new Error("discussion not recorded");
    addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "alinhamento corrigido",
      sessionID: "ses_bbbbbbbbbbbb",
      role: "agent",
    });
    const rootComment = listDiscussions(db, created.plan.id)[0]?.comments?.[0];
    if (!rootComment) throw new Error("comment not recorded");
    addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "conferido no desktop",
      sessionID: "ses_cccccccccccc",
      role: "user",
      replyTo: rootComment.id,
    });

    const plan = getPlan(db, created.plan.id);
    if (!plan) throw new Error("plan not found");
    const rendered = renderPlanFull(plan, { discussions: "all", locale: "pt-br" });
    expect(rendered).toContain("Discussões:");
    expect(rendered).toContain(`(${first.id})`);
    expect(rendered).toContain("[passo s1]");
    expect(rendered).toContain("aberta");
    expect(rendered).toContain("raiz · ses_aaaaaaaa");
    expect(rendered).toContain("[agent · ses_bbbbbbbb");
    expect(rendered).toContain("alinhamento corrigido");
    // Every comment is self-contained: root-level comments mention the root,
    // replies mention their parent.
    expect(rendered).toContain(`[responde: "o botão está desalinhado"]`);
    expect(rendered).toContain(`[responde: "alinhamento corrigido"]`);
    expect(rendered).toContain("conferido no desktop");
    expect(rendered).toContain("Resolva com plans.resolveDiscussion");

    // Resolve: the closing comment becomes the outcome; the thread stays visible.
    resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "comportamento intencional",
      sessionID: "ses_dddddddddddd",
      role: "user",
    });
    const resolved = getPlan(db, created.plan.id);
    if (!resolved) throw new Error("plan not found");
    const renderedResolved = renderPlanFull(resolved, { discussions: "all", locale: "pt-br" });
    expect(renderedResolved).toContain("resolvida");
    expect(renderedResolved).toContain("comportamento intencional");
    // No open discussions left: the resolve hint is gone.
    expect(renderedResolved).not.toContain("Resolva com plans.resolveDiscussion");
  });

  test("renderPlanFull defaults to open threads and a localized closed-count mention", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const id = created.plan.id;
    addDiscussion(db, { id, text: "open question", sessionID: "ses_aaaaaaaaaaaa" });
    addDiscussion(db, { id, text: "closed question", sessionID: "ses_aaaaaaaaaaaa" });
    const [, second] = listDiscussions(db, id);
    if (!second) throw new Error("discussion not recorded");
    resolveDiscussion(db, {
      id,
      discussionID: second.id,
      comment: "the outcome",
      sessionID: "ses_bbbbbbbbbbbb",
      role: "user",
    });

    // Default (open only, EN-US fallback): the open thread stays, the closed
    // one collapses to a singular count mention pointing at discussions='all'.
    const plan = getPlan(db, id);
    if (!plan) throw new Error("plan not found");
    const en = renderPlanFull(plan);
    expect(en).toContain("Discussions:");
    expect(en).toContain("open question");
    expect(en).toContain("Closed discussion: 1");
    expect(en).toContain("to see more");
    expect(en).not.toContain("closed question");
    expect(en).not.toContain("the outcome");

    // PT-BR localizes the mention (singular).
    const pt = renderPlanFull(plan, { locale: "pt-br" });
    expect(pt).toContain("Discussão fechada: 1");
    expect(pt).toContain("chame plans.get com discussions='all'");
    expect(pt).not.toContain("closed question");

    // Resolve the last open one: zero open threads, plural mention, and the
    // section still shows so the agent knows closed discussions exist.
    const [first] = listDiscussions(db, id);
    if (!first) throw new Error("discussion not recorded");
    resolveDiscussion(db, {
      id,
      discussionID: first.id,
      comment: "also closed",
      sessionID: "ses_bbbbbbbbbbbb",
      role: "user",
    });
    const allClosed = getPlan(db, id);
    if (!allClosed) throw new Error("plan not found");
    const enPlural = renderPlanFull(allClosed);
    expect(enPlural).toContain("Discussions:");
    expect(enPlural).toContain("Closed discussions: 2");
    expect(enPlural).not.toContain("open question");
    expect(enPlural).not.toContain("Resolve with plans.resolveDiscussion");
    const ptPlural = renderPlanFull(allClosed, { locale: "pt-br" });
    expect(ptPlural).toContain("Discussões fechadas: 2");
  });

  test("renderPlanFull discussions filter: resolved shows only closed, all shows everything", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const id = created.plan.id;
    addDiscussion(db, { id, text: "open question", sessionID: "ses_aaaaaaaaaaaa" });
    addDiscussion(db, { id, text: "closed question", sessionID: "ses_aaaaaaaaaaaa" });
    const [, second] = listDiscussions(db, id);
    if (!second) throw new Error("discussion not recorded");
    resolveDiscussion(db, {
      id,
      discussionID: second.id,
      comment: "the outcome",
      sessionID: "ses_bbbbbbbbbbbb",
      role: "user",
    });
    const plan = getPlan(db, id);
    if (!plan) throw new Error("plan not found");

    const resolvedOnly = renderPlanFull(plan, { discussions: "resolved", locale: "pt-br" });
    expect(resolvedOnly).toContain("closed question");
    expect(resolvedOnly).toContain("resolvida");
    expect(resolvedOnly).toContain("the outcome");
    expect(resolvedOnly).not.toContain("open question");
    expect(resolvedOnly).not.toContain("para ver mais");
    expect(resolvedOnly).not.toContain("Resolva com plans.resolveDiscussion");

    const all = renderPlanFull(plan, { discussions: "all", locale: "pt-br" });
    expect(all).toContain("open question");
    expect(all).toContain("closed question");
    expect(all).not.toContain("para ver mais");

    const openOnly = renderPlanFull(plan, { discussions: "open", locale: "pt-br" });
    expect(openOnly).toContain("open question");
    expect(openOnly).not.toContain("closed question");
    expect(openOnly).toContain("Discussão fechada: 1");
  });

  test("renderPlanFull localizes the discussion section to EN-US", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const id = created.plan.id;
    addDiscussion(db, { id, text: "a question", sessionID: "ses_aaaaaaaaaaaa", stepID: "s1" });
    const [disc] = listDiscussions(db, id);
    if (!disc) throw new Error("discussion not recorded");
    addComment(db, {
      id,
      discussionID: disc.id,
      text: "an answer",
      sessionID: "ses_bbbbbbbbbbbb",
      role: "agent",
    });
    const plan = getPlan(db, id);
    if (!plan) throw new Error("plan not found");
    const en = renderPlanFull(plan, { discussions: "all", locale: "en-us" });
    expect(en).toContain("Discussions:");
    expect(en).toContain("[step s1]");
    expect(en).toContain("open");
    expect(en).toContain("root · ses_aaaaaaaa");
    expect(en).toContain('replies to: "a question"');
    expect(en).toContain("an answer");
    expect(en).toContain("Resolve with plans.resolveDiscussion");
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

describe("plan_discussions schema (v16) + discussion_comments (v17)", () => {
  test("a fresh database is at schema 17 with the discussions table and the comments table", () => {
    const db = open();
    expect(SCHEMA_VERSION).toBe(17);
    expect(schemaVersion(db)).toBe(17);
    // The table exists and is queryable.
    expect(listDiscussions(db, "nope")).toEqual([]);
    const comments = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'discussion_comments'")
      .get() as { name?: string } | undefined;
    expect(comments?.name).toBe("discussion_comments");
  });

  test("initSchema is idempotent and re-creates missing discussion tables", () => {
    const db = open();
    // Simulate a database that predates v17: drop the tables and the version,
    // then re-run initSchema (the path an existing plans.db takes on upgrade).
    db.prepare("DROP TABLE plan_discussions").run();
    db.prepare("DROP TABLE discussion_comments").run();
    db.prepare("PRAGMA user_version = 15").run();
    initSchema(db);
    expect(schemaVersion(db)).toBe(17);
    // The tables are back and usable.
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "why?", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    expect(listDiscussions(db, created.plan.id)).toHaveLength(1);
  });

  test("a v16 database upgrades in place: comments table appears, data untouched", () => {
    const db = open();
    // A database stamped at v16 but already carrying v17 tables (BASE_SCHEMA is
    // applied before the version check): re-running initSchema is a no-op on data.
    db.prepare("PRAGMA user_version = 16").run();
    initSchema(db);
    expect(schemaVersion(db)).toBe(17);
    expect(listDiscussions(db, "nope")).toEqual([]);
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

    const resolved = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "Combinamos usar o worktree.",
      sessionID: "s1",
      role: "agent",
    });
    if (!resolved.ok) throw new Error(resolved.error);

    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(0);
    const all = listDiscussions(db, created.plan.id);
    expect(all[0]?.status).toBe("resolved");
    expect(all[0]?.resolved_at).toBeTruthy();
    // The closing comment IS the outcome, living in the thread.
    expect(all[0]?.comments).toHaveLength(1);
    expect(all[0]?.comments?.[0]?.text).toBe("Combinamos usar o worktree.");
    expect(all[0]?.comments?.[0]?.role).toBe("agent");
  });

  test("resolveDiscussion is idempotent and rejects unknown ids", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "v1: deixamos pra lá",
      sessionID: "s1",
      role: "agent",
    });
    // Re-resolving UPDATES the closing comment instead of appending another.
    const again = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "v2: decisão — fazer via espelho",
      sessionID: "s1",
      role: "agent",
    });
    expect(again.ok).toBe(true);
    expect(listDiscussions(db, created.plan.id, "resolved")).toHaveLength(1);
    const thread = listDiscussions(db, created.plan.id)[0];
    expect(thread?.comments).toHaveLength(1);
    expect(thread?.comments?.[0]?.text).toBe("v2: decisão — fazer via espelho");

    const missing = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: "nope",
      comment: "x",
      sessionID: "s1",
      role: "agent",
    });
    expect(missing.ok).toBe(false);
  });

  test("resolveDiscussion requires the closing comment and a thread-local replyTo", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    const empty = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "   ",
      sessionID: "s1",
      role: "agent",
    });
    expect(empty.ok).toBe(false);

    const badReply = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "x",
      sessionID: "s1",
      role: "agent",
      replyTo: "nope",
    });
    expect(badReply.ok).toBe(false);
    // Still open: nothing was written.
    expect(listDiscussions(db, created.plan.id, "open")).toHaveLength(1);
  });

  test("re-resolving a legacy resolved discussion (no comments) seeds the closing comment", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");
    // Simulate a v16 row resolved before the thread existed.
    db.prepare("UPDATE plan_discussions SET status = 'resolved', resolved_at = ? WHERE id = ?").run(
      "2026-12-28T21:08:00.000Z",
      first.id,
    );

    const seeded = resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "backfill: alignment fixed",
      sessionID: "s1",
      role: "user",
    });
    expect(seeded.ok).toBe(true);
    const thread = listDiscussions(db, created.plan.id)[0];
    expect(thread?.comments).toHaveLength(1);
    expect(thread?.comments?.[0]?.text).toBe("backfill: alignment fixed");
    expect(thread?.comments?.[0]?.role).toBe("user");
  });

  test("reopenDiscussion marks it open again and clears resolved_at", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    const added = addDiscussion(db, { id: created.plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "comportamento intencional",
      sessionID: "s1",
      role: "agent",
    });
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

describe("discussion threads (v17)", () => {
  test("addComment grows the thread with role, provenance and reply_to", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "o botão está desalinhado", sessionID: "s1" });
    const first = listDiscussions(db, created.plan.id)[0];
    if (!first) throw new Error("discussion not recorded");

    // reply_to = null means "replying to the root".
    const root = addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "alinhamento corrigido",
      sessionID: "s1",
      role: "agent",
    });
    if (!root.ok) throw new Error(root.error);
    const rootComment = listDiscussions(db, created.plan.id)[0]?.comments?.[0];
    if (!rootComment) throw new Error("comment not recorded");
    expect(rootComment.reply_to).toBeNull();

    // A second comment answers the first one by id.
    const nested = addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "conferido no desktop",
      sessionID: "s2",
      role: "user",
      replyTo: rootComment.id,
    });
    if (!nested.ok) throw new Error(nested.error);
    const thread = listDiscussions(db, created.plan.id)[0];
    expect(thread?.comments).toHaveLength(2);
    expect(thread?.comments?.[0]?.text).toBe("alinhamento corrigido");
    expect(thread?.comments?.[0]?.role).toBe("agent");
    expect(thread?.comments?.[1]?.reply_to).toBe(rootComment.id);
    expect(thread?.comments?.[1]?.role).toBe("user");
    expect(thread?.comments?.[1]?.session_id).toBe("s2");
    // getPlan embeds the thread too.
    const plan = getPlan(db, created.plan.id);
    expect(plan?.discussions?.[0]?.comments).toHaveLength(2);
  });

  test("addComment rejects empty text, unknown discussion, resolved threads and foreign reply_to", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question one", sessionID: "s1" });
    addDiscussion(db, { id: created.plan.id, text: "question two", sessionID: "s1" });
    const discussions = listDiscussions(db, created.plan.id);
    const first = discussions[0];
    const second = discussions[1];
    if (!first || !second) throw new Error("discussions not recorded");

    const empty = addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "  ",
      sessionID: "s1",
      role: "agent",
    });
    expect(empty.ok).toBe(false);

    const missing = addComment(db, {
      id: created.plan.id,
      discussionID: "nope",
      text: "x",
      sessionID: "s1",
      role: "agent",
    });
    expect(missing.ok).toBe(false);

    // reply_to never crosses threads: a comment id from ANOTHER discussion is refused.
    addComment(db, {
      id: created.plan.id,
      discussionID: second.id,
      text: "comment of the second thread",
      sessionID: "s1",
      role: "agent",
    });
    const secondComment = listDiscussions(db, created.plan.id)[1]?.comments?.[0];
    if (!secondComment) throw new Error("second-thread comment not recorded");
    const cross = addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "x",
      sessionID: "s1",
      role: "agent",
      replyTo: secondComment.id,
    });
    expect(cross.ok).toBe(false);

    // A resolved thread refuses mid-thread comments (reopen first).
    resolveDiscussion(db, {
      id: created.plan.id,
      discussionID: first.id,
      comment: "fechado",
      sessionID: "s1",
      role: "agent",
    });
    const onResolved = addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "mais um",
      sessionID: "s1",
      role: "agent",
    });
    expect(onResolved.ok).toBe(false);
  });

  test("threads of different discussions stay separate and delete with the plan", () => {
    const db = open();
    const created = savePlan(db, { ...base, body: "# Plan\n\n- [ ] One\n" });
    if (!created.ok) throw new Error(created.error);
    addDiscussion(db, { id: created.plan.id, text: "question one", sessionID: "s1" });
    addDiscussion(db, { id: created.plan.id, text: "question two", sessionID: "s1" });
    const discussions = listDiscussions(db, created.plan.id);
    const first = discussions[0];
    const second = discussions[1];
    if (!first || !second) throw new Error("discussions not recorded");
    addComment(db, {
      id: created.plan.id,
      discussionID: first.id,
      text: "answer one",
      sessionID: "s1",
      role: "agent",
    });
    addComment(db, {
      id: created.plan.id,
      discussionID: second.id,
      text: "answer two",
      sessionID: "s1",
      role: "user",
    });

    const deleted = deletePlan(db, created.plan.id);
    expect(deleted.ok).toBe(true);
    // No orphan rows: discussions and their comments are gone with the plan.
    const orphanDiscussions = db
      .prepare("SELECT COUNT(*) AS n FROM plan_discussions WHERE plan_id = ?")
      .get(created.plan.id) as { n?: number };
    const orphanComments = db
      .prepare(
        `SELECT COUNT(*) AS n FROM discussion_comments WHERE discussion_id IN
         (SELECT id FROM plan_discussions)`,
      )
      .get() as { n?: number };
    expect(orphanDiscussions?.n).toBe(0);
    expect(orphanComments?.n).toBe(0);
  });
});

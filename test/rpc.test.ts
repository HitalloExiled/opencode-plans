/**
 * RPC handler tests — the server-side path the panel uses.
 *
 * A throwaway `$PLANS_DB` and a fake plugin context exercise the real store
 * and handlers, including the synthetic notification to the session.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "plans-rpc-"));
process.env.PLANS_DB = join(dir, "plans.db");

const { createRpcHandlers } = await import("../src/server/rpc");
const {
  addDiscussion,
  addWorkItemDep,
  createProduct,
  createRun,
  createRunItem,
  createWorkItem,
  listDiscussions,
  requireStore,
  savePlan,
  setRunStatus,
  setWorkItemStatus,
} = await import("../src/server/store");
const { bodyWithoutSteps } = await import("../src/server/plan-body");
const { onPlanChange } = await import("../src/server/plan-events");
const {
  saveTool,
  progressTool,
  statusTool,
  getTool,
  linkTool,
  moveTool,
  addDiscussionTool,
  commentTool,
  resolveDiscussionTool,
} = await import("../plans");

type SyntheticInput = {
  sessionID: string;
  text: string;
  description?: string;
  resume?: boolean;
  metadata?: Record<string, unknown>;
};

const notifications: SyntheticInput[] = [];

// The move resolves the TARGET session's project (session.get) and creates a
// session for a project target (session.create). A small registry backs both so
// the tests can steer where a move lands.
type FakeSession = { id: string; projectID: string; location: { directory: string } };
const sessionRegistry = new Map<string, FakeSession>([
  ["s1", { id: "s1", projectID: "p1", location: { directory: "/tmp/p1" } }],
  ["s2", { id: "s2", projectID: "p1", location: { directory: "/tmp/p1" } }],
  // A duplicate stamp: project p2, the SAME folder as p1.
  ["s3", { id: "s3", projectID: "p2", location: { directory: "/tmp/p1" } }],
  // A genuinely different project/directory.
  ["sFar", { id: "sFar", projectID: "p9", location: { directory: "/tmp/far" } }],
]);
let createdSessions = 0;
const sessionApi = {
  async synthetic(input: SyntheticInput) {
    notifications.push(input);
    return {};
  },
  async get({ sessionID }: { sessionID: string }) {
    return sessionRegistry.get(sessionID) ?? null;
  },
  async create(input: { location: { directory: string } }) {
    createdSessions += 1;
    const id = `created-${createdSessions}`;
    const directory = input.location.directory;
    const projectID = directory === "/tmp/far" ? "p9" : directory === "/tmp/p1" ? "p1" : "pNew";
    const session: FakeSession = { id, projectID, location: { directory } };
    sessionRegistry.set(id, session);
    return session;
  },
};

const ctx = {
  location: { project: { id: "p1", canonical: "/tmp/p1" }, directory: "/tmp/p1" },
  // plans.get resolves its render locale from storage (GUI-written); the fake
  // context pins pt-br so the tool-output assertions below stay in PT-BR.
  storage: {
    async get() {
      return "pt-br";
    },
  },
  session: sessionApi,
};

const handlers = createRpcHandlers(ctx as never);

// The RPC type expects a per-call context as the second argument; these tests
// bind the fake context once in `createRpcHandlers`, so erase that parameter.
type Unary<F> = F extends (input: infer I, ...rest: any[]) => infer R ? (input: I) => R : never;
const h = handlers as unknown as { [K in keyof typeof handlers]: Unary<(typeof handlers)[K]> };

// A project in a different directory.
const ctxFar = {
  location: { project: { id: "p9", canonical: "/tmp/far" }, directory: "/tmp/far" },
  session: sessionApi,
};
const hf = createRpcHandlers(ctxFar as never) as unknown as {
  [K in keyof typeof handlers]: Unary<(typeof handlers)[K]>;
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const makePlan = async (body = "# Plan\n\n- [ ] One\n- [ ] Two\n", sessionID = "s1") => {
  const store = await requireStore();
  const saved = savePlan(store.db, {
    body,
    projectID: "p1",
    projectDirectory: "/tmp/p1",
    sessionID,
  });
  if (!saved.ok) throw new Error(saved.error);
  return saved.plan;
};

describe("plans RPC handlers", () => {
  test("list and get return the panel shape for the current project", async () => {
    const plan = await makePlan();
    const list = await h.list({ status: "all", scope: "session", sessionID: "s1" });
    expect(list.some((item) => item.id === plan.id)).toBe(true);
    const found = await h.get(plan.id);
    expect(found?.id).toBe(plan.id);
    expect(found?.steps).toHaveLength(2);
  });

  test("get embeds the plan's discussions with provenance", async () => {
    const plan = await makePlan();
    const store = await requireStore();
    const added = addDiscussion(store.db, { id: plan.id, text: "open question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);

    const found = await h.get(plan.id);
    expect(found?.discussions).toHaveLength(1);
    expect(found?.discussions?.[0]?.text).toBe("open question");
    expect(found?.discussions?.[0]?.status).toBe("open");
    // Provenance: the session the discussion arose in; no step.
    expect(found?.discussions?.[0]?.sessionID).toBe("s1");
    expect(found?.discussions?.[0]?.stepID).toBeUndefined();
  });

  test("resolveDiscussion handler resolves and returns the plan", async () => {
    const plan = await makePlan();
    const store = await requireStore();
    const added = addDiscussion(store.db, { id: plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const [open] = listDiscussions(store.db, plan.id, "open");
    if (!open) throw new Error("discussion not recorded");

    const result = await h.resolveDiscussion({
      id: plan.id,
      discussionID: open.id,
      comment: "comportamento intencional",
    });
    expect(result.ok).toBe(true);
    const discussions = result.ok ? (result.plan?.discussions ?? []) : [];
    expect(discussions).toHaveLength(1);
    expect(discussions[0]?.status).toBe("resolved");
    expect(discussions[0]?.resolvedAt).toBeTruthy();
    // The closing comment IS the outcome, in the thread.
    expect(discussions[0]?.comments).toHaveLength(1);
    expect(discussions[0]?.comments?.[0]?.text).toBe("comportamento intencional");
    expect(discussions[0]?.comments?.[0]?.role).toBe("user");
  });

  test("addDiscussion handler opens a discussion and nudges the session", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    const result = await h.addDiscussion({ id: plan.id, text: "which storage?", sessionID: "s1", locale: "pt-br" });
    expect(result.ok).toBe(true);
    const discussions = result.ok ? (result.plan?.discussions ?? []) : [];
    expect(discussions).toHaveLength(1);
    expect(discussions[0]?.text).toBe("which storage?");
    expect(discussions[0]?.status).toBe("open");
    expect(discussions[0]?.sessionID).toBe("s1");

    // The nudge follows the convention of the other updates: a synthetic
    // message to the plan's session with the localized copy, the plan title
    // and the question excerpt.
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.sessionID).toBe("s1");
    expect(notifications[0]?.text).toContain("abriu uma discussão");
    expect(notifications[0]?.text).toContain("which storage?");
    expect(notifications[0]?.description).toContain("Abriu uma discussão");
    expect(notifications[0]?.metadata).toMatchObject({ source: "plans", planID: plan.id });

    // The excerpt clamps long questions (~80 chars) instead of pasting them.
    notifications.length = 0;
    const long = "x".repeat(120);
    const second = await h.addDiscussion({ id: plan.id, text: long, sessionID: "s1", locale: "pt-br" });
    expect(second.ok).toBe(true);
    expect(notifications[0]?.text).toContain("…");
    expect(notifications[0]?.text).not.toContain(long);
  });

  test("addDiscussion rejects an unknown plan", async () => {
    const result = await h.addDiscussion({ id: "nope", text: "question" });
    expect(result.ok).toBe(false);
  });

  test("discussion comment/resolve/reopen nudge the plan's session", async () => {
    const plan = await makePlan();
    const store = await requireStore();
    const added = addDiscussion(store.db, { id: plan.id, text: "question", sessionID: "s1" });
    if (!added.ok) throw new Error(added.error);
    const [open] = listDiscussions(store.db, plan.id, "open");
    if (!open) throw new Error("discussion not recorded");

    notifications.length = 0;
    await h.comment({ id: plan.id, discussionID: open.id, text: "interim note", sessionID: "s1", locale: "en-us" });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.sessionID).toBe("s1");
    expect(notifications[0]?.text).toContain("commented on a discussion");
    expect(notifications[0]?.text).toContain("interim note");

    // No sessionID: the provenance falls back to the plan's session.
    notifications.length = 0;
    await h.resolveDiscussion({ id: plan.id, discussionID: open.id, comment: "agreed" });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.sessionID).toBe("s1");
    expect(notifications[0]?.text).toContain("resolved a discussion");
    expect(notifications[0]?.text).toContain("agreed");

    notifications.length = 0;
    await h.reopenDiscussion({ id: plan.id, discussionID: open.id });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.text).toContain("reopened a discussion");
  });

  test("list scopes session and project", async () => {
    const mine = await makePlan(undefined, "s1");
    const other = await makePlan("# Other\n\n- [ ] X\n", "s2");

    const session = await h.list({ status: "all", scope: "session", sessionID: "s1" });
    expect(session.some((item) => item.id === mine.id)).toBe(true);
    expect(session.some((item) => item.id === other.id)).toBe(false);

    const project = await h.list({ status: "all", scope: "project" });
    expect(project.some((item) => item.id === mine.id)).toBe(true);
    expect(project.some((item) => item.id === other.id)).toBe(true);
  });

  test("list scope all ignores project and session, and counts the same set", async () => {
    const here = await makePlan(undefined, "s1");
    const store = await requireStore();
    const elsewhere = savePlan(store.db, {
      body: "# Elsewhere\n\n- [ ] Y\n",
      projectID: "p2",
      projectDirectory: "/tmp/p2",
      sessionID: "s9",
    });
    if (!elsewhere.ok) throw new Error(elsewhere.error);

    const all = await h.list({ status: "all", scope: "all" });
    expect(all.some((item) => item.id === here.id)).toBe(true);
    expect(all.some((item) => item.id === elsewhere.plan.id)).toBe(true);

    const project = await h.list({ status: "all", scope: "project" });
    expect(project.some((item) => item.id === elsewhere.plan.id)).toBe(false);

    const page = await h.list({ status: "all", scope: "all", limit: 1, offset: 1 });
    expect(page).toHaveLength(1);

    const total = await h.count({ status: "all", scope: "all" });
    expect(total).toBe(all.length);
  });

  test("setStep updates progress and notifies the session", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    const result = await h.setStep({
      id: plan.id,
      stepID: "s1",
      status: "done",
      sessionID: "s1",
      locale: "pt-br",
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.plan?.steps.find((step) => step.id === "s1")?.status).toBe("done");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.sessionID).toBe("s1");
    expect(notifications[0]?.text).toContain("concluído");
    expect(notifications[0]?.text).toContain("1/2");
    expect(notifications[0]?.description).toContain("Concluiu");
    expect(notifications[0]?.resume).toBe(false);
  });

  test("setStep doing notifies and is reflected in the plan", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    const result = await h.setStep({
      id: plan.id,
      stepID: "s2",
      status: "doing",
      sessionID: "s1",
      locale: "pt-br",
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.plan?.steps.find((step) => step.id === "s2")?.status).toBe("doing");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.text).toContain("em andamento");
    expect(notifications[0]?.description).toContain("Iniciou");
  });

  test("setStep notifies the plan's own session", async () => {
    const plan = await makePlan(undefined, "s2");
    notifications.length = 0;

    const result = await h.setStep({
      id: plan.id,
      stepID: "s1",
      status: "done",
      sessionID: "s1",
    });

    expect(result.ok).toBe(true);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.sessionID).toBe("s2");
  });

  test("setStep reopens a doing step as todo", async () => {
    const plan = await makePlan();
    await h.setStep({ id: plan.id, stepID: "s1", status: "doing", sessionID: "s1" });
    notifications.length = 0;

    const result = await h.setStep({
      id: plan.id,
      stepID: "s1",
      status: "todo",
      sessionID: "s1",
      locale: "pt-br",
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.plan?.steps.find((step) => step.id === "s1")?.status).toBe("todo");
    expect(notifications[0]?.description).toContain("Reabriu");
  });

  test("update can archive and reopen", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    const archived = await h.update({
      id: plan.id,
      status: "archived",
      sessionID: "s1",
      locale: "pt-br",
    });
    expect(archived.ok).toBe(true);
    expect(archived.ok && archived.plan?.status).toBe("archived");
    expect(notifications[0]?.text).toContain("arquivado");
    expect(notifications[0]?.description).toContain("Arquivou");

    const reopened = await h.update({
      id: plan.id,
      status: "active",
      sessionID: "s1",
      locale: "pt-br",
    });
    expect(reopened.ok).toBe(true);
    expect(reopened.ok && reopened.plan?.status).toBe("active");
  });

  test("remove deletes the plan and notifies", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    const removed = await h.remove({ id: plan.id, sessionID: "s1", locale: "pt-br" });
    expect(removed.ok).toBe(true);
    expect(notifications[0]?.text).toContain("removeu");
    expect(notifications[0]?.description).toContain("Removeu");
    expect(await h.get(plan.id)).toBeNull();
  });

  test("move changes the session and notifies the destination", async () => {
    const plan = await makePlan(undefined, "s1");
    notifications.length = 0;

    const moved = await h.move({ id: plan.id, sessionID: "s2", locale: "pt-br" });
    expect(moved.ok).toBe(true);
    expect(moved.ok && moved.plan?.sessionID).toBe("s2");
    expect(notifications[0]?.sessionID).toBe("s2");
    expect(notifications[0]?.description).toContain("Moveu");

    const session1 = await h.list({ status: "all", scope: "session", sessionID: "s1" });
    expect(session1.some((item) => item.id === plan.id)).toBe(false);

    const session2 = await h.list({ status: "all", scope: "session", sessionID: "s2" });
    expect(session2.some((item) => item.id === plan.id)).toBe(true);
  });

  test("save creates a plan and preserves step status on edit", async () => {
    const created = await h.save({
      title: "Draft",
      body: "# Draft\n\n## Passos\n\n- [ ] A\n- [ ] B\n",
      steps: ["A", "B"],
      sessionID: "s1",
    });
    expect(created.ok).toBe(true);
    if (!created.ok || !created.plan) throw new Error("plan not created");
    const id = created.plan.id;

    const done = await h.setStep({ id, stepID: "s1", status: "done", sessionID: "s1" });
    expect(done.ok).toBe(true);

    const updated = await h.save({
      id,
      title: "Draft v2",
      body: "# Draft v2\n\n## Passos\n\n- [ ] A\n- [ ] B\n- [ ] C\n",
      steps: ["A", "B", "C"],
      sessionID: "s1",
    });
    expect(updated.ok).toBe(true);
    expect(updated.ok && updated.plan?.title).toBe("Draft v2");
    expect(updated.ok && updated.plan?.steps).toHaveLength(3);
    expect(updated.ok && updated.plan?.steps.find((step) => step.id === "s1")?.status).toBe("done");
  });

  test("save rejects a plan from another session", async () => {
    const plan = await makePlan(undefined, "s2");
    const result = await h.save({
      id: plan.id,
      title: "Hijack",
      body: "# Hijack\n\n## Passos\n\n- [ ] A\n",
      steps: ["A"],
      sessionID: "s1",
    });
    expect(result.ok).toBe(false);
  });

  test("save preserves arbitrary body sections and hides the step section from the detail", async () => {
    const body = [
      "# Sections",
      "",
      "## Objetivo",
      "Manter o corpo editável.",
      "",
      "## Critérios",
      "- funciona",
      "",
      "## Limitações",
      "- nenhuma",
      "",
      "## Passos",
      "",
      "- [ ] A",
      "- [ ] B",
      "",
    ].join("\n");
    const created = await h.save({
      title: "Sections",
      body,
      steps: ["A", "B"],
      sessionID: "s1",
    });
    expect(created.ok).toBe(true);
    if (!created.ok || !created.plan) throw new Error("plan not created");
    const id = created.plan.id;

    const found = await h.get(id);
    expect(found).not.toBeNull();
    const without = bodyWithoutSteps(found!.body);
    expect(without).toContain("## Critérios");
    expect(without).toContain("## Limitações");
    expect(without).not.toContain("## Passos");
    expect(without).not.toContain("- [ ] A");

    const edited = body.replace("## Limitações", "## Riscos\n- baixo\n\n## Limitações");
    const updated = await h.save({
      id,
      title: "Sections v2",
      body: edited,
      steps: ["A", "B"],
      sessionID: "s1",
    });
    expect(updated.ok).toBe(true);
    const after = await h.get(id);
    expect(after).not.toBeNull();
    expect(bodyWithoutSteps(after!.body)).toContain("## Riscos");
  });

  test("notifications fall back to en-us when the locale is missing or unknown", async () => {
    const plan = await makePlan();
    notifications.length = 0;

    await h.setStep({ id: plan.id, stepID: "s1", status: "done", sessionID: "s1" });
    expect(notifications[0]?.text).toContain("done");
    expect(notifications[0]?.description).toContain("Completed");

    notifications.length = 0;
    await h.setStep({
      id: plan.id,
      stepID: "s2",
      status: "todo",
      sessionID: "s1",
      locale: "fr-fr",
    });
    expect(notifications[0]?.text).toContain("pending");
    expect(notifications[0]?.description).toContain("Reopened");
  });

  test("save rejects revising a running plan with the localized guard message", async () => {
    const plan = await makePlan();
    const running = await h.update({ id: plan.id, status: "running", sessionID: "s1" });
    expect(running.ok).toBe(true);

    const rejected = await h.save({
      id: plan.id,
      title: "Changed",
      body: "# Changed\n\n## Passos\n\n- [ ] A\n",
      steps: ["A"],
      sessionID: "s1",
      locale: "en-us",
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.ok === false && rejected.error).toContain("executing");
    expect(rejected.ok === false && rejected.error).toContain("Pause");

    // The panel editor passes its locale, so PT-BR users get the PT message.
    const pt = await h.save({
      id: plan.id,
      title: "Changed",
      body: "# Changed\n\n## Passos\n\n- [ ] A\n",
      steps: ["A"],
      sessionID: "s1",
      locale: "pt-br",
    });
    expect(pt.ok).toBe(false);
    expect(pt.ok === false && pt.error).toContain("execução");
  });

  test("a status-only update is never blocked, even while running (the pause path)", async () => {
    const plan = await makePlan();
    await h.update({ id: plan.id, status: "running", sessionID: "s1" });

    const paused = await h.update({
      id: plan.id,
      status: "active",
      sessionID: "s1",
      silent: true,
    });
    expect(paused.ok).toBe(true);
    expect(paused.ok && paused.plan?.status).toBe("active");
  });
});

describe("plans.progress tool guards", () => {
  const toolCtx = { sessionID: "s1", messageID: "m1" } as never;
  const run = (input: Record<string, unknown>) =>
    progressTool(ctx as never).execute(input as never, toolCtx);

  test("marks a step by stepID and plans.get exposes its id", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, stepID: "s1", stepStatus: "doing" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Plano atualizado");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    expect(detail.content).toContain("- [~] (s1) One");
    expect(detail.content).toContain("- [ ] (s2) Two");
  });

  test("marks a step by stepText", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, stepText: "Two", stepStatus: "done" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Plano atualizado");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    expect(detail.content).toContain("- [x] (s2) Two");
  });

  test("progress needs a step reference", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, stepStatus: "doing" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("informe stepID ou stepText");
  });

  test("progress does not edit text; revising goes through plans.save", async () => {
    const plan = await makePlan();
    // body is no longer a parameter: a progress call carrying only a body is
    // rejected — it never reaches the store.
    const result = await run({ id: plan.id, body: "# Plan\n\n- [x] Uno\n- [ ] Two\n" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("informe stepID ou stepText");
  });
});

describe("plans.status tool guards", () => {
  const toolCtx = { sessionID: "s1", messageID: "m1" } as never;
  const run = (input: Record<string, unknown>) =>
    statusTool(ctx as never).execute(input as never, toolCtx);

  test("sets the lifecycle status", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, value: "running" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Plano atualizado");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    expect(detail.content).toContain("running");
  });

  test("status does not touch content or steps", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, value: "done" });
    expect(result.content).not.toContain("❌");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    // Steps are all done (the plan finishing marks them) and the title is intact.
    expect(detail.content).toContain("- [x] (s1) One");
    expect(detail.content).toContain("- [x] (s2) Two");
    expect(detail.content).toContain("Plan");
  });
});

describe("plans discussion tool guards", () => {
  const toolCtx = { sessionID: "s1", messageID: "m1" } as never;
  const addRun = (input: Record<string, unknown>) =>
    addDiscussionTool(ctx as never).execute(input as never, toolCtx);
  const resolveRun = (input: Record<string, unknown>) =>
    resolveDiscussionTool(ctx as never).execute(input as never, toolCtx);
  const commentRun = (input: Record<string, unknown>) =>
    commentTool(ctx as never).execute(input as never, toolCtx);

  test("addDiscussion records an open discussion and plans.get exposes it", async () => {
    const plan = await makePlan();
    const result = await addRun({ id: plan.id, text: "Should this use a worktree?" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Discussão registrada");
    // The summary badge counts the open discussion.
    expect(result.content).toContain("1 discussão aberta");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    expect(detail.content).toContain("Discussões:");
    expect(detail.content).toContain("Should this use a worktree?");
    expect(detail.content).toContain("aberta");
    expect(detail.content).toContain("plans.resolveDiscussion");
  });

  test("addDiscussion rejects another session's plan", async () => {
    const plan = await makePlan("# Plan\n\n- [ ] One\n", "s2");
    const result = await addRun({ id: plan.id, text: "x" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("outra sessão");
  });

  test("addDiscussion rejects empty text", async () => {
    const plan = await makePlan();
    const result = await addRun({ id: plan.id, text: "   " });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("vazia");
  });

  test("resolveDiscussion marks it resolved and the badge clears", async () => {
    const plan = await makePlan();
    await addRun({ id: plan.id, text: "question" });
    const store = await requireStore();
    const [open] = listDiscussions(store.db, plan.id, "open");
    if (!open) throw new Error("discussion not recorded");

    const result = await resolveRun({
      id: plan.id,
      discussionID: open.id,
      comment: "combinamos seguir com o worktree",
    });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Discussão resolvida");
    // No open discussions left: the badge is gone and the section is not shown.
    expect(result.content).not.toContain("discussão aberta");

    const detail = await getTool(ctx as never).execute({ id: plan.id } as never, toolCtx);
    // Default read is open-only: the resolved thread collapses to a localized
    // count mention; the closing comment is not dumped into the context.
    expect(detail.content).toContain("Discussões:");
    expect(detail.content).toContain("Discussão fechada: 1");
    expect(detail.content).not.toContain("combinamos seguir com o worktree");
    expect(detail.content).not.toContain("Resolva com plans.resolveDiscussion");

    // discussions='all' restores the full thread (the outcome lives there).
    const full = await getTool(ctx as never).execute(
      { id: plan.id, discussions: "all" } as never,
      toolCtx,
    );
    expect(full.content).toContain("resolvida");
    expect(full.content).toContain("combinamos seguir com o worktree");
    expect(full.content).not.toContain("Discussão fechada");
  });

  test("resolveDiscussion rejects an unknown discussion", async () => {
    const plan = await makePlan();
    const result = await resolveRun({ id: plan.id, discussionID: "nope", comment: "x" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("não encontrada");
  });

  test("comment posts to the thread and resolved threads refuse new comments", async () => {
    const plan = await makePlan();
    await addRun({ id: plan.id, text: "question" });
    const store = await requireStore();
    const [open] = listDiscussions(store.db, plan.id, "open");
    if (!open) throw new Error("discussion not recorded");

    const result = await commentRun({ id: plan.id, discussionID: open.id, text: "alinhamento corrigido" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Comentário postado");

    await resolveRun({ id: plan.id, discussionID: open.id, comment: "fechado" });
    const after = await commentRun({ id: plan.id, discussionID: open.id, text: "mais um" });
    expect(after.content).toContain("❌");
    expect(after.content).toContain("resolvida");
  });
});

describe("plans completion guard (warn on done)", () => {
  const toolCtx = { sessionID: "s1", messageID: "m1" } as never;
  const addRun = (input: Record<string, unknown>) =>
    addDiscussionTool(ctx as never).execute(input as never, toolCtx);
  const statusRun = (input: Record<string, unknown>) =>
    statusTool(ctx as never).execute(input as never, toolCtx);
  const progressRun = (input: Record<string, unknown>) =>
    progressTool(ctx as never).execute(input as never, toolCtx);

  test("plans.status done with open discussions warns but does not block", async () => {
    const plan = await makePlan();
    await addRun({ id: plan.id, text: "open question" });
    const result = await statusRun({ id: plan.id, value: "done" });
    // Concluding is allowed (not blocked) ...
    expect(result.content).not.toContain("❌");
    // ... but the open discussion is surfaced as a warning.
    expect(result.content).toContain("⚠");
    expect(result.content).toContain("1 discussão aberta");
    expect(result.content).toContain("plans.resolveDiscussion");
  });

  test("plans.status done without open discussions has no warning", async () => {
    const plan = await makePlan();
    const result = await statusRun({ id: plan.id, value: "done" });
    expect(result.content).not.toContain("❌");
    expect(result.content).not.toContain("⚠");
  });

  test("the last step auto-finishes the plan and warns about open discussions", async () => {
    const plan = await makePlan("# Plan\n\n- [ ] Only\n");
    await addRun({ id: plan.id, text: "open question" });
    const result = await progressRun({ id: plan.id, stepID: "s1", stepStatus: "done" });
    expect(result.content).not.toContain("❌");
    // The single step finishing auto-marks the plan done.
    expect(result.content).toContain("[done]");
    expect(result.content).toContain("⚠");
    expect(result.content).toContain("plans.resolveDiscussion");
  });
});

describe("plan change events", () => {
  type Change = { sessionID: string; planID?: string | undefined };

  const collect = () => {
    const changes: Change[] = [];
    const off = onPlanChange((change) => changes.push(change));
    return { changes, off };
  };

  test("save, setStep, move and remove publish the affected sessions", async () => {
    const { changes, off } = collect();
    try {
      const created = await h.save({
        title: "Events",
        body: "# Events\n\n## Passos\n\n- [ ] A\n- [ ] B\n",
        steps: ["A", "B"],
        sessionID: "s1",
      });
      if (!created.ok || !created.plan) throw new Error("plan not created");
      const id = created.plan.id;
      expect(changes).toEqual([{ sessionID: "s1", planID: id }]);

      changes.length = 0;
      await h.setStep({ id, stepID: "s1", status: "done", sessionID: "s1" });
      expect(changes).toEqual([{ sessionID: "s1", planID: id }]);

      changes.length = 0;
      await h.move({ id, sessionID: "s2" });
      expect(changes).toEqual([
        { sessionID: "s1", planID: id },
        { sessionID: "s2", planID: id },
      ]);

      changes.length = 0;
      await h.remove({ id, sessionID: "s2" });
      expect(changes).toEqual([{ sessionID: "s2", planID: id }]);
    } finally {
      off();
    }
  });

  test("plans.save from the agent publishes the tool's session", async () => {
    const { changes, off } = collect();
    try {
      const result = await saveTool(ctx as never).execute(
        {
          title: "From the agent",
          body: "# From the agent\n\n## Passos\n\n- [ ] A\n",
          steps: ["A"],
        } as never,
        { sessionID: "s3", messageID: "m1" } as never,
      );
      expect(result.content).toContain("Plano salvo");
      expect(changes).toHaveLength(1);
      expect(changes[0]?.sessionID).toBe("s3");
      expect(changes[0]?.planID).toBeTruthy();
    } finally {
      off();
    }
  });

  test("a failed write publishes nothing", async () => {
    const { changes, off } = collect();
    try {
      const missing = await h.update({ id: "nope", status: "archived" });
      expect(missing.ok).toBe(false);
      expect(changes).toEqual([]);
    } finally {
      off();
    }
  });
});

describe("work graph RPC", () => {
  test("returns nodes with plan progress and the edges with their kind", async () => {
    const store = await requireStore();
    const product = createProduct(store.db, { name: "Graph", repos: [{ directory: "/tmp/graph" }] });
    if (!product.ok) throw new Error(product.error);
    const a = createWorkItem(store.db, { productID: product.product.id, title: "A" });
    const b = createWorkItem(store.db, { productID: product.product.id, title: "B" });
    if (!a.ok || !b.ok) throw new Error("items");
    addWorkItemDep(store.db, { itemID: b.item.id, blocksID: a.item.id });
    // A is dropped, so B can be planned.
    setWorkItemStatus(store.db, { id: a.item.id, status: "dropped" });
    const plan = savePlan(store.db, {
      body: "# B plan\n\n- [ ] one",
      projectID: "p1",
      projectDirectory: "/tmp/graph",
      sessionID: "s1",
      workItemID: b.item.id,
    });
    if (!plan.ok) throw new Error(plan.error);

    const graph = await h.getWorkGraph({ productID: product.product.id });
    expect(graph.nodes.map((node) => node.id).sort()).toEqual([a.item.id, b.item.id].sort());
    const nodeB = graph.nodes.find((node) => node.id === b.item.id);
    expect(nodeB?.plan).toEqual({
      id: plan.plan.id,
      title: "B plan",
      status: "active",
      done: 0,
      total: 1,
    });
    expect(graph.edges).toEqual([{ itemID: b.item.id, blocksID: a.item.id, kind: "explicit" }]);
  });
});

describe("product RPC", () => {
  test("creates without repositories, then renames it", async () => {
    const created = await h.createProduct({ name: "  Empty  " });
    expect(created.ok).toBe(true);
    if (!created.ok || !created.product) return;
    expect(created.product.name).toBe("Empty");
    expect(created.product.repos).toEqual([]);

    const updated = await h.updateProduct({
      id: created.product.id,
      name: "Empty 2",
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok || !updated.product) return;
    expect(updated.product.name).toBe("Empty 2");
  });
});

describe("work item without repository", () => {
  test("creates it in the product with no repo", async () => {
    const created = await h.createProduct({ name: "No repo items" });
    if (!created.ok || !created.product) throw new Error("product");
    const saved = await h.saveWorkItem({ productID: created.product.id, title: "No repo need" });
    expect(saved.ok).toBe(true);
    if (!saved.ok || !saved.item) return;
    expect(saved.item.title).toBe("No repo need");
    expect(saved.item.repoID).toBeUndefined();
  });
});

describe("setPlanWorkItem", () => {
  test("adopts a saved plan into an item, then unlinks it", async () => {
    const created = await h.createProduct({ name: "Adoption" });
    if (!created.ok || !created.product) throw new Error("product");
    const saved = await h.saveWorkItem({ productID: created.product.id, title: "Adopt me" });
    if (!saved.ok || !saved.item) throw new Error("item");
    const plan = await makePlan("# Adopted\n\n- [ ] One\n");

    const linked = await h.setPlanWorkItem({ id: plan.id, workItemID: saved.item.id });
    expect(linked.ok).toBe(true);
    const detail = await h.getWorkItem({ id: saved.item.id });
    expect(detail?.plan?.id).toBe(plan.id);

    const unlinked = await h.setPlanWorkItem({ id: plan.id, workItemID: null });
    expect(unlinked.ok).toBe(true);
    const after = await h.getWorkItem({ id: saved.item.id });
    expect(after?.plan ?? null).toBeNull();
  });

  test("refuses an item another plan already owns", async () => {
    const created = await h.createProduct({ name: "Adoption clash" });
    if (!created.ok || !created.product) throw new Error("product");
    const saved = await h.saveWorkItem({ productID: created.product.id, title: "Clash" });
    if (!saved.ok || !saved.item) throw new Error("item");
    const first = await makePlan("# First\n\n- [ ] One\n");
    const second = await makePlan("# Second\n\n- [ ] One\n");

    expect((await h.setPlanWorkItem({ id: first.id, workItemID: saved.item.id })).ok).toBe(true);
    const clash = await h.setPlanWorkItem({ id: second.id, workItemID: saved.item.id });
    expect(clash.ok).toBe(false);
    expect((await h.getWorkItem({ id: saved.item.id }))?.plan?.id).toBe(first.id);
  });
});

describe("planning gate (tool and RPC)", () => {
  async function setupItems(repo = "/tmp/gate") {
    const store = await requireStore();
    const product = createProduct(store.db, { name: "Gate", repos: [{ directory: repo }] });
    if (!product.ok) throw new Error(product.error);
    const dep = createWorkItem(store.db, { productID: product.product.id, title: "Dep" });
    if (!dep.ok) throw new Error(dep.error);
    const item = createWorkItem(store.db, { productID: product.product.id, title: "Item" });
    if (!item.ok) throw new Error(item.error);
    const added = addWorkItemDep(store.db, { itemID: item.item.id, blocksID: dep.item.id });
    if (!added.ok) throw new Error(added.error);
    return { store, item: item.item, dep: dep.item };
  }

  test("RPC save rejects a plan for an item with a pending dependency", async () => {
    const { item } = await setupItems("/tmp/gate-save");
    const result = await h.save({
      title: "Item plan",
      body: "# Item plan\n\n- [ ] one",
      sessionID: "s1",
      workItemID: item.id,
    });
    expect(result).toEqual({ ok: false, error: "depende de Dep, que ainda não foi mergeado" });
  });

  test("RPC save accepts the plan once the dependency is dropped", async () => {
    const { store, item, dep } = await setupItems("/tmp/gate-save-2");
    setWorkItemStatus(store.db, { id: dep.id, status: "dropped" });
    const result = await h.save({
      title: "Item plan",
      body: "# Item plan\n\n- [ ] one",
      sessionID: "s1",
      workItemID: item.id,
    });
    expect(result.ok).toBe(true);
  });

  test("RPC setPlanWorkItem rejects the link while a dependency is pending", async () => {
    const { store, item, dep } = await setupItems("/tmp/gate-link");
    const plan = await makePlan("# Adopted\n\n- [ ] One\n");
    const result = await h.setPlanWorkItem({ id: plan.id, workItemID: item.id });
    expect(result).toEqual({ ok: false, error: "depende de Dep, que ainda não foi mergeado" });

    setWorkItemStatus(store.db, { id: dep.id, status: "ready" });
    setWorkItemStatus(store.db, { id: dep.id, status: "doing" });
    setWorkItemStatus(store.db, { id: dep.id, status: "done" });
    expect((await h.setPlanWorkItem({ id: plan.id, workItemID: item.id })).ok).toBe(true);
  });

  test("the save tool rejects the plan while a dependency is pending", async () => {
    const { item } = await setupItems("/tmp/gate-tool-save");
    const result = await saveTool(ctx as never).execute(
      { title: "Item plan", body: "# Item plan\n\n- [ ] one", workItemID: item.id } as never,
      { sessionID: "s1", messageID: "m1" } as never,
    );
    expect(result.content).toContain("depende de Dep, que ainda não foi mergeado");
  });

  test("the link tool rejects the link while a dependency is pending", async () => {
    const { item } = await setupItems("/tmp/gate-tool-link");
    const plan = await makePlan("# Adopted\n\n- [ ] One\n");
    const result = await linkTool(ctx as never).execute({ id: plan.id, workItemID: item.id });
    expect(result.content).toContain("depende de Dep, que ainda não foi mergeado");
  });
});

describe("duplicate project stamps", () => {
  test("move re-stamps to the TARGET session's project, not the caller's", async () => {
    const plan = await makePlan(); // stamp p1, /tmp/p1, session s1
    // The caller is project p1; the target s3 carries the duplicate stamp p2
    // for the SAME folder. The re-stamp follows the destination.
    const result = await h.move({ id: plan.id, sessionID: "s3", locale: "en-us" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.sessionID).toBe("s3");
    expect(result.plan?.projectID).toBe("p2");
    expect(result.plan?.projectDirectory).toBe("/tmp/p1");
    expect((await h.get(plan.id))?.sessionID).toBe("s3");
  });

  test("move crosses projects and re-stamps to the target's directory", async () => {
    const plan = await makePlan(); // /tmp/p1
    // sFar lives in p9, /tmp/far: the move is allowed and the plan follows.
    const result = await hf.move({ id: plan.id, sessionID: "sFar", locale: "en-us" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan?.sessionID).toBe("sFar");
    expect(result.plan?.projectID).toBe("p9");
    expect(result.plan?.projectDirectory).toBe("/tmp/far");
    expect((await h.get(plan.id))?.sessionID).toBe("sFar");
  });

  test("list scope project includes a plan stamped with the duplicate entry", async () => {
    const store = await requireStore();
    const dup = savePlan(store.db, {
      body: "# Dup\n\n- [ ] X\n",
      projectID: "p2",
      projectDirectory: "/tmp/p1",
      sessionID: "s5",
    });
    if (!dup.ok) throw new Error(dup.error);
    const project = await h.list({ status: "all", scope: "project" });
    expect(project.some((item) => item.id === dup.plan.id)).toBe(true);
  });
});

describe("move destinations", () => {
  test("a directory target creates a session and attaches the plan to it", async () => {
    const plan = await makePlan(); // s1, p1, /tmp/p1
    notifications.length = 0;

    const moved = await h.move({ id: plan.id, directory: "/tmp/far", locale: "pt-br" });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.plan?.sessionID.startsWith("created-")).toBe(true);
    expect(moved.plan?.projectID).toBe("p9");
    expect(moved.plan?.projectDirectory).toBe("/tmp/far");
    // The destination session is notified, not the origin.
    expect(notifications[0]?.sessionID).toBe(moved.plan?.sessionID);
    expect(notifications[0]?.description).toContain("Moveu");
    expect((await h.get(plan.id))?.sessionID).toBe(moved.plan?.sessionID);
  });

  test("exactly one destination is required", async () => {
    const plan = await makePlan();
    const both = await h.move({
      id: plan.id,
      sessionID: "s2",
      directory: "/tmp/far",
      locale: "en-us",
    });
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.error).toContain("Choose one destination");

    const neither = await h.move({ id: plan.id, locale: "en-us" });
    expect(neither.ok).toBe(false);
    expect((await h.get(plan.id))?.sessionID).toBe("s1");
  });

  test("an unknown destination session is refused", async () => {
    const plan = await makePlan();
    const result = await h.move({ id: plan.id, sessionID: "ghost", locale: "en-us" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("Session not found");
    expect((await h.get(plan.id))?.sessionID).toBe("s1");
  });

  test("moving to the plan's own session is a silent no-op", async () => {
    const plan = await makePlan(); // s1
    notifications.length = 0;
    const result = await h.move({ id: plan.id, sessionID: "s1", locale: "pt-br" });
    expect(result.ok).toBe(true);
    expect(notifications).toHaveLength(0);
    expect((await h.get(plan.id))?.sessionID).toBe("s1");
  });

  test("a running plan refuses a cross-project move but allows a same-project one", async () => {
    const store = await requireStore();
    const plan = await makePlan(); // s1, p1, /tmp/p1
    const product = createProduct(store.db, { name: "MoveGuard", repos: [{ directory: "/tmp/p1" }] });
    if (!product.ok) throw new Error(product.error);
    const run = createRun(store.db, { productID: product.product.id, baseRef: "main" });
    if (!run.ok) throw new Error(run.error);
    const item = createRunItem(store.db, {
      runID: run.run.id,
      workItemID: "item-move",
      planID: plan.id,
    });
    if (!item.ok) throw new Error(item.error);

    try {
      // Cross-project while the run owns the plan: the engine resolves the
      // repository from project_directory, so the stamp must not change.
      const cross = await h.move({ id: plan.id, sessionID: "sFar", locale: "en-us" });
      expect(cross.ok).toBe(false);
      if (cross.ok) return;
      expect(cross.error).toContain("executing in another project");
      expect((await h.get(plan.id))?.sessionID).toBe("s1");

      // Same-project move stays allowed; the store skips the re-stamp.
      const same = await h.move({ id: plan.id, sessionID: "s2", locale: "en-us" });
      expect(same.ok).toBe(true);
      if (!same.ok) return;
      expect(same.plan?.sessionID).toBe("s2");
      expect(same.plan?.projectID).toBe("p1");
      expect(same.plan?.projectDirectory).toBe("/tmp/p1");
    } finally {
      setRunStatus(store.db, { id: run.run.id, status: "cancelled" });
    }

    // With the run closed the cross-project move goes through.
    const after = await h.move({ id: plan.id, sessionID: "sFar", locale: "en-us" });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.plan?.projectID).toBe("p9");
    expect(after.plan?.projectDirectory).toBe("/tmp/far");
  });
});

describe("plans.move tool", () => {
  const run = (input: Record<string, unknown>, sessionID = "s2") =>
    moveTool(ctx as never).execute(input as never, { sessionID, messageID: "m1" } as never);

  test("with no target it moves the plan into the calling session", async () => {
    const plan = await makePlan(); // s1
    const result = await run({ id: plan.id });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("Plano movido");
    expect((result.metadata as { sessionID: string }).sessionID).toBe("s2");
    expect((await h.get(plan.id))?.sessionID).toBe("s2");
  });

  test("a directory target creates the destination session", async () => {
    const plan = await makePlan(); // s1
    const result = await run({ id: plan.id, directory: "/tmp/far" });
    expect(result.content).not.toContain("❌");
    expect(result.content).toContain("nova sessão");
    const metadata = result.metadata as { sessionID: string; createdSession: boolean };
    expect(metadata.createdSession).toBe(true);
    expect(metadata.sessionID.startsWith("created-")).toBe(true);
    expect((await h.get(plan.id))?.projectDirectory).toBe("/tmp/far");
  });

  test("a session target re-attaches without creating anything", async () => {
    const plan = await makePlan(); // s1
    const result = await run({ id: plan.id, sessionID: "s3" });
    expect(result.content).not.toContain("❌");
    expect((result.metadata as { createdSession: boolean }).createdSession).toBe(false);
    const moved = await h.get(plan.id);
    expect(moved?.sessionID).toBe("s3");
    expect(moved?.projectID).toBe("p2");
  });

  test("two destinations at once are refused", async () => {
    const plan = await makePlan();
    const result = await run({ id: plan.id, sessionID: "s2", directory: "/tmp/far" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("Escolha um destino");
    expect((await h.get(plan.id))?.sessionID).toBe("s1");
  });

  test("an unknown plan is reported, not thrown", async () => {
    const result = await run({ id: "missing-plan" });
    expect(result.content).toContain("❌");
    expect(result.content).toContain("não encontrado");
  });
});

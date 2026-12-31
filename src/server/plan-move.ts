/**
 * Moving a plan to a SELECTED destination — a session or a project.
 *
 * The destination is chosen by the user (GUI picker) or named by the agent on
 * the user's behalf (`plans.move`); it is no longer "the caller's session".
 * Moving to a session re-attaches the plan and re-stamps it to that session's
 * project. Moving to a project CREATES a session there and attaches the plan to
 * it. Shared by the `move` RPC and the `plans.move` tool so both carry the same
 * guard and the same re-stamp.
 *
 * A cross-project move re-stamps the plan; a live run resolves the repository
 * from `project_directory`, so a running plan keeps its stamp — a cross-project
 * move is refused while the plan is in an active run. Same-project moves stay
 * allowed (the store skips the re-stamp while a run is live).
 */

import type { Plugin } from "@opencode/plugin";
import { getPlan, inActiveRun, movePlan, type Db, type Plan } from "./store.js";
import { emitPlanChange } from "./plan-events.js";
import { tn, type NotificationLocale } from "./notifications.js";
import { markSessionTitle, sessionMetadata } from "./session-context.js";

type Ctx = Plugin.Context;

/** The selected destination: an existing session, or a project directory. */
export type MoveTarget = { sessionID: string } | { directory: string };

export type MoveOutcome =
  | { ok: true; plan: Plan; createdSession: boolean }
  | { ok: false; error: string };

/** The session fields the move reads (project stamp + location). */
type SessionStamp = { projectID: string; location: { directory: string } };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Move the plan to the selected target. Returns the moved plan and whether a
 * session had to be created (project target). Emits the plan-change for both
 * the origin and the destination and notifies the destination session.
 */
export async function movePlanToTarget(
  ctx: Ctx,
  db: Db,
  id: string,
  target: MoveTarget,
  locale: NotificationLocale,
): Promise<MoveOutcome> {
  const plan = getPlan(db, id);
  if (!plan) return { ok: false, error: tn(locale, "move.error.notFound", id) };

  let destSessionID: string;
  let destProjectID: string;
  let destDirectory: string;
  let createdSession = false;

  if ("sessionID" in target) {
    destSessionID = target.sessionID.trim();
    if (!destSessionID) return { ok: false, error: tn(locale, "move.error.target") };
    let session: SessionStamp | null = null;
    try {
      session = (await ctx.session.get({ sessionID: destSessionID } as never)) as SessionStamp | null;
    } catch {
      session = null;
    }
    if (!session) return { ok: false, error: tn(locale, "move.error.sessionNotFound", destSessionID) };
    destProjectID = String(session.projectID);
    destDirectory = String(session.location.directory);
  } else {
    const directory = target.directory.trim();
    if (!directory) return { ok: false, error: tn(locale, "move.error.target") };
    let session: (SessionStamp & { id: string }) | null = null;
    try {
      session = (await ctx.session.create({
        title: markSessionTitle(tn(locale, "move.session.title", plan.title), "plan"),
        metadata: sessionMetadata("plan"),
        location: { directory },
      })) as SessionStamp & { id: string };
    } catch (error) {
      return { ok: false, error: tn(locale, "move.error.createSession", errorText(error)) };
    }
    if (!session) return { ok: false, error: tn(locale, "move.error.createSession", directory) };
    destSessionID = String(session.id);
    destProjectID = String(session.projectID);
    destDirectory = String(session.location.directory);
    createdSession = true;
  }

  // Already attached there (and nothing was created): a no-op.
  if (!createdSession && plan.session_id === destSessionID) {
    return { ok: true, plan, createdSession: false };
  }

  // One directory can carry two project entries (duplicate stamps): the move
  // stays same-project when the id OR the directory matches.
  const sameProject = plan.project_id === destProjectID || plan.project_directory === destDirectory;
  if (!sameProject && inActiveRun(db, "plan", id)) {
    return { ok: false, error: tn(locale, "move.error.running") };
  }

  const from = plan.session_id;
  const result = movePlan(db, id, destSessionID, {
    projectID: destProjectID,
    projectDirectory: destDirectory,
  });
  if (!result.ok) return { ok: false, error: result.error };

  emitPlanChange({ sessionID: from, planID: result.plan.id });
  emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });

  // Tell the destination session the plan arrived (best-effort, like the other
  // plan notifications).
  try {
    await ctx.session.synthetic({
      sessionID: result.plan.session_id as never,
      text: tn(locale, "plan.moved", result.plan.title),
      description: tn(locale, "plan.moved.action", result.plan.title),
      resume: false,
      metadata: { source: "plans", planID: result.plan.id },
    });
  } catch {
    // A notification failure must not undo the move.
  }

  return { ok: true, plan: result.plan, createdSession };
}

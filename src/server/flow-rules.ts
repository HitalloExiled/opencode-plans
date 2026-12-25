/**
 * The permanent agent mapping of the plans flow and the boundary deliveries.
 *
 * The dedicated agents graduated from experimental and are the only behavior:
 * Execute runs the plugin's `executor`, Pause returns `planner`. Kept apart
 * from the rest of the plugin so the GUI and the capture path share one rule.
 */

import { plansFlowBlock } from "./inject.js";
import { leave, PLANNER_REMINDER } from "./plan-reminder.js";

/** The agent a run switches the session to. */
export const RUN_AGENT = "executor" as const;

/** The agent a pause returns the session to. */
export const PAUSE_AGENT = "planner" as const;

/**
 * Agent ids whose messages `/save-plan` accepts. `planner` is included even
 * though runs go to `executor`: a session can have `planner` selected by hand,
 * and that is not a flow switch.
 */
export const PLAN_MESSAGE_AGENTS: readonly string[] = ["plan", "planner"];

/**
 * The session-boundary events the flow contract reacts to.
 *
 * These mirror the core's Plan plugin, which delivers its reminder on the
 * same two events (`session.created`, `session.agent.selected`): the write is
 * a turn boundary, never a per-request tax.
 */
export type FlowEvent =
  | { type: "session.created"; sessionID: string; agent?: string }
  | { type: "session.agent.selected"; sessionID: string; agent: string; previous?: string };

/**
 * The contract texts a boundary event must persist, in delivery order:
 *
 * - `session.created`: a session born on a flow agent gets its role, and a
 *   `planner` gets the enter reminder.
 * - `session.agent.selected`: entering `planner` persists the enter reminder,
 *   leaving it persists `leave` (only when our reminder is the one being
 *   left — the core owns the native `plan` reminder), and entering a flow
 *   agent persists its role.
 */
export function flowDeliveries(event: FlowEvent): string[] {
  const texts: string[] = [];
  if (event.type === "session.created") {
    if (event.agent === "planner") texts.push(PLANNER_REMINDER);
  } else {
    if (event.agent === "planner") texts.push(PLANNER_REMINDER);
    else if (event.previous === "planner") texts.push(leave);
  }
  const role = plansFlowBlock(event.agent);
  if (role) texts.push(role);
  return texts;
}

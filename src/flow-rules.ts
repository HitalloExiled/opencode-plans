/**
 * Pure mapping from the flow setting to the concrete agent ids. Kept apart from
 * `flow.ts` (which touches the filesystem) so the GUI and the capture path can
 * share one rule and the mapping is unit-tested.
 */

import type { PlanFlow } from "./gui/contract.js";
import { plansFlowBlock } from "./inject.js";
import { leave, PLANNER_REMINDER } from "./plan-reminder.js";

/** The agent a run switches the session to. */
export function runAgent(flow: PlanFlow): "build" | "executor" {
  return flow === "dedicated" ? "executor" : "build";
}

/** The agent a pause returns the session to. */
export function pauseAgent(flow: PlanFlow): "plan" | "planner" {
  return flow === "dedicated" ? "planner" : "plan";
}

/**
 * Agent ids whose messages `/save-plan` accepts. `planner` is captured in
 * either flow: it is not a flow switch, it is a session that can have a
 * `planner` agent selected by hand with the switch off.
 */
export function planMessageAgents(_flow: PlanFlow): readonly string[] {
  return ["plan", "planner"];
}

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
 *
 * A flow toggle mid-session does not re-deliver on its own: the next
 * boundary (a switch) or the `context` hook reconciliation delivers the
 * block with the new peer name, and the old block stays cached history.
 */
export function flowDeliveries(event: FlowEvent, flow: PlanFlow): string[] {
  const peer = runAgent(flow);
  const texts: string[] = [];
  if (event.type === "session.created") {
    if (event.agent === "planner") texts.push(PLANNER_REMINDER);
  } else {
    if (event.agent === "planner") texts.push(PLANNER_REMINDER);
    else if (event.previous === "planner") texts.push(leave);
  }
  const role = plansFlowBlock(event.agent, peer);
  if (role) texts.push(role);
  return texts;
}

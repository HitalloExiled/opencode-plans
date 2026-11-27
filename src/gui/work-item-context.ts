/**
 * The context a planner session starts with when creating or editing a work
 * item: the initiative (name, overview, map) plus the initiative id (create)
 * or the item's current state (edit).
 *
 * Pure and localized through `t`, because the same block feeds the native and
 * the dedicated seeds and must be testable without the UI. It goes in the seed
 * (a user message), never in the persisted `<plans-flow>` role.
 */

import type { Initiative, WorkItem, WorkMapEntry } from "./contract";
import type { Translate } from "./execute";
import { initiativeContextLines } from "./plan-context";

export type WorkItemContextInput = {
  /** The repository the session runs in, when known. */
  repo?: string | undefined;
  initiative: Pick<Initiative, "id" | "name" | "overview">;
  map: readonly WorkMapEntry[];
  /** The item being edited, when editing an existing item. */
  item?: Pick<WorkItem, "id" | "title" | "status" | "blockedBy"> & { body: string } | undefined;
};

export function workItemContext(input: WorkItemContextInput, t: Translate): string {
  const lines = initiativeContextLines(input, t);

  if (input.item) {
    const { id, title, status, body, blockedBy } = input.item;
    lines.push("", t("work.ai.context.item", title, id));
    lines.push(t("work.ai.context.status", status));
    if (blockedBy.length > 0) {
      lines.push(t("work.ai.context.blockedBy", blockedBy.map((blocker) => blocker.title).join(", ")));
    }
    lines.push(t("work.ai.context.body"), "", body.trim() || t("work.detail.noBody"));
  } else {
    lines.push(t("work.ai.context.initiativeID", input.initiative.id));
  }

  lines.push("", t("work.ai.context.read"));
  return lines.join("\n");
}

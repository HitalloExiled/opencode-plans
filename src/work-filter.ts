/**
 * Client-side views over the work list. Kept pure so the filtering is tested
 * without the renderer.
 */

import type { WorkGroup } from "./gui/contract.js";
import { pendingDeps } from "./work-graph.js";

/**
 * Which cards to keep by plan state — the same base as the card's primary
 * action: without an active plan the card is plannable, with one it is
 * executable. Plannable also follows the Plan button's gating rule: an item
 * is plannable only when its dependencies have been executed (none pending).
 * The two states are complementary.
 */
export type PlanStateFilter = "all" | "plannable" | "executable";

export type WorkFilters = {
  /** Keep only items proposed by the agent. */
  agentOnly: boolean;
  /** Include discarded items (hidden by default). */
  showDropped: boolean;
  /** Keep only cards without an active plan ("plannable") or with one ("executable"). */
  planState: PlanStateFilter;
};

/** Tells whether an item has an active plan (status active/running). */
export type HasActivePlan = (itemId: string) => boolean;

export function filterWorkGroups(
  groups: readonly WorkGroup[],
  filters: WorkFilters,
  hasPlan: HasActivePlan,
): WorkGroup[] {
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (filters.agentOnly && item.origin !== "agent") return false;
        if (!filters.showDropped && item.status === "dropped") return false;
        if (filters.planState === "executable" && !hasPlan(item.id)) return false;
        if (filters.planState === "plannable") {
          if (hasPlan(item.id)) return false;
          // Mirror the Plan button: it stays disabled while dependencies are pending.
          if (pendingDeps(item).length > 0) return false;
        }
        return true;
      }),
    }))
    .filter((group) => group.items.length > 0);
}
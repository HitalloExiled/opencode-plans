/**
 * Client-side views over the work list. Kept pure so the filtering is tested
 * without the renderer. ESM source bundled by esbuild; the WorkGroup/WorkItem
 * types are ambient.
 */

import { pendingDeps } from "./work-graph";

/** Which cards to keep by plan state. */
export type PlanStateFilter = "all" | "plannable" | "executable";

/** The client-side filters the work views apply. */
export interface WorkFilters {
  /** Only items the agent created. */
  agentOnly: boolean;
  /** Keep `dropped` items in the list. */
  showDropped: boolean;
  /** Filter by plan state (plannable = no plan + no pending deps). */
  planState: PlanStateFilter;
}

/**
 * Which cards to keep by plan state — the same base as the card's primary
 * action: without an active plan the card is plannable, with one it is
 * executable. Plannable also follows the Plan button's gating rule: an item
 * is plannable only when its dependencies have been executed (none pending).
 * The two states are complementary.
 */
export function filterWorkGroups(
  groups: readonly WorkGroup[],
  filters: WorkFilters,
  hasPlan: (itemID: string) => boolean,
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
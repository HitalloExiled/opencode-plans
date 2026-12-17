// Client-side views over the work list. Kept pure so the filtering is tested
// without the renderer. Port of src/work-filter.ts.

const { pendingDeps } = require("./work-graph");

/**
 * Which cards to keep by plan state — the same base as the card's primary
 * action: without an active plan the card is plannable, with one it is
 * executable. Plannable also follows the Plan button's gating rule: an item
 * is plannable only when its dependencies have been executed (none pending).
 * The two states are complementary.
 *
 * @param {"all"|"plannable"|"executable"} planState
 */
function filterWorkGroups(groups, filters, hasPlan) {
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

module.exports = { filterWorkGroups };
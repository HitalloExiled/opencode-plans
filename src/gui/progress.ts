/**
 * Plan progress shown on a work item card. Kept pure so the counting is tested
 * without the renderer; the card and the detail can share the same numbers.
 * ESM source bundled by esbuild; the PlanStep type is ambient.
 */

/** The progress numbers a card or detail shows. */
export interface PlanProgress {
  done: number;
  total: number;
  percent: number;
  /** The text of the one `doing` step, when there is one. */
  doing?: string;
}

export function planProgressOf(plan: { steps: readonly PlanStep[] }): PlanProgress {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "done").length;
  const doing = plan.steps.find((step) => step.status === "doing")?.text;
  const result: PlanProgress = {
    done,
    total,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
  };
  if (doing) result.doing = doing;
  return result;
}
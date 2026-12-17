// Plan progress shown on a work item card. Kept pure so the counting is tested
// without the renderer; the card and the detail can share the same numbers.
// Port of src/work-progress.ts.

function planProgressOf(plan) {
    const total = plan.steps.length;
    const done = plan.steps.filter((step) => step.status === "done").length;
    const doing = plan.steps.find((step) => step.status === "doing")?.text;
    return {
        done,
        total,
        percent: total === 0 ? 0 : Math.round((done / total) * 100),
        ...(doing ? { doing } : {}),
    };
}

module.exports = { planProgressOf };
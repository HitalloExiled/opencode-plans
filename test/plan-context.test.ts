import { describe, expect, test } from "bun:test";
import { planContext } from "../src/gui/seeds";

const KEYS: Record<string, string> = {
  "work.plan.context.title": "## Context",
  "work.plan.context.repo": "Repository: {{repo}}",
  "work.plan.context.product": "Product: {{name}}",
  "work.plan.context.overview": "Overview:",
  "work.plan.context.map": "Work map ({{count}} cards):",
  "work.plan.context.read": "Read the repository before planning.",
  "work.plan.context.touches": "Declare `touches` in `plans.save`.",
  "work.map.blockedBy": "blocked by",
  // The "+N more" line keeps a literal {0} that renderProductMap fills itself.
  "work.map.more": "+{0} more cards",
};

// TFunc: named-arg placeholders ({{name}}).
const t = (key: string, args?: Record<string, unknown>): string => {
  let out = KEYS[key] ?? key;
  if (args) {
    for (const [name, value] of Object.entries(args)) {
      out = out.replaceAll(`{{${name}}}`, String(value));
    }
  }
  return out;
};

const product = { id: "p-1", name: "Todo List", overview: "# What\n\nA todo app." };
const map = [
  { id: "a", title: "Base", status: "done" as const, blockedBy: [] },
  {
    id: "b",
    title: "Search",
    status: "ready" as const,
    blockedBy: [{ title: "Base", status: "done" as const }],
  },
];

describe("planContext", () => {
  test("brings the repository, the product, the overview and the map", () => {
    const out = planContext({ repo: "/work/app", product, map }, t);
    expect(out).toContain("## Context");
    expect(out).toContain("Repository: /work/app");
    expect(out).toContain("Product: Todo List");
    expect(out).toContain("Overview:\n\n# What");
    expect(out).toContain("Work map (2 cards):");
    expect(out).toContain("- [ready] Search — blocked by Base (done)");
    expect(out).toContain("Read the repository before planning.");
    expect(out).toContain("Declare `touches` in `plans.save`.");
  });

  test("skips the empty sections instead of printing placeholders", () => {
    const out = planContext({ product: { id: "p-2", name: "Empty" }, map: [] }, t);
    expect(out).toContain("Product: Empty");
    expect(out).not.toContain("Repository:");
    expect(out).not.toContain("Overview:");
    expect(out).not.toContain("Work map");
  });

  test("caps a long overview and a long map", () => {
    const long = "x".repeat(6500);
    const many = Array.from({ length: 45 }, (_, index) => ({
      id: `i${index}`,
      title: `Item ${index}`,
      status: "backlog" as const,
      blockedBy: [],
    }));
    const out = planContext({ repo: "/work/app", product: { id: "p-3", name: "Big", overview: long }, map: many }, t);
    expect(out.includes("x".repeat(6001))).toBe(false);
    expect(out).toContain("…");
    expect(out).toContain("Work map (45 cards):");
    expect(out).toContain("+5 more cards");
  });
});
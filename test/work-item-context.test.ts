import { describe, expect, test } from "bun:test";
import { workItemContext } from "../src/gui/seeds";

const KEYS: Record<string, string> = {
  "work.plan.context.title": "## Context",
  "work.plan.context.repo": "Repository: {{repo}}",
  "work.plan.context.product": "Product: {{name}}",
  "work.plan.context.overview": "Overview:",
  "work.plan.context.map": "Work map ({{count}} cards):",
  "work.ai.context.item": 'Item: "{{title}}" (id: {{id}})',
  "work.ai.context.status": "Status: {{status}}",
  "work.ai.context.blockedBy": "Blocked by: {{blockers}}",
  "work.ai.context.body": "Body:",
  "work.ai.context.productID": "Product ID: {{id}}",
  "work.ai.context.read": "The context may be stale; check the repository.",
  "work.detail.noBody": "No description yet.",
  "work.map.blockedBy": "blocked by",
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

const product = { id: "init-1", name: "Todo List", overview: "# What\n\nA todo app." };
const map = [
  { id: "a", title: "Base", status: "done" as const, blockedBy: [] },
  {
    id: "b",
    title: "Search",
    status: "ready" as const,
    blockedBy: [{ title: "Base", status: "done" as const }],
  },
];

describe("workItemContext", () => {
  test("create: carries the product id, not an item", () => {
    const out = workItemContext({ repo: "/work/app", product, map }, t);
    expect(out).toContain("## Context");
    expect(out).toContain("Repository: /work/app");
    expect(out).toContain("Product: Todo List");
    expect(out).toContain("Product ID: init-1");
    expect(out).toContain("Work map (2 cards):");
    expect(out).toContain("The context may be stale");
    expect(out).not.toContain("Item:");
    expect(out).not.toContain("Status:");
    expect(out).not.toContain("Body:");
  });

  test("edit: carries the item state (title, status, blockers, body)", () => {
    const out = workItemContext(
      {
        repo: "/work/app",
        product,
        map,
        item: {
          id: "b",
          title: "Search",
          status: "ready" as const,
          blockedBy: [{ title: "Base", status: "done" as const }],
          body: "Build search.",
        },
      },
      t,
    );
    expect(out).toContain('Item: "Search" (id: b)');
    expect(out).toContain("Status: ready");
    expect(out).toContain("Blocked by: Base");
    expect(out).toContain("Body:");
    expect(out).toContain("Build search.");
    expect(out).not.toContain("Product ID:");
  });

  test("edit: skips empty body and blockers instead of printing placeholders", () => {
    const out = workItemContext(
      {
        repo: "/work/app",
        product: { id: "init-1", name: "Empty", overview: undefined },
        map: [],
        item: { id: "c", title: "C", status: "backlog" as const, blockedBy: [], body: "" },
      },
      t,
    );
    expect(out).toContain('Item: "C" (id: c)');
    expect(out).toContain("Status: backlog");
    expect(out).toContain("No description yet.");
    expect(out).not.toContain("Blocked by:");
    expect(out).not.toContain("Overview:");
    expect(out).not.toContain("Work map");
  });
});
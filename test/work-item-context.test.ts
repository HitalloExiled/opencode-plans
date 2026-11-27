import { describe, expect, test } from "bun:test";
import { workItemContext } from "../src/gui/work-item-context";
import type { Translate } from "../src/gui/execute";

const KEYS: Record<string, string> = {
  "work.plan.context.title": "## Context",
  "work.plan.context.repo": "Repository: {0}",
  "work.plan.context.initiative": "Initiative: {0}",
  "work.plan.context.overview": "Overview:",
  "work.plan.context.map": "Work map ({0} cards):",
  "work.ai.context.item": 'Item: "{0}" (id: {1})',
  "work.ai.context.status": "Status: {0}",
  "work.ai.context.blockedBy": "Blocked by: {0}",
  "work.ai.context.body": "Body:",
  "work.ai.context.initiativeID": "Initiative ID: {0}",
  "work.ai.context.read": "The context may be stale; check the repository.",
  "work.detail.noBody": "No description yet.",
  "work.map.blockedBy": "blocked by",
  "work.map.more": "+{0} more cards",
};

const t: Translate = (key, ...args) => {
  let out = KEYS[key] ?? key;
  args.forEach((arg, index) => (out = out.replaceAll(`{${index}}`, String(arg))));
  return out;
};

const initiative = { id: "init-1", name: "Todo List", overview: "# What\n\nA todo app." };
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
  test("create: carries the initiative id, not an item", () => {
    const out = workItemContext({ repo: "/work/app", initiative, map }, t);
    expect(out).toContain("## Context");
    expect(out).toContain("Repository: /work/app");
    expect(out).toContain("Initiative: Todo List");
    expect(out).toContain("Initiative ID: init-1");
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
        initiative,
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
    expect(out).not.toContain("Initiative ID:");
  });

  test("edit: skips empty body and blockers instead of printing placeholders", () => {
    const out = workItemContext(
      {
        repo: "/work/app",
        initiative: { id: "init-1", name: "Empty", overview: undefined },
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

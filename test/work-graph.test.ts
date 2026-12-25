import { describe, expect, test } from "bun:test";
import {
  GRAPH_NODE_HEIGHT,
  GRAPH_PAD,
  isTerminalWorkStatus,
  layoutWorkGraph,
  pendingDeps,
  wouldCreateCycle,
  type GraphNodeInput,
} from "../src/server/work-graph";

const node = (id: string, rank = 1, createdAt = "2026-01-01T00:00:00.000Z"): GraphNodeInput => ({
  id,
  rank,
  createdAt,
});

const placement = (layout: ReturnType<typeof layoutWorkGraph>, id: string) =>
  layout.placements.find((entry) => entry.id === id);

describe("layoutWorkGraph", () => {
  test("puts a dependency before its dependent", () => {
    const layout = layoutWorkGraph([node("a"), node("b")], [{ itemID: "b", blocksID: "a" }]);
    expect(placement(layout, "a")?.layer).toBe(0);
    expect(placement(layout, "b")?.layer).toBe(1);
    expect(placement(layout, "b")!.x).toBeGreaterThan(placement(layout, "a")!.x);
    expect(layout.layers).toBe(2);
  });

  test("independent items share a layer, in rank order", () => {
    const layout = layoutWorkGraph([node("b", 2), node("a", 1)], []);
    expect(placement(layout, "a")?.row).toBe(0);
    expect(placement(layout, "b")?.row).toBe(1);
    expect(layout.height).toBe(GRAPH_PAD * 2 + 2 * (GRAPH_NODE_HEIGHT + 16) - 16);
  });

  test("a chain stacks the layers", () => {
    const layout = layoutWorkGraph(
      [node("a"), node("b"), node("c")],
      [
        { itemID: "c", blocksID: "b" },
        { itemID: "b", blocksID: "a" },
      ],
    );
    expect([ "a", "b", "c" ].map((id) => placement(layout, id)?.layer)).toEqual([0, 1, 2]);
    expect(layout.layers).toBe(3);
  });

  test("is deterministic regardless of the input order", () => {
    const first = layoutWorkGraph([node("a", 2), node("b", 1)], []);
    const second = layoutWorkGraph([node("b", 1), node("a", 2)], []);
    expect(first.placements).toEqual(second.placements);
  });

  test("a cycle is reported and does not hang", () => {
    const layout = layoutWorkGraph(
      [node("a"), node("b")],
      [
        { itemID: "a", blocksID: "b" },
        { itemID: "b", blocksID: "a" },
      ],
    );
    expect(layout.hasCycle).toBe(true);
    expect(layout.placements).toHaveLength(2);
  });

  test("edges to unknown items are ignored", () => {
    const layout = layoutWorkGraph([node("a")], [{ itemID: "a", blocksID: "ghost" }]);
    expect(placement(layout, "a")?.layer).toBe(0);
  });
});

describe("wouldCreateCycle", () => {
  test("detects a direct reversal", () => {
    const edges = [{ itemID: "a", blocksID: "b" }];
    expect(wouldCreateCycle(edges, "b", "a")).toBe(true);
    expect(wouldCreateCycle(edges, "a", "b")).toBe(false);
  });

  test("detects a transitive path", () => {
    const edges = [
      { itemID: "a", blocksID: "b" },
      { itemID: "b", blocksID: "c" },
    ];
    expect(wouldCreateCycle(edges, "c", "a")).toBe(true);
    expect(wouldCreateCycle(edges, "a", "c")).toBe(false);
  });

  test("rejects self-dependency", () => {
    expect(wouldCreateCycle([], "a", "a")).toBe(true);
  });
});

describe("isTerminalWorkStatus", () => {
  test("marks the closed states as terminal", () => {
    expect(isTerminalWorkStatus("done")).toBe(true);
    expect(isTerminalWorkStatus("dropped")).toBe(true);
  });

  test("keeps every open state actionable", () => {
    for (const status of ["backlog", "ready", "doing", "blocked"] as const) {
      expect(isTerminalWorkStatus(status)).toBe(false);
    }
  });
});

describe("pendingDeps", () => {
  test("returns no pending deps when there are none", () => {
    expect(pendingDeps({ blockedBy: [] })).toEqual([]);
  });

  test("lists every dependency that is not done or dropped", () => {
    expect(
      pendingDeps({
        blockedBy: [
          { title: "A", status: "ready" },
          { title: "B", status: "doing" },
          { title: "C", status: "blocked" },
          { title: "D", status: "backlog" },
        ],
      }),
    ).toEqual(["A", "B", "C", "D"]);
  });

  test("ignores dependencies that are done or dropped", () => {
    expect(
      pendingDeps({
        blockedBy: [
          { title: "A", status: "done" },
          { title: "B", status: "dropped" },
          { title: "C", status: "ready" },
        ],
      }),
    ).toEqual(["C"]);
  });
});

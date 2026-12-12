import { describe, expect, test } from "bun:test";
import { filterWorkGroups, type HasActivePlan } from "../src/work-filter";
import type { Product, WorkGroup, WorkItem } from "../src/gui/contract";

const product = (id: string): Product => ({
  id,
  name: id,
  createdAt: "",
  updatedAt: "",
  repos: [],
});

const item = (
  id: string,
  origin: "user" | "agent",
  productID = "p1",
  status: WorkItem["status"] = "backlog",
): WorkItem => ({
  id,
  productID,
  title: id,
  status,
  rank: 1,
  origin,
  createdAt: "",
  updatedAt: "",
  blockedBy: [],
});

const group = (id: string, items: WorkItem[]): WorkGroup => ({ product: product(id), items });

const ids = (groups: WorkGroup[]) => groups.flatMap((entry) => entry.items.map((item) => item.id));

/** None of the items has an active plan. */
const noPlans: HasActivePlan = () => false;
/** Only "b" and "d" have an active plan. */
const somePlans = (planned: string[]): HasActivePlan => (id) => planned.includes(id);

describe("filterWorkGroups", () => {
  test("hides dropped items by default and keeps the rest", () => {
    const groups = [group("p1", [item("a", "user"), item("b", "user", "p1", "dropped")])];
    expect(ids(filterWorkGroups(groups, { agentOnly: false, showDropped: false, planState: "all" }, noPlans))).toEqual(["a"]);
    expect(ids(filterWorkGroups(groups, { agentOnly: false, showDropped: true, planState: "all" }, noPlans))).toEqual(["a", "b"]);
  });

  test("keeps only agent items", () => {
    const groups = [group("p1", [item("a", "user"), item("b", "agent")])];
    expect(ids(filterWorkGroups(groups, { agentOnly: true, showDropped: true, planState: "all" }, noPlans))).toEqual(["b"]);
  });

  test("composes origin and status and drops empty groups", () => {
    const groups = [
      group("p1", [item("a", "user"), item("b", "agent"), item("c", "agent", "p1", "dropped")]),
      group("p2", [item("d", "user", "p2")]),
    ];
    const filtered = filterWorkGroups(groups, { agentOnly: true, showDropped: false, planState: "all" }, noPlans);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.product.id).toBe("p1");
    expect(ids(filtered)).toEqual(["b"]);

    expect(
      filterWorkGroups([group("p1", [item("a", "user")])], { agentOnly: true, showDropped: true, planState: "all" }, noPlans),
    ).toEqual([]);
  });

  test("planState all keeps everything regardless of plans", () => {
    const groups = [group("p1", [item("a", "user"), item("b", "user")])];
    expect(ids(filterWorkGroups(groups, { agentOnly: false, showDropped: false, planState: "all" }, somePlans(["a"])))).toEqual(["a", "b"]);
  });

  test("plannable keeps only cards without an active plan", () => {
    const groups = [group("p1", [item("a", "user"), item("b", "user"), item("c", "agent")])];
    expect(ids(filterWorkGroups(groups, { agentOnly: false, showDropped: false, planState: "plannable" }, somePlans(["a"])))).toEqual(["b", "c"]);
  });

  test("executable keeps only cards with an active plan", () => {
    const groups = [group("p1", [item("a", "user"), item("b", "user"), item("c", "agent")])];
    expect(ids(filterWorkGroups(groups, { agentOnly: false, showDropped: false, planState: "executable" }, somePlans(["a", "c"])))).toEqual(["a", "c"]);
  });

  test("plan state composes with origin and dropped filters", () => {
    const groups = [
      group("p1", [
        item("a", "user"),
        item("b", "agent"),
        item("c", "agent", "p1", "dropped"),
      ]),
    ];
    // Only agent items, dropped visible, executable plans: b (agent) and c (dropped, planned).
    expect(
      ids(filterWorkGroups(groups, { agentOnly: true, showDropped: true, planState: "executable" }, somePlans(["b", "c"]))),
    ).toEqual(["b", "c"]);
    // Dropped stays hidden: c disappears even when planned.
    expect(
      ids(filterWorkGroups(groups, { agentOnly: true, showDropped: false, planState: "executable" }, somePlans(["b", "c"]))),
    ).toEqual(["b"]);
    // Plannable + agent: none (b is planned, a is user).
    expect(
      ids(filterWorkGroups(groups, { agentOnly: true, showDropped: true, planState: "plannable" }, somePlans(["b", "c"]))),
    ).toEqual([]);
  });

  test("empty groups are dropped when the plan state empties them", () => {
    const groups = [group("p1", [item("a", "user")]), group("p2", [item("b", "user", "p2")])];
    const filtered = filterWorkGroups(groups, { agentOnly: false, showDropped: false, planState: "executable" }, somePlans(["a"]));
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.product.id).toBe("p1");
  });
});
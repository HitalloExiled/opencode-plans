import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "plans-flow-"));
process.env.PLANS_DB = join(dir, "plans.db");

const { DEFAULT_FLOW, flowPath, getFlow, resetFlowCache, setFlow } = await import("../src/flow");
import { flowDeliveries } from "../src/flow-rules";
import { leave, PLANNER_REMINDER } from "../src/plan-reminder";
import { plansFlowBlock } from "../src/inject";

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  resetFlowCache();
  try {
    rmSync(flowPath());
  } catch {
    /* first run */
  }
});

describe("flow setting", () => {
  test("defaults to native when no file exists", () => {
    expect(DEFAULT_FLOW).toBe("native");
    expect(getFlow()).toBe("native");
  });

  test("persists dedicated next to the database", () => {
    expect(setFlow("dedicated")).toBe("dedicated");
    expect(JSON.parse(readFileSync(flowPath(), "utf8"))).toEqual({ flow: "dedicated" });
    resetFlowCache();
    expect(getFlow()).toBe("dedicated");
  });

  test("an unknown value falls back to native", () => {
    writeFileSync(flowPath(), JSON.stringify({ flow: "bogus" }));
    expect(getFlow()).toBe("native");
  });

  test("setFlow normalizes anything that is not dedicated", () => {
    expect(setFlow("native")).toBe("native");
    resetFlowCache();
    expect(getFlow()).toBe("native");
  });
});

describe("flow boundary deliveries (session.created / agent.selected)", () => {
  const nativePlanner = plansFlowBlock("planner", "build")!;
  const nativeExecutor = plansFlowBlock("executor", "build")!;
  const dedicatedPlanner = plansFlowBlock("planner", "executor")!;
  const dedicatedExecutor = plansFlowBlock("executor", "executor")!;

  test("a session born on the dedicated planner gets the reminder and its role", () => {
    expect(flowDeliveries({ type: "session.created", sessionID: "s", agent: "planner" }, "dedicated")).toEqual([
      PLANNER_REMINDER,
      dedicatedPlanner,
    ]);
  });

  test("a session born on the executor gets only its role", () => {
    expect(flowDeliveries({ type: "session.created", sessionID: "s", agent: "executor" }, "dedicated")).toEqual([
      dedicatedExecutor,
    ]);
    expect(flowDeliveries({ type: "session.created", sessionID: "s", agent: "executor" }, "native")).toEqual([
      nativeExecutor,
    ]);
  });

  test("a session born on a non-flow agent delivers nothing", () => {
    for (const agent of ["plan", "build", undefined]) {
      expect(flowDeliveries({ type: "session.created", sessionID: "s", agent }, "dedicated")).toEqual([]);
    }
  });

  test("entering the planner persists the reminder and the role", () => {
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "planner", previous: "executor" }, "dedicated"),
    ).toEqual([PLANNER_REMINDER, dedicatedPlanner]);
  });

  test("leaving the planner persists leave; entering a flow agent also delivers its role", () => {
    // Non-flow targets: only the leave.
    for (const agent of ["build", "plan"]) {
      expect(
        flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent, previous: "planner" }, "dedicated"),
      ).toEqual([leave]);
    }
    // The executor is a flow agent: leave first, then its own role.
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "planner" }, "dedicated"),
    ).toEqual([leave, dedicatedExecutor]);
    // Leaving a non-planner says nothing: the core owns the native reminder.
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "build", previous: "plan" }, "native"),
    ).toEqual([]);
  });

  test("entering the executor swaps the role (native names Build, dedicated names Executor)", () => {
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "planner" }, "native"),
    ).toEqual([leave, nativeExecutor]);
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "build" }, "dedicated"),
    ).toEqual([dedicatedExecutor]);
  });

  test("a native-flow switch (plan/build) delivers nothing from this plugin", () => {
    for (const [agent, previous] of [
      ["plan", "build"],
      ["build", "plan"],
    ] as const) {
      expect(flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent, previous }, "native")).toEqual([]);
    }
  });
});

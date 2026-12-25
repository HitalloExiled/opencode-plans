import { describe, expect, test } from "bun:test";
import { flowDeliveries, PAUSE_AGENT, PLAN_MESSAGE_AGENTS, RUN_AGENT } from "../src/server/flow-rules";
import { leave, PLANNER_REMINDER } from "../src/server/plan-reminder";
import { plansFlowBlock } from "../src/server/inject";

describe("flow -> agents", () => {
  test("the permanent mapping uses the plugin's own agents", () => {
    expect(RUN_AGENT).toBe("executor");
    expect(PAUSE_AGENT).toBe("planner");
    expect(PLAN_MESSAGE_AGENTS).toEqual(["plan", "planner"]);
  });
});

describe("flow boundary deliveries (session.created / agent.selected)", () => {
  const plannerRole = plansFlowBlock("planner")!;
  const executorRole = plansFlowBlock("executor")!;

  test("a session born on the planner gets the reminder and its role", () => {
    expect(flowDeliveries({ type: "session.created", sessionID: "s", agent: "planner" })).toEqual([
      PLANNER_REMINDER,
      plannerRole,
    ]);
  });

  test("a session born on the executor gets only its role", () => {
    expect(flowDeliveries({ type: "session.created", sessionID: "s", agent: "executor" })).toEqual([
      executorRole,
    ]);
  });

  test("a session born on a non-flow agent delivers nothing", () => {
    for (const agent of ["plan", "build", undefined]) {
      expect(flowDeliveries({ type: "session.created", sessionID: "s", agent })).toEqual([]);
    }
  });

  test("entering the planner persists the reminder and the role", () => {
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "planner", previous: "executor" }),
    ).toEqual([PLANNER_REMINDER, plannerRole]);
  });

  test("leaving the planner persists leave; entering a flow agent also delivers its role", () => {
    // Non-flow targets: only the leave.
    for (const agent of ["build", "plan"]) {
      expect(flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent, previous: "planner" })).toEqual([
        leave,
      ]);
    }
    // The executor is a flow agent: leave first, then its own role.
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "planner" }),
    ).toEqual([leave, executorRole]);
    // Leaving a non-planner says nothing: the core owns the native reminder.
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "build", previous: "plan" }),
    ).toEqual([]);
  });

  test("entering the executor swaps the role in (the peer is always the Executor)", () => {
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "planner" }),
    ).toEqual([leave, executorRole]);
    expect(
      flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent: "executor", previous: "build" }),
    ).toEqual([executorRole]);
  });

  test("a native switch (plan/build) delivers nothing from this plugin", () => {
    for (const [agent, previous] of [
      ["plan", "build"],
      ["build", "plan"],
    ] as const) {
      expect(flowDeliveries({ type: "session.agent.selected", sessionID: "s", agent, previous })).toEqual([]);
    }
  });
});

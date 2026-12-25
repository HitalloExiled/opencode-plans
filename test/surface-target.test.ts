/**
 * surfaceTarget — the work-item surface (the overlay) has no routed session, so
 * Execute targets the session the user is in now and falls back to the plan's
 * own session when there is none. `runPlan` moves the plan into the current
 * session when it came from another one (the cross-session contingency).
 */

import { describe, expect, test } from "bun:test";
import { createExecution } from "../src/gui/execution";
import type { Plan } from "../src/server/contract";

const plan = { id: "plan-1", sessionID: "plan-session" } as Plan;

// createExecution only reaches Sessions.Routed() for surfaceTarget; its other
// services stay lazy, so a minimal fake is enough. The host WindowContext type
// is ambient (not importable from a test), so the fake casts through the
// function's own parameter type.
function executionWith(routed: { id: string; serverId: string; directory: string } | null) {
  const ctx = { services: { Sessions: { Routed: () => routed } } };
  return createExecution(ctx as unknown as Parameters<typeof createExecution>[0]);
}

describe("surfaceTarget", () => {
  test("targets the routed session when there is one", () => {
    const routed = { id: "cur-session", serverId: "srv-1", directory: "/tmp/cur" };
    const target = executionWith(routed).surfaceTarget(plan);
    expect(target.sessionId).toBe("cur-session");
    expect(target.directory).toBe("/tmp/cur");
  });

  test("falls back to the plan's own session when nothing is routed", () => {
    const target = executionWith(null).surfaceTarget(plan);
    expect(target.sessionId).toBe("plan-session");
  });
});
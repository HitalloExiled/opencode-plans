/**
 * surfaceTarget — the work-item surface (the overlay) has no routed session, so
 * Execute targets the session the user is in now and falls back to the plan's
 * own session when there is none. `runPlan` moves the plan into the current
 * session when it came from another one (the cross-session contingency).
 */

import { describe, expect, test } from "bun:test";
import { surfaceTarget } from "../src/gui/execution";
import type { Context, MountedSession, ServerRef } from "@opencode/plugin/gui";
import type { Plan } from "../src/gui/contract";

const plan = { id: "plan-1", sessionID: "plan-session" } as Plan;
const server = { id: "srv-1" } as ServerRef;

function fakeSession(id: string, directory: string): MountedSession {
  return {
    id,
    directory,
    server: {
      id: "srv-1",
      client: {},
      data: { session: { status: () => "idle" } },
    },
  } as unknown as MountedSession;
}

describe("surfaceTarget", () => {
  test("targets the current session when there is one", () => {
    const ctx = { sessions: { current: () => fakeSession("cur-session", "/tmp/cur") } } as unknown as Context;
    const target = surfaceTarget(ctx, server, plan);
    expect(target.sessionID).toBe("cur-session");
    expect(target.directory).toBe("/tmp/cur");
  });

  test("falls back to the plan's own session when there is no current session", () => {
    const ctx = { sessions: { current: () => undefined } } as unknown as Context;
    const target = surfaceTarget(ctx, server, plan);
    expect(target.sessionID).toBe("plan-session");
  });
});
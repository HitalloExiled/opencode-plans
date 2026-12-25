import { describe, expect, test } from "bun:test";
import {
  SESSION_CONTEXT_KEY,
  SESSION_ICON_KEY,
  markSessionTitle,
  sessionIcon,
  sessionMetadata,
  type SessionContext,
} from "../src/server/session-context";

const contexts: SessionContext[] = [
  "work-item-create",
  "work-item-edit",
  "plan",
  "replan",
  "run",
  "merge",
];

describe("session-context", () => {
  test("marks the title with the context emoji", () => {
    expect(markSessionTitle("Plan item X", "plan")).toBe("🧠 Plan item X");
    expect(markSessionTitle("Plan item X", "replan")).toBe("🧠 Plan item X");
    expect(markSessionTitle("Plan item X", "work-item-create")).toBe("📋 Plan item X");
    expect(markSessionTitle("Plan item X", "work-item-edit")).toBe("📋 Plan item X");
    expect(markSessionTitle("Plan item X", "run")).toBe("▶️ Plan item X");
    expect(markSessionTitle("Plan item X", "merge")).toBe("🔀 Plan item X");
  });

  test("maps each context to its emoji and icon", () => {
    expect(sessionIcon("work-item-create")).toBe("📋");
    expect(sessionIcon("work-item-edit")).toBe("📋");
    expect(sessionIcon("plan")).toBe("🧠");
    expect(sessionIcon("replan")).toBe("🧠");
    expect(sessionIcon("run")).toBe("▶️");
    expect(sessionIcon("merge")).toBe("🔀");

    expect(sessionMetadata("work-item-create")[SESSION_ICON_KEY]).toBe("checklist");
    expect(sessionMetadata("plan")[SESSION_ICON_KEY]).toBe("brain");
    expect(sessionMetadata("run")[SESSION_ICON_KEY]).toBe("fill-triangle-down");
    expect(sessionMetadata("merge")[SESSION_ICON_KEY]).toBe("branch");
  });

  test("sets namespaced context and icon metadata for every context", () => {
    for (const context of contexts) {
      const metadata = sessionMetadata(context);
      expect(metadata[SESSION_CONTEXT_KEY]).toBe(context);
      expect(typeof metadata[SESSION_ICON_KEY]).toBe("string");
      expect(metadata[SESSION_ICON_KEY]).toBeTruthy();
    }
  });
});

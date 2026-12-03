/**
 * End-to-end regression test for the incident in session `ses_e1143f83`: a
 * `planner` session with the flow switch off got none of the read-only
 * contract (no reminder, no `<plans-flow>` role), only the `edit * deny`
 * permission survived. `applyContextLayers` must give `planner`/`executor`
 * the same reminder treatment in either flow, deliver the `<plans-flow>` role
 * as a message (never in `system`, so the head stays identical across an
 * agent switch), and reconcile it: present in the history, it is not
 * re-sent — the splice (and its persistence) happens once, at the boundary.
 */

import { describe, expect, test } from "bun:test";
import { applyCompactionLayers, applyContextLayers } from "../index";
import {
  PLANS_ROUTING_RULE,
  plansFlowBlock,
  type InjectMessage,
} from "../src/inject";
import { PLANNER_REMINDER } from "../src/plan-reminder";

type System = Array<{ type: "text"; text: string }>;

function run(agent: string, flow: "native" | "dedicated", last: InjectMessage) {
  const system: System = [];
  const messages: InjectMessage[] = [last];
  const { role, reminder } = applyContextLayers(agent, flow, system, messages);
  const allText = messages.flatMap((m) => m.content).map((p) => p.text ?? "").join("\n");
  return { system, messages, role, reminder, last: messages.at(-1)!, allText };
}

const user = (text = "fix this"): InjectMessage => ({ role: "user", content: [{ type: "text", text }] });
const toolStep = (): InjectMessage => ({ role: "tool", content: [{ type: "text", text: "result" }] });
const compaction = (): InjectMessage => ({ role: "user", content: [{ type: "compaction" }] });
const textOf = (message: InjectMessage) => message.content.map((p) => p.text ?? "").join("\n");

describe("plans-flow role as a persisted message — agent x flow matrix", () => {
  for (const flow of ["native", "dedicated"] as const) {
    const peer = flow === "native" ? "build" : "executor";
    const role = plansFlowBlock("planner", peer)!;

    test(`planner (${flow}): empty system, role and reminder each once, naming the right peer`, () => {
      const { system, messages, role: spliced, reminder } = run("planner", flow, user());
      expect(system).toHaveLength(0);
      expect(spliced).toBe(role);
      if (flow === "native") expect(role).toContain("switch to the Build agent");
      else expect(role).toContain("switch to the Executor agent");
      expect(role).toContain("Tools remain allowed in this role: initiative.*, work.*, plans.*");
      expect(reminder).toBe(PLANNER_REMINDER);
      // reminder first, role right before the prompt; nothing duplicated
      expect(messages).toHaveLength(3);
      expect(textOf(messages[0]!)).toBe(PLANNER_REMINDER);
      expect(textOf(messages[1]!)).toBe(role);
      expect(textOf(messages[2]!)).toBe("fix this");
    });

    test(`executor (${flow}): empty system, role once (right before the prompt), no reminder`, () => {
      const { system, messages, role, reminder } = run("executor", flow, user());
      expect(system).toHaveLength(0);
      expect(role).toBe(plansFlowBlock("executor", peer));
      expect(role).toContain("Role: executor.");
      expect(reminder).toBeUndefined();
      expect(messages).toHaveLength(2);
      expect(textOf(messages[0]!)).toBe(role!);
      expect(textOf(messages[1]!)).toBe("fix this");
    });

    test(`plan (${flow}): routing rule in system, no role, no reminder`, () => {
      const { system, role, reminder, last } = run("plan", flow, user());
      expect(system).toHaveLength(1);
      expect(system[0]!.text).toBe(PLANS_ROUTING_RULE);
      expect(role).toBeUndefined();
      expect(reminder).toBeUndefined();
      expect(last.content).toHaveLength(1);
    });

    test(`build (${flow}): routing rule in system, no role, no reminder`, () => {
      const { system, role, reminder, last } = run("build", flow, user());
      expect(system).toHaveLength(1);
      expect(system[0]!.text).toBe(PLANS_ROUTING_RULE);
      expect(role).toBeUndefined();
      expect(reminder).toBeUndefined();
      expect(last.content).toHaveLength(1);
    });
  }
});

describe("reconciliation: paid once at the boundary, never per request", () => {
  test("a second request that already carries the role and reminder adds nothing", () => {
    const system: System = [];
    const messages: InjectMessage[] = [user()];
    const first = applyContextLayers("planner", "native", system, messages);
    expect(first.role).toBeDefined();
    expect(first.reminder).toBeDefined();
    // reminder + prompt + role; the persisted copies are back in the history
    expect(messages).toHaveLength(3);
    const second = applyContextLayers("planner", "native", system, messages);
    expect(second).toEqual({});
    expect(messages).toHaveLength(3);
  });

  test("an agent switch delivers the new role only; the old one stays cached", () => {
    const flow = "dedicated" as const;
    const system: System = [];
    const messages: InjectMessage[] = [user()];
    const first = applyContextLayers("planner", flow, system, messages);
    expect(first.role).toBeDefined();
    const history = [...messages];
    const executorSystem: System = [];
    const executorMessages: InjectMessage[] = [...history, user("go")];
    const { role } = applyContextLayers("executor", flow, executorSystem, executorMessages);
    expect(role).toBe(plansFlowBlock("executor", "executor"));
    expect(executorSystem).toHaveLength(0);
    // The role lands right before the new prompt, after the old role.
    const texts = executorMessages.flatMap((m) => m.content).map((p) => p.text ?? "");
    const oldIndex = texts.indexOf(first.role!);
    const newIndex = texts.indexOf(role!);
    expect(newIndex).toBeGreaterThan(oldIndex);
    expect(newIndex).toBe(texts.length - 2);
    expect(texts.at(-1)).toBe("go");
  });

  test("a flow toggle re-delivers the planner role with the new peer name", () => {
    const system: System = [];
    const messages: InjectMessage[] = [user()];
    const nativeRole = applyContextLayers("planner", "native", system, messages).role;
    const dedicatedRole = applyContextLayers("planner", "dedicated", system, messages).role;
    expect(dedicatedRole).toBe(plansFlowBlock("planner", "executor"));
    expect(dedicatedRole).toContain("switch to the Executor agent");
    expect(nativeRole).not.toBe(dedicatedRole);
  });

  test("a compaction that drops the role re-injects it", () => {
    const system: System = [];
    const messages: InjectMessage[] = [compaction(), user("continue")];
    const role = applyContextLayers("executor", "dedicated", system, messages).role;
    expect(role).toBe(plansFlowBlock("executor", "executor"));
  });

  test("a mid-text quote of the tag is not mistaken for the block", () => {
    const system: System = [];
    const messages: InjectMessage[] = [
      { role: "user", content: [{ type: "text", text: 'summary quoting <plans-flow> verbatim' }] },
      user(),
    ];
    const role = applyContextLayers("executor", "dedicated", system, messages).role;
    expect(role).toBe(plansFlowBlock("executor", "executor"));
  });

  test("tool step: the role rides a new user message and does not stack on a second pass", () => {
    const system: System = [];
    const messages: InjectMessage[] = [toolStep()];
    const first = applyContextLayers("planner", "dedicated", system, messages);
    expect(first.role).toBeDefined();
    expect(messages.at(-1)!.role).toBe("user");
    const second = applyContextLayers("planner", "dedicated", system, messages);
    expect(second).toEqual({});
    const roles = messages
      .flatMap((m) => m.content)
      .filter((p) => typeof p.text === "string" && p.text.startsWith("<plans-flow>"));
    expect(roles).toHaveLength(1);
  });

  test("a planner chosen by hand with the switch off (the incident) still gets the reminder and the role", () => {
    const { system, allText } = run("planner", "native", user("corrige o scroll do card"));
    expect(system).toHaveLength(0);
    expect(allText).toContain(PLANNER_REMINDER.slice(0, 20));
    expect(allText).toContain("<plans-flow>");
  });
});

/* ------------------------------------------------------------------ */
/* Compaction prefix contract                                          */
/* ------------------------------------------------------------------ */

// The compaction request is built with the same system as the agent loop.
// For non-flow agents the constant routing rule is part of that system, so it
// must be present there too; a missing part shifts the tools block and forces
// a full re-prefill. Flow agents deliver their role as a persisted message, so
// both paths stay empty.
describe("compaction prefix contract", () => {
  test("non-flow agents: the compaction system equals the context system", () => {
    for (const agent of ["build", "plan", "general"]) {
      const contextSystem: System = [];
      applyContextLayers(agent, "native", contextSystem, [user()]);
      const compactionSystem: System = [];
      applyCompactionLayers(agent, compactionSystem);
      expect(compactionSystem).toEqual(contextSystem);
      expect(compactionSystem).toEqual([{ type: "text", text: PLANS_ROUTING_RULE }]);
    }
  });

  test("flow agents: neither path writes to system", () => {
    for (const agent of ["planner", "executor"]) {
      const contextSystem: System = [];
      applyContextLayers(agent, "dedicated", contextSystem, [user()]);
      const compactionSystem: System = [];
      applyCompactionLayers(agent, compactionSystem);
      expect(compactionSystem).toEqual(contextSystem);
      expect(compactionSystem).toHaveLength(0);
    }
  });
});

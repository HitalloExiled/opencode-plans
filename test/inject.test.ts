/**
 * Injection tests — pure functions only, no database.
 */

import { describe, expect, test } from "bun:test";
import {
  appendTailBlock,
  appendWorkItemsBlock,
  hasCompaction,
  hasPlanBlock,
  EXECUTOR_FLOW,
  plannerFlow,
  PLANS_FLOW_OPEN,
  PLANS_ROUTING_RULE,
  plansFlowBlock,
  pushRoutingRule,
  renderPlanContext,
  renderWorkItemsContext,
  WORK_ITEMS_OPEN,
  type InjectMessage,
} from "../src/server/inject";
import type { DiscussionRow, Plan, StepRow, StepStatus, WorkItemRow } from "../src/server/store";
import {
  PLANS_NAMESPACE,
  addDiscussionTool,
  commentTool,
  deleteTool,
  doctorTool,
  getTool,
  linkTool,
  listTool,
  moveTool,
  progressTool,
  resolveDiscussionTool,
  saveTool,
  statusTool,
} from "../plans";
import { PRODUCT_NAMESPACE, createProductTool, listProductTool } from "../product";
import { WORK_NAMESPACE, getWorkTool, listWorkTool, saveWorkTool, updateWorkTool } from "../work";
import { MERGE_NAMESPACE, mergeDoneTool, mergeFailTool, mergeListTool, mergeNextTool } from "../merge";

const user = (text: string): InjectMessage => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): InjectMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
});
const toolResult = (text: string): InjectMessage => ({ role: "tool", content: [{ type: "text", text }] });

const BLOCK = "<plans-context>plan</plans-context>";

const step = (step_id: string, text: string, status: StepStatus, position: number): StepRow => ({
  plan_id: "plan-1",
  position,
  step_id,
  text,
  status,
});

const planWith = (steps: StepRow[] = []): Plan => ({
  id: "plan-1",
  project_id: "prj_1",
  project_directory: "/work",
  session_id: "ses_1",
  message_id: "msg_1",
  title: "Ship it",
  body: "# Ship it",
  status: "active",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  completed_at: null,
  work_item_id: null,
  steps,
});

const discussion = (
  id: string,
  text: string,
  status: "open" | "resolved",
  step_id: string | null = null,
): DiscussionRow => ({
  id,
  plan_id: "plan-1",
  text,
  status,
  session_id: "ses_1",
  step_id,
  created_at: "2026-01-01T00:00:00.000Z",
  resolved_at: status === "resolved" ? "2026-01-01T00:00:01.000Z" : null,
});

describe("routing rule", () => {
  test("is byte-identical on every request", () => {
    const first: Array<{ type: "text"; text: string }> = [];
    const second: Array<{ type: "text"; text: string }> = [];
    pushRoutingRule(first);
    pushRoutingRule(second);
    expect(second).toEqual(first);
  });

  test("stays as its own trailing system part", () => {
    const system: Array<{ type: "text"; text: string }> = [{ type: "text", text: "core instructions" }];
    pushRoutingRule(system);
    expect(system).toHaveLength(2);
    expect(system.at(-1)?.text).toBe(PLANS_ROUTING_RULE);
  });

  test("makes saving the expected behavior, not a permission", () => {
    expect(PLANS_ROUTING_RULE).toContain("Saving is expected, not optional");
    expect(PLANS_ROUTING_RULE).toContain("call plans.save in the same turn");
    expect(PLANS_ROUTING_RULE).toContain("Never wait for the user to ask");
    expect(PLANS_ROUTING_RULE).toContain("do not call plans.get just to confirm");
    expect(PLANS_ROUTING_RULE).not.toContain("undefined");
  });

  test("separates plans.db from the Plan-mode plan files", () => {
    expect(PLANS_ROUTING_RULE).toContain('The Plan-mode reminder about "plan files" does not cover the tools plans.*');
    expect(PLANS_ROUTING_RULE).toContain("Never write a markdown copy as a substitute");
    expect(PLANS_ROUTING_RULE).toContain("plans.db is the only plan record");
  });

  test("keeps every stated requirement inside the plan under construction", () => {
    expect(PLANS_ROUTING_RULE).toContain("every requirement the user states belongs in the plan under construction");
  });

  test("gives the update decision tree and forbids delete+recreate", () => {
    expect(PLANS_ROUTING_RULE).toContain("Updating a plan");
    expect(PLANS_ROUTING_RULE).toContain("revise text → plans.save + id");
    expect(PLANS_ROUTING_RULE).toContain("mark a step → plans.progress");
    expect(PLANS_ROUTING_RULE).toContain("lifecycle → plans.status");
    expect(PLANS_ROUTING_RULE).toContain("never delete+recreate to edit");
  });

  test("tells agents that plugin tools stay allowed in Plan mode", () => {
    expect(PLANS_ROUTING_RULE).toContain("Plan mode's restriction is on file edits");
    expect(PLANS_ROUTING_RULE).toContain("product.*, work.*, plans.* stay allowed");
  });
});

describe("plans-flow extension", () => {
  test("carries the shared contract plus the role", () => {
    const planner = plansFlowBlock("planner")!;
    expect(planner.startsWith(PLANS_FLOW_OPEN)).toBe(true);
    expect(planner.endsWith("</plans-flow>")).toBe(true);
    expect(planner).toContain("call plans.save in the same turn");
    expect(planner).toContain("Save at most one plan per request");
    expect(planner).toContain("do not call plans.get just to confirm");
    expect(planner).toContain("plans.progress");
    expect(planner).toContain("plans.status");
    expect(planner).toContain("never delete+recreate to edit");
    expect(planner).toContain(plannerFlow());
    expect(planner).not.toContain(EXECUTOR_FLOW);
  });

  test("the planner names the Executor as the peer agent", () => {
    expect(plannerFlow()).toContain("switch to the Executor agent");
    expect(plannerFlow()).not.toContain("switch to the Build agent");
  });

  test("the planner keeps Plan mode and the executor reads the plan", () => {
    const planner = plannerFlow();
    // The clone drops Plan's plan-directory exception, so the flow must say
    // that every edit fails instead of inviting a markdown write.
    expect(planner).toContain("File edits are denied");
    expect(planner).toContain("plans.db");
    // The planner's own reminder (plan-reminder.ts) already disambiguates
    // plans.db from markdown; this block stays a clean slate otherwise and
    // only adds the tools the role keeps allowed.
    expect(planner).not.toContain("~/.opencode/plan");
    expect(planner).toContain("Tools remain allowed in this role: product.*, work.*, plans.*");
    expect(plansFlowBlock("planner")).not.toContain("are scratch");
    expect(EXECUTOR_FLOW).toContain("plans.get");
    expect(EXECUTOR_FLOW).toContain("doing");
    expect(EXECUTOR_FLOW).toContain("done");
    // The executor marks the plan running before the first step, for visual feedback only.
    expect(EXECUTOR_FLOW).toContain("value: running");
    expect(EXECUTOR_FLOW).toContain("visual feedback");
    // The short dedicated prompt relies on the tail for these rules.
    expect(EXECUTOR_FLOW).toContain("source of truth");
    expect(EXECUTOR_FLOW).toContain("do not replan");
    // The executor proposes acceptance; done/dropped stay a human decision.
    expect(EXECUTOR_FLOW).toContain("ready for acceptance");
    expect(EXECUTOR_FLOW).toContain("do not mark the work item done");
    // Open discussions live on the plan: the role names record and resolve.
    expect(EXECUTOR_FLOW).toContain("plans.addDiscussion");
    expect(EXECUTOR_FLOW).toContain("plans.resolveDiscussion");
  });

  test("native agents and subagents get no block", () => {
    expect(plansFlowBlock("plan")).toBeUndefined();
    expect(plansFlowBlock("build")).toBeUndefined();
    expect(plansFlowBlock(undefined)).toBeUndefined();
  });

  test("rides the tail and coexists with the plan context", () => {
    const messages = [user("a")];
    expect(appendTailBlock(messages, plansFlowBlock("planner")!, PLANS_FLOW_OPEN)).toBe(true);
    // A second layer can still append its own block.
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(messages[0]!.content.at(-1)?.text).toBe(BLOCK);
    expect(messages[0]!.content.at(-2)?.text).toContain(PLANS_FLOW_OPEN);
  });

  test("is idempotent per tag", () => {
    const messages = [user("a")];
    expect(appendTailBlock(messages, plansFlowBlock("executor")!, PLANS_FLOW_OPEN)).toBe(true);
    expect(appendTailBlock(messages, plansFlowBlock("executor")!, PLANS_FLOW_OPEN)).toBe(false);
    expect(messages[0]!.content).toHaveLength(2);
  });
});

describe("tail block", () => {
  test("appends to the last user message and keeps the same message", () => {
    const messages = [user("hi")];
    const before = messages[0];
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toBe(before);
    expect(messages[0]!.content.at(-1)?.text).toBe(BLOCK);
  });

  test("does not touch the earlier messages", () => {
    const messages = [user("a"), assistant("b"), user("c")];
    const prefix = messages.slice(0, 2);
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(messages[0]).toBe(prefix[0]);
    expect(messages[1]).toBe(prefix[1]);
    expect(messages[2]!.content).toHaveLength(2);
  });

  test("appends a user message when the turn resumes on a tool step", () => {
    const messages = [user("a"), toolResult("r")];
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(messages).toHaveLength(3);
    expect(messages[2]).toEqual({ role: "user", content: [{ type: "text", text: BLOCK }] });
  });

  test("refuses a turn that ends on an assistant message", () => {
    expect(appendTailBlock([user("a"), assistant("b")], BLOCK)).toBe(false);
    expect(appendTailBlock([], BLOCK)).toBe(false);
  });

  test("is idempotent", () => {
    const messages = [user("a")];
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(appendTailBlock(messages, "<plans-context>again</plans-context>")).toBe(false);
    expect(messages[0]!.content).toHaveLength(2);
  });

  test("skips when the conversation already carries a block", () => {
    const messages = [assistant("<plans-context>old</plans-context>"), user("b")];
    expect(hasPlanBlock(messages)).toBe(true);
    expect(appendTailBlock(messages, BLOCK)).toBe(false);
    expect(messages.at(-1)!.content).toHaveLength(1);
  });

  test("a compaction summary quoting the tag mid-text is not a block", () => {
    const summary = `## Objective\n- verify that <plans-context> lands after compaction`;
    const messages = [user(summary)];
    expect(hasPlanBlock(messages)).toBe(false);
    expect(appendTailBlock(messages, BLOCK)).toBe(true);
    expect(messages[0]!.content).toHaveLength(2);
  });
});

describe("compaction detection", () => {
  test("finds a compaction part anywhere in the request", () => {
    expect(hasCompaction([user("a"), { role: "user", content: [{ type: "compaction" }] }])).toBe(true);
    expect(hasCompaction([user("a"), assistant("b")])).toBe(false);
    expect(hasCompaction([])).toBe(false);
  });
});

describe("renderPlanContext", () => {
  test("renders the session plan with progress and pending ids", () => {
    const text = renderPlanContext(
      planWith([
        step("s1", "one", "done", 0),
        step("s2", "two", "todo", 1),
        step("s3", "three", "doing", 2),
      ]),
    );
    expect(text).toContain("<plans-context>");
    expect(text).toContain("</plans-context>");
    expect(text).toContain("id: plan-1");
    expect(text).toContain("1/3, 1 doing");
    expect(text).toContain("(s2) two");
    expect(text).toContain("(s3) three");
    expect(text).not.toContain("(s1)");
    // The step in progress comes first: it is where the agent stopped.
    expect(text.indexOf("(s3)")).toBeLessThan(text.indexOf("(s2)"));
  });

  test("names the work item the plan serves", () => {
    const text = renderPlanContext(planWith([step("s1", "one", "todo", 0)]), {
      id: "item-1",
      title: "Ship the backlog",
    });
    expect(text).toContain("item: Ship the backlog (item-1)");
  });

  test("has no item line when the plan serves none", () => {
    expect(renderPlanContext(planWith([step("s1", "one", "todo", 0)]))).not.toContain("item:");
    expect(renderPlanContext(undefined, { id: "item-1", title: "x" })).toBe("");
  });

  test("caps pending steps at eight", () => {
    const steps = Array.from({ length: 12 }, (_, index) =>
      step(`s${index + 1}`, `step ${index + 1}`, "todo", index),
    );
    const text = renderPlanContext(planWith(steps));
    expect(text.match(/^- \[todo\] \(s\d+\)/gm)).toHaveLength(8);
  });

  test("reports a finished plan and an unstructured one", () => {
    expect(renderPlanContext(planWith([step("s1", "one", "done", 0)]))).toContain("All steps are done.");
    expect(renderPlanContext(planWith([]))).toContain("No structured steps");
  });

  test("returns nothing without a plan", () => {
    expect(renderPlanContext(undefined)).toBe("");
  });

  test("lists open discussions with their ids for the tail", () => {
    const plan = planWith([step("s1", "one", "doing", 0)]);
    plan.discussions = [discussion("d1", "Should this use a worktree?", "open", "s1")];
    const text = renderPlanContext(plan);
    expect(text).toContain("Open discussions");
    expect(text).toContain("(d1)");
    expect(text).toContain("Should this use a worktree?");
    expect(text).toContain("plans.resolveDiscussion");
  });

  test("the tail stays root-only: thread comments never ride the prefix", () => {
    const plan = planWith([step("s1", "one", "doing", 0)]);
    plan.discussions = [
      {
        ...discussion("d1", "Should this use a worktree?", "open", "s1"),
        comments: [
          {
            id: "c1",
            discussion_id: "d1",
            role: "agent" as const,
            session_id: "ses_2",
            text: "yes, via worktree",
            created_at: "2026-01-01T00:00:02.000Z",
            reply_to: null,
          },
        ],
      },
    ];
    const text = renderPlanContext(plan);
    expect(text).toContain("(d1)");
    expect(text).toContain("Should this use a worktree?");
    expect(text).not.toContain("yes, via worktree");
  });

  test("omits resolved discussions from the tail", () => {
    const plan = planWith([step("s1", "one", "doing", 0)]);
    plan.discussions = [discussion("d1", "resolved question", "resolved")];
    expect(renderPlanContext(plan)).not.toContain("Open discussions");
  });
});

describe("catalog budget", () => {
  // The Code Mode catalog truncates a tool description with an ellipsis around
  // 119 characters; anything past that never reaches the model.
  const BUDGET = 110;

  test("plans.save shows the Plan-mode permission inside the budget", () => {
    const visible = saveTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("Plan mode allows it");
    expect(visible).toContain("plans.db");
  });

  test("plans.progress shows the call shape inside the budget", () => {
    const visible = progressTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("stepID");
    expect(visible).toContain("stepStatus");
  });

  test("plans.status shows the lifecycle values inside the budget", () => {
    const visible = statusTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("active/running/done/archived/superseded");
  });

  test("plans.addDiscussion shows the open-discussion contract inside the budget", () => {
    const visible = addDiscussionTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("open discussion");
    expect(visible).toContain("compaction");
  });

  test("plans.resolveDiscussion shows the resolve contract inside the budget", () => {
    const visible = resolveDiscussionTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("Resolve");
    expect(visible).toContain("closing comment");
    expect(visible).toContain("idempotent");
  });

  test("plans.comment shows the thread contract inside the budget", () => {
    const visible = commentTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("comment");
    expect(visible).toContain("thread");
    expect(visible).toContain("replyTo");
  });

  test("plans.move shows the destination contract inside the budget", () => {
    const visible = moveTool({} as never).description.slice(0, BUDGET);
    expect(visible).toContain("session");
    expect(visible).toContain("project");
    expect(visible).toContain("creates");
  });

  const allTools = () => [
    saveTool({} as never),
    listTool({} as never),
    getTool({} as never),
    progressTool({} as never),
    statusTool({} as never),
    linkTool({} as never),
    moveTool({} as never),
    addDiscussionTool({} as never),
    commentTool({} as never),
    resolveDiscussionTool({} as never),
    deleteTool({} as never),
    doctorTool({} as never),
    listProductTool({} as never),
    createProductTool({} as never),
    listWorkTool({} as never),
    getWorkTool({} as never),
    saveWorkTool({} as never),
    updateWorkTool({} as never),
    mergeListTool({} as never),
    mergeNextTool({} as never),
    mergeDoneTool({} as never),
    mergeFailTool({} as never),
  ];

  function shapeOf(input: unknown): Record<string, { description?: string }> {
    const schema = input as {
      shape?: Record<string, { description?: string }>;
      _def?: { schema?: { shape?: Record<string, { description?: string }> } };
    };
    return schema.shape ?? schema._def?.schema?.shape ?? {};
  }

  test("every tool and the namespace fit the budget", () => {
    expect(PLANS_NAMESPACE.description.length).toBeLessThanOrEqual(BUDGET);
    expect(PRODUCT_NAMESPACE.description.length).toBeLessThanOrEqual(BUDGET);
    expect(WORK_NAMESPACE.description.length).toBeLessThanOrEqual(BUDGET);
    expect(MERGE_NAMESPACE.description.length).toBeLessThanOrEqual(BUDGET);
    for (const tool of allTools()) {
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(BUDGET);
    }
  });

  test("keeps every parameter description short enough for the catalog", () => {
    for (const tool of allTools()) {
      for (const [name, property] of Object.entries(shapeOf(tool.input))) {
        const description = property.description ?? "";
        expect(description.length, `${tool.name}.${name}`).toBeGreaterThan(0);
        expect(
          description.split(/\s+/).filter(Boolean).length,
          `${tool.name}.${name}`,
        ).toBeLessThanOrEqual(6);
      }
    }
  });
});

const workItem = (id: string, status: WorkItemRow["status"], body = ""): WorkItemRow => ({
  id,
  product_id: "p1",
  repo_id: null,
  parent_id: null,
  title: `Need ${id}`,
  body,
  status,
  rank: 1,
  origin: "user",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  closed_at: null,
});

describe("work items context", () => {
  test("caps the list at 12, drops terminal items and never includes the body", () => {
    const items = Array.from({ length: 15 }, (_, index) =>
      workItem(`w${index}`, "backlog", `secret body ${index}`),
    );
    items.push(workItem("closed", "done", "secret body done"));
    const text = renderWorkItemsContext(items, "App");
    expect(text.startsWith(WORK_ITEMS_OPEN)).toBe(true);
    expect(text.split("\n").filter((line) => line.startsWith("- [")).length).toBe(12);
    expect(text).not.toContain("secret body");
    expect(text).not.toContain("closed");
    expect(text).toContain("product \"App\"");
  });

  test("shows the plan status and progress of each item", () => {
    const plans = new Map([
      ["w0", planWith([step("s1", "one", "done", 0), step("s2", "two", "todo", 1)])],
    ]);
    const text = renderWorkItemsContext([workItem("w0", "doing")], "App", plans);
    expect(text).toContain("- [doing] Need w0 (id=w0, plan=active 1/2)");
  });

  test("omits the plan when the item has none", () => {
    const text = renderWorkItemsContext([workItem("w0", "backlog")], "App");
    expect(text).toContain("- [backlog] Need w0 (id=w0)");
  });

  test("no items means no block at all", () => {
    expect(renderWorkItemsContext([], "App")).toBe("");
  });

  test("returns nothing when every item is closed", () => {
    expect(renderWorkItemsContext([workItem("d", "done"), workItem("x", "dropped")], "App")).toBe("");
  });
});

describe("appendWorkItemsBlock", () => {
  const block = `${WORK_ITEMS_OPEN}\n- [backlog] A need\n</work-items>`;

  test("appends once to a fresh user message", () => {
    const messages: InjectMessage[] = [user("hi")];
    expect(appendWorkItemsBlock(messages, block)).toBe(true);
    expect(appendWorkItemsBlock(messages, block)).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toHaveLength(2);
  });

  test("on a tool tail it adds one synthetic message and never stacks", () => {
    const messages: InjectMessage[] = [user("hi"), toolResult("out")];
    expect(appendWorkItemsBlock(messages, block)).toBe(true);
    messages.push(toolResult("out2"));
    expect(appendWorkItemsBlock(messages, block)).toBe(false);
  });
});

describe("work items after compaction", () => {
  const block = `${WORK_ITEMS_OPEN}\n- [backlog] A need\n</work-items>`;

  test("a rewritten conversation gets the block again, once", () => {
    // The compaction part marks the rewritten history; the turn resumes on a
    // tool step, which is exactly where `appendTailBlock` adds the block.
    const messages: InjectMessage[] = [
      { role: "user", content: [{ type: "compaction", text: "summary" }] },
      toolResult("resumed"),
    ];
    expect(appendTailBlock(messages, block, WORK_ITEMS_OPEN)).toBe(true);
    expect(messages.at(-1)?.role).toBe("user");
    expect(appendTailBlock(messages, block, WORK_ITEMS_OPEN)).toBe(false);
  });
});

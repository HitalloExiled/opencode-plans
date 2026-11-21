/**
 * The plugin's own agents: Plan and Build, replicated by behavior.
 *
 * What makes Plan read-only is its permission set plus the reminder the core
 * injects on every request; Build is the same definition with editing
 * allowed. The permission set mirrors Plan/Build byte for byte.
 *
 * Neither agent carries a `system` prompt: the head of the request (`system` +
 * tool list) must stay byte-identical between planner and executor, or the
 * provider's prefix cache misses and an agent switch re-prefills the whole
 * conversation (122.999 tokens, ~66 s on single200). The `<plans-flow>` role
 * (`inject.ts`) is therefore delivered as a message — spliced into the request
 * and persisted once, the same shape the core Plan plugin uses — instead of
 * being baked into `system` (which made the two systems differ at byte 597,
 * `Role: planner.` vs `Role: executor.`) or replayed in the tail per request
 * (which paid ~500-600 bytes on every turn).
 *
 * Plan's trailing `~/.opencode/plan/*` exception is kept, even though this
 * plugin's plan record lives in `plans.db`. It is not a functional grant we
 * need; it is what keeps the tool list identical: the runtime hides a tool
 * when the LAST rule matching its action is a wildcard deny, so without it
 * the planner loses `edit`/`write`/`patch` (~2 KB) and the head diverges from
 * the executor's again.
 *
 * `ctx.agent.transform(editor => editor.update(id, fn))` **upserts**: the
 * runtime creates the agent when the id does not exist, so no `add` is needed.
 */

import type { Plugin } from "@opencode/plugin";
import { Agent } from "@opencode/schema/agent";
import { join } from "node:path";
import { PLAN_DIR } from "./plan-reminder.js";

export type AgentPermission = {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
};

export type AgentSpec = {
  id: string;
  name: string;
  description: string;
  permissions: readonly AgentPermission[];
  /** Always undefined here: a per-agent system breaks the shared head. */
  system?: string;
};

/**
 * Plan's permission set, byte for byte (`packages/core/src/plugin/plan.ts`).
 *
 * `edit`, `write` and `patch` are all checked against the `edit` action, so the
 * wildcard deny closes every path; the trailing exception only re-opens Plan's
 * own markdown directory. Keeping it matters for the request head rather than
 * for the planner's behavior: the runtime advertises a tool only when the last
 * rule for its action is not a wildcard deny (see the header).
 */
const PLAN_PERMISSIONS: readonly AgentPermission[] = [
  { action: "question", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: join(PLAN_DIR, "*"), effect: "allow" },
];

/** Build's own rules (`packages/core/src/plugin/agent.ts`); editing stays open. */
const BUILD_PERMISSIONS: readonly AgentPermission[] = [
  { action: "question", resource: "*", effect: "allow" },
];

export const PLANNER_AGENT: AgentSpec = {
  id: "planner",
  name: "Planner",
  description: "Read-only agent for exploring the codebase and planning work before implementation.",
  permissions: PLAN_PERMISSIONS,
};

export const EXECUTOR_AGENT: AgentSpec = {
  id: "executor",
  name: "Executor",
  description: "The default agent. Executes tools based on configured permissions.",
  permissions: BUILD_PERMISSIONS,
};

export const AGENTS: readonly AgentSpec[] = [PLANNER_AGENT, EXECUTOR_AGENT];

/**
 * Upserts our rules by action + resource. Idempotent across reloads, and it
 * leaves the config-level rules (skills, lsp, external directories) alone.
 *
 * A previous plugin version may have left a duplicate rule with the same
 * action + resource and a different effect; only the first match keeps its
 * position, the rest are dropped so ordering cannot resurrect a stale effect.
 */
export function applyPermissions(
  current: AgentPermission[],
  rules: readonly AgentPermission[],
): void {
  for (const rule of rules) {
    const first = current.findIndex(
      (item) => item.action === rule.action && item.resource === rule.resource,
    );
    if (first >= 0) {
      current[first]!.effect = rule.effect;
      for (let index = current.length - 1; index > first; index -= 1) {
        const item = current[index]!;
        if (item.action === rule.action && item.resource === rule.resource) current.splice(index, 1);
      }
      continue;
    }
    current.push({ ...rule });
  }
}

/**
 * Registers (upserts) the plugin's agents. Call once from `setup`: nothing in
 * them depends on the flow any more (the role names the peer at delivery time,
 * not at registration time).
 */
export async function registerAgents(ctx: Plugin.Context) {
  return ctx.agent.transform((editor) => {
    for (const spec of AGENTS) {
      editor.update(spec.id, (item) => {
        item.name = Agent.Name.make(spec.name);
        item.description = spec.description;
        item.mode = "primary";
        // Explicitly clear: an older version baked the role into `system`, and
        // a hot reload must not leave those bytes behind in the head.
        item.system = spec.system;
        applyPermissions(item.permissions, spec.permissions);
      });
    }
  });
}

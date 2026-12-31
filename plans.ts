/**
 * plans — tool definitions (registration lives in ./index.ts under the
 * "plans" namespace).
 *
 * In Code Mode these are callable as tools.plans.save / tools.plans.list /
 * ...; in regular sessions the effective names are plans_save,
 * plans_list, ... (`options.namespace` is what prefixes them).
 *
 * The tools talk to `plans.db` directly through `./src/store.ts` (the same
 * data layer as the side-panel GUI). There is no external CLI.
 */

import { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { z } from "zod";
import {
  addComment,
  addDiscussion,
  deletePlan,
  doctorInfo,
  getPlan,
  getWorkItem,
  listPlans,
  recomputeImplicitDeps,
  renderDoctor,
  renderPlanFull,
  renderPlanSummary,
  requireStore,
  resolveDiscussion,
  savePlan,
  setPlanStatus,
  setPlanWorkItem,
  setStep,
  type Plan,
  type PlanStatus,
} from "./src/server/store.js";
import { emitPlanChange } from "./src/server/plan-events.js";
import { movePlanToTarget, type MoveTarget } from "./src/server/plan-move.js";
import { wakeManualMergeSoon } from "./src/server/merge-session.js";
import { notificationLocale, tn, type NotificationLocale } from "./src/server/notifications.js";

type ToolResult = { content: string; metadata?: Record<string, unknown> };
type Ctx = Plugin.Context;

/** Catalog group label. Code Mode truncates this at ~119 characters. */
export const PLANS_NAMESPACE = {
  name: "plans",
  description:
    "Persisted plans: save, list, read and track steps in a dedicated plans.db.",
} as const;

function fail(error: string): ToolResult {
  return { content: `❌ ${error}`, metadata: { rejected: true } };
}

/**
 * The server context has no locale of its own; the GUI writes the current
 * interface locale to storage, and anything unknown falls back to EN-US
 * (same pattern as product.ts / index.ts). Used to localize plans.get output.
 */
async function serverLocale(ctx: Ctx): Promise<NotificationLocale> {
  try {
    return notificationLocale((await ctx.storage.get("locale")) as string | null | undefined);
  } catch {
    return "en-us";
  }
}

/**
 * The completion guard: a plan concluded (status `done`) with open discussions
 * warns but never blocks — the summary badge keeps them visible either way.
 */
function openDiscussionWarning(plan: Plan): string | undefined {
  const open = (plan.discussions ?? []).filter((discussion) => discussion.status === "open").length;
  if (open === 0) return undefined;
  return `⚠ Plano concluído com ${open} discussão${open > 1 ? "ões" : ""} aberta${open > 1 ? "s" : ""}; resolva com plans.resolveDiscussion (id + discussionID + comentário).`;
}

const STATUS = z.enum(["active", "running", "done", "archived", "superseded"]);

function projectID(ctx: Ctx): string {
  return String(ctx.location.project.id);
}

function projectDirectory(ctx: Ctx): string {
  return String(ctx.location.project.canonical ?? ctx.location.directory);
}

const saveInput = z.object({
  body: z
    .string()
    .min(1)
    .describe("Full markdown; steps in '## Passos'."),
  title: z
    .string()
    .optional()
    .describe("Short title; defaults to first heading."),
  id: z
    .string()
    .optional()
    .describe("Id to replace; omit to create."),
  steps: z
    .array(z.string())
    .optional()
    .describe("Explicit steps; else parsed from body."),
  workItemID: z
    .string()
    .optional()
    .describe("Link to a work item"),
  touches: z
    .array(z.string())
    .optional()
    .describe("Files/globs the plan touches."),
});

const listInput = z.object({
  scope: z
    .enum(["session", "project"])
    .default("session")
    .describe("'session' (default) or 'project'."),
  status: z
    .union([STATUS, z.literal("all")])
    .optional()
    .describe("Filter by status; defaults to active."),
  limit: z.number().int().min(1).max(200).optional().describe("Max plans (default 50)."),
});

// Accept both the documented object (`{ id, scope? }`) and a bare plan id.
// Agents often pass the id directly for read-only lookups; the JSON schema
// stays an object, so the model still sees the canonical call shape.
const getInput = z.preprocess(
  (value) => (typeof value === "string" ? { id: value } : value),
  z.object({
    id: z.string().min(1).describe("Plan id, from plans.list or plans.save."),
    scope: z
      .enum(["session", "project"])
      .default("session")
      .describe("'session' (default) or 'project'."),
    discussions: z
      .enum(["open", "resolved", "all"])
      .default("open")
      .describe("Discussions filter; default open."),
  }),
);

const progressInput = z.object({
  id: z.string().min(1).describe("Plan id."),
  stepID: z.string().optional().describe("Step id (s1…) from plans.get."),
  stepText: z.string().optional().describe("Match the step by its text."),
  stepStatus: z.enum(["todo", "doing", "done"]).describe("New step status."),
});

const statusInput = z.object({
  id: z.string().min(1).describe("Plan id."),
  value: STATUS.describe("New plan lifecycle status."),
});

const addDiscussionInput = z.object({
  id: z.string().min(1).describe("Plan id."),
  text: z.string().min(1).describe("Open discussion text."),
  stepID: z.string().optional().describe("Step where it arose (s1…)."),
});

const resolveDiscussionInput = z.object({
  id: z.string().min(1).describe("Plan id."),
  discussionID: z.string().min(1).describe("Discussion id from plans.get."),
  comment: z.string().min(1).describe("Closing comment: the agreed outcome."),
  replyTo: z.string().optional().describe("Comment id this one answers."),
});

const commentInput = z.object({
  id: z.string().min(1).describe("Plan id."),
  discussionID: z.string().min(1).describe("Discussion id from plans.get."),
  text: z.string().min(1).describe("Comment text."),
  replyTo: z.string().optional().describe("Comment id this one answers."),
});

const doctorInput = z.object({});

export function saveTool(ctx: Ctx) {
  return {
    name: "save",
    description:
      "Save the plan: Plan mode allows it (plans.db, not repo files). With id, revises in place and keeps progress.",
    input: saveInput,
    async execute(input: z.infer<typeof saveInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        if (input.id) {
          const existing = getPlan(store.db, input.id);
          if (existing && existing.session_id !== String(toolCtx.sessionID)) {
            return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
          }
        }
        const result = savePlan(store.db, {
          id: input.id,
          title: input.title,
          body: input.body,
          projectID: projectID(ctx),
          projectDirectory: projectDirectory(ctx),
          sessionID: String(toolCtx.sessionID),
          messageID: String(toolCtx.messageID),
          steps: input.steps?.map((text) => ({ text })),
          workItemID: input.workItemID,
          touches: input.touches,
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        // The footprint decides the implicit dependencies of the project run.
        if (result.plan.work_item_id) {
          const item = getWorkItem(store.db, result.plan.work_item_id);
          if (item) recomputeImplicitDeps(store.db, item.product_id);
        }
        // A plan can finish here: manual executions queue a merge to drain.
        wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);
        const checklist =
          result.plan.steps.length > 0
            ? result.plan.steps
                .map((step) => `- [${step.status}] (${step.step_id}) ${step.text}`)
                .join("\n")
            : "Sem passos extraídos.";
        const diff = result.diff;
        const diffLine =
          diff && (diff.added > 0 || diff.removed > 0 || diff.remapped.length > 0)
            ? `diff: ${diff.kept} mantidos, ${diff.added} adicionados, ${diff.removed} removidos` +
              (diff.remapped.length > 0
                ? `; ids: ${diff.remapped.map((r) => `${r.from}→${r.to}`).join(", ")}`
                : "")
            : undefined;
        const lines = [
          `Plano salvo: ${result.plan.title}`,
          renderPlanSummary(result.plan),
          `touches: ${result.plan.touches && result.plan.touches.length > 0 ? result.plan.touches.join(", ") : "none (conflicts with everything)"}`,
          checklist,
        ];
        if (diffLine) lines.push(diffLine);
        lines.push(
          "O checklist acima já está atualizado; não chame plans.get para confirmar. Use plans.get apenas se precisar do body completo.",
        );
        return {
          content: lines.join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function listTool(ctx: Ctx) {
  return {
    name: "list",
    description:
      "List plans with status and step progress; this session by default, project with scope.",
    input: listInput,
    async execute(input: z.infer<typeof listInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const scope = input.scope ?? "session";
        const status = input.status ?? "active";
        const plans = listPlans(store.db, {
          projectID: projectID(ctx),
          projectDirectory: projectDirectory(ctx),
          sessionID: scope === "session" ? String(toolCtx.sessionID) : undefined,
          status: status as PlanStatus | "all",
          limit: input.limit ?? 50,
        });
        if (plans.length === 0) {
          return {
            content:
              scope === "session"
                ? status === "all"
                  ? "Nenhum plano nesta sessão. Use plans.save para persistir um plano."
                  : `Nenhum plano com status '${status}' nesta sessão. Use status='all' para ver todos.`
                : status === "all"
                  ? "Nenhum plano salvo neste projeto."
                  : `Nenhum plano com status '${status}' neste projeto. Use status='all' para ver todos.`,
            metadata: { count: 0, scope },
          };
        }
        const header = `Planos (${scope === "session" ? "sessão atual" : "projeto atual"}, status=${status}): ${plans.length}`;
        return {
          content: [
            header,
            ...plans.map((plan) =>
              scope === "project" ? `${renderPlanSummary(plan)} session=${plan.session_id}` : renderPlanSummary(plan),
            ),
            "",
            "Use plans.get <id> para ler o plano completo.",
          ].join("\n"),
          metadata: { count: plans.length, scope, planIDs: plans.map((plan) => plan.id) },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function getTool(ctx: Ctx) {
  return {
    name: "get",
    description:
      "Read one plan: metadata, steps, markdown; open discussions by default. Bare id accepted.",
    input: getInput,
    async execute(input: z.infer<typeof getInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (input.scope !== "project" && plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; use scope='project' para leitura ou mova o plano no painel");
        }
        const locale = await serverLocale(ctx);
        return {
          content: renderPlanFull(plan, { discussions: input.discussions, locale }),
          metadata: { planID: plan.id, status: plan.status, steps: plan.steps.length },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function progressTool(ctx: Ctx) {
  return {
    name: "progress",
    description:
      "Mark step progress: stepID or stepText + stepStatus. Never edits text; revise with plans.save.",
    input: progressInput,
    async execute(input: z.infer<typeof progressInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        if (input.stepID === undefined && input.stepText === undefined) {
          return fail("informe stepID ou stepText do passo a marcar");
        }
        const result = setStep(store.db, {
          id: input.id,
          stepID: input.stepID,
          stepText: input.stepText,
          status: input.stepStatus,
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        // A plan can finish here: manual executions queue a merge to drain.
        wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);
        const lines = [`Plano atualizado: ${result.plan.title}`, renderPlanSummary(result.plan)];
        // Completion guard: the last step can auto-finish the plan; done with
        // open discussions warns, never blocks.
        const warning = result.plan.status === "done" ? openDiscussionWarning(result.plan) : undefined;
        if (warning) lines.push(warning);
        return {
          content: lines.join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function statusTool(ctx: Ctx) {
  return {
    name: "status",
    description:
      "Set the plan's lifecycle status (active/running/done/archived/superseded). Does not edit content.",
    input: statusInput,
    async execute(input: z.infer<typeof statusInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        const result = setPlanStatus(store.db, input.id, input.value);
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        // A plan can finish here: manual executions queue a merge to drain.
        wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);
        const lines = [`Plano atualizado: ${result.plan.title}`, renderPlanSummary(result.plan)];
        // Completion guard: done with open discussions warns, never blocks.
        const warning = result.plan.status === "done" ? openDiscussionWarning(result.plan) : undefined;
        if (warning) lines.push(warning);
        return {
          content: lines.join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function addDiscussionTool(ctx: Ctx) {
  return {
    name: "addDiscussion",
    description:
      "Record an open discussion against the plan (survives compaction and agent switches). Does not touch steps.",
    input: addDiscussionInput,
    async execute(input: z.infer<typeof addDiscussionInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        const result = addDiscussion(store.db, {
          id: input.id,
          text: input.text,
          sessionID: String(toolCtx.sessionID),
          stepID: input.stepID,
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        return {
          content: [
            `Discussão registrada: ${input.text.trim()}`,
            renderPlanSummary(result.plan),
          ].join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function commentTool(ctx: Ctx) {
  return {
    name: "comment",
    description: "Post a comment in an open discussion thread; replyTo answers a specific comment.",
    input: commentInput,
    async execute(input: z.infer<typeof commentInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        const result = addComment(store.db, {
          id: input.id,
          discussionID: input.discussionID,
          text: input.text,
          sessionID: String(toolCtx.sessionID),
          role: "agent",
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        return {
          content: [
            `Comentário postado: ${input.text.trim()}`,
            renderPlanSummary(result.plan),
          ].join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function resolveDiscussionTool(ctx: Ctx) {
  return {
    name: "resolveDiscussion",
    description: "Resolve a discussion by posting the closing comment (idempotent; re-resolving updates it).",
    input: resolveDiscussionInput,
    async execute(input: z.infer<typeof resolveDiscussionInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        const result = resolveDiscussion(store.db, {
          id: input.id,
          discussionID: input.discussionID,
          comment: input.comment,
          sessionID: String(toolCtx.sessionID),
          role: "agent",
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        return {
          content: [
            `Discussão resolvida: ${input.discussionID}`,
            renderPlanSummary(result.plan),
          ].join("\n"),
          metadata: {
            planID: result.plan.id,
            status: result.plan.status,
            steps: result.plan.steps.length,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function doctorTool(ctx: Ctx) {
  return {
    name: "doctor",
    description:
      "Diagnose the plans subsystem: database path, schema version, plan/step counts.",
    input: doctorInput,
    async execute(): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const info = doctorInfo(store, ctx.app.version);
        return { content: renderDoctor(info), metadata: { ...info } };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function deleteTool(ctx: Ctx) {
  return {
    name: "delete",
    description: "Permanently delete a plan. Prefer status=archived unless the user asked to delete.",
    input: z.object({ id: z.string().min(1).describe("Plan id.") }),
    async execute(input: { id: string }, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        if (plan.session_id !== String(toolCtx.sessionID)) {
          return fail("plano pertence a outra sessão; peça ao usuário para mover o plano no painel");
        }
        const result = deletePlan(store.db, input.id);
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        return {
          content: `Plano removido: ${result.plan.title} (${result.plan.id})`,
          metadata: { planID: result.plan.id, deleted: true },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * Adopts a saved plan into a work item (or unlinks it with `workItemID: null`).
 * Plans created by `plans.save` are born unlinked; this is the way back.
 */
export function linkTool(ctx: Ctx) {
  const linkInput = z.object({
    id: z.string().min(1).describe("Plan id."),
    workItemID: z.string().nullable().describe("Item to link; null unlinks."),
  });
  return {
    name: "link",
    description: "Link a saved plan to a work item; one active plan per item.",
    input: linkInput,
    async execute(input: z.infer<typeof linkInput>): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const plan = getPlan(store.db, input.id);
        if (!plan) return fail(`plano não encontrado: ${input.id}`);
        const result = setPlanWorkItem(store.db, { id: plan.id, workItemID: input.workItemID });
        if (!result.ok) return fail(result.error);
        emitPlanChange({ sessionID: plan.session_id, planID: plan.id });
        return {
          content: input.workItemID
            ? `Plano "${plan.title}" vinculado ao item ${input.workItemID}.`
            : `Plano "${plan.title}" desvinculado do item.`,
          metadata: { planID: plan.id, workItemID: input.workItemID },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/**
 * Move a plan to a SELECTED destination — a session or a project. Moving to a
 * project creates a session there and attaches the plan. With no target it
 * moves into the calling session ("move it here"). This is a user-directed
 * reattachment (the user asked for it); unlike the step/status tools it does
 * not reject plans from another session — that is the point of the move.
 */
export function moveTool(ctx: Ctx) {
  const moveInput = z.object({
    id: z.string().min(1).describe("Plan id."),
    sessionID: z.string().optional().describe("Destination session id."),
    directory: z.string().optional().describe("Project directory; creates a session."),
  });
  return {
    name: "move",
    description: "Move a plan to a chosen session or project (project creates a session). User-directed.",
    input: moveInput,
    async execute(input: z.infer<typeof moveInput>, toolCtx: ToolContext): Promise<ToolResult> {
      try {
        const store = await requireStore();
        const locale = await serverLocale(ctx);
        const hasSession = Boolean(input.sessionID);
        const hasDirectory = Boolean(input.directory);
        if (hasSession && hasDirectory) return fail(tn(locale, "move.error.target"));
        // No explicit target: move into the calling session ("move it here").
        const target: MoveTarget = hasSession
          ? { sessionID: input.sessionID as string }
          : hasDirectory
            ? { directory: input.directory as string }
            : { sessionID: String(toolCtx.sessionID) };
        const result = await movePlanToTarget(ctx, store.db, input.id, target, locale);
        if (!result.ok) return fail(result.error);
        const lines = [
          `Plano movido: ${result.plan.title}`,
          renderPlanSummary(result.plan),
          `sessão: ${result.plan.session_id}`,
        ];
        if (result.createdSession) lines.push("Uma nova sessão foi criada no projeto de destino.");
        return {
          content: lines.join("\n"),
          metadata: {
            planID: result.plan.id,
            sessionID: result.plan.session_id,
            createdSession: result.createdSession,
          },
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

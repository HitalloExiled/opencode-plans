/**
 * Server-side RPC handlers for the Plans panel.
 *
 * The desktop window calls these methods through the server that runs the
 * plugin, so the same hot-reloaded process that owns `plans.db` also serves
 * the panel. No GUI main-process copy of the schema is involved.
 */

import type { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { hostname } from "node:os";
import {
  PlansRpc,
  WORK_STATUS_ORDER,
  type ModelRef,
  type Plan,
  type PlanDiscussion,
  type PlanDiscussionComment,
  type PlanResult,
  type Product,
  type ProductResult,
  type Status,
  type MergeEntryView,
  type RunItemView,
  type RunView,
  type WorkItem,
  type WorkItemDetail,
} from "./contract.js";
import { DEFAULT_MODEL_KEY, parseStoredModel, resolveSessionModel } from "./session-model.js";
import { sortWorkItems } from "./work-list.js";
import { captureWorkItem } from "./work-capture.js";
import { notificationLocale, tn } from "./notifications.js";
import { emitPlanChange } from "./plan-events.js";
import { wakeManualMergeSoon } from "./merge-session.js";
import { cancelProjectRun, preflightRun, resumeProjectRun, retryRunItem, startProjectRun } from "./run-engine.js";
import { beginWork, endWork } from "./work-execution.js";
import {
  activeRun,
  addComment,
  addDiscussion,
  addProductRepo,
  addWorkItemDep as addDepRow,
  countPlans,
  createProduct,
  createWorkItem,
  deleteProduct as deleteProductRow,
  deletePlan,
  deleteWorkItem as deleteWorkItemRow,
  finishPlanExecutions,
  openPlanExecutions,
  markWorkItemDoing,
  depEdges,
  getPlan,
  getPlanByWorkItem,
  getProduct,
  getStore,
  getRun,
  getWorkItem as getWorkItemRow,
  productMap,
  listMergeQueue,
  listPlans,
  listRunItems,
  listProducts,
  listWorkItems as listProductWorkItems,
  listWorkItemsAll,
  movePlan,
  moveWorkItem as moveWorkItemRow,
  placeWorkItem as placeWorkItemRow,
  planProgress,
  plansDbPath,
  recomputeImplicitDeps,
  removeProductRepo,
  removeWorkItemDep as removeDepRow,
  updateProduct as updateProductRow,
  requireStore,
  resolveDiscussion,
  reopenDiscussion,
  resolveProduct,
  savePlan,
  schemaVersion,
  ensureProductRepo as ensureProductRepoRow,
  setProductPrimary,
  setProductRunSettings,
  setStep,
  setPlanWorkItem as setPlanWorkItemRow,
  setWorkItemRepo as setWorkItemRepoRow,
  setWorkItemParent as setParentRow,
  setWorkItemStatus as setStatusRow,
  updatePlan,
  updateWorkItem,
  workItemChildren,
  workItemDeps,
  type Db,
  type DiscussionRow as StoreDiscussionRow,
  type DiscussionCommentRow as StoreDiscussionCommentRow,
  type Plan as StorePlan,
  type Product as StoreProduct,
  type SaveOk,
  type WorkItemRow as StoreWorkItemRow,
  type WriteError,
} from "./store.js";

type Ctx = Plugin.Context;

const toComment = (comment: StoreDiscussionCommentRow): PlanDiscussionComment => ({
  id: comment.id,
  discussionID: comment.discussion_id,
  role: comment.role,
  sessionID: comment.session_id,
  text: comment.text,
  createdAt: comment.created_at,
  ...(comment.reply_to ? { replyID: comment.reply_to } : {}),
});

const toDiscussion = (discussion: StoreDiscussionRow): PlanDiscussion => ({
  id: discussion.id,
  planID: discussion.plan_id,
  text: discussion.text,
  status: discussion.status,
  sessionID: discussion.session_id,
  ...(discussion.step_id ? { stepID: discussion.step_id } : {}),
  createdAt: discussion.created_at,
  ...(discussion.resolved_at ? { resolvedAt: discussion.resolved_at } : {}),
  ...(discussion.comments && discussion.comments.length > 0
    ? { comments: discussion.comments.map(toComment) }
    : {}),
});

const toPlan = (plan: StorePlan): Plan => ({
  id: plan.id,
  projectID: plan.project_id,
  projectDirectory: plan.project_directory,
  sessionID: plan.session_id,
  ...(plan.message_id ? { messageID: plan.message_id } : {}),
  title: plan.title,
  body: plan.body,
  status: plan.status,
  createdAt: plan.created_at,
  updatedAt: plan.updated_at,
  ...(plan.completed_at ? { completedAt: plan.completed_at } : {}),
  ...(plan.work_item_id ? { workItemID: plan.work_item_id } : {}),
  ...(plan.touches && plan.touches.length > 0 ? { touches: plan.touches } : {}),
  steps: plan.steps.map((step) => ({
    id: step.step_id,
    position: step.position,
    text: step.text,
    status: step.status,
  })),
  ...(plan.discussions && plan.discussions.length > 0
    ? { discussions: plan.discussions.map(toDiscussion) }
    : {}),
});

const fromWrite = (result: SaveOk | WriteError): PlanResult =>
  result.ok ? { ok: true, plan: toPlan(result.plan) } : { ok: false, error: result.error };

const toProductRepo = (repo: StoreProduct["repos"][number]) => ({
  id: repo.id,
  directory: repo.directory,
  label: repo.label,
  primary: repo.primary,
  position: repo.position,
});

const toProduct = (product: StoreProduct): Product => ({
  id: product.id,
  name: product.name,
  ...(product.overview ? { overview: product.overview } : {}),
  createdAt: product.created_at,
  updatedAt: product.updated_at,
  ...(product.base_branch ? { baseBranch: product.base_branch } : {}),
  maxParallel: product.max_parallel,
  ...(product.verify_command ? { verifyCommand: product.verify_command } : {}),
  repos: product.repos.map((repo) => ({
    id: repo.id,
    directory: repo.directory,
    label: repo.label,
    primary: repo.primary,
    position: repo.position,
  })),
});

function buildRunView(db: Db, run: NonNullable<ReturnType<typeof getRun>>): RunView {
  const items: RunItemView[] = listRunItems(db, run.id).map((item) => ({
    itemID: item.work_item_id,
    title: getWorkItemRow(db, item.work_item_id)?.title ?? item.work_item_id,
    status: item.status,
    ...(item.branch ? { branch: item.branch } : {}),
    ...(item.worktree ? { worktree: item.worktree } : {}),
    ...(item.session_id ? { sessionID: item.session_id } : {}),
    ...(item.started_at ? { startedAt: item.started_at } : {}),
    ...(item.finished_at ? { finishedAt: item.finished_at } : {}),
    ...(item.merged_sha ? { mergedSha: item.merged_sha } : {}),
    ...(item.error ? { error: item.error } : {}),
  }));
  const queue: MergeEntryView[] = listMergeQueue(db, run.id).map((entry) => ({
    id: entry.id,
    itemID: entry.work_item_id,
    title: getWorkItemRow(db, entry.work_item_id)?.title ?? entry.work_item_id,
    status: entry.status,
    enqueuedAt: entry.enqueued_at,
    ...(entry.claimed_at ? { claimedAt: entry.claimed_at } : {}),
    ...(entry.finished_at ? { finishedAt: entry.finished_at } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  }));
  return {
    id: run.id,
    productID: run.product_id,
    baseRef: run.base_ref,
    status: run.status,
    maxParallel: run.max_parallel,
    ...(run.merge_session_id ? { mergeSessionID: run.merge_session_id } : {}),
    startedAt: run.started_at,
    ...(run.finished_at ? { finishedAt: run.finished_at } : {}),
    ...(run.error ? { error: run.error } : {}),
    items,
    queue,
  };
}

const productOk = (product: StoreProduct): ProductResult => ({ ok: true, product: toProduct(product) });

const productError = (
  error: string,
  extra: { needsConfirmation?: boolean | undefined; items?: number | undefined } = {},
): ProductResult => ({
  ok: false,
  error,
  ...(extra.needsConfirmation ? { needsConfirmation: true } : {}),
  ...(extra.items !== undefined ? { items: extra.items } : {}),
});

const toWorkItem = (db: Db, item: StoreWorkItemRow): WorkItem => ({
  id: item.id,
  productID: item.product_id,
  ...(item.repo_id ? { repoID: item.repo_id } : {}),
  ...(item.parent_id ? { parentID: item.parent_id } : {}),
  title: item.title,
  status: item.status,
  rank: item.rank,
  origin: item.origin,
  createdAt: item.created_at,
  updatedAt: item.updated_at,
  blockedBy: workItemDeps(db, item.id).blockedBy.map((dep) => ({
    title: dep.title,
    status: dep.status,
  })),
});

const toWorkItemFull = (db: Db, item: StoreWorkItemRow): WorkItemDetail["item"] => ({
  ...toWorkItem(db, item),
  body: item.body,
  ...(item.closed_at ? { closedAt: item.closed_at } : {}),
});



/** Tell the session that the user changed a plan from the panel. */
async function notify(
  ctx: Ctx,
  sessionID: string | undefined,
  text: string,
  planID: string,
  description: string,
): Promise<void> {
  if (!sessionID) return;
  try {
    await ctx.session.synthetic({
      sessionID: sessionID as never,
      text,
      description,
      resume: false,
      metadata: { source: "plans", planID },
    });
  } catch (error) {
    console.error(
      `[plans] could not notify session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Short excerpt of a discussion text/comment for the synthetic nudge: the
 * notification names the change, not the whole thread (same ~80-char clamp
 * the rendered mentions use).
 */
function excerpt(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The canonical directory of the routed location — the identity that survives a
 * duplicate project entry for the same directory (two stamps, one folder).
 */
function canonicalDirectory(ctx: Ctx): string {
  return String(ctx.location.project.canonical ?? ctx.location.directory);
}

export function createRpcHandlers(ctx: Ctx): RpcHandlers<typeof PlansRpc> {
  return {
    status: async (): Promise<Status> => {
      const { store, reason } = await getStore();
      return {
        driver: store ? "sqlite" : "none",
        dbPath: plansDbPath(),
        version: store ? schemaVersion(store.db) : 0,
        ...(reason ? { error: reason } : {}),
        server: {
          pid: process.pid,
          hostname: hostname(),
          appVersion: ctx.app.version,
          dbPath: plansDbPath(),
        },
      };
    },

    executing: async (): Promise<string[]> => {
      const { store } = await getStore();
      return store ? openPlanExecutions(store.db) : [];
    },

    list: async (input) => {
      const store = await requireStore();
      const scope = input.scope ?? "session";
      const sessionID = input.sessionID ? String(input.sessionID) : undefined;
      if (scope === "session" && !sessionID) return [];
      return listPlans(store.db, {
        projectID: scope === "all" ? undefined : String(ctx.location.project.id),
        projectDirectory: scope === "all" ? undefined : canonicalDirectory(ctx),
        sessionID: scope === "session" ? sessionID : undefined,
        status: input.status,
        limit: input.limit,
        offset: input.offset,
      }).map(toPlan);
    },

    count: async (input) => {
      const store = await requireStore();
      const scope = input.scope ?? "session";
      const sessionID = input.sessionID ? String(input.sessionID) : undefined;
      if (scope === "session" && !sessionID) return 0;
      return countPlans(store.db, {
        projectID: scope === "all" ? undefined : String(ctx.location.project.id),
        projectDirectory: scope === "all" ? undefined : canonicalDirectory(ctx),
        sessionID: scope === "session" ? sessionID : undefined,
        status: input.status,
      });
    },

    get: async (id) => {
      const store = await requireStore();
      const plan = getPlan(store.db, id);
      return plan ? toPlan(plan) : null;
    },

    save: async (input) => {
      const store = await requireStore();
      if (input.id) {
        const existing = getPlan(store.db, input.id);
        if (!existing) return { ok: false, error: `plano não encontrado: ${input.id}` };
        if (existing.session_id !== input.sessionID) {
          return { ok: false, error: "plano pertence a outra sessão; peça ao usuário para mover o plano no painel" };
        }
      }
      const result = savePlan(store.db, {
        id: input.id,
        title: input.title,
        body: input.body,
        steps: input.steps?.map((text) => ({ text })),
        projectID: String(ctx.location.project.id),
        projectDirectory: String(ctx.location.project.canonical ?? ctx.location.directory),
        sessionID: input.sessionID,
        workItemID: input.workItemID ?? null,
        touches: input.touches,
        locale: notificationLocale(input.locale),
      });
      if (result.ok) {
        emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
        if (result.plan.work_item_id) {
          const item = getWorkItemRow(store.db, result.plan.work_item_id);
          if (item) recomputeImplicitDeps(store.db, item.product_id);
        }
        // A plan can finish here: manual executions queue a merge to drain.
        wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);
      }
      return fromWrite(result);
    },

    update: async (input) => {
      const store = await requireStore();
      const result = updatePlan(store.db, {
        id: input.id,
        status: input.status,
        title: input.title,
        body: input.body,
        locale: notificationLocale(input.locale),
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);

      if (!input.silent) {
        const locale = notificationLocale(input.locale);
        if (input.status) {
          await notify(
            ctx,
            result.plan.session_id,
            tn(locale, "plan.status", result.plan.title, tn(locale, `status.${input.status}`)),
            result.plan.id,
            tn(
              locale,
              "plan.status.action",
              tn(locale, `status.${input.status}.action`),
              result.plan.title,
            ),
          );
        } else {
          await notify(
            ctx,
            result.plan.session_id,
            tn(locale, "plan.updated", result.plan.title),
            result.plan.id,
            tn(locale, "plan.updated.action", result.plan.title),
          );
        }
      }
      return fromWrite(result);
    },

    setStep: async (input) => {
      const store = await requireStore();
      const result = setStep(store.db, {
        id: input.id,
        stepID: input.stepID,
        status: input.status,
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      wakeManualMergeSoon(ctx, store.db, result.plan.project_directory);

      const step = result.plan.steps.find((item) => item.step_id === input.stepID);
      const { done, total } = planProgress(result.plan);
      const stepText = step?.text ?? input.stepID;
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(
          locale,
          "step.status",
          stepText,
          tn(locale, `step.${input.status}`),
          result.plan.title,
          done,
          total,
        ),
        result.plan.id,
        tn(
          locale,
          "step.status.action",
          tn(locale, `step.${input.status}.action`),
          stepText,
          done,
          total,
        ),
      );
      return fromWrite(result);
    },

    addDiscussion: async (input) => {
      const store = await requireStore();
      const plan = getPlan(store.db, input.id);
      const result = addDiscussion(store.db, {
        id: input.id,
        text: input.text,
        sessionID: input.sessionID ?? plan?.session_id ?? "",
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "discussion.opened", result.plan.title, excerpt(input.text)),
        result.plan.id,
        tn(locale, "discussion.opened.action", result.plan.title),
      );
      return fromWrite(result);
    },

    resolveDiscussion: async (input) => {
      const store = await requireStore();
      const plan = getPlan(store.db, input.id);
      const result = resolveDiscussion(store.db, {
        id: input.id,
        discussionID: input.discussionID,
        comment: input.comment,
        sessionID: input.sessionID ?? plan?.session_id ?? "",
        role: "user",
        ...(input.replyID ? { replyTo: input.replyID } : {}),
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "discussion.resolved", result.plan.title, excerpt(input.comment)),
        result.plan.id,
        tn(locale, "discussion.resolved.action", result.plan.title),
      );
      return fromWrite(result);
    },

    comment: async (input) => {
      const store = await requireStore();
      const plan = getPlan(store.db, input.id);
      const result = addComment(store.db, {
        id: input.id,
        discussionID: input.discussionID,
        text: input.text,
        sessionID: input.sessionID ?? plan?.session_id ?? "",
        role: "user",
        ...(input.replyID ? { replyTo: input.replyID } : {}),
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "discussion.comment", result.plan.title, excerpt(input.text)),
        result.plan.id,
        tn(locale, "discussion.comment.action", result.plan.title),
      );
      return fromWrite(result);
    },

    reopenDiscussion: async (input) => {
      const store = await requireStore();
      const result = reopenDiscussion(store.db, { id: input.id, discussionID: input.discussionID });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "discussion.reopened", result.plan.title),
        result.plan.id,
        tn(locale, "discussion.reopened.action", result.plan.title),
      );
      return fromWrite(result);
    },

    remove: async (input) => {
      const store = await requireStore();
      const result = deletePlan(store.db, input.id);
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "plan.removed", result.plan.title),
        result.plan.id,
        tn(locale, "plan.removed.action", result.plan.title),
      );
      return fromWrite(result);
    },

    move: async (input) => {
      const store = await requireStore();
      const plan = getPlan(store.db, input.id);
      if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
      const directory = canonicalDirectory(ctx);
      // One directory can carry two project entries (duplicate stamps): accept
      // when the plan's id OR its directory is this project's.
      if (plan.project_id !== String(ctx.location.project.id) && plan.project_directory !== directory) {
        return { ok: false, error: "o plano pertence a outro projeto" };
      }
      if (plan.session_id === input.sessionID) return { ok: true, plan: toPlan(plan) };

      const from = plan.session_id;
      const result = movePlan(store.db, input.id, input.sessionID, {
        projectID: String(ctx.location.project.id),
        projectDirectory: directory,
      });
      if (!result.ok) return fromWrite(result);
      emitPlanChange({ sessionID: from, planID: result.plan.id });
      emitPlanChange({ sessionID: result.plan.session_id, planID: result.plan.id });
      const locale = notificationLocale(input.locale);
      await notify(
        ctx,
        result.plan.session_id,
        tn(locale, "plan.moved", result.plan.title),
        result.plan.id,
        tn(locale, "plan.moved.action", result.plan.title),
      );
      return fromWrite(result);
    },

    /**
     * Remember the interface locale for server-side messages (the /save-plan
     * command). The server context has no locale; EN-US is the fallback.
     */
    setLocale: async (locale) => {
      await ctx.storage.set("locale", locale);
      return null;
    },

    listProducts: async () => {
      const store = await requireStore();
      return listProducts(store.db).map(toProduct);
    },

    createProduct: async (input) => {
      const store = await requireStore();
      const result = createProduct(store.db, {
        name: input.name,
        overview: input.overview,
        repos: (input.repos ?? []).map((repo) => ({
          directory: repo.directory,
          ...(repo.label ? { label: repo.label } : {}),
        })),
      });
      return result.ok ? productOk(result.product) : productError(result.error);
    },

    updateProduct: async (input) => {
      const store = await requireStore();
      const result = updateProductRow(store.db, {
        id: input.id,
        name: input.name,
        overview: input.overview,
      });
      return result.ok ? productOk(result.product) : productError(result.error);
    },

    addProductRepo: async (input) => {
      const store = await requireStore();
      const result = addProductRepo(store.db, input.productID, {
        directory: input.directory,
        ...(input.label ? { label: input.label } : {}),
      });
      if (!result.ok) return productError(result.error);
      const product = getProduct(store.db, input.productID);
      return product ? productOk(product) : productError("produto não encontrado após adicionar o repositório");
    },

    removeProductRepo: async (input) => {
      const store = await requireStore();
      const result = removeProductRepo(store.db, input.productID, input.repoID, {
        confirm: input.confirm === true,
      });
      if (!result.ok) {
        return productError(result.error, {
          needsConfirmation: result.needsConfirmation === true,
          ...(result.items !== undefined ? { items: result.items } : {}),
        });
      }
      const product = getProduct(store.db, input.productID);
      return product ? productOk(product) : productError("produto não encontrado após remover o repositório");
    },

    setProductPrimary: async (input) => {
      const store = await requireStore();
      const result = setProductPrimary(store.db, input.productID, input.repoID);
      if (!result.ok) return productError(result.error);
      const product = getProduct(store.db, input.productID);
      return product ? productOk(product) : productError("produto não encontrado após trocar o primary");
    },

    listWorkItems: async (input) => {
      const store = await requireStore();
      if (input.scope === "project") {
        if (!input.directory) return [];
        const resolved = resolveProduct(store.db, input.directory);
        if (!resolved) return [];
        return [
          {
            product: toProduct(resolved.product),
            items: sortWorkItems(listProductWorkItems(store.db, resolved.product.id)).map((item) =>
              toWorkItem(store.db, item),
            ),
          },
        ];
      }

      const products = listProducts(store.db);
      const byProject = new Map<string, StoreWorkItemRow[]>();
      for (const item of listWorkItemsAll(store.db)) {
        const bucket = byProject.get(item.product_id);
        if (bucket) bucket.push(item);
        else byProject.set(item.product_id, [item]);
      }
      return products
        .map((product) => ({ product, items: sortWorkItems(byProject.get(product.id) ?? []) }))
        .filter((group) => group.items.length > 0)
        .sort((a, b) => a.product.name.localeCompare(b.product.name))
        .map((group) => ({
          product: toProduct(group.product),
          items: group.items.map((item) => toWorkItem(store.db, item)),
        }));
    },

    getWorkItem: async (input) => {
      const store = await requireStore();
      const item = getWorkItemRow(store.db, input.id);
      if (!item) return null;
      const product = getProduct(store.db, item.product_id);
      if (!product) return null;
      const deps = workItemDeps(store.db, item.id);
      const parent = item.parent_id ? getWorkItemRow(store.db, item.parent_id) : undefined;
      const plan = getPlanByWorkItem(store.db, item.id);
      const progress = plan ? planProgress(plan) : undefined;
      return {
        item: toWorkItemFull(store.db, item),
        product: toProduct(product),
        map: productMap(store.db, item.product_id),
        blockedBy: deps.blockedBy.map((dep) => toWorkItem(store.db, dep)),
        blocks: deps.blocks.map((dep) => toWorkItem(store.db, dep)),
        parent: parent ? toWorkItem(store.db, parent) : null,
        children: workItemChildren(store.db, item.id).map((child) => toWorkItem(store.db, child)),
        mergePending: Boolean(
          store.db
            .prepare(
              "SELECT 1 AS one FROM merge_queue WHERE work_item_id = ? AND run_id IS NULL AND status IN ('queued', 'merging') LIMIT 1",
            )
            .get(item.id),
        ),
        plan: plan && progress
          ? {
              id: plan.id,
              title: plan.title,
              status: plan.status,
              done: progress.done,
              total: progress.total,
              updatedAt: plan.updated_at,
              sessionID: plan.session_id,
            }
          : null,
      };
    },

    saveWorkItem: async (input) => {
      const store = await requireStore();
      if (input.id) {
        const result = updateWorkItem(store.db, { id: input.id, title: input.title, body: input.body });
        return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
      }
      if (input.productID) {
        const result = createWorkItem(store.db, {
          productID: input.productID,
          title: input.title,
          body: input.body,
          origin: "user",
        });
        if (!result.ok) return { ok: false, error: result.error };
        emitPlanChange({ sessionID: "" });
        return { ok: true, item: toWorkItem(store.db, result.item) };
      }
      if (!input.directory) {
        return { ok: false, error: "produto ou diretório é obrigatório para criar um work item" };
      }
      const result = captureWorkItem(store.db, {
        directory: input.directory,
        title: input.title,
        body: input.body,
      });
      return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
    },

    setWorkItemStatus: async (input) => {
      const store = await requireStore();
      const result = setStatusRow(store.db, { id: input.id, status: input.status });
      return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
    },

    moveWorkItem: async (input) => {
      const store = await requireStore();
      const result = moveWorkItemRow(store.db, { id: input.id, direction: input.direction });
      return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
    },

    placeWorkItem: async (input) => {
      const store = await requireStore();
      const result = placeWorkItemRow(store.db, {
        id: input.id,
        status: input.status,
        position: input.position,
      });
      return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
    },

    getWorkGraph: async (input) => {
      const store = await requireStore();
      const items = listProductWorkItems(store.db, input.productID);
      const nodes = items.map((item) => {
        const plan = getPlanByWorkItem(store.db, item.id);
        const progress = plan ? planProgress(plan) : undefined;
        return {
          id: item.id,
          title: item.title,
          status: item.status,
          rank: item.rank,
          createdAt: item.created_at,
          ...(plan && progress
            ? {
                plan: {
                  id: plan.id,
                  title: plan.title,
                  status: plan.status,
                  done: progress.done,
                  total: progress.total,
                },
              }
            : {}),
        };
      });
      const edges = depEdges(store.db, input.productID).map((edge) => ({
        itemID: edge.itemID,
        blocksID: edge.blocksID,
        kind: edge.kind === "implicit" ? ("implicit" as const) : ("explicit" as const),
        ...(edge.reason ? { reason: edge.reason } : {}),
      }));
      return { nodes, edges };
    },

    setPlanWorkItem: async (input) => {
      const store = await requireStore();
      const result = setPlanWorkItemRow(store.db, { id: input.id, workItemID: input.workItemID });
      if (!result.ok) return { ok: false, error: result.error };
      emitPlanChange({ sessionID: "", planID: input.id });
      return { ok: true };
    },

    deleteWorkItem: async (input) => {
      const store = await requireStore();
      const result = deleteWorkItemRow(store.db, input.id);
      if (!result.ok) return { ok: false, error: result.error };
      emitPlanChange({ sessionID: "" });
      return { ok: true };
    },

    deleteProduct: async (input) => {
      const store = await requireStore();
      const result = deleteProductRow(store.db, input.id);
      if (!result.ok) return { ok: false, error: result.error };
      emitPlanChange({ sessionID: "" });
      return { ok: true };
    },

    setWorkItemRepo: async (input) => {
      const store = await requireStore();
      const result = setWorkItemRepoRow(store.db, { id: input.id, repoID: input.repoID });
      return result.ok ? { ok: true, item: toWorkItem(store.db, result.item) } : { ok: false, error: result.error };
    },

    ensureProductRepo: async (input) => {
      const store = await requireStore();
      const result = ensureProductRepoRow(store.db, input.productID, input.directory);
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, repo: toProductRepo(result.repo), created: result.created };
    },

    addWorkItemDep: async (input) => {
      const store = await requireStore();
      const result = addDepRow(store.db, { itemID: input.itemID, blocksID: input.blocksID });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },

    removeWorkItemDep: async (input) => {
      const store = await requireStore();
      const result = removeDepRow(store.db, { itemID: input.itemID, blocksID: input.blocksID });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },

    setWorkItemParent: async (input) => {
      const store = await requireStore();
      const result = setParentRow(store.db, { id: input.id, parentID: input.parentID ?? null });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },
    runPreflight: async (input) => {
      const store = await requireStore();
      const result = await preflightRun(store.db, input.productID, input.directory);
      if (!result.ok) return { ok: false, blockers: result.blockers, items: [] };
      return {
        ok: true,
        blockers: [],
        baseRef: result.value.baseRef,
        maxParallel: result.value.maxParallel,
        items: result.value.items.map((entry) => ({
          itemID: entry.item.id,
          title: entry.item.title,
          planID: entry.plan.id,
          planTitle: entry.plan.title,
          deps: entry.deps,
        })),
      };
    },

    runStart: async (input) => {
      const store = await requireStore();
      return startProjectRun(ctx, store.db, { productID: input.productID, directory: input.directory });
    },

    runActive: async (input) => {
      const store = await requireStore();
      const run = activeRun(store.db, input.productID);
      return run ? buildRunView(store.db, run) : null;
    },

    runGet: async (input) => {
      const store = await requireStore();
      const run = getRun(store.db, input.runID);
      return run ? buildRunView(store.db, run) : null;
    },

    runCancel: async (input) => {
      const store = await requireStore();
      return cancelProjectRun(ctx, store.db, input.runID);
    },

    executionBegin: async (input) => {
      const store = await requireStore();
      const plan = getPlan(store.db, input.planID);
      if (!plan) return { ok: false, error: `plano não encontrado: ${input.planID}` };
      const itemID = input.workItemID ?? plan.work_item_id ?? undefined;
      // A plan without a work item keeps today's behavior: no branch.
      if (!itemID) return { ok: true, skipped: true };
      const result = await beginWork({
        db: store.db,
        repo: plan.project_directory,
        itemID,
        planID: plan.id,
        sessionID: input.sessionID ?? plan.session_id,
      });
      // `blocked` is optional in the schema: an explicit `undefined` value
      // fails Effect Schema's JSON encoding ("Expected JSON value"), so the
      // key must be omitted rather than set to undefined when it is absent.
      if (!result.ok) return result.blocked ? { ok: false, error: result.error, blocked: true } : { ok: false, error: result.error };
      // The item is being worked on from now on: it stays doing until the merge
      // closes it. A plan without an item never reaches this point.
      const moved = markWorkItemDoing(store.db, itemID);
      if (moved.moved) emitPlanChange({ sessionID: "", planID: plan.id });
      return {
        ok: true,
        mode: result.mode,
        branch: result.branch,
        directory: result.directory,
        executionID: result.execution.id,
      };
    },

    executionEnd: async (input) => {
      const store = await requireStore();
      endWork(store.db, input.planID);
      finishPlanExecutions(store.db, input.planID);
      return { ok: true };
    },

    runResume: async (input) => {
      const store = await requireStore();
      return resumeProjectRun(ctx, store.db, input.runID);
    },

    runRetry: async (input) => {
      const store = await requireStore();
      return retryRunItem(ctx, store.db, input.runID, input.itemID);
    },

    runSettings: async (input) => {
      const store = await requireStore();
      const result = setProductRunSettings(store.db, input.productID, {
        baseBranch: input.baseBranch,
        maxParallel: input.maxParallel,
        verifyCommand: input.verifyCommand,
      });
      return result.ok ? productOk(result.product) : productError(result.error);
    },

    modelDefault: async (input) => {
      const model = input.model;
      if (model !== undefined) {
        if (model === null) {
          await ctx.storage.remove(DEFAULT_MODEL_KEY);
        } else {
          try {
            const models = await ctx.model.list();
            if (!models.data.some((m) => m.id === model.id && m.providerID === model.providerID)) {
              return { ok: false, error: "modelo não encontrado" };
            }
          } catch {
            return { ok: false, error: "não foi possível validar o modelo" };
          }
          await ctx.storage.set(DEFAULT_MODEL_KEY, model);
        }
      }
      const stored = parseStoredModel(await ctx.storage.get(DEFAULT_MODEL_KEY));
      const resolved = await resolveSessionModel(ctx);
      // JSON-clean output: the runtime's codec rejects optional keys present
      // with undefined values (notes #267), so omit them instead of sending
      // `model: undefined`.
      const result: { ok: boolean; model?: ModelRef; resolved?: ModelRef } = { ok: true };
      if (stored) result.model = stored;
      if (resolved) result.resolved = resolved;
      return result;
    },

  };
}

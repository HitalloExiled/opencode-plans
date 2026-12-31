/**
 * Plans GUI/server contract.
 *
 * The window talks to the server plugin over RPC, not to a GUI main process:
 * the server entry is the process that owns `plans.db` and hot-reloads with
 * the plugin. That keeps list/read/write on one schema and lets the panel work
 * even while the desktop's GUI host still has an older main entry loaded.
 */

import { Rpc } from "@opencode/schema/rpc";
import { Schema } from "effect";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type PlanStatus = "active" | "running" | "done" | "archived" | "superseded";
export type StepStatus = "todo" | "doing" | "done";
export type PlanScope = "session" | "project" | "all";

export type PlanStep = {
  id: string;
  position: number;
  text: string;
  status: StepStatus;
};

export type DiscussionStatus = "open" | "resolved";

/** Who wrote a thread comment. */
export type CommentRole = "user" | "agent";

/** One comment of a discussion thread (v17); `replyID` points at another comment of the same thread. */
export type PlanDiscussionComment = {
  id: string;
  discussionID: string;
  role: CommentRole;
  /** Session the comment was posted from (provenance). */
  sessionID: string;
  text: string;
  createdAt: string;
  /** Parent comment; undefined = replying to the root. */
  replyID?: string | undefined;
};

/** An open discussion recorded against a plan; survives compaction and switches. */
export type PlanDiscussion = {
  id: string;
  planID: string;
  text: string;
  status: DiscussionStatus;
  /** Session the discussion arose in (provenance). */
  sessionID: string;
  /** Step the discussion arose on, when known (provenance). */
  stepID?: string | undefined;
  createdAt: string;
  resolvedAt?: string | undefined;
  /** The thread's comments, oldest first (v17). */
  comments?: readonly PlanDiscussionComment[] | undefined;
};

export type Plan = {
  id: string;
  projectID: string;
  projectDirectory: string;
  sessionID: string;
  messageID?: string | undefined;
  title: string;
  body: string;
  status: PlanStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | undefined;
  workItemID?: string | undefined;
  steps: readonly PlanStep[];
  /** Open discussions recorded against the plan (v16). */
  discussions?: readonly PlanDiscussion[] | undefined;
};

export type PlanResult = {
  ok: boolean;
  error?: string | undefined;
  plan?: Plan | undefined;
};

export type ListOptions = {
  scope?: PlanScope | undefined;
  sessionID?: string | undefined;
  status?: PlanStatus | "all" | undefined;
  limit?: number | undefined;
  /** Rows to skip, for the global page's infinite scroll. */
  offset?: number | undefined;
};

export type UpdateInput = {
  id: string;
  status?: PlanStatus | undefined;
  title?: string | undefined;
  body?: string | undefined;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
};

export type StepInput = {
  id: string;
  stepID: string;
  status: StepStatus;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
};

export type RemoveInput = {
  id: string;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
};

export type MoveInput = {
  id: string;
  /** Destination session. */
  sessionID: string;
};

/** Server-process identity the panel shows: which server this plugin runs on. */
export type ServerBlock = {
  pid: number;
  hostname?: string | undefined;
  appVersion: string;
  dbPath: string;
};

export type Status = {
  driver: "sqlite" | "none";
  dbPath: string;
  version: number;
  error?: string | undefined;
  /** Which server process answered; absent on older servers. */
  server?: ServerBlock | undefined;
};

export type ProductRepo = {
  id: string;
  directory: string;
  label: string;
  primary: boolean;
  position: number;
};

export type Product = {
  id: string;
  name: string;
  /** Overview: what the product is, read by the agent when planning. */
  overview?: string | undefined;
  createdAt: string;
  updatedAt: string;
  repos: readonly ProductRepo[];
  /** Run settings (F4). */
  baseBranch?: string | undefined;
  maxParallel?: number | undefined;
  verifyCommand?: string | undefined;
};

export type ProductResult = {
  ok: boolean;
  error?: string | undefined;
  product?: Product | undefined;
  /** The workspace has items; send `confirm: true` to remove it anyway. */
  needsConfirmation?: boolean | undefined;
  items?: number | undefined;
};

export type CreateProductInput = {
  name: string;
  repos: readonly { directory: string; label?: string | undefined }[];
};

export type ProductRepoInput = {
  productID: string;
  directory: string;
  label?: string | undefined;
};

export type ProductRepoRef = {
  productID: string;
  repoID: string;
};

export type RemoveProductRepoInput = ProductRepoRef & {
  confirm?: boolean | undefined;
};

export type WorkItemStatus = "backlog" | "ready" | "doing" | "blocked" | "done" | "dropped";
export type WorkOrigin = "user" | "agent";

/** UI order of the status sections and board columns. */
export const WORK_STATUS_ORDER = ["doing", "ready", "blocked", "backlog", "done", "dropped"] as const;

/** Allowed status moves. Same-status is a no-op; anything else is rejected. */
export const WORK_ITEM_TRANSITIONS: Record<WorkItemStatus, readonly WorkItemStatus[]> = {
  backlog: ["ready", "dropped"],
  ready: ["doing", "blocked", "backlog", "dropped"],
  doing: ["done", "blocked", "ready", "dropped"],
  blocked: ["ready", "doing", "dropped"],
  done: ["ready"],
  dropped: ["backlog", "ready"],
};

/** A dependency in the shape a gate or a tooltip needs: what to name and why. */
export type WorkBlocker = { title: string; status: WorkItemStatus };

export type WorkItem = {
  id: string;
  productID: string;
  repoID?: string | undefined;
  parentID?: string | undefined;
  title: string;
  status: WorkItemStatus;
  rank: number;
  origin: WorkOrigin;
  createdAt: string;
  updatedAt: string;
  blockedBy: readonly WorkBlocker[];
};

export type WorkGroup = {
  product: Product;
  items: readonly WorkItem[];
};

export type WorkListInput = {
  scope: "product" | "all";
  /** Session directory; resolves the project for `scope: "project"`. */
  directory?: string | undefined;
};

export type WorkMapEntry = {
  id: string;
  title: string;
  status: WorkItemStatus;
  /** Items this one waits for. */
  blockedBy: readonly WorkBlocker[];
};

export type WorkItemDetail = {
  item: WorkItem & { body: string; closedAt?: string | undefined };
  product: Product;
  /** Every card of the product with its blockers (the overview). */
  map: readonly WorkMapEntry[];
  /** Items this one depends on. */
  blockedBy: readonly WorkItem[];
  /** Items that depend on this one. */
  blocks: readonly WorkItem[];
  /** Root parent, when this item is a child. */
  parent?: WorkItem | null | undefined;
  /** Direct children when this item is a root. */
  children: readonly WorkItem[];
  /** The plan that executes this item, when it has one. */
  plan?: PlanSummary | null | undefined;
  /** A merge entry waiting in the queue (manual execution). */
  mergePending?: boolean | undefined;
};

export type SaveWorkItemInput = {
  id?: string | undefined;
  /** Required when creating: resolves (or creates) the product. */
  directory?: string | undefined;
  title: string;
  body?: string | undefined;
};

export type WorkItemResult = {
  ok: boolean;
  error?: string | undefined;
  item?: WorkItem | undefined;
};

export type MoveWorkItemInput = {
  id: string;
  direction: "up" | "down";
};

export type WorkItemDepInput = {
  itemID: string;
  blocksID: string;
};

export type SetWorkItemParentInput = {
  id: string;
  /** null clears the parent. */
  parentID?: string | null | undefined;
};

/** The model reference the GUI submits for the default model. */
export type ModelRef = {
  id: string;
  providerID: string;
  variant?: string | undefined;
};

export type ModelDefaultResult = {
  ok: boolean;
  error?: string | undefined;
  /** The explicitly pinned model, when set. */
  model?: ModelRef | undefined;
  /** The effective model (pinned or last-used), undefined when OpenCode's default applies. */
  resolved?: ModelRef | undefined;
};

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const optString = Schema.optional(Schema.String);
const optNum = Schema.optional(Schema.Number);

export const planStatusSchema = Schema.Union([
  Schema.Literal("active"),
  Schema.Literal("running"),
  Schema.Literal("done"),
  Schema.Literal("archived"),
  Schema.Literal("superseded"),
]);

export const planScopeSchema = Schema.Union([
  Schema.Literal("session"),
  Schema.Literal("project"),
  Schema.Literal("all"),
]);

export const stepStatusSchema = Schema.Union([
  Schema.Literal("todo"),
  Schema.Literal("doing"),
  Schema.Literal("done"),
]);

export const planStepSchema = Schema.Struct({
  id: Schema.String,
  position: Schema.Number,
  text: Schema.String,
  status: stepStatusSchema,
});

export const discussionStatusSchema = Schema.Union([
  Schema.Literal("open"),
  Schema.Literal("resolved"),
]);

const commentRoleSchema = Schema.Union([
  Schema.Literal("user"),
  Schema.Literal("agent"),
]);

export const planDiscussionCommentSchema = Schema.Struct({
  id: Schema.String,
  discussionID: Schema.String,
  role: commentRoleSchema,
  sessionID: Schema.String,
  text: Schema.String,
  createdAt: Schema.String,
  replyID: optString,
});

export const planDiscussionSchema = Schema.Struct({
  id: Schema.String,
  planID: Schema.String,
  text: Schema.String,
  status: discussionStatusSchema,
  sessionID: Schema.String,
  stepID: optString,
  createdAt: Schema.String,
  resolvedAt: optString,
  comments: Schema.optional(Schema.Array(planDiscussionCommentSchema)),
});

export const planSchema = Schema.Struct({
  id: Schema.String,
  projectID: Schema.String,
  projectDirectory: Schema.String,
  sessionID: Schema.String,
  messageID: optString,
  title: Schema.String,
  body: Schema.String,
  status: planStatusSchema,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  completedAt: optString,
  workItemID: optString,
  touches: Schema.optional(Schema.Array(Schema.String)),
  steps: Schema.Array(planStepSchema),
  discussions: Schema.optional(Schema.Array(planDiscussionSchema)),
});

export type PlanSummary = {
  id: string;
  title: string;
  status: PlanStatus;
  done: number;
  total: number;
  updatedAt: string;
  /** Session that owns the plan; opening it shows the plan there. */
  sessionID: string;
};

export const planSummarySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: planStatusSchema,
  done: Schema.Number,
  total: Schema.Number,
  updatedAt: Schema.String,
  sessionID: Schema.String,
});

export const planResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  plan: Schema.optional(planSchema),
});

export const productRepoSchema = Schema.Struct({
  id: Schema.String,
  directory: Schema.String,
  label: Schema.String,
  primary: Schema.Boolean,
  position: Schema.Number,
});

export const productSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  overview: optString,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  repos: Schema.Array(productRepoSchema),
  baseBranch: optString,
  maxParallel: Schema.optional(Schema.Number),
  verifyCommand: optString,
});

export const productResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  product: Schema.optional(productSchema),
  needsConfirmation: Schema.optional(Schema.Boolean),
  items: optNum,
});

export const createProductInputSchema = Schema.Struct({
  name: Schema.String,
  overview: optString,
  repos: Schema.optional(Schema.Array(Schema.Struct({ directory: Schema.String, label: optString }))),
});

export const updateProductInputSchema = Schema.Struct({
  id: Schema.String,
  name: optString,
  overview: Schema.optional(Schema.NullOr(Schema.String)),
});

export const productRepoInputSchema = Schema.Struct({
  productID: Schema.String,
  directory: Schema.String,
  label: optString,
});

export const productRepoRefSchema = Schema.Struct({
  productID: Schema.String,
  repoID: Schema.String,
});

export const removeProductRepoInputSchema = Schema.Struct({
  productID: Schema.String,
  repoID: Schema.String,
  confirm: Schema.optional(Schema.Boolean),
});

export const workStatusSchema = Schema.Union([
  Schema.Literal("backlog"),
  Schema.Literal("ready"),
  Schema.Literal("doing"),
  Schema.Literal("blocked"),
  Schema.Literal("done"),
  Schema.Literal("dropped"),
]);

export const workOriginSchema = Schema.Union([Schema.Literal("user"), Schema.Literal("agent")]);

export const workBlockerSchema = Schema.Struct({ title: Schema.String, status: workStatusSchema });

export const workItemSchema = Schema.Struct({
  id: Schema.String,
  productID: Schema.String,
  repoID: optString,
  parentID: optString,
  title: Schema.String,
  status: workStatusSchema,
  rank: Schema.Number,
  origin: workOriginSchema,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  blockedBy: Schema.Array(workBlockerSchema),
});

export const workGroupSchema = Schema.Struct({
  product: productSchema,
  items: Schema.Array(workItemSchema),
});

export const workListInputSchema = Schema.Struct({
  scope: Schema.Union([Schema.Literal("project"), Schema.Literal("all")]),
  directory: optString,
});

export const workItemFullSchema = Schema.Struct({
  ...workItemSchema.fields,
  body: Schema.String,
  closedAt: optString,
});

export const workMapEntrySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: workStatusSchema,
  blockedBy: Schema.Array(workBlockerSchema),
});

export const workItemDetailSchema = Schema.Struct({
  item: workItemFullSchema,
  product: productSchema,
  map: Schema.Array(workMapEntrySchema),
  blockedBy: Schema.Array(workItemSchema),
  blocks: Schema.Array(workItemSchema),
  parent: Schema.optional(Schema.NullOr(workItemSchema)),
  children: Schema.Array(workItemSchema),
  plan: Schema.optional(Schema.NullOr(planSummarySchema)),
  mergePending: Schema.optional(Schema.Boolean),
});

export const opResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
});

export const workItemResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  item: Schema.optional(workItemSchema),
});

export type WorkGraphPlan = {
  id: string;
  title: string;
  status: string;
  done: number;
  total: number;
};

export type WorkGraphNode = {
  id: string;
  title: string;
  status: string;
  rank: number;
  createdAt: string;
  plan?: WorkGraphPlan | undefined;
};

export type WorkGraphEdge = {
  itemID: string;
  blocksID: string;
  kind: "explicit" | "implicit";
  reason?: string | undefined;
};

export type WorkGraph = { nodes: WorkGraphNode[]; edges: WorkGraphEdge[] };

export const workGraphPlanSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  done: Schema.Number,
  total: Schema.Number,
});

export const workGraphNodeSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  rank: Schema.Number,
  createdAt: Schema.String,
  plan: Schema.optional(workGraphPlanSchema),
});

export const workGraphEdgeSchema = Schema.Struct({
  itemID: Schema.String,
  blocksID: Schema.String,
  kind: Schema.Union([Schema.Literal("explicit"), Schema.Literal("implicit")]),
  reason: optString,
});

export const workGraphSchema = Schema.Struct({
  nodes: Schema.Array(workGraphNodeSchema),
  edges: Schema.Array(workGraphEdgeSchema),
});

export const workGraphInputSchema = Schema.Struct({ productID: Schema.String });

export const setWorkItemRepoInputSchema = Schema.Struct({
  id: Schema.String,
  repoID: Schema.String,
});

export const ensureProductRepoInputSchema = Schema.Struct({
  productID: Schema.String,
  directory: Schema.String,
});

export const ensureRepoResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  repo: Schema.optional(productRepoSchema),
  created: Schema.optional(Schema.Boolean),
});

export const workItemIdInputSchema = Schema.Struct({
  id: Schema.String,
});

export const saveWorkItemInputSchema = Schema.Struct({
  id: optString,
  directory: optString,
  productID: optString,
  title: Schema.String,
  body: optString,
});

export const setWorkItemStatusInputSchema = Schema.Struct({
  id: Schema.String,
  status: workStatusSchema,
});

export const moveWorkItemInputSchema = Schema.Struct({
  id: Schema.String,
  direction: Schema.Union([Schema.Literal("up"), Schema.Literal("down")]),
});

export const placeWorkItemInputSchema = Schema.Struct({
  id: Schema.String,
  status: workStatusSchema,
  /** Zero-based index inside the destination column. */
  position: Schema.Number,
});

export const workItemDepInputSchema = Schema.Struct({
  itemID: Schema.String,
  blocksID: Schema.String,
});

export const setWorkItemParentInputSchema = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optional(Schema.NullOr(Schema.String)),
});

export const listOptionsSchema = Schema.Struct({
  scope: Schema.optional(planScopeSchema),
  sessionID: optString,
  status: Schema.optional(Schema.Union([planStatusSchema, Schema.Literal("all")])),
  limit: optNum,
  offset: optNum,
});

export const countOptionsSchema = Schema.Struct({
  scope: Schema.optional(planScopeSchema),
  sessionID: optString,
  status: Schema.optional(Schema.Union([planStatusSchema, Schema.Literal("all")])),
});

export const updateInputSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.optional(planStatusSchema),
  title: optString,
  body: optString,
  sessionID: optString,
  locale: optString,
  silent: Schema.optional(Schema.Boolean),
});

export const executionBeginInputSchema = Schema.Struct({
  planID: Schema.String,
  workItemID: optString,
  sessionID: optString,
});

export const executionBeginViewSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  skipped: Schema.optional(Schema.Boolean),
  blocked: Schema.optional(Schema.Boolean),
  mode: optString,
  branch: optString,
  directory: optString,
});

export type ExecutionBeginView = {
  ok: boolean;
  error?: string | undefined;
  skipped?: boolean | undefined;
  blocked?: boolean | undefined;
  mode?: string | undefined;
  branch?: string | undefined;
  directory?: string | undefined;
};

export const setPlanWorkItemInputSchema = Schema.Struct({
  id: Schema.String,
  workItemID: Schema.NullOr(Schema.String),
});

export const saveInputSchema = Schema.Struct({
  id: optString,
  title: Schema.String,
  body: Schema.String,
  steps: Schema.optional(Schema.Array(Schema.String)),
  sessionID: Schema.String,
  workItemID: optString,
  touches: Schema.optional(Schema.Array(Schema.String)),
  locale: optString,
});

export const stepInputSchema = Schema.Struct({
  id: Schema.String,
  stepID: Schema.String,
  status: stepStatusSchema,
  sessionID: optString,
  locale: optString,
});

export const addDiscussionInputSchema = Schema.Struct({
  id: Schema.String,
  /** The open question that starts the thread. */
  text: Schema.String,
  /** Session the discussion was opened from; falls back to the plan's session. */
  sessionID: optString,
  locale: optString,
});

export const resolveDiscussionInputSchema = Schema.Struct({
  id: Schema.String,
  discussionID: Schema.String,
  /** The closing comment — what was agreed, done or dropped. */
  comment: Schema.String,
  /** Parent comment of the same thread. */
  replyID: optString,
  /** Session the comment was posted from; falls back to the plan's session. */
  sessionID: optString,
  locale: optString,
});

export const commentInputSchema = Schema.Struct({
  id: Schema.String,
  discussionID: Schema.String,
  text: Schema.String,
  /** Parent comment of the same thread. */
  replyID: optString,
  /** Session the comment was posted from; falls back to the plan's session. */
  sessionID: optString,
  locale: optString,
});

export const reopenDiscussionInputSchema = Schema.Struct({
  id: Schema.String,
  discussionID: Schema.String,
  locale: optString,
});

export const removeInputSchema = Schema.Struct({
  id: Schema.String,
  sessionID: optString,
  locale: optString,
});

export const moveInputSchema = Schema.Struct({
  id: Schema.String,
  /** Destination session (mutually exclusive with `directory`). */
  sessionID: optString,
  /** Destination project directory; creates a session there. */
  directory: optString,
  locale: optString,
});

export const serverBlockSchema = Schema.Struct({
  pid: Schema.Number,
  hostname: optString,
  appVersion: Schema.String,
  dbPath: Schema.String,
});

export const statusSchema = Schema.Struct({
  driver: Schema.Union([Schema.Literal("sqlite"), Schema.Literal("none")]),
  dbPath: Schema.String,
  version: Schema.Number,
  error: optString,
  server: Schema.optional(serverBlockSchema),
});

/**
 * A write to `plans.db`. `sessionID` is the plan's session after the write
 * (the destination, for a move); `planID` is omitted when several plans
 * changed at once.
 */
export type PlanChange = {
  sessionID: string;
  planID?: string | undefined;
};

export const planChangeSchema = Schema.Struct({
  sessionID: Schema.String,
  planID: optString,
});

/* ------------------------------------------------------------------ */
/* Product runs (F4)                                                   */
/* ------------------------------------------------------------------ */

export type RunItemView = {
  itemID: string;
  title: string;
  status: string;
  branch?: string | undefined;
  worktree?: string | undefined;
  sessionID?: string | undefined;
  startedAt?: string | undefined;
  finishedAt?: string | undefined;
  mergedSha?: string | undefined;
  error?: string | undefined;
};

export type MergeEntryView = {
  id: string;
  itemID: string;
  title: string;
  status: string;
  enqueuedAt: string;
  claimedAt?: string | undefined;
  finishedAt?: string | undefined;
  error?: string | undefined;
};

export type RunView = {
  id: string;
  productID: string;
  baseRef: string;
  status: string;
  maxParallel: number;
  mergeSessionID?: string | undefined;
  startedAt: string;
  finishedAt?: string | undefined;
  error?: string | undefined;
  items: RunItemView[];
  queue: MergeEntryView[];
};

/** A blocker as data: the UI translates `code` and fills `args`. */
export type BlockerView = { code: string; args?: readonly string[] };

export type PreflightView = {
  ok: boolean;
  blockers: readonly BlockerView[];
  baseRef?: string | undefined;
  maxParallel?: number | undefined;
  items: {
    itemID: string;
    title: string;
    planID: string;
    planTitle: string;
    deps: string[];
  }[];
};

export const runItemViewSchema = Schema.Struct({
  itemID: Schema.String,
  title: Schema.String,
  status: Schema.String,
  branch: optString,
  worktree: optString,
  sessionID: optString,
  startedAt: optString,
  finishedAt: optString,
  mergedSha: optString,
  error: optString,
});

export const mergeEntryViewSchema = Schema.Struct({
  id: Schema.String,
  itemID: Schema.String,
  title: Schema.String,
  status: Schema.String,
  enqueuedAt: Schema.String,
  claimedAt: optString,
  finishedAt: optString,
  error: optString,
});

export const runViewSchema = Schema.Struct({
  id: Schema.String,
  productID: Schema.String,
  baseRef: Schema.String,
  status: Schema.String,
  maxParallel: Schema.Number,
  mergeSessionID: optString,
  startedAt: Schema.String,
  finishedAt: optString,
  error: optString,
  items: Schema.Array(runItemViewSchema),
  queue: Schema.Array(mergeEntryViewSchema),
});

export const blockerSchema = Schema.Struct({
  code: Schema.String,
  args: Schema.optional(Schema.Array(Schema.String)),
});

export const preflightViewSchema = Schema.Struct({
  ok: Schema.Boolean,
  blockers: Schema.Array(blockerSchema),
  baseRef: optString,
  maxParallel: Schema.optional(Schema.Number),
  items: Schema.Array(
    Schema.Struct({
      itemID: Schema.String,
      title: Schema.String,
      planID: Schema.String,
      planTitle: Schema.String,
      deps: Schema.Array(Schema.String),
    }),
  ),
});

export const runStartViewSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  runID: optString,
  blockers: Schema.optional(Schema.Array(blockerSchema)),
});

export const runIDInputSchema = Schema.Struct({ runID: Schema.String });

export const runProjectInputSchema = Schema.Struct({
  productID: Schema.String,
  directory: Schema.String,
});

export const runRetryInputSchema = Schema.Struct({
  runID: Schema.String,
  itemID: Schema.String,
});

export const runSettingsInputSchema = Schema.Struct({
  productID: Schema.String,
  baseBranch: Schema.optional(Schema.NullOr(Schema.String)),
  maxParallel: Schema.optional(Schema.Number),
  verifyCommand: Schema.optional(Schema.NullOr(Schema.String)),
});

export const modelRefSchema = Schema.Struct({
  id: Schema.String,
  providerID: Schema.String,
  variant: optString,
});

export const modelDefaultInputSchema = Schema.Struct({
  model: Schema.optional(Schema.NullOr(modelRefSchema)),
});

export const modelDefaultResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: optString,
  model: Schema.optional(modelRefSchema),
  resolved: Schema.optional(modelRefSchema),
});

/* ------------------------------------------------------------------ */
/* The RPC                                                             */
/* ------------------------------------------------------------------ */

export const PlansRpc = Rpc.define({
  id: "opencode.plans",
  methods: {
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(statusSchema),
    },
    executing: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Schema.String)),
    },
    list: {
      input: Schema.toStandardSchemaV1(listOptionsSchema),
      output: Schema.toStandardSchemaV1(Schema.Array(planSchema)),
    },
    count: {
      input: Schema.toStandardSchemaV1(countOptionsSchema),
      output: Schema.toStandardSchemaV1(Schema.Number),
    },
    get: {
      input: Schema.toStandardSchemaV1(Schema.String),
      output: Schema.toStandardSchemaV1(Schema.NullOr(planSchema)),
    },
    save: {
      input: Schema.toStandardSchemaV1(saveInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    update: {
      input: Schema.toStandardSchemaV1(updateInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    setPlanWorkItem: {
      input: Schema.toStandardSchemaV1(setPlanWorkItemInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    setStep: {
      input: Schema.toStandardSchemaV1(stepInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    addDiscussion: {
      input: Schema.toStandardSchemaV1(addDiscussionInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    resolveDiscussion: {
      input: Schema.toStandardSchemaV1(resolveDiscussionInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    comment: {
      input: Schema.toStandardSchemaV1(commentInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    reopenDiscussion: {
      input: Schema.toStandardSchemaV1(reopenDiscussionInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    remove: {
      input: Schema.toStandardSchemaV1(removeInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    move: {
      input: Schema.toStandardSchemaV1(moveInputSchema),
      output: Schema.toStandardSchemaV1(planResultSchema),
    },
    setLocale: {
      input: Schema.toStandardSchemaV1(Schema.String),
      output: Schema.toStandardSchemaV1(Schema.Null),
    },
    listProducts: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(productSchema)),
    },
    createProduct: {
      input: Schema.toStandardSchemaV1(createProductInputSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    updateProduct: {
      input: Schema.toStandardSchemaV1(updateProductInputSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    addProductRepo: {
      input: Schema.toStandardSchemaV1(productRepoInputSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    removeProductRepo: {
      input: Schema.toStandardSchemaV1(removeProductRepoInputSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    setProductPrimary: {
      input: Schema.toStandardSchemaV1(productRepoRefSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    listWorkItems: {
      input: Schema.toStandardSchemaV1(workListInputSchema),
      output: Schema.toStandardSchemaV1(Schema.Array(workGroupSchema)),
    },
    getWorkItem: {
      input: Schema.toStandardSchemaV1(workItemIdInputSchema),
      output: Schema.toStandardSchemaV1(Schema.NullOr(workItemDetailSchema)),
    },
    saveWorkItem: {
      input: Schema.toStandardSchemaV1(saveWorkItemInputSchema),
      output: Schema.toStandardSchemaV1(workItemResultSchema),
    },
    setWorkItemStatus: {
      input: Schema.toStandardSchemaV1(setWorkItemStatusInputSchema),
      output: Schema.toStandardSchemaV1(workItemResultSchema),
    },
    moveWorkItem: {
      input: Schema.toStandardSchemaV1(moveWorkItemInputSchema),
      output: Schema.toStandardSchemaV1(workItemResultSchema),
    },
    placeWorkItem: {
      input: Schema.toStandardSchemaV1(placeWorkItemInputSchema),
      output: Schema.toStandardSchemaV1(workItemResultSchema),
    },
    getWorkGraph: {
      input: Schema.toStandardSchemaV1(workGraphInputSchema),
      output: Schema.toStandardSchemaV1(workGraphSchema),
    },
    deleteWorkItem: {
      input: Schema.toStandardSchemaV1(workItemIdInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    deleteProduct: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    setWorkItemRepo: {
      input: Schema.toStandardSchemaV1(setWorkItemRepoInputSchema),
      output: Schema.toStandardSchemaV1(workItemResultSchema),
    },
    ensureProductRepo: {
      input: Schema.toStandardSchemaV1(ensureProductRepoInputSchema),
      output: Schema.toStandardSchemaV1(ensureRepoResultSchema),
    },
    addWorkItemDep: {
      input: Schema.toStandardSchemaV1(workItemDepInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    setWorkItemParent: {
      input: Schema.toStandardSchemaV1(setWorkItemParentInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    removeWorkItemDep: {
      input: Schema.toStandardSchemaV1(workItemDepInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    runPreflight: {
      input: Schema.toStandardSchemaV1(runProjectInputSchema),
      output: Schema.toStandardSchemaV1(preflightViewSchema),
    },
    runStart: {
      input: Schema.toStandardSchemaV1(runProjectInputSchema),
      output: Schema.toStandardSchemaV1(runStartViewSchema),
    },
    runActive: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ productID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.NullOr(runViewSchema)),
    },
    runGet: {
      input: Schema.toStandardSchemaV1(runIDInputSchema),
      output: Schema.toStandardSchemaV1(Schema.NullOr(runViewSchema)),
    },
    runCancel: {
      input: Schema.toStandardSchemaV1(runIDInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    executionBegin: {
      input: Schema.toStandardSchemaV1(executionBeginInputSchema),
      output: Schema.toStandardSchemaV1(executionBeginViewSchema),
    },
    executionEnd: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ planID: Schema.String })),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    runResume: {
      input: Schema.toStandardSchemaV1(runIDInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    runRetry: {
      input: Schema.toStandardSchemaV1(runRetryInputSchema),
      output: Schema.toStandardSchemaV1(opResultSchema),
    },
    runSettings: {
      input: Schema.toStandardSchemaV1(runSettingsInputSchema),
      output: Schema.toStandardSchemaV1(productResultSchema),
    },
    modelDefault: {
      input: Schema.toStandardSchemaV1(modelDefaultInputSchema),
      output: Schema.toStandardSchemaV1(modelDefaultResultSchema),
    },
  },
  events: {
    changed: { schema: Schema.toStandardSchemaV1(planChangeSchema) },
  },
});

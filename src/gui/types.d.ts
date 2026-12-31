/**
 * Plans GUI ambient types (no import/export) so every `src/gui/*.ts` file sees
 * them. Listed in `src/gui/tsconfig.json`'s `files`, alongside the Psychoscript
 * contract declarations (`@opencode/plugin/gui-experimental/opencode.d.ts`).
 *
 * The plan/product/work-item/run types mirror the server's `opencode.plans`
 * RPC contract (`src/server/contract.ts`) across the RPC: the GUI never opens
 * plans.db or the OpenCode database, it talks to the RPC. They are mirrored
 * (not imported) so the GUI bundle stays self-contained — the server contract
 * pulls `effect` and `@opencode/schema`, which the Psychoscript VM does not
 * have. The host service types (ServerService, SessionsService, StoreService,
 * WindowContext, View, UiNode, …) come from the host `opencode.d.ts`.
 */

/* ------------------------------------------------------------------ */
/* Unions                                                              */
/* ------------------------------------------------------------------ */

type PlanStatus = "active" | "running" | "done" | "archived" | "superseded";
type StepStatus = "todo" | "doing" | "done";
type PlanScope = "session" | "project" | "all";
type WorkItemStatus = "backlog" | "ready" | "doing" | "blocked" | "done" | "dropped";
type WorkOrigin = "user" | "agent";

/* ------------------------------------------------------------------ */
/* Plans                                                               */
/* ------------------------------------------------------------------ */

interface PlanStep {
  id: string;
  position: number;
  text: string;
  status: StepStatus;
}

type DiscussionStatus = "open" | "resolved";

/** Who wrote a thread comment. */
type DiscussionCommentRole = "user" | "agent";

/** One comment of a discussion thread; `replyID` points at another comment of the same thread. */
interface PlanDiscussionComment {
  id: string;
  discussionID: string;
  role: DiscussionCommentRole;
  /** Session the comment was posted from (provenance). */
  sessionID: string;
  text: string;
  createdAt: string;
  /** Parent comment; undefined = replying to the root. */
  replyID?: string | undefined;
}

/** An open discussion recorded against a plan; survives compaction and switches. */
interface PlanDiscussion {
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
  /** The thread's comments, oldest first. */
  comments?: readonly PlanDiscussionComment[] | undefined;
}

interface Plan {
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
}

interface PlanResult {
  ok: boolean;
  error?: string | undefined;
  plan?: Plan | undefined;
}

interface PlanSummary {
  id: string;
  title: string;
  status: PlanStatus;
  done: number;
  total: number;
  updatedAt: string;
  /** Session that owns the plan; opening it shows the plan there. */
  sessionID: string;
}

interface ListOptions {
  scope?: PlanScope | undefined;
  sessionID?: string | undefined;
  status?: PlanStatus | "all" | undefined;
  limit?: number | undefined;
  /** Rows to skip, for the global page's infinite scroll. */
  offset?: number | undefined;
}

interface UpdateInput {
  id: string;
  status?: PlanStatus | undefined;
  title?: string | undefined;
  body?: string | undefined;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
}

interface StepInput {
  id: string;
  stepID: string;
  status: StepStatus;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
}

interface RemoveInput {
  id: string;
  /** Session to notify about the user's change. */
  sessionID?: string | undefined;
}

interface MoveInput {
  id: string;
  /** Destination session (mutually exclusive with `directory`). */
  sessionID?: string | undefined;
  /** Destination project directory; the server creates a session there. */
  directory?: string | undefined;
  /** Notification locale (pt-br / en-us). */
  locale?: string | undefined;
}

interface SetPlanWorkItemInput {
  id: string;
  workItemID: string | null;
}

/** Server-process identity the panel shows: which server this plugin runs on. */
interface ServerBlock {
  pid: number;
  hostname?: string | undefined;
  appVersion: string;
  dbPath: string;
}

interface Status {
  driver: "sqlite" | "none";
  dbPath: string;
  version: number;
  error?: string | undefined;
  /** Which server process answered; absent on older servers. */
  server?: ServerBlock | undefined;
}

/** A write to `plans.db`: the plan's session after the write. */
interface PlanChange {
  sessionID: string;
  planID?: string | undefined;
}

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

interface ProductRepo {
  id: string;
  directory: string;
  label: string;
  primary: boolean;
  position: number;
}

interface Product {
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
}

interface ProductResult {
  ok: boolean;
  error?: string | undefined;
  product?: Product | undefined;
  /** The workspace has items; send `confirm: true` to remove it anyway. */
  needsConfirmation?: boolean | undefined;
  items?: number | undefined;
}

interface CreateProductInput {
  name: string;
  overview?: string | undefined;
  repos?: readonly { directory: string; label?: string | undefined }[] | undefined;
}

interface ProductRepoInput {
  productID: string;
  directory: string;
  label?: string | undefined;
}

interface ProductRepoRef {
  productID: string;
  repoID: string;
}

interface RemoveProductRepoInput extends ProductRepoRef {
  confirm?: boolean | undefined;
}

/* ------------------------------------------------------------------ */
/* Work items                                                          */
/* ------------------------------------------------------------------ */

interface WorkBlocker {
  title: string;
  status: WorkItemStatus;
}

interface WorkItem {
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
}

interface WorkGroup {
  product: Product;
  items: readonly WorkItem[];
}

interface WorkListInput {
  scope: "product" | "all";
  /** Session directory; resolves the project for `scope: "project"`. */
  directory?: string | undefined;
}

interface WorkMapEntry {
  id: string;
  title: string;
  status: WorkItemStatus;
  /** Items this one waits for. */
  blockedBy: readonly WorkBlocker[];
}

interface WorkItemDetail {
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
}

interface SaveWorkItemInput {
  id?: string | undefined;
  /** Required when creating: resolves (or creates) the product. */
  directory?: string | undefined;
  productID?: string | undefined;
  title: string;
  body?: string | undefined;
}

interface WorkItemResult {
  ok: boolean;
  error?: string | undefined;
  item?: WorkItem | undefined;
}

interface MoveWorkItemInput {
  id: string;
  direction: "up" | "down";
}

interface PlaceWorkItemInput {
  id: string;
  status: WorkItemStatus;
  /** Zero-based index inside the destination column. */
  position: number;
}

interface WorkItemDepInput {
  itemID: string;
  blocksID: string;
}

interface SetWorkItemParentInput {
  id: string;
  /** null clears the parent. */
  parentID?: string | null | undefined;
}

interface SetWorkItemStatusInput {
  id: string;
  status: WorkItemStatus;
}

interface SetWorkItemRepoInput {
  id: string;
  repoID: string;
}

interface EnsureProductRepoInput {
  productID: string;
  directory: string;
}

interface EnsureRepoResult {
  ok: boolean;
  error?: string | undefined;
  repo?: ProductRepo | undefined;
  created?: boolean | undefined;
}

interface OpResult {
  ok: boolean;
  error?: string | undefined;
}

/* ------------------------------------------------------------------ */
/* Work graph                                                          */
/* ------------------------------------------------------------------ */

interface WorkGraphPlan {
  id: string;
  title: string;
  status: string;
  done: number;
  total: number;
}

interface WorkGraphNode {
  id: string;
  title: string;
  status: string;
  rank: number;
  createdAt: string;
  plan?: WorkGraphPlan | undefined;
}

interface WorkGraphEdge {
  itemID: string;
  blocksID: string;
  kind: "explicit" | "implicit";
  reason?: string | undefined;
}

interface WorkGraph {
  nodes: WorkGraphNode[];
  edges: WorkGraphEdge[];
}

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */

interface ModelRef {
  id: string;
  providerID: string;
  variant?: string | undefined;
}

interface ModelDefaultResult {
  ok: boolean;
  error?: string | undefined;
  /** The explicitly pinned model, when set. */
  model?: ModelRef | undefined;
  /** The effective model (pinned or last-used), undefined when OpenCode's default applies. */
  resolved?: ModelRef | undefined;
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

interface ExecutionBeginView {
  ok: boolean;
  error?: string | undefined;
  skipped?: boolean | undefined;
  blocked?: boolean | undefined;
  mode?: string | undefined;
  branch?: string | undefined;
  directory?: string | undefined;
}

/* ------------------------------------------------------------------ */
/* Product runs (F4)                                                   */
/* ------------------------------------------------------------------ */

interface RunItemView {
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
}

interface MergeEntryView {
  id: string;
  itemID: string;
  title: string;
  status: string;
  enqueuedAt: string;
  claimedAt?: string | undefined;
  finishedAt?: string | undefined;
  error?: string | undefined;
}

interface RunView {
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
}

/** A blocker as data: the UI translates `code` and fills `args`. */
interface BlockerView {
  code: string;
  args?: readonly string[] | undefined;
}

interface PreflightItem {
  itemID: string;
  title: string;
  planID: string;
  planTitle: string;
  deps: string[];
}

interface PreflightView {
  ok: boolean;
  blockers: readonly BlockerView[];
  baseRef?: string | undefined;
  maxParallel?: number | undefined;
  items: PreflightItem[];
}

interface RunStartView {
  ok: boolean;
  error?: string | undefined;
  runID?: string | undefined;
  blockers?: readonly BlockerView[] | undefined;
}

interface RunProjectInput {
  productID: string;
  directory: string;
}

interface RunRetryInput {
  runID: string;
  itemID: string;
}

interface RunSettingsInput {
  productID: string;
  baseBranch?: string | null | undefined;
  maxParallel?: number | undefined;
  verifyCommand?: string | null | undefined;
}

interface ModelDefaultInput {
  model?: ModelRef | null | undefined;
}

/* ------------------------------------------------------------------ */
/* The RPC client (rpc.ts)                                             */
/* ------------------------------------------------------------------ */

/** Extra per-call request options (the request-location scope). */
interface RpcCallOptions {
  directory?: string | null;
}

/** The RPC client the surfaces talk to (rpc.ts). */
interface PlansRpcClient {
  call(method: string, input?: unknown, opts?: RpcCallOptions): Promise<unknown>;
  // plans
  status(): Promise<Status>;
  executing(): Promise<string[]>;
  list(opts?: ListOptions): Promise<Plan[]>;
  count(opts?: ListOptions): Promise<number>;
  get(planID: string): Promise<Plan | null>;
  save(input: unknown): Promise<PlanResult>;
  update(input: unknown): Promise<PlanResult>;
  setPlanWorkItem(input: SetPlanWorkItemInput): Promise<OpResult>;
  setStep(input: unknown): Promise<PlanResult>;
  addDiscussion(input: {
    id: string;
    /** The open question that starts the thread. */
    text: string;
    sessionID?: string | undefined;
    locale?: string | undefined;
  }): Promise<PlanResult>;
  resolveDiscussion(input: {
    id: string;
    discussionID: string;
    /** Closing comment: what was agreed, done or dropped. */
    comment: string;
    replyID?: string | undefined;
    sessionID?: string | undefined;
    locale?: string | undefined;
  }): Promise<PlanResult>;
  comment(input: {
    id: string;
    discussionID: string;
    text: string;
    replyID?: string | undefined;
    sessionID?: string | undefined;
    locale?: string | undefined;
  }): Promise<PlanResult>;
  reopenDiscussion(input: { id: string; discussionID: string; locale?: string | undefined }): Promise<PlanResult>;
  remove(input: unknown, opts?: RpcCallOptions): Promise<PlanResult>;
  move(input: unknown, opts?: RpcCallOptions): Promise<PlanResult>;
  setLocale(locale: string): Promise<null>;
  // products
  listProducts(): Promise<Product[]>;
  createProduct(input: unknown): Promise<ProductResult>;
  updateProduct(input: unknown): Promise<ProductResult>;
  addProductRepo(input: unknown): Promise<ProductResult>;
  removeProductRepo(input: unknown): Promise<ProductResult>;
  setProductPrimary(input: ProductRepoRef): Promise<ProductResult>;
  deleteProduct(id: string): Promise<OpResult>;
  // work items
  listWorkItems(input: WorkListInput): Promise<WorkGroup[]>;
  getWorkItem(id: string, opts?: RpcCallOptions): Promise<WorkItemDetail | null>;
  saveWorkItem(input: unknown): Promise<WorkItemResult>;
  setWorkItemStatus(input: SetWorkItemStatusInput): Promise<WorkItemResult>;
  moveWorkItem(input: MoveWorkItemInput): Promise<WorkItemResult>;
  placeWorkItem(input: PlaceWorkItemInput): Promise<WorkItemResult>;
  getWorkGraph(input: { productID: string }): Promise<WorkGraph>;
  deleteWorkItem(id: string): Promise<OpResult>;
  setWorkItemRepo(input: SetWorkItemRepoInput): Promise<WorkItemResult>;
  ensureProductRepo(input: EnsureProductRepoInput): Promise<EnsureRepoResult>;
  addWorkItemDep(input: WorkItemDepInput): Promise<OpResult>;
  removeWorkItemDep(input: WorkItemDepInput): Promise<OpResult>;
  setWorkItemParent(input: SetWorkItemParentInput): Promise<OpResult>;
  // runs
  runPreflight(input: RunProjectInput): Promise<PreflightView>;
  runStart(input: RunProjectInput): Promise<RunStartView>;
  runActive(input: { productID: string }): Promise<RunView | null>;
  runGet(runID: string): Promise<RunView | null>;
  runCancel(runID: string): Promise<OpResult>;
  runResume(runID: string): Promise<OpResult>;
  runRetry(input: RunRetryInput): Promise<OpResult>;
  runSettings(input: RunSettingsInput): Promise<ProductResult>;
  // execution
  executionBegin(input: unknown): Promise<ExecutionBeginView>;
  executionEnd(input: { planID: string }): Promise<OpResult>;
  // model
  modelDefault(input: ModelDefaultInput): Promise<ModelDefaultResult>;
}

/** The localized-string function the surfaces receive (`I18n.T`, named args). */
type TFunc = (key: string, args?: Record<string, unknown>) => string;
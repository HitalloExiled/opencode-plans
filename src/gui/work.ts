/**
 * Work — the Products overlay screen: one product's items, overview and
 * settings. ESM source bundled by esbuild into gui/dist/init.js; the
 * Psychoscript VM loads only that bundle. Host UI nodes are typed named
 * imports from @opencode/ui; the view/input types are ambient (types.d.ts).
 *
 * Reactivity model: mutable state lives in closures; signals (`listSig`,
 * `detailSig`, `uiSig`, `runSig`, `execSig`) fire to redraw; render is
 * synchronous and reads the state through `view.Memo`. The legacy "changed"
 * event only travels on the V1 IPC bus, which the new contract has no
 * verified bridge to, so the surface polls every 3 s while it is on screen
 * and reloads after every action (the plans body does the same).
 *
 * The board keeps drag-and-drop through `ui.dragItem`/`ui.dropZone`: the title
 * is the link to the work item and the card body is the drag surface. The host
 * draws no drag ghost on the 2.6.x desktops (the overlay landed later), so no
 * plugin-side feedback is drawn either — `label` keeps the host's native pill
 * meaningful where the desktop ships it; the legacy canvas graph is in graph.ts.
 */

import { box, button, col, dragItem, dropZone, field, icon, iconButton, loader, markdown, pill, row, text } from "@opencode/ui";

import { errorMessage } from "./errors";
import { filterWorkGroups, type PlanStateFilter } from "./work-filter";
import { isTerminalWorkStatus, pendingDeps } from "./work-graph";
import { planProgressOf } from "./progress";
import { planWorkItem, openSessionTab } from "./seeds";
import { createWorkGraph } from "./graph";
import type { ExecutionHandle, ExecutionTarget } from "./execution";
import type { AiContextItem } from "./dialogs";

/** Lista keeps the actionable-first order; the board reads left to right as the flow. */
const WORK_STATUS_ORDER: WorkItemStatus[] = ["doing", "ready", "blocked", "backlog", "done", "dropped"];
const BOARD_STATUS_ORDER: WorkItemStatus[] = ["backlog", "ready", "doing", "blocked", "done", "dropped"];

/** Itens | Visão geral | Configurações: the product detail, one screen at a time. */
type WorkTab = "items" | "overview" | "settings";
const WORK_TABS: WorkTab[] = ["items", "overview", "settings"];
const WORK_TAB_ICON: Record<WorkTab, string> = { items: "checklist", overview: "workspace", settings: "settings-gear" };

/** Lista | Quadro | Grafo: the three ways the items screen lays out. */
type WorkViewMode = "list" | "board" | "graph";

/** Allowed status moves. Same-status is a no-op; anything else is refused. */
const WORK_ITEM_TRANSITIONS: Record<WorkItemStatus, readonly WorkItemStatus[]> = {
  backlog: ["ready", "dropped"],
  ready: ["doing", "blocked", "backlog", "dropped"],
  doing: ["done", "blocked", "ready", "dropped"],
  blocked: ["ready", "doing", "dropped"],
  done: ["ready"],
  dropped: ["backlog", "ready"],
};

/** The board drag group shared by every card and drop zone. */
const BOARD_DRAG_GROUP = "work-board";

/**
 * Blockers travel as data (code + positional args); the copy lives in the
 * locale catalog so both locales render the same preflight. This maps each
 * code to its argument names for `I18n.T` (named args only).
 */
const BLOCKER_ARGS: Record<string, readonly string[]> = {
  product_missing: ["value"],
  no_repo: [],
  directory_not_in_product: ["value"],
  not_git: ["value"],
  no_base_ref: [],
  base_ref_missing: ["value"],
  active_run: ["value"],
  no_ready_item: [],
  plan_without_steps: ["value"],
  item_other_repo: ["value"],
  item_without_repo: ["value"],
  items_in_different_repos: ["first", "second"],
  dep_not_in_run: ["first", "second"],
  cycle: ["value"],
};

function blockerText(blocker: BlockerView, T: TFunc): string {
  const names = BLOCKER_ARGS[blocker.code] ?? [];
  const values = Array.isArray(blocker.args) ? blocker.args : [];
  const args: Record<string, string> = {};
  names.forEach((name, index) => {
    const value = values[index];
    if (value !== undefined) args[name] = value;
  });
  return T(`work.run.blocker.${blocker.code}`, args);
}

/**
 * The drag-and-drop event the runtime delivers: `{ data, group, placement }`
 * rides on the `UiEvent` (contract 1.15) and the ambient type does not declare
 * them — every extra field is optional, so a `UiEvent` handler still accepts
 * this wider parameter.
 */
type DragDropEvent = UiEvent & { data?: string | undefined; group?: string | undefined; placement?: string | undefined };

/**
 * Tones. The new Tone enum is success/warning/danger/accent; the legacy
 * "info" chip maps to accent and "neutral" to no tone (a plain pill).
 */
const statusTone = (status: WorkItemStatus): Tone | undefined =>
  status === "doing"
    ? "accent"
    : status === "ready" || status === "done"
      ? "success"
      : status === "blocked"
        ? "danger"
        : undefined;

const planTone = (status: PlanStatus): Tone | undefined =>
  status === "active" || status === "running"
    ? "accent"
    : status === "done"
      ? "success"
      : status === "superseded"
        ? "warning"
        : undefined;

const runTone = (status: string): Tone | undefined =>
  status === "failed" ? "danger" : status === "done" ? "success" : status === "running" ? "accent" : undefined;

const runItemTone = (status: string): Tone | undefined =>
  status === "failed"
    ? "danger"
    : status === "merged" || status === "done"
      ? "success"
      : status === "running" || status === "merging"
        ? "accent"
        : undefined;

const mergeTone = (status: string): Tone | undefined =>
  status === "failed" ? "danger" : status === "merged" ? "success" : status === "merging" ? "accent" : undefined;

/** Elapsed time between two ISO moments, as the legacy run rows showed it. */
function duration(start: string | undefined, end: string | undefined): string {
  if (!start) return "";
  const from = Date.parse(start);
  const to = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return "";
  const seconds = Math.round((to - from) / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

/** What the AI dialog is seeded with (init.js forwards it to the dialogs). */
export interface WorkAiDialogInput {
  product: Product;
  map?: readonly WorkMapEntry[] | undefined;
  item?: AiContextItem | null | undefined;
  action?: "create" | "edit" | undefined;
}

/** What the plan dialog is seeded with (init.js forwards it to the dialogs). */
export interface PlanDialogInput {
  detail: WorkItemDetail;
  onPlanned: () => void;
}

/** One board card: the item wrapped so the column mapping stays typed. */
interface BoardEntry {
  item: WorkItem;
}

/**
 * Build the Work screen for the overlay.
 * @param bundle the window context, the rpc client, the server/selection
 *   callbacks and the dialog openers init.js wires
 */
export interface WorkBodyBundle {
  ctx: WindowContext;
  /** the rpc client bound to getServer() */
  api: PlansRpcClient;
  /** the bound server key */
  getServer: () => string | undefined | null;
  /** the shared execution handle for a target */
  executionFor: (target: ExecutionTarget) => ExecutionHandle;
  /** the surface execution target for a plan (routed session, else the plan's own) */
  surfaceTarget: (plan: Plan) => ExecutionTarget;
  /** closes the overlay dialog */
  closeOverlay: () => void;
  /** the product list */
  products: () => readonly Product[];
  /** the selected product id */
  productID: () => string | undefined | null;
  /** selects a product (triggers syncProduct) */
  selectProduct: (id: string) => void;
  /** replaces a product in the list */
  upsertProduct: (product: Product) => void;
  /** drops a product from the list */
  removeProduct: (id: string) => void;
  /** a deep-link from a plan card */
  consumePendingWorkItem: () => string | undefined;
  /** whether the overlay is on screen */
  isActive: () => boolean;
  /** the Settings tab creation callback */
  onProductCreated: (product: Product) => void;
  /** opens the new-item dialog */
  openWorkItemDialog: (product: Product) => void;
  /** opens the AI capture dialog */
  openAiDialog: (input: WorkAiDialogInput) => void;
  /** opens the plan picker dialog */
  openPlanDialog: (input: PlanDialogInput) => void;
}

/** The work surface init.js drives. */
export interface WorkBody {
  render(view: View): UiNode;
  load(silent?: boolean): Promise<void>;
  syncProduct(): void;
  requestTab(tab: WorkTab): void;
  mount(): void;
}

export function createWorkBody(bundle: WorkBodyBundle): WorkBody {
  const ctx = bundle.ctx;
  const { I18n, Toast, Dialog, Menu, Store, Sessions, Models, System } = ctx.services;

  const T: TFunc = (key, args) => I18n.T(key, args);
  const localeId = () => I18n.Locale().id;
  // The overlay is a single instance; keys carry the screen so they never
  // collide with the plans body or the graph.
  const K = (name: string) => `work:${name}`;

  const api = bundle.api;

  const listSig = ctx.CreateSignal();
  const detailSig = ctx.CreateSignal();
  const uiSig = ctx.CreateSignal();
  const runSig = ctx.CreateSignal();
  const execSig = ctx.CreateSignal();
  const dragSig = ctx.CreateSignal();

  /* ---------- state (legacy createSignals, as closures) ---------- */

  let groups: WorkGroup[] = [];
  let activePlans: Plan[] = [];
  let executingIDs: string[] = [];
  let loading = false;
  let error = "";

  let selectedID: string | null = null;
  let detail: WorkItemDetail | null = null;
  let fullPlan: Plan | null = null;
  let runningPlan = false;
  let detailLoading = false;
  let detailError = "";
  let editing = false;
  let saving = false;
  let statusSaving = false;
  /** Last drop/move/status result, announced to screen readers. */
  let announced = "";
  let depSaving = false;
  let parentSaving = false;
  let planning = false;
  let deleting = false;
  let actionError = "";
  let agentOnly = false;
  let showDropped = false;
  let planState: PlanStateFilter = "all";
  let placing = false;
  /** Drag feedback state. The 2.6.x desktops draw no native drag ghost, so the
   * plugin draws its own: the source dims while it drags, the hovered zone takes
   * the focus border, and the drop settles with presence/layout motion. */
  let draggingId = "";
  let overKey = "";
  let run: RunView | null = null;
  let preflight: PreflightView | null = null;
  let preflightBusy = false;
  let runBusy = false;
  let runCollapsed = false;
  let lastRunId: string | null = null;
  let runError = "";
  let viewMode: WorkViewMode = "list";
  let workTab: WorkTab = "items";
  let overviewEditing = false;
  let overviewSaving = false;
  let productSaving = false;
  let productDeleting = false;
  let creating = false;
  let createBusy = false;
  let modelInput: ModelRef | null = null;

  let loadGen = 0;
  let detailGen = 0;
  let mounted = false;
  /** A tab requested programmatically (product creation); syncProduct honors it once. */
  let requestedTab: WorkTab | null = null;

  /* ---------- host-owned editors (stable across hot reloads) ---------- */

  const editTitleEd = ctx.CreateEditor("");
  const editBodyEd = ctx.CreateEditor("");
  const overviewEd = ctx.CreateEditor("");
  const productNameEd = ctx.CreateEditor("");
  const productOverviewEd = ctx.CreateEditor("");
  const baseEd = ctx.CreateEditor("main");
  const parallelEd = ctx.CreateEditor("2");
  const verifyEd = ctx.CreateEditor("");

  // Every keystroke redraws so the dirty dot and the save button follow;
  // the fields keep their own caret because the host owns them.
  for (const ed of [editTitleEd, editBodyEd, overviewEd, productNameEd, productOverviewEd, baseEd, parallelEd, verifyEd]) {
    ed.Changed.Connect(() => uiSig.Fire());
  }

  /* ---------- execution handles ---------- */

  const execHandles = new Set<ExecutionHandle>();

  function executionForPlan(plan: Plan): ExecutionHandle {
    const handle = bundle.executionFor(bundle.surfaceTarget(plan));
    if (!execHandles.has(handle)) {
      execHandles.add(handle);
      handle.sig.Connect(() => execSig.Fire());
    }
    return handle;
  }

  /* ---------- derived ---------- */

  const selectedProduct = (): Product | undefined => bundle.products().find((product) => product.id === bundle.productID());

  /** The active plan of each item, for the card progress. */
  function plansByItem(): Map<string, Plan> {
    const map = new Map<string, Plan>();
    for (const plan of activePlans) {
      if (plan.workItemID && !map.has(plan.workItemID)) map.set(plan.workItemID, plan);
    }
    return map;
  }

  function productGroups(): WorkGroup[] {
    const id = bundle.productID();
    return id ? groups.filter((group) => group.product.id === id) : [];
  }

  /** Product summary chips: item counts per status, independent of view filters. */
  function statusCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const group of productGroups()) {
      for (const item of group.items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    }
    return counts;
  }

  function visibleGroups(): WorkGroup[] {
    return filterWorkGroups(
      productGroups(),
      { agentOnly, showDropped, planState },
      (id) => plansByItem().has(id),
    );
  }

  function totalVisible(): number {
    return visibleGroups().reduce((sum, group) => sum + group.items.length, 0);
  }

  const hasAgentItems = (): boolean => productGroups().some((group) => group.items.some((item) => item.origin === "agent"));
  const hasDropped = (): boolean => productGroups().some((group) => group.items.some((item) => item.status === "dropped"));

  function runItems(): Map<string, string> {
    const map = new Map<string, string>();
    for (const entry of run?.items ?? []) map.set(entry.itemID, entry.status);
    return map;
  }

  function directoryOf(product: Product): string {
    return product.repos.find((repo) => repo.primary)?.directory ?? product.repos[0]?.directory ?? "";
  }

  function isExecuting(plan: Plan): boolean {
    if (executionForPlan(plan).isExecuting(plan)) return true;
    if (plan.status === "running") return true;
    const session = Sessions.Get(plan.sessionID, bundle.getServer() ?? undefined);
    return executingIDs.includes(plan.id) && session?.busy === true;
  }

  function executingItem(itemID: string): boolean {
    const plan = plansByItem().get(itemID);
    return plan ? isExecuting(plan) : false;
  }

  function runDisabled(plan: Plan): boolean {
    return runningPlan || (!isExecuting(plan) && (plan.steps.length === 0 || executionForPlan(plan).busy()));
  }

  function activePlan(): Plan | undefined {
    const plan = fullPlan;
    return plan && (plan.status === "active" || plan.status === "running") ? plan : undefined;
  }

  /* ---------- data loading ---------- */

  /** The run panel auto-expands on a new or active run. */
  function noteRunId(): void {
    const id = run?.id;
    if (id !== undefined && id !== lastRunId) {
      lastRunId = id;
      runCollapsed = false;
    }
  }

  async function loadRunFor(productID: string, gen: number = loadGen): Promise<void> {
    try {
      const value = await api.runActive({ productID });
      if (gen !== loadGen) return;
      run = value ?? null;
      noteRunId();
    } catch {
      if (gen !== loadGen) return;
      run = null;
    } finally {
      if (gen === loadGen) runSig.Fire();
    }
  }

  async function load(silent = false): Promise<void> {
    const gen = ++loadGen;
    if (!silent) {
      loading = true;
      error = "";
      listSig.Fire();
    }
    try {
      const [itemGroups, plans, executing] = await Promise.all([
        api.listWorkItems({ scope: "all" }),
        api.list({ scope: "all", status: "active" }),
        api.executing(),
      ]);
      if (gen !== loadGen) return;
      groups = Array.isArray(itemGroups) ? itemGroups : [];
      activePlans = Array.isArray(plans) ? plans : [];
      executingIDs = Array.isArray(executing) ? executing : [];
      error = "";
      // The run monitor follows the selected product; the 3 s poll keeps
      // it live (the legacy "changed" event has no bridge here).
      const product = selectedProduct();
      if (product) await loadRunFor(product.id, gen);
      if (viewMode === "graph") void graph.load(true);
    } catch (cause) {
      if (gen !== loadGen) return;
      error = errorMessage(cause);
    } finally {
      if (gen === loadGen) {
        loading = false;
        listSig.Fire();
      }
    }
  }

  async function loadDetail(): Promise<void> {
    const id = selectedID;
    if (!id) {
      detail = null;
      fullPlan = null;
      detailLoading = false;
      detailError = "";
      detailSig.Fire();
      return;
    }
    const gen = ++detailGen;
    detailLoading = true;
    detailError = "";
    detailSig.Fire();
    try {
      const value = await api.getWorkItem(id);
      if (gen !== detailGen) return;
      detail = value ?? null;
      detailLoading = false;
      const summary = detail?.plan;
      if (!summary) {
        fullPlan = null;
        return;
      }
      // The summary is enough for display; executing needs the full plan.
      try {
        const plan = await api.get(summary.id);
        if (gen !== detailGen) return;
        fullPlan = plan ?? null;
      } catch {
        if (gen !== detailGen) return;
        fullPlan = null;
      }
    } catch (cause) {
      if (gen !== detailGen) return;
      detailError = errorMessage(cause);
      detailLoading = false;
    } finally {
      if (gen === detailGen) detailSig.Fire();
    }
  }

  async function loadModel(): Promise<void> {
    try {
      const result = await api.modelDefault({});
      if (result?.ok) modelInput = result.model ?? null;
    } catch {
      // Leave the stored model in place.
    }
    uiSig.Fire();
  }

  /* ---------- product run (preflight, start, cancel, resume, retry) ---------- */

  function openPreflight(): void {
    const product = selectedProduct();
    if (!product) return;
    preflightBusy = true;
    runError = "";
    preflight = null;
    runSig.Fire();
    void api
      .runPreflight({ productID: product.id, directory: directoryOf(product) })
      .then((value) => {
        preflight = value ?? null;
      })
      .catch((cause) => {
        runError = errorMessage(cause);
      })
      .finally(() => {
        preflightBusy = false;
        runSig.Fire();
      });
  }

  function startRun(): void {
    const product = selectedProduct();
    if (!product) return;
    runBusy = true;
    runError = "";
    runSig.Fire();
    void api
      .runStart({ productID: product.id, directory: directoryOf(product) })
      .then((result) => {
        if (!result?.ok) {
          // A preflight failure keeps its structured blockers: show
          // them in the same panel instead of a joined string.
          if (result?.blockers && result.blockers.length > 0) {
            preflight = { ok: false, blockers: result.blockers, items: [] };
            return;
          }
          runError = result?.error ?? T("work.run.startError");
          return;
        }
        preflight = null;
        if (result?.runID) {
          void api.runGet(result.runID).then((value) => {
            run = value ?? null;
            noteRunId();
            runSig.Fire();
          });
        }
        Toast.Show({ title: T("work.run.started"), variant: "success" });
      })
      .catch((cause) => {
        runError = errorMessage(cause);
      })
      .finally(() => {
        runBusy = false;
        runSig.Fire();
      });
  }

  function runAction(fn: () => Promise<OpResult>, errorKey: string): void {
    const product = selectedProduct();
    if (!product || runBusy) return;
    runBusy = true;
    runError = "";
    runSig.Fire();
    void fn()
      .then((result) => {
        if (!result?.ok) {
          runError = result?.error ?? T(errorKey);
          return;
        }
        void loadRunFor(product.id);
      })
      .catch((cause) => {
        runError = errorMessage(cause);
      })
      .finally(() => {
        runBusy = false;
        runSig.Fire();
      });
  }

  const cancelRun = (runID: string): void => runAction(() => api.runCancel(runID), "work.run.cancelError");
  const resumeRun = (runID: string): void => runAction(() => api.runResume(runID), "work.run.resumeError");

  function retryRun(runID: string, itemID: string): void {
    if (runBusy) return;
    runBusy = true;
    runError = "";
    runSig.Fire();
    void api
      .runRetry({ runID, itemID })
      .then((result) => {
        if (!result?.ok) {
          runError = result?.error ?? T("work.run.retryError");
          return;
        }
        void api.runGet(runID).then((value) => {
          run = value ?? null;
          noteRunId();
          runSig.Fire();
        });
      })
      .catch((cause) => {
        runError = errorMessage(cause);
      })
      .finally(() => {
        runBusy = false;
        runSig.Fire();
      });
  }

  /* ---------- board placement (drag and the accessible drop) ---------- */

  function place(id: string, status: WorkItemStatus, position: number): void {
    if (placing) return;
    placing = true;
    actionError = "";
    uiSig.Fire();
    void api
      .placeWorkItem({ id, status, position })
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T("work.move.error");
          return;
        }
        const item = groups.flatMap((group) => group.items).find((entry) => entry.id === id);
        announced = T("work.itemMoved", { title: item?.title ?? id, status: T(`work.status.${status}`) });
        void load(true);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        placing = false;
        uiSig.Fire();
      });
  }

  function boardDrop(event: DragDropEvent, status: WorkItemStatus, index: number): void {
    const id = event?.data;
    if (!id) return;
    place(id, status, index);
  }

  /* ---------- item detail actions ---------- */

  function openItem(id: string): void {
    actionError = "";
    editing = false;
    selectedID = id;
    detailSig.Fire();
    void loadDetail();
  }

  function closeDetail(): void {
    selectedID = null;
    editing = false;
    detail = null;
    fullPlan = null;
    actionError = "";
    detailSig.Fire();
  }

  function startEdit(): void {
    if (!detail) return;
    editTitleEd.SetText(detail.item.title);
    editBodyEd.SetText(detail.item.body);
    actionError = "";
    editing = true;
    uiSig.Fire();
  }

  function saveEdit(): void {
    const id = selectedID;
    if (!id) return;
    const title = editTitleEd.Text().trim();
    if (!title) return;
    saving = true;
    actionError = "";
    uiSig.Fire();
    void api
      .saveWorkItem({ id, title, body: editBodyEd.Text() })
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T("work.save.error");
          return;
        }
        editing = false;
        void loadDetail();
        void load(true);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        saving = false;
        uiSig.Fire();
      });
  }

  function copyItemID(id: string): void {
    try {
      System.CopyText(id);
      Toast.Show({ title: T("toast.itemIdCopied"), variant: "success" });
    } catch (cause) {
      Toast.Show({ title: T("toast.itemIdCopyError"), description: errorMessage(cause), variant: "error" });
    }
  }

  async function deleteItem(item: WorkItem): Promise<void> {
    if (deleting) return;
    const confirmed = await Dialog.ConfirmAsync({
      title: T("work.item.deleteTitle"),
      body: T("work.item.deleteMessage", { title: item.title }),
      confirmLabel: T("work.item.deleteConfirm"),
      cancelLabel: T("cancel"),
      destructive: true,
    });
    if (!confirmed) return;
    deleting = true;
    actionError = "";
    uiSig.Fire();
    void api
      .deleteWorkItem(item.id)
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T("work.item.deleteError");
          return;
        }
        closeDetail();
        void load(true);
        Toast.Show({ title: T("work.item.deleted"), variant: "success" });
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        deleting = false;
        uiSig.Fire();
      });
  }

  async function changeStatus(status: WorkItemStatus): Promise<void> {
    const id = selectedID;
    if (!id || statusSaving) return;
    if (status === "dropped") {
      const confirmed = await Dialog.ConfirmAsync({
        title: T("work.drop.title"),
        body: T("work.drop.message", { title: detail?.item.title ?? "" }),
        confirmLabel: T("work.drop.confirm"),
        cancelLabel: T("cancel"),
        destructive: true,
      });
      if (!confirmed) return;
    }
    statusSaving = true;
    actionError = "";
    uiSig.Fire();
    void api
      .setWorkItemStatus({ id, status })
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T("work.status.error");
          return;
        }
        announced = T("work.statusChanged", { status: T(`work.status.${status}`) });
        void loadDetail();
        void load(true);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        statusSaving = false;
        uiSig.Fire();
      });
  }

  /* ---------- dependencies ---------- */

  function depCandidates(): WorkItem[] {
    // A local const: the filter closure cannot see the narrowing of the
    // mutable `detail` binding.
    const current = detail;
    if (!current) return [];
    const group = groups.find((entry) => entry.product.id === current.item.productID);
    if (!group) return [];
    const existing = new Set(current.blockedBy.map((item) => item.id));
    return group.items.filter((item) => item.id !== current.item.id && !existing.has(item.id));
  }

  function depAction(fn: (id: string) => Promise<OpResult>, errorKey: string): void {
    const id = selectedID;
    if (!id || depSaving) return;
    depSaving = true;
    actionError = "";
    uiSig.Fire();
    void fn(id)
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T(errorKey);
          return;
        }
        void loadDetail();
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        depSaving = false;
        uiSig.Fire();
      });
  }

  const addDep = (blocksID: string): void => depAction((id) => api.addWorkItemDep({ itemID: id, blocksID }), "work.deps.error");
  const removeDep = (blocksID: string): void => depAction((id) => api.removeWorkItemDep({ itemID: id, blocksID }), "work.deps.error");

  /* ---------- hierarchy ---------- */

  function parentCandidates(): WorkItem[] {
    // A local const: the filter closure cannot see the narrowing of the
    // mutable `detail` binding.
    const current = detail;
    if (!current || current.children.length > 0) return [];
    const group = groups.find((entry) => entry.product.id === current.item.productID);
    if (!group) return [];
    return group.items.filter(
      (item) => item.id !== current.item.id && item.parentID === undefined && item.id !== current.parent?.id,
    );
  }

  function setParent(parentID: string | null): void {
    const id = selectedID;
    if (!id || parentSaving) return;
    parentSaving = true;
    actionError = "";
    uiSig.Fire();
    void api
      .setWorkItemParent({ id, parentID })
      .then((result) => {
        if (!result?.ok) {
          actionError = result?.error ?? T("work.hier.error");
          return;
        }
        void loadDetail();
        void load(true);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
      })
      .finally(() => {
        parentSaving = false;
        uiSig.Fire();
      });
  }

  /* ---------- planning and execution ---------- */

  async function toggleRun(plan: Plan): Promise<void> {
    if (runningPlan) return;
    runningPlan = true;
    actionError = "";
    uiSig.Fire();
    try {
      if (isExecuting(plan)) await executionForPlan(plan).pause(plan);
      else await executionForPlan(plan).execute(plan);
    } finally {
      runningPlan = false;
      void load(true);
      uiSig.Fire();
    }
  }

  function startPlanning(current: WorkItemDetail): void {
    if (planning) return;
    actionError = "";
    uiSig.Fire();
    if (current.plan) {
      // Replanning continues in the plan's session; the overlay closes
      // once the session is open.
      planning = true;
      uiSig.Fire();
      void planWorkItem({ ctx, server: bundle.getServer(), detail: current, T })
        .then(() => bundle.closeOverlay())
        .catch((cause) => {
          actionError = errorMessage(cause);
          uiSig.Fire();
        })
        .finally(() => {
          planning = false;
          uiSig.Fire();
        });
      return;
    }
    bundle.openPlanDialog({
      detail: current,
      onPlanned: () => {
        bundle.closeOverlay();
        void load(true);
        void loadDetail();
      },
    });
  }

  function planFromCard(id: string): void {
    if (planning) return;
    actionError = "";
    uiSig.Fire();
    void api
      .getWorkItem(id)
      .then((current) => {
        if (!current) throw new Error(T("work.plan.error"));
        startPlanning(current);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
        uiSig.Fire();
      });
  }

  /**
   * The card action shared by the three views: plan the item when it has no
   * active plan, execute that plan when it does.
   */
  function cardAction(id: string): void {
    const summary = plansByItem().get(id);
    if (!summary) {
      planFromCard(id);
      return;
    }
    void api
      .get(summary.id)
      .then((plan) => {
        if (plan) void toggleRun(plan);
      })
      .catch((cause) => {
        actionError = errorMessage(cause);
        uiSig.Fire();
      });
  }

  function openPlan(plan: PlanSummary): void {
    openSessionTab(ctx, plan.sessionID, bundle.getServer(), bundle.closeOverlay);
  }

  function openSession(id: string): void {
    openSessionTab(ctx, id, bundle.getServer(), bundle.closeOverlay);
  }

  /* ---------- product actions ---------- */

  async function saveProduct(patch: { name?: string; overview?: string | null }): Promise<Product> {
    const product = selectedProduct();
    if (!product) throw new Error(T("work.product.select"));
    const result = await api.updateProduct({ id: product.id, ...patch });
    if (!result?.ok || !result.product) {
      throw new Error(result?.error ?? T("work.product.error"));
    }
    bundle.upsertProduct(result.product);
    return result.product;
  }

  /** One save for the whole tab: product fields, then the run settings, then the model. */
  async function saveProductSettings(): Promise<void> {
    if (productSaving) return;
    const product = selectedProduct();
    const name = productNameEd.Text().trim();
    if (!product || !name) return;
    const parsedParallel = Number(parallelEd.Text());
    if (!Number.isInteger(parsedParallel) || parsedParallel < 1 || parsedParallel > 8) {
      actionError = T("work.run.parallelInvalid");
      uiSig.Fire();
      return;
    }
    productSaving = true;
    actionError = "";
    uiSig.Fire();
    try {
      await saveProduct({ name, overview: productOverviewEd.Text().trim() || null });
      const result = await api.runSettings({
        productID: product.id,
        baseBranch: baseEd.Text().trim() || null,
        maxParallel: parsedParallel,
        verifyCommand: verifyEd.Text().trim() || null,
      });
      if (!result?.ok) throw new Error(result?.error ?? T("work.run.settingsError"));
      if (result.product) bundle.upsertProduct(result.product);
      const modelResult = await api.modelDefault({ model: modelInput ?? null });
      if (!modelResult?.ok) throw new Error(modelResult?.error ?? T("work.model.error"));
      Toast.Show({ title: T("work.run.settingsSaved"), variant: "success" });
    } catch (cause) {
      actionError = errorMessage(cause);
    } finally {
      productSaving = false;
      uiSig.Fire();
    }
  }

  async function deleteProduct(): Promise<void> {
    const product = selectedProduct();
    if (!product || productDeleting) return;
    const items = groups.find((group) => group.product.id === product.id)?.items.length ?? 0;
    const confirmed = await Dialog.ConfirmAsync({
      title: T("work.product.deleteTitle"),
      body: T("work.product.deleteMessage", { name: product.name, count: items }),
      confirmLabel: T("work.product.deleteConfirm"),
      cancelLabel: T("cancel"),
      destructive: true,
    });
    if (!confirmed) return;
    productDeleting = true;
    uiSig.Fire();
    try {
      const result = await api.deleteProduct(product.id);
      if (!result?.ok) {
        actionError = result?.error ?? T("work.product.deleteError");
        uiSig.Fire();
        return;
      }
      Toast.Show({ title: T("work.product.deleted"), variant: "success" });
      bundle.removeProduct(product.id);
    } catch (cause) {
      actionError = errorMessage(cause);
      uiSig.Fire();
    } finally {
      productDeleting = false;
      uiSig.Fire();
    }
  }

  /* ---------- overview (inline editing) ---------- */

  function startOverviewEdit(): void {
    overviewEd.SetText(selectedProduct()?.overview ?? "");
    overviewEditing = true;
    uiSig.Fire();
  }

  function cancelOverviewEdit(): void {
    overviewEditing = false;
    uiSig.Fire();
  }

  async function saveOverview(): Promise<void> {
    if (overviewSaving) return;
    overviewSaving = true;
    uiSig.Fire();
    try {
      await saveProduct({ overview: overviewEd.Text().trim() || null });
      overviewEditing = false;
      Toast.Show({ title: T("work.overview.saved"), variant: "success" });
    } catch (cause) {
      actionError = errorMessage(cause);
    } finally {
      overviewSaving = false;
      uiSig.Fire();
    }
  }

  /* ---------- settings drafts ---------- */

  /** Unsaved drafts: the Configurações tab shows a dot while any field differs. */
  function settingsDirty(): boolean {
    const product = selectedProduct();
    if (!product) return false;
    return (
      productNameEd.Text() !== product.name ||
      productOverviewEd.Text() !== (product.overview ?? "") ||
      baseEd.Text() !== (product.baseBranch ?? "main") ||
      parallelEd.Text() !== String(product.maxParallel ?? 2) ||
      verifyEd.Text() !== (product.verifyCommand ?? "")
    );
  }

  /** The stepper reads the draft as a number; an invalid draft falls back. */
  function parallelStep(): number {
    const parsed = Number(parallelEd.Text());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 8) return parsed;
    return selectedProduct()?.maxParallel ?? 2;
  }

  /** Discard the Configurações drafts: every field returns to the product. */
  function discardSettings(): void {
    const product = selectedProduct();
    if (!product) return;
    productNameEd.SetText(product.name);
    productOverviewEd.SetText(product.overview ?? "");
    baseEd.SetText(product.baseBranch ?? "main");
    parallelEd.SetText(String(product.maxParallel ?? 2));
    verifyEd.SetText(product.verifyCommand ?? "");
    actionError = "";
    uiSig.Fire();
  }

  /* ---------- model picker ---------- */

  function modelLabel(): string {
    if (!modelInput) return T("work.model.lastUsed");
    const models = Models.List();
    return models.find((m) => m.modelId === modelInput?.id)?.name ?? modelInput.id;
  }

  /** Opens the host's searchable model picker and pins the choice. */
  async function pickModel(): Promise<void> {
    const models = Models.List();
    const picked = await Dialog.SelectAsync({
      title: T("work.model.label"),
      placeholder: T("work.model.searchPlaceholder"),
      value: modelInput?.id ?? "",
      options: [
        ...models.map((m) => ({ value: m.modelId, label: m.name })),
        { value: "", label: T("work.model.lastUsed") },
      ],
    });
    if (picked === null || picked === undefined) return;
    if (picked === "") {
      modelInput = null;
      uiSig.Fire();
      return;
    }
    const model = models.find((m) => m.modelId === picked);
    if (model) {
      modelInput = { id: model.modelId, providerID: model.providerId };
      uiSig.Fire();
    }
  }

  /* ---------- tabs (persisted per product) ---------- */

  function tabStore(): { Get(): { tab: WorkTab }; Set(value: { tab: WorkTab }): void } {
    return Store.Value<{ tab: WorkTab }>(`work:tab:${bundle.getServer() ?? ""}:${bundle.productID() ?? "none"}`, { tab: "items" });
  }

  function selectTab(tab: WorkTab): void {
    workTab = tab;
    actionError = "";
    if (bundle.productID()) tabStore().Set({ tab });
    uiSig.Fire();
  }

  /**
   * Re-syncs the screen to the selected product: the settings drafts, the
   * inline overview editor, the persisted tab and the run monitor. init.js
   * calls this whenever the selection changes and once on mount.
   */
  function syncProduct(): void {
    creating = false; // any selection change leaves creation mode
    const product = selectedProduct();
    productNameEd.SetText(product?.name ?? "");
    productOverviewEd.SetText(product?.overview ?? "");
    baseEd.SetText(product?.baseBranch ?? "main");
    parallelEd.SetText(String(product?.maxParallel ?? 2));
    verifyEd.SetText(product?.verifyCommand ?? "");
    overviewEditing = false;
    // A programmatic request wins over the stored one (product creation
    // lands on Configurações); the request is consumed once.
    const requested = requestedTab;
    if (requested !== null) {
      requestedTab = null;
      workTab = requested;
    } else {
      const saved = tabStore().Get();
      workTab = saved.tab === "overview" || saved.tab === "settings" ? saved.tab : "items";
    }
    run = null;
    preflight = null;
    actionError = "";
    if (product) void loadRunFor(product.id);
    uiSig.Fire();
  }

  /** The programmatic tab request (product creation lands on Configurações). */
  function requestTab(tab: WorkTab): void {
    requestedTab = tab;
    workTab = tab;
    uiSig.Fire();
  }

  /* ---------- graph (the dependency view) ---------- */

  const graph = createWorkGraph({
    ctx,
    api,
    productID: () => bundle.productID(),
    onOpen: openItem,
    onAction: cardAction,
    hasPlan: (id) => Boolean(plansByItem().get(id)),
    isRunning: executingItem,
    onMutated: () => {
      void load(true);
    },
  });

  /* ---------- render helpers ---------- */

  /** The list view groups a product's items by status, actionable first. */
  function sectionsFor(group: WorkGroup): { status: WorkItemStatus; items: WorkItem[] }[] {
    return WORK_STATUS_ORDER.map((status) => ({
      status,
      items: group.items.filter((item) => item.status === status),
    })).filter((section) => section.items.length > 0);
  }

  /** Dropped joins the board only when its filter is on. */
  function boardStatuses(): WorkItemStatus[] {
    return showDropped ? [...BOARD_STATUS_ORDER] : BOARD_STATUS_ORDER.filter((status) => status !== "dropped");
  }

  function boardColumns(): { status: WorkItemStatus; items: BoardEntry[] }[] {
    const visible = visibleGroups();
    return boardStatuses().map((status) => ({
      status,
      items: visible.flatMap((group) =>
        group.items.filter((item) => item.status === status).map((item) => ({ item })),
      ),
    }));
  }

  /** Plannable and executable are complementary; clicking the active one returns to all. */
  function togglePlanState(state: PlanStateFilter): void {
    planState = planState === state ? "all" : state;
    uiSig.Fire();
  }

  function setViewMode(mode: WorkViewMode): void {
    if (viewMode === mode) return;
    viewMode = mode;
    uiSig.Fire();
    if (mode === "graph") void graph.load(false);
  }

  function emptyState(): { title: string; hint: string } {
    if (!bundle.productID()) {
      return { title: T("work.product.selectTitle"), hint: T("work.product.selectHint") };
    }
    if (agentOnly) {
      return { title: T("work.empty.agent.title"), hint: T("work.empty.agent.hint") };
    }
    return { title: T("work.product.empty.title"), hint: T("work.product.empty.hint") };
  }

  /* ---------- product creation (Configurações is the form) ---------- */

  // The New product button no longer opens a dialog: creation lives on the
  // Settings tab (Rafael, 2026-12-18 — the one-field dialog duplicated it).
  function startCreate(): void {
    creating = true;
    requestTab("settings");
  }

  function openNewItem(): void {
    const product = selectedProduct();
    if (!product) return;
    bundle.openWorkItemDialog(product);
  }

  function openAiNew(): void {
    const product = selectedProduct();
    if (!product) return;
    const group = groups.find((entry) => entry.product.id === product.id);
    const map = group
      ? group.items.map((item) => ({ id: item.id, title: item.title, status: item.status, blockedBy: item.blockedBy }))
      : [];
    bundle.openAiDialog({ product, map, action: "create" });
  }

  function openAiEdit(current: WorkItemDetail): void {
    bundle.openAiDialog({ product: current.product, map: current.map, item: current.item, action: "edit" });
  }

  /* ---------- shared nodes ---------- */

  function toggleButton(view: View, key: string, label: string, active: boolean, onPress: () => void, iconName?: string): UiNode {
    return button({
      key,
      ...(iconName ? { icon: iconName } : {}),
      text: label,
      size: "small",
      variant: active ? "contrast" : "ghost-muted",
      pressed: active,
      onPress: view.Handler(onPress),
    });
  }

  /** The status capsule; a plain pill when the status carries no tone. */
  function statusPill(label: string, tone?: Tone): UiNode {
    return pill({ text: label, ...(tone ? { tone } : {}) });
  }

  /**
   * The progress track with its done segment; grow ratios give the widths
   * without percentage strings. The same shape the plans body uses.
   */
  function progressBar(percent: number): UiNode {
    return row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
      box({ grow: percent, h: 5, fill: "status-success" }),
      box({ grow: Math.max(0, 100 - percent), h: 5 }),
    ]);
  }

  function errorBanner(view: View, message: string, retryLabel?: string, onRetry?: () => void): UiNode {
    const children: UiNode[] = [text(message, { size: 13, color: "status-danger-strong", wrap: true })];
    if (retryLabel && onRetry) {
      children.push(
        button({
          key: K("error-retry"),
          text: retryLabel,
          size: "small",
          variant: "ghost-muted",
          onPress: view.Handler(onRetry),
        }),
      );
    }
    // ui.box is an overlay (children stack on top of each other, no direction);
    // the message + optional retry button form a vertical banner -> ui.col.
    // Notes #494 — same misuse as the board and the new-plan editor.
    return col({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, children);
  }

  function loadingRow(label: string): UiNode {
    return row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
      loader({ size: 16 }),
      text(label, { size: 13, color: "text-weak" }),
    ]);
  }

  function emptyStateNode(iconName: string, title: string, hint: string): UiNode {
    return col({ w: "full", gap: 4, align: "center", py: 24 }, [
      icon(iconName, { size: 24, color: "icon-weaker" }),
      text(title, { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
      text(hint, { size: 12, color: "text-weak", textAlign: "center" }),
    ]);
  }

  /* ---------- product head + tablist ---------- */

  function productSelectButton(view: View): UiNode {
    const product = selectedProduct();
    return button({
      key: K("product-select"),
      icon: "workspace",
      text: product?.name ?? T("work.product.select"),
      size: "small",
      variant: "ghost-muted",
      menuTrigger: true,
      onPress: view.Handler(async () => {
        const picked = await Menu.OpenAsync({
          anchorKey: K("product-select"),
          items: bundle.products().map((entry) => ({ id: entry.id, title: entry.name })),
        });
        if (picked) bundle.selectProduct(picked);
      }),
    });
  }

  function tabBar(view: View): UiNode {
    const children = WORK_TABS.map((entry) => {
      const dirty = entry === "settings" && settingsDirty();
      const buttonNode = button({
        key: K(`tab-${entry}`),
        role: "tab",
        icon: WORK_TAB_ICON[entry],
        text: T(`work.tab.${entry}`),
        label: dirty ? `${T(`work.tab.${entry}`)} — ${T("work.tab.unsaved")}` : T(`work.tab.${entry}`),
        size: "small",
        variant: workTab === entry ? "contrast" : "ghost-muted",
        pressed: workTab === entry,
        onPress: view.Handler(() => selectTab(entry)),
      });
      if (!dirty) return buttonNode;
      // The unsaved dot sits beside the tab; the accessible name carries
      // the same fact for screen readers.
      return row({ key: K(`tab-${entry}-wrap`), gap: 4, align: "center" }, [
        buttonNode,
        box({ w: 6, h: 6, radius: 3, fill: "status-warning" }),
      ]);
    });
    // The contract's Role union has no `tablist` (the legacy passed one and
    // the host ignored it); the label carries the group's accessible name.
    return row({ gap: 4, label: T("work.tab.label") }, children);
  }

  function productHead(view: View): UiNode {
    const children: UiNode[] = [];
    if (bundle.products().length > 0) children.push(productSelectButton(view));
    children.push(
      button({
        key: K("product-new"),
        icon: "plus",
        text: T("work.product.new"),
        size: "small",
        variant: "ghost",
        onPress: view.Handler(startCreate),
      }),
    );
    children.push(box({ grow: 1 }));
    children.push(tabBar(view));
    return row({ w: "full", gap: 8, align: "center", wrap: true }, children);
  }

  /* ---------- items toolbar ---------- */

  function toolbar(view: View): UiNode {
    // The legacy switch was three icon+label buttons; ui.segmented hides
    // the labels (the contract keeps them as tooltip only), so the row of
    // toggle buttons keeps the on-screen copy.
    const children: UiNode[] = [
      row({ gap: 4, align: "center" }, [
        toggleButton(view, K("view-list"), T("work.view.list"), viewMode === "list", () => setViewMode("list"), "checklist"),
        toggleButton(view, K("view-board"), T("work.view.board"), viewMode === "board", () => setViewMode("board"), "workspace"),
        toggleButton(view, K("view-graph"), T("work.view.graph"), viewMode === "graph", () => setViewMode("graph"), "branch"),
      ]),
    ];
    if (hasAgentItems()) {
      children.push(
        toggleButton(view, K("filter-agent"), T("work.filter.agent"), agentOnly, () => {
          agentOnly = !agentOnly;
          uiSig.Fire();
        }, "review"),
      );
    }
    if (hasDropped()) {
      children.push(
        toggleButton(view, K("filter-dropped"), T("work.filter.dropped"), showDropped, () => {
          showDropped = !showDropped;
          uiSig.Fire();
        }, "archive"),
      );
    }
    if (viewMode !== "graph") {
      children.push(
        toggleButton(view, K("filter-plannable"), T("work.filter.toPlan"), planState === "plannable", () =>
          togglePlanState("plannable"), "brain"),
        toggleButton(view, K("filter-executable"), T("work.filter.toExecute"), planState === "executable", () =>
          togglePlanState("executable"), "outline-video"),
      );
    }
    children.push(box({ grow: 1 }));
    if (selectedProduct()) {
      children.push(
        button({
          key: K("run-product"),
          icon: "outline-video",
          text: T("work.run.button"),
          size: "small",
          variant: "contrast",
          loading: preflightBusy,
          onPress: view.Handler(openPreflight),
        }),
      );
    }
    children.push(
      button({
        key: K("new-item"),
        icon: "plus",
        text: T("work.newItem"),
        size: "small",
        variant: "neutral",
        disabled: !selectedProduct(),
        onPress: view.Handler(openNewItem),
      }),
      button({
        key: K("new-ai"),
        icon: "models",
        text: T("work.ai.create.button"),
        size: "small",
        variant: "neutral",
        disabled: !selectedProduct(),
        onPress: view.Handler(openAiNew),
      }),
    );
    return row({ w: "full", gap: 8, align: "center", wrap: true }, children);
  }

  /* ---------- preflight + run drawer ---------- */

  function preflightPanel(view: View, current: PreflightView): UiNode {
    if (current.ok) {
      const children: UiNode[] = [
        text(T("work.run.ready", { count: current.items.length, baseRef: current.baseRef ?? "", maxParallel: current.maxParallel ?? 0 }), {
          size: 12,
          color: "text-weak",
        }),
      ];
      for (const entry of current.items) {
        children.push(
          row({ w: "full", gap: 8, align: "center" }, [
            text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
            text(entry.planTitle ?? "", { size: 12, color: "text-weak", noWrap: true }),
          ]),
        );
      }
      children.push(
        row({ w: "full", gap: 8, justify: "end" }, [
          button({
            key: K("preflight-cancel"),
            text: T("cancel"),
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              preflight = null;
              runSig.Fire();
            }),
          }),
          button({
            key: K("preflight-start"),
            text: T("work.run.start"),
            size: "small",
            variant: "contrast",
            loading: runBusy,
            onPress: view.Handler(startRun),
          }),
        ]),
      );
      return box({ w: "full", pad: 10, radius: 6, fill: "surface-2", border: "surface-3" }, [
        col({ w: "full", gap: 6 }, children),
      ]);
    }
    // A failed preflight lists its structured blockers.
    return box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
      col({ w: "full", gap: 4 }, [
        ...current.blockers.map((blocker, index) =>
          text(`• ${blockerText(blocker, T)}`, { size: 12, color: "status-danger-strong", wrap: true, key: K(`blocker-${index}`) }),
        ),
      ]),
    ]);
  }

  function runDrawer(view: View, current: RunView): UiNode {
    const merged = current.items.filter((entry) => entry.status === "merged").length;
    const total = current.items.length;
    const percent = total === 0 ? 0 : Math.round((merged / total) * 100);

    const barChildren: UiNode[] = [
      statusPill(T(`run.status.${current.status}`), runTone(current.status)),
      text(T("work.run.progress", { merged, total }), { size: 12, color: "text-weak" }),
      progressBar(percent),
      box({ grow: 1 }),
    ];
    if (current.status === "interrupted") {
      barChildren.push(
        button({
          key: K("run-resume"),
          icon: "outline-video",
          text: T("work.run.resume"),
          size: "small",
          variant: "neutral",
          loading: runBusy,
          onPress: view.Handler(() => resumeRun(current.id)),
        }),
      );
    }
    if (current.status === "running" || current.status === "interrupted") {
      barChildren.push(
        button({
          key: K("run-cancel"),
          icon: "close",
          text: T("work.run.cancel"),
          size: "small",
          variant: "ghost",
          loading: runBusy,
          onPress: view.Handler(() => cancelRun(current.id)),
        }),
      );
    }
    if (current.mergeSessionID) {
      barChildren.push(
        button({
          key: K("run-merge-session"),
          icon: "arrow-up-right",
          text: T("work.run.mergeSession"),
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => openSession(current.mergeSessionID as string)),
        }),
      );
    }
    barChildren.push(
      iconButton({
        key: K("run-collapse"),
        icon: "chevron-down",
        label: runCollapsed ? T("work.run.expand") : T("work.run.collapse"),
        variant: "ghost-muted",
        size: "small",
        pressed: !runCollapsed,
        onPress: view.Handler(() => {
          runCollapsed = !runCollapsed;
          runSig.Fire();
        }),
      }),
    );

    const children: UiNode[] = [row({ w: "full", gap: 8, align: "center", wrap: true }, barChildren)];

    if (!runCollapsed) {
      const body: UiNode[] = [];
      if (current.error) body.push(text(current.error, { size: 12, color: "status-danger-strong", wrap: true }));
      for (const entry of current.items) {
        const rowChildren: UiNode[] = [
          statusPill(T(`run.item.${entry.status}`), runItemTone(entry.status)),
          text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
          text(entry.branch ?? "", { size: 12, color: "text-weak", mono: true, noWrap: true }),
          text(duration(entry.startedAt, entry.finishedAt), { size: 12, color: "text-weak" }),
        ];
        if (entry.sessionID) {
          const sessionID = entry.sessionID;
          rowChildren.push(
            iconButton({
              key: K(`run-open-${entry.itemID}`),
              icon: "arrow-up-right",
              label: T("work.run.openSession"),
              variant: "ghost-muted",
              size: "small",
              onPress: view.Handler(() => openSession(sessionID)),
            }),
          );
        }
        if (entry.status === "failed" || entry.status === "skipped") {
          rowChildren.push(
            iconButton({
              key: K(`run-retry-${entry.itemID}`),
              icon: "outline-rotate-clockwise",
              label: T("work.run.retry"),
              variant: "ghost-muted",
              size: "small",
              disabled: runBusy,
              onPress: view.Handler(() => retryRun(current.id, entry.itemID)),
            }),
          );
        }
        body.push(
          col({ w: "full", gap: 2 }, [
            row({ w: "full", gap: 8, align: "center" }, rowChildren),
            ...(entry.error ? [text(entry.error, { size: 12, color: "status-danger-strong", wrap: true })] : []),
          ]),
        );
      }
      if (current.queue.length > 0) {
        body.push(text(T("work.run.queue"), { size: 12, color: "text-weak" }));
        for (const entry of current.queue) {
          body.push(
            row({ w: "full", gap: 8, align: "center" }, [
              statusPill(T(`run.merge.${entry.status}`), mergeTone(entry.status)),
              text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
              ...(entry.error ? [text(entry.error, { size: 12, color: "status-danger-strong", wrap: true })] : []),
            ]),
          );
        }
      }
      children.push(col({ w: "full", gap: 6, mt: 6 }, body));
    }

    return box({ w: "full", pad: 10, radius: 6, fill: "surface-2", border: "surface-3" }, [
      col({ w: "full", gap: 6, role: "status" }, children),
    ]);
  }

  /** The status dot: the legacy `work-dot is-*` colors, via theme tokens. */
  function statusDot(status: string): UiNode {
    const map: Record<string, { fill: Color; opacity?: number }> = {
      doing: { fill: "status-info" },
      ready: { fill: "status-success" },
      blocked: { fill: "status-danger" },
      done: { fill: "status-success", opacity: 0.55 },
      dropped: { fill: "text-faint", opacity: 0.55 },
    };
    return box({ w: 6, h: 6, radius: 3, ...(map[status] ?? { fill: "text-faint" }) });
  }

  /**
   * The card's two rows — title + pills, then action + progress — shared by the
   * list and the board. The board swaps the plain title for its link node and
   * nests the rows in the drag surface; the list makes the whole card the
   * control.
   */
  function cardRows(view: View, item: WorkItem, titleNode?: UiNode): UiNode[] {
    const summary = plansByItem().get(item.id);
    const pending = pendingDeps(item);
    const actionBlocked = pending.length > 0;
    const running = !isTerminalWorkStatus(item.status) && executingItem(item.id);

    const headChildren: UiNode[] = [
      titleNode ?? text(item.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, wrap: true }),
    ];
    if (item.origin === "agent") headChildren.push(statusPill(T("work.agent"), "accent"));
    const runStatus = runItems().get(item.id);
    if (runStatus) headChildren.push(statusPill(T(`run.item.${runStatus}`), runItemTone(runStatus)));

    const action: UiNode = running
      ? statusPill(T("run.item.running"), "accent")
      : iconButton({
            key: K(`card-action-${item.id}`),
            icon: summary ? "outline-video" : "brain",
            label: summary ? T("work.card.execute") : T("work.card.plan"),
            help: actionBlocked ? T("work.plan.blocked", { deps: pending.join(", ") }) : undefined,
            variant: "ghost-muted",
            size: "small",
            disabled: planning || actionBlocked,
            onPress: view.Handler(() => cardAction(item.id)),
          });

    const progressChildren: UiNode[] = [action];
    if (summary) {
      const progress = planProgressOf(summary);
      progressChildren.push(progressBar(progress.percent));
      progressChildren.push(
        text(T("work.progress", { done: progress.done, total: progress.total }), {
          size: 11,
          color: "text-muted",
          noWrap: true,
        }),
      );
      if (progress.doing) {
        progressChildren.push(
          text(progress.doing, { size: 11, color: "text-weaker", noWrap: true }),
        );
      }
    }

    return [
      row({ w: "full", gap: 8, align: "center" }, headChildren),
      row({ w: "full", gap: 8, align: "center" }, progressChildren),
    ];
  }

  /**
   * One item card. Press opens the detail, the action icon button plans or
   * executes; the press guard ignores events from the nested button (its key).
   * The list uses this control card as-is; the board wraps it with a grip.
   */
  function cardNode(view: View, item: WorkItem, cardKey: string): UiNode {
    return col(
      {
        key: cardKey,
        w: "full",
        gap: 6,
        pad: 10,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
        hover: "surface-hover",
        label: item.title,
        focusable: true,
        onPress: view.Handler((event) => {
          if (event?.key !== undefined && event.key !== cardKey) return;
          openItem(item.id);
        }),
      },
      cardRows(view, item),
    );
  }

  function listView(view: View): UiNode {
    const groups = visibleGroups();
    const nodes: UiNode[] = [];
    for (const group of groups) {
      for (const section of sectionsFor(group)) {
        const sectionChildren: UiNode[] = [
          row({ w: "full", gap: 6, align: "center" }, [
            statusDot(section.status),
            text(T(`work.status.${section.status}`), { size: 13, weight: "medium", color: "text-strong" }),
            text(String(section.items.length), { size: 12, color: "text-faint" }),
          ]),
        ];
        for (const item of section.items) {
          sectionChildren.push(cardNode(view, item, K(`list-card-${item.id}`)));
        }
        nodes.push(col({ key: K(`section-${section.status}`), w: "full", gap: 6, mb: 8 }, sectionChildren));
      }
    }
    return col({ key: K("list-scroll"), w: "full", grow: 1, gap: 8, scrollY: true }, nodes);
  }

  function setOverKey(key: string): void {
    if (overKey === key) return;
    overKey = key;
    dragSig.Fire();
  }

  function boardCard(view: View, entry: BoardEntry, status: WorkItemStatus, index: number): UiNode {
    const zoneKey = K(`board-drop-${entry.item.id}`);
    const titleKey = K(`board-title-${entry.item.id}`);
    const dragging = draggingId === entry.item.id;
    // The title is the link to the work item (pointer and keyboard); the rest
    // of the card is the drag surface. Contract 1.15 routes the press to the
    // innermost control, so a press on the title opens the detail and a press
    // on the body arms the dragItem — no handle, and no click-vs-drag
    // disambiguation on one node (the contract has neither). The link
    // affordance is the hover highlight: plain title color at rest.
    const titleLink = col(
      {
        key: titleKey,
        grow: 1,
        role: "link",
        label: entry.item.title,
        focusable: true,
        // The title is a link: pointer cursor at rest, never the drag
        // cursor — the dragItem's cursor would otherwise cover it.
        cursor: dragging ? "grabbing" : "pointer",
        onPress: view.Handler((event) => {
          if (event?.key !== undefined && event.key !== titleKey) return;
          openItem(entry.item.id);
        }),
      },
      [
        col(
          { hoverGroup: true },
          [
            text(entry.item.title, {
              size: 13,
              weight: "medium",
              color: "text-strong",
              hoverGroupColor: "text-interactive",
              grow: 1,
              wrap: true,
            }),
          ],
        ),
      ],
    );
    return dropZone(
      {
        key: zoneKey,
        group: BOARD_DRAG_GROUP,
        w: "full",
        onDragOver: view.Handler(() => setOverKey(zoneKey)),
        onDrop: view.Handler((event: DragDropEvent) => {
          // before/inside land at the card's index; after lands past it.
          const position = event?.placement === "after" ? index + 1 : index;
          overKey = "";
          boardDrop(event, status, position);
        }),
      },
      [
        // `label` feeds the host's native drag ghost where the desktop
        // ships one (newer than 2.6.x). The 2.6.x desktops draw nothing,
        // so the plugin draws its own drag feedback: the cursor turns
        // grabbing and the source dims while it drags, the hovered zone
        // takes the focus border, and the drop settles with presence and
        // layout motion.
        dragItem(
          {
            key: K(`board-drag-${entry.item.id}`),
            group: BOARD_DRAG_GROUP,
            data: entry.item.id,
            label: entry.item.title,
            disabled: placing,
            // The drag source carries the drag cursor: while the
            // gesture holds the pointer the engine reads the pressed
            // element's cursor and walks up its ancestors
            // (resolve.rs cursor_origin), so this is what shows while
            // dragging. The title link sets its own pointer cursor
            // over its subtree (nearest node wins).
            cursor: dragging ? "grabbing" : "grab",
            onDragStart: view.Handler((event: DragDropEvent) => {
              if (placing) return;
              draggingId = event?.data ?? entry.item.id;
              dragSig.Fire();
            }),
            onDragEnd: view.Handler(() => {
              draggingId = "";
              overKey = "";
              dragSig.Fire();
            }),
          },
          [
            col(
              {
                w: "full",
                gap: 6,
                pad: 10,
                radius: 8,
                fill: "surface-1",
                border: overKey === zoneKey ? "border-focus" : "border-weak",
                hover: "surface-hover",
                opacity: dragging ? 0.45 : 1,
                layout: true,
                enter: "fade slide-up",
                exit: "fade",
              },
              cardRows(view, entry.item, titleLink),
            ),
          ],
        ),
      ],
    );
  }

  function boardView(view: View): UiNode {
    const columns = boardColumns().map((column) => {
      const cards = column.items.map((entry, index) => boardCard(view, entry, column.status, index));
      const children: UiNode[] = [
        row({ w: "full", gap: 6, align: "center" }, [
          statusDot(column.status),
          text(T(`work.status.${column.status}`), { size: 13, weight: "medium", color: "text-strong" }),
          text(String(column.items.length), { size: 12, color: "text-faint" }),
        ]),
        ...(cards.length > 0
          ? cards
          : [text(T("work.board.empty"), { size: 12, color: "text-weak" })]),
      ];
      const colKey = K(`board-col-${column.status}`);
      // `ui.dropZone` takes no fill/border/radius in the contract (the legacy
      // passed them and the host ignored them): the paint lives on an inner
      // box, the zone keeps layout, role and the drag handlers.
      return dropZone(
        {
          key: colKey,
          group: BOARD_DRAG_GROUP,
          // Legacy parity: the columns stretch across the board
          // (`flex: 1 1 0; min-width: 180px`) — responsive width, no
          // fixed size and no dead margin on wide screens.
          grow: 1,
          minW: 180,
          role: "region",
          label: T(`work.status.${column.status}`),
          onDragOver: view.Handler(() => setOverKey(colKey)),
          // The drop event carries the dragged item's `data`; boardDrop needs it
          // to know which item landed. Passing `{}` here made every drop on the
          // column (empty area or empty column) a no-op.
          onDrop: view.Handler((event: DragDropEvent) => {
            overKey = "";
            boardDrop(event, column.status, column.items.length);
          }),
        },
        [
          // `col`, not `box`: the column content is a vertical stack (header on
          // top, cards below). `ui.box` has no direction of its own — it stacks
          // children on top of each other (an overlay), which folds the header
          // and the cards into one clipped pile.
          col(
            {
              w: "full",
              grow: 1,
              gap: 6,
              pad: 8,
              radius: 8,
              fill: "surface-1",
              border: overKey === colKey ? "border-focus" : "border-weak",
            },
            children,
          ),
        ],
      );
    });
    // No `scrollX` on this row: a scroll viewport lays its content out at
    // the natural width (max-content), so `grow` children inside one do NOT
    // share the viewport width — measured twice: columns direct in a
    // `scrollX` row come out content-sized and uneven, and wrapping them in
    // a plain inner row inside a `scrollX` row is uneven too (last column at
    // its min-content). A plain row distributes the free space like CSS
    // flex, so `grow: 1` + `minW: 180` stretch the columns evenly (measured
    // 241/241/242/241/242 at a 1247 pt board); below the minimum the columns
    // overflow the row instead of scrolling (no contract width read to make
    // the viewport conditional).
    return row({ w: "full", grow: 1, gap: 10 }, columns);
  }

  /* ---------- detail ---------- */

  function detailMoreMenu(view: View, current: WorkItemDetail): UiNode {
    return iconButton({
      key: K("detail-more"),
      icon: "outline-dots",
      label: T("work.detail.more"),
      variant: "ghost-muted",
      size: "small",
      menuTrigger: true,
      onPress: view.Handler(async () => {
        const blocked = pendingDeps(current.item).length > 0;
        const picked = await Menu.OpenAsync({
          anchorKey: K("detail-more"),
          items: [
            { id: "plan", title: T("work.plan"), icon: "brain", enabled: !blocked && !planning },
            { id: "edit", title: T("work.edit"), icon: "pencil-line" },
            { id: "ai", title: T("work.ai.edit.button"), icon: "models" },
            { kind: "separator" },
            { id: "delete", title: T("work.item.delete"), icon: "trash", danger: true, enabled: !deleting },
          ],
        });
        if (!picked) return;
        if (picked === "plan") startPlanning(current);
        else if (picked === "edit") startEdit();
        else if (picked === "ai") openAiEdit(current);
        else if (picked === "delete") void deleteItem(current.item);
      }),
    });
  }

  function statusMenuButton(view: View, current: WorkItemDetail): UiNode {
    return button({
      key: K("status-change"),
      icon: "status",
      text: T("work.status.change"),
      size: "small",
      variant: "ghost-muted",
      disabled: statusSaving,
      menuTrigger: true,
      onPress: view.Handler(async () => {
        const allowed = WORK_ITEM_TRANSITIONS[current.item.status] ?? [];
        const picked = await Menu.OpenAsync({
          anchorKey: K("status-change"),
          items: WORK_STATUS_ORDER.map((status) => ({
            id: status,
            title: T(`work.status.${status}`),
            enabled: status !== current.item.status && allowed.includes(status),
          })),
        });
        if (picked) void changeStatus(picked as WorkItemStatus);
      }),
    });
  }

  function depRow(view: View, dep: WorkItem, key: string, removable: boolean): UiNode {
    const children: UiNode[] = [
      statusDot(dep.status),
      button({
        key: K(`dep-open-${dep.id}`),
        text: dep.title,
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => openItem(dep.id)),
      }),
    ];
    if (removable) {
      children.push(
        iconButton({
          key: K(`dep-remove-${dep.id}`),
          icon: "close",
          label: T("work.deps.remove", { title: dep.title }),
          variant: "ghost-muted",
          size: "small",
          disabled: depSaving,
          onPress: view.Handler(() => removeDep(dep.id)),
        }),
      );
    }
    return row({ key, w: "full", gap: 8, align: "center" }, children);
  }

  function buildDetail(view: View): UiNode {
    const current = detail;

    if (detailLoading) return loadingRow(T("work.loading"));
    if (detailError !== "") {
      return col({ w: "full", gap: 8 }, [
        errorBanner(view, T("work.error"), T("work.retry"), () => void loadDetail()),
        text(detailError, { size: 12, color: "text-weaker", wrap: true }),
      ]);
    }
    if (!current) return col({ w: "full" }, []);

    const plan = current.plan;
    const isPlanDone = plan?.status === "done";
    const showAccept = isPlanDone && current.item.status === "doing";
    const runPlan = activePlan();
    const pending = pendingDeps(current.item);
    const executing = runPlan ? isExecuting(runPlan) : false;

    const headChildren: UiNode[] = [
      iconButton({
        key: K("detail-back"),
        icon: "arrow-left",
        label: T("work.back"),
        variant: "ghost-muted",
        size: "small",
        onPress: view.Handler(closeDetail),
      }),
      text(current.item.title, { size: 16, weight: "semibold", color: "text-strong", grow: 1, wrap: true }),
    ];
    if (showAccept) {
      headChildren.push(
        button({
          key: K("detail-accept"),
          icon: "circle-check",
          text: T("work.accept"),
          size: "small",
          variant: "contrast",
          disabled: statusSaving,
          onPress: view.Handler(() => void changeStatus("done")),
        }),
      );
    }
    if (runPlan) {
      headChildren.push(
        button({
          key: K("detail-run"),
          icon: executing ? "stop" : "outline-video",
          text: executing ? T("pause") : T("execute"),
          size: "small",
          variant: "contrast",
          pressed: executing,
          disabled: runDisabled(runPlan) || (!executing && pending.length > 0),
          help: !executing && pending.length > 0 ? T("work.plan.blocked", { deps: pending.join(", ") }) : undefined,
          onPress: view.Handler(() => void toggleRun(runPlan)),
        }),
      );
    } else if (!showAccept) {
      headChildren.push(text(T("work.execute.planFirst"), { size: 12, color: "text-weak" }));
    }
    headChildren.push(detailMoreMenu(view, current));

    const metaChildren: UiNode[] = [
      row({ gap: 4, align: "center" }, [
        text(`${T("id")}:`, { size: 12, color: "text-weak" }),
        text(current.item.id, { size: 12, color: "text-weaker", mono: true, help: current.item.id }),
        iconButton({
          key: K("detail-copy-id"),
          icon: "copy",
          label: T("work.copyId"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(() => copyItemID(current.item.id)),
        }),
      ]),
      statusPill(T(`work.status.${current.item.status}`), statusTone(current.item.status)),
    ];
    if (current.item.origin === "agent") metaChildren.push(statusPill(T("work.agent"), "accent"));
    metaChildren.push(text(`${T("work.detail.product")}: ${current.product.name}`, { size: 12, color: "text-weak" }));
    if (current.product.repos.length > 0) {
      metaChildren.push(
        text(
          `${T("work.detail.repo")}: ${current.product.repos.map((repo) => repo.label ?? repo.directory).join(", ")}`,
          { size: 12, color: "text-weak", wrap: true },
        ),
      );
    }
    metaChildren.push(statusMenuButton(view, current));

    // Plan section.
    const planChildren: UiNode[] = [text(T("work.plan.section"), { size: 13, weight: "semibold", color: "text-strong" })];
    if (plan) {
      planChildren.push(
        row({ w: "full", gap: 8, align: "center" }, [
          statusPill(T(`status.${plan.status}`), planTone(plan.status)),
          button({
            key: K("detail-plan-open"),
            text: plan.title,
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => openPlan(plan)),
          }),
          text(T("work.plan.progress", { done: plan.done, total: plan.total }), {
            size: 12,
            color: "text-weak",
          }),
        ]),
      );
    } else {
      planChildren.push(text(T("work.plan.none"), { size: 12, color: "text-weak" }));
    }

    // Dependencies section.
    const depHeadChildren: UiNode[] = [text(T("work.deps.title"), { size: 13, weight: "semibold", color: "text-strong", grow: 1 })];
    const candidates = depCandidates();
    if (candidates.length > 0) {
      depHeadChildren.push(
        button({
          key: K("dep-add"),
          icon: "plus",
          text: T("work.deps.add"),
          size: "small",
          variant: "ghost-muted",
          disabled: depSaving,
          menuTrigger: true,
          onPress: view.Handler(async () => {
            const picked = await Menu.OpenAsync({
              anchorKey: K("dep-add"),
              items: candidates.map((item) => ({ id: item.id, title: item.title })),
            });
            if (picked) addDep(picked);
          }),
        }),
      );
    }
    const depChildren: UiNode[] = [row({ w: "full", gap: 8, align: "center" }, depHeadChildren)];
    if (current.mergePending) {
      depChildren.push(text(T("work.merge.pending"), { size: 12, color: "text-weak" }));
    }
    if (current.blockedBy.length > 0) {
      depChildren.push(text(T("work.deps.blockedBy"), { size: 12, color: "text-weak" }));
      for (const dep of current.blockedBy) {
        depChildren.push(depRow(view, dep, K(`blocked-${dep.id}`), true));
      }
    } else {
      depChildren.push(text(T("work.deps.none"), { size: 12, color: "text-weak" }));
    }
    if (current.blocks.length > 0) {
      depChildren.push(text(T("work.deps.blocks"), { size: 12, color: "text-weak" }));
      for (const dep of current.blocks) {
        depChildren.push(depRow(view, dep, K(`blocks-${dep.id}`), false));
      }
    }

    // Hierarchy section.
    const hierHeadChildren: UiNode[] = [text(T("work.hier.title"), { size: 13, weight: "semibold", color: "text-strong", grow: 1 })];
    const parentCandidatesList = parentCandidates();
    if (parentCandidatesList.length > 0) {
      hierHeadChildren.push(
        button({
          key: K("hier-set"),
          icon: "plus",
          text: T("work.hier.set"),
          size: "small",
          variant: "ghost-muted",
          disabled: parentSaving,
          menuTrigger: true,
          onPress: view.Handler(async () => {
            const picked = await Menu.OpenAsync({
              anchorKey: K("hier-set"),
              items: parentCandidatesList.map((item) => ({ id: item.id, title: item.title })),
            });
            if (picked) setParent(picked);
          }),
        }),
      );
    }
    const hierChildren: UiNode[] = [row({ w: "full", gap: 8, align: "center" }, hierHeadChildren)];
    if (current.parent) {
      hierChildren.push(text(T("work.hier.parent"), { size: 12, color: "text-weak" }));
      const parentRow: UiNode[] = [
        statusDot(current.parent.status),
        button({
          key: K("parent-open"),
          text: current.parent.title,
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => openItem(current.parent?.id ?? "")),
        }),
        iconButton({
          key: K("parent-clear"),
          icon: "close",
          label: T("work.hier.clear"),
          variant: "ghost-muted",
          size: "small",
          disabled: parentSaving,
          onPress: view.Handler(() => setParent(null)),
        }),
      ];
      hierChildren.push(row({ w: "full", gap: 8, align: "center" }, parentRow));
    }
    if (current.children.length > 0) {
      hierChildren.push(text(T("work.hier.children"), { size: 12, color: "text-weak" }));
      for (const child of current.children) {
        hierChildren.push(depRow(view, child, K(`child-${child.id}`), false));
      }
    } else if (!current.parent) {
      hierChildren.push(text(T("work.hier.none"), { size: 12, color: "text-weak" }));
    }

    const section = (children: UiNode[]): UiNode =>
      box({ w: "full", pad: 10, radius: 6, fill: "surface-1", border: "border-weak" }, [
        col({ w: "full", gap: 6 }, children),
      ]);

    const bodyChildren: UiNode[] = [];
    if (actionError !== "") bodyChildren.push(errorBanner(view, actionError));
    if (editing) {
      bodyChildren.push(
        col({ w: "full", gap: 8 }, [
          field({ key: K("edit-title"), editor: editTitleEd, label: T("work.detail.title"), invalid: editTitleEd.Text().trim() === "" }),
          field({ key: K("edit-body"), editor: editBodyEd, placeholder: T("work.detail.bodyHint"), multiline: true, h: 120 }),
          row({ w: "full", gap: 8, justify: "end" }, [
            button({
              key: K("edit-cancel"),
              text: T("cancel"),
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => {
                editing = false;
                uiSig.Fire();
              }),
            }),
            button({
              key: K("edit-save"),
              text: T("work.save"),
              size: "small",
              variant: "contrast",
              loading: saving,
              disabled: editTitleEd.Text().trim() === "",
              onPress: view.Handler(saveEdit),
            }),
          ]),
        ]),
      );
    } else if ((current.item.body ?? "").trim() !== "") {
      bodyChildren.push(markdown({ w: "full", source: current.item.body }));
    } else {
      bodyChildren.push(text(T("work.detail.noBody"), { size: 12, color: "text-weak" }));
    }

    return col(
      { key: K("detail"), w: "full", grow: 1, gap: 10, scrollY: true },
      [
        row({ w: "full", gap: 8, align: "center", wrap: true }, headChildren),
        row({ w: "full", gap: 8, align: "center", wrap: true }, metaChildren),
        section(planChildren),
        section(depChildren),
        section(hierChildren),
        ...bodyChildren,
      ],
    );
  }

  /* ---------- overview tab ---------- */

  function buildOverview(view: View): UiNode {
    const product = selectedProduct();
    if (!product) {
      return emptyStateNode("workspace", T("work.product.selectTitle"), T("work.product.selectHint"));
    }
    const children: UiNode[] = [];

    const chips = WORK_STATUS_ORDER.map((status) =>
      statusPill(`${T(`work.status.${status}`)} ${statusCounts().get(status) ?? 0}`, statusTone(status)),
    );
    if (run) {
      const merged = run.items.filter((entry) => entry.status === "merged").length;
      chips.push(statusPill(T("work.overview.runChip", { merged, total: run.items.length }), runTone(run.status)));
    }
    children.push(row({ w: "full", gap: 8, align: "center", wrap: true }, chips));
    if (actionError !== "") children.push(errorBanner(view, actionError));

    if (overviewEditing) {
      children.push(
        col({ w: "full", gap: 6 }, [
          text(T("work.product.overview"), { size: 12, color: "text-weak" }),
          field({ key: K("overview-edit"), editor: overviewEd, multiline: true, h: 160 }),
          text(T("work.product.overviewHintTab"), { size: 11, color: "text-weaker" }),
          row({ w: "full", gap: 8, justify: "end" }, [
            button({
              key: K("overview-save"),
              text: T("work.product.save"),
              size: "small",
              variant: "contrast",
              loading: overviewSaving,
              onPress: view.Handler(saveOverview),
            }),
            button({
              key: K("overview-cancel"),
              text: T("cancel"),
              size: "small",
              variant: "ghost",
              onPress: view.Handler(cancelOverviewEdit),
            }),
          ]),
        ]),
      );
    } else {
      const overview = product.overview;
      if (overview && overview.trim() !== "") {
        children.push(markdown({ w: "full", source: overview }));
      } else {
        children.push(emptyStateNode("workspace", T("work.overview.empty"), T("work.overview.emptyHint")));
      }
      children.push(
        row({ w: "full", justify: "end" }, [
          button({
            key: K("overview-edit-btn"),
            icon: "pencil-line",
            text: T("work.edit"),
            size: "small",
            variant: "ghost",
            onPress: view.Handler(startOverviewEdit),
          }),
        ]),
      );
    }
    return col({ key: K("overview"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
  }

  /* ---------- settings tab ---------- */

  /** Creation mode: no product exists yet, or New product was clicked. The
   *  name is the only required field; repositories arrive when an item is
   *  planned into the product. */
  function buildCreate(view: View): UiNode {
    const children: UiNode[] = [];
    if (actionError !== "") children.push(errorBanner(view, actionError));
    children.push(
      box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
        col({ w: "full", gap: 10 }, [
          text(T("work.product.createTitle"), { size: 13, weight: "semibold", color: "text-strong" }),
          field({ key: K("create-name"), editor: productNameEd, label: T("work.product.name") }),
          text(T("work.product.reposHint"), { size: 12, color: "text-weak", wrap: true }),
          row({ w: "full", gap: 8, align: "center" }, [
            button({
              key: K("create-save"),
              text: T("work.product.save"),
              size: "small",
              variant: "contrast",
              loading: createBusy,
              disabled: createBusy || productNameEd.Text().trim() === "",
              onPress: view.Handler(() => void createFromSettings()),
            }),
          ]),
        ]),
      ]),
    );
    return col({ key: K("settings-create"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
  }

  async function createFromSettings(): Promise<void> {
    const name = productNameEd.Text().trim();
    if (!name || createBusy) return;
    createBusy = true;
    actionError = "";
    uiSig.Fire();
    try {
      const result = await bundle.api.createProduct({ name });
      if (!result?.ok || !result.product) {
        throw new Error(result?.error ?? T("work.product.error"));
      }
      // init.js upserts, selects and keeps the overlay on Configurações —
      // now in edit mode for the product just created.
      bundle.onProductCreated(result.product);
    } catch (cause) {
      actionError = errorMessage(cause);
    } finally {
      createBusy = false;
      uiSig.Fire();
    }
  }

  function buildSettings(view: View): UiNode {
    const product = selectedProduct();
    if (creating || !product) {
      return buildCreate(view);
    }
    const children: UiNode[] = [];

    if (settingsDirty()) {
      children.push(
        box({ w: "full", pad: 10, radius: 6, fill: "status-warning-bg", border: "status-warning" }, [
          row({ w: "full", gap: 8, align: "center" }, [
            icon("circle-exclamation", { size: 14, color: "status-warning" }),
            text(T("work.settings.unsaved"), { size: 12, color: "status-warning", grow: 1 }),
            button({
              key: K("settings-discard"),
              text: T("work.settings.discard"),
              size: "small",
              variant: "ghost",
              onPress: view.Handler(discardSettings),
            }),
          ]),
        ]),
      );
    }
    if (actionError !== "") children.push(errorBanner(view, actionError));

    // Product section.
    const repoLabels = product.repos.map((repo) => repo.label ?? repo.directory);
    children.push(
      box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
        col({ w: "full", gap: 10 }, [
          text(T("work.settings.section.product"), { size: 13, weight: "semibold", color: "text-strong" }),
          field({ key: K("settings-name"), editor: productNameEd, label: T("work.product.name") }),
          col({ w: "full", gap: 4 }, [
            text(T("work.product.overview"), { size: 12, color: "text-weak" }),
            field({ key: K("settings-overview"), editor: productOverviewEd, multiline: true, h: 100 }),
            text(T("work.product.overviewHintTab"), { size: 11, color: "text-weaker" }),
          ]),
          col({ w: "full", gap: 4 }, [
            text(T("work.product.repos"), { size: 12, color: "text-weak" }),
            ...(repoLabels.length > 0
              ? repoLabels.map((label, index) =>
                    text(label, { size: 12, color: "text-weaker", wrap: true, key: K(`settings-repo-${index}`) }),
                  )
              : [text(T("work.product.reposEmpty"), { size: 12, color: "text-weak" })]),
            text(T("work.product.reposHint"), { size: 11, color: "text-weaker" }),
          ]),
        ]),
      ]),
    );

    // Run section.
    children.push(
      box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
        col({ w: "full", gap: 10 }, [
          text(T("work.settings.section.run"), { size: 13, weight: "semibold", color: "text-strong" }),
          col({ w: "full", gap: 4 }, [
            field({ key: K("settings-base"), editor: baseEd, label: T("work.run.base"), placeholder: T("work.run.baseHint") }),
            text(T("work.run.baseDescription"), { size: 11, color: "text-weaker" }),
          ]),
          col({ w: "full", gap: 4 }, [
            text(T("work.run.parallel"), { size: 12, color: "text-weak" }),
            row({ gap: 4, align: "center" }, [
              iconButton({
                key: K("settings-parallel-dec"),
                icon: "minus",
                label: T("work.run.parallelDec"),
                variant: "ghost-muted",
                size: "small",
                disabled: parallelStep() <= 1,
                onPress: view.Handler(() => {
                  parallelEd.SetText(String(parallelStep() - 1));
                  uiSig.Fire();
                }),
              }),
              field({ key: K("settings-parallel"), editor: parallelEd, label: T("work.run.parallel"), w: 72 }),
              iconButton({
                key: K("settings-parallel-inc"),
                icon: "plus",
                label: T("work.run.parallelInc"),
                variant: "ghost-muted",
                size: "small",
                disabled: parallelStep() >= 8,
                onPress: view.Handler(() => {
                  parallelEd.SetText(String(parallelStep() + 1));
                  uiSig.Fire();
                }),
              }),
            ]),
            text(T("work.run.parallelDescription"), { size: 11, color: "text-weaker" }),
          ]),
          col({ w: "full", gap: 4 }, [
            field({ key: K("settings-verify"), editor: verifyEd, label: T("work.run.verify") }),
            text(T("work.run.verifyDescription"), { size: 11, color: "text-weaker" }),
          ]),
        ]),
      ]),
    );

    // Model section.
    children.push(
      box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
        col({ w: "full", gap: 10 }, [
          row({ gap: 8, align: "center" }, [
            text(T("work.model.label"), { size: 13, weight: "semibold", color: "text-strong" }),
            text(T("work.settings.modelNote"), { size: 11, color: "text-weaker" }),
          ]),
          col({ w: "full", gap: 4 }, [
            button({
              key: K("settings-model"),
              icon: "brain",
              text: modelLabel(),
              onPress: view.Handler(() => void pickModel()),
            }),
            text(T("work.model.description"), { size: 11, color: "text-weaker" }),
          ]),
        ]),
      ]),
    );

    // Footer: save, then delete.
    children.push(
      row({ w: "full", gap: 8, align: "center" }, [
        button({
          key: K("settings-save"),
          text: T("work.product.save"),
          size: "small",
          variant: "contrast",
          loading: productSaving,
          onPress: view.Handler(saveProductSettings),
        }),
        box({ grow: 1 }),
        button({
          key: K("settings-delete"),
          icon: "trash",
          text: T("work.product.delete"),
          size: "small",
          variant: "ghost",
          loading: productDeleting,
          onPress: view.Handler(deleteProduct),
        }),
      ]),
    );

    return col({ key: K("settings"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
  }

  /* ---------- items tab ---------- */

  function itemsTabChildren(view: View): (UiNode | null)[] {
    const children: (UiNode | null)[] = [toolbar(view)];
    if (selectedProduct()) {
      if (runError !== "") children.push(errorBanner(view, runError));
      if (preflight) children.push(preflightPanel(view, preflight));
      if (run) children.push(runDrawer(view, run));
    }
    if (actionError !== "") children.push(errorBanner(view, actionError));

    if (loading) {
      children.push(loadingRow(T("work.loading")));
    } else if (error !== "") {
      children.push(errorBanner(view, T("work.error"), T("work.retry"), () => void load()));
      children.push(text(error, { size: 12, color: "text-weaker", wrap: true }));
    } else if (visibleGroups().length === 0 || totalVisible() === 0) {
      const empty = emptyState();
      children.push(emptyStateNode("checklist", empty.title, empty.hint));
    } else if (viewMode === "list") {
      children.push(listView(view));
    } else if (viewMode === "board") {
      children.push(boardView(view));
    } else {
      children.push(graph.render(view));
    }
    return children;
  }

  /* ---------- root ---------- */

  function buildWork(view: View): UiNode {
    const children: (UiNode | null)[] = [];
    if (announced !== "") {
      children.push(text(announced, { size: 1, color: "text-weak", role: "status" }));
    }
    if (!selectedID) {
      children.push(productHead(view));
      if (workTab === "items") children.push(...itemsTabChildren(view));
      else if (workTab === "overview") children.push(buildOverview(view));
      else children.push(buildSettings(view));
    } else {
      children.push(buildDetail(view));
    }
    return col({ key: K("work-root"), w: "full", grow: 1, gap: 10 }, children);
  }

  function render(view: View): UiNode {
    // The product identity rides the version: init.js mutates the product
    // list (create/rename/delete/select) and fires its own signal, so the
    // overlay re-renders and the body sees the new selection.
    const product = selectedProduct();
    const version = `${localeId()}:${listSig.Version()}:${detailSig.Version()}:${uiSig.Version()}:${runSig.Version()}:${execSig.Version()}:${dragSig.Version()}:${graph.version()}:${bundle.productID() ?? ""}:${bundle.products().length}:${product?.name ?? ""}`;
    void version; // tracking guard only; Memo wrap removed — pointer-focus killer (#399)
    return buildWork(view);
  }

  /* ---------- triggers ---------- */

  // Slow poll while the overlay stays on screen: commands and the agent write
  // to the DB outside this surface, so refresh without a user action.
  // task.delay takes SECONDS and re-arms itself.
  function poll(): void {
    task.delay(3, () => {
      if (bundle.isActive() && !loading) void load(true);
      poll();
    });
  }

  function mount(): void {
    // A plan can deep-link its item: the pending link lands whether Work
    // mounts now or is already mounted — the overlay switches screens
    // without remounting, so the guard must not swallow it.
    const pending = bundle.consumePendingWorkItem();
    if (pending) openItem(pending);
    if (mounted) return;
    mounted = true;
    void load();
    void loadModel();
    syncProduct();
    poll();
  }

  return { render, load, syncProduct, requestTab, mount };
}
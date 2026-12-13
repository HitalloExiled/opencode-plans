/**
 * Work — the Products overlay screen: one product's items, overview and
 * settings.
 *
 * Work items span sessions and workspaces because a product does; the session
 * side panel owns plans. The overlay offers Products and Plans (location menu
 * -> Products and location menu -> Plans); a plan is also reached from its
 * item.
 */

import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Schema } from "effect";
import { usePlugin } from "@opencode/plugin/gui";
import type { ServerRef } from "@opencode/plugin/gui";
import {
  SHARED_CSS,
  ScrollNav,
  createScrollNav,
  EmptyState,
  ErrorBanner,
  LoadingRow,
  StatusChip,
  type ChipTone,
} from "opencode-shared/gui";
import {
  PlansRpc,
  WORK_ITEM_TRANSITIONS,
  WORK_STATUS_ORDER,
  type Plan,
  type PlanSummary,
  type PreflightView,
  type Product,
  type ModelRef,
  type RunView,
  type WorkGroup,
  type WorkItemDetail,
  type WorkItemStatus,
} from "./contract";
import { useT } from "./i18n";
import { executionFor, surfaceTarget } from "./execution";
import { errorMessage } from "./errors";
import { filterWorkGroups, type PlanStateFilter } from "../work-filter";
import { isTerminalWorkStatus, pendingDeps } from "../work-graph";
import { planProgressOf } from "../work-progress";
import { planWorkItem } from "./plan-item";
import { openPlanDialog } from "./plan-dialog";
import { openProductDialog } from "./product-dialog";
import { WorkGraph } from "./graph";
import { openWorkItemDialog } from "./work-item-dialog";
import { openWorkItemAiDialog } from "./work-item-ai-dialog";
import { closePlansOverlay, consumePendingWorkItem } from "./overlay-state";
import { openSessionTab } from "./session-open";
import workCss from "./work.scss?inline";

export type WorkViewMode = "list" | "board" | "graph";

/** Lista | Quadro | Grafo. Module state so the overlay can widen with the board/graph. */
const [viewMode, setViewMode] = createSignal<WorkViewMode>("list");
export const workView = viewMode;

/** Itens | Visão geral | Configurações: the product detail, one screen at a time. */
export type WorkTab = "items" | "overview" | "settings";
/** A real tablist: all three screens are tabs; the active one is always visible. */
const WORK_TABS: readonly WorkTab[] = ["items", "overview", "settings"];
/** Each tab's icon — the session-tab design pairs an icon with the label. */
const WORK_TAB_ICON = { items: "checklist", overview: "workspace", settings: "settings-gear" } as const;
const [workTab, setWorkTab] = createSignal<WorkTab>("items");

/** A tab requested programmatically (product creation); the restore effect honors it. */
let requestedTab: WorkTab | null = null;

/** Opens the detail on a tab; the launcher uses it after creating a product. */
export const openWorkTab = (tab: WorkTab): void => {
  requestedTab = tab;
  setWorkTab(tab);
};

/** Tablist keyboard: arrows move and select (automatic activation), Home/End jump. */
const onTabKeyDown = (event: KeyboardEvent, entry: WorkTab): void => {
  const index = WORK_TABS.indexOf(entry);
  let next: number;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % WORK_TABS.length;
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + WORK_TABS.length) % WORK_TABS.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = WORK_TABS.length - 1;
  else return;
  event.preventDefault();
  const tab = WORK_TABS[next]!;
  setWorkTab(tab);
  document.getElementById(`work-tab-${tab}`)?.focus();
};

export const workWideMode = (): boolean => workTab() === "items" && viewMode() !== "list";

/**
 * The board reads left to right as the flow, so Backlog comes first. The List
 * keeps `WORK_STATUS_ORDER` (actionable first); only the columns reorder.
 */
const BOARD_STATUS_ORDER: readonly WorkItemStatus[] = [
  "backlog",
  "ready",
  "doing",
  "blocked",
  "done",
  "dropped",
];

export type WorkTarget = {
  server: ServerRef;
  /** The overlay is always on screen. */
  visible: () => boolean;
};

const WORK_CSS = workCss;

const runTone = (status: string): ChipTone =>
  status === "failed" ? "danger" : status === "done" ? "success" : status === "running" ? "info" : "neutral";

const runItemTone = (status: string): ChipTone =>
  status === "failed" ? "danger" : status === "merged" || status === "done" ? "success" : status === "running" || status === "merging" ? "info" : "neutral";

const mergeTone = (status: string): ChipTone =>
  status === "failed" ? "danger" : status === "merged" ? "success" : status === "merging" ? "info" : "neutral";

const duration = (start?: string, end?: string): string => {
  if (!start) return "";
  const from = Date.parse(start);
  const to = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return "";
  const seconds = Math.round((to - from) / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
};

const statusLabelKey = (status: WorkItemStatus) => `work.status.${status}`;

const planTone = (status: PlanSummary["status"]): ChipTone =>
  status === "active" || status === "running"
    ? "info"
    : status === "done"
      ? "success"
      : status === "superseded"
        ? "warning"
        : "neutral";

const statusTone = (status: WorkItemStatus): ChipTone =>
  status === "doing" ? "info" : status === "ready" || status === "done" ? "success" : status === "blocked" ? "danger" : "neutral";

export function WorkBody(props: {
  target: () => WorkTarget;
  /** The single product this surface works on. */
  productID: string | undefined;
  products: Product[];
  onSelectProduct: (id: string) => void;
  onProductChanged: (product: Product) => void;
  /** The product was deleted from the Configurações tab. */
  onProductDeleted: (id: string) => void;
}) {
  const ctx = usePlugin();
  const t = useT();
  const [groups, setGroups] = createSignal<WorkGroup[]>([]);
  const [activePlans, setActivePlans] = createSignal<Plan[]>([]);
  const [executingIDs, setExecutingIDs] = createSignal<string[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [reload, setReload] = createSignal(0);

  const [selectedID, setSelectedID] = createSignal<string | undefined>(undefined);
  const [detail, setDetail] = createSignal<WorkItemDetail | null>(null);
  const [fullPlan, setFullPlan] = createSignal<Plan | null>(null);
  const [runningPlan, setRunningPlan] = createSignal(false);
  const [detailLoading, setDetailLoading] = createSignal(false);
  const [detailError, setDetailError] = createSignal<string | null>(null);
  const [detailReload, setDetailReload] = createSignal(0);
  const [editing, setEditing] = createSignal(false);
  const [editTitle, setEditTitle] = createSignal("");
  const [editBody, setEditBody] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [statusSaving, setStatusSaving] = createSignal(false);
  /** Last drop/move/status result, announced to screen readers. */
  const [announced, setAnnounced] = createSignal("");
  const [depSaving, setDepSaving] = createSignal(false);
  const [parentSaving, setParentSaving] = createSignal(false);
  const [planning, setPlanning] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [agentOnly, setAgentOnly] = createSignal(false);
  const [showDropped, setShowDropped] = createSignal(false);
  // Plan-state filter: plannable (no active plan) and executable (with one) are
  // complementary, so a single signal keeps them mutually exclusive; clicking
  // the active chip returns to "all".
  const [planState, setPlanState] = createSignal<PlanStateFilter>("all");
  const togglePlanState = (state: PlanStateFilter) =>
    setPlanState((current) => (current === state ? "all" : state));
  const [placing, setPlacing] = createSignal(false);
  const [run, setRun] = createSignal<RunView | null>(null);
  const [preflight, setPreflight] = createSignal<PreflightView | null>(null);
  const [preflightBusy, setPreflightBusy] = createSignal(false);
  const [runBusy, setRunBusy] = createSignal(false);
  /** The run drawer starts expanded; a new or active run auto-expands it. */
  const [runCollapsed, setRunCollapsed] = createSignal(false);
  let lastRunId: string | undefined;
  createEffect(() => {
    const id = run()?.id;
    if (id !== undefined && id !== lastRunId) {
      lastRunId = id;
      setRunCollapsed(false);
    }
  });
  const [runError, setRunError] = createSignal<string | null>(null);
  const [baseInput, setBaseInput] = createSignal("");
  const [parallelInput, setParallelInput] = createSignal("2");
  const [verifyInput, setVerifyInput] = createSignal("");
  const [dropColumn, setDropColumn] = createSignal<WorkItemStatus | null>(null);
  const [dropIndex, setDropIndex] = createSignal(-1);

  // A generation counter drops the result of a request whose target changed.
  let generation = 0;

  createEffect(() => {
    const target = props.target();
    void reload();
    const current = ++generation;
    setLoading(true);
    setError(null);

    void Promise.all([
      target.server.client.rpc(PlansRpc).listWorkItems({ scope: "all" }),
      target.server.client.rpc(PlansRpc).list({ scope: "all", status: "active" }),
      target.server.client.rpc(PlansRpc).executing({}),
    ])
      .then(([itemGroups, plans, executing]) => {
        if (current !== generation) return;
        setGroups(itemGroups as WorkGroup[]);
        setActivePlans(plans as Plan[]);
        setExecutingIDs(executing as string[]);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (current !== generation) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
  });

  // Commands and the agent write outside this component; re-read on the shared
  // change event instead of waiting for a remount.
  createEffect(() => {
    const off = props.target().server.client.rpc(PlansRpc).events.on("changed", () => {
      setReload((n) => n + 1);
    });
    onCleanup(off);
  });

  let detailGeneration = 0;
  createEffect(() => {
    const id = selectedID();
    void detailReload();
    const target = props.target();
    if (!id) {
      setDetail(null);
      setFullPlan(null);
      setDetailLoading(false);
      return;
    }
    const current = ++detailGeneration;
    setDetailLoading(true);
    setDetailError(null);
    void target.server.client
      .rpc(PlansRpc)
      .getWorkItem({ id })
      .then((value) => {
        if (current !== detailGeneration) return;
        const next = value as WorkItemDetail | null;
        setDetail(next);
        setDetailLoading(false);
        const summary = next?.plan;
        if (!summary) {
          setFullPlan(null);
          return;
        }
        // The summary is enough for display; executing needs the full plan.
        void target.server.client
          .rpc(PlansRpc)
          .get(summary.id)
          .then((plan) => {
            if (current !== detailGeneration) return;
            setFullPlan(plan as Plan | null);
          })
          .catch(() => {
            if (current !== detailGeneration) return;
            setFullPlan(null);
          });
      })
      .catch((cause: unknown) => {
        if (current !== detailGeneration) return;
        setDetailError(errorMessage(cause));
        setDetailLoading(false);
      });
  });

  const selectedProduct = createMemo(() =>
    props.products.find((product) => product.id === props.productID),
  );

  /** Run settings and monitor are per selected project. */
  createEffect(() => {
    const product = selectedProduct();
    void reload();
    if (!product) {
      setRun(null);
      return;
    }
    void props.target()
      .server.client.rpc(PlansRpc)
      .runActive({ productID: product.id })
      .then((value) => setRun(value as RunView | null))
      .catch(() => setRun(null));
  });

  /** Run state per item, for the cards. */
  const runItems = createMemo(() => {
    const map = new Map<string, string>();
    for (const entry of run()?.items ?? []) map.set(entry.itemID, entry.status);
    return map;
  });

  // Blockers travel as data (code + args); the copy lives in i18n so both
  // locales render the same preflight.
  const blockerText = (blocker: { code: string; args?: readonly string[] }): string =>
    t(`work.run.blocker.${blocker.code}`, ...(blocker.args ?? []));

  const directoryOf = (product: Product): string =>
    product.repos.find((repo) => repo.primary)?.directory ?? product.repos[0]?.directory ?? "";

  const openSession = (id: string) => {
    openSessionTab(ctx, id, props.target().server.id);
  };

  const loadRun = (productID: string) => {
    void props.target()
      .server.client.rpc(PlansRpc)
      .runActive({ productID })
      .then((value) => setRun(value as RunView | null))
      .catch(() => undefined);
  };

  const openPreflight = () => {
    const product = selectedProduct();
    if (!product) return;
    setPreflightBusy(true);
    setRunError(null);
    setPreflight(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .runPreflight({ productID: product.id, directory: directoryOf(product) })
      .then((value) => setPreflight(value as PreflightView))
      .catch((cause: unknown) => setRunError(errorMessage(cause)))
      .finally(() => setPreflightBusy(false));
  };

  const startRun = () => {
    const product = selectedProduct();
    if (!product) return;
    setRunBusy(true);
    setRunError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .runStart({ productID: product.id, directory: directoryOf(product) })
      .then((result) => {
        if (!result.ok) {
          // A preflight failure keeps its structured blockers: show them in the
          // same panel instead of a joined string.
          if (result.blockers && result.blockers.length > 0) {
            setPreflight({ ok: false, blockers: result.blockers, items: [] } as PreflightView);
            return;
          }
          setRunError(result.error ?? t("work.run.startError"));
          return;
        }
        setPreflight(null);
        if (result.runID) {
          void props.target()
            .server.client.rpc(PlansRpc)
            .runGet({ runID: result.runID })
            .then((value) => setRun(value as RunView | null));
        }
        ctx.toast.show({ title: t("work.run.started"), variant: "success" });
      })
      .catch((cause: unknown) => setRunError(errorMessage(cause)))
      .finally(() => setRunBusy(false));
  };

  const cancelRun = (runID: string) => {
    const product = selectedProduct();
    if (!product || runBusy()) return;
    setRunBusy(true);
    setRunError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .runCancel({ runID })
      .then((result) => {
        if (!result.ok) {
          setRunError(result.error ?? t("work.run.cancelError"));
          return;
        }
        loadRun(product.id);
      })
      .catch((cause: unknown) => setRunError(errorMessage(cause)))
      .finally(() => setRunBusy(false));
  };

  const resumeRun = (runID: string) => {
    const product = selectedProduct();
    if (!product || runBusy()) return;
    setRunBusy(true);
    setRunError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .runResume({ runID })
      .then((result) => {
        if (!result.ok) {
          setRunError(result.error ?? t("work.run.resumeError"));
          return;
        }
        loadRun(product.id);
      })
      .catch((cause: unknown) => setRunError(errorMessage(cause)))
      .finally(() => setRunBusy(false));
  };

  const retryRun = (runID: string, itemID: string) => {
    if (runBusy()) return;
    setRunBusy(true);
    setRunError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .runRetry({ runID, itemID })
      .then((result) => {
        if (!result.ok) {
          setRunError(result.error ?? t("work.run.retryError"));
          return;
        }
        void props.target()
          .server.client.rpc(PlansRpc)
          .runGet({ runID })
          .then((value) => setRun(value as RunView | null));
      })
      .catch((cause: unknown) => setRunError(errorMessage(cause)))
      .finally(() => setRunBusy(false));
  };

  /** The active plan of each item, for the card progress. */
  const plansByItem = createMemo(() => {
    const map = new Map<string, Plan>();
    for (const plan of activePlans()) {
      if (plan.workItemID && !map.has(plan.workItemID)) map.set(plan.workItemID, plan);
    }
    return map;
  });

  const productGroups = createMemo(() => {
    const id = props.productID;
    return id ? groups().filter((group) => group.product.id === id) : [];
  });

  /** Product summary chips: item counts per status, independent of view filters. */
  const statusCounts = createMemo(() => {
    const counts = new Map<WorkItemStatus, number>();
    for (const group of productGroups()) {
      for (const item of group.items) {
        counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
      }
    }
    return counts;
  });

  const visibleGroups = createMemo(() =>
    filterWorkGroups(
      productGroups(),
      { agentOnly: agentOnly(), showDropped: showDropped(), planState: planState() },
      (id) => plansByItem().has(id),
    ),
  );
  const total = createMemo(() => visibleGroups().reduce((sum, group) => sum + group.items.length, 0));
  const hasAgentItems = createMemo(() =>
    productGroups().some((group) => group.items.some((item) => item.origin === "agent")),
  );
  const hasDropped = createMemo(() =>
    productGroups().some((group) => group.items.some((item) => item.status === "dropped")),
  );

  const nav = createScrollNav({
    hasMore: () => false,
    loadingMore: () => false,
    loadMore: () => undefined,
    visible: () => props.target().visible(),
    items: total,
  });

  const sectionsFor = (group: WorkGroup) =>
    WORK_STATUS_ORDER.map((status) => ({
      status,
      items: group.items.filter((item) => item.status === status),
    })).filter((section) => section.items.length > 0);

  /** Dropped joins the board only when its filter is on. */
  const boardStatuses = createMemo(() =>
    showDropped() ? [...BOARD_STATUS_ORDER] : BOARD_STATUS_ORDER.filter((status) => status !== "dropped"),
  );

  const boardColumns = createMemo(() => {
    const groups = visibleGroups();
    return boardStatuses().map((status) => ({
      status,
      items: groups.flatMap((group) =>
        group.items
          .filter((item) => item.status === status)
          .map((item) => ({ item })),
      ),
    }));
  });

  /** Drag and the accessible menu both land here: status plus exact index. */
  const place = (id: string, status: WorkItemStatus, position: number) => {
    if (placing()) return;
    setPlacing(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .placeWorkItem({ id, status, position })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.move.error"));
          return;
        }
        const item = groups().flatMap((group) => group.items).find((entry) => entry.id === id);
        setAnnounced(t("work.itemMoved", item?.title ?? id, t(`work.status.${status}`)));
        setReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => {
        setPlacing(false);
        setDropColumn(null);
        setDropIndex(-1);
      });
  };

  const drop = (event: DragEvent, status: WorkItemStatus, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    const id = event.dataTransfer?.getData("text/plain") ?? "";
    if (!id) return;
    place(id, status, index);
  };

  const empty = () => {
    if (!props.productID) {
      return { title: t("work.product.selectTitle"), hint: t("work.product.selectHint") };
    }
    if (agentOnly()) {
      return { title: t("work.empty.agent.title"), hint: t("work.empty.agent.hint") };
    }
    return { title: t("work.product.empty.title"), hint: t("work.product.empty.hint") };
  };

  const openItem = (id: string) => {
    setActionError(null);
    setEditing(false);
    setSelectedID(id);
  };

  // A plan can deep-link its item: Work opens the detail as soon as it mounts.
  createEffect(() => {
    const pending = consumePendingWorkItem();
    if (pending) openItem(pending);
  });

  // U7: opening a detail moves focus to its title, so the screen reader
  // lands on what changed instead of the card that was clicked.
  let detailTitleRef: HTMLHeadingElement | undefined;
  let focusedItemId: string | undefined;
  createEffect(() => {
    const current = detail();
    if (!current) {
      focusedItemId = undefined;
      return;
    }
    const id = current.item.id;
    if (id === focusedItemId) return;
    focusedItemId = id;
    queueMicrotask(() => detailTitleRef?.focus());
  });

  const closeDetail = () => {
    setSelectedID(undefined);
    setEditing(false);
    setDetail(null);
    setActionError(null);
  };

  const startEdit = () => {
    const current = detail();
    if (!current) return;
    setEditTitle(current.item.title);
    setEditBody(current.item.body);
    setActionError(null);
    setEditing(true);
  };

  const openAiEdit = (current: WorkItemDetail) => {
    openWorkItemAiDialog({
      ctx,
      server: props.target().server,
      product: current.product,
      map: current.map,
      item: current.item,
      action: "edit",
    });
  };

  const saveEdit = () => {
    const id = selectedID();
    if (!id) return;
    const title = editTitle().trim();
    if (!title) return;
    setSaving(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .saveWorkItem({ id, title, body: editBody() })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.save.error"));
          return;
        }
        setEditing(false);
        setDetailReload((n) => n + 1);
        setReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setSaving(false));
  };

  const copyItemID = async (id: string) => {
    try {
      await ctx.system.copy(id);
      ctx.toast.show({ title: t("toast.itemIdCopied"), variant: "success" });
    } catch (cause) {
      ctx.toast.show({
        title: t("toast.itemIdCopyError"),
        description: errorMessage(cause),
        variant: "error",
      });
    }
  };

  const deleteItem = async (item: { id: string; title: string }) => {
    if (deleting()) return;
    const confirmed = await ctx.dialogs.confirm({
      title: t("work.item.deleteTitle"),
      description: t("work.item.deleteMessage", item.title),
      confirm: t("work.item.deleteConfirm"),
      cancel: t("cancel"),
      danger: true,
    });
    if (!confirmed) return;
    setDeleting(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .deleteWorkItem({ id: item.id })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.item.deleteError"));
          return;
        }
        closeDetail();
        setReload((n) => n + 1);
        ctx.toast.show({ title: t("work.item.deleted"), variant: "success" });
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setDeleting(false));
  };

  const openNewItem = () => {
    const product = selectedProduct();
    if (!product) return;
    openWorkItemDialog({
      ctx,
      server: props.target().server,
      product,
      onCreated: () => setReload((n) => n + 1),
    });
  };

  const openAiNew = () => {
    const product = selectedProduct();
    if (!product) return;
    const group = groups().find((entry) => entry.product.id === product.id);
    const map = group?.items.map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      blockedBy: item.blockedBy,
    })) ?? [];
    openWorkItemAiDialog({
      ctx,
      server: props.target().server,
      product,
      map,
      action: "create",
    });
  };

  /** Creation lives in the list too; from the detail it selects the new product. */
  const createProduct = () => {
    openProductDialog({
      ctx,
      server: props.target().server,
      onCreated: (product) => {
        props.onProductChanged(product);
        props.onSelectProduct(product.id);
        // The name is all we have: Configurações is where the rest is set up.
        openWorkTab("settings");
      },
    });
  };

  const saveProduct = (patch: { name?: string; overview?: string | null }) => {
    const product = selectedProduct();
    if (!product) return Promise.reject(new Error(t("work.product.select")));
    return props.target()
      .server.client.rpc(PlansRpc)
      .updateProduct({ id: product.id, ...patch })
      .then((result) => {
        if (!result.ok || !result.product) {
          throw new Error(result.error ?? t("work.product.error"));
        }
        props.onProductChanged(result.product);
      });
  };

  /** Inline overview editing: draft, saving, and the focus targets. */
  const [overviewEditing, setOverviewEditing] = createSignal(false);
  const [overviewDraft, setOverviewDraft] = createSignal("");
  const [overviewSaving, setOverviewSaving] = createSignal(false);
  let overviewTextarea: HTMLTextAreaElement | undefined;
  let overviewActions: HTMLDivElement | undefined;

  const startOverviewEdit = () => {
    setOverviewDraft(selectedProduct()?.overview ?? "");
    setOverviewEditing(true);
  };

  const closeOverviewEditor = () => {
    queueMicrotask(() => {
      const button = overviewActions?.querySelector("button");
      if (button?.isConnected) button.focus();
    });
  };

  const cancelOverviewEdit = () => {
    setOverviewEditing(false);
    closeOverviewEditor();
  };

  const saveOverview = () => {
    if (overviewSaving()) return;
    setOverviewSaving(true);
    void saveProduct({ overview: overviewDraft().trim() || null })
      .then(() => {
        setOverviewEditing(false);
        ctx.toast.show({ title: t("work.overview.saved"), variant: "success" });
        closeOverviewEditor();
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setOverviewSaving(false));
  };

  // Focus the editor when it opens.
  createEffect(() => {
    if (overviewEditing()) overviewTextarea?.focus();
  });

  // Action errors are per-screen context; switching tabs discards a stale one.
  createEffect(() => {
    workTab();
    setActionError(null);
  });

  const [productName, setProductName] = createSignal("");
  const [productOverview, setProductOverview] = createSignal("");
  const [productSaving, setProductSaving] = createSignal(false);
  const [productDeleting, setProductDeleting] = createSignal(false);

  // Drafts follow the selected product; a save rewrites them. Switching
  // products also closes the inline overview editor with its draft.
  createEffect(() => {
    const product = selectedProduct();
    setProductName(product?.name ?? "");
    setProductOverview(product?.overview ?? "");
    setBaseInput(product?.baseBranch ?? "main");
    setParallelInput(String(product?.maxParallel ?? 2));
    setVerifyInput(product?.verifyCommand ?? "");
    setOverviewEditing(false);
    setOverviewDraft("");
  });

  /** Per-product tab memory: reopening the overlay returns to the product's last tab. */
  const tabStore = createMemo(() =>
    ctx.storage.store(`work:tab:${props.target().server.id}:${props.productID ?? "none"}`, {
      schema: Schema.Struct({
        tab: Schema.Union([
          Schema.Literal("items"),
          Schema.Literal("overview"),
          Schema.Literal("settings"),
        ]),
      }),
      initial: { tab: "items" as WorkTab },
    }),
  );

  // The saved tab opens with the product; a programmatic request (product
  // creation) wins over the stored one.
  createEffect(() => {
    const id = props.productID;
    const requested = requestedTab;
    if (requested !== null) {
      requestedTab = null;
      setWorkTab(requested);
      return;
    }
    const saved = tabStore().value?.tab;
    if (saved) setWorkTab(saved);
  });

  // The tab the user picks is remembered for the product.
  createEffect(() => {
    const tab = workTab();
    if (!props.productID || requestedTab !== null) return;
    tabStore().set({ tab });
  });

  /** The pinned model (global); null means "last used model". */
  const [modelInput, setModelInput] = createSignal<ModelRef | null>(null);
  createEffect(() => {
    const target = props.target();
    void target.server.client.rpc(PlansRpc).modelDefault({})
      .then((result) => {
        if (!result.ok) return;
        setModelInput(result.model ?? null);
      })
      .catch(() => {});
  });
  const modelLabel = createMemo(() => {
    const model = modelInput();
    if (!model) return t("work.model.lastUsed");
    const models = props.target().server.data.location.model.list() ?? [];
    return models.find((m) => m.id === model.id)?.name ?? model.id;
  });

  /** Opens the app's searchable model picker (a dialog, not a full-screen menu) and pins the choice. */
  const pickModel = async () => {
    const models = props.target().server.data.location.model.list() ?? [];
    const picked = await ctx.dialogs.select<string>({
      title: t("work.model.label"),
      placeholder: t("work.model.searchPlaceholder"),
      current: modelInput()?.id ?? "",
      options: [
        ...models.map((m) => ({ title: m.name, value: m.id })),
        { title: t("work.model.lastUsed"), value: "" },
      ],
    });
    if (picked === undefined) return;
    if (picked === "") {
      setModelInput(null);
      return;
    }
    const model = models.find((m) => m.id === picked);
    if (model) setModelInput({ id: model.id, providerID: model.providerID });
  };

  /** Unsaved drafts: the Configurações tab shows a dot while any field differs from the product. */
  const settingsDirty = createMemo(() => {
    const product = selectedProduct();
    if (!product) return false;
    return (
      productName() !== product.name ||
      productOverview() !== (product.overview ?? "") ||
      baseInput() !== (product.baseBranch ?? "main") ||
      parallelInput() !== String(product.maxParallel ?? 2) ||
      verifyInput() !== (product.verifyCommand ?? "")
    );
  });

  /** The stepper reads the draft as a number; an invalid draft falls back to the stored value. */
  const parallelStep = createMemo(() => {
    const parsed = Number(parallelInput());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 8) return parsed;
    return selectedProduct()?.maxParallel ?? 2;
  });

  /** Discard the Configurações drafts: every field returns to the stored product. */
  const discardSettings = () => {
    const product = selectedProduct();
    if (!product) return;
    setProductName(product.name);
    setProductOverview(product.overview ?? "");
    setBaseInput(product.baseBranch ?? "main");
    setParallelInput(String(product.maxParallel ?? 2));
    setVerifyInput(product.verifyCommand ?? "");
    setActionError(null);
  };

  /** One save for the whole tab: product fields, then the run settings. */
  const saveProductSettings = () => {
    if (productSaving()) return;
    const name = productName().trim();
    const product = selectedProduct();
    if (!product || !name) return;
    const parsedParallel = Number(parallelInput());
    if (!Number.isInteger(parsedParallel) || parsedParallel < 1 || parsedParallel > 8) {
      setActionError(t("work.run.parallelInvalid"));
      return;
    }
    setProductSaving(true);
    setActionError(null);
    void saveProduct({
      name,
      overview: productOverview().trim() || null,
    })
      .then(() =>
        props.target()
          .server.client.rpc(PlansRpc)
          .runSettings({
            productID: product.id,
            baseBranch: baseInput().trim() || null,
            maxParallel: parsedParallel,
            verifyCommand: verifyInput().trim() || null,
          })
          .then((result) => {
            if (!result.ok) throw new Error(result.error ?? t("work.run.settingsError"));
            if (result.product) props.onProductChanged(result.product);
          })
          .then(() =>
            props.target()
              .server.client.rpc(PlansRpc)
              .modelDefault({ model: modelInput() ?? null })
              .then((result) => {
                if (!result.ok) throw new Error(result.error ?? t("work.model.error"));
                ctx.toast.show({ title: t("work.run.settingsSaved"), variant: "success" });
              }),
          ),
      )
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setProductSaving(false));
  };

  const deleteProduct = () => {
    const product = selectedProduct();
    if (!product || productDeleting()) return;
    const items = groups().find((group) => group.product.id === product.id)?.items.length ?? 0;
    void ctx.dialogs
      .confirm({
        title: t("work.product.deleteTitle"),
        description: t("work.product.deleteMessage", product.name, items),
        confirm: t("work.product.deleteConfirm"),
        cancel: t("cancel"),
        danger: true,
      })
      .then((confirmed) => {
        if (!confirmed) return;
        setProductDeleting(true);
        return props.target()
          .server.client.rpc(PlansRpc)
          .deleteProduct({ id: product.id })
          .then((result) => {
            if (!result.ok) {
              setActionError(result.error ?? t("work.product.deleteError"));
              return;
            }
            ctx.toast.show({ title: t("work.product.deleted"), variant: "success" });
            props.onProductDeleted(product.id);
          })
          .catch((cause: unknown) => setActionError(errorMessage(cause)))
          .finally(() => setProductDeleting(false));
      });
  };

  const depCandidates = createMemo(() => {
    const current = detail();
    if (!current) return [];
    const group = groups().find((entry) => entry.product.id === current.item.productID);
    if (!group) return [];
    const existing = new Set(current.blockedBy.map((item) => item.id));
    return group.items.filter((item) => item.id !== current.item.id && !existing.has(item.id));
  });

  const addDep = (blocksID: string) => {
    const id = selectedID();
    if (!id || depSaving()) return;
    setDepSaving(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .addWorkItemDep({ itemID: id, blocksID })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.deps.error"));
          return;
        }
        setDetailReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setDepSaving(false));
  };

  const removeDep = (blocksID: string) => {
    const id = selectedID();
    if (!id || depSaving()) return;
    setDepSaving(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .removeWorkItemDep({ itemID: id, blocksID })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.deps.error"));
          return;
        }
        setDetailReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setDepSaving(false));
  };

  /** Only an active plan is executable; a done one needs a replan first. */
  const activePlan = (): Plan | undefined => {
    const plan = fullPlan();
    return plan && (plan.status === "active" || plan.status === "running") ? plan : undefined;
  };

  // Executing from the global surface targets the session the user is in now;
  // `runPlan` moves the plan into it when it came from another one (the
  // contingency for a cross-session execute). No current session → the plan's own.
  const execution = (plan: Plan) =>
    executionFor(ctx, surfaceTarget(ctx, props.target().server, plan));

  // An execution row is open while the run is in flight and closes when the
  // session idles; the session status keeps a crashed row from showing forever.
  const isExecuting = (plan: Plan): boolean => {
    if (execution(plan).isExecuting(plan)) return true;
    if (plan.status === "running") return true;
    return (
      executingIDs().includes(plan.id) &&
      props.target().server.data.session.status(plan.sessionID) === "running"
    );
  };

  const executingItem = (itemID: string): boolean => {
    const plan = plansByItem().get(itemID);
    return plan ? isExecuting(plan) : false;
  };

  const runDisabled = (plan: Plan): boolean =>
    runningPlan() || (!isExecuting(plan) && (plan.steps.length === 0 || execution(plan).busy()));

  const toggleRun = async (plan: Plan) => {
    if (runningPlan()) return;
    setRunningPlan(true);
    setActionError(null);
    try {
      if (isExecuting(plan)) await execution(plan).pause(plan, t);
      else await execution(plan).execute(plan, t);
    } finally {
      setRunningPlan(false);
      setReload((n) => n + 1);
    }
  };

  /** With a plan it reopens the plan's session; without one, it asks where. */
  const startPlanning = (current: WorkItemDetail) => {
    if (planning()) return;
    setActionError(null);
    if (current.plan) {
      setPlanning(true);
      void planWorkItem({ ctx, target: props.target(), detail: current, t })
        .then(() => closePlansOverlay())
        .catch((cause: unknown) => setActionError(errorMessage(cause)))
        .finally(() => setPlanning(false));
      return;
    }
    openPlanDialog({
      ctx,
      server: props.target().server,
      detail: current,
      onPlanned: () => {
        closePlansOverlay();
        setReload((n) => n + 1);
        setDetailReload((n) => n + 1);
      },
    });
  };

  const planDetail = (current: WorkItemDetail) => startPlanning(current);

  const planFromCard = (id: string) => {
    if (planning()) return;
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .getWorkItem({ id })
      .then((current) => {
        if (!current) throw new Error(t("work.plan.error"));
        startPlanning(current as WorkItemDetail);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)));
  };

  /**
   * The card action shared by the three views: plan the item when it has no
   * active plan, execute that plan when it does.
   */
  const cardAction = (id: string) => {
    const summary = plansByItem().get(id);
    if (!summary) {
      planFromCard(id);
      return;
    }
    void props.target()
      .server.client.rpc(PlansRpc)
      .get(summary.id)
      .then((plan) => {
        if (plan) void toggleRun(plan as Plan);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)));
  };

  const openPlan = (plan: PlanSummary) => {
    openSessionTab(ctx, plan.sessionID, props.target().server.id);
  };

  const parentCandidates = createMemo(() => {
    const current = detail();
    if (!current || current.children.length > 0) return [];
    const group = groups().find((entry) => entry.product.id === current.item.productID);
    if (!group) return [];
    return group.items.filter(
      (item) => item.id !== current.item.id && item.parentID === undefined && item.id !== current.parent?.id,
    );
  });

  const setParent = (parentID: string | null) => {
    const id = selectedID();
    if (!id || parentSaving()) return;
    setParentSaving(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .setWorkItemParent({ id, parentID })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.hier.error"));
          return;
        }
        setDetailReload((n) => n + 1);
        setReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setParentSaving(false));
  };

  const changeStatus = async (status: WorkItemStatus) => {
    const id = selectedID();
    if (!id || statusSaving()) return;

    if (status === "dropped") {
      const current = detail();
      const confirmed = await ctx.dialogs.confirm({
        title: t("work.drop.title"),
        description: t("work.drop.message", current?.item.title ?? ""),
        confirm: t("work.drop.confirm"),
        cancel: t("cancel"),
        danger: true,
      });
      if (!confirmed) return;
    }

    setStatusSaving(true);
    setActionError(null);
    void props.target()
      .server.client.rpc(PlansRpc)
      .setWorkItemStatus({ id, status })
      .then((result) => {
        if (!result.ok) {
          setActionError(result.error ?? t("work.status.error"));
          return;
        }
        setAnnounced(t("work.statusChanged", t(`work.status.${status}`)));
        setDetailReload((n) => n + 1);
        setReload((n) => n + 1);
      })
      .catch((cause: unknown) => setActionError(errorMessage(cause)))
      .finally(() => setStatusSaving(false));
  };

  return (
    <>
      <style>{SHARED_CSS + WORK_CSS}</style>
      <div class="work">
        <div class="work-sr-only" role="status" aria-live="polite">{announced()}</div>
        <Show when={!selectedID()}>
          <div class="work-product-head">
            <Show when={props.products.length > 0}>
              <ctx.ui.Menu
                trigger="button"
                icon="workspace"
                label={selectedProduct()?.name ?? t("work.product.select")}
                items={props.products.map((product) => ({
                  label: product.name,
                  onSelect: () => props.onSelectProduct(product.id),
                }))}
              />
            </Show>
            <ctx.ui.Button size="small" variant="ghost" icon="plus" onClick={createProduct}>
              {t("work.product.new")}
            </ctx.ui.Button>
            <div class="work-bar-gap" />
            <div class="work-tabs" role="tablist" aria-label={t("work.tab.label")}>
              <For each={WORK_TABS}>
                {(entry) => (
                  <button
                    type="button"
                    role="tab"
                    id={`work-tab-${entry}`}
                    class="work-tab"
                    classList={{ "is-active": workTab() === entry }}
                    aria-selected={workTab() === entry}
                    aria-controls={`work-panel-${entry}`}
                    tabIndex={workTab() === entry ? 0 : -1}
                    onClick={() => setWorkTab(entry)}
                    onKeyDown={(event) => onTabKeyDown(event, entry)}
                  >
                    <ctx.ui.Icon name={WORK_TAB_ICON[entry]} size="normal" />
                    {t(`work.tab.${entry}`)}
                    <Show when={entry === "settings" && settingsDirty()}>
                      <span class="work-tab-dot" aria-hidden="true" />
                      <span class="work-sr-only">{t("work.tab.unsaved")}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </div>

            <div id="work-panel-items" role="tabpanel" aria-labelledby="work-tab-items" class="work-panel" classList={{ "is-hidden": workTab() !== "items" }}>
            <Show when={workTab() === "items"}>
              <div class="work-toolbar">
                <div class="work-view-switch" role="group" aria-label={t("work.view.label")}>
                  <button
                    type="button"
                    class="work-view-toggle"
                    classList={{ "is-active": viewMode() === "list" }}
                    aria-pressed={viewMode() === "list"}
                    onClick={() => setViewMode("list")}
                  >
                    <ctx.ui.Icon name="checklist" />
                    {t("work.view.list")}
                  </button>
                  <button
                    type="button"
                    class="work-view-toggle"
                    classList={{ "is-active": viewMode() === "board" }}
                    aria-pressed={viewMode() === "board"}
                    onClick={() => setViewMode("board")}
                  >
                    <ctx.ui.Icon name="workspace" />
                    {t("work.view.board")}
                  </button>
                  <button
                    type="button"
                    class="work-view-toggle"
                    classList={{ "is-active": viewMode() === "graph" }}
                    aria-pressed={viewMode() === "graph"}
                    onClick={() => setViewMode("graph")}
                  >
                    <ctx.ui.Icon name="branch" />
                    {t("work.view.graph")}
                  </button>
                </div>
                <Show when={hasAgentItems()}>
                  <ctx.ui.Button
                    size="small"
                    variant={agentOnly() ? "neutral" : "ghost"}
                    icon="review"
                    onClick={() => setAgentOnly((value) => !value)}
                  >
                    {t("work.filter.agent")}
                  </ctx.ui.Button>
                </Show>
                <Show when={hasDropped()}>
                  <ctx.ui.Button
                    size="small"
                    variant={showDropped() ? "neutral" : "ghost"}
                    icon="archive"
                    onClick={() => setShowDropped((value) => !value)}
                  >
                    {t("work.filter.dropped")}
                  </ctx.ui.Button>
                </Show>
                <Show when={viewMode() !== "graph"}>
                  <ctx.ui.Button
                    size="small"
                    variant={planState() === "plannable" ? "neutral" : "ghost"}
                    icon="brain"
                    onClick={() => togglePlanState("plannable")}
                  >
                    {t("work.filter.toPlan")}
                  </ctx.ui.Button>
                  <ctx.ui.Button
                    size="small"
                    variant={planState() === "executable" ? "neutral" : "ghost"}
                    class="work-chip-run"
                    icon="fill-triangle-down"
                    onClick={() => togglePlanState("executable")}
                  >
                    {t("work.filter.toExecute")}
                  </ctx.ui.Button>
                </Show>
                <div class="work-bar-gap" />
                <Show when={selectedProduct()}>
                  <ctx.ui.Button
                    size="small"
                    variant="contrast"
                    class="play-icon"
                    icon="fill-triangle-down"
                    busy={preflightBusy()}
                    onClick={openPreflight}
                  >
                    {t("work.run.button")}
                  </ctx.ui.Button>
                </Show>
                <ctx.ui.Button
                  size="small"
                  variant="neutral"
                  icon="plus"
                  disabled={!selectedProduct()}
                  onClick={openNewItem}
                >
                  {t("work.newItem")}
                </ctx.ui.Button>
                <ctx.ui.Button
                  size="small"
                  variant="neutral"
                  icon="models"
                  disabled={!selectedProduct()}
                  onClick={openAiNew}
                >
                  {t("work.ai.create.button")}
                </ctx.ui.Button>
              </div>
            </Show>

            <Show when={workTab() === "items" && selectedProduct()}>
              <Show when={runError()}>
                <ErrorBanner message={runError()!} />
              </Show>

              <Show when={preflight()}>
                {(view) => (
                  <div class="work-run-panel">
                    <Show
                      when={view().ok}
                      fallback={
                        <div class="work-run-blockers">
                          <For each={view().blockers}>{(blocker) => <div>• {blockerText(blocker)}</div>}</For>
                        </div>
                      }
                    >
                      <div class="work-dep-label">
                        {t("work.run.ready", view().items.length, view().baseRef ?? "", view().maxParallel ?? 0)}
                      </div>
                      <For each={view().items}>
                        {(entry) => (
                          <div class="work-run-row">
                            <span class="work-card-title">{entry.title}</span>
                            <span class="work-dep-label">{entry.planTitle}</span>
                          </div>
                        )}
                      </For>
                      <div class="work-run-actions">
                        <ctx.ui.Button size="small" variant="ghost" onClick={() => setPreflight(null)}>
                          {t("cancel")}
                        </ctx.ui.Button>
                        <ctx.ui.Button size="small" variant="contrast" busy={runBusy()} onClick={startRun}>
                          {t("work.run.start")}
                        </ctx.ui.Button>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>

              <Show when={run()}>
                {(current) => {
                  const merged = current().items.filter((entry) => entry.status === "merged").length;
                  const total = current().items.length;
                  const percent = total === 0 ? 0 : Math.round((merged / total) * 100);
                  return (
                    <div class="work-run-panel work-run-drawer">
                      <div class="work-run-bar">
                        <span class="work-run-status" aria-live="polite">
                          <StatusChip
                            tone={runTone(current().status)}
                            label={t(`run.status.${current().status}`)}
                          />
                          <span
                            class="work-progress"
                            role="progressbar"
                            aria-valuenow={percent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={t("work.run.progress", merged, total)}
                          >
                            <span class="work-progress-done" style={{ width: `${percent}%` }} />
                          </span>
                          <span class="work-dep-label">{t("work.run.progress", merged, total)}</span>
                        </span>
                        <div class="work-bar-gap" />
                        <Show when={current().status === "interrupted"}>
                          <ctx.ui.Button
                            size="small"
                            variant="neutral"
                            class="play-icon"
                            icon="fill-triangle-down"
                            busy={runBusy()}
                            onClick={() => resumeRun(current().id)}
                          >
                            {t("work.run.resume")}
                          </ctx.ui.Button>
                        </Show>
                        <Show when={current().status === "running" || current().status === "interrupted"}>
                          <ctx.ui.Button
                            size="small"
                            variant="ghost"
                            icon="close-small"
                            busy={runBusy()}
                            onClick={() => cancelRun(current().id)}
                          >
                            {t("work.run.cancel")}
                          </ctx.ui.Button>
                        </Show>
                        <Show when={current().mergeSessionID}>
                          {(sessionID) => (
                            <ctx.ui.Button
                              size="small"
                              variant="ghost"
                              icon="arrow-up-right"
                              onClick={() => openSession(sessionID())}
                            >
                              {t("work.run.mergeSession")}
                            </ctx.ui.Button>
                          )}
                        </Show>
                        <ctx.ui.IconButton
                          icon="chevron-down"
                          class={runCollapsed() ? "work-run-toggle is-collapsed" : "work-run-toggle"}
                          label={runCollapsed() ? t("work.run.expand") : t("work.run.collapse")}
                          onClick={() => setRunCollapsed((value) => !value)}
                        />
                      </div>
                      <Show when={!runCollapsed()}>
                        <div class="work-run-body">
                          <Show when={current().error}>
                            <span class="work-run-error">{current().error}</span>
                          </Show>
                          <For each={current().items}>
                            {(entry) => (
                              <div class="work-run-row">
                                <StatusChip
                                  tone={runItemTone(entry.status)}
                                  label={t(`run.item.${entry.status}`)}
                                />
                                <span class="work-card-title">{entry.title}</span>
                                <span class="work-dep-label">{entry.branch ?? ""}</span>
                                <span class="work-dep-label">{duration(entry.startedAt, entry.finishedAt)}</span>
                                <Show when={entry.sessionID}>
                                  {(sessionID) => (
                                    <ctx.ui.IconButton
                                      icon="arrow-up-right"
                                      label={t("work.run.openSession")}
                                      onClick={() => openSession(sessionID())}
                                    />
                                  )}
                                </Show>
                                <Show when={entry.status === "failed" || entry.status === "skipped"}>
                                  <ctx.ui.IconButton
                                    icon="refresh"
                                    label={t("work.run.retry")}
                                    disabled={runBusy()}
                                    onClick={() => retryRun(current().id, entry.itemID)}
                                  />
                                </Show>
                                <Show when={entry.error}>
                                  <span class="work-error-detail">{entry.error}</span>
                                </Show>
                              </div>
                            )}
                          </For>
                          <Show when={current().queue.length > 0}>
                            <div class="work-dep-label">{t("work.run.queue")}</div>
                            <For each={current().queue}>
                              {(entry) => (
                                <div class="work-run-row">
                                  <StatusChip tone={mergeTone(entry.status)} label={t(`run.merge.${entry.status}`)} />
                                  <span class="work-card-title">{entry.title}</span>
                                  <Show when={entry.error}>
                                    <span class="work-error-detail">{entry.error}</span>
                                  </Show>
                                </div>
                              )}
                            </For>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  );
                }}
              </Show>
            </Show>

            <Show when={workTab() === "items" && actionError()}>
              <ErrorBanner message={actionError()!} />
            </Show>

            <Show when={workTab() === "items" && loading()}>
              <LoadingRow label={t("work.loading")} />
            </Show>

            <Show when={workTab() === "items" && !loading() && error()}>
              <ErrorBanner message={t("work.error")} retryLabel={t("work.retry")} onRetry={() => setReload((n) => n + 1)} />
              <div class="work-error-detail">{error()}</div>
            </Show>

            <Show when={workTab() === "items" && !loading() && !error()}>
              <Show
                when={visibleGroups().length > 0 && total() > 0}
                fallback={<EmptyState icon="checklist" title={empty().title} hint={empty().hint} />}
              >
                <div class="work-body" classList={{ "is-hidden": viewMode() !== "list" }}>
                  <div
                    class="work-scroll os-scroll"
                    ref={nav.ref}
                    onKeyDown={nav.onKeyDown}
                    tabIndex={nav.scrollable() ? 0 : undefined}
                    role="region"
                    aria-label={t("work.region")}
                  >
                    <For each={visibleGroups()}>
                      {(group) => (
                        <div class="work-product">
                          <For each={sectionsFor(group)}>
                            {(section) => (
                              <div class="work-section">
                                <h4 class="work-section-head">
                                  <span class={`work-dot is-${section.status}`} />
                                  {t(statusLabelKey(section.status))}
                                  <span class="work-section-count">{section.items.length}</span>
                                </h4>
                                <For each={section.items}>
                                  {(item) => {
                                    const hasPlan = plansByItem().get(item.id);
                                    const pending = pendingDeps(item);
                                    const actionBlocked = pending.length > 0;
                                    const action = (
                                      <ctx.ui.IconButton
                                        class={hasPlan ? "play-icon" : undefined}
                                        icon={hasPlan ? "fill-triangle-down" : "brain"}
                                        label={t(hasPlan ? "work.card.execute" : "work.card.plan")}
                                        disabled={planning() || actionBlocked}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          cardAction(item.id);
                                        }}
                                      />
                                    );
                                    return (
                                      <div
                                        class="work-card"
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => openItem(item.id)}
                                        onKeyDown={(event) => {
                                          if (event.target !== event.currentTarget) return;
                                          if (event.key === "Enter" || event.key === " ") {
                                            event.preventDefault();
                                            openItem(item.id);
                                          }
                                        }}
                                      >
                                      <div class="work-card-head">
                                        <span class="work-card-title">{item.title}</span>
                                        <Show when={item.origin === "agent"}>
                                          <StatusChip label={t("work.agent")} tone="info" />
                                        </Show>
                                        <Show when={runItems().get(item.id)}>
                                          {(status) => (
                                            <span class="work-run-badge">
                                              <StatusChip
                                                label={t(`run.item.${status()}`)}
                                                tone={runItemTone(status())}
                                              />
                                            </span>
                                          )}
                                        </Show>
                                      </div>
                                      <span class="work-card-progress">
                                        <Show when={!isTerminalWorkStatus(item.status)}>
                                          <Show
                                            when={executingItem(item.id)}
                                            fallback={
                                              actionBlocked ? (
                                                <ctx.ui.Tooltip value={t("work.plan.blocked", pending.join(", "))}>
                                                  {action}
                                                </ctx.ui.Tooltip>
                                              ) : action
                                            }
                                          >
                                            <StatusChip tone="info" label={t("run.item.running")} />
                                          </Show>
                                        </Show>
                                        <Show when={plansByItem().get(item.id)}>
                                          {(plan) => (
                                            <>
                                              <span
                                                class="work-progress"
                                                role="progressbar"
                                                aria-valuenow={planProgressOf(plan()).percent}
                                                aria-valuemin={0}
                                                aria-valuemax={100}
                                                aria-label={t("work.progress", planProgressOf(plan()).done, planProgressOf(plan()).total)}
                                              >
                                                <span
                                                  class="work-progress-done"
                                                  style={{ width: `${planProgressOf(plan()).percent}%` }}
                                                />
                                              </span>
                                              <span class="work-progress-label">
                                                {t("work.progress", planProgressOf(plan()).done, planProgressOf(plan()).total)}
                                              </span>
                                              <Show when={planProgressOf(plan()).doing}>
                                                {(doing) => <span class="work-progress-doing">{doing()}</span>}
                                              </Show>
                                            </>
                                          )}
                                        </Show>
                                      </span>
                                    </div>
                                    );
                                  }}
                                </For>
                              </div>
                            )}
                          </For>
                        </div>
                      )}
                    </For>
                    <div ref={nav.sentinelRef} class="os-scroll-sentinel" />
                  </div>
                  <ScrollNav nav={nav} topLabel={t("scroll.top")} bottomLabel={t("scroll.bottom")} />
                </div>
                <Show when={viewMode() === "board"}>
                  <div class="work-board">
                    <For each={boardColumns()}>
                      {(column) => (
                        <section
                          class="work-col"
                          classList={{ "is-over": dropColumn() === column.status }}
                          aria-label={t(statusLabelKey(column.status))}
                          onDragOver={(event) => {
                            event.preventDefault();
                            setDropColumn(column.status);
                            if (dropIndex() < 0) setDropIndex(column.items.length);
                          }}
                          onDragLeave={(event) => {
                            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                            if (dropColumn() !== column.status) return;
                            setDropColumn(null);
                            setDropIndex(-1);
                          }}
                          onDrop={(event) => drop(event, column.status, column.items.length)}
                        >
                          <header class="work-col-head">
                            <span class={`work-dot is-${column.status}`} />
                            {t(statusLabelKey(column.status))}
                            <span class="work-col-count">{column.items.length}</span>
                          </header>
                          <div class="work-col-body">
                            <For each={column.items}>
                              {(entry, index) => {
                                const hasPlan = plansByItem().get(entry.item.id);
                                const pending = pendingDeps(entry.item);
                                const actionBlocked = pending.length > 0;
                                const action = (
                                  <ctx.ui.IconButton
                                    class={hasPlan ? "play-icon" : undefined}
                                    icon={hasPlan ? "fill-triangle-down" : "brain"}
                                    label={t(hasPlan ? "work.card.execute" : "work.card.plan")}
                                    disabled={planning() || actionBlocked}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      cardAction(entry.item.id);
                                    }}
                                  />
                                );
                                return (
                                  <div
                                    class="work-card work-board-card"
                                  classList={{
                                    "is-drop": dropColumn() === column.status && dropIndex() === index(),
                                  }}
                                  draggable={true}
                                  role="button"
                                  tabIndex={0}
                                  onDragStart={(event) => {
                                    event.dataTransfer?.setData("text/plain", entry.item.id);
                                    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                                  }}
                                  onDragOver={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setDropColumn(column.status);
                                    setDropIndex(index());
                                  }}
                                  onDrop={(event) => drop(event, column.status, index())}
                                  onClick={() => openItem(entry.item.id)}
                                  onKeyDown={(event) => {
                                    if (event.target !== event.currentTarget) return;
                                    if (event.key === "Enter" || event.key === " ") {
                                      event.preventDefault();
                                      openItem(entry.item.id);
                                    }
                                  }}
                                >
                                  <div class="work-card-head">
                                    <span class="work-card-title">{entry.item.title}</span>
                                    <Show when={entry.item.origin === "agent"}>
                                      <StatusChip label={t("work.agent")} tone="info" />
                                    </Show>
                                  </div>
                                  <span class="work-card-progress">
                                    <Show when={!isTerminalWorkStatus(entry.item.status)}>
                                      <Show
                                        when={executingItem(entry.item.id)}
                                        fallback={
                                          actionBlocked ? (
                                            <ctx.ui.Tooltip value={t("work.plan.blocked", pending.join(", "))}>
                                              {action}
                                            </ctx.ui.Tooltip>
                                          ) : action
                                        }
                                      >
                                        <StatusChip tone="info" label={t("run.item.running")} />
                                      </Show>
                                    </Show>
                                    <Show when={plansByItem().get(entry.item.id)}>
                                      {(plan) => (
                                        <>
                                          <span
                                            class="work-progress"
                                            role="progressbar"
                                            aria-valuenow={planProgressOf(plan()).percent}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                            aria-label={t("work.progress", planProgressOf(plan()).done, planProgressOf(plan()).total)}
                                          >
                                            <span
                                              class="work-progress-done"
                                              style={{ width: `${planProgressOf(plan()).percent}%` }}
                                            />
                                          </span>
                                          <span class="work-progress-label">
                                            {t("work.progress", planProgressOf(plan()).done, planProgressOf(plan()).total)}
                                          </span>
                                        </>
                                      )}
                                    </Show>
                                  </span>
                                  <Show when={runItems().get(entry.item.id)}>
                                    {(status) => (
                                      <span class="work-run-badge">
                                        <StatusChip
                                          label={t(`run.item.${status()}`)}
                                          tone={runItemTone(status())}
                                        />
                                      </span>
                                    )}
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                          <Show when={column.items.length === 0}>
                              <span class="work-board-empty">{t("work.board.empty")}</span>
                            </Show>
                          </div>
                        </section>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={viewMode() === "graph"}>
                  <WorkGraph
                    server={props.target().server}
                    productID={selectedProduct()?.id}
                    revision={reload()}
                    onOpen={openItem}
                    onAction={cardAction}
                    hasPlan={(id) => Boolean(plansByItem().get(id))}
                    isRunning={executingItem}
                  />
                </Show>
              </Show>
            </Show>
            </div>

            <div id="work-panel-overview" role="tabpanel" aria-labelledby="work-tab-overview" class="work-panel" classList={{ "is-hidden": workTab() !== "overview" }}>
            <Show when={workTab() === "overview"}>
              <Show
                when={selectedProduct()}
                fallback={
                  <EmptyState
                    icon="workspace"
                    title={t("work.product.selectTitle")}
                    hint={t("work.product.selectHint")}
                  />
                }
              >
                {(product) => (
                  <div class="work-overview">
                    <div class="work-overview-summary">
                      <For each={WORK_STATUS_ORDER}>
                        {(status) => (
                          <StatusChip
                            tone={statusTone(status)}
                            label={`${t(statusLabelKey(status))} ${statusCounts().get(status) ?? 0}`}
                          />
                        )}
                      </For>
                      <Show when={run()}>
                        {(current) => (
                          <StatusChip
                            tone={runTone(current().status)}
                            label={t(
                              "work.overview.runChip",
                              current().items.filter((entry) => entry.status === "merged").length,
                              current().items.length,
                            )}
                          />
                        )}
                      </Show>
                    </div>
                    <Show when={actionError()}>
                      <ErrorBanner message={actionError()!} />
                    </Show>
                    <Show
                      when={overviewEditing()}
                      fallback={
                        <div class="work-overview-view">
                          <Show
                            when={product().overview}
                            fallback={
                              <EmptyState
                                icon="workspace"
                                title={t("work.overview.empty")}
                                hint={t("work.overview.emptyHint")}
                              />
                            }
                          >
                            <div class="work-overview-body os-scroll">
                              <ctx.ui.Markdown text={product().overview!} class="work-overview-markdown" />
                            </div>
                          </Show>
                          <div class="work-overview-actions" ref={(el) => { overviewActions = el; }}>
                            <ctx.ui.Button size="small" variant="ghost" icon="pencil-line" onClick={startOverviewEdit}>
                              {t("work.edit")}
                            </ctx.ui.Button>
                          </div>
                        </div>
                      }
                    >
                      <div class="work-overview-editor">
                        <label class="work-run-field-label" for="work-overview-input">
                          {t("work.product.overview")}
                        </label>
                        <textarea
                          id="work-overview-input"
                          ref={(el) => { overviewTextarea = el; }}
                          class="work-product-textarea"
                          value={overviewDraft()}
                          onInput={(event) => setOverviewDraft(event.currentTarget.value)}
                        />
                        <span class="work-run-hint">{t("work.product.overviewHintTab")}</span>
                        <div class="work-overview-actions">
                          <ctx.ui.Button size="small" variant="contrast" busy={overviewSaving()} onClick={saveOverview}>
                            {t("work.product.save")}
                          </ctx.ui.Button>
                          <ctx.ui.Button size="small" variant="ghost" onClick={cancelOverviewEdit}>
                            {t("cancel")}
                          </ctx.ui.Button>
                        </div>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
            </Show>
            </div>

            <div id="work-panel-settings" role="tabpanel" aria-labelledby="work-tab-settings" class="work-panel" classList={{ "is-hidden": workTab() !== "settings" }}>
            <Show when={workTab() === "settings"}>
              <Show
                when={selectedProduct()}
                fallback={
                  <EmptyState
                    icon="workspace"
                    title={t("work.product.selectTitle")}
                    hint={t("work.product.selectHint")}
                  />
                }
              >
                {(product) => (
                <div class="work-product-settings">
                  <Show when={settingsDirty()}>
                    <div class="work-dirty-banner" role="status">
                      <ctx.ui.Icon name="circle-exclamation" />
                      <span>{t("work.settings.unsaved")}</span>
                      <ctx.ui.Button size="small" variant="ghost" onClick={discardSettings}>
                        {t("work.settings.discard")}
                      </ctx.ui.Button>
                    </div>
                  </Show>
                  <Show when={actionError()}>
                    <ErrorBanner message={actionError()!} />
                  </Show>

                  <section class="work-settings-section" aria-labelledby="work-settings-product-heading">
                    <h3 id="work-settings-product-heading" class="work-settings-heading">
                      {t("work.settings.section.product")}
                    </h3>
                    <div class="work-run-field">
                      <span class="work-run-field-label">{t("work.product.name")}</span>
                      <ctx.ui.TextInput
                        value={productName()}
                        onInput={(value) => setProductName(value)}
                        label={t("work.product.name")}
                      />
                    </div>
                    <div class="work-run-field">
                      <label class="work-run-field-label" for="work-product-overview">{t("work.product.overview")}</label>
                      <textarea
                        id="work-product-overview"
                        class="work-product-textarea"
                        value={productOverview()}
                        onInput={(event) => setProductOverview(event.currentTarget.value)}
                      />
                      <span class="work-run-hint">{t("work.product.overviewHintTab")}</span>
                    </div>
                    <div class="work-run-field">
                      <span class="work-run-field-label">{t("work.product.repos")}</span>
                      <div class="work-product-repos">
                        <For each={product().repos}>
                          {(repo) => <span class="work-dep-label">{repo.label ?? repo.directory}</span>}
                        </For>
                        <Show when={product().repos.length === 0}>
                          <span class="work-deps-empty">{t("work.product.reposEmpty")}</span>
                        </Show>
                      </div>
                      <span class="work-run-hint">{t("work.product.reposHint")}</span>
                    </div>
                  </section>

                  <section class="work-settings-section" aria-labelledby="work-settings-run-heading">
                    <h3 id="work-settings-run-heading" class="work-settings-heading">
                      {t("work.settings.section.run")}
                    </h3>
                    <div class="work-run-field">
                      <span class="work-run-field-label">{t("work.run.base")}</span>
                      <ctx.ui.TextInput
                        value={baseInput()}
                        onInput={(value) => setBaseInput(value)}
                        label={t("work.run.base")}
                        placeholder={t("work.run.baseHint")}
                      />
                      <span class="work-run-hint">{t("work.run.baseDescription")}</span>
                    </div>
                    <div class="work-run-field">
                      <span class="work-run-field-label">{t("work.run.parallel")}</span>
                      <div class="work-num-stepper">
                        <ctx.ui.IconButton
                          icon="minus"
                          label={t("work.run.parallelDec")}
                          disabled={parallelStep() <= 1}
                          onClick={() => setParallelInput(String(parallelStep() - 1))}
                        />
                        <ctx.ui.TextInput
                          value={parallelInput()}
                          onInput={(value) => setParallelInput(value)}
                          label={t("work.run.parallel")}
                        />
                        <ctx.ui.IconButton
                          icon="plus"
                          label={t("work.run.parallelInc")}
                          disabled={parallelStep() >= 8}
                          onClick={() => setParallelInput(String(parallelStep() + 1))}
                        />
                      </div>
                      <span class="work-run-hint">{t("work.run.parallelDescription")}</span>
                    </div>
                    <div class="work-run-field">
                      <span class="work-run-field-label">{t("work.run.verify")}</span>
                      <ctx.ui.TextInput
                        value={verifyInput()}
                        onInput={(value) => setVerifyInput(value)}
                        label={t("work.run.verify")}
                      />
                      <span class="work-run-hint">{t("work.run.verifyDescription")}</span>
                    </div>
                  </section>

                  <section class="work-settings-section is-model" aria-labelledby="work-settings-model-heading">
                    <h3 id="work-settings-model-heading" class="work-settings-heading">
                      {t("work.model.label")}
                      <span class="work-settings-badge">{t("work.settings.modelNote")}</span>
                    </h3>
                    <div class="work-run-field">
                      <ctx.ui.Button icon="brain" onClick={() => void pickModel()}>
                        {modelLabel()}
                      </ctx.ui.Button>
                      <span class="work-run-hint">{t("work.model.description")}</span>
                    </div>
                  </section>

                  <div class="work-settings-footer">
                    <ctx.ui.Button
                      size="small"
                      variant="contrast"
                      busy={productSaving()}
                      onClick={saveProductSettings}
                    >
                      {t("work.product.save")}
                    </ctx.ui.Button>
                    <div class="work-bar-gap" />
                    <ctx.ui.Button
                      size="small"
                      variant="ghost"
                      icon="trash"
                      busy={productDeleting()}
                      onClick={deleteProduct}
                    >
                      {t("work.product.delete")}
                    </ctx.ui.Button>
                  </div>
                </div>
                )}
              </Show>
            </Show>
            </div>
        </Show>

        <Show when={selectedID()}>
          <Show when={detailLoading()}>
            <LoadingRow label={t("work.loading")} />
          </Show>

          <Show when={!detailLoading() && detailError()}>
            <ErrorBanner message={t("work.error")} retryLabel={t("work.retry")} onRetry={() => setDetailReload((n) => n + 1)} />
            <div class="work-error-detail">{detailError()}</div>
          </Show>

          <Show when={!detailLoading() && !detailError() && detail()}>
            {(current) => (
              <div class="work-detail">
                <div class="work-detail-head">
                  <ctx.ui.IconButton icon="arrow-left" label={t("work.back")} onClick={closeDetail} />
                  <h2 class="work-detail-title" tabIndex={-1} ref={detailTitleRef}>{current().item.title}</h2>
                  <Show when={current().plan?.status === "done" && current().item.status === "doing"}>
                    <ctx.ui.Button
                      size="small"
                      variant="contrast"
                      icon="circle-check"
                      disabled={statusSaving()}
                      onClick={() => void changeStatus("done")}
                    >
                      {t("work.accept")}
                    </ctx.ui.Button>
                  </Show>
                  <Show when={activePlan()}>
                    {(plan) => {
                      const pending = pendingDeps(current().item);
                      const button = (
                        <ctx.ui.Button
                          size="small"
                          variant="contrast"
                          class={isExecuting(plan()) ? "" : "play-icon"}
                          icon={isExecuting(plan()) ? undefined : "fill-triangle-down"}
                          disabled={runDisabled(plan()) || (!isExecuting(plan()) && pending.length > 0)}
                          onClick={() => void toggleRun(plan())}
                        >
                          <Show when={isExecuting(plan())}>
                            <span class="work-pause-icon" />
                          </Show>
                          {isExecuting(plan()) ? t("pause") : t("execute")}
                        </ctx.ui.Button>
                      );
                      return pending.length > 0 && !isExecuting(plan()) ? (
                        <ctx.ui.Tooltip value={t("work.plan.blocked", pending.join(", "))}>{button}</ctx.ui.Tooltip>
                      ) : button;
                    }}
                  </Show>
                  <Show
                    when={
                      !activePlan() &&
                      !(current().plan?.status === "done" && current().item.status === "doing")
                    }
                  >
                    <span class="work-run-hint">{t("work.execute.planFirst")}</span>
                  </Show>
                  <ctx.ui.Menu
                    label={t("work.detail.more")}
                    items={[
                      {
                        label: t("work.plan"),
                        icon: "brain",
                        disabled: pendingDeps(current().item).length > 0 || planning(),
                        onSelect: () => planDetail(current()),
                      },
                      { label: t("work.edit"), icon: "pencil-line", onSelect: startEdit },
                      {
                        label: t("work.ai.edit.button"),
                        icon: "models",
                        onSelect: () => openAiEdit(current()),
                      },
                      { type: "separator" },
                      {
                        label: t("work.item.delete"),
                        icon: "trash",
                        disabled: deleting(),
                        onSelect: () => void deleteItem(current().item),
                      },
                    ]}
                  />
                </div>

                <div class="work-detail-meta">
                  <span class="work-detail-id-row">
                    <span class="work-detail-id-label">{t("id")}:</span>
                    <code class="work-detail-id" title={current().item.id}>{current().item.id}</code>
                    <ctx.ui.IconButton
                      icon="copy"
                      label={t("work.copyId")}
                      onClick={() => void copyItemID(current().item.id)}
                    />
                  </span>
                  <StatusChip
                    tone={statusTone(current().item.status)}
                    label={t(statusLabelKey(current().item.status))}
                  />
                  <Show when={current().item.origin === "agent"}>
                    <StatusChip label={t("work.agent")} tone="info" />
                  </Show>
                  <span>
                    {t("work.detail.product")}: {current().product.name}
                  </span>
                  <Show when={current().product.repos.length > 0}>
                    <span>
                      {t("work.detail.repo")}:{" "}
                      {current().product.repos.map((repo) => repo.label ?? repo.directory).join(", ")}
                    </span>
                  </Show>
                  <ctx.ui.Menu
                    trigger="button"
                    icon="status"
                    label={t("work.status.change")}
                    disabled={statusSaving()}
                    items={WORK_STATUS_ORDER.map((status) => ({
                      label: t(statusLabelKey(status)),
                      disabled:
                        status === current().item.status ||
                        !WORK_ITEM_TRANSITIONS[current().item.status].includes(status),
                      onSelect: () => {
                        void changeStatus(status);
                      },
                    }))}
                  />
                </div>

                <div class="work-deps">
                  <div class="work-deps-head">
                    <h3 class="work-deps-title">{t("work.plan.section")}</h3>
                  </div>
                  <Show
                    when={current().plan}
                    fallback={<div class="work-deps-empty">{t("work.plan.none")}</div>}
                  >
                    {(plan) => (
                      <div class="work-dep-row">
                        <StatusChip tone={planTone(plan().status)} label={t(`status.${plan().status}`)} />
                        <ctx.ui.Button
                          size="small"
                          variant="ghost"
                          class="work-plan-link"
                          onClick={() => openPlan(plan())}
                        >
                          <span class="work-plan-link-text">{plan().title}</span>
                        </ctx.ui.Button>
                        <span class="work-dep-label">
                          {t("work.plan.progress", plan().done, plan().total)}
                        </span>
                      </div>
                    )}
                  </Show>
                </div>

                <div class="work-deps">
                  <div class="work-deps-head">
                    <h3 class="work-deps-title">{t("work.deps.title")}</h3>
                    <Show when={depCandidates().length > 0}>
                      <ctx.ui.Menu
                        trigger="button"
                        icon="plus"
                        label={t("work.deps.add")}
                        disabled={depSaving()}
                        items={depCandidates().map((item) => ({
                          label: item.title,
                          onSelect: () => addDep(item.id),
                        }))}
                      />
                    </Show>
                  </div>

                  <Show when={current().mergePending}>
                    <span class="work-dep-label">{t("work.merge.pending")}</span>
                  </Show>

                  <Show
                    when={current().blockedBy.length > 0}
                    fallback={<div class="work-deps-empty">{t("work.deps.none")}</div>}
                  >
                    <span class="work-dep-label">{t("work.deps.blockedBy")}</span>
                    <For each={current().blockedBy}>
                      {(dep) => (
                        <div class="work-dep-row">
                          <span class={`work-dot is-${dep.status}`} />
                          <ctx.ui.Button size="small" variant="ghost" onClick={() => openItem(dep.id)}>
                            {dep.title}
                          </ctx.ui.Button>
                          <ctx.ui.IconButton
                            icon="close-small"
                            label={t("work.deps.remove", dep.title)}
                            disabled={depSaving()}
                            onClick={() => removeDep(dep.id)}
                          />
                        </div>
                      )}
                    </For>
                  </Show>

                  <Show when={current().blocks.length > 0}>
                    <span class="work-dep-label">{t("work.deps.blocks")}</span>
                    <For each={current().blocks}>
                      {(dep) => (
                        <div class="work-dep-row">
                          <span class={`work-dot is-${dep.status}`} />
                          <ctx.ui.Button size="small" variant="ghost" onClick={() => openItem(dep.id)}>
                            {dep.title}
                          </ctx.ui.Button>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>

                <div class="work-deps">
                  <div class="work-deps-head">
                    <h3 class="work-deps-title">{t("work.hier.title")}</h3>
                    <Show when={parentCandidates().length > 0}>
                      <ctx.ui.Menu
                        trigger="button"
                        icon="plus"
                        label={t("work.hier.set")}
                        disabled={parentSaving()}
                        items={parentCandidates().map((item) => ({
                          label: item.title,
                          onSelect: () => setParent(item.id),
                        }))}
                      />
                    </Show>
                  </div>

                  <Show when={current().parent}>
                    {(parent) => (
                      <>
                        <span class="work-dep-label">{t("work.hier.parent")}</span>
                        <div class="work-dep-row">
                          <span class={`work-dot is-${parent().status}`} />
                          <ctx.ui.Button size="small" variant="ghost" onClick={() => openItem(parent().id)}>
                            {parent().title}
                          </ctx.ui.Button>
                          <ctx.ui.IconButton
                            icon="close-small"
                            label={t("work.hier.clear")}
                            disabled={parentSaving()}
                            onClick={() => setParent(null)}
                          />
                        </div>
                      </>
                    )}
                  </Show>

                  <Show
                    when={current().children.length > 0}
                    fallback={
                      <Show when={!current().parent}>
                        <div class="work-deps-empty">{t("work.hier.none")}</div>
                      </Show>
                    }
                  >
                    <span class="work-dep-label">{t("work.hier.children")}</span>
                    <For each={current().children}>
                      {(child) => (
                        <div class="work-dep-row">
                          <span class={`work-dot is-${child.status}`} />
                          <ctx.ui.Button size="small" variant="ghost" onClick={() => openItem(child.id)}>
                            {child.title}
                          </ctx.ui.Button>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>

                <Show when={actionError()}>
                  <ErrorBanner message={actionError()!} />
                </Show>

                <Show
                  when={editing()}
                  fallback={
                    <Show
                      when={current().item.body.trim()}
                      fallback={<div class="work-detail-empty">{t("work.detail.noBody")}</div>}
                    >
                      <ctx.ui.Markdown text={current().item.body} class="work-detail-body" />
                    </Show>
                  }
                >
                  <div class="work-editor">
                    <ctx.ui.TextInput
                      value={editTitle()}
                      onInput={(value) => setEditTitle(value)}
                      label={t("work.detail.title")}
                      invalid={!editTitle().trim()}
                    />
                    <label class="work-sr-only" for="work-detail-body">{t("work.detail.body")}</label>
                    <textarea
                      id="work-detail-body"
                      value={editBody()}
                      placeholder={t("work.detail.bodyHint")}
                      onInput={(event) => setEditBody(event.currentTarget.value)}
                    />
                    <div class="work-editor-actions">
                      <ctx.ui.Button size="small" variant="ghost" onClick={() => setEditing(false)}>
                        {t("cancel")}
                      </ctx.ui.Button>
                      <ctx.ui.Button
                        size="small"
                        variant="contrast"
                        busy={saving()}
                        disabled={!editTitle().trim()}
                        onClick={saveEdit}
                      >
                        {t("work.save")}
                      </ctx.ui.Button>
                    </div>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </div>
    </>
  );
}

// Work — the Products overlay screen: one product's items, overview and
// settings. Psychoscript port of src/gui/work.tsx.
//
// Reactivity model: mutable state lives in closures; signals (`listSig`,
// `detailSig`, `uiSig`, `runSig`, `execSig`) fire to redraw; render is
// synchronous and reads the state through `view.Memo`. The legacy "changed"
// event only travels on the V1 IPC bus, which the new contract has no
// verified bridge to, so the surface polls every 3 s while it is on screen
// and reloads after every action (the plans body does the same).
//
// The board keeps drag-and-drop through `ui.dragItem`/`ui.dropZone`: the title
// is the link to the work item and the card body is the drag surface. The host
// draws no drag ghost on the 2.6.x desktops (the overlay landed later), so no
// plugin-side feedback is drawn either — `label` keeps the host's native pill
// meaningful where the desktop ships it; the legacy canvas graph is in graph.js.

const ui = require("@opencode/ui");

const { errorMessage } = require("./errors");
const { filterWorkGroups } = require("./work-filter");
const { isTerminalWorkStatus, pendingDeps } = require("./work-graph");
const { planProgressOf } = require("./progress");
const { planWorkItem, openSessionTab } = require("./seeds");
const { createWorkGraph } = require("./graph");

/** Lista keeps the actionable-first order; the board reads left to right as the flow. */
const WORK_STATUS_ORDER = ["doing", "ready", "blocked", "backlog", "done", "dropped"];
const BOARD_STATUS_ORDER = ["backlog", "ready", "doing", "blocked", "done", "dropped"];

/** Itens | Visão geral | Configurações: the product detail, one screen at a time. */
const WORK_TABS = ["items", "overview", "settings"];
const WORK_TAB_ICON = { items: "checklist", overview: "workspace", settings: "settings-gear" };

/** Allowed status moves. Same-status is a no-op; anything else is refused. */
const WORK_ITEM_TRANSITIONS = {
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
const BLOCKER_ARGS = {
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

function blockerText(blocker, T) {
    const names = BLOCKER_ARGS[blocker.code] ?? [];
    const values = Array.isArray(blocker.args) ? blocker.args : [];
    const args = {};
    names.forEach((name, index) => {
        if (values[index] !== undefined) args[name] = values[index];
    });
    return T(`work.run.blocker.${blocker.code}`, args);
}

/**
 * Tones. The new Tone enum is success/warning/danger/accent; the legacy
 * "info" chip maps to accent and "neutral" to no tone (a plain pill).
 */
const statusTone = (status) =>
    status === "doing"
        ? "accent"
        : status === "ready" || status === "done"
          ? "success"
          : status === "blocked"
            ? "danger"
            : undefined;

const planTone = (status) =>
    status === "active" || status === "running"
        ? "accent"
        : status === "done"
          ? "success"
          : status === "superseded"
            ? "warning"
            : undefined;

const runTone = (status) =>
    status === "failed" ? "danger" : status === "done" ? "success" : status === "running" ? "accent" : undefined;

const runItemTone = (status) =>
    status === "failed"
        ? "danger"
        : status === "merged" || status === "done"
          ? "success"
          : status === "running" || status === "merging"
            ? "accent"
            : undefined;

const mergeTone = (status) =>
    status === "failed" ? "danger" : status === "merged" ? "success" : status === "merging" ? "accent" : undefined;

/** Elapsed time between two ISO moments, as the legacy run rows showed it. */
function duration(start, end) {
    if (!start) return "";
    const from = Date.parse(start);
    const to = end ? Date.parse(end) : Date.now();
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return "";
    const seconds = Math.round((to - from) / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

/**
 * Build the Work screen for the overlay.
 * @param {object} bundle
 * @param {any} bundle.ctx the window context
 * @param {object} bundle.api the rpc client bound to getServer()
 * @param {() => string | undefined | null} bundle.getServer the bound server key
 * @param {(target: { server: string, sessionId: string, directory?: string }) => object} bundle.executionFor
 * @param {(plan: object) => { server: string, sessionId: string, directory?: string }} bundle.surfaceTarget
 * @param {() => void} bundle.closeOverlay closes the overlay dialog
 * @param {() => Array} bundle.products the product list
 * @param {() => string | undefined} bundle.productID the selected product
 * @param {(id: string) => void} bundle.selectProduct selects a product (triggers syncProduct)
 * @param {(product: object) => void} bundle.upsertProduct replaces a product in the list
 * @param {(id: string) => void} bundle.removeProduct drops a product from the list
 * @param {() => string | undefined} bundle.consumePendingWorkItem a deep-link from a plan card
 * @param {() => boolean} bundle.isActive whether the overlay is on screen
 * @param {(product: object) => void} bundle.onProductCreated the Settings tab creation callback
 * @param {() => void} bundle.openWorkItemDialog opens the new-item dialog
 * @param {(input: { product: object, map: Array, item?: object, action: "create" | "edit" }) => void} bundle.openAiDialog
 * @param {(input: { detail: object, onPlanned: () => void }) => void} bundle.openPlanDialog
 */
function createWorkBody(bundle) {
    const ctx = bundle.ctx;
    const { I18n, Toast, Dialog, Menu, Store, Sessions, Models, System } = ctx.services;

    const T = (key, args) => I18n.T(key, args);
    const localeId = () => I18n.Locale().id;
    // The overlay is a single instance; keys carry the screen so they never
    // collide with the plans body or the graph.
    const K = (name) => `work:${name}`;

    const api = bundle.api;

    const listSig = ctx.CreateSignal();
    const detailSig = ctx.CreateSignal();
    const uiSig = ctx.CreateSignal();
    const runSig = ctx.CreateSignal();
    const execSig = ctx.CreateSignal();
    const dragSig = ctx.CreateSignal();

    /* ---------- state (legacy createSignals, as closures) ---------- */

    let groups = [];
    let activePlans = [];
    let executingIDs = [];
    let loading = false;
    let error = "";

    let selectedID = null;
    let detail = null;
    let fullPlan = null;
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
    let planState = "all";
    let placing = false;
    /** Drag feedback state. The 2.6.x desktops draw no native drag ghost, so the
     * plugin draws its own: the source dims while it drags, the hovered zone takes
     * the focus border, and the drop settles with presence/layout motion. */
    let draggingId = "";
    let overKey = "";
    let run = null;
    let preflight = null;
    let preflightBusy = false;
    let runBusy = false;
    let runCollapsed = false;
    let lastRunId = null;
    let runError = "";
    let viewMode = "list";
    let workTab = "items";
    let overviewEditing = false;
    let overviewSaving = false;
    let productSaving = false;
    let productDeleting = false;
    let creating = false;
    let createBusy = false;
    let modelInput = null;

    let loadGen = 0;
    let detailGen = 0;
    let mounted = false;
    /** A tab requested programmatically (product creation); syncProduct honors it once. */
    let requestedTab = null;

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

    const execHandles = new Set();

    function executionForPlan(plan) {
        const handle = bundle.executionFor(bundle.surfaceTarget(plan));
        if (!execHandles.has(handle)) {
            execHandles.add(handle);
            handle.sig.Connect(() => execSig.Fire());
        }
        return handle;
    }

    /* ---------- derived ---------- */

    const selectedProduct = () => bundle.products().find((product) => product.id === bundle.productID());

    /** The active plan of each item, for the card progress. */
    function plansByItem() {
        const map = new Map();
        for (const plan of activePlans) {
            if (plan.workItemID && !map.has(plan.workItemID)) map.set(plan.workItemID, plan);
        }
        return map;
    }

    function productGroups() {
        const id = bundle.productID();
        return id ? groups.filter((group) => group.product.id === id) : [];
    }

    /** Product summary chips: item counts per status, independent of view filters. */
    function statusCounts() {
        const counts = new Map();
        for (const group of productGroups()) {
            for (const item of group.items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
        }
        return counts;
    }

    function visibleGroups() {
        return filterWorkGroups(
            productGroups(),
            { agentOnly, showDropped, planState },
            (id) => plansByItem().has(id),
        );
    }

    function totalVisible() {
        return visibleGroups().reduce((sum, group) => sum + group.items.length, 0);
    }

    const hasAgentItems = () => productGroups().some((group) => group.items.some((item) => item.origin === "agent"));
    const hasDropped = () => productGroups().some((group) => group.items.some((item) => item.status === "dropped"));

    function runItems() {
        const map = new Map();
        for (const entry of run?.items ?? []) map.set(entry.itemID, entry.status);
        return map;
    }

    function directoryOf(product) {
        return product.repos.find((repo) => repo.primary)?.directory ?? product.repos[0]?.directory ?? "";
    }

    function isExecuting(plan) {
        if (executionForPlan(plan).isExecuting(plan)) return true;
        if (plan.status === "running") return true;
        const session = Sessions.Get(plan.sessionID, bundle.getServer());
        return executingIDs.includes(plan.id) && session?.busy === true;
    }

    function executingItem(itemID) {
        const plan = plansByItem().get(itemID);
        return plan ? isExecuting(plan) : false;
    }

    function runDisabled(plan) {
        return runningPlan || (!isExecuting(plan) && (plan.steps.length === 0 || executionForPlan(plan).busy()));
    }

    function activePlan() {
        const plan = fullPlan;
        return plan && (plan.status === "active" || plan.status === "running") ? plan : undefined;
    }

    /* ---------- data loading ---------- */

    /** The run panel auto-expands on a new or active run. */
    function noteRunId() {
        const id = run?.id;
        if (id !== undefined && id !== lastRunId) {
            lastRunId = id;
            runCollapsed = false;
        }
    }

    async function loadRunFor(productID, gen = loadGen) {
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

    async function load(silent = false) {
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
                api.executing({}),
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

    async function loadDetail() {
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

    async function loadModel() {
        try {
            const result = await api.modelDefault({});
            if (result?.ok) modelInput = result.model ?? null;
        } catch {
            // Leave the stored model in place.
        }
        uiSig.Fire();
    }

    /* ---------- product run (preflight, start, cancel, resume, retry) ---------- */

    function openPreflight() {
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

    function startRun() {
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
                    void api.runGet({ runID: result.runID }).then((value) => {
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

    function runAction(fn, errorKey) {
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

    const cancelRun = (runID) => runAction(() => api.runCancel({ runID }), "work.run.cancelError");
    const resumeRun = (runID) => runAction(() => api.runResume({ runID }), "work.run.resumeError");

    function retryRun(runID, itemID) {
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
                void api.runGet({ runID }).then((value) => {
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

    function place(id, status, position) {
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

    function boardDrop(event, status, index) {
        const id = event?.data;
        if (!id) return;
        place(id, status, index);
    }

    /* ---------- item detail actions ---------- */

    function openItem(id) {
        actionError = "";
        editing = false;
        selectedID = id;
        detailSig.Fire();
        void loadDetail();
    }

    function closeDetail() {
        selectedID = null;
        editing = false;
        detail = null;
        fullPlan = null;
        actionError = "";
        detailSig.Fire();
    }

    function startEdit() {
        if (!detail) return;
        editTitleEd.SetText(detail.item.title);
        editBodyEd.SetText(detail.item.body);
        actionError = "";
        editing = true;
        uiSig.Fire();
    }

    function saveEdit() {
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

    function copyItemID(id) {
        try {
            System.CopyText(id);
            Toast.Show({ title: T("toast.itemIdCopied"), variant: "success" });
        } catch (cause) {
            Toast.Show({ title: T("toast.itemIdCopyError"), description: errorMessage(cause), variant: "error" });
        }
    }

    async function deleteItem(item) {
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

    async function changeStatus(status) {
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

    function depCandidates() {
        if (!detail) return [];
        const group = groups.find((entry) => entry.product.id === detail.item.productID);
        if (!group) return [];
        const existing = new Set(detail.blockedBy.map((item) => item.id));
        return group.items.filter((item) => item.id !== detail.item.id && !existing.has(item.id));
    }

    function depAction(fn, errorKey) {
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

    const addDep = (blocksID) => depAction((id) => api.addWorkItemDep({ itemID: id, blocksID }), "work.deps.error");
    const removeDep = (blocksID) => depAction((id) => api.removeWorkItemDep({ itemID: id, blocksID }), "work.deps.error");

    /* ---------- hierarchy ---------- */

    function parentCandidates() {
        if (!detail || detail.children.length > 0) return [];
        const group = groups.find((entry) => entry.product.id === detail.item.productID);
        if (!group) return [];
        return group.items.filter(
            (item) => item.id !== detail.item.id && item.parentID === undefined && item.id !== detail.parent?.id,
        );
    }

    function setParent(parentID) {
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

    async function toggleRun(plan) {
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

    function startPlanning(current) {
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

    function planFromCard(id) {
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
    function cardAction(id) {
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

    function openPlan(plan) {
        openSessionTab(ctx, plan.sessionID, bundle.getServer(), bundle.closeOverlay);
    }

    function openSession(id) {
        openSessionTab(ctx, id, bundle.getServer(), bundle.closeOverlay);
    }

    /* ---------- product actions ---------- */

    async function saveProduct(patch) {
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
    async function saveProductSettings() {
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

    async function deleteProduct() {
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

    function startOverviewEdit() {
        overviewEd.SetText(selectedProduct()?.overview ?? "");
        overviewEditing = true;
        uiSig.Fire();
    }

    function cancelOverviewEdit() {
        overviewEditing = false;
        uiSig.Fire();
    }

    async function saveOverview() {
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
    function settingsDirty() {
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
    function parallelStep() {
        const parsed = Number(parallelEd.Text());
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 8) return parsed;
        return selectedProduct()?.maxParallel ?? 2;
    }

    /** Discard the Configurações drafts: every field returns to the product. */
    function discardSettings() {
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

    function modelLabel() {
        if (!modelInput) return T("work.model.lastUsed");
        const models = Models.List();
        return models.find((m) => m.modelId === modelInput.id)?.name ?? modelInput.id;
    }

    /** Opens the host's searchable model picker and pins the choice. */
    async function pickModel() {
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

    function tabStore() {
        return Store.Value(`work:tab:${bundle.getServer() ?? ""}:${bundle.productID() ?? "none"}`, { tab: "items" });
    }

    function selectTab(tab) {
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
    function syncProduct() {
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
            workTab = saved?.tab === "overview" || saved?.tab === "settings" ? saved.tab : "items";
        }
        run = null;
        preflight = null;
        actionError = "";
        if (product) void loadRunFor(product.id);
        uiSig.Fire();
    }

    /** The programmatic tab request (product creation lands on Configurações). */
    function requestTab(tab) {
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
    function sectionsFor(group) {
        return WORK_STATUS_ORDER.map((status) => ({
            status,
            items: group.items.filter((item) => item.status === status),
        })).filter((section) => section.items.length > 0);
    }

    /** Dropped joins the board only when its filter is on. */
    function boardStatuses() {
        return showDropped ? [...BOARD_STATUS_ORDER] : BOARD_STATUS_ORDER.filter((status) => status !== "dropped");
    }

    function boardColumns() {
        const visible = visibleGroups();
        return boardStatuses().map((status) => ({
            status,
            items: visible.flatMap((group) =>
                group.items.filter((item) => item.status === status).map((item) => ({ item })),
            ),
        }));
    }

    /** Plannable and executable are complementary; clicking the active one returns to all. */
    function togglePlanState(state) {
        planState = planState === state ? "all" : state;
        uiSig.Fire();
    }

    function setViewMode(mode) {
        if (viewMode === mode) return;
        viewMode = mode;
        uiSig.Fire();
        if (mode === "graph") void graph.load(false);
    }

    function emptyState() {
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
    function startCreate() {
        creating = true;
        requestTab("settings");
    }

    function openNewItem() {
        const product = selectedProduct();
        if (!product) return;
        bundle.openWorkItemDialog(product);
    }

    function openAiNew() {
        const product = selectedProduct();
        if (!product) return;
        const group = groups.find((entry) => entry.product.id === product.id);
        const map = group
            ? group.items.map((item) => ({ id: item.id, title: item.title, status: item.status, blockedBy: item.blockedBy }))
            : [];
        bundle.openAiDialog({ product, map, action: "create" });
    }

    function openAiEdit(current) {
        bundle.openAiDialog({ product: current.product, map: current.map, item: current.item, action: "edit" });
    }

    /* ---------- shared nodes ---------- */

    function toggleButton(view, key, label, active, onPress, icon) {
        return ui.button({
            key,
            ...(icon ? { icon } : {}),
            text: label,
            size: "small",
            variant: active ? "contrast" : "ghost-muted",
            pressed: active,
            onPress: view.Handler(onPress),
        });
    }

    /** The status capsule; a plain pill when the status carries no tone. */
    function statusPill(label, tone) {
        return ui.pill({ text: label, ...(tone ? { tone } : {}) });
    }

    /**
     * The progress track with its done segment; grow ratios give the widths
     * without percentage strings. The same shape the plans body uses.
     */
    function progressBar(percent) {
        return ui.row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
            ui.box({ grow: percent, h: 5, fill: "status-success" }),
            ui.box({ grow: Math.max(0, 100 - percent), h: 5 }),
        ]);
    }

    function errorBanner(view, message, retryLabel, onRetry) {
        const children = [ui.text(message, { size: 13, color: "status-danger-strong", wrap: true })];
        if (retryLabel && onRetry) {
            children.push(
                ui.button({
                    key: K("error-retry"),
                    text: retryLabel,
                    size: "small",
                    variant: "ghost-muted",
                    onPress: view.Handler(onRetry),
                }),
            );
        }
        return ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, children);
    }

    function loadingRow(label) {
        return ui.row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
            ui.loader({ size: 16 }),
            ui.text(label, { size: 13, color: "text-weak" }),
        ]);
    }

    function emptyStateNode(icon, title, hint) {
        return ui.col({ w: "full", gap: 4, align: "center", py: 24 }, [
            ui.icon(icon, { size: 24, color: "icon-weaker" }),
            ui.text(title, { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
            ui.text(hint, { size: 12, color: "text-weak", textAlign: "center" }),
        ]);
    }

    /* ---------- product head + tablist ---------- */

    function productSelectButton(view) {
        const product = selectedProduct();
        return ui.button({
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

    function tabBar(view) {
        const children = WORK_TABS.map((entry) => {
            const dirty = entry === "settings" && settingsDirty();
            const button = ui.button({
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
            if (!dirty) return button;
            // The unsaved dot sits beside the tab; the accessible name carries
            // the same fact for screen readers.
            return ui.row({ key: K(`tab-${entry}-wrap`), gap: 4, align: "center" }, [
                button,
                ui.box({ w: 6, h: 6, radius: 3, fill: "status-warning" }),
            ]);
        });
        return ui.row({ gap: 4, role: "tablist", label: T("work.tab.label") }, children);
    }

    function productHead(view) {
        const children = [];
        if (bundle.products().length > 0) children.push(productSelectButton(view));
        children.push(
            ui.button({
                key: K("product-new"),
                icon: "plus",
                text: T("work.product.new"),
                size: "small",
                variant: "ghost",
                onPress: view.Handler(startCreate),
            }),
        );
        children.push(ui.box({ grow: 1 }));
        children.push(tabBar(view));
        return ui.row({ w: "full", gap: 8, align: "center", wrap: true }, children);
    }

    /* ---------- items toolbar ---------- */

    function toolbar(view) {
        // The legacy switch was three icon+label buttons; ui.segmented hides
        // the labels (the contract keeps them as tooltip only), so the row of
        // toggle buttons keeps the on-screen copy.
        const children = [
            ui.row({ gap: 4, align: "center" }, [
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
        children.push(ui.box({ grow: 1 }));
        if (selectedProduct()) {
            children.push(
                ui.button({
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
            ui.button({
                key: K("new-item"),
                icon: "plus",
                text: T("work.newItem"),
                size: "small",
                variant: "neutral",
                disabled: !selectedProduct(),
                onPress: view.Handler(openNewItem),
            }),
            ui.button({
                key: K("new-ai"),
                icon: "models",
                text: T("work.ai.create.button"),
                size: "small",
                variant: "neutral",
                disabled: !selectedProduct(),
                onPress: view.Handler(openAiNew),
            }),
        );
        return ui.row({ w: "full", gap: 8, align: "center", wrap: true }, children);
    }

    /* ---------- preflight + run drawer ---------- */

    function preflightPanel(view) {
        if (preflight.ok) {
            const children = [
                ui.text(T("work.run.ready", { count: preflight.items.length, baseRef: preflight.baseRef ?? "", maxParallel: preflight.maxParallel ?? 0 }), {
                    size: 12,
                    color: "text-weak",
                }),
            ];
            for (const entry of preflight.items) {
                children.push(
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
                        ui.text(entry.planTitle ?? "", { size: 12, color: "text-weak", noWrap: true }),
                    ]),
                );
            }
            children.push(
                ui.row({ w: "full", gap: 8, justify: "end" }, [
                    ui.button({
                        key: K("preflight-cancel"),
                        text: T("cancel"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => {
                            preflight = null;
                            runSig.Fire();
                        }),
                    }),
                    ui.button({
                        key: K("preflight-start"),
                        text: T("work.run.start"),
                        size: "small",
                        variant: "contrast",
                        loading: runBusy,
                        onPress: view.Handler(startRun),
                    }),
                ]),
            );
            return ui.box({ w: "full", pad: 10, radius: 6, fill: "surface-2", border: "surface-3" }, [
                ui.col({ w: "full", gap: 6 }, children),
            ]);
        }
        // A failed preflight lists its structured blockers.
        return ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
            ui.col({ w: "full", gap: 4 }, [
                ...preflight.blockers.map((blocker, index) =>
                    ui.text(`• ${blockerText(blocker, T)}`, { size: 12, color: "status-danger-strong", wrap: true, key: K(`blocker-${index}`) }),
                ),
            ]),
        ]);
    }

    function runDrawer(view) {
        const merged = run.items.filter((entry) => entry.status === "merged").length;
        const total = run.items.length;
        const percent = total === 0 ? 0 : Math.round((merged / total) * 100);

        const barChildren = [
            statusPill(T(`run.status.${run.status}`), runTone(run.status)),
            ui.text(T("work.run.progress", { merged, total }), { size: 12, color: "text-weak" }),
            progressBar(percent),
            ui.box({ grow: 1 }),
        ];
        if (run.status === "interrupted") {
            barChildren.push(
                ui.button({
                    key: K("run-resume"),
                    icon: "outline-video",
                    text: T("work.run.resume"),
                    size: "small",
                    variant: "neutral",
                    loading: runBusy,
                    onPress: view.Handler(() => resumeRun(run.id)),
                }),
            );
        }
        if (run.status === "running" || run.status === "interrupted") {
            barChildren.push(
                ui.button({
                    key: K("run-cancel"),
                    icon: "close",
                    text: T("work.run.cancel"),
                    size: "small",
                    variant: "ghost",
                    loading: runBusy,
                    onPress: view.Handler(() => cancelRun(run.id)),
                }),
            );
        }
        if (run.mergeSessionID) {
            barChildren.push(
                ui.button({
                    key: K("run-merge-session"),
                    icon: "arrow-up-right",
                    text: T("work.run.mergeSession"),
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => openSession(run.mergeSessionID)),
                }),
            );
        }
        barChildren.push(
            ui.iconButton({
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

        const children = [ui.row({ w: "full", gap: 8, align: "center", wrap: true }, barChildren)];

        if (!runCollapsed) {
            const body = [];
            if (run.error) body.push(ui.text(run.error, { size: 12, color: "status-danger-strong", wrap: true }));
            for (const entry of run.items) {
                const rowChildren = [
                    statusPill(T(`run.item.${entry.status}`), runItemTone(entry.status)),
                    ui.text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
                    ui.text(entry.branch ?? "", { size: 12, color: "text-weak", mono: true, noWrap: true }),
                    ui.text(duration(entry.startedAt, entry.finishedAt), { size: 12, color: "text-weak" }),
                ];
                if (entry.sessionID) {
                    rowChildren.push(
                        ui.iconButton({
                            key: K(`run-open-${entry.itemID}`),
                            icon: "arrow-up-right",
                            label: T("work.run.openSession"),
                            variant: "ghost-muted",
                            size: "small",
                            onPress: view.Handler(() => openSession(entry.sessionID)),
                        }),
                    );
                }
                if (entry.status === "failed" || entry.status === "skipped") {
                    rowChildren.push(
                        ui.iconButton({
                            key: K(`run-retry-${entry.itemID}`),
                            icon: "outline-rotate-clockwise",
                            label: T("work.run.retry"),
                            variant: "ghost-muted",
                            size: "small",
                            disabled: runBusy,
                            onPress: view.Handler(() => retryRun(run.id, entry.itemID)),
                        }),
                    );
                }
                body.push(
                    ui.col({ w: "full", gap: 2 }, [
                        ui.row({ w: "full", gap: 8, align: "center" }, rowChildren),
                        ...(entry.error ? [ui.text(entry.error, { size: 12, color: "status-danger-strong", wrap: true })] : []),
                    ]),
                );
            }
            if (run.queue.length > 0) {
                body.push(ui.text(T("work.run.queue"), { size: 12, color: "text-weak" }));
                for (const entry of run.queue) {
                    body.push(
                        ui.row({ w: "full", gap: 8, align: "center" }, [
                            statusPill(T(`run.merge.${entry.status}`), mergeTone(entry.status)),
                            ui.text(entry.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, noWrap: true }),
                            ...(entry.error ? [ui.text(entry.error, { size: 12, color: "status-danger-strong", wrap: true })] : []),
                        ]),
                    );
                }
            }
            children.push(ui.col({ w: "full", gap: 6, mt: 6 }, body));
        }

        return ui.box({ w: "full", pad: 10, radius: 6, fill: "surface-2", border: "surface-3" }, [
            ui.col({ w: "full", gap: 6, role: "status" }, children),
        ]);
    }

    /** The status dot: the legacy `work-dot is-*` colors, via theme tokens. */
    function statusDot(status) {
        const map = {
            doing: { fill: "status-info" },
            ready: { fill: "status-success" },
            blocked: { fill: "status-danger" },
            done: { fill: "status-success", opacity: 0.55 },
            dropped: { fill: "text-faint", opacity: 0.55 },
        };
        return ui.box({ w: 6, h: 6, radius: 3, ...(map[status] ?? { fill: "text-faint" }) });
    }

    /**
     * The card's two rows — title + pills, then action + progress — shared by the
     * list and the board. The board swaps the plain title for its link node and
     * nests the rows in the drag surface; the list makes the whole card the
     * control.
     */
    function cardRows(view, item, titleNode) {
        const summary = plansByItem().get(item.id);
        const pending = pendingDeps(item);
        const actionBlocked = pending.length > 0;
        const running = !isTerminalWorkStatus(item.status) && executingItem(item.id);

        const headChildren = [
            titleNode ?? ui.text(item.title, { size: 13, weight: "medium", color: "text-strong", grow: 1, wrap: true }),
        ];
        if (item.origin === "agent") headChildren.push(statusPill(T("work.agent"), "accent"));
        const runStatus = runItems().get(item.id);
        if (runStatus) headChildren.push(statusPill(T(`run.item.${runStatus}`), runItemTone(runStatus)));

        const action = running
            ? statusPill(T("run.item.running"), "accent")
            : ui.iconButton({
                  key: K(`card-action-${item.id}`),
                  icon: summary ? "outline-video" : "brain",
                  label: summary ? T("work.card.execute") : T("work.card.plan"),
                  help: actionBlocked ? T("work.plan.blocked", { deps: pending.join(", ") }) : undefined,
                  variant: "ghost-muted",
                  size: "small",
                  disabled: planning || actionBlocked,
                  onPress: view.Handler(() => cardAction(item.id)),
              });

        const progressChildren = [action];
        if (summary) {
            const progress = planProgressOf(summary);
            progressChildren.push(progressBar(progress.percent));
            progressChildren.push(
                ui.text(T("work.progress", { done: progress.done, total: progress.total }), {
                    size: 11,
                    color: "text-muted",
                    noWrap: true,
                }),
            );
            if (progress.doing) {
                progressChildren.push(
                    ui.text(progress.doing, { size: 11, color: "text-weaker", noWrap: true }),
                );
            }
        }

        return [
            ui.row({ w: "full", gap: 8, align: "center" }, headChildren),
            ui.row({ w: "full", gap: 8, align: "center" }, progressChildren),
        ];
    }

    /**
     * One item card. Press opens the detail, the action icon button plans or
     * executes; the press guard ignores events from the nested button (its key).
     * The list uses this control card as-is; the board wraps it with a grip.
     */
    function cardNode(view, item, cardKey) {
        return ui.col(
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

    function listView(view) {
        const groups = visibleGroups();
        const nodes = [];
        for (const group of groups) {
            for (const section of sectionsFor(group)) {
                const sectionChildren = [
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        statusDot(section.status),
                        ui.text(T(`work.status.${section.status}`), { size: 13, weight: "medium", color: "text-strong" }),
                        ui.text(String(section.items.length), { size: 12, color: "text-faint" }),
                    ]),
                ];
                for (const item of section.items) {
                    sectionChildren.push(cardNode(view, item, K(`list-card-${item.id}`)));
                }
                nodes.push(ui.col({ key: K(`section-${section.status}`), w: "full", gap: 6, mb: 8 }, sectionChildren));
            }
        }
        return ui.col({ key: K("list-scroll"), w: "full", grow: 1, gap: 8, scrollY: true }, nodes);
    }

    function setOverKey(key) {
        if (overKey === key) return;
        overKey = key;
        dragSig.Fire();
    }

    function boardCard(view, entry, status, index) {
        const zoneKey = K(`board-drop-${entry.item.id}`);
        const titleKey = K(`board-title-${entry.item.id}`);
        const dragging = draggingId === entry.item.id;
        // The title is the link to the work item (pointer and keyboard); the rest
        // of the card is the drag surface. Contract 1.15 routes the press to the
        // innermost control, so a press on the title opens the detail and a press
        // on the body arms the dragItem — no handle, and no click-vs-drag
        // disambiguation on one node (the contract has neither). The link
        // affordance is the hover highlight: plain title color at rest.
        const titleLink = ui.col(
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
                ui.col(
                    { hoverGroup: true },
                    [
                        ui.text(entry.item.title, {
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
        return ui.dropZone(
            {
                key: zoneKey,
                group: BOARD_DRAG_GROUP,
                w: "full",
                onDragOver: view.Handler(() => setOverKey(zoneKey)),
                onDrop: view.Handler((event) => {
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
                ui.dragItem(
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
                        onDragStart: view.Handler((event) => {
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
                        ui.col(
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

    function boardView(view) {
        const columns = boardColumns().map((column) => {
            const cards = column.items.map((entry, index) => boardCard(view, entry, column.status, index));
            const children = [
                ui.row({ w: "full", gap: 6, align: "center" }, [
                    statusDot(column.status),
                    ui.text(T(`work.status.${column.status}`), { size: 13, weight: "medium", color: "text-strong" }),
                    ui.text(String(column.items.length), { size: 12, color: "text-faint" }),
                ]),
                ...(cards.length > 0
                    ? cards
                    : [ui.text(T("work.board.empty"), { size: 12, color: "text-weak" })]),
            ];
            const colKey = K(`board-col-${column.status}`);
            return ui.dropZone(
                {
                    key: colKey,
                    group: BOARD_DRAG_GROUP,
                    // Legacy parity: the columns stretch across the board
                    // (`flex: 1 1 0; min-width: 180px`) — responsive width, no
                    // fixed size and no dead margin on wide screens.
                    grow: 1,
                    minW: 180,
                    pad: 8,
                    radius: 8,
                    fill: "surface-1",
                    border: overKey === colKey ? "border-focus" : "border-weak",
                    role: "region",
                    label: T(`work.status.${column.status}`),
                    onDragOver: view.Handler(() => setOverKey(colKey)),
                    onDrop: view.Handler((event) => {
                        overKey = "";
                        boardDrop(event, column.status, column.items.length);
                    }),
                },
                children,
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
        return ui.row({ w: "full", grow: 1, gap: 10 }, columns);
    }

    /* ---------- detail ---------- */

    function detailMoreMenu(view, current) {
        const button = ui.iconButton({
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
        return button;
    }

    function statusMenuButton(view, current) {
        return ui.button({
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
                if (picked) void changeStatus(picked);
            }),
        });
    }

    function depRow(view, dep, key, removable) {
        const children = [
            statusDot(dep.status),
            ui.button({
                key: K(`dep-open-${dep.id}`),
                text: dep.title,
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => openItem(dep.id)),
            }),
        ];
        if (removable) {
            children.push(
                ui.iconButton({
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
        return ui.row({ key, w: "full", gap: 8, align: "center" }, children);
    }

    function buildDetail(view) {
        const current = detail;

        if (detailLoading) return loadingRow(T("work.loading"));
        if (detailError !== "") {
            return ui.col({ w: "full", gap: 8 }, [
                errorBanner(view, T("work.error"), T("work.retry"), () => void loadDetail()),
                ui.text(detailError, { size: 12, color: "text-weaker", wrap: true }),
            ]);
        }
        if (!current) return ui.col({ w: "full" }, []);

        const plan = current.plan;
        const isPlanDone = plan?.status === "done";
        const showAccept = isPlanDone && current.item.status === "doing";
        const runPlan = activePlan();
        const pending = pendingDeps(current.item);
        const executing = runPlan ? isExecuting(runPlan) : false;

        const headChildren = [
            ui.iconButton({
                key: K("detail-back"),
                icon: "arrow-left",
                label: T("work.back"),
                variant: "ghost-muted",
                size: "small",
                onPress: view.Handler(closeDetail),
            }),
            ui.text(current.item.title, { size: 16, weight: "semibold", color: "text-strong", grow: 1, wrap: true }),
        ];
        if (showAccept) {
            headChildren.push(
                ui.button({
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
                ui.button({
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
            headChildren.push(ui.text(T("work.execute.planFirst"), { size: 12, color: "text-weak" }));
        }
        headChildren.push(detailMoreMenu(view, current));

        const metaChildren = [
            ui.row({ gap: 4, align: "center" }, [
                ui.text(`${T("id")}:`, { size: 12, color: "text-weak" }),
                ui.text(current.item.id, { size: 12, color: "text-weaker", mono: true, help: current.item.id }),
                ui.iconButton({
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
        metaChildren.push(ui.text(`${T("work.detail.product")}: ${current.product.name}`, { size: 12, color: "text-weak" }));
        if (current.product.repos.length > 0) {
            metaChildren.push(
                ui.text(
                    `${T("work.detail.repo")}: ${current.product.repos.map((repo) => repo.label ?? repo.directory).join(", ")}`,
                    { size: 12, color: "text-weak", wrap: true },
                ),
            );
        }
        metaChildren.push(statusMenuButton(view, current));

        // Plan section.
        const planChildren = [ui.text(T("work.plan.section"), { size: 13, weight: "semibold", color: "text-strong" })];
        if (plan) {
            planChildren.push(
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    statusPill(T(`status.${plan.status}`), planTone(plan.status)),
                    ui.button({
                        key: K("detail-plan-open"),
                        text: plan.title,
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => openPlan(plan)),
                    }),
                    ui.text(T("work.plan.progress", { done: plan.done, total: plan.total }), {
                        size: 12,
                        color: "text-weak",
                    }),
                ]),
            );
        } else {
            planChildren.push(ui.text(T("work.plan.none"), { size: 12, color: "text-weak" }));
        }

        // Dependencies section.
        const depHeadChildren = [ui.text(T("work.deps.title"), { size: 13, weight: "semibold", color: "text-strong", grow: 1 })];
        const candidates = depCandidates();
        if (candidates.length > 0) {
            depHeadChildren.push(
                ui.button({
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
        const depChildren = [ui.row({ w: "full", gap: 8, align: "center" }, depHeadChildren)];
        if (current.mergePending) {
            depChildren.push(ui.text(T("work.merge.pending"), { size: 12, color: "text-weak" }));
        }
        if (current.blockedBy.length > 0) {
            depChildren.push(ui.text(T("work.deps.blockedBy"), { size: 12, color: "text-weak" }));
            for (const dep of current.blockedBy) {
                depChildren.push(depRow(view, dep, K(`blocked-${dep.id}`), true));
            }
        } else {
            depChildren.push(ui.text(T("work.deps.none"), { size: 12, color: "text-weak" }));
        }
        if (current.blocks.length > 0) {
            depChildren.push(ui.text(T("work.deps.blocks"), { size: 12, color: "text-weak" }));
            for (const dep of current.blocks) {
                depChildren.push(depRow(view, dep, K(`blocks-${dep.id}`), false));
            }
        }

        // Hierarchy section.
        const hierHeadChildren = [ui.text(T("work.hier.title"), { size: 13, weight: "semibold", color: "text-strong", grow: 1 })];
        const parentCandidatesList = parentCandidates();
        if (parentCandidatesList.length > 0) {
            hierHeadChildren.push(
                ui.button({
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
        const hierChildren = [ui.row({ w: "full", gap: 8, align: "center" }, hierHeadChildren)];
        if (current.parent) {
            hierChildren.push(ui.text(T("work.hier.parent"), { size: 12, color: "text-weak" }));
            const parentRow = [
                statusDot(current.parent.status),
                ui.button({
                    key: K("parent-open"),
                    text: current.parent.title,
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => openItem(current.parent.id)),
                }),
                ui.iconButton({
                    key: K("parent-clear"),
                    icon: "close",
                    label: T("work.hier.clear"),
                    variant: "ghost-muted",
                    size: "small",
                    disabled: parentSaving,
                    onPress: view.Handler(() => setParent(null)),
                }),
            ];
            hierChildren.push(ui.row({ w: "full", gap: 8, align: "center" }, parentRow));
        }
        if (current.children.length > 0) {
            hierChildren.push(ui.text(T("work.hier.children"), { size: 12, color: "text-weak" }));
            for (const child of current.children) {
                hierChildren.push(depRow(view, child, K(`child-${child.id}`), false));
            }
        } else if (!current.parent) {
            hierChildren.push(ui.text(T("work.hier.none"), { size: 12, color: "text-weak" }));
        }

        const section = (children) => ui.box({ w: "full", pad: 10, radius: 6, fill: "surface-1", border: "border-weak" }, [
            ui.col({ w: "full", gap: 6 }, children),
        ]);

        const bodyChildren = [];
        if (actionError !== "") bodyChildren.push(errorBanner(view, actionError));
        if (editing) {
            bodyChildren.push(
                ui.col({ w: "full", gap: 8 }, [
                    ui.field({ key: K("edit-title"), editor: editTitleEd, label: T("work.detail.title"), invalid: editTitleEd.Text().trim() === "" }),
                    ui.field({ key: K("edit-body"), editor: editBodyEd, placeholder: T("work.detail.bodyHint"), multiline: true, h: 120 }),
                    ui.row({ w: "full", gap: 8, justify: "end" }, [
                        ui.button({
                            key: K("edit-cancel"),
                            text: T("cancel"),
                            size: "small",
                            variant: "ghost",
                            onPress: view.Handler(() => {
                                editing = false;
                                uiSig.Fire();
                            }),
                        }),
                        ui.button({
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
            bodyChildren.push(ui.markdown({ w: "full", source: current.item.body }));
        } else {
            bodyChildren.push(ui.text(T("work.detail.noBody"), { size: 12, color: "text-weak" }));
        }

        return ui.col(
            { key: K("detail"), w: "full", grow: 1, gap: 10, scrollY: true },
            [
                ui.row({ w: "full", gap: 8, align: "center", wrap: true }, headChildren),
                ui.row({ w: "full", gap: 8, align: "center", wrap: true }, metaChildren),
                section(planChildren),
                section(depChildren),
                section(hierChildren),
                ...bodyChildren,
            ],
        );
    }

    /* ---------- overview tab ---------- */

    function buildOverview(view) {
        const product = selectedProduct();
        if (!product) {
            return emptyStateNode("workspace", T("work.product.selectTitle"), T("work.product.selectHint"));
        }
        const children = [];

        const chips = WORK_STATUS_ORDER.map((status) =>
            statusPill(`${T(`work.status.${status}`)} ${statusCounts().get(status) ?? 0}`, statusTone(status)),
        );
        if (run) {
            const merged = run.items.filter((entry) => entry.status === "merged").length;
            chips.push(statusPill(T("work.overview.runChip", { merged, total: run.items.length }), runTone(run.status)));
        }
        children.push(ui.row({ w: "full", gap: 8, align: "center", wrap: true }, chips));
        if (actionError !== "") children.push(errorBanner(view, actionError));

        if (overviewEditing) {
            children.push(
                ui.col({ w: "full", gap: 6 }, [
                    ui.text(T("work.product.overview"), { size: 12, color: "text-weak" }),
                    ui.field({ key: K("overview-edit"), editor: overviewEd, multiline: true, h: 160 }),
                    ui.text(T("work.product.overviewHintTab"), { size: 11, color: "text-weaker" }),
                    ui.row({ w: "full", gap: 8, justify: "end" }, [
                        ui.button({
                            key: K("overview-save"),
                            text: T("work.product.save"),
                            size: "small",
                            variant: "contrast",
                            loading: overviewSaving,
                            onPress: view.Handler(saveOverview),
                        }),
                        ui.button({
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
            if ((product.overview ?? "").trim() !== "") {
                children.push(ui.markdown({ w: "full", source: product.overview }));
            } else {
                children.push(emptyStateNode("workspace", T("work.overview.empty"), T("work.overview.emptyHint")));
            }
            children.push(
                ui.row({ w: "full", justify: "end" }, [
                    ui.button({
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
        return ui.col({ key: K("overview"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
    }

    /* ---------- settings tab ---------- */

    /** Creation mode: no product exists yet, or New product was clicked. The
     *  name is the only required field; repositories arrive when an item is
     *  planned into the product. */
    function buildCreate(view) {
        const children = [];
        if (actionError !== "") children.push(errorBanner(view, actionError));
        children.push(
            ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.col({ w: "full", gap: 10 }, [
                    ui.text(T("work.product.createTitle"), { size: 13, weight: "semibold", color: "text-strong" }),
                    ui.field({ key: K("create-name"), editor: productNameEd, label: T("work.product.name") }),
                    ui.text(T("work.product.reposHint"), { size: 12, color: "text-weak", wrap: true }),
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.button({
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
        return ui.col({ key: K("settings-create"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
    }

    async function createFromSettings() {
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

    function buildSettings(view) {
        const product = selectedProduct();
        if (creating || !product) {
            return buildCreate(view);
        }
        const children = [];

        if (settingsDirty()) {
            children.push(
                ui.box({ w: "full", pad: 10, radius: 6, fill: "status-warning-bg", border: "status-warning" }, [
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.icon("circle-exclamation", { size: 14, color: "status-warning" }),
                        ui.text(T("work.settings.unsaved"), { size: 12, color: "status-warning-strong", grow: 1 }),
                        ui.button({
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
            ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.col({ w: "full", gap: 10 }, [
                    ui.text(T("work.settings.section.product"), { size: 13, weight: "semibold", color: "text-strong" }),
                    ui.field({ key: K("settings-name"), editor: productNameEd, label: T("work.product.name") }),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.text(T("work.product.overview"), { size: 12, color: "text-weak" }),
                        ui.field({ key: K("settings-overview"), editor: productOverviewEd, multiline: true, h: 100 }),
                        ui.text(T("work.product.overviewHintTab"), { size: 11, color: "text-weaker" }),
                    ]),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.text(T("work.product.repos"), { size: 12, color: "text-weak" }),
                        ...(repoLabels.length > 0
                            ? repoLabels.map((label, index) =>
                                  ui.text(label, { size: 12, color: "text-weaker", wrap: true, key: K(`settings-repo-${index}`) }),
                              )
                            : [ui.text(T("work.product.reposEmpty"), { size: 12, color: "text-weak" })]),
                        ui.text(T("work.product.reposHint"), { size: 11, color: "text-weaker" }),
                    ]),
                ]),
            ]),
        );

        // Run section.
        children.push(
            ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.col({ w: "full", gap: 10 }, [
                    ui.text(T("work.settings.section.run"), { size: 13, weight: "semibold", color: "text-strong" }),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.field({ key: K("settings-base"), editor: baseEd, label: T("work.run.base"), placeholder: T("work.run.baseHint") }),
                        ui.text(T("work.run.baseDescription"), { size: 11, color: "text-weaker" }),
                    ]),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.text(T("work.run.parallel"), { size: 12, color: "text-weak" }),
                        ui.row({ gap: 4, align: "center" }, [
                            ui.iconButton({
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
                            ui.field({ key: K("settings-parallel"), editor: parallelEd, label: T("work.run.parallel"), w: 72 }),
                            ui.iconButton({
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
                        ui.text(T("work.run.parallelDescription"), { size: 11, color: "text-weaker" }),
                    ]),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.field({ key: K("settings-verify"), editor: verifyEd, label: T("work.run.verify") }),
                        ui.text(T("work.run.verifyDescription"), { size: 11, color: "text-weaker" }),
                    ]),
                ]),
            ]),
        );

        // Model section.
        children.push(
            ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
                ui.col({ w: "full", gap: 10 }, [
                    ui.row({ gap: 8, align: "center" }, [
                        ui.text(T("work.model.label"), { size: 13, weight: "semibold", color: "text-strong" }),
                        ui.text(T("work.settings.modelNote"), { size: 11, color: "text-weaker" }),
                    ]),
                    ui.col({ w: "full", gap: 4 }, [
                        ui.button({
                            key: K("settings-model"),
                            icon: "brain",
                            text: modelLabel(),
                            onPress: view.Handler(() => void pickModel()),
                        }),
                        ui.text(T("work.model.description"), { size: 11, color: "text-weaker" }),
                    ]),
                ]),
            ]),
        );

        // Footer: save, then delete.
        children.push(
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.button({
                    key: K("settings-save"),
                    text: T("work.product.save"),
                    size: "small",
                    variant: "contrast",
                    loading: productSaving,
                    onPress: view.Handler(saveProductSettings),
                }),
                ui.box({ grow: 1 }),
                ui.button({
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

        return ui.col({ key: K("settings"), w: "full", grow: 1, gap: 10, scrollY: true }, children);
    }

    /* ---------- items tab ---------- */

    function itemsTabChildren(view) {
        const children = [toolbar(view)];
        if (selectedProduct()) {
            if (runError !== "") children.push(errorBanner(view, runError));
            if (preflight) children.push(preflightPanel(view));
            if (run) children.push(runDrawer(view));
        }
        if (actionError !== "") children.push(errorBanner(view, actionError));

        if (loading) {
            children.push(loadingRow(T("work.loading")));
        } else if (error !== "") {
            children.push(errorBanner(view, T("work.error"), T("work.retry"), () => void load()));
            children.push(ui.text(error, { size: 12, color: "text-weaker", wrap: true }));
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

    function buildWork(view) {
        const children = [];
        if (announced !== "") {
            children.push(ui.text(announced, { size: 1, color: "text-weak", role: "status" }));
        }
        if (!selectedID) {
            children.push(productHead(view));
            if (workTab === "items") children.push(...itemsTabChildren(view));
            else if (workTab === "overview") children.push(buildOverview(view));
            else children.push(buildSettings(view));
        } else {
            children.push(buildDetail(view));
        }
        return ui.col({ key: K("work-root"), w: "full", grow: 1, gap: 10 }, children);
    }

    function render(view) {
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
    function poll() {
        task.delay(3, () => {
            if (bundle.isActive() && !loading) void load(true);
            poll();
        });
    }

    function mount() {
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

module.exports = { createWorkBody };

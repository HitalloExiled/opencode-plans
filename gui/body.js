// The plans UI body, shared by the side panel (scoped to the routed session)
// and the global overlay modal (every plan, ordered by project). One
// implementation owns load, filters, cards, detail, editor and actions; the
// surfaces only decide the mode and the data origin. Psychoscript port of
// src/gui/view.tsx.
//
// Reactivity model: mutable state lives in closures; signals (`listSig`,
// `filterSig`, `selSig`, `editorSig`, `execSig`) fire to redraw; render is
// synchronous and reads the state through `view.Memo`. Async work (RPC) runs
// in handlers/tasks and fires the signals when it lands.

const ui = require("@opencode/ui");

const { bodyWithoutSteps } = require("./plan-body");
const { errorMessage } = require("./errors");
const { projectKeyOf, projectLabel, orderPlans } = require("./order");
const { createSessionClient, sessionTarget, planTarget } = require("./execution");
const { openSessionTab } = require("./seeds");

/** The store caps a single list call at 1000 rows. */
const PAGE_SIZE = 1000;
const STEP_STATUSES = ["todo", "doing", "done"];
// The legacy step glyphs were CSS shapes (a square for `todo`, a ▶ for
// `doing`, a check for `done`). Native catalog first (decision #380): the
// square is `stop`, the triangle is `outline-video` — the same play glyph the
// composer's media bar uses — and `check` is native too. The pause bars are
// the one glyph the catalog lacks, so they ship as a plugin icon
// (`plan-pause`); plugin icons need plain rows to resolve.
const STEP_ICONS = { todo: "stop", doing: "outline-video", done: "check" };

/** Persisted view state: the open plan, search, filters and the body pane height. */
const VIEW_INITIAL = Object.freeze({
    selectedID: null,
    query: "",
    status: "active",
    scope: "session",
    bodyHeight: 480,
});
/** The legacy steps pane clamped at 120; the body pane keeps the same floor. */
const BODY_HEIGHT_MIN = 120;
/** The legacy chunked scroll: the list grows 20 rows at a time. */
const CHUNK_SIZE = 20;

/**
 * Status pill tones. The Tone enum is the four below plus nothing for
 * `superseded`, which draws as a plain pill (the legacy "neutral" chip).
 */
const STATUS_TONES = { active: "accent", running: "accent", done: "success", archived: "warning" };

/** Item title and product, resolved once per work item id. `null` means the
 * item is gone (or the query failed); the link is dropped. Module-level so
 * both surfaces and hot reloads share one cache, like the legacy Map. */
const workItemCache = new Map();

/**
 * Build one plans body surface.
 * @param {object} bundle
 * @param {any} bundle.ctx the window context
 * @param {"panel"|"modal"} bundle.mode
 * @param {object} bundle.api the rpc client bound to getServer()
 * @param {() => string | undefined | null} bundle.getServer the bound server key
 * @param {() => string | undefined | null} bundle.getDirectory the routed directory
 * @param {() => string | undefined} bundle.getSessionId the routed session id
 * @param {() => string} bundle.getProjectName the routed project name
 * @param {(target: { server: string, sessionId: string, directory?: string }) => object} bundle.executionFor
 * @param {() => void} bundle.closeOverlay closes the overlay dialog
 * @param {(itemID: string, item: { title: string, productID: string }) => void} bundle.onOpenWorkItem
 * @param {string} bundle.comboPopoverId the project-filter popover id
 * @param {() => boolean} bundle.isActive whether this surface is on screen
 */
function createPlansBody(bundle) {
    const ctx = bundle.ctx;
    const mode = bundle.mode;
    const modal = mode === "modal";
    const { I18n, Toast, Dialog, Menu, Store, Sessions, System, Popover, Server } = ctx.services;

    const T = (key, args) => I18n.T(key, args);
    const localeId = () => I18n.Locale().id;
    const localeTag = () => I18n.Locale().tag;
    // The panel and the overlay can mount at the same time: keys carry the
    // mode so the two surfaces never collide on identity or popover anchors.
    const K = (name) => `${mode}:${name}`;

    const api = bundle.api;
    const sessions = createSessionClient(Server, bundle.getServer);

    /* ---------- state ---------- */
    const query = ctx.CreateEditor("");
    const listSig = ctx.CreateSignal();
    const filterSig = ctx.CreateSignal();
    const selSig = ctx.CreateSignal();
    const editorSig = ctx.CreateSignal();
    const execSig = ctx.CreateSignal();

    let plans = [];
    let total = null;
    let loading = false;
    let error = "";
    let saving = false;
    let selectedID = null;
    let detail = null;
    let statusFilter = "active";
    let scopeFilter = "session";
    let projectFilter = [];
    let visibleCount = CHUNK_SIZE;
    let bodyHeight = VIEW_INITIAL.bodyHeight;
    let lastServer;
    let loadGen = 0;
    let hydrated = false;

    // The editor is inline (a pinned box), not a dialog: opening it must not
    // close the overlay it was opened from.
    let editorOpen = false;
    let editorID = null;
    let editorSession = null;
    let editorError = "";
    const editorTitleEd = ctx.CreateEditor("");
    const editorBodyEd = ctx.CreateEditor("");
    let editorStepEds = [];

    // The detail's work-item link, resolved once per id.
    let planWorkItem = null;
    let workItemMissing = false;
    let workItemFetching = false;

    /* ---------- view store ---------- */
    // Panel: per session, kept apart per server (the legacy
    // `view:<server>:<session>`). Modal: one value per server (the legacy
    // `plans:all:<server>`). Every value is in memory before setup runs, so
    // a read never waits: hydration is synchronous.
    const sessionStore = Store.SessionValue("view", VIEW_INITIAL);

    function storeGet() {
        if (modal) return Store.Value(`view:all:${bundle.getServer() ?? ""}`, VIEW_INITIAL).Get();
        const sid = bundle.getSessionId();
        return sid ? sessionStore.Get(sid) : VIEW_INITIAL;
    }

    function storeSet(value) {
        if (modal) {
            Store.Value(`view:all:${bundle.getServer() ?? ""}`, VIEW_INITIAL).Set(value);
            return;
        }
        const sid = bundle.getSessionId();
        if (sid) sessionStore.Set(sid, value);
    }

    /** Restore the persisted screen: open plan, search, filters, pane height. */
    function hydrate() {
        const value = storeGet() ?? VIEW_INITIAL;
        hydrated = true;
        query.SetText(typeof value.query === "string" ? value.query : "");
        statusFilter = value.status === "done" || value.status === "all" ? value.status : "active";
        if (!modal) scopeFilter = value.scope === "project" ? "project" : "session";
        selectedID = typeof value.selectedID === "string" ? value.selectedID : null;
        bodyHeight = typeof value.bodyHeight === "number" && value.bodyHeight > 0 ? value.bodyHeight : VIEW_INITIAL.bodyHeight;
        selSig.Fire();
        filterSig.Fire();
    }

    /** Mirror every UI change into the store; writes wait for hydration. */
    function mirror() {
        if (!hydrated) return;
        storeSet({
            selectedID,
            query: query.Text(),
            status: statusFilter,
            scope: scope(),
            bodyHeight,
        });
    }

    /* ---------- derived ---------- */
    // The modal has no scope filter: it always reads every plan.
    function scope() {
        return modal ? "all" : scopeFilter;
    }

    const projectOptions = () =>
        [...new Set(plans.map((plan) => plan.projectDirectory).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const projectSectionLabel = (project) => projectLabel(project, projectOptions());

    function filteredPlans() {
        let out = plans;
        if (projectFilter.length > 0) out = out.filter((plan) => projectFilter.includes(plan.projectDirectory));
        const q = query.Text().trim().toLowerCase();
        if (!q) return out;
        return out.filter((plan) => {
            const haystack = [plan.title, plan.body, ...plan.steps.map((step) => step.text)].join("\n").toLowerCase();
            return haystack.includes(q);
        });
    }

    // The global overlay orders by project so the page reads as sections;
    // the panel keeps the store order (recency) and stays flat.
    function orderedPlans() {
        return modal ? orderPlans(filteredPlans(), projectSectionLabel) : filteredPlans();
    }

    function progressOf(plan) {
        const total = plan.steps.length;
        const done = plan.steps.filter((step) => step.status === "done").length;
        const doing = plan.steps.filter((step) => step.status === "doing").length;
        return { done, doing, total };
    }

    function percent(count, total) {
        return total === 0 ? 0 : Math.round((count / total) * 100);
    }

    function progressLabel(plan) {
        const { done, doing, total } = progressOf(plan);
        return doing > 0
            ? `${T("progress", { done, total })} · ${T("progress.doing", { doing })}`
            : T("progress", { done, total });
    }

    const formatDate = (iso) => {
        const ms = new Date(iso).getTime();
        return Number.isNaN(ms) ? iso : I18n.Date(ms, "dateTime");
    };

    const basename = (path) => path.split("/").pop() || path;
    const shortSession = (id) => (id.length > 14 ? `${id.slice(0, 14)}…` : id);

    function canMove(plan) {
        const id = bundle.getSessionId();
        return Boolean(id) && id !== plan.sessionID;
    }

    function projectLabelFor(plan) {
        return bundle.getProjectName() || basename(plan.projectDirectory);
    }

    /* ---------- loading ---------- */
    async function load(silent = false) {
        const gen = ++loadGen;
        error = "";

        // Single origin: the list belongs to the bound server. When the server
        // changes (the global screen's selector), the previous server's plans
        // must not stay on screen next to the new origin's data or error.
        const serverKey = bundle.getServer() ?? null;
        if (serverKey !== lastServer) {
            lastServer = serverKey;
            plans = [];
            total = null;
            detail = null;
            selectedID = null;
            visibleCount = CHUNK_SIZE;
        }

        const routed = bundle.getSessionId();
        // The page lists every plan and needs no routed session; the panel needs one.
        if (!modal && !routed) {
            plans = [];
            selectedID = null;
            detail = null;
            loading = false;
            mirror();
            listSig.Fire();
            return;
        }

        if (!silent) {
            loading = true;
            listSig.Fire();
        }

        try {
            const list = await api.list({ scope: scope(), sessionID: routed, status: statusFilter, limit: PAGE_SIZE });
            if (gen !== loadGen) return;
            plans = Array.isArray(list) ? list : [];

            if (modal) {
                const counted = await api.count({ scope: scope(), sessionID: routed, status: statusFilter });
                if (gen !== loadGen) return;
                total = typeof counted === "number" ? counted : null;
            } else {
                total = null;
            }

            const id = selectedID;
            if (id) {
                const found = plans.find((plan) => plan.id === id) ?? (await api.get(id));
                if (gen !== loadGen) return;
                detail = found ?? null;
                if (!found) selectedID = null;
                else ensureWorkItem(detail);
            }
            mirror();
        } catch (cause) {
            if (gen === loadGen) {
                error = errorMessage(cause);
                // A failed fetch belongs to the new origin: the previous
                // server's plans must not stay next to its error banner.
                plans = [];
                total = null;
                detail = null;
                selectedID = null;
                mirror();
            }
        } finally {
            if (gen === loadGen) {
                loading = false;
                listSig.Fire();
            }
        }
    }

    /** Resolve the detail's work item once per id; the link drops when gone. */
    function ensureWorkItem(plan) {
        const id = plan?.workItemID;
        if (!id) {
            planWorkItem = null;
            workItemMissing = false;
            return;
        }
        const cached = workItemCache.get(id);
        if (cached !== undefined) {
            planWorkItem = cached;
            workItemMissing = cached === null;
            selSig.Fire();
            return;
        }
        if (workItemFetching) return;
        workItemFetching = true;
        void api
            .getWorkItem(id)
            .then((value) => {
                const item = value && value.item ? { title: value.item.title, productID: value.item.productID } : null;
                workItemCache.set(id, item);
                if (selectedID === id && detail) {
                    planWorkItem = item;
                    workItemMissing = item === null;
                    selSig.Fire();
                }
            })
            .catch(() => {
                // A transport failure is not "the item is gone": keep the id
                // and retry next time.
                workItemMissing = false;
                selSig.Fire();
            })
            .finally(() => {
                workItemFetching = false;
            });
    }

    /* ---------- execution ---------- */
    // One execution handle per session, shared with the composer pill and the
    // panel: any entry point renders the same executing state. The page runs a
    // plan in its own session, so nothing is moved; the panel runs in the
    // routed session.
    const execHandles = new Set();

    function executionFor(plan) {
        if (!modal) {
            const routed = Sessions.Routed();
            if (routed) return bundle.executionFor(sessionTarget(routed));
        }
        return bundle.executionFor(planTarget(bundle.getServer(), plan));
    }

    function handleFor(plan) {
        const handle = executionFor(plan);
        if (!execHandles.has(handle)) {
            execHandles.add(handle);
            handle.sig.Connect(() => execSig.Fire());
        }
        return handle;
    }

    const isExecuting = (plan) => handleFor(plan).isExecuting(plan) || plan.status === "running";

    function runDisabled(plan) {
        return saving || (!isExecuting(plan) && (plan.steps.length === 0 || handleFor(plan).busy()));
    }

    /* ---------- actions ---------- */
    function showError(title, cause) {
        const message = errorMessage(cause);
        error = message;
        listSig.Fire();
        Toast.Error(title, message);
    }

    async function toggleRun(plan) {
        saving = true;
        filterSig.Fire();
        try {
            if (isExecuting(plan)) {
                await handleFor(plan).pause(plan);
                return;
            }
            const result = await handleFor(plan).execute(plan);
            if (result?.moved) {
                detail = result.plan;
                selSig.Fire();
                await load(true);
            }
        } finally {
            saving = false;
            filterSig.Fire();
        }
    }

    async function changeStatus(status) {
        const id = selectedID;
        const sid = detail?.sessionID;
        if (!id || !sid) return;
        saving = true;
        filterSig.Fire();
        try {
            const result = await api.update({ id, status, sessionID: sid, locale: localeTag() });
            if (!result?.ok) throw new Error(result?.error ?? T("toast.updateError"));
            if (result.plan) {
                detail = result.plan;
                selSig.Fire();
            }
            await load();
            Toast.Success(T("toast.updated"));
        } catch (cause) {
            showError(T("toast.updateError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
        }
    }

    async function removeCurrent() {
        const id = selectedID;
        const sid = detail?.sessionID;
        if (!id || !sid) return;
        const ok = await Dialog.ConfirmAsync({
            title: T("confirm.remove.title"),
            body: T("confirm.remove.desc"),
            confirmLabel: T("confirm.remove.confirm"),
            destructive: true,
        });
        if (!ok) return;
        saving = true;
        filterSig.Fire();
        try {
            const result = await api.remove({ id, sessionID: sid, locale: localeTag() });
            if (!result?.ok) throw new Error(result?.error ?? T("toast.removeError"));
            selectedID = null;
            detail = null;
            await load();
            Toast.Success(T("toast.removed"));
        } catch (cause) {
            showError(T("toast.removeError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
            selSig.Fire();
            mirror();
        }
    }

    async function moveCurrent() {
        const id = selectedID;
        const sid = bundle.getSessionId();
        if (!id || !sid) return;
        saving = true;
        filterSig.Fire();
        try {
            const result = await api.move({ id, sessionID: sid, locale: localeTag() }, { directory: bundle.getDirectory() });
            if (!result?.ok) throw new Error(result?.error ?? T("toast.moveError"));
            if (result.plan) {
                detail = result.plan;
                selSig.Fire();
            }
            await load(true);
            Toast.Success(T("toast.moved"));
        } catch (cause) {
            showError(T("toast.moveError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
        }
    }

    async function saveLast() {
        const sid = bundle.getSessionId();
        if (!sid) {
            Toast.Error(T("toast.noSession"));
            return;
        }
        saving = true;
        filterSig.Fire();
        try {
            // This is a nudge, not a capture: the agent must call plans.save
            // with its own context, so a regular message is never persisted
            // as a plan.
            await sessions.prompt(sid, { text: T("saveLast.prompt") });
            Toast.Success(T("toast.saveHint"));
        } catch (cause) {
            showError(T("toast.saveError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
        }
    }

    async function setStepStatus(step, status) {
        const id = selectedID;
        const sid = detail?.sessionID;
        if (!id || !sid) return;
        saving = true;
        filterSig.Fire();
        try {
            const result = await api.setStep({ id, stepID: step.id, status, sessionID: sid, locale: localeTag() });
            if (!result?.ok) throw new Error(result?.error ?? T("toast.updateError"));
            if (result.plan) {
                detail = result.plan;
                selSig.Fire();
            }
            await load(true);
        } catch (cause) {
            showError(T("toast.updateError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
        }
    }

    async function copyID(id) {
        try {
            System.CopyText(id);
            Toast.Success(T("toast.idCopied"));
        } catch (cause) {
            showError(T("toast.copyError"), cause);
        }
    }

    async function copyStepID(id) {
        try {
            System.CopyText(id);
            Toast.Success(T("toast.stepIdCopied"));
        } catch (cause) {
            Toast.Error(T("toast.stepIdCopyError"), errorMessage(cause));
        }
    }

    function select(plan) {
        selectedID = plan.id;
        detail = plan;
        ensureWorkItem(plan);
        selSig.Fire();
        mirror();
    }

    function back() {
        selectedID = null;
        detail = null;
        planWorkItem = null;
        workItemMissing = false;
        selSig.Fire();
        mirror();
    }

    /* ---------- filters ---------- */
    // Only reset the detail when the filter actually changes: session updates
    // (a step toggle, a notification) must not collapse an expanded plan.
    function changeStatusFilter(value) {
        if (value === statusFilter) return;
        statusFilter = value;
        visibleCount = CHUNK_SIZE;
        selectedID = null;
        detail = null;
        filterSig.Fire();
        mirror();
        void load();
    }

    function changeScopeFilter(value) {
        if (value === scopeFilter) return;
        scopeFilter = value;
        visibleCount = CHUNK_SIZE;
        selectedID = null;
        detail = null;
        filterSig.Fire();
        mirror();
        void load();
    }

    function toggleProject(value) {
        projectFilter = projectFilter.includes(value)
            ? projectFilter.filter((item) => item !== value)
            : [...projectFilter, value];
        visibleCount = CHUNK_SIZE;
        filterSig.Fire();
        mirror();
    }

    function clearProjects() {
        if (projectFilter.length === 0) return;
        projectFilter = [];
        visibleCount = CHUNK_SIZE;
        filterSig.Fire();
        mirror();
    }

    /* ---------- editor ---------- */
    function bodyFromPlan(plan) {
        return bodyWithoutSteps(plan.body).replace(/^#\s+.*(?:\r?\n)+/, "").trim();
    }

    function openNewPlan() {
        editorID = null;
        editorSession = bundle.getSessionId();
        editorTitleEd.SetText("");
        editorBodyEd.SetText("");
        editorStepEds = [ctx.CreateEditor("")];
        editorError = "";
        editorOpen = true;
        editorSig.Fire();
    }

    function openEditPlan(plan) {
        editorID = plan.id;
        editorSession = plan.sessionID;
        editorTitleEd.SetText(plan.title);
        editorBodyEd.SetText(bodyFromPlan(plan));
        editorStepEds =
            plan.steps.length > 0 ? plan.steps.map((step) => ctx.CreateEditor(step.text)) : [ctx.CreateEditor("")];
        editorError = "";
        editorOpen = true;
        editorSig.Fire();
    }

    function closeEditor() {
        if (saving) return;
        editorOpen = false;
        editorError = "";
        editorSig.Fire();
    }

    function addEditorStep() {
        editorStepEds.push(ctx.CreateEditor(""));
        editorSig.Fire();
    }

    function removeEditorStep(index) {
        const next = editorStepEds.filter((_, cursor) => cursor !== index);
        editorStepEds = next.length > 0 ? next : [ctx.CreateEditor("")];
        editorSig.Fire();
    }

    function moveEditorStep(index, delta) {
        const next = [...editorStepEds];
        const destination = index + delta;
        if (destination < 0 || destination >= next.length) return;
        const [item] = next.splice(index, 1);
        next.splice(destination, 0, item);
        editorStepEds = next;
        editorSig.Fire();
    }

    async function saveEditor() {
        // The panel creates plans in its routed session; the page only edits a
        // plan that already exists, so its own session is the owner.
        const sid = editorSession ?? bundle.getSessionId();
        if (!sid) {
            Toast.Error(T("toast.noSession"));
            return;
        }
        const title = editorTitleEd.Text().trim();
        const steps = editorStepEds.map((ed) => ed.Text().trim()).filter(Boolean);
        if (!title) {
            editorError = T("editor.titleRequired");
            editorSig.Fire();
            return;
        }
        if (steps.length === 0) {
            editorError = T("editor.stepsRequired");
            editorSig.Fire();
            return;
        }
        const contextText = editorBodyEd.Text().trim();
        const parts = [`# ${title}`];
        if (contextText) parts.push("", contextText);
        parts.push("", "## Passos", "", ...steps.map((step) => `- [ ] ${step}`));
        const body = parts.join("\n");
        const editing = Boolean(editorID);
        saving = true;
        editorError = "";
        filterSig.Fire();
        editorSig.Fire();
        try {
            const result = await api.save({
                id: editorID ?? undefined,
                title,
                body,
                steps,
                sessionID: sid,
                locale: localeTag(),
            });
            if (!result?.ok) throw new Error(result?.error ?? T("toast.createError"));
            if (result.plan) {
                selectedID = result.plan.id;
                detail = result.plan;
                ensureWorkItem(result.plan);
            }
            editorOpen = false;
            await load();
            Toast.Success(editing ? T("toast.updated") : T("toast.created"));
        } catch (cause) {
            editorError = errorMessage(cause);
            showError(editing ? T("toast.updateError") : T("toast.createError"), cause);
        } finally {
            saving = false;
            filterSig.Fire();
            editorSig.Fire();
            selSig.Fire();
            mirror();
        }
    }

    /* ---------- detail menu ---------- */
    async function openDetailMenu(plan) {
        const items = [];
        if (plan.status === "active" || plan.status === "running") {
            items.push({ id: "done", title: T("markDone"), icon: "circle-check", enabled: !saving });
            items.push({ id: "archived", title: T("archive"), icon: "outline-hexagonal-warning", enabled: !saving });
        } else {
            items.push({ id: "active", title: T("reopen"), icon: "arrow-undo-down", enabled: !saving });
        }
        if (canMove(plan)) {
            items.push({ id: "move", title: T("moveToSession"), enabled: !saving });
        }
        items.push({ kind: "separator" });
        items.push({ id: "edit", title: T("editPlan"), icon: "edit" });
        items.push({ id: "remove", title: T("remove"), icon: "trash", danger: true, enabled: !saving });
        const picked = await Menu.OpenAsync({ anchorKey: K("detail-more"), items });
        if (!picked) return;
        if (picked === "done" || picked === "archived" || picked === "active") void changeStatus(picked);
        else if (picked === "move") void moveCurrent();
        else if (picked === "edit") openEditPlan(plan);
        else if (picked === "remove") void removeCurrent();
    }

    /* ---------- render helpers ---------- */
    function statusPill(status) {
        const tone = STATUS_TONES[status];
        return ui.pill({ text: T(`status.${status}`), ...(tone ? { tone } : {}) });
    }

    // The progress track with its done and doing segments. Grow ratios give
    // the widths without percentage strings; the remainder fills the track.
    function progressBar(plan) {
        const { done, doing, total } = progressOf(plan);
        const donePct = percent(done, total);
        const doingPct = percent(doing, total);
        return ui.row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
            ui.box({ grow: donePct, h: 5, fill: "status-success" }),
            ui.box({ grow: doingPct, h: 5, fill: "status-info" }),
            ui.box({ grow: Math.max(0, 100 - donePct - doingPct), h: 5 }),
        ]);
    }

    function runButton(view, plan) {
        const executing = isExecuting(plan);
        return ui.iconButton({
            key: K(`run-${plan.id}`),
            icon: executing ? "plan-pause" : "outline-video",
            label: executing ? T("pause") : T("execute"),
            help: executing ? T("pause") : T("execute"),
            variant: "ghost-muted",
            size: "small",
            disabled: runDisabled(plan),
            pressed: executing,
            onPress: view.Handler(() => void toggleRun(plan)),
        });
    }

    function card(view, plan) {
        const cardKey = K(`card-${plan.id}`);
        const showRun = plan.status === "active" || plan.status === "running";
        const topRow = ui.row({ w: "full", gap: 8, align: "center" }, [
            statusPill(plan.status),
            ui.text(formatDate(plan.updatedAt), { size: 11, color: "text-faint", grow: 1, noWrap: true }),
        ]);
        const children = [
            topRow,
            ui.text(plan.title, { size: 13, weight: "medium", color: "text-strong", wrap: true }),
        ];
        if (scope() !== "session") {
            children.push(ui.text(`${T("session")}: ${shortSession(plan.sessionID)}`, { size: 11, color: "text-weaker" }));
        }
        children.push(
            ui.row({ w: "full", gap: 8, align: "center" }, [
                showRun ? runButton(view, plan) : null,
                progressBar(plan),
                ui.text(progressLabel(plan), { size: 11, color: "text-muted", noWrap: true }),
            ])
        );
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
                focusable: true,
                label: plan.title,
                onPress: view.Handler((event) => {
                    // The run button nests inside the card: ignore presses
                    // that came from a nested element (its own key), else
                    // both the action and the selection fire.
                    if (event?.key !== undefined && event.key !== cardKey) return;
                    select(plan);
                }),
            },
            children
        );
    }

    /* ---------- list view ---------- */
    function toggleButton(view, key, label, active, onPress) {
        return ui.button({
            key,
            text: label,
            size: "small",
            variant: active ? "contrast" : "ghost-muted",
            pressed: active,
            onPress: view.Handler(onPress),
        });
    }

    function buildList(view) {
        const filtered = filteredPlans();
        const ordered = orderedPlans();
        const q = query.Text().trim();

        // Header: icon + title (panel), count, then the actions.
        const headChildren = [];
        if (!modal) {
            headChildren.push(
                ui.icon("checklist", { size: 16, color: "text-weak" }),
                ui.text(T("title"), { size: 15, weight: "semibold", color: "text-strong" })
            );
        }
        const countParts = [T("plans.showing", { count: filtered.length })];
        if (total !== null && total !== filtered.length) countParts.push(T("plans.total", { count: total }));
        headChildren.push(ui.text(countParts.join(" · "), { size: 12, color: "text-faint" }));
        headChildren.push(ui.box({ grow: 1 }));
        if (!modal) {
            headChildren.push(
                ui.button({
                    key: K("new-plan"),
                    text: T("newPlan"),
                    icon: "plus",
                    size: "small",
                    variant: "contrast",
                    onPress: view.Handler(() => openNewPlan()),
                }),
                ui.iconButton({
                    key: K("save-last"),
                    icon: "download",
                    label: T("saveLast"),
                    help: T("saveLast.tooltip"),
                    variant: "ghost-muted",
                    size: "small",
                    disabled: saving,
                    onPress: view.Handler(() => void saveLast()),
                })
            );
        }
        headChildren.push(
            ui.iconButton({
                key: K("refresh"),
                icon: "outline-rotate-clockwise",
                label: T("refresh"),
                variant: "ghost-muted",
                size: "small",
                onPress: view.Handler(() => void load()),
            })
        );
        const head = ui.row({ w: "full", gap: 8, align: "center" }, headChildren);

        // Filters: search, project combo (overlay), scope + status toggles.
        const filterChildren = [
            ui.field({
                key: K("search"),
                editor: query,
                label: T("search.label"),
                placeholder: T("search.placeholder"),
                icon: "magnifying-glass",
                grow: 1,
                clearable: true,
            }),
        ];
        if (modal && projectOptions().length > 1) {
            filterChildren.push(
                ui.button({
                    key: K("filter-btn-project"),
                    text:
                        projectFilter.length === 0
                            ? T("filter.projects.placeholder")
                            : T("filter.projects.selected", { count: projectFilter.length }),
                    size: "small",
                    variant: projectFilter.length > 0 ? "contrast" : "ghost-muted",
                    menuTrigger: true,
                    onPress: view.Handler(() => {
                        Popover.Open({
                            id: bundle.comboPopoverId,
                            anchorKey: K("filter-btn-project"),
                            triggerKey: K("filter-btn-project"),
                        });
                    }),
                })
            );
        }
        if (!modal) {
            filterChildren.push(
                ui.row({ gap: 4 }, [
                    toggleButton(view, K("scope-session"), T("scope.session"), scopeFilter === "session", () => changeScopeFilter("session")),
                    toggleButton(view, K("scope-project"), T("scope.project"), scopeFilter === "project", () => changeScopeFilter("project")),
                ])
            );
        }
        filterChildren.push(
            ui.row({ gap: 4 }, [
                toggleButton(view, K("status-active"), T("filter.active"), statusFilter === "active", () => changeStatusFilter("active")),
                toggleButton(view, K("status-done"), T("filter.done"), statusFilter === "done", () => changeStatusFilter("done")),
                toggleButton(view, K("status-all"), T("filter.all"), statusFilter === "all", () => changeStatusFilter("all")),
            ])
        );
        const filters = ui.row({ w: "full", gap: 8, align: "center", wrap: true }, filterChildren);

        const children = [head, filters];
        if (error !== "") {
            children.push(
                ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
                    ui.text(error, { size: 13, color: "status-danger-strong", wrap: true }),
                ])
            );
        }

        if (loading && filtered.length === 0) {
            children.push(
                ui.row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
                    ui.loader({ size: 16 }),
                    ui.text(T("loading"), { size: 13, color: "text-weak" }),
                ])
            );
        } else if (filtered.length === 0) {
            children.push(
                ui.col({ w: "full", gap: 4, align: "center", py: 24 }, [
                    ui.icon("file-document", { size: 24, color: "icon-weaker" }),
                    ui.text(q ? T("empty.search") : T("empty.title"), { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
                    ui.text(q ? T("empty.searchHint") : T("empty.hint"), { size: 12, color: "text-weak", textAlign: "center" }),
                ])
            );
        } else {
            // The legacy chunked scroll, restored: plain rows grow CHUNK_SIZE
            // at a time and load more as the reader nears the bottom. Plain
            // rows also keep plugin-owned icons working — the host does not
            // resolve them inside virtualList rows.
            const slice = ordered.slice(0, visibleCount);
            const rows = [];
            slice.forEach((plan, index) => {
                if (modal && (index === 0 || projectKeyOf(slice[index - 1]) !== projectKeyOf(plan))) {
                    rows.push(
                        ui.text(projectSectionLabel(projectKeyOf(plan)), { size: 11, weight: "medium", color: "text-weak", pt: 6 })
                    );
                }
                rows.push(card(view, plan));
            });
            children.push(
                ui.col({
                    key: K("plans-list"),
                    w: "full",
                    grow: 1,
                    gap: 6,
                    scrollY: true,
                    focusable: true,
                    onScroll: view.Handler((event) => {
                        if (visibleCount < ordered.length && (event?.fy ?? 0) > 0.85) {
                            visibleCount += CHUNK_SIZE;
                            listSig.Fire();
                        }
                    }),
                }, rows)
            );
        }

        // Click-to-focus fix (fieldlab V16): a `ui.row` as DIRECT child of a
        // filled col kills pointer-focus on its editors; one plain col between
        // the filled root and the rows restores it with identical spacing.
        return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12 }, [
            ui.col({ w: "full", grow: 1, gap: 10 }, children),
        ]);
    }

    /* ---------- detail view ---------- */
    function buildDetailHead(view, plan) {
        const body = bodyWithoutSteps(plan.body);

        const backRow = ui.row({ w: "full" }, [
            ui.button({
                key: K("detail-back"),
                text: T("back"),
                icon: "arrow-left",
                size: "small",
                variant: "ghost-muted",
                onPress: view.Handler(() => back()),
            }),
        ]);

        const headRow = ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(plan.title, { size: 16, weight: "semibold", color: "text-strong", grow: 1, wrap: true }),
            statusPill(plan.status),
        ]);

        // Meta: id + copy, project, work item link, dates, session.
        const metaChildren = [
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.text(`${T("id")}:`, { size: 12, color: "text-weak" }),
                ui.text(plan.id, { size: 12, mono: true, grow: 1, truncate: true }),
                ui.iconButton({
                    key: K("detail-copy-id"),
                    icon: "copy",
                    label: T("copyID"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: view.Handler(() => void copyID(plan.id)),
                }),
            ]),
            ui.text(`${T("project")}: ${projectLabelFor(plan)}`, { size: 12, color: "text-weak" }),
        ];
        if (plan.workItemID) {
            const itemID = plan.workItemID;
            const label = ui.text(`${T("plan.workItem")}:`, { size: 12, color: "text-weak" });
            // The deep link needs the overlay's work screen; while the surface
            // is not wired (init.js stage 1) the id shows as plain text.
            if (planWorkItem && typeof bundle.onOpenWorkItem === "function") {
                metaChildren.push(
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        label,
                        ui.button({
                            key: K("detail-work-item"),
                            text: planWorkItem.title,
                            size: "small",
                            variant: "ghost",
                            onPress: view.Handler(() => bundle.onOpenWorkItem(itemID, planWorkItem)),
                        }),
                    ])
                );
            } else {
                const note = [ui.text(itemID, { size: 12, mono: true })];
                if (workItemMissing) note.push(ui.text(T("plan.workItemMissing"), { size: 12, color: "status-warning" }));
                metaChildren.push(ui.row({ w: "full", gap: 6, align: "center" }, [label, ...note]));
            }
        }
        metaChildren.push(ui.text(`${T("created")}: ${formatDate(plan.createdAt)}`, { size: 12, color: "text-weak" }));
        metaChildren.push(ui.text(`${T("updated")}: ${formatDate(plan.updatedAt)}`, { size: 12, color: "text-weak" }));
        if (plan.completedAt) {
            metaChildren.push(ui.text(`${T("completed")}: ${formatDate(plan.completedAt)}`, { size: 12, color: "text-weak" }));
        }
        metaChildren.push(ui.text(`${T("session")}: ${plan.sessionID}`, { size: 12, mono: true, color: "text-weak" }));
        if (modal) {
            metaChildren.push(
                ui.button({
                    key: K("detail-open-session"),
                    text: T("openSession"),
                    icon: "arrow-up-right",
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => openSessionTab(ctx, plan.sessionID, bundle.getServer() ?? "", bundle.closeOverlay)),
                })
            );
        }
        const meta = ui.col({ w: "full", gap: 4 }, metaChildren);

        const progressRow = ui.row({ w: "full", gap: 8, align: "center" }, [
            progressBar(plan),
            ui.text(progressLabel(plan), { size: 11, color: "text-muted", noWrap: true }),
        ]);

        // Actions: run/pause for active plans, the More menu at the end.
        const actionChildren = [];
        if (plan.status === "active" || plan.status === "running") {
            const executing = isExecuting(plan);
            actionChildren.push(
                ui.button({
                    key: K("detail-run"),
                    text: executing ? T("pause") : T("execute"),
                    ...(executing ? { icon: "plan-pause" } : { icon: "outline-video" }),
                    size: "small",
                    variant: "contrast",
                    disabled: runDisabled(plan),
                    onPress: view.Handler(() => void toggleRun(plan)),
                })
            );
        }
        actionChildren.push(
            ui.box({ grow: 1 }),
            ui.iconButton({
                key: K("detail-more"),
                icon: "outline-dots",
                label: T("detail.more"),
                variant: "ghost-muted",
                size: "small",
                menuTrigger: true,
                onPress: view.Handler(() => void openDetailMenu(plan)),
            })
        );
        const actions = ui.row({ w: "full", gap: 8, align: "center" }, actionChildren);

        return { backRow, headRow, meta, progressRow, actions };
    }

    // The body and the steps panes split vertically: the body keeps the
    // persisted height (the legacy steps pane height, inverted), and the host
    // owns the divider while it drags. `onResize` persists WITHOUT firing a
    // signal — the stale `size` self-heals on the next rebuild.
    function buildDetailPanes(view, plan) {
        const body = bodyWithoutSteps(plan.body);

        const bodyPane = ui.col({ w: "full", grow: 1, gap: 6, scrollY: true }, [
            body ? ui.text(T("plan"), { size: 12, weight: "semibold", color: "text-base" }) : null,
            body ? ui.markdown({ source: body, size: 13, selectable: true }) : null,
        ]);

        const stepRows =
            plan.steps.length === 0
                ? [ui.text(T("noSteps"), { size: 12, color: "text-muted" })]
                : plan.steps.map((step) => {
                    const states = STEP_STATUSES.map((value) =>
                        ui.iconButton({
                            key: K(`step-${step.id}-${value}`),
                            icon: STEP_ICONS[value],
                            label: T(`step.${value}`),
                            help: T(`step.${value}`),
                            variant: "ghost-muted",
                            size: "small",
                            disabled: saving,
                            pressed: step.status === value,
                            onPress:
                                value === step.status
                                    ? undefined
                                    : view.Handler(() => void setStepStatus(step, value)),
                        })
                    );
                    return ui.row({ w: "full", gap: 4, align: "center" }, [
                        ui.row({ gap: 2 }, states),
                        ui.text(step.text, {
                            key: K(`step-text-${step.id}`),
                            size: 13,
                            grow: 1,
                            wrap: true,
                            focusable: true,
                            label: `${step.id} · ${T("step.copyId")}`,
                            help: `${step.id} · ${T("step.copyId")}`,
                            ...(step.status === "done" ? { color: "text-muted" } : {}),
                            ...(step.status === "doing" ? { color: "status-info" } : {}),
                            onPress: view.Handler(() => void copyStepID(step.id)),
                        }),
                    ]);
                });

        const stepsPane = ui.col({ w: "full", grow: 1, gap: 6, scrollY: true }, [
            ui.text(T("steps"), { size: 12, weight: "semibold", color: "text-base" }),
            ...stepRows,
        ]);

        return ui.splitPane(
            {
                key: K("detail-split"),
                w: "full",
                grow: 1,
                dir: "vertical",
                size: bodyHeight,
                minSize: BODY_HEIGHT_MIN,
                onResize: view.Handler((event) => {
                    const size = typeof event?.size === "number" ? event.size : null;
                    if (size !== null && size > 0) bodyHeight = size;
                }),
            },
            [bodyPane, stepsPane]
        );
    }

    function buildDetail(view, plan) {
        const parts = buildDetailHead(view, plan);
        return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, [
            parts.backRow,
            parts.headRow,
            parts.meta,
            parts.progressRow,
            parts.actions,
            buildDetailPanes(view, plan),
        ]);
    }

    /* ---------- main render ---------- */
    function render(view) {
        // s8: Memo wrap removed — cached node loses pointer-click focus;
        // version stays as a reactive tracking guard only.
        const version = `${mode}:${localeId()}:${listSig.Version()}:${filterSig.Version()}:${selSig.Version()}:${editorSig.Version()}:${execSig.Version()}`;
        void version;
        return buildBody(view);
    }

    function buildBody(view) {
        const base = selectedID && detail ? buildDetail(view, detail) : buildList(view);
        if (!editorOpen) return base;
        // The editor is a pinned box over the surface (never a dialog: that
        // would close the overlay it was opened from).
        return ui.col({ w: "full", h: "full" }, [base, buildEditor(view)]);
    }

    /* ---------- editor render ---------- */
    function buildEditor(view) {
        const editing = Boolean(editorID);
        const stepRows = editorStepEds.map((ed, index) =>
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.field({
                    key: K(`editor-step-${index}`),
                    editor: ed,
                    label: `${T("stepsLabel")} ${index + 1}`,
                    grow: 1,
                }),
                ui.button({
                    key: K(`editor-step-up-${index}`),
                    text: "↑",
                    label: T("moveUp"),
                    size: "small",
                    variant: "ghost-muted",
                    disabled: index === 0,
                    onPress: view.Handler(() => moveEditorStep(index, -1)),
                }),
                ui.button({
                    key: K(`editor-step-down-${index}`),
                    text: "↓",
                    label: T("moveDown"),
                    size: "small",
                    variant: "ghost-muted",
                    disabled: index === editorStepEds.length - 1,
                    onPress: view.Handler(() => moveEditorStep(index, 1)),
                }),
                ui.iconButton({
                    key: K(`editor-step-remove-${index}`),
                    icon: "close",
                    label: T("removeStep"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: view.Handler(() => removeEditorStep(index)),
                }),
            ])
        );

        return ui.box(
            {
                key: K("editor"),
                pin: { left: 16, top: 16, right: 16, bottom: 16 },
                fill: "surface-1",
                border: "border-weak",
                shadow: "overlay",
                radius: 10,
                pad: 14,
                gap: 10,
                scrollY: true,
            },
            [
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.text(editing ? T("editPlan") : T("newPlan"), { size: 15, weight: "semibold", color: "text-strong", grow: 1 }),
                    ui.iconButton({
                        key: K("editor-close"),
                        icon: "close",
                        label: T("cancel"),
                        variant: "ghost-muted",
                        size: "small",
                        onPress: view.Handler(() => closeEditor()),
                    }),
                ]),
                ui.col({ w: "full", gap: 4 }, [
                    ui.text(T("titleLabel"), { size: 12, color: "text-weak" }),
                    ui.field({ key: K("editor-title"), editor: editorTitleEd }),
                ]),
                ui.col({ w: "full", gap: 4 }, [
                    ui.text(T("bodyLabel"), { size: 12, color: "text-weak" }),
                    ui.field({ key: K("editor-body"), editor: editorBodyEd, placeholder: T("bodyHint"), multiline: true, h: 120 }),
                    ui.text(T("bodyHint"), { size: 11, color: "text-weaker" }),
                ]),
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.text(T("stepsLabel"), { size: 12, color: "text-weak", grow: 1 }),
                    ui.button({
                        key: K("editor-add-step"),
                        text: T("addStep"),
                        icon: "plus",
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => addEditorStep()),
                    }),
                ]),
                ui.col({ w: "full", gap: 6 }, stepRows),
                editorError !== ""
                    ? ui.box({ w: "full", pad: 8, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
                        ui.text(editorError, { size: 12, color: "status-danger-strong", wrap: true }),
                    ])
                    : null,
                ui.row({ w: "full", gap: 8, justify: "end" }, [
                    ui.button({
                        key: K("editor-cancel"),
                        text: T("cancel"),
                        size: "small",
                        variant: "ghost",
                        disabled: saving,
                        onPress: view.Handler(() => closeEditor()),
                    }),
                    ui.button({
                        key: K("editor-save"),
                        text: T("savePlan"),
                        size: "small",
                        variant: "contrast",
                        loading: saving,
                        onPress: view.Handler(() => void saveEditor()),
                    }),
                ]),
            ]
        );
    }

    /* ---------- project filter popover (overlay only) ---------- */
    const comboSearch = ctx.CreateEditor("");

    function renderComboPopover(view) {
        const version = `${localeId()}:${comboSearch.Version()}:${filterSig.Version()}:${listSig.Version()}`;
        void version; // s8: tracking guard only; Memo wrap removed (pointer-focus killer)
        return buildComboPopover(view);
    }

    function buildComboPopover(view) {
        const q = comboSearch.Text().trim().toLowerCase();
        const options = projectOptions().filter((opt) => !q || opt.toLowerCase().includes(q));
        const rows =
            options.length === 0
                ? [ui.text(T("filter.none"), { size: 13, color: "text-weak", py: 8, px: 8 })]
                : options.map((opt) =>
                    ui.checkbox({
                        key: K(`combo-opt-project-${opt}`),
                        text: projectSectionLabel(opt),
                        description: opt,
                        checked: projectFilter.includes(opt),
                        onChange: view.Handler(() => toggleProject(opt)),
                    })
                );
        // Same surface rule as the notes combo popovers: the popover shell does
        // not paint a background, so the content must (opaque fill + border).
        return ui.col({ w: "full", gap: 6, pad: 8, fill: "surface-1", border: "border-weak", radius: 8, shadow: "floating" }, [
            ui.field({ key: K("combo-search-project"), editor: comboSearch, placeholder: T("filter.searchPlaceholder"), icon: "magnifying-glass" }),
            ui.col({ w: "full", gap: 4, maxH: 240, scrollY: true }, rows),
            ui.row({ w: "full", justify: "end" }, [
                ui.button({
                    key: K("combo-clear-project"),
                    text: T("filter.clear"),
                    size: "small",
                    variant: "ghost",
                    disabled: projectFilter.length === 0,
                    onPress: view.Handler(() => clearProjects()),
                }),
            ]),
            ui.text(T("filter.projects.label"), { size: 11, color: "text-weaker" }),
        ]);
    }

    /* ---------- triggers ---------- */
    // The query is a client-side filter: redraw immediately, mirror the store
    // on a debounce (the legacy refetched nothing on query).
    let searchTimer = null;
    query.Changed.Connect(() => {
        visibleCount = CHUNK_SIZE;
        filterSig.Fire();
        if (searchTimer) task.cancel(searchTimer);
        searchTimer = task.delay(0.25, () => {
            searchTimer = null;
            mirror();
        });
    });

    // Slow poll while the surface stays on screen: the agent writes to the DB
    // from the server process, so refresh without a user action. task.delay
    // takes SECONDS and re-arms itself.
    function poll() {
        task.delay(3, () => {
            if (bundle.isActive() && !loading) void load(true);
            poll();
        });
    }
    poll();

    // Keep the server context's locale in sync so /save-plan messages follow
    // the interface language (EN-US is the fallback). The page has no routed
    // session; the panel's routed session owns the stored locale.
    if (!modal) {
        const syncLocale = () => {
            void api.setLocale(localeTag()).catch(() => undefined);
        };
        syncLocale();
        I18n.Changed.Connect(() => syncLocale());
        Sessions.RoutedChanged.Connect(() => syncLocale());
    }

    return {
        render,
        load,
        hydrate,
        renderComboPopover,
        getLoading: () => loading,
    };
}

module.exports = { createPlansBody, VIEW_INITIAL };

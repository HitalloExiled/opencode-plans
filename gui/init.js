// Plans window half (Psychoscript) — the session panel and the global overlay.
//
// The panel shows the routed session's plans (scoped like the legacy panel).
// The overlay is the global surface the legacy mounted on window.bottom: the
// header pill (Produtos | Planos) opens it on a screen; its server picker
// chooses whose plans.db loads (persisted across windows, falling back to the
// window's server); the work screen (work.js) and the plans screen (body.js in
// modal mode) share the bodies with the panel.
//
// The four dialogs (product, work item, AI and plan pickers) live in
// dialogs.js. Dialog.Open closes the sibling dialogs of the same plugin, so a
// dialog opened on top of the overlay takes it down: init.js wraps the open
// functions (overlayWasOpen) and every close reports back through
// onDialogClosed, which brings the overlay back.
//
// Static-title contributions (command, menu item, panel, dialogs) are
// re-registered on locale change (withdraw + re-add, the official pattern).
// The picker dialogs carry a dynamic title (the AI action, the item being
// planned), so they re-register on every open — the notes form pattern.
// Slots and popovers have dynamic render functions and are registered once.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const { createRpc } = require("./rpc");
const { createExecution } = require("./execution");
const { createPlansBody } = require("./body");
const { createWorkBody } = require("./work");
const { createDialogs } = require("./dialogs");
const { createPlanPill } = require("./pill");

module.exports = plugin.defineWindow((ctx) => {
    const { Sessions, Server, Servers, Store, Dialog, Layout, I18n } = ctx.services;

    const T = (key, args) => I18n.T(key, args);

    /* ---------- routed session bindings ---------- */

    function getPanelServer() {
        const routed = Sessions.Routed();
        return routed ? routed.serverId : null;
    }

    function getDirectory() {
        const routed = Sessions.Routed();
        return routed ? routed.directory ?? "" : "";
    }

    function getSessionId() {
        const routed = Sessions.Routed();
        return routed ? routed.id : undefined;
    }

    // The new contract's Session has no projectName, so the routed project's
    // name resolves asynchronously: one fetch per server, cached for the
    // window's life. Cards fall back to the plan's directory basename until
    // it lands.
    const projectNames = new Map(); // serverId -> Map(`id:…` / `dir:…` -> name)

    async function loadProjectNames(serverId) {
        try {
            const res = await Server.RequestAsync(
                "GET",
                "/api/project",
                undefined,
                serverId ? { server: serverId } : undefined,
            );
            if (!res.ok || !Array.isArray(res.json)) return;
            const cache = projectNames.get(serverId);
            if (!cache) return;
            for (const project of res.json) {
                const name = (project.name ?? "").trim();
                if (!name) continue;
                if (project.id) cache.set(`id:${project.id}`, name);
                if (project.canonical) cache.set(`dir:${project.canonical}`, name);
            }
        } catch {
            // The cards fall back to the basename; nothing to report.
        }
    }

    function projectNameCache(serverId) {
        let cache = projectNames.get(serverId);
        if (!cache) {
            cache = new Map();
            projectNames.set(serverId, cache);
            void loadProjectNames(serverId);
        }
        return cache;
    }

    function getProjectName() {
        const routed = Sessions.Routed();
        if (!routed) return "";
        const cache = projectNameCache(routed.serverId);
        if (routed.projectId) {
            const byId = cache.get(`id:${routed.projectId}`);
            if (byId) return byId;
        }
        if (routed.directory) {
            const byDir = cache.get(`dir:${routed.directory}`);
            if (byDir) return byDir;
        }
        return "";
    }

    /* ---------- overlay server ---------- */

    // The overlay picks its own server (persisted across windows and
    // restarts), falling back to the window's current server.
    const overlayServer = Store.Value("overlay-server", "");

    function getOverlayServer() {
        const stored = overlayServer.Get();
        if (stored) return stored;
        return Servers.Current() ?? null;
    }

    /* ---------- overlay state ---------- */

    const overlaySig = ctx.CreateSignal();
    const productSig = ctx.CreateSignal();
    // The selected product persists between openings (the legacy
    // productSelection store).
    const productSel = Store.Value("work-product", "");

    let overlayMode = "work";    // "work" | "plans" — the overlay's screen
    let overlayWasOpen = false;  // a dialog covered the overlay
    let pendingWorkItem = null;  // deep link from a plan card
    let workStarted = false;     // the work body has mounted once

    let products = [];           // the overlay server's product list
    let productsLoaded = false;
    let emptyPrompted = false;   // the create dialog was offered once

    /* ---------- shared handles ---------- */

    const execution = createExecution(ctx);

    // The third argument is the request-location scope: without it every panel
    // call lands on the server's default project and scope "session" comes back
    // empty (and save would file plans under the wrong project). The routed
    // session's directory resolves the project the plans belong to.
    const panelApi = createRpc(Server, getPanelServer, getDirectory);
    // The overlay is global: no location scope — every plan and every product.
    const overlayApi = createRpc(Server, getOverlayServer);

    /* ---------- product list (owned by the overlay) ---------- */

    function selectProduct(id) {
        productSel.Set(id);
        // The work body keeps host-owned editors (the settings tab): sync them
        // on every switch, exactly like the legacy product effect.
        if (workStarted) workBody.syncProduct();
        productSig.Fire();
    }

    function upsertProduct(product) {
        const exists = products.some((entry) => entry.id === product.id);
        products = exists
            ? products.map((entry) => (entry.id === product.id ? product : entry))
            : [...products, product];
        productSig.Fire();
    }

    function removeProduct(id) {
        const remaining = products.filter((entry) => entry.id !== id);
        products = remaining;
        // The legacy overlay always lands on the first remaining product.
        if (remaining.length > 0) selectProduct(remaining[0].id);
        else productSel.Set("");
        productSig.Fire();
        maybePromptEmpty();
    }

    async function refreshProducts() {
        productsLoaded = false;
        try {
            const list = await overlayApi.listProducts({});
            products = Array.isArray(list) ? list : [];
        } catch {
            products = [];
        }
        productsLoaded = true;
        if (products.length > 0) {
            emptyPrompted = false;
            const id = productSel.Get();
            // Resolve a missing/stale selection to the first product.
            if (!id || !products.some((entry) => entry.id === id)) selectProduct(products[0].id);
        }
        productSig.Fire();
        maybePromptEmpty();
    }

    // With no product at all there is nothing to pick from: offer the create
    // dialog once per empty episode, then land on Configurações. The legacy
    // overlay mounts while open, so the prompt belongs to an open episode.
    function maybePromptEmpty() {
        if (!productsLoaded || products.length > 0 || emptyPrompted) return;
        if (!Dialog.IsOpen("overlay")) return;
        emptyPrompted = true;
        openProductDialog();
    }

    /* ---------- overlay open/close ---------- */

    /**
     * Open (or move) the overlay. `reload` refreshes the active body; a fresh
     * episode (the overlay was closed) also restarts the empty-product prompt
     * window — the legacy remounts the modal when it opens.
     */
    function openOverlay(mode, reload = true) {
        const wasOpen = Dialog.IsOpen("overlay");
        if (mode) overlayMode = mode;
        overlaySig.Fire();
        if (reload) {
            if (!wasOpen) emptyPrompted = false;
            void refreshProducts();
        }
        if (overlayMode === "work") {
            if (workStarted) {
                // Already mounted: the guard only consumes a pending deep link.
                workBody.mount();
                if (reload) void workBody.load();
            } else {
                workStarted = true;
                workBody.mount(); // first mount loads, syncs and starts polling
            }
        } else if (reload) {
            void overlayPlansBody.load();
        }
        if (!Dialog.IsOpen("overlay")) Dialog.Open("overlay");
    }

    /** Close the overlay for good: opening a session tab or planning an item. */
    function closeOverlay() {
        overlayWasOpen = false;
        if (Dialog.IsOpen("overlay")) Dialog.Close();
    }

    /** A dialog closed on top of the overlay: bring the overlay back. */
    function onDialogClosed() {
        if (!overlayWasOpen) return;
        openOverlay(undefined, false);
    }

    /* ---------- dialog callbacks ---------- */

    function onProductCreated(product) {
        upsertProduct(product);
        selectProduct(product.id);
        openOverlay("work", true);
        workBody.requestTab("settings");
    }

    function onWorkItemCreated() {
        // The overlay comes back with the new item loaded (reload refreshes).
        openOverlay("work", true);
    }

    /** Deep link from a plan card: select the item's product, open Work on it. */
    function openWorkItemDeepLink(itemID, item) {
        selectProduct(item.productID);
        pendingWorkItem = itemID;
        openOverlay("work", true);
    }

    function onServerChange(key) {
        overlayServer.Set(key);
        void refreshProducts();
        if (overlayMode === "work") void workBody.load();
        else void overlayPlansBody.load();
    }

    /* ---------- surfaces ---------- */

    const panelBody = createPlansBody({
        ctx,
        mode: "panel",
        api: panelApi,
        getServer: getPanelServer,
        getDirectory,
        getSessionId,
        getProjectName,
        executionFor: execution.executionFor,
        closeOverlay,
        isActive: () => panelVisible(),
        // The plan detail deep-links its work item into the overlay.
        onOpenWorkItem: openWorkItemDeepLink,
        comboPopoverId: "combo-panel",
    });

    // The overlay's plans screen: every plan, ordered by project, no routed
    // session — execute runs each plan in its own session.
    const overlayPlansBody = createPlansBody({
        ctx,
        mode: "modal",
        api: overlayApi,
        getServer: getOverlayServer,
        getDirectory: () => "",
        getSessionId: () => undefined,
        getProjectName: () => "",
        executionFor: execution.executionFor,
        closeOverlay,
        onOpenWorkItem: openWorkItemDeepLink,
        comboPopoverId: "combo-modal",
        isActive: () => Dialog.IsOpen("overlay") && overlayMode === "plans",
    });

    const workBody = createWorkBody({
        ctx,
        api: overlayApi,
        getServer: getOverlayServer,
        executionFor: execution.executionFor,
        surfaceTarget: execution.surfaceTarget,
        closeOverlay,
        products: () => products,
        productID: () => productSel.Get() || undefined,
        selectProduct,
        upsertProduct,
        removeProduct,
        consumePendingWorkItem: () => {
            const id = pendingWorkItem;
            pendingWorkItem = null;
            return id ?? undefined;
        },
        isActive: () => Dialog.IsOpen("overlay") && overlayMode === "work",
        openProductDialog,
        openWorkItemDialog,
        openAiDialog,
        openPlanDialog,
    });

    const dialogs = createDialogs({
        ctx,
        api: overlayApi,
        getServer: getOverlayServer,
        onProductCreated,
        onWorkItemCreated,
        onDialogClosed,
    });

    /* ---------- dialog registrations and open wrappers ---------- */

    let aiReg = null;
    let planReg = null;

    // The picker titles follow their open context (the AI action, the item
    // being planned) and the spec title is fixed at registration: re-register
    // both right before they open, the notes form pattern.
    function refreshPickerRegs() {
        if (aiReg != null) aiReg.Withdraw();
        if (planReg != null) planReg.Withdraw();
        aiReg = null;
        planReg = null;
        for (const spec of dialogs.specs()) {
            if (spec.id === "ai") aiReg = ctx.AddDialog(spec);
            else if (spec.id === "plan") planReg = ctx.AddDialog(spec);
        }
    }

    // Dialog.Open closes the sibling dialogs, so remember whether the overlay
    // was up before a dialog takes its place; onDialogClosed brings it back.
    function openProductDialog() {
        overlayWasOpen = Dialog.IsOpen("overlay");
        dialogs.openProductDialog();
    }

    function openWorkItemDialog(product) {
        overlayWasOpen = Dialog.IsOpen("overlay");
        // work.js passes the product; the dialog contract takes its id.
        dialogs.openWorkItemDialog(typeof product === "string" ? product : product.id);
    }

    function openAiDialog(input) {
        overlayWasOpen = Dialog.IsOpen("overlay");
        dialogs.setAiContext(input);
        refreshPickerRegs();
        dialogs.openAiDialog();
    }

    function openPlanDialog(input) {
        overlayWasOpen = Dialog.IsOpen("overlay");
        dialogs.setPlanContext(input);
        refreshPickerRegs();
        dialogs.openPlanDialog();
    }

    // Restore each surface's persisted screen (open plan, search, filters);
    // the body mirrors later UI changes back into the store.
    panelBody.hydrate();
    overlayPlansBody.hydrate();

    const pill = createPlanPill({ ctx, execution });

    /* ---------- registration ---------- */

    let commandReg = null;
    let menuItemReg = null;
    let panelReg = null;
    let pillReg = null;
    let overlayReg = null;
    let dialogRegs = [];

    function openPanel(sessionId) {
        Layout.OpenPanel("plans", sessionId ? { sessionId } : undefined);
    }

    function register() {
        if (commandReg != null) commandReg.Withdraw();
        if (menuItemReg != null) menuItemReg.Withdraw();
        if (panelReg != null) panelReg.Withdraw();
        if (pillReg != null) pillReg.Withdraw();
        if (overlayReg != null) overlayReg.Withdraw();
        for (const reg of dialogRegs) reg.Withdraw();
        commandReg = null;
        menuItemReg = null;
        panelReg = null;
        pillReg = null;
        overlayReg = null;
        dialogRegs = [];

        commandReg = ctx.AddCommand({
            id: "open",
            title: T("command.open.title"),
            description: T("command.open.description"),
            group: "general",
            section: "general",
            requiresSession: true,
            run: () => {
                if (Sessions.Routed() == null) return;
                openPanel();
            },
        });

        menuItemReg = ctx.AddMenuItem({
            menu: "session.panel",
            id: "plans",
            // Native panel actions use orders 10-30; plugin tabs go after them.
            order: 41,
            title: T("menu.plans"),
            icon: "checklist",
            run: () => {
                openPanel();
            },
        });

        panelReg = ctx.AddPanel({
            id: "plans",
            title: T("plansTitle"),
            description: T("panel.description"),
            icon: "checklist",
            order: 42,
            tabTitle: () => T("plansTitle"),
            render: (view) => {
                // Safety net: the side region can come back without a signal
                // (strip restore), so load when the tab shows and is dirty.
                if (panelDirty && panelVisible()) {
                    panelDirty = false;
                    panelBody.hydrate();
                    void panelBody.load();
                }
                return panelBody.render(view);
            },
        });

        // The composer pill: shown above the composer when the session is idle
        // with an active plan; one click runs it. Re-registered with the rest
        // so its label follows the locale.
        pillReg = ctx.AddComposerPill(pill.spec());

        // The global overlay: the fullscreen dialog the legacy mounted on
        // window.bottom. Server picker above the active screen.
        overlayReg = ctx.AddDialog({
            id: "overlay",
            title: T("page.title"),
            size: "fullscreen",
            render: (view) => {
                // Re-run on screen and product changes; the bodies carry their
                // own Memo versions underneath.
                overlaySig.Version();
                productSig.Version();
                return renderOverlay(view);
            },
            onDismiss: () => {
                Dialog.Close();
            },
        });

        // The static-title dialogs; the pickers re-register on every open.
        refreshPickerRegs();
        for (const spec of dialogs.specs()) {
            if (spec.id === "ai" || spec.id === "plan") continue;
            dialogRegs.push(ctx.AddDialog(spec));
        }
    }

    register();
    I18n.Changed.Connect(() => {
        register();
    });

    /* ---------- overlay chrome ---------- */

    function serverPickerRow(view) {
        const servers = Servers.List();
        const current = getOverlayServer() ?? "";
        return ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text(T("serverSelect.label"), { size: 12, color: "text-weak" }),
            ui.select({
                key: "overlay-server-select",
                value: current,
                placeholder: T("server.fallback"),
                options: servers.map((entry) => ({ value: entry.key, label: entry.name })),
                onChange: view.Handler((event) => onServerChange(event.value)),
            }),
        ]);
    }

    function renderOverlay(view) {
        const children = [serverPickerRow(view)];
        if (overlayMode === "work") children.push(workBody.render(view));
        else children.push(overlayPlansBody.render(view));
        return ui.col({ key: "overlay-root", w: "full", grow: 1, gap: 10 }, children);
    }

    /* ---------- popovers (dynamic renders: registered once) ---------- */

    ctx.AddPopover({
        id: "combo-panel",
        render: (view, props) => panelBody.renderComboPopover(view, props),
    });

    ctx.AddPopover({
        id: "combo-modal",
        render: (view, props) => overlayPlansBody.renderComboPopover(view, props),
    });

    /* ---------- slots (dynamic renders: registered once) ---------- */

    // The project/location menu entry: a row that opens the side panel. The
    // host mounts the slot inside the menu, only while it is open. Plans keep
    // ONE entry (legacy parity): products live in the overlay's work screen,
    // which the header pill opens.
    const MENU_ROW = Object.freeze({
        w: "full",
        gap: 8,
        align: "center",
        py: 6,
        px: 8,
        radius: 6,
        hover: "surface-hover",
        press: "surface-press",
    });

    ctx.AddSlot({
        id: "location-menu",
        at: "session.location.menu",
        render: (view, props) =>
            ui.row(
                MENU_ROW,
                {
                    key: "plans-location-entry",
                    focusable: true,
                    label: T("menu.plans"),
                    onPress: view.Handler(() => openPanel(props.sessionId)),
                },
                [
                    ui.icon("checklist", { size: 14, color: "text-weak" }),
                    ui.text(T("menu.plans"), { size: 13, color: "text-base" }),
                ],
            ),
    });

    // The header pill: the two-segment selector (Produtos | Planos) in the
    // timeline's title row. Clicking a segment opens the overlay on that
    // screen; with it open, the segment moves the body.
    ctx.AddSlot({
        id: "header-pill",
        at: "session.header",
        order: -10,
        render: (view, props) => {
            if (props.active !== true) return null;
            overlaySig.Version();
            const entries = [
                { mode: "work", label: T("menu.product") },
                { mode: "plans", label: T("menu.plans") },
            ];
            return ui.row(
                { gap: 4, align: "center" },
                { key: "plans-header-pill", label: T("page.title") },
                entries.map((entry) =>
                    ui.button({
                        key: `plans-pill-${entry.mode}`,
                        text: entry.label,
                        size: "small",
                        variant: overlayMode === entry.mode ? "neutral" : "ghost-muted",
                        onPress: view.Handler(() => openOverlay(entry.mode, true)),
                    }),
                ),
            );
        },
    });

    /* ---------- load triggers ---------- */

    function panelVisible() {
        const state = Layout.PanelState("plans");
        return state === "visible" || state === "selected";
    }

    let panelDirty = true;

    Sessions.RoutedChanged.Connect(() => {
        panelDirty = true;
        if (panelVisible()) {
            // The panel remounts per session: restore that session's screen.
            panelBody.hydrate();
            void panelBody.load();
        }
    });

    Server.Connected.Connect(() => {
        panelDirty = true;
        if (panelVisible()) void panelBody.load();
        if (Dialog.IsOpen("overlay")) {
            void refreshProducts();
            if (overlayMode === "work") void workBody.load();
            else void overlayPlansBody.load();
        }
    });

    // Keep the overlay's server picker current when the server list changes.
    Servers.Changed.Connect(() => {
        overlaySig.Fire();
    });

    // Load the panel if its tab survived the reload.
    task.spawn(() => {
        if (panelVisible()) void panelBody.load();
    });
});
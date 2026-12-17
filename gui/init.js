// Plans window half (Psychoscript) — the session panel first.
//
// Stage 1 registers the session surfaces: the Plans side panel (the routed
// session's plans, scoped like the legacy panel), the palette command (no
// keyboard shortcut — the legacy had none), the location-menu entry that
// opens it, and the composer pill that runs the session's active plan.
//
// Stage 2 (next commit) adds the global overlay on top of this wiring: the
// header pill, the products + all-plans screens (work.js, graph.js), the
// four dialogs and the overlay's server picker.
//
// Static-title contributions (command, menu item, panel, composer pill) are
// re-registered on locale change (withdraw + re-add, the official pattern).
// Slots and popovers have dynamic render functions and are registered once.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const { createRpc } = require("./rpc");
const { createExecution } = require("./execution");
const { createPlansBody } = require("./body");
const { createPlanPill } = require("./pill");

module.exports = plugin.defineWindow((ctx) => {
    const { Sessions, Server, Layout, I18n } = ctx.services;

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

    /* ---------- shared handles ---------- */

    const execution = createExecution(ctx);

    // The third argument is the request-location scope: without it every panel
    // call lands on the server's default project and scope "session" comes back
    // empty (and save would file plans under the wrong project). The routed
    // session's directory resolves the project the plans belong to.
    const panelApi = createRpc(Server, getPanelServer, getDirectory);

    const panelBody = createPlansBody({
        ctx,
        mode: "panel",
        api: panelApi,
        getServer: getPanelServer,
        getDirectory,
        getSessionId,
        getProjectName,
        executionFor: execution.executionFor,
        // Stage 1 ships the session panel; the overlay lands in the next
        // commit. The no-op keeps the contract whole, and while
        // onOpenWorkItem is unset the plan detail shows the work-item id
        // instead of the deep-link button.
        closeOverlay: () => {},
        isActive: () => panelVisible(),
        comboPopoverId: "combo-panel",
    });

    const pill = createPlanPill({ ctx, execution });

    /* ---------- registration ---------- */

    let commandReg = null;
    let menuItemReg = null;
    let panelReg = null;
    let pillReg = null;

    function openPanel(sessionId) {
        Layout.OpenPanel("plans", sessionId ? { sessionId } : undefined);
    }

    function register() {
        if (commandReg != null) commandReg.Withdraw();
        if (menuItemReg != null) menuItemReg.Withdraw();
        if (panelReg != null) panelReg.Withdraw();
        if (pillReg != null) pillReg.Withdraw();
        commandReg = null;
        menuItemReg = null;
        panelReg = null;
        pillReg = null;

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
                    void panelBody.load();
                }
                return panelBody.render(view);
            },
        });

        // The composer pill: shown above the composer when the session is idle
        // with an active plan; one click runs it. Re-registered with the rest
        // so its label follows the locale.
        pillReg = ctx.AddComposerPill(pill.spec());
    }

    register();
    I18n.Changed.Connect(() => {
        register();
    });

    /* ---------- popover (dynamic render: registered once) ---------- */

    ctx.AddPopover({
        id: "combo-panel",
        render: (view, props) => panelBody.renderComboPopover(view, props),
    });

    /* ---------- slots (dynamic renders: registered once) ---------- */

    // The project/location menu entry: a row that opens the side panel. The
    // host mounts the slot inside the menu, only while it is open. Plans keep
    // ONE entry (legacy parity): products live in the overlay's work screen,
    // which stage 2 adds.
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

    /* ---------- load triggers ---------- */

    function panelVisible() {
        const state = Layout.PanelState("plans");
        return state === "visible" || state === "selected";
    }

    let panelDirty = true;

    Sessions.RoutedChanged.Connect(() => {
        panelDirty = true;
        if (panelVisible()) void panelBody.load();
    });

    Server.Connected.Connect(() => {
        panelDirty = true;
        if (panelVisible()) void panelBody.load();
    });

    // Load the panel if its tab survived the reload.
    task.spawn(() => {
        if (panelVisible()) void panelBody.load();
    });
});
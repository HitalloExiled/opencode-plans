/**
 * Plans window half (Psychoscript): the session panel and the global overlay.
 *
 * The panel shows the routed session's plans (scoped like the legacy panel).
 * The overlay is the global surface the legacy mounted on window.bottom: the
 * sidebar entries (Products | Plans) open it on a screen; its server picker
 * chooses whose plans.db loads (persisted across windows, falling back to the
 * window's server); the work screen (work.ts) and the plans screen (body.ts in
 * modal mode) share the bodies with the panel.
 *
 * The four dialogs (product, work item, AI and plan pickers) live in
 * dialogs.ts. Dialog.Open closes the sibling dialogs of the same plugin, so a
 * dialog opened on top of the overlay takes it down: this file wraps the open
 * functions (overlayWasOpen) and every close reports back through
 * onDialogClosed, which brings the overlay back.
 *
 * Static-title contributions (command, panel, dialogs) are re-registered on
 * locale change (withdraw + re-add, the official pattern). The picker dialogs
 * carry a dynamic title (the AI action, the item being planned), so they
 * re-register on every open — the notes form pattern. Slots and popovers have
 * dynamic render functions and are registered once.
 *
 * ESM sources bundled by esbuild into the single gui/dist/init.js the
 * Psychoscript VM loads. The entry keeps the contract shape — `module.exports =
 * defineWindow(...)` (the host reads module.exports directly, no default
 * unwrap). Host modules are named imports. The view/input types are ambient
 * (types.d.ts).
 */
import { defineWindow } from "@opencode/plugin";
import { col, icon, row, select, text } from "@opencode/ui";

import { createRpc } from "./rpc";
import { createExecution } from "./execution";
import { createPlansBody, WorkItemLink, MoveDialogInput } from "./body";
import { createWorkBody, WorkAiDialogInput, PlanDialogInput } from "./work";
import { createDialogs } from "./dialogs";
import { createPlanPill } from "./pill";

module.exports = defineWindow((ctx) => {
  const { Sessions, Server, Servers, Store, Dialog, Layout, I18n } = ctx.services;

  const T: TFunc = (key, args) => I18n.T(key, args);

  /* ---------- routed session bindings ---------- */

  function getPanelServer(): string | null {
    const routed = Sessions.Routed();
    return routed ? routed.serverId : null;
  }

  function getDirectory(): string {
    const routed = Sessions.Routed();
    return routed ? routed.directory ?? "" : "";
  }

  function getSessionId(): string | undefined {
    const routed = Sessions.Routed();
    return routed ? routed.id : undefined;
  }

  // The new contract's Session has no projectName, so the routed project's
  // name resolves asynchronously: one fetch per server, cached for the
  // window's life. Cards fall back to the plan's directory basename until
  // it lands.
  const projectNames = new Map<string, Map<string, string>>(); // serverId -> Map(`id:…` / `dir:…` -> name)

  async function loadProjectNames(serverId: string): Promise<void> {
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
        const name = (project.name ?? "").trim() as string;
        if (!name) continue;
        if (project.id) cache.set(`id:${project.id}`, name);
        if (project.canonical) cache.set(`dir:${project.canonical}`, name);
      }
    } catch {
      // The cards fall back to the basename; nothing to report.
    }
  }

  function projectNameCache(serverId: string): Map<string, string> {
    let cache = projectNames.get(serverId);
    if (!cache) {
      cache = new Map();
      projectNames.set(serverId, cache);
      void loadProjectNames(serverId);
    }
    return cache;
  }

  function getProjectName(): string {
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
  const overlayServer = Store.Value<string>("overlay-server", "");

  function getOverlayServer(): string | null {
    const stored = overlayServer.Get();
    if (stored) return stored;
    return Servers.Current() ?? null;
  }

  /* ---------- overlay state ---------- */

  const overlaySig = ctx.CreateSignal();
  const productSig = ctx.CreateSignal();
  // The selected product persists between openings (the legacy
  // productSelection store).
  const productSel = Store.Value<string>("work-product", "");

  let overlayMode: "work" | "plans" = "work"; // the overlay's screen
  let overlayWasOpen = false; // a dialog covered the overlay
  let pendingWorkItem: string | null = null; // deep link from a plan card
  let workStarted = false; // the work body has mounted once

  let products: Product[] = []; // the overlay server's product list
  let productsLoaded = false;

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

  function selectProduct(id: string): void {
    productSel.Set(id);
    // The work body keeps host-owned editors (the settings tab): sync them
    // on every switch, exactly like the legacy product effect.
    if (workStarted) workBody.syncProduct();
    productSig.Fire();
  }

  function upsertProduct(product: Product): void {
    const exists = products.some((entry) => entry.id === product.id);
    products = exists
      ? products.map((entry) => (entry.id === product.id ? product : entry))
      : [...products, product];
    productSig.Fire();
  }

  function removeProduct(id: string): void {
    const remaining = products.filter((entry) => entry.id !== id);
    products = remaining;
    // The legacy overlay always lands on the first remaining product.
    const first = remaining[0];
    if (first) selectProduct(first.id);
    else productSel.Set("");
    productSig.Fire();
  }

  async function refreshProducts(): Promise<void> {
    productsLoaded = false;
    try {
      const list = await overlayApi.listProducts();
      products = Array.isArray(list) ? list : [];
    } catch {
      products = [];
    }
    productsLoaded = true;
    if (products.length > 0) {
      const id = productSel.Get();
      // Resolve a missing/stale selection to the first product.
      if (!id || !products.some((entry) => entry.id === id)) {
        const first = products[0];
        if (first) selectProduct(first.id);
      }
    }
    productSig.Fire();
  }

  /* ---------- overlay open/close ---------- */

  /**
   * Open (or move) the overlay. `reload` refreshes the active body. The
   * create dialog never auto-opens here: with zero products the overlay
   * shows its empty state and the New product button (user's call, 2026-12-18).
   */
  function openOverlay(mode?: "work" | "plans", reload = true): void {
    if (mode) overlayMode = mode;
    overlaySig.Fire();
    if (reload) {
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
  function closeOverlay(): void {
    overlayWasOpen = false;
    if (Dialog.IsOpen("overlay")) Dialog.Close();
  }

  /** A dialog closed on top of the overlay: bring the overlay back. */
  function onDialogClosed(): void {
    if (!overlayWasOpen) return;
    openOverlay(undefined, false);
  }

  /* ---------- dialog callbacks ---------- */

  function onProductCreated(product: Product): void {
    upsertProduct(product);
    selectProduct(product.id);
    openOverlay("work", true);
    workBody.requestTab("settings");
  }

  function onWorkItemCreated(): void {
    // The overlay comes back with the new item loaded (reload refreshes).
    openOverlay("work", true);
  }

  /** Deep link from a plan card: select the item's product, open Work on it. */
  function openWorkItemDeepLink(itemID: string, item: WorkItemLink): void {
    selectProduct(item.productID);
    pendingWorkItem = itemID;
    openOverlay("work", true);
  }

  function onServerChange(key: string): void {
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
    openMoveDialog,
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
    openMoveDialog,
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
    onProductCreated,
    openWorkItemDialog,
    openAiDialog,
    openPlanDialog,
  });

  const dialogs = createDialogs({
    ctx,
    api: overlayApi,
    getServer: getOverlayServer,
    onWorkItemCreated,
    onDialogClosed,
  });

  /* ---------- dialog registrations and open wrappers ---------- */

  let aiReg: Contribution | null = null;
  let planReg: Contribution | null = null;
  let moveReg: Contribution | null = null;

  // The picker titles follow their open context (the AI action, the item
  // being planned, the plan being moved) and the spec title is fixed at
  // registration: re-register them right before they open, the notes form
  // pattern.
  function refreshPickerRegs(): void {
    if (aiReg != null) aiReg.Withdraw();
    if (planReg != null) planReg.Withdraw();
    if (moveReg != null) moveReg.Withdraw();
    aiReg = null;
    planReg = null;
    moveReg = null;
    for (const spec of dialogs.specs()) {
      if (spec.id === "ai") aiReg = ctx.AddDialog(spec);
      else if (spec.id === "plan") planReg = ctx.AddDialog(spec);
      else if (spec.id === "move") moveReg = ctx.AddDialog(spec);
    }
  }

  // Dialog.Open closes the sibling dialogs, so remember whether the overlay
  // was up before a dialog takes its place; onDialogClosed brings it back.
  function openWorkItemDialog(product: Product): void {
    overlayWasOpen = Dialog.IsOpen("overlay");
    // The work body passes the product; the dialog contract takes its id.
    dialogs.openWorkItemDialog(product.id);
  }

  function openAiDialog(input: WorkAiDialogInput): void {
    overlayWasOpen = Dialog.IsOpen("overlay");
    dialogs.setAiContext(input);
    refreshPickerRegs();
    dialogs.openAiDialog();
  }

  function openPlanDialog(input: PlanDialogInput): void {
    overlayWasOpen = Dialog.IsOpen("overlay");
    dialogs.setPlanContext(input);
    refreshPickerRegs();
    dialogs.openPlanDialog();
  }

  // The move picker opens from BOTH surfaces; the input carries the calling
  // surface's rpc/server pair so the move lands on the plan's own server.
  function openMoveDialog(input: MoveDialogInput): void {
    overlayWasOpen = Dialog.IsOpen("overlay");
    dialogs.setMoveContext(input);
    refreshPickerRegs();
    dialogs.openMoveDialog();
  }

  // Restore each surface's persisted screen (open plan, search, filters);
  // the body mirrors later UI changes back into the store.
  panelBody.hydrate();
  overlayPlansBody.hydrate();

  const pill = createPlanPill({ ctx, execution });

  /* ---------- registration ---------- */

  let commandReg: Contribution | null = null;
  let panelReg: Contribution | null = null;
  let pillReg: Contribution | null = null;
  let overlayReg: Contribution | null = null;
  let dialogRegs: Contribution[] = [];

  function openPanel(sessionId?: string): void {
    Layout.OpenPanel("plans", sessionId ? { sessionId } : undefined);
  }

  function register(): void {
    if (commandReg != null) commandReg.Withdraw();
    if (panelReg != null) panelReg.Withdraw();
    if (pillReg != null) pillReg.Withdraw();
    if (overlayReg != null) overlayReg.Withdraw();
    for (const reg of dialogRegs) reg.Withdraw();
    commandReg = null;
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

    // No session.panel menu item: the panel's own launcher (AddPanel,
    // `launcher` defaults to true) already lists it in the + menu and the
    // New tab view — a menu item alongside it shows the panel twice.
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
      if (spec.id === "ai" || spec.id === "plan" || spec.id === "move") continue;
      dialogRegs.push(ctx.AddDialog(spec));
    }
  }

  register();
  I18n.Changed.Connect(() => {
    register();
  });

  /* ---------- overlay chrome ---------- */

  function serverPickerRow(view: View): UiNode {
    const servers = Servers.List();
    const current = getOverlayServer() ?? "";
    return row({ w: "full", gap: 8, align: "center" }, [
      text(T("serverSelect.label"), { size: 12, color: "text-weak" }),
      select({
        key: "overlay-server-select",
        value: current,
        placeholder: T("server.fallback"),
        options: servers.map((entry) => ({ value: entry.key, label: entry.name })),
        onChange: view.Handler((event) => onServerChange(event.value ?? "")),
      }),
    ]);
  }

  function renderOverlay(view: View): UiNode {
    const children = [serverPickerRow(view)];
    if (overlayMode === "work") children.push(workBody.render(view));
    else children.push(overlayPlansBody.render(view));
    return col({ key: "overlay-root", w: "full", grow: 1, gap: 10 }, children);
  }

  /* ---------- popovers (dynamic renders: registered once) ---------- */

  ctx.AddPopover({
    id: "combo-panel",
    render: (view) => panelBody.renderComboPopover(view),
  });

  ctx.AddPopover({
    id: "combo-modal",
    render: (view) => overlayPlansBody.renderComboPopover(view),
  });

  /* ---------- slots (dynamic renders: registered once) ---------- */

  // The project/location menu entry: a row that opens the side panel. The
  // host mounts the slot inside the menu, only while it is open. Plans keep
  // ONE entry (legacy parity): products live in the overlay's work screen,
  // which the sidebar entries open.
  const MENU_ROW = Object.freeze({
    w: "full",
    gap: 8,
    align: "center",
    py: 6,
    px: 8,
    radius: 6,
    hover: "surface-hover",
    press: "surface-press",
  } as UiBoxProps);

  ctx.AddSlot({
    id: "location-menu",
    at: "session.location.menu",
    render: (view, props) =>
      row(
        MENU_ROW,
        {
          key: "plans-location-entry",
          focusable: true,
          label: T("menu.plans"),
          onPress: view.Handler(() => openPanel(props.sessionId)),
        },
        [
          icon("checklist", { size: 14, color: "text-weak" }),
          text(T("menu.plans"), { size: 13, color: "text-base" }),
        ],
      ),
  });

  // Sidebar entries: rows in the sidebar's section group (sidebar.section —
  // above the built-in items) that open the overlay on each screen. They
  // replace the header pill (the title row stays clean). sidebar.header was
  // tried first but the host renders a single entry there (measured on the
  // desktop 2.6.7), so the entries live in the section group.
  ctx.AddSlot({
    id: "plans-sidebar-products",
    at: "sidebar.section",
    render: (view) =>
      row(
        MENU_ROW,
        {
          key: "plans-sidebar-products",
          focusable: true,
          label: T("menu.product"),
          help: T("sidebar.help"),
          onPress: view.Handler(() => openOverlay("work", true)),
        },
        [
          icon("product", { size: 14, color: "text-weak" }),
          text(T("menu.product"), { size: 13, color: "text-base" }),
        ],
      ),
  });

  ctx.AddSlot({
    id: "plans-sidebar-plans",
    at: "sidebar.section",
    render: (view) =>
      row(
        MENU_ROW,
        {
          key: "plans-sidebar-plans",
          focusable: true,
          label: T("menu.plans"),
          help: T("sidebar.help"),
          onPress: view.Handler(() => openOverlay("plans", true)),
        },
        [
          icon("checklist", { size: 14, color: "text-weak" }),
          text(T("menu.plans"), { size: 13, color: "text-base" }),
        ],
      ),
  });

  /* ---------- load triggers ---------- */

  function panelVisible(): boolean {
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
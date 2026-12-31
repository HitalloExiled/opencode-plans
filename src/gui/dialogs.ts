/**
 * Plans GUI — the dialogs: product creation, work-item registration, the
 * two project pickers ("Plan" and "Create/edit with AI") and the move picker.
 *
 * The legacy picker is the shared DirectoryBrowser; the new contract has no
 * equivalent, so the port simplifies it to a project listbox (one press
 * confirms) plus an absolute-path field (Enter confirms). Everything else is
 * parity: per-open context, busy/error state inside the dialog, and the same
 * confirm flows — plan: ensure the directory as a product repo, store it on
 * the item, open the planning session there; AI: open the session only (the
 * directory is never registered).
 *
 * The move picker chooses a plan's destination: an existing session or a
 * project (which creates a session there). Unlike the other dialogs it is
 * opened from BOTH surfaces, so its per-open context carries the calling
 * surface's rpc client and server — plans.db belongs to the server, and the
 * move must land on the one that owns the plan.
 *
 * Reactivity: one factory instance owns host-owned editors (fixed creation
 * order survives hot reload); per-open context lives in closure stashes, since
 * only one dialog is open at a time (Dialog.Open closes the rest).
 *
 * ESM source bundled by esbuild into gui/dist/init.js; the Psychoscript VM
 * loads only that bundle. Host UI nodes are typed named imports from
 * @opencode/ui; the view/input types are ambient (types.d.ts).
 */

import { box, button, col, field, listbox, loader, option, row, text } from "@opencode/ui";

import { errorMessage } from "./errors";
import { repoForItem, planWorkItem, openWorkItemSession } from "./seeds";

/** The work item the AI dialog carries: the context fields plus the repo id. */
export interface AiContextItem {
  id: string;
  title: string;
  status: WorkItemStatus;
  blockedBy: readonly WorkBlocker[];
  repoID?: string | undefined;
  body: string;
}

/** The picker's project row (the host's /api/project, de-duplicated by directory). */
interface ProjectRow {
  id: string;
  name?: string | undefined;
  canonical?: string | undefined;
}

/** What the AI dialog is seeded with (set before the open, by init.js). */
export interface SetAiContextInput {
  product: Product;
  map?: readonly WorkMapEntry[] | undefined;
  item?: AiContextItem | null | undefined;
  action?: string | undefined;
}

/** What the plan dialog is seeded with (set before the open, by init.js). */
export interface SetPlanContextInput {
  detail: WorkItemDetail;
  onPlanned?: ((sessionID: string) => void) | undefined;
}

/**
 * What the move dialog is seeded with (set before the open, by the calling
 * surface through init.js). The api/getServer pair is the CALLING surface's:
 * the panel moves through the routed session's server, the overlay through
 * its selected one — the plan's plans.db lives there.
 */
export interface SetMoveContextInput {
  plan: Plan;
  api: PlansRpcClient;
  getServer: () => string | undefined | null;
  /** The move landed: refresh, toast and (project target) open the new tab. */
  onMoved: (plan: Plan, createdSession: boolean) => void;
}

/** What the dialogs need from their host. */
export interface DialogsBundle {
  ctx: WindowContext;
  /** the rpc client bound to the overlay server */
  api: PlansRpcClient;
  /** the overlay server key */
  getServer: () => string | undefined | null;
  /** a work item was created */
  onWorkItemCreated: (item: WorkItem) => void;
  /** the overlay re-opens after a dialog closes */
  onDialogClosed?: (() => void) | undefined;
}

/** The dialog factory init.js registers and drives. */
export interface PlansDialogs {
  specs(): DialogSpec[];
  openWorkItemDialog(productID: string): void;
  setAiContext(input: SetAiContextInput): void;
  setPlanContext(input: SetPlanContextInput): void;
  setMoveContext(input: SetMoveContextInput): void;
  openAiDialog(): void;
  openPlanDialog(): void;
  openMoveDialog(): void;
}

/**
 * Build the plans dialogs.
 * @param bundle the host context, the rpc client and the close/created callbacks
 */
export function createDialogs(bundle: DialogsBundle): PlansDialogs {
  const { ctx } = bundle;
  const { Dialog, Server, I18n, Sessions } = ctx.services;

  const T: TFunc = (key, args) => I18n.T(key, args);
  const localeId = () => I18n.Locale().id;
  const K = (name: string) => `dialog:${name}`;

  // Dialog.Open closes the sibling dialogs of the same plugin, so a dialog
  // opened on top of the overlay takes it down. Every close path reports
  // back through onDialogClosed so init.js can bring the overlay back.
  function dismiss(): void {
    Dialog.Close();
    bundle.onDialogClosed?.();
  }

  /* ---------- host-owned editors (fixed creation order) ---------- */

  const itemTitleEd = ctx.CreateEditor("");
  const itemBodyEd = ctx.CreateEditor("");
  const pathEd = ctx.CreateEditor("");
  const moveSearchEd = ctx.CreateEditor("");

  /* ---------- state ---------- */

  const itemSig = ctx.CreateSignal();
  const pickerSig = ctx.CreateSignal();
  const moveSig = ctx.CreateSignal();

  let itemBusy = false;
  let itemError = "";
  let pickerBusy = false;
  let pickerError = "";
  let moveBusy = false;
  let moveError = "";
  let moveMode: "session" | "project" = "session";

  // Per-open context; only one dialog is open at a time.
  let aiState: { product: Product; map: readonly WorkMapEntry[]; item: AiContextItem | null; action: "edit" | "create" } | null = null;
  let planState: { detail: WorkItemDetail; onPlanned: ((sessionID: string) => void) | null } | null = null;
  let moveState: SetMoveContextInput | null = null;
  let itemProductID: string | null = null; // the work-item dialog's product (data fallback)

  // The picker's project list: the host's projects, de-duplicated by directory.
  let projects: { id: string; name: string; directory: string }[] = [];
  let projectsLoading = true;

  /* ---------- shared nodes ---------- */

  function errorBanner(message: string): UiNode {
    return box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
      text(message, { size: 13, color: "status-danger-strong", wrap: true }),
    ]);
  }

  function loadingRow(label: string): UiNode {
    return row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
      loader({ size: 16 }),
      text(label, { size: 13, color: "text-weak" }),
    ]);
  }

  /* ---------- actions ---------- */

  async function createItem(productID: string | null): Promise<void> {
    const title = itemTitleEd.Text().trim();
    if (!title || itemBusy) return;
    itemBusy = true;
    itemError = "";
    itemSig.Fire();
    try {
      const result = await bundle.api.saveWorkItem({ productID, title, body: itemBodyEd.Text() });
      if (!result?.ok || !result.item) {
        itemError = result?.error ?? T("work.create.error");
        return;
      }
      // Close first, then the callback re-opens the overlay with the
      // new item loaded.
      Dialog.Close();
      bundle.onWorkItemCreated(result.item);
    } catch (cause) {
      itemError = errorMessage(cause);
    } finally {
      itemBusy = false;
      itemSig.Fire();
    }
  }

  /** The picker confirm flow, branched by the dialog that owns it. */
  async function confirmPicker(mode: "ai" | "plan", directory: string): Promise<void> {
    const trimmed = directory.trim();
    if (!trimmed || pickerBusy) return;
    pickerBusy = true;
    pickerError = "";
    pickerSig.Fire();
    try {
      const server = bundle.getServer();
      if (mode === "ai") {
        if (!aiState) return;
        // The directory is only the session location: never registered.
        await openWorkItemSession({
          ctx,
          server,
          product: aiState.product,
          map: aiState.map,
          item: aiState.item ?? undefined,
          T,
          directory: trimmed,
          action: aiState.action,
        });
      } else {
        if (!planState) return;
        const detail = planState.detail;
        const ensured = await bundle.api.ensureProductRepo({ productID: detail.product.id, directory: trimmed });
        if (!ensured?.ok || !ensured.repo) {
          throw new Error(ensured?.error ?? T("work.plan.repoError"));
        }
        const saved = await bundle.api.setWorkItemRepo({ id: detail.item.id, repoID: ensured.repo.id });
        if (!saved?.ok) {
          throw new Error(saved?.error ?? T("work.plan.repoError"));
        }
        const sessionID = await planWorkItem({ ctx, server, detail, T, directory: trimmed });
        if (planState.onPlanned) planState.onPlanned(sessionID);
      }
      // The AI flow lands on the new session's tab and the overlay comes
      // back; the plan flow's onPlanned already cleared the flag through
      // closeOverlay, so nothing re-opens there.
      dismiss();
    } catch (cause) {
      pickerError = errorMessage(cause);
    } finally {
      pickerBusy = false;
      pickerSig.Fire();
    }
  }

  /* ---------- move picker ---------- */

  /**
   * The move confirm: one destination, session OR project directory. The
   * server resolves the target's project stamp (and creates the session for a
   * directory target); the calling surface's onMoved refreshes and, for a
   * created session, opens its tab.
   */
  async function confirmMove(target: { sessionID: string } | { directory: string }): Promise<void> {
    if (!moveState || moveBusy) return;
    const { plan, api, onMoved } = moveState;
    moveBusy = true;
    moveError = "";
    moveSig.Fire();
    try {
      const result = await api.move(
        { id: plan.id, ...target, locale: I18n.Locale().tag },
        { directory: plan.projectDirectory },
      );
      if (!result?.ok || !result.plan) {
        throw new Error(result?.error ?? T("toast.moveError"));
      }
      const moved = result.plan;
      const createdSession = "directory" in target;
      // Land first, close second (the plan picker's order): a created session
      // opens its tab and clears the overlay-restore flag through
      // closeOverlay, so dismiss() below does not bring the overlay back on
      // top of the new tab. A session target keeps the flag, so the overlay
      // comes back through onDialogClosed.
      onMoved(moved, createdSession);
      dismiss();
    } catch (cause) {
      moveError = errorMessage(cause);
    } finally {
      moveBusy = false;
      moveSig.Fire();
    }
  }

  function switchMoveMode(mode: "session" | "project"): void {
    if (moveMode === mode) return;
    moveMode = mode;
    moveError = "";
    moveSearchEd.SetText("");
    moveSig.Fire();
  }

  /* ---------- project list ---------- */

  // The host's project list, de-duplicated by directory (the host can list
  // the same project twice). Fetched when a picker opens. The move picker
  // passes its CALLING surface's server (the plan's plans.db lives there);
  // the ai/plan pickers use the overlay's.
  async function loadProjects(serverKey: string | undefined | null = bundle.getServer()): Promise<void> {
    projectsLoading = true;
    pickerSig.Fire();
    moveSig.Fire();
    try {
      const res = await Server.RequestAsync("GET", "/api/project", undefined, serverKey ? { server: serverKey } : undefined);
      if (res.ok && Array.isArray(res.json)) {
        const rows = res.json as ProjectRow[];
        const seen = new Set<string>();
        const deduped: { id: string; name: string; directory: string }[] = [];
        for (const project of rows) {
          const directory = project.canonical;
          if (!directory || seen.has(directory)) continue;
          seen.add(directory);
          deduped.push({
            id: project.id,
            name: (project.name ?? "").trim() || directory.split("/").filter(Boolean).pop() || directory,
            directory,
          });
        }
        projects = deduped;
      } else {
        projects = [];
      }
    } catch (cause) {
      projects = [];
      // The error belongs to whichever picker is open.
      if (moveState) moveError = errorMessage(cause);
      else pickerError = errorMessage(cause);
    }
    projectsLoading = false;
    pickerSig.Fire();
    moveSig.Fire();
  }

  /* ---------- render ---------- */

  function renderWorkItem(view: View, productID: string | null): UiNode {
    const version = `${localeId()}:${itemTitleEd.Version()}:${itemBodyEd.Version()}:${itemSig.Version()}`;
    void version; // tracking guard only; Memo wrap removed — cached node loses click focus (#399)
    const children: UiNode[] = [
      text(T("work.newItem"), { size: 15, weight: "semibold", color: "text-strong" }),
      text(T("work.detail.title"), { size: 12, weight: "medium", color: "text-weak" }),
      field({
        key: K("item-title"),
        editor: itemTitleEd,
        label: T("work.detail.title"),
        placeholder: T("work.newItem.placeholder"),
        onSubmit: view.Handler(() => void createItem(productID)),
      }),
      col({ w: "full", gap: 4 }, [
        text(T("work.detail.body"), { size: 12, color: "text-weak" }),
        field({ key: K("item-body"), editor: itemBodyEd, multiline: true, h: 96 }),
      ]),
      text(T("work.newItem.hint"), { size: 12, color: "text-weak", wrap: true }),
    ];
    if (itemError !== "") children.push(errorBanner(itemError));
    children.push(
      row({ w: "full", gap: 8, justify: "end" }, [
        button({
          key: K("item-cancel"),
          text: T("cancel"),
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => dismiss()),
        }),
        button({
          key: K("item-create"),
          text: T("work.newItem.add"),
          size: "small",
          variant: "contrast",
          loading: itemBusy,
          disabled: itemBusy || itemTitleEd.Text().trim() === "",
          onPress: view.Handler(() => void createItem(productID)),
        }),
      ]),
    );
    return col({ key: K("work-item-body"), w: "full", gap: 10 }, children);
  }

  function renderPicker(view: View, mode: "ai" | "plan"): UiNode {
    const version = `${localeId()}:${pathEd.Version()}:${pickerSig.Version()}`;
    void version; // tracking guard only; Memo wrap removed — cached node loses click focus (#399)
    const hint = mode === "plan" ? T("work.plan.dialog.hint") : T("work.ai.dialog.hint");
    const children: UiNode[] = [text(hint, { size: 12, color: "text-weak", wrap: true })];

    if (projectsLoading) {
      children.push(loadingRow(T("work.loading")));
    } else if (projects.length === 0) {
      children.push(text(T("work.plan.dialog.empty"), { size: 12, color: "text-weak" }));
    } else {
      const selected = pathEd.Text().trim();
      children.push(
        listbox(
          {
            key: K(`picker-list-${mode}`),
            w: "full",
            gap: 4,
            maxH: 240,
            scrollY: true,
            label: T("work.plan.dialog.projects"),
          },
          projects.map((project) =>
            option(
              {
                key: K(`picker-option-${project.id}`),
                focusable: true,
                selected: selected === project.directory,
                label: `${project.name} — ${project.directory}`,
                onPress: view.Handler(() => void confirmPicker(mode, project.directory)),
              },
              [
                text(project.name, { size: 13, color: "text-base", wrap: true }),
                text(project.directory, { size: 11, color: "text-weaker", wrap: true }),
              ],
            ),
          ),
        ),
      );
    }

    children.push(
      field({
        key: K(`picker-path-${mode}`),
        editor: pathEd,
        placeholder: T("work.plan.dialog.pathPlaceholder"),
        onSubmit: view.Handler((event) => void confirmPicker(mode, event.text ?? "")),
      }),
    );

    if (pickerError !== "") children.push(errorBanner(pickerError));

    const confirmLabel =
      mode === "plan" ? T("work.plan") : aiState?.action === "edit" ? T("work.ai.edit.button") : T("work.ai.create.button");
    children.push(
      row({ w: "full", gap: 8, justify: "end" }, [
        button({
          key: K(`picker-cancel-${mode}`),
          text: T("cancel"),
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => dismiss()),
        }),
        button({
          key: K(`picker-confirm-${mode}`),
          text: confirmLabel,
          size: "small",
          variant: "contrast",
          loading: pickerBusy,
          disabled: pickerBusy,
          onPress: view.Handler(() => void confirmPicker(mode, pathEd.Text())),
        }),
      ]),
    );

    return col({ key: K(`picker-body-${mode}`), w: "full", gap: 10 }, children);
  }

  /* ---------- move picker render ---------- */

  /** Sessions shown at once; beyond this the search must narrow the list. */
  const MOVE_SESSION_CAP = 100;

  function renderMove(view: View): UiNode {
    const version = `${localeId()}:${moveSearchEd.Version()}:${pathEd.Version()}:${moveSig.Version()}`;
    void version; // tracking guard only; Memo wrap removed — cached node loses click focus (#399)
    const plan = moveState?.plan;
    const search = moveSearchEd.Text().trim().toLowerCase();
    const matches = (value: string): boolean => value.toLowerCase().includes(search);

    const children: UiNode[] = [
      // Mode toggle: an existing session or a project (creates a session).
      row({ w: "full", gap: 6 }, [
        button({
          key: K("move-mode-session"),
          text: T("session"),
          size: "small",
          variant: moveMode === "session" ? "contrast" : "ghost",
          onPress: view.Handler(() => switchMoveMode("session")),
        }),
        button({
          key: K("move-mode-project"),
          text: T("project"),
          size: "small",
          variant: moveMode === "project" ? "contrast" : "ghost",
          onPress: view.Handler(() => switchMoveMode("project")),
        }),
      ]),
      text(moveMode === "session" ? T("move.hint.session") : T("move.hint.project"), {
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
      field({
        key: K("move-search"),
        editor: moveSearchEd,
        placeholder: moveMode === "session" ? T("move.search.session") : T("move.search.project"),
      }),
    ];

    if (moveMode === "session") {
      // The host's known sessions on the plan's server: top-level only (a
      // subagent session is not a destination), newest first, minus the
      // session the plan already belongs to.
      const server = moveState?.getServer();
      const all = Sessions.List(server ? { server } : undefined)
        .filter((session) => !session.parentId && session.id !== plan?.sessionID)
        .sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
      const filtered = search
        ? all.filter((session) => matches(session.title) || matches(session.directory) || matches(session.id))
        : all;
      const shown = filtered.slice(0, MOVE_SESSION_CAP);
      if (shown.length === 0) {
        children.push(text(T("move.sessions.empty"), { size: 12, color: "text-weak" }));
      } else {
        children.push(
          listbox(
            { key: K("move-session-list"), w: "full", gap: 4, maxH: 280, scrollY: true, label: T("move.sessions.label") },
            shown.map((session) =>
              option(
                {
                  key: K(`move-session-${session.id}`),
                  focusable: true,
                  label: session.title || session.id,
                  onPress: view.Handler(() => void confirmMove({ sessionID: session.id })),
                },
                [
                  text(session.title || session.id, { size: 13, color: "text-base", wrap: true }),
                  text(session.directory, { size: 11, color: "text-weaker", wrap: true }),
                ],
              ),
            ),
          ),
        );
        if (filtered.length > shown.length) {
          children.push(text(T("move.sessions.more"), { size: 11, color: "text-weaker" }));
        }
      }
    } else if (projectsLoading) {
      children.push(loadingRow(T("move.loading")));
    } else {
      const filtered = search
        ? projects.filter((project) => matches(project.name) || matches(project.directory))
        : projects;
      if (filtered.length === 0) {
        children.push(text(T("work.plan.dialog.empty"), { size: 12, color: "text-weak" }));
      } else {
        children.push(
          listbox(
            { key: K("move-project-list"), w: "full", gap: 4, maxH: 240, scrollY: true, label: T("work.plan.dialog.projects") },
            filtered.map((project) =>
              option(
                {
                  key: K(`move-project-${project.id}`),
                  focusable: true,
                  label: `${project.name} — ${project.directory}`,
                  onPress: view.Handler(() => void confirmMove({ directory: project.directory })),
                },
                [
                  text(project.name, { size: 13, color: "text-base", wrap: true }),
                  text(project.directory, { size: 11, color: "text-weaker", wrap: true }),
                ],
              ),
            ),
          ),
        );
      }
      // A directory outside the project list is a valid destination too (the
      // server creates the session there); Enter or the Mover button confirms.
      children.push(
        field({
          key: K("move-path"),
          editor: pathEd,
          placeholder: T("work.plan.dialog.pathPlaceholder"),
          onSubmit: view.Handler((event) => void confirmMove({ directory: event.text ?? "" })),
        }),
      );
    }

    if (moveError !== "") children.push(errorBanner(moveError));

    const footer: UiNode[] = [
      button({
        key: K("move-cancel"),
        text: T("cancel"),
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => dismiss()),
      }),
    ];
    if (moveMode === "project") {
      footer.push(
        button({
          key: K("move-confirm"),
          text: T("move.confirm"),
          size: "small",
          variant: "contrast",
          loading: moveBusy,
          disabled: moveBusy || pathEd.Text().trim() === "",
          onPress: view.Handler(() => void confirmMove({ directory: pathEd.Text() })),
        }),
      );
    }
    children.push(row({ w: "full", gap: 8, justify: "end" }, footer));

    // Inset the content from the dialog edge: the host's rounded corners
    // clip flush list rows (user feedback 2026-12-31, with screenshot).
    return col({ key: K("move-body"), w: "full", gap: 10, px: 12, py: 8 }, children);
  }

  /* ---------- specs and open functions ---------- */

  /**
   * Fresh specs with current titles. init.js registers them and re-registers
   * on locale change (only while each dialog is closed).
   */
  function specs(): DialogSpec[] {
    return [
      {
        id: "work-item",
        title: T("work.newItem"),
        size: "normal",
        render: (view, props) => renderWorkItem(view, (props?.data?.productID as string | undefined) ?? itemProductID),
        onDismiss: () => dismiss(),
      },
      {
        id: "ai",
        title: aiState?.action === "edit" ? T("work.ai.edit.dialog.title") : T("work.ai.create.dialog.title"),
        size: "tall",
        render: (view) => renderPicker(view, "ai"),
        onDismiss: () => dismiss(),
      },
      {
        id: "plan",
        title: planState?.detail ? T("work.plan.dialog.title", { title: planState.detail.item.title }) : T("work.plan"),
        size: "tall",
        render: (view) => renderPicker(view, "plan"),
        onDismiss: () => dismiss(),
      },
      {
        id: "move",
        title: moveState ? T("move.dialog.title", { title: moveState.plan.title }) : T("moveAction"),
        size: "tall",
        render: (view) => renderMove(view),
        onDismiss: () => dismiss(),
      },
    ];
  }

  function openWorkItemDialog(productID: string): void {
    itemProductID = productID;
    itemTitleEd.SetText("");
    itemBodyEd.SetText("");
    itemBusy = false;
    itemError = "";
    itemSig.Fire();
    Dialog.Open("work-item", { productID });
  }

  /**
   * The picker context, set before the open so init.js can re-register the
   * dialog with its dynamic title (the AI action, the item being planned).
   */
  function setAiContext(input: SetAiContextInput): void {
    aiState = {
      product: input.product,
      map: input.map ?? [],
      item: input.item ?? null,
      action: input.action === "edit" ? "edit" : "create",
    };
    pickerBusy = false;
    pickerError = "";
    // The initial directory is the item's repo (edit) or the product's
    // primary repo (create) — the session location only, never registered.
    const repo = repoForItem(aiState.product, aiState.action === "create" ? null : aiState.item?.repoID ?? null);
    pathEd.SetText(repo?.directory ?? "");
  }

  function setPlanContext(input: SetPlanContextInput): void {
    planState = { detail: input.detail, onPlanned: input.onPlanned ?? null };
    aiState = null;
    pickerBusy = false;
    pickerError = "";
    const repo = repoForItem(planState.detail.product, planState.detail.item.repoID ?? null);
    pathEd.SetText(repo?.directory ?? "");
  }

  function openAiDialog(): void {
    Dialog.Open("ai");
    void loadProjects();
  }

  function openPlanDialog(): void {
    Dialog.Open("plan");
    void loadProjects();
  }

  /**
   * The move context, set before the open: the plan, the CALLING surface's
   * rpc/server pair and the landed callback. The dialog re-registers with its
   * dynamic title (the plan being moved), like the other pickers.
   */
  function setMoveContext(input: SetMoveContextInput): void {
    moveState = input;
    moveMode = "session";
    moveBusy = false;
    moveError = "";
    moveSearchEd.SetText("");
    pathEd.SetText("");
    moveSig.Fire();
  }

  function openMoveDialog(): void {
    Dialog.Open("move");
    // Sessions come from the host service (synchronous); projects are fetched
    // from the plan's server.
    void loadProjects(moveState?.getServer());
  }

  return {
    specs,
    openWorkItemDialog,
    setAiContext,
    setPlanContext,
    setMoveContext,
    openAiDialog,
    openPlanDialog,
    openMoveDialog,
  };
}
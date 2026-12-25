/**
 * Plans GUI — the dialogs: product creation, work-item registration and the
 * two project pickers ("Plan" and "Create/edit with AI").
 *
 * The legacy picker is the shared DirectoryBrowser; the new contract has no
 * equivalent, so the port simplifies it to a project listbox (one press
 * confirms) plus an absolute-path field (Enter confirms). Everything else is
 * parity: per-open context, busy/error state inside the dialog, and the same
 * confirm flows — plan: ensure the directory as a product repo, store it on
 * the item, open the planning session there; AI: open the session only (the
 * directory is never registered).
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
  openAiDialog(): void;
  openPlanDialog(): void;
}

/**
 * Build the plans dialogs.
 * @param bundle the host context, the rpc client and the close/created callbacks
 */
export function createDialogs(bundle: DialogsBundle): PlansDialogs {
  const { ctx } = bundle;
  const { Dialog, Server, I18n } = ctx.services;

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

  /* ---------- state ---------- */

  const itemSig = ctx.CreateSignal();
  const pickerSig = ctx.CreateSignal();

  let itemBusy = false;
  let itemError = "";
  let pickerBusy = false;
  let pickerError = "";

  // Per-open context; only one dialog is open at a time.
  let aiState: { product: Product; map: readonly WorkMapEntry[]; item: AiContextItem | null; action: "edit" | "create" } | null = null;
  let planState: { detail: WorkItemDetail; onPlanned: ((sessionID: string) => void) | null } | null = null;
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

  /* ---------- project list ---------- */

  // The host's project list, de-duplicated by directory (the host can list
  // the same project twice). Fetched when a picker opens.
  async function loadProjects(): Promise<void> {
    projectsLoading = true;
    pickerSig.Fire();
    try {
      const server = bundle.getServer();
      const res = await Server.RequestAsync("GET", "/api/project", undefined, server ? { server } : undefined);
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
      pickerError = errorMessage(cause);
    }
    projectsLoading = false;
    pickerSig.Fire();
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

  return {
    specs,
    openWorkItemDialog,
    setAiContext,
    setPlanContext,
    openAiDialog,
    openPlanDialog,
  };
}
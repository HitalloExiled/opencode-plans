/**
 * The plans UI body, shared by the side panel (scoped to the routed session)
 * and the global overlay modal (every plan, ordered by project). One
 * implementation owns load, filters, cards, detail, editor and actions; the
 * surfaces only decide the mode and the data origin.
 *
 * Reactivity model: mutable state lives in closures; signals (`listSig`,
 * `filterSig`, `selSig`, `editorSig`, `execSig`) fire to redraw; render is
 * synchronous and reads the state through `view.Memo`. Async work (RPC) runs
 * in handlers/tasks and fires the signals when it lands.
 *
 * ESM source bundled by esbuild into gui/dist/init.js; the Psychoscript VM
 * loads only that bundle. Host UI nodes are typed named imports from
 * @opencode/ui; the view/input types are ambient (types.d.ts).
 */

import { badge, box, button, checkbox, col, field, icon, iconButton, loader, markdown, pill, row, splitPane, text } from "@opencode/ui";

import { bodyWithoutSteps } from "./plan-body";
import { errorMessage } from "./errors";
import { projectKeyOf, projectLabel, orderPlans } from "./order";
import { createSessionClient, sessionTarget, planTarget } from "./execution";
import type { ExecutionHandle, ExecutionTarget } from "./execution";
import { openSessionTab } from "./seeds";

/** The store caps a single list call at 1000 rows. */
const PAGE_SIZE = 1000;
const STEP_STATUSES: StepStatus[] = ["todo", "doing", "done"];
// The legacy step glyphs were CSS shapes (a square for `todo`, a ▶ for
// `doing`, a check for `done`). Native catalog first (decision #380): the
// square is `stop`, the triangle is `outline-video` — the same play glyph the
// composer's media bar uses — and `check` is native too. The pause bars are
// the one glyph the catalog lacks, so they ship as a plugin icon
// (`plan-pause`); plugin icons need plain rows to resolve.
const STEP_ICONS: Record<StepStatus, string> = { todo: "stop", doing: "outline-video", done: "check" };

/** Persisted view state: the open plan, search, filters and the top-stack height. */
interface ViewStoreValue {
  selectedID?: string | null | undefined;
  query?: string | undefined;
  status?: string | undefined;
  scope?: string | undefined;
  bodyHeight?: number | undefined;
}

const DEFAULT_BODY_HEIGHT = 480;

export const VIEW_INITIAL: ViewStoreValue = Object.freeze({
  selectedID: null,
  query: "",
  status: "active",
  scope: "session",
  bodyHeight: DEFAULT_BODY_HEIGHT,
});
/** The steps pane keeps the legacy floor so the top stack never collapses to nothing. */
const BODY_HEIGHT_MIN = 120;
/** The legacy chunked scroll: the list grows 20 rows at a time. */
const CHUNK_SIZE = 20;
/** Estimated chars per rendered line (12px proportional font, conservative). */
const CHARS_PER_LINE = 5.5;
/** Preview clamp line count for long discussions. */
const CLAMP_LINES = 2;
/** Assumed width for the overlay, which has no width API (conservative: wide). */
const OVERLAY_WIDTH = 1200;
/** Left indent per thread depth (comment tree). */
const COMMENT_INDENT = 12;

/** The detail's work-item link: title and product, resolved once per id. */
export interface WorkItemLink {
  title: string;
  productID: string;
}

/**
 * What the move picker is seeded with: the plan plus the CALLING surface's
 * rpc/server pair (plans.db belongs to the server) and the landed callback.
 */
export interface MoveDialogInput {
  plan: Plan;
  api: PlansRpcClient;
  getServer: () => string | undefined | null;
  onMoved: (plan: Plan, createdSession: boolean) => void;
}

/** Item title and product, resolved once per work item id. `null` means the
 * item is gone (or the query failed); the link is dropped. Module-level so
 * both surfaces and hot reloads share one cache, like the legacy Map. */
const workItemCache = new Map<string, WorkItemLink | null>();

/** What the plans body needs from its surface. */
export interface PlansBodyBundle {
  ctx: WindowContext;
  /** "panel" (scoped to the routed session) or "modal" (the global overlay). */
  mode: "panel" | "modal";
  /** the rpc client bound to getServer() */
  api: PlansRpcClient;
  /** the bound server key */
  getServer: () => string | undefined | null;
  /** the routed directory */
  getDirectory: () => string | undefined | null;
  /** the routed session id */
  getSessionId: () => string | undefined;
  /** the routed project name */
  getProjectName: () => string;
  /** the shared execution handle for a target */
  executionFor: (target: ExecutionTarget) => ExecutionHandle;
  /** closes the overlay dialog */
  closeOverlay: () => void;
  /** the deep link into the overlay's work screen (absent until wired) */
  onOpenWorkItem?: ((itemID: string, item: WorkItemLink) => void) | undefined;
  /** opens the move picker (destination: a session or a project) */
  openMoveDialog: (input: MoveDialogInput) => void;
  /** the project-filter popover id */
  comboPopoverId: string;
  /** whether this surface is on screen */
  isActive: () => boolean;
}

/** The body surface init.js registers and drives. */
export interface PlansBody {
  render(view: View): UiNode;
  load(silent?: boolean): Promise<void>;
  hydrate(): void;
  renderComboPopover(view: View): UiNode;
  getLoading(): boolean;
}

/**
 * Build one plans body surface.
 * @param bundle the surface context, the rpc client and the routing callbacks
 */
export function createPlansBody(bundle: PlansBodyBundle): PlansBody {
  const ctx = bundle.ctx;
  const mode = bundle.mode;
  const modal = mode === "modal";
  const { I18n, Toast, Dialog, Menu, Store, Sessions, System, Popover, Server, Layout } = ctx.services;

  const T: TFunc = (key, args) => I18n.T(key, args);
  const localeId = () => I18n.Locale().id;
  const localeTag = () => I18n.Locale().tag;
  // The panel and the overlay can mount at the same time: keys carry the
  // mode so the two surfaces never collide on identity or popover anchors.
  const K = (name: string) => `${mode}:${name}`;

  const api = bundle.api;
  const sessions = createSessionClient(Server, bundle.getServer);

  /* ---------- state ---------- */
  const query = ctx.CreateEditor("");
  const listSig = ctx.CreateSignal();
  const filterSig = ctx.CreateSignal();
  const selSig = ctx.CreateSignal();
  const editorSig = ctx.CreateSignal();
  const execSig = ctx.CreateSignal();
  const discSig = ctx.CreateSignal();

  let plans: Plan[] = [];
  let total: number | null = null;
  let loading = false;
  let error = "";
  let saving = false;
  let selectedID: string | null = null;
  let detail: Plan | null = null;
  let statusFilter: PlanStatus | "all" = "active";
  let scopeFilter: "session" | "project" = "session";
  let projectFilter: string[] = [];
  let visibleCount = CHUNK_SIZE;
  let bodyHeight = VIEW_INITIAL.bodyHeight ?? DEFAULT_BODY_HEIGHT;
  let lastServer: string | null | undefined;
  let loadGen = 0;
  let hydrated = false;

  // The editor is inline (a pinned box), not a dialog: opening it must not
  // close the overlay it was opened from.
  let editorOpen = false;
  let editorID: string | null = null;
  let editorSession: string | null | undefined = null;
  let editorError = "";
  const editorTitleEd = ctx.CreateEditor("");
  const editorBodyEd = ctx.CreateEditor("");
  let editorStepEds: Editor[] = [];

  // Discussions: per-id expansion (long text clamps to a preview). The section
  // header is the only collapse (no nested resolved toggle — user feedback).
  const expandedDiscussions = new Set<string>();
  // Per-branch collapse inside a thread (user request 2026-12-29): pressing a
  // comment line with replies hides its descendants (the branch) and shows a
  // small count chip. No chevron — the whole highlighted line is the trigger
  // (user feedback 2026-12-29). In-memory UI state, default expanded — same
  // pattern as expandedDiscussions, never persisted.
  const collapsedComments = new Set<string>();
  // Whole-thread collapse: pressing the ROOT discussion line hides every
  // comment of that discussion (the top parent level), with a count chip.
  const collapsedThreads = new Set<string>();
  // The thread composer: one editor shared by both write modes. "resolve"
  // posts the closing comment (the comment IS the outcome — resolving without
  // saying what was agreed is no longer possible); "comment" posts a mid-thread
  // reply. replyTo null answers the root; an id answers that comment.
  const resolveEd = ctx.CreateEditor("");
  let composer: { discussionID: string; replyTo: string | null; mode: "resolve" | "comment" } | null = null;
  // Opening a NEW discussion from the panel (user request 2026-12-29: there was
  // no interface to open one). The section's "New discussion" button opens this
  // composer — the question that starts the thread; the session nudge follows
  // the convention of the other plan updates.
  const newDiscEd = ctx.CreateEditor("");
  let openingDiscussion = false;
  // The message under the pointer: the reply button reveals on its hover
  // (user feedback 2026-12-29, confirmed on the real desktop): the message
  // column carries `focusable` + `onHover` and the button renders while it
  // owns the hover (state-driven; the host reveals nothing declaratively —
  // notes #531).
  // Detail sections stack (no drag-resize split): the body is open by default,
  // the discussions section closed (user feedback: discussions cluttered the
  // top of the detail). Steps stay always visible.
  let bodyOpen = true;
  let discussionsOpen = false;

  // The detail's work-item link, resolved once per id.
  let planWorkItem: WorkItemLink | null = null;
  let workItemMissing = false;
  let workItemFetching = false;

  /* ---------- view store ---------- */
  // Panel: per session, kept apart per server (the legacy
  // `view:<server>:<session>`). Modal: one value per server (the legacy
  // `plans:all:<server>`). Every value is in memory before setup runs, so
  // a read never waits: hydration is synchronous.
  const sessionStore = Store.SessionValue("view", VIEW_INITIAL);

  function storeGet(): ViewStoreValue {
    if (modal) return Store.Value(`view:all:${bundle.getServer() ?? ""}`, VIEW_INITIAL).Get();
    const sid = bundle.getSessionId();
    return sid ? sessionStore.Get(sid) : VIEW_INITIAL;
  }

  function storeSet(value: ViewStoreValue): void {
    if (modal) {
      Store.Value(`view:all:${bundle.getServer() ?? ""}`, VIEW_INITIAL).Set(value);
      return;
    }
    const sid = bundle.getSessionId();
    if (sid) sessionStore.Set(sid, value);
  }

  /** Restore the persisted screen: open plan, search, filters, stack height. */
  function hydrate(): void {
    const value = storeGet() ?? VIEW_INITIAL;
    hydrated = true;
    query.SetText(typeof value.query === "string" ? value.query : "");
    statusFilter = value.status === "done" || value.status === "all" ? value.status : "active";
    if (!modal) scopeFilter = value.scope === "project" ? "project" : "session";
    selectedID = typeof value.selectedID === "string" ? value.selectedID : null;
    bodyHeight = typeof value.bodyHeight === "number" && value.bodyHeight > 0 ? value.bodyHeight : DEFAULT_BODY_HEIGHT;
    selSig.Fire();
    filterSig.Fire();
  }

  /** Mirror every UI change into the store; writes wait for hydration. */
  function mirror(): void {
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
  function scope(): PlanScope {
    return modal ? "all" : scopeFilter;
  }

  const projectOptions = (): string[] =>
    [...new Set(plans.map((plan) => plan.projectDirectory).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const projectSectionLabel = (project: string): string => projectLabel(project, projectOptions());

  function filteredPlans(): Plan[] {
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
  function orderedPlans(): Plan[] {
    return modal ? orderPlans(filteredPlans(), projectSectionLabel) : filteredPlans();
  }

  function progressOf(plan: Plan): { done: number; doing: number; total: number } {
    const done = plan.steps.filter((step) => step.status === "done").length;
    const doing = plan.steps.filter((step) => step.status === "doing").length;
    return { done, doing, total: plan.steps.length };
  }

  function percent(count: number, total: number): number {
    return total === 0 ? 0 : Math.round((count / total) * 100);
  }

  function progressLabel(plan: Plan): string {
    const { done, doing, total } = progressOf(plan);
    return doing > 0 ? `${T("progress", { done, total })} · ${T("progress.doing", { doing })}` : T("progress", { done, total });
  }

  const formatDate = (iso: string): string => {
    const ms = new Date(iso).getTime();
    return Number.isNaN(ms) ? iso : I18n.Date(ms, "dateTime");
  };

  const basename = (path: string): string => path.split("/").pop() || path;
  const shortSession = (id: string): string => (id.length > 14 ? `${id.slice(0, 14)}…` : id);

  // Moving targets a SELECTED destination (a session or a project), so any
  // plan can move — no routed-session gate. The server guards a cross-project
  // move of a running plan.
  function openMovePicker(plan: Plan): void {
    bundle.openMoveDialog({
      plan,
      api,
      getServer: bundle.getServer,
      onMoved: (moved, createdSession) => void onMoveDone(moved, createdSession),
    });
  }

  /** The move landed: refresh this surface; a created session opens its tab. */
  async function onMoveDone(plan: Plan, createdSession: boolean): Promise<void> {
    if (createdSession) {
      // A new session was created in the target project: land on its tab
      // (openSessionTab closes the overlay), then refresh underneath.
      openSessionTab(ctx, plan.sessionID, bundle.getServer(), bundle.closeOverlay);
      detail = null;
      selectedID = null;
      selSig.Fire();
      await load(true);
      Toast.Success(T("toast.movedNewSession"));
      mirror();
      return;
    }
    const routed = bundle.getSessionId();
    if (routed && plan.sessionID !== routed) {
      // The plan left the routed session: it is no longer in this panel's list.
      detail = null;
      selectedID = null;
    } else {
      detail = plan;
      selectedID = plan.id;
    }
    selSig.Fire();
    await load(true);
    Toast.Success(T("toast.moved"));
    mirror();
  }

  function projectLabelFor(plan: Plan): string {
    return bundle.getProjectName() || basename(plan.projectDirectory);
  }

  /* ---------- loading ---------- */
  async function load(silent = false): Promise<void> {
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
  function ensureWorkItem(plan: Plan | null): void {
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
  const execHandles = new Set<ExecutionHandle>();

  function executionFor(plan: Plan): ExecutionHandle {
    if (!modal) {
      const routed = Sessions.Routed();
      if (routed) return bundle.executionFor(sessionTarget(routed));
    }
    return bundle.executionFor(planTarget(bundle.getServer() ?? null, plan));
  }

  function handleFor(plan: Plan): ExecutionHandle {
    const handle = executionFor(plan);
    if (!execHandles.has(handle)) {
      execHandles.add(handle);
      handle.sig.Connect(() => execSig.Fire());
    }
    return handle;
  }

  const isExecuting = (plan: Plan): boolean => handleFor(plan).isExecuting(plan) || plan.status === "running";

  function runDisabled(plan: Plan): boolean {
    return saving || (!isExecuting(plan) && (plan.steps.length === 0 || handleFor(plan).busy()));
  }

  /* ---------- actions ---------- */
  function showError(title: string, cause: unknown): void {
    const message = errorMessage(cause);
    error = message;
    listSig.Fire();
    Toast.Error(title, message);
  }

  async function toggleRun(plan: Plan): Promise<void> {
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

  async function changeStatus(status: string): Promise<void> {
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

  async function removeCurrent(): Promise<void> {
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

  async function saveLast(): Promise<void> {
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

  async function setStepStatus(step: PlanStep, status: StepStatus): Promise<void> {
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

  /** Opens the thread composer for one discussion (resolve or reply-to-comment). */
  function startComposer(discussion: PlanDiscussion, mode: "resolve" | "comment", replyTo: string | null): void {
    composer = { discussionID: discussion.id, replyTo, mode };
    resolveEd.SetText("");
    discSig.Fire();
  }

  function cancelComposer(): void {
    composer = null;
    resolveEd.SetText("");
    discSig.Fire();
  }

  /** Resolves one discussion by posting the closing comment; the badge and section refresh. */
  async function resolveDiscussion(plan: Plan, discussion: PlanDiscussion, comment: string): Promise<void> {
    const trimmed = comment.trim();
    if (!trimmed) return;
    saving = true;
    filterSig.Fire();
    try {
      const result = await api.resolveDiscussion({
        id: plan.id,
        discussionID: discussion.id,
        comment: trimmed,
        sessionID: detail?.sessionID,
        locale: localeTag(),
      });
      if (!result?.ok) throw new Error(result?.error ?? T("toast.resolveError"));
      composer = null;
      resolveEd.SetText("");
      if (result.plan) {
        detail = result.plan;
        selSig.Fire();
      }
      await load(true);
    } catch (cause) {
      showError(T("toast.resolveError"), cause);
    } finally {
      saving = false;
      filterSig.Fire();
    }
  }

  /** Posts a mid-thread comment (the thread keeps growing). */
  async function postComment(plan: Plan, discussion: PlanDiscussion, text: string, replyTo: string | null): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    saving = true;
    filterSig.Fire();
    try {
      const result = await api.comment({
        id: plan.id,
        discussionID: discussion.id,
        text: trimmed,
        ...(replyTo ? { replyID: replyTo } : {}),
        sessionID: detail?.sessionID,
        locale: localeTag(),
      });
      if (!result?.ok) throw new Error(result?.error ?? T("toast.commentError"));
      composer = null;
      resolveEd.SetText("");
      if (result.plan) {
        detail = result.plan;
        selSig.Fire();
      }
      await load(true);
    } catch (cause) {
      showError(T("toast.commentError"), cause);
    } finally {
      saving = false;
      filterSig.Fire();
    }
  }

  /** Reopens one resolved discussion from the detail (mirror of resolve). */
  async function reopenDiscussion(plan: Plan, discussion: PlanDiscussion): Promise<void> {
    saving = true;
    filterSig.Fire();
    try {
      const result = await api.reopenDiscussion({ id: plan.id, discussionID: discussion.id, locale: localeTag() });
      if (!result?.ok) throw new Error(result?.error ?? T("toast.reopenError"));
      if (result.plan) {
        detail = result.plan;
        selSig.Fire();
      }
      await load(true);
    } catch (cause) {
      showError(T("toast.reopenError"), cause);
    } finally {
      saving = false;
      filterSig.Fire();
    }
  }

  /** Opens the new-discussion composer (the section button; user request
   *  2026-12-29). The section opens so the composer is visible. */
  function startNewDiscussion(): void {
    openingDiscussion = true;
    discussionsOpen = true;
    newDiscEd.SetText("");
    discSig.Fire();
  }

  function cancelNewDiscussion(): void {
    openingDiscussion = false;
    newDiscEd.SetText("");
    discSig.Fire();
  }

  /** Posts the question that starts a discussion thread on the plan. */
  async function postNewDiscussion(plan: Plan): Promise<void> {
    const trimmed = newDiscEd.Text().trim();
    if (!trimmed) return;
    saving = true;
    filterSig.Fire();
    try {
      const result = await api.addDiscussion({
        id: plan.id,
        text: trimmed,
        sessionID: detail?.sessionID,
        locale: localeTag(),
      });
      if (!result?.ok) throw new Error(result?.error ?? T("toast.discussionError"));
      openingDiscussion = false;
      newDiscEd.SetText("");
      if (result.plan) {
        detail = result.plan;
        selSig.Fire();
      }
      await load(true);
    } catch (cause) {
      showError(T("toast.discussionError"), cause);
    } finally {
      saving = false;
      filterSig.Fire();
    }
  }

  async function copyID(id: string): Promise<void> {
    try {
      System.CopyText(id);
      Toast.Success(T("toast.idCopied"));
    } catch (cause) {
      showError(T("toast.copyError"), cause);
    }
  }

  async function copyStepID(id: string): Promise<void> {
    try {
      System.CopyText(id);
      Toast.Success(T("toast.stepIdCopied"));
    } catch (cause) {
      Toast.Error(T("toast.stepIdCopyError"), errorMessage(cause));
    }
  }

  function select(plan: Plan): void {
    selectedID = plan.id;
    detail = plan;
    ensureWorkItem(plan);
    selSig.Fire();
    mirror();
  }

  function back(): void {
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
  function changeStatusFilter(value: PlanStatus | "all"): void {
    if (value === statusFilter) return;
    statusFilter = value;
    visibleCount = CHUNK_SIZE;
    selectedID = null;
    detail = null;
    filterSig.Fire();
    mirror();
    void load();
  }

  function changeScopeFilter(value: "session" | "project"): void {
    if (value === scopeFilter) return;
    scopeFilter = value;
    visibleCount = CHUNK_SIZE;
    selectedID = null;
    detail = null;
    filterSig.Fire();
    mirror();
    void load();
  }

  function toggleProject(value: string): void {
    projectFilter = projectFilter.includes(value) ? projectFilter.filter((item) => item !== value) : [...projectFilter, value];
    visibleCount = CHUNK_SIZE;
    filterSig.Fire();
    mirror();
  }

  function clearProjects(): void {
    if (projectFilter.length === 0) return;
    projectFilter = [];
    visibleCount = CHUNK_SIZE;
    filterSig.Fire();
    mirror();
  }

  /* ---------- editor ---------- */
  function bodyFromPlan(plan: Plan): string {
    return bodyWithoutSteps(plan.body).replace(/^#\s+.*(?:\r?\n)+/, "").trim();
  }

  function openNewPlan(): void {
    editorID = null;
    editorSession = bundle.getSessionId();
    editorTitleEd.SetText("");
    editorBodyEd.SetText("");
    editorStepEds = [ctx.CreateEditor("")];
    editorError = "";
    editorOpen = true;
    editorSig.Fire();
  }

  function openEditPlan(plan: Plan): void {
    editorID = plan.id;
    editorSession = plan.sessionID;
    editorTitleEd.SetText(plan.title);
    editorBodyEd.SetText(bodyFromPlan(plan));
    editorStepEds = plan.steps.length > 0 ? plan.steps.map((step) => ctx.CreateEditor(step.text)) : [ctx.CreateEditor("")];
    editorError = "";
    editorOpen = true;
    editorSig.Fire();
  }

  function closeEditor(): void {
    if (saving) return;
    editorOpen = false;
    editorError = "";
    editorSig.Fire();
  }

  function addEditorStep(): void {
    editorStepEds.push(ctx.CreateEditor(""));
    editorSig.Fire();
  }

  function removeEditorStep(index: number): void {
    const next = editorStepEds.filter((_, cursor) => cursor !== index);
    editorStepEds = next.length > 0 ? next : [ctx.CreateEditor("")];
    editorSig.Fire();
  }

  function moveEditorStep(index: number, delta: number): void {
    const next = [...editorStepEds];
    const destination = index + delta;
    if (destination < 0 || destination >= next.length) return;
    const item = next[index];
    if (!item) return;
    next.splice(index, 1);
    next.splice(destination, 0, item);
    editorStepEds = next;
    editorSig.Fire();
  }

  async function saveEditor(): Promise<void> {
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
  async function openDetailMenu(plan: Plan): Promise<void> {
    const items: MenuEntry[] = [];
    if (plan.status === "active" || plan.status === "running") {
      items.push({ id: "done", title: T("markDone"), icon: "circle-check", enabled: !saving });
      items.push({ id: "archived", title: T("archive"), icon: "outline-hexagonal-warning", enabled: !saving });
    } else {
      items.push({ id: "active", title: T("reopen"), icon: "arrow-undo-down", enabled: !saving });
    }
    // The icon keeps the label aligned with the other entries — an iconless
    // item starts at the left edge (user feedback 2026-12-31). arrow-up-right
    // is catalog-proven (the Open session button) and reads "send elsewhere".
    items.push({ id: "move", title: T("moveAction"), icon: "arrow-up-right", enabled: !saving });
    items.push({ kind: "separator" });
    items.push({ id: "edit", title: T("editPlan"), icon: "edit" });
    items.push({ id: "remove", title: T("remove"), icon: "trash", danger: true, enabled: !saving });
    const picked = await Menu.OpenAsync({ anchorKey: K("detail-more"), items });
    if (!picked) return;
    if (picked === "done" || picked === "archived" || picked === "active") void changeStatus(picked);
    else if (picked === "move") openMovePicker(plan);
    else if (picked === "edit") openEditPlan(plan);
    else if (picked === "remove") void removeCurrent();
  }

  /* ---------- render helpers ---------- */
  function statusBadge(status: PlanStatus): UiNode {
    // Compact badge — the notes chip component (tagChips / scope badge), not
    // the big pill capsule. Same pill components as notes (user request
    // 2026-12-31); badge is neutral, like the notes scope/tag chips.
    return badge({ key: `status-${status}`, text: T(`status.${status}`) });
  }

  /** The plan's open discussions — the card badge and detail section count these. */
  function openDiscussions(plan: Plan): PlanDiscussion[] {
    return (plan.discussions ?? []).filter((discussion) => discussion.status === "open");
  }

  /** The card's open-discussion badge; nothing when there are none open. */
  function discussionBadge(plan: Plan): UiNode | null {
    const open = openDiscussions(plan).length;
    if (open === 0) return null;
    return pill({
      key: K(`discussion-badge-${plan.id}`),
      text: T("discussion.badge", { count: open }),
      icon: "comment",
      tone: "accent",
      help: T("discussion.badge.help"),
    });
  }

  // The progress track with its done and doing segments. Grow ratios give
  // the widths without percentage strings; the remainder fills the track.
  function progressBar(plan: Plan): UiNode {
    const { done, doing, total } = progressOf(plan);
    const donePct = percent(done, total);
    const doingPct = percent(doing, total);
    return row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
      box({ grow: donePct, h: 5, fill: "status-success" }),
      box({ grow: doingPct, h: 5, fill: "status-info" }),
      box({ grow: Math.max(0, 100 - donePct - doingPct), h: 5 }),
    ]);
  }

  function runButton(view: View, plan: Plan): UiNode {
    const executing = isExecuting(plan);
    return iconButton({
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

  function card(view: View, plan: Plan): UiNode {
    const cardKey = K(`card-${plan.id}`);
    const showRun = plan.status === "active" || plan.status === "running";
    const topRow = row({ w: "full", gap: 8, align: "center" }, [
      statusBadge(plan.status),
      discussionBadge(plan),
      text(formatDate(plan.updatedAt), { size: 11, color: "text-faint", grow: 1, noWrap: true }),
    ]);
    const children: (UiNode | null)[] = [
      topRow,
      text(plan.title, { size: 13, weight: "medium", color: "text-strong", wrap: true }),
    ];
    if (scope() !== "session") {
      children.push(text(`${T("session")}: ${shortSession(plan.sessionID)}`, { size: 11, color: "text-weaker" }));
    }
    children.push(
      row({ w: "full", gap: 8, align: "center" }, [
        showRun ? runButton(view, plan) : null,
        progressBar(plan),
        text(progressLabel(plan), { size: 11, color: "text-muted", noWrap: true }),
      ]),
    );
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
      children,
    );
  }

  /* ---------- list view ---------- */
  function toggleButton(view: View, key: string, label: string, active: boolean, onPress: () => void): UiNode {
    return button({
      key,
      text: label,
      size: "small",
      variant: active ? "contrast" : "ghost-muted",
      pressed: active,
      onPress: view.Handler(onPress),
    });
  }

  function buildList(view: View): UiNode {
    const filtered = filteredPlans();
    const ordered = orderedPlans();
    const q = query.Text().trim();

    // Header: icon + title (panel), count, then the actions.
    const headChildren: UiNode[] = [];
    if (!modal) {
      headChildren.push(
        icon("checklist", { size: 16, color: "text-weak" }),
        text(T("title"), { size: 15, weight: "semibold", color: "text-strong" }),
      );
    }
    const countParts = [T("plans.showing", { count: filtered.length })];
    if (total !== null && total !== filtered.length) countParts.push(T("plans.total", { count: total }));
    headChildren.push(text(countParts.join(" · "), { size: 12, color: "text-faint" }));
    headChildren.push(box({ grow: 1 }));
    if (!modal) {
      headChildren.push(
        button({
          key: K("new-plan"),
          text: T("newPlan"),
          icon: "plus",
          size: "small",
          variant: "contrast",
          onPress: view.Handler(() => openNewPlan()),
        }),
        iconButton({
          key: K("save-last"),
          icon: "download",
          label: T("saveLast"),
          help: T("saveLast.tooltip"),
          variant: "ghost-muted",
          size: "small",
          disabled: saving,
          onPress: view.Handler(() => void saveLast()),
        }),
      );
    }
    headChildren.push(
      iconButton({
        key: K("refresh"),
        icon: "outline-rotate-clockwise",
        label: T("refresh"),
        variant: "ghost-muted",
        size: "small",
        onPress: view.Handler(() => void load()),
      }),
    );
    const head = row({ w: "full", gap: 8, align: "center" }, headChildren);

    // Filters: search, project combo (overlay), scope + status toggles.
    const filterChildren: UiNode[] = [
      field({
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
        button({
          key: K("filter-btn-project"),
          text:
            projectFilter.length === 0 ? T("filter.projects.placeholder") : T("filter.projects.selected", { count: projectFilter.length }),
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
        }),
      );
    }
    if (!modal) {
      filterChildren.push(
        row({ gap: 4 }, [
          toggleButton(view, K("scope-session"), T("scope.session"), scopeFilter === "session", () => changeScopeFilter("session")),
          toggleButton(view, K("scope-project"), T("scope.project"), scopeFilter === "project", () => changeScopeFilter("project")),
        ]),
      );
    }
    filterChildren.push(
      row({ gap: 4 }, [
        toggleButton(view, K("status-active"), T("filter.active"), statusFilter === "active", () => changeStatusFilter("active")),
        toggleButton(view, K("status-done"), T("filter.done"), statusFilter === "done", () => changeStatusFilter("done")),
        toggleButton(view, K("status-all"), T("filter.all"), statusFilter === "all", () => changeStatusFilter("all")),
      ]),
    );
    const filters = row({ w: "full", gap: 8, align: "center", wrap: true }, filterChildren);

    const children: UiNode[] = [head, filters];
    if (error !== "") {
      children.push(
        box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
          text(error, { size: 13, color: "status-danger-strong", wrap: true }),
        ]),
      );
    }

    if (loading && filtered.length === 0) {
      children.push(
        row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
          loader({ size: 16 }),
          text(T("loading"), { size: 13, color: "text-weak" }),
        ]),
      );
    } else if (filtered.length === 0) {
      children.push(
        col({ w: "full", gap: 4, align: "center", py: 24 }, [
          icon("file-document", { size: 24, color: "icon-weaker" }),
          text(q ? T("empty.search") : T("empty.title"), { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
          text(q ? T("empty.searchHint") : T("empty.hint"), { size: 12, color: "text-weak", textAlign: "center" }),
        ]),
      );
    } else {
      // The legacy chunked scroll, restored: plain rows grow CHUNK_SIZE
      // at a time and load more as the reader nears the bottom. Plain
      // rows also keep plugin-owned icons working — the host does not
      // resolve them inside virtualList rows.
      const slice = ordered.slice(0, visibleCount);
      const rows: UiNode[] = [];
      slice.forEach((plan, index) => {
        const prev = index > 0 ? slice[index - 1] : undefined;
        if (modal && (index === 0 || (prev !== undefined && projectKeyOf(prev) !== projectKeyOf(plan)))) {
          rows.push(text(projectSectionLabel(projectKeyOf(plan)), { size: 11, weight: "medium", color: "text-weak", pt: 6 }));
        }
        rows.push(card(view, plan));
      });
      children.push(
        col(
          {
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
          },
          rows,
        ),
      );
    }

    // Click-to-focus fix (fieldlab V16): a `ui.row` as DIRECT child of a
    // filled col kills pointer-focus on its editors; one plain col between
    // the filled root and the rows restores it with identical spacing.
    return col({ w: "full", h: "full", fill: "bg-base", pad: 12 }, [col({ w: "full", grow: 1, gap: 10 }, children)]);
  }

  /* ---------- detail view ---------- */
  function buildDetailHead(view: View, plan: Plan): {
    backRow: UiNode;
    headRow: UiNode;
    meta: UiNode;
    progressRow: UiNode;
    actions: UiNode;
  } {
    const backRow = row({ w: "full" }, [
      button({
        key: K("detail-back"),
        text: T("back"),
        icon: "arrow-left",
        size: "small",
        variant: "ghost-muted",
        onPress: view.Handler(() => back()),
      }),
    ]);

    const headRow = row({ w: "full", gap: 8, align: "center" }, [
      text(plan.title, { size: 16, weight: "semibold", color: "text-strong", grow: 1, wrap: true }),
      statusBadge(plan.status),
    ]);

    // Meta: id + copy, project, work item link, dates, session.
    const metaChildren: UiNode[] = [
      row({ w: "full", gap: 6, align: "center" }, [
        text(`${T("id")}:`, { size: 12, color: "text-weak" }),
        text(plan.id, { size: 12, mono: true, grow: 1, truncate: true }),
        iconButton({
          key: K("detail-copy-id"),
          icon: "copy",
          label: T("copyID"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(() => void copyID(plan.id)),
        }),
      ]),
      text(`${T("project")}: ${projectLabelFor(plan)}`, { size: 12, color: "text-weak" }),
    ];
    if (plan.workItemID) {
      const itemID = plan.workItemID;
      const label = text(`${T("plan.workItem")}:`, { size: 12, color: "text-weak" });
      // The deep link needs the overlay's work screen; while the surface
      // is not wired (init.js stage 1) the id shows as plain text.
      const openItem = bundle.onOpenWorkItem;
      if (planWorkItem && openItem) {
        metaChildren.push(
          row({ w: "full", gap: 6, align: "center" }, [
            label,
            button({
              key: K("detail-work-item"),
              text: planWorkItem.title,
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => openItem(itemID, planWorkItem as WorkItemLink)),
            }),
          ]),
        );
      } else {
        const note: UiNode[] = [text(itemID, { size: 12, mono: true })];
        if (workItemMissing) note.push(text(T("plan.workItemMissing"), { size: 12, color: "status-warning" }));
        metaChildren.push(row({ w: "full", gap: 6, align: "center" }, [label, ...note]));
      }
    }
    metaChildren.push(text(`${T("created")}: ${formatDate(plan.createdAt)}`, { size: 12, color: "text-weak" }));
    metaChildren.push(text(`${T("updated")}: ${formatDate(plan.updatedAt)}`, { size: 12, color: "text-weak" }));
    if (plan.completedAt) {
      metaChildren.push(text(`${T("completed")}: ${formatDate(plan.completedAt)}`, { size: 12, color: "text-weak" }));
    }
    metaChildren.push(text(`${T("session")}: ${plan.sessionID}`, { size: 12, mono: true, color: "text-weak" }));
    if (modal) {
      metaChildren.push(
        button({
          key: K("detail-open-session"),
          text: T("openSession"),
          icon: "arrow-up-right",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => openSessionTab(ctx, plan.sessionID, bundle.getServer() ?? "", bundle.closeOverlay)),
        }),
      );
    }
    const meta = col({ w: "full", gap: 4 }, metaChildren);

    const progressRow = row({ w: "full", gap: 8, align: "center" }, [
      progressBar(plan),
      text(progressLabel(plan), { size: 11, color: "text-muted", noWrap: true }),
    ]);

    // Actions: run/pause for active plans, the More menu at the end.
    const actionChildren: UiNode[] = [];
    if (plan.status === "active" || plan.status === "running") {
      const executing = isExecuting(plan);
      actionChildren.push(
        button({
          key: K("detail-run"),
          text: executing ? T("pause") : T("execute"),
          ...(executing ? { icon: "plan-pause" } : { icon: "outline-video" }),
          size: "small",
          variant: "contrast",
          disabled: runDisabled(plan),
          onPress: view.Handler(() => void toggleRun(plan)),
        }),
      );
    }
    // Move lives only in the More menu, with the other actions (user
    // feedback 2026-12-31): the kebab entry opens the same destination
    // picker — a session or a project.
    actionChildren.push(
      box({ grow: 1 }),
      iconButton({
        key: K("detail-more"),
        icon: "outline-dots",
        label: T("detail.more"),
        variant: "ghost-muted",
        size: "small",
        menuTrigger: true,
        onPress: view.Handler(() => void openDetailMenu(plan)),
      }),
    );
    const actions = row({ w: "full", gap: 8, align: "center" }, actionChildren);

    return { backRow, headRow, meta, progressRow, actions };
  }

  // Detail: the body and the discussions stack on top (each collapsible —
  // body open, discussions closed by default, user feedback 2026-12-28), and
  // the steps sit below in their own pane. The split keeps the drag-resize the
  // steps pane had before (user feedback: it must not disappear): `size` is
  // the top stack's height, persisted; `onResize` persists WITHOUT firing a
  // signal — the stale `size` self-heals on the next rebuild.
  function buildDetailSections(view: View, plan: Plan): UiNode {
    const stackChildren: UiNode[] = [buildBodySection(view, plan)];
    const discussions = buildDiscussionsSection(view, plan);
    if (discussions) stackChildren.push(discussions);
    const topStack = col({ w: "full", grow: 1, gap: 10, scrollY: true }, stackChildren);

    return splitPane(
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
      [topStack, buildStepsSection(view, plan)],
    );
  }

  // A collapsible section header: chevron + title on a focusable box that
  // takes the press (ui.text has no onPress — the same pattern as the step
  // rows' click-to-copy).
  function sectionHeader(view: View, name: string, title: string, open: boolean, onToggle: () => void): UiNode {
    return box(
      {
        key: K(`detail-${name}-toggle`),
        focusable: true,
        label: title,
        help: open ? T("section.collapse") : T("section.expand"),
        onPress: view.Handler(onToggle),
      },
      [
        row({ w: "full", gap: 6, align: "center" }, [
          icon(open ? "chevron-down" : "chevron-right", { size: 14, color: "text-faint" }),
          text(title, { size: 12, weight: "semibold", color: "text-base" }),
        ]),
      ],
    );
  }

  function buildBodySection(view: View, plan: Plan): UiNode {
    const body = bodyWithoutSteps(plan.body);
    return col({ w: "full", gap: 6 }, [
      sectionHeader(view, "body", T("plan"), bodyOpen, () => toggleBody()),
      ...(bodyOpen && body ? [markdown({ source: body, size: 13, selectable: true })] : []),
    ]);
  }

  function buildStepsSection(view: View, plan: Plan): UiNode {
    const stepRows: UiNode[] =
      plan.steps.length === 0
        ? [text(T("noSteps"), { size: 12, color: "text-muted" })]
        : plan.steps.map((step) => {
            const states = STEP_STATUSES.map((value) =>
              iconButton({
                key: K(`step-${step.id}-${value}`),
                icon: STEP_ICONS[value],
                label: T(`step.${value}`),
                help: T(`step.${value}`),
                variant: "ghost-muted",
                size: "small",
                disabled: saving,
                pressed: step.status === value,
                onPress: value === step.status ? undefined : view.Handler(() => void setStepStatus(step, value)),
              }),
            );
            // Click-to-copy rides on a box: `ui.text` has no focusable/onPress
            // in the host contract (the legacy passed them and the host
            // ignored them); the box takes both and wraps the text.
            return row({ w: "full", gap: 4, align: "center" }, [
              row({ gap: 2 }, states),
              box(
                {
                  key: K(`step-text-${step.id}`),
                  grow: 1,
                  focusable: true,
                  label: `${step.id} · ${T("step.copyId")}`,
                  help: `${step.id} · ${T("step.copyId")}`,
                  onPress: view.Handler(() => void copyStepID(step.id)),
                },
                [
                  text(step.text, {
                    size: 13,
                    wrap: true,
                    ...(step.status === "done" ? { color: "text-muted" } : {}),
                    ...(step.status === "doing" ? { color: "status-info" } : {}),
                  }),
                ],
              ),
            ]);
          });

    return col({ w: "full", grow: 1, gap: 6, scrollY: true }, [
      text(T("steps"), { size: 12, weight: "semibold", color: "text-base" }),
      ...stepRows,
    ]);
  }

  // The discussions section, below the body and collapsed by default
  // (user feedback: the section cluttered the detail). Inside: each discussion
  // is a step-row line (faint id + 13px text + ghost action), matching the
  // steps pane's rhythm (approved mock v2, 2026-12-28). Open rows first,
  // resolved ones muted below. The section is ALWAYS shown (even with zero
  // discussions): it carries the "New discussion" affordance — without it the
  // user could only read and resolve, never open one (user request 2026-12-29).
  function buildDiscussionsSection(view: View, plan: Plan): UiNode | null {
    return col({ w: "full", gap: 6 }, [
      sectionHeader(view, "discussions", T("discussions.title"), discussionsOpen, () => toggleDiscussions()),
      ...(discussionsOpen ? [buildDiscussionList(view, plan)] : []),
    ]);
  }

  function buildDiscussionList(view: View, plan: Plan): UiNode {
    const discussions = plan.discussions ?? [];
    // No nested collapse inside the section (user feedback: collapse-in-
    // collapse is bad design) — the section header is the only toggle. Open
    // rows first, then resolved ones (muted, with Reabrir) below. No step
    // grouping (user feedback 2026-12-28): the step rides as a suffix beside
    // the timestamp instead of a group header.
    // Open rows first, resolved after (user feedback 2026-12-28); resolved
    // rows carry the status tag beside the timestamp instead of a divider.
    const open = openDiscussions(plan).map((discussion) => discussionCard(view, plan, discussion, false));
    const resolved = discussions
      .filter((discussion) => discussion.status === "resolved")
      .map((discussion) => discussionCard(view, plan, discussion, true));
    return col({ w: "full", gap: 6 }, [
      // The creation affordance (user request 2026-12-29): the button opens
      // the composer with the question that starts the thread.
      ...(openingDiscussion ? [newDiscussionComposer(view, plan)] : [
        row({ w: "full", justify: "end" }, [
          button({
            key: K("discussion-new"),
            text: T("discussion.new"),
            size: "small",
            variant: "ghost-muted",
            disabled: saving,
            onPress: view.Handler(() => startNewDiscussion()),
          }),
        ]),
      ]),
      ...open,
      ...resolved,
    ]);
  }

  /** The new-discussion composer: the question field + open/cancel. */
  function newDiscussionComposer(view: View, plan: Plan): UiNode {
    return col({ w: "full", gap: 4 }, [
      field({
        key: K("discussion-new-composer"),
        editor: newDiscEd,
        placeholder: T("discussion.newPlaceholder"),
        multiline: true,
        w: "full",
      }),
      row({ gap: 4 }, [
        button({
          key: K("discussion-new-post"),
          text: T("discussion.postNew"),
          size: "small",
          variant: "ghost-muted",
          disabled: saving,
          onPress: view.Handler(() => void postNewDiscussion(plan)),
        }),
        button({
          key: K("discussion-new-cancel"),
          text: T("discussion.cancel"),
          size: "small",
          variant: "ghost-muted",
          onPress: view.Handler(() => cancelNewDiscussion()),
        }),
      ]),
    ]);
  }

  // The preview clamp + toggle appear only when the text cannot fit the
  // clamped lines at the surface width. A fixed char threshold produced
  // phantom "Show more" buttons on wide surfaces (user feedback 2026-12-28):
  // the estimate is deliberately conservative (narrow chars-per-line) so the
  // threshold never undershoots the real capacity — the toggle only appears
  // when truncation is real. The panel reads its real width; the overlay has
  // no width API and assumes a wide surface.
  function clampChars(): number {
    const width = mode === "panel" ? Layout.SideWidth() : OVERLAY_WIDTH;
    return Math.floor((width / CHARS_PER_LINE) * CLAMP_LINES);
  }

  // The message under the pointer: the reply button reveals on its hover
  // (user feedback 2026-12-29). Measured on desktop 2.6.7: nothing reveals
  // declaratively (box/text `revealOnHover` never show; only the wash fill and
  // `hoverGroupColor` react), so the reveal runs through state: the message
  // box carries `focusable` (a control marker — hover events fire on controls,
  // not on plain cols) plus `onHover`, and the button renders while it owns
  // the hover. A leave clears only the message that owns it.
  let hoveredID: string | null = null;
  function setHoveredID(id: string, entered: boolean | undefined): void {
    const next = entered === false ? null : id;
    if (hoveredID !== next) {
      hoveredID = next;
      discSig.Fire();
    }
  }

  // Discussions adopt the step-row rhythm (approved mock v2, 2026-12-28) and
  // the thread renders as a tree: the root line, then each comment indented by
  // its depth (reply_to). Open rows carry Responder/Resolver; resolved rows
  // are read-only with Reabrir. The composer (field + post/cancel) sits under
  // the node being answered. Same typography and gaps as the steps pane.
  function discussionCard(view: View, plan: Plan, discussion: PlanDiscussion, resolved: boolean): UiNode {
    const expanded = expandedDiscussions.has(discussion.id);
    const long = discussion.text.length > clampChars();
    // The date is always the marker — a discussion is not necessarily
    // step-scoped (user feedback 2026-12-28); the step, when attached, rides
    // along as a suffix beside the timestamp, and resolved rows carry a
    // "Resolved" tag beside it (user feedback 2026-12-28: the status must
    // read at a glance per row, not as a divider label).
    const parts = [formatDate(discussion.createdAt)];
    if (discussion.stepID) parts.push(discussion.stepID);
    if (resolved) parts.push(T("discussion.resolved"));
    const marker = parts.join(" · ");
    const comments = discussion.comments ?? [];
    const active = composer?.discussionID === discussion.id ? composer : null;
    // The closing comment: the thread's LAST comment is always the closing one
    // (re-resolving updates it), so on resolved threads it is the highlight
    // target — the user asked to make the comment that resolved stand out
    // (2026-12-29).
    const closingID = resolved && comments.length > 0 ? comments[comments.length - 1]!.id : null;
    // Whole-thread collapse from the root line (user request 2026-12-29):
    // pressing the root hides every comment; the count chip says how many.
    const threadCollapsed = collapsedThreads.has(discussion.id);

    const rootButtons: UiNode[] = resolved
      ? [
          // Text buttons, not icons (user feedback): resolve and reopen read
          // as actions at a glance.
          button({
            key: K(`discussion-reopen-${discussion.id}`),
            text: T("discussion.reopen"),
            size: "small",
            variant: "ghost-muted",
            disabled: saving,
            onPress: view.Handler(() => void reopenDiscussion(plan, discussion)),
          }),
        ]
      : [
          ...(hoveredID === discussion.id
            ? [
                button({
                  key: K(`discussion-reply-${discussion.id}`),
                  text: T("discussion.reply"),
                  size: "small",
                  variant: "ghost-muted",
                  disabled: saving,
                  onPress: view.Handler(() => startComposer(discussion, "comment", null)),
                }),
              ]
            : []),
          button({
            key: K(`discussion-resolve-${discussion.id}`),
            text: T("discussion.resolveAction"),
            size: "small",
            variant: "ghost-muted",
            disabled: saving,
            onPress: view.Handler(() => startComposer(discussion, "resolve", null)),
          }),
          ...(long
            ? [
                button({
                  key: K(`discussion-expand-${discussion.id}`),
                  text: expanded ? T("discussion.collapse") : T("discussion.expand"),
                  size: "small",
                  variant: "ghost-muted",
                  onPress: view.Handler(() => toggleDiscussionExpand(discussion.id)),
                }),
              ]
            : []),
        ];

    return col({ w: "full", gap: 4 }, [
      // The root message is the hover target: hovering its lines reveals the
      // reply button. Comments are sibling targets outside it.
      col({
        key: K(`msg-${discussion.id}`),
        w: "full",
        gap: 4,
        hover: "surface-hover",
        focusable: true,
        onHover: view.Handler((event) => setHoveredID(discussion.id, event.entered)),
        // The root line is the whole-thread collapse trigger (no chevron):
        // pressing it hides every comment. Nested action buttons stop
        // propagation, so Reopen/Resolve/reply never toggle.
        ...(comments.length > 0
          ? {
              label: threadCollapsed ? T("discussion.expandBranch") : T("discussion.collapseBranch"),
              help: threadCollapsed ? T("discussion.expandBranch") : T("discussion.collapseBranch"),
              onPress: view.Handler(() => toggleThreadCollapse(discussion.id)),
            }
          : {}),
      }, [
        row({ w: "full", justify: "between", align: "center" }, [
          row({ gap: 6, align: "center" }, [
            text(marker, { size: 11, color: "text-faint", noWrap: true }),
            // Hidden-count chip (notes tagChips badge): how many comments the
            // collapsed root hides.
            ...(threadCollapsed && comments.length > 0
              ? [
                  badge({
                    key: K(`hidden-thread-${discussion.id}`),
                    text: String(comments.length),
                    help: T("discussion.hiddenCount.help", { count: comments.length }),
                  }),
                ]
              : []),
          ]),
          row({ gap: 4 }, rootButtons),
        ]),
        text(discussion.text, {
          size: 13,
          wrap: true,
          color: resolved ? "text-muted" : "text-base",
          ...(long && !expanded ? { maxLines: CLAMP_LINES } : {}),
        }),
      ]),
      // The composer answering the ROOT (resolve, or a root-level reply).
      ...(active && active.replyTo === null ? [composerBlock(view, plan, discussion, active)] : []),
      // A collapsed root hides the whole thread.
      ...(threadCollapsed ? [] : threadRows(view, plan, discussion, comments, resolved, active, closingID)),
    ]);
  }

  /** Grouped thread walk: each comment renders DIRECTLY under the one it
   *  answers (the "|-" of the approved sketch), siblings in posting order,
   *  depth = parent depth + 1; orphans (unknown parent) fall back to root
   *  level. The old chronological flat order detached a reply from its
   *  parent — a reply to an early comment surfaced at the bottom of the list
   *  (user bug report 2026-12-29: the composer for a reply to "Parece que
   *  funciona" opened under a later comment). */
  function threadRows(
    view: View,
    plan: Plan,
    discussion: PlanDiscussion,
    comments: readonly PlanDiscussionComment[],
    resolved: boolean,
    active: { discussionID: string; replyTo: string | null; mode: "resolve" | "comment" } | null,
    closingID: string | null,
  ): UiNode[] {
    const byId = new Set(comments.map((comment) => comment.id));
    const kids = new Map<string | null, PlanDiscussionComment[]>();
    for (const comment of comments) {
      const parent = comment.replyID && byId.has(comment.replyID) ? comment.replyID : null;
      const list = kids.get(parent);
      if (list) list.push(comment);
      else kids.set(parent, [comment]);
    }
    // Descendant count for the hidden-count chip: the whole subtree under a
    // collapsed comment (replies, replies-to-replies, …).
    const countDesc = (id: string): number => {
      let n = 0;
      for (const kid of kids.get(id) ?? []) n += 1 + countDesc(kid.id);
      return n;
    };
    const rows: UiNode[] = [];
    const walk = (parent: string | null, depth: number): void => {
      for (const comment of kids.get(parent) ?? []) {
        const hasKids = (kids.get(comment.id) ?? []).length > 0;
        const collapsed = collapsedComments.has(comment.id);
        rows.push(
          commentRow(
            view, plan, discussion, comment, resolved, depth, active,
            comment.id === closingID, hasKids, collapsed, collapsed ? countDesc(comment.id) : 0,
          ),
        );
        // A collapsed branch hides its descendants: do not walk into them.
        if (!collapsed) walk(comment.id, depth + 1);
      }
    };
    walk(null, 1);
    return rows;
  }

  function commentRow(
    view: View,
    plan: Plan,
    discussion: PlanDiscussion,
    comment: PlanDiscussionComment,
    resolved: boolean,
    depth: number,
    active: { discussionID: string; replyTo: string | null; mode: "resolve" | "comment" } | null,
    isClosing: boolean,
    hasKids: boolean,
    collapsed: boolean,
    hiddenCount: number,
  ): UiNode {
    const role = comment.role === "agent" ? T("discussion.roleAgent") : T("discussion.roleUser");
    const marker = `${role} · ${formatDate(comment.createdAt)}`;
    const children: UiNode[] = [
      row({ w: "full", justify: "between", align: "center" }, [
        row({ gap: 6, align: "center" }, [
          text(marker, { size: 11, color: "text-faint", noWrap: true }),
          // The comment that resolved the thread wears the success tag
          // (success = concluded/verified, the semantic map) — the highlight
          // the user asked for (2026-12-29).
          ...(isClosing ? [pill({ text: T("discussion.closingTag"), tone: "success" })] : []),
          // Hidden-count chip, the notes tagChips pattern (badge = compact
          // muted tag): how many replies the collapsed branch hides.
          ...(collapsed && hiddenCount > 0
            ? [
                badge({
                  key: K(`hidden-count-${comment.id}`),
                  text: String(hiddenCount),
                  help: T("discussion.hiddenCount.help", { count: hiddenCount }),
                }),
              ]
            : []),
        ]),
        ...(resolved || hoveredID !== comment.id
          ? []
          : [
              // Revealed while this message is hovered (user feedback
              // 2026-12-29); takes the press and opens the composer.
              button({
                key: K(`discussion-reply-${comment.id}`),
                text: T("discussion.reply"),
                size: "small",
                variant: "ghost-muted",
                disabled: saving,
                onPress: view.Handler(() => startComposer(discussion, "comment", comment.id)),
              }),
            ]),
      ]),
      text(comment.text, {
        size: 13,
        wrap: true,
        // The closing comment keeps full contrast (not muted) and medium
        // weight: the highlight reads at a glance inside a resolved thread.
        color: resolved && !isClosing ? "text-muted" : "text-base",
        ...(isClosing ? { weight: "medium" } : {}),
      }),
    ];
    // The message line is the collapse trigger: pressing anywhere on the
    // highlighted line toggles the branch (user feedback 2026-12-29). Only
    // comments with replies are pressable; the nested reply button and the
    // composer stop propagation / sit outside, so they never toggle.
    const message = col(
      {
        key: K(`msg-${comment.id}`),
        w: "full",
        gap: 2,
        hover: "surface-hover",
        focusable: true,
        onHover: view.Handler((event) => setHoveredID(comment.id, event.entered)),
        ...(hasKids
          ? {
              label: collapsed ? T("discussion.expandBranch") : T("discussion.collapseBranch"),
              help: collapsed ? T("discussion.expandBranch") : T("discussion.collapseBranch"),
              onPress: view.Handler(() => toggleCommentCollapse(comment.id)),
            }
          : {}),
        // Indent with padding, not margin: `w: "full"` + `ml` makes the box
        // 100% of the parent PLUS the margin, so the right-aligned reply
        // button overflows past the edge (user screenshot 2026-12-29: the
        // cut only hits indented rows). `pl` insets the content and keeps
        // the box inside the parent.
        ...(depth > 0 ? { pl: depth * COMMENT_INDENT } : {}),
      },
      children,
    );
    // The composer answering THIS comment sits OUTSIDE the pressable line so
    // typing into it never toggles the branch; it keeps the same indent.
    if (active && active.mode === "comment" && active.replyTo === comment.id) {
      return col({ w: "full", gap: 2 }, [
        message,
        col({ w: "full", ...(depth > 0 ? { pl: depth * COMMENT_INDENT } : {}) }, [
          composerBlock(view, plan, discussion, active),
        ]),
      ]);
    }
    return message;
  }

  /** The write block: field + post/cancel. The post button depends on mode. */
  function composerBlock(
    view: View,
    plan: Plan,
    discussion: PlanDiscussion,
    active: { discussionID: string; replyTo: string | null; mode: "resolve" | "comment" },
  ): UiNode {
    const post =
      active.mode === "resolve"
        ? button({
            key: K(`discussion-post-resolve-${discussion.id}`),
            text: T("discussion.postResolve"),
            size: "small",
            variant: "ghost-muted",
            disabled: saving,
            onPress: view.Handler(() => void resolveDiscussion(plan, discussion, resolveEd.Text())),
          })
        : button({
            key: K(`discussion-post-comment-${discussion.id}`),
            text: T("discussion.postComment"),
            size: "small",
            variant: "ghost-muted",
            disabled: saving,
            onPress: view.Handler(() => void postComment(plan, discussion, resolveEd.Text(), active.replyTo)),
          });
    return col({ w: "full", gap: 4 }, [
      field({
        key: K(`discussion-composer-${discussion.id}`),
        editor: resolveEd,
        placeholder: T("discussion.commentPlaceholder"),
        multiline: true,
        w: "full",
      }),
      row({ gap: 4 }, [
        post,
        button({
          key: K(`discussion-cancel-${discussion.id}`),
          text: T("discussion.cancel"),
          size: "small",
          variant: "ghost-muted",
          onPress: view.Handler(() => cancelComposer()),
        }),
      ]),
    ]);
  }

  function toggleDiscussionExpand(id: string): void {
    if (expandedDiscussions.has(id)) expandedDiscussions.delete(id);
    else expandedDiscussions.add(id);
    discSig.Fire();
  }

  /** Per-branch collapse inside a thread: hide/show a comment's descendants. */
  function toggleCommentCollapse(id: string): void {
    if (collapsedComments.has(id)) collapsedComments.delete(id);
    else collapsedComments.add(id);
    discSig.Fire();
  }

  /** Whole-thread collapse: hide/show every comment of a discussion (root line). */
  function toggleThreadCollapse(id: string): void {
    if (collapsedThreads.has(id)) collapsedThreads.delete(id);
    else collapsedThreads.add(id);
    discSig.Fire();
  }

  function toggleBody(): void {
    bodyOpen = !bodyOpen;
    discSig.Fire();
  }

  function toggleDiscussions(): void {
    discussionsOpen = !discussionsOpen;
    discSig.Fire();
  }

  function buildDetail(view: View, plan: Plan): UiNode {
    const parts = buildDetailHead(view, plan);
    return col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, [
      parts.backRow,
      parts.headRow,
      parts.meta,
      parts.progressRow,
      parts.actions,
      buildDetailSections(view, plan),
    ]);
  }

  /* ---------- main render ---------- */
  function render(view: View): UiNode {
    // s8: Memo wrap removed — cached node loses pointer-click focus;
    // version stays as a reactive tracking guard only.
    const version = `${mode}:${localeId()}:${listSig.Version()}:${filterSig.Version()}:${selSig.Version()}:${editorSig.Version()}:${execSig.Version()}:${discSig.Version()}`;
    void version;
    return buildBody(view);
  }

  function buildBody(view: View): UiNode {
    const base = selectedID && detail ? buildDetail(view, detail) : buildList(view);
    if (!editorOpen) return base;
    // The editor is a pinned box over the surface (never a dialog: that
    // would close the overlay it was opened from).
    return col({ w: "full", h: "full" }, [base, buildEditor(view)]);
  }

  /* ---------- editor render ---------- */
  function buildEditor(view: View): UiNode {
    const editing = Boolean(editorID);
    const stepRows = editorStepEds.map((ed, index) =>
      row({ w: "full", gap: 6, align: "center" }, [
        field({
          key: K(`editor-step-${index}`),
          editor: ed,
          label: `${T("stepsLabel")} ${index + 1}`,
          grow: 1,
        }),
        button({
          key: K(`editor-step-up-${index}`),
          text: "↑",
          label: T("moveUp"),
          size: "small",
          variant: "ghost-muted",
          disabled: index === 0,
          onPress: view.Handler(() => moveEditorStep(index, -1)),
        }),
        button({
          key: K(`editor-step-down-${index}`),
          text: "↓",
          label: T("moveDown"),
          size: "small",
          variant: "ghost-muted",
          disabled: index === editorStepEds.length - 1,
          onPress: view.Handler(() => moveEditorStep(index, 1)),
        }),
        iconButton({
          key: K(`editor-step-remove-${index}`),
          icon: "close",
          label: T("removeStep"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(() => removeEditorStep(index)),
        }),
      ]),
    );

    // ui.box is an overlay (children stack on top of each other, no direction);
    // a vertical form needs ui.col (contract UiBoxProps is shared by box/row/col,
    // so every prop below still applies). Notes #494 — same misuse as the board.
    return col(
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
        row({ w: "full", gap: 8, align: "center" }, [
          text(editing ? T("editPlan") : T("newPlan"), { size: 15, weight: "semibold", color: "text-strong", grow: 1 }),
          iconButton({
            key: K("editor-close"),
            icon: "close",
            label: T("cancel"),
            variant: "ghost-muted",
            size: "small",
            onPress: view.Handler(() => closeEditor()),
          }),
        ]),
        col({ w: "full", gap: 4 }, [
          text(T("titleLabel"), { size: 12, color: "text-weak" }),
          field({ key: K("editor-title"), editor: editorTitleEd, w: "full" }),
        ]),
        // grow: the editor is pinned to the full surface, so the body absorbs
        // the free vertical space (user feedback: h: 120 was too small).
        col({ w: "full", grow: 1, gap: 4 }, [
          text(T("bodyLabel"), { size: 12, color: "text-weak" }),
          field({ key: K("editor-body"), editor: editorBodyEd, placeholder: T("bodyHint"), multiline: true, w: "full", grow: 1 }),
          text(T("bodyHint"), { size: 11, color: "text-weaker" }),
        ]),
        row({ w: "full", gap: 8, align: "center" }, [
          text(T("stepsLabel"), { size: 12, color: "text-weak", grow: 1 }),
          button({
            key: K("editor-add-step"),
            text: T("addStep"),
            icon: "plus",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => addEditorStep()),
          }),
        ]),
        col({ w: "full", gap: 6 }, stepRows),
        editorError !== ""
          ? box({ w: "full", pad: 8, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
              text(editorError, { size: 12, color: "status-danger-strong", wrap: true }),
            ])
          : null,
        row({ w: "full", gap: 8, justify: "end" }, [
          button({
            key: K("editor-cancel"),
            text: T("cancel"),
            size: "small",
            variant: "ghost",
            disabled: saving,
            onPress: view.Handler(() => closeEditor()),
          }),
          button({
            key: K("editor-save"),
            text: T("savePlan"),
            size: "small",
            variant: "contrast",
            loading: saving,
            onPress: view.Handler(() => void saveEditor()),
          }),
        ]),
      ],
    );
  }

  /* ---------- project filter popover (overlay only) ---------- */
  const comboSearch = ctx.CreateEditor("");

  function renderComboPopover(view: View): UiNode {
    const version = `${localeId()}:${comboSearch.Version()}:${filterSig.Version()}:${listSig.Version()}`;
    void version; // s8: tracking guard only; Memo wrap removed (pointer-focus killer)
    return buildComboPopover(view);
  }

  function buildComboPopover(view: View): UiNode {
    const q = comboSearch.Text().trim().toLowerCase();
    const options = projectOptions().filter((opt) => !q || opt.toLowerCase().includes(q));
    const rows =
      options.length === 0
        ? [text(T("filter.none"), { size: 13, color: "text-weak", py: 8, px: 8 })]
        : options.map((opt) =>
            checkbox({
              key: K(`combo-opt-project-${opt}`),
              text: projectSectionLabel(opt),
              description: opt,
              checked: projectFilter.includes(opt),
              onChange: view.Handler(() => toggleProject(opt)),
            }),
          );
    // Same surface rule as the notes combo popovers: the popover shell does
    // not paint a background, so the content must (opaque fill + border).
    return col({ w: "full", gap: 6, pad: 8, fill: "surface-1", border: "border-weak", radius: 8, shadow: "floating" }, [
      field({ key: K("combo-search-project"), editor: comboSearch, placeholder: T("filter.searchPlaceholder"), icon: "magnifying-glass" }),
      col({ w: "full", gap: 4, maxH: 240, scrollY: true }, rows),
      row({ w: "full", justify: "end" }, [
        button({
          key: K("combo-clear-project"),
          text: T("filter.clear"),
          size: "small",
          variant: "ghost",
          disabled: projectFilter.length === 0,
          onPress: view.Handler(() => clearProjects()),
        }),
      ]),
      text(T("filter.projects.label"), { size: 11, color: "text-weaker" }),
    ]);
  }

  /* ---------- triggers ---------- */
  // The query is a client-side filter: redraw immediately, mirror the store
  // on a debounce (the legacy refetched nothing on query).
  let searchTimer: TaskHandle | null = null;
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
  function poll(): void {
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
    const syncLocale = (): void => {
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
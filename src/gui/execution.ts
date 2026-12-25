/**
 * Executing a plan: the action shared by the Plans panel, the composer pill
 * and the all-plans overlay. Port of the old execute/execution GUI modules.
 *
 * The Psychoscript contract has no mounted-session client, so session control
 * (create, switch agent, prompt, synthetic, interrupt) goes over raw HTTP with
 * `Server.RequestAsync`, and the execution state lives in the global store
 * (`Store.Value`) driven by `Sessions.Changed` + `session.execution.*` events.
 * One handle per server + session owns the state and the action, shared by
 * every entry point, so the panel shows Pausar for a run started elsewhere.
 *
 * ESM source bundled by esbuild; host service types are ambient.
 */

import { errorMessage, toError } from "./errors";
import { createRpc } from "./rpc";

/** The agent a run switches the session to (src/server/flow-rules.ts). */
export const RUN_AGENT = "executor";
/** The agent a pause returns the session to. */
export const PAUSE_AGENT = "planner";

/** How long a clicked execution waits for the session to turn running. */
const PENDING_MS = 5_000;

/** The execution state one server + session keeps. */
export interface ExecutionState {
  planID: string | null;
  pending: boolean;
  startedAt: number | null;
}

/** One state-transition pass input. */
interface ExecutionChange {
  running: boolean;
  now: number;
  pendingMs: number;
}

/** Port of src/server/execution-state.ts (kept pure; the GUI cannot import TS). */
export const EXECUTION_INITIAL: ExecutionState = { planID: null, pending: false, startedAt: null };

/**
 * The next state after a change, or undefined when nothing should change.
 * `pending` becomes the running state, an idle session forgets the finished
 * run, and a pending run that never starts expires.
 */
export function nextExecution(state: ExecutionState, change: ExecutionChange): ExecutionState | undefined {
  if (change.running) {
    return state.pending ? { ...state, pending: false, startedAt: null } : undefined;
  }
  if (state.pending) {
    const remaining = state.startedAt === null ? 0 : change.pendingMs - (change.now - state.startedAt);
    return remaining > 0 ? undefined : EXECUTION_INITIAL;
  }
  return state.planID === null ? undefined : EXECUTION_INITIAL;
}

/** Whether a new execution must be refused for this session. */
export function executionBusy(state: ExecutionState, running: boolean): boolean {
  return running || state.pending;
}

/* ---------- session-context markers (port of src/server/session-context.ts) ---------- */

/** The kind of session the plugin creates, for the icon and metadata. */
export type SessionContextKind = "work-item-create" | "work-item-edit" | "plan" | "replan" | "run" | "merge";

const CONTEXT_ICON: Record<SessionContextKind, string> = {
  "work-item-create": "📋",
  "work-item-edit": "📋",
  plan: "🧠",
  replan: "🧠",
  run: "▶️",
  merge: "🔀",
};

const CONTEXT_ICON_NAME: Record<SessionContextKind, string> = {
  "work-item-create": "checklist",
  "work-item-edit": "checklist",
  plan: "brain",
  replan: "brain",
  run: "fill-triangle-down",
  merge: "branch",
};

/** Machine-readable metadata keys the plugin sets on the sessions it creates. */
const SESSION_CONTEXT_KEY = "plans.context";
const SESSION_ICON_KEY = "plans.icon";

export function sessionMetadata(context: SessionContextKind): Record<string, string> {
  return { [SESSION_CONTEXT_KEY]: context, [SESSION_ICON_KEY]: CONTEXT_ICON_NAME[context] };
}

export function markSessionTitle(title: string, context: SessionContextKind): string {
  return `${CONTEXT_ICON[context]} ${title}`;
}

/* ---------- HTTP session client ---------- */

/** The session-control client (raw HTTP against the bound server). */
export interface SessionClient {
  create(input: unknown): Promise<{ id: string }>;
  get(sessionID: string): Promise<unknown>;
  update(sessionID: string, patch: unknown): Promise<unknown>;
  switchAgent(sessionID: string, agent: string): Promise<unknown>;
  prompt(sessionID: string, input: unknown): Promise<unknown>;
  synthetic(sessionID: string, input: unknown): Promise<unknown>;
  interrupt(sessionID: string): Promise<{ interrupted: boolean }>;
}

/**
 * Build the session-control client for a surface: raw HTTP against the bound
 * server, the successor of the legacy `client.session.*` API.
 * @param Server the Server service
 * @param getServer the surface's bound server key
 */
export function createSessionClient(
  Server: ServerService,
  getServer: () => string | undefined | null,
): SessionClient {
  async function request(method: HttpMethod, path: string, body?: unknown): Promise<unknown> {
    const server = getServer();
    const options = server ? { server } : undefined;
    const res = await Server.RequestAsync(method, path, body, options);
    if (!res.ok) {
      // HTTP errors carry the server's message in the JSON body (e.g.
      // `{ message: "Location not found: /dir" }`); prefer it over the
      // bare status so the location-not-found recovery can recognize it.
      const detail =
        res.json && typeof res.json === "object" && typeof res.json.message === "string"
          ? (res.json as { message: string }).message
          : undefined;
      throw new Error(detail || res.error || `HTTP ${res.status} on ${path}`);
    }
    return res.json;
  }

  return {
    create: async (input) => {
      const json = await request("POST", "/api/session", input);
      const obj = json as { data?: { id: string } } | null | undefined;
      return obj?.data ?? (json as { id: string });
    },
    get: async (sessionID) => {
      const json = await request("GET", `/api/session/${sessionID}`);
      const obj = json as { data?: unknown } | null | undefined;
      return obj?.data ?? json;
    },
    update: (sessionID, patch) => request("PATCH", `/api/session/${sessionID}`, patch),
    switchAgent: (sessionID, agent) => request("POST", `/api/session/${sessionID}/agent`, { agent }),
    prompt: (sessionID, input) => request("POST", `/api/session/${sessionID}/prompt`, input),
    synthetic: (sessionID, input) => request("POST", `/api/session/${sessionID}/synthetic`, input),
    interrupt: async (sessionID) => {
      const json = await request("POST", `/api/session/${sessionID}/interrupt`);
      const obj = json as { interrupted?: boolean } | null | undefined;
      return { interrupted: obj?.interrupted === true };
    },
  };
}

/** The effective model for the next plugin-created session (modelDefault RPC). */
export async function sessionModel(api: PlansRpcClient): Promise<ModelRef | undefined> {
  try {
    const result = await api.modelDefault({});
    if (!result || result.ok !== true) return undefined;
    return result.resolved;
  } catch {
    return undefined;
  }
}

/* ---------- execution targets ---------- */

/** Where an execution runs: a server, a session and optionally a directory. */
export interface ExecutionTarget {
  server: string | null;
  sessionId: string;
  directory?: string;
}

/** The routed session of a side panel or the pill. */
export function sessionTarget(session: Session): ExecutionTarget {
  return { server: session.serverId, sessionId: session.id, directory: session.directory };
}

/** A plan's own session: the overlay runs plans in place when nothing is routed. */
export function planTarget(server: string | null, plan: Plan): ExecutionTarget {
  return { server, sessionId: plan.sessionID, directory: undefined };
}

/* ---------- runPlan ---------- */

/** The inputs `runPlan` needs for one execution. */
export interface RunPlanInput {
  /** The plugin context (Tabs for opening the tab). */
  ctx: WindowContext;
  target: ExecutionTarget;
  plan: Plan;
  /** The plans RPC client for target.server. */
  api: PlansRpcClient;
  /** The HTTP session client for target.server. */
  sessions: SessionClient;
  /** The locale translator. */
  T: TFunc;
  /** The interface tag for server-side notifications. */
  locale: string;
}

/** What `runPlan` did: the (possibly moved) plan and whether it moved. */
export interface RunPlanResult {
  plan: Plan;
  moved: boolean;
}

/**
 * Runs `plan` in `target`. A plan from another session is moved into it first,
 * which needs the session's directory. Throws on any failed step so callers
 * can show the error and restore their own state.
 */
export async function runPlan(input: RunPlanInput): Promise<RunPlanResult> {
  const { ctx, target, plan, api, sessions, T, locale } = input;
  const { Tabs } = ctx.services;
  let current = plan;
  let moved = false;

  if (plan.sessionID !== target.sessionId) {
    const directory = target.directory;
    if (!directory) throw new Error(T("toast.moveError"));
    const result = await api.move({ id: plan.id, sessionID: target.sessionId, locale }, { directory });
    if (!result.ok) throw new Error(result.error ?? T("toast.moveError"));
    if (result.plan) current = result.plan;
    moved = true;
  }

  // The work item names the need the plan serves; a missing item (deleted or
  // unlinked) simply falls back to the plan-only prompt.
  const workItemID = current.workItemID;
  const detail = workItemID
    ? await api.getWorkItem(workItemID).catch(() => null)
    : null;

  // The executor gets its contract from the persisted <plans-flow> message,
  // so the seed only names the plan (and the item).
  const seed = detail
    ? T("execute.promptItemShort", {
          title: current.title,
          id: current.id,
          itemTitle: detail.item.title,
          itemId: detail.item.id,
        })
    : T("execute.promptShort", { title: current.title, id: current.id });

  // Where it runs: solo switches the repository to wi/<item>; parallel opens
  // a session in a worktree. A failure here falls back to the current
  // session instead of blocking the execution.
  const begun = await api
    .executionBegin({ planID: current.id, workItemID: current.workItemID, sessionID: target.sessionId })
    .catch(() => null);
  // A pending dependency is not an isolation failure: stop instead of running
  // without its branch.
  if (begun && !begun.ok && begun.blocked) {
    throw new Error(begun.error ?? T("execute.blocked"));
  }
  const worktree = begun?.ok && begun.mode === "worktree" ? begun.directory : undefined;

  let sessionID = target.sessionId;
  if (worktree) {
    const model = await sessionModel(api);
    const created = await sessions.create({
      agent: RUN_AGENT,
      title: markSessionTitle(T("execute.worktreeTitle", { title: current.title }), "run"),
      metadata: sessionMetadata("run"),
      model,
      location: { directory: worktree },
    });
    sessionID = created.id;
    const into = await api.move({ id: current.id, sessionID, locale }, { directory: worktree });
    if (into.ok && into.plan) current = into.plan;
    moved = true;
    Tabs.Open({ server: target.server ?? undefined, sessionId: sessionID, focus: true });
  } else if (begun?.ok && begun.mode === "solo" && begun.branch) {
    ctx.services.Toast.Show({
      title: T("execute.branch", { branch: begun.branch }),
      variant: "success",
    });
  }

  const startIn = async (sid: string) => {
    await sessions.switchAgent(sid, RUN_AGENT);
    await sessions.prompt(sid, { text: seed });
  };

  try {
    await startIn(sessionID);
  } catch (error) {
    const message = errorMessage(error);
    // The plan may have been written in a worktree that no longer exists
    // (a finished run). Give it a live session in the directory beginWork
    // chose — or the plan's own project, when even that call failed — and
    // retry once.
    const directory = (begun?.ok ? begun.directory : undefined) ?? current.projectDirectory;
    if (!/location not found/i.test(message) || !directory) throw toError(error);
    const model = await sessionModel(api);
    const recovered = await sessions.create({
      agent: RUN_AGENT,
      title: markSessionTitle(T("execute.worktreeTitle", { title: current.title }), "run"),
      metadata: sessionMetadata("run"),
      model,
      location: { directory },
    });
    const into = await api.move({ id: current.id, sessionID: recovered.id, locale }, { directory });
    if (into.ok && into.plan) current = into.plan;
    moved = true;
    Tabs.Open({ server: target.server ?? undefined, sessionId: recovered.id, focus: true });
    await startIn(recovered.id);
  }

  return { plan: current, moved };
}

/* ---------- the execution handle ---------- */

/** One server + session's execution state machine and actions. */
export interface ExecutionHandle {
  /** The session is running a plan, or a click is still in flight. */
  busy(): boolean;
  /** This plan is the one executing here. */
  isExecuting(plan: Plan): boolean;
  execute(plan: Plan): Promise<RunPlanResult | undefined>;
  pause(plan: Plan): Promise<void>;
  /** The handle's redraw signal, for memo versions. */
  readonly sig: ScriptSignal<any[]>;
}

/**
 * Build the execution module for a window: one handle per server + session,
 * cached for the window, owning the state machine and the actions.
 * @param ctx the plugin context
 */
export function createExecution(ctx: WindowContext) {
  const { Sessions, Server, Store, Toast, I18n } = ctx.services;
  const handles = new Map<string, ExecutionHandle>();
  const T: TFunc = (key, args) => I18n.T(key, args);
  const localeTag = () => I18n.Locale().tag;

  function runningFor(target: ExecutionTarget): boolean {
    const session = Sessions.Get(target.sessionId, target.server ?? undefined);
    return session ? session.busy === true : false;
  }

  function executionFor(target: ExecutionTarget): ExecutionHandle {
    const key = `${target.server}\u0000${target.sessionId}`;
    const cached = handles.get(key);
    if (cached) return cached;

    const api = createRpc(Server, () => target.server);
    const sessions = createSessionClient(Server, () => target.server);
    const store = Store.Value<ExecutionState>(`execution:${target.server}:${target.sessionId}`, EXECUTION_INITIAL);
    // Fires on every state transition so panels and the pill redraw.
    const sig = ctx.CreateSignal();
    let timer: TaskHandle | null = null;

    // One transition pass per change, whichever entry point started the
    // run: `pending` turns into the running state, an idle session forgets
    // the finished run, and a pending run that never starts expires.
    function sync(): void {
      const state = store.Get();
      const change: ExecutionChange = { running: runningFor(target), now: Date.now(), pendingMs: PENDING_MS };
      const next = nextExecution(state, change);
      if (timer !== null) {
        task.cancel(timer);
        timer = null;
      }
      if (next) {
        store.Set(next);
        sig.Fire();
        // The session went idle: whoever ran the plan is done, so the
        // execution row stops blocking solo work in that repository.
        if (next.planID === null && state.planID !== null) {
          void api.executionEnd({ planID: state.planID }).catch(() => undefined);
        }
      }
      if (!change.running && state.pending && state.startedAt !== null) {
        const remaining = PENDING_MS - (change.now - state.startedAt);
        if (remaining > 0) {
          // task.delay takes SECONDS.
          timer = task.delay((remaining + 25) / 1000, () => {
            timer = null;
            sync();
          });
        }
      }
    }

    // The session is the source of truth for `busy`; execution events give
    // the same transitions without polling.
    Sessions.Changed.Connect((session) => {
      if (session?.id === target.sessionId) sync();
    });
    Server.OnEvent("session.execution.", { server: target.server ?? undefined }).Connect((event) => {
      if (event?.data?.sessionID === target.sessionId) sync();
    });

    const notify = (title: string, variant: ToastVariant, cause?: unknown): void => {
      Toast.Show({
        title,
        ...(cause === undefined ? {} : { description: errorMessage(cause) }),
        variant,
      });
    };

    const handle: ExecutionHandle = {
      busy: () => executionBusy(store.Get(), runningFor(target)),
      isExecuting: (plan) => {
        const state = store.Get();
        return state.planID === plan.id && (state.pending || runningFor(target));
      },
      execute: async (plan) => {
        if (executionBusy(store.Get(), runningFor(target))) {
          notify(T("toast.busy"), "error");
          return undefined;
        }
        store.Set({ planID: plan.id, pending: true, startedAt: Date.now() });
        sig.Fire();
        try {
          const run = await runPlan({ ctx, target, plan, api, sessions, T, locale: localeTag() });
          notify(T("toast.executing"), "success");
          return run;
        } catch (error) {
          store.Set(EXECUTION_INITIAL);
          sig.Fire();
          notify(T("toast.executeError"), "error", error);
          return undefined;
        }
      },
      pause: async (plan) => {
        try {
          const { interrupted } = await sessions.interrupt(target.sessionId);
          // Tell the next turn why the run paused, not just that the
          // mode changed.
          try {
            await sessions.synthetic(target.sessionId, {
              text: T("pause.synthetic", { title: plan.title, id: plan.id }),
              description: T("pause.action", { title: plan.title }),
              resume: false,
              metadata: { source: "plans", planID: plan.id, kind: "paused" },
            });
          } catch (error) {
            console.warn("[plans] could not record the pause message", error);
          }
          await sessions.switchAgent(target.sessionId, PAUSE_AGENT);
          // A plan the executor marked running goes back to active
          // when paused, so it can be resumed.
          if (plan.status === "running") {
            await api.update({ id: plan.id, status: "active", silent: true }).catch(() => undefined);
          }
          if (!interrupted) store.Set(EXECUTION_INITIAL);
          sig.Fire();
          notify(T("toast.pausing"), "success");
        } catch (error) {
          notify(T("toast.pauseError"), "error", error);
        }
      },
      sig,
    };

    handles.set(key, handle);
    return handle;
  }

  /**
   * The work-item surface (the overlay) has no routed session: execute
   * targets the session the user is in now (`Sessions.Routed()`); `runPlan`
   * moves the plan into it when it came from another one. With no current
   * session it falls back to the plan's own session.
   */
  function surfaceTarget(plan: Plan): ExecutionTarget {
    const current = Sessions.Routed();
    return current ? sessionTarget(current) : planTarget(currentServer(), plan);
  }

  function currentServer(): string | null {
    const routed = Sessions.Routed();
    return routed ? routed.serverId : null;
  }

  return { executionFor, sessionTarget, planTarget, surfaceTarget };
}
// Executing a plan: the action shared by the Plans panel, the composer pill
// and the all-plans overlay. Port of src/gui/execute.ts + src/gui/execution.ts.
//
// The new contract has no mounted-session client, so session control (create,
// switch agent, prompt, synthetic, interrupt) goes over raw HTTP with
// `Server.RequestAsync`, and the execution state lives in the global store
// (`Store.Value`) driven by `Sessions.Changed` + `session.execution.*` events.
// One handle per server + session owns the state and the action, shared by
// every entry point, so the panel shows Pausar for a run started elsewhere.

const { errorMessage, toError } = require("./errors");
const { createRpc } = require("./rpc");

/** The agent a run switches the session to (src/flow-rules.ts). */
const RUN_AGENT = "executor";
/** The agent a pause returns the session to. */
const PAUSE_AGENT = "planner";

/** How long a clicked execution waits for the session to turn running. */
const PENDING_MS = 5_000;

/** Port of src/execution-state.ts (kept pure; the GUI cannot import TS). */
const EXECUTION_INITIAL = { planID: null, pending: false, startedAt: null };

/**
 * The next state after a change, or undefined when nothing should change.
 * `pending` becomes the running state, an idle session forgets the finished
 * run, and a pending run that never starts expires.
 */
function nextExecution(state, change) {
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
function executionBusy(state, running) {
    return running || state.pending;
}

/* ---------- session-context markers (port of src/session-context.ts) ---------- */

const CONTEXT_ICON = {
    "work-item-create": "📋",
    "work-item-edit": "📋",
    plan: "🧠",
    replan: "🧠",
    run: "▶️",
    merge: "🔀",
};

const CONTEXT_ICON_NAME = {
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

function sessionMetadata(context) {
    return { [SESSION_CONTEXT_KEY]: context, [SESSION_ICON_KEY]: CONTEXT_ICON_NAME[context] };
}

function markSessionTitle(title, context) {
    return `${CONTEXT_ICON[context]} ${title}`;
}

/* ---------- HTTP session client ---------- */

/**
 * Build the session-control client for a surface: raw HTTP against the bound
 * server, the successor of the legacy `client.session.*` API.
 * @param {any} Server the Server service
 * @param {() => string | undefined | null} getServer the surface's bound server key
 */
function createSessionClient(Server, getServer) {
    async function request(method, path, body) {
        const server = getServer();
        const options = server ? { server } : undefined;
        const res = await Server.RequestAsync(method, path, body, options);
        if (!res.ok) {
            // HTTP errors carry the server's message in the JSON body (e.g.
            // `{ message: "Location not found: /dir" }`); prefer it over the
            // bare status so the location-not-found recovery can recognize it.
            const detail = res.json && typeof res.json === "object" && typeof res.json.message === "string"
                ? res.json.message
                : undefined;
            throw new Error(detail || res.error || `HTTP ${res.status} on ${path}`);
        }
        return res.json;
    }

    return {
        create: async (input) => {
            const json = await request("POST", "/api/session", input);
            return json?.data ?? json;
        },
        get: async (sessionID) => {
            const json = await request("GET", `/api/session/${sessionID}`);
            return json?.data ?? json;
        },
        update: (sessionID, patch) => request("PATCH", `/api/session/${sessionID}`, patch),
        switchAgent: (sessionID, agent) => request("POST", `/api/session/${sessionID}/agent`, { agent }),
        prompt: (sessionID, input) => request("POST", `/api/session/${sessionID}/prompt`, input),
        synthetic: (sessionID, input) => request("POST", `/api/session/${sessionID}/synthetic`, input),
        interrupt: async (sessionID) => {
            const json = await request("POST", `/api/session/${sessionID}/interrupt`);
            return { interrupted: json?.interrupted === true };
        },
    };
}

/** The effective model for the next plugin-created session (modelDefault RPC). */
async function sessionModel(api) {
    try {
        const result = await api.modelDefault({});
        if (!result || result.ok !== true) return undefined;
        return result.resolved;
    } catch {
        return undefined;
    }
}

/* ---------- execution targets ---------- */

/** The routed session of a side panel or the pill. */
function sessionTarget(session) {
    return { server: session.serverId, sessionId: session.id, directory: session.directory };
}

/** A plan's own session: the overlay runs plans in place when nothing is routed. */
function planTarget(server, plan) {
    return { server, sessionId: plan.sessionID, directory: undefined };
}

/* ---------- runPlan (port of src/gui/execute.ts) ---------- */

/**
 * Runs `plan` in `target`. A plan from another session is moved into it first,
 * which needs the session's directory. Throws on any failed step so callers
 * can show the error and restore their own state.
 *
 * @param {object} input.ctx the plugin context (Tabs for opening the tab)
 * @param {object} input.target { server, sessionId, directory? }
 * @param {object} input.api the plans RPC client for target.server
 * @param {object} input.sessions the HTTP session client for target.server
 * @param {(key: string, args?: object) => string} input.T the locale translator
 * @param {string} input.locale the interface tag for server-side notifications
 */
async function runPlan({ ctx, target, plan, api, sessions, T, locale }) {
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
    const detail = current.workItemID
        ? await api.getWorkItem({ id: current.workItemID }).catch(() => null)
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
        Tabs.Open({ server: target.server, sessionId: sessionID, focus: true });
    } else if (begun?.ok && begun.mode === "solo" && begun.branch) {
        ctx.services.Toast.Show({
            title: T("execute.branch", { branch: begun.branch }),
            variant: "success",
        });
    }

    const startIn = async (sid) => {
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
        Tabs.Open({ server: target.server, sessionId: recovered.id, focus: true });
        await startIn(recovered.id);
    }

    return { plan: current, moved };
}

/* ---------- the execution handle ---------- */

/**
 * Build the execution module for a window: one handle per server + session,
 * cached for the window, owning the state machine and the actions.
 * @param {any} ctx the plugin context
 */
function createExecution(ctx) {
    const { Sessions, Server, Store, Toast, I18n } = ctx.services;
    const handles = new Map();
    const T = (key, args) => I18n.T(key, args);
    const localeTag = () => I18n.Locale().tag;

    function runningFor(target) {
        const session = Sessions.Get(target.sessionId, target.server);
        return session ? session.busy === true : false;
    }

    function executionFor(target) {
        const key = `${target.server}\u0000${target.sessionId}`;
        const cached = handles.get(key);
        if (cached) return cached;

        const api = createRpc(Server, () => target.server);
        const sessions = createSessionClient(Server, () => target.server);
        const store = Store.Value(`execution:${target.server}:${target.sessionId}`, EXECUTION_INITIAL);
        // Fires on every state transition so panels and the pill redraw.
        const sig = ctx.CreateSignal();
        let timer = null;

        // One transition pass per change, whichever entry point started the
        // run: `pending` turns into the running state, an idle session forgets
        // the finished run, and a pending run that never starts expires.
        function sync() {
            const state = store.Get();
            const change = { running: runningFor(target), now: Date.now(), pendingMs: PENDING_MS };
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
            if (session.id === target.sessionId) sync();
        });
        Server.OnEvent("session.execution.", { server: target.server }).Connect((event) => {
            if (event?.data?.sessionID === target.sessionId) sync();
        });

        const notify = (title, variant, cause) => {
            Toast.Show({
                title,
                ...(cause === undefined ? {} : { description: errorMessage(cause) }),
                variant,
            });
        };

        const handle = {
            /** The session is running a plan, or a click is still in flight. */
            busy: () => executionBusy(store.Get(), runningFor(target)),
            /** This plan is the one executing here. */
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
            /** The handle's redraw signal, for memo versions. */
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
    function surfaceTarget(plan) {
        const current = Sessions.Routed();
        return current ? sessionTarget(current) : planTarget(currentServer(), plan);
    }

    function currentServer() {
        const routed = Sessions.Routed();
        return routed ? routed.serverId : null;
    }

    return { executionFor, sessionTarget, planTarget, surfaceTarget };
}

module.exports = {
    RUN_AGENT,
    PAUSE_AGENT,
    EXECUTION_INITIAL,
    nextExecution,
    executionBusy,
    sessionMetadata,
    markSessionTitle,
    createSessionClient,
    sessionModel,
    sessionTarget,
    planTarget,
    runPlan,
    createExecution,
};
// Plans GUI — the "Run plan" composer pill. Psychoscript port of
// src/gui/pill.tsx.
//
// The pill above the composer appears when the routed session is idle and has
// an active plan, and runs that plan through the shared execution handle — the
// same action as the panel's Execute button. Plans live in plans.db on the
// server, so this module keeps a per-session cache. The legacy `changed` RPC
// event has no verified bridge in the new contract (the server bus is
// in-process), so the cache refreshes on a 1 s per-session throttle inside
// show() — the host calls it on every composer redraw — and on
// Sessions.Changed; a broken RPC never breaks the composer.
//
// The legacy glyph was fill-triangle-down rotated by its own CSS; the new
// contract has no CSS, so the pill uses `outline-video` — the app's play glyph
// (the media toolbar's, a right-pointing triangle) — same as the panel's Execute.

const { createRpc } = require("./rpc");
const { pickRunnablePlan } = require("./seeds");

/** Minimum gap between two listing attempts for one session. */
const RETRY_MS = 1_000;

/**
 * Build the composer pill.
 * @param {object} bundle
 * @param {any} bundle.ctx the window context
 * @param {object} bundle.execution the execution module ({ executionFor, sessionTarget })
 */
function createPlanPill(bundle) {
    const { ctx, execution } = bundle;
    const { Sessions, Server, I18n } = ctx.services;
    const { executionFor, sessionTarget } = execution;
    const T = (key, args) => I18n.T(key, args);

    /** null: fetched and no active plan; missing: not fetched yet. */
    const cache = new Map();
    const seq = new Map();
    const attempted = new Map();
    const dirty = new Set();

    const sessionKey = (server, sessionId) => `${server}\u0000${sessionId}`;

    function refresh(server, sessionId, directory) {
        const key = sessionKey(server, sessionId);
        const turn = (seq.get(key) ?? 0) + 1;
        seq.set(key, turn);
        const api = createRpc(Server, () => server);
        api
            .list({ scope: "session", sessionID: sessionId, status: "active", limit: 1 }, { directory })
            .then((list) => {
                if (seq.get(key) !== turn) return;
                const plans = Array.isArray(list) ? list : [];
                cache.set(key, pickRunnablePlan(plans, sessionId) ?? null);
                dirty.delete(key);
            })
            .catch(() => {
                // A broken RPC must not break the composer; the next idle retries.
            });
    }

    function maybeRefresh(server, sessionId, directory) {
        const key = sessionKey(server, sessionId);
        const now = Date.now();
        if (now - (attempted.get(key) ?? 0) < RETRY_MS) return;
        attempted.set(key, now);
        refresh(server, sessionId, directory);
    }

    // Any session change (the turn going idle, a plan write landing) refreshes
    // the sessions the pill tracks; the host redraws the pill as the session
    // changes, so the cache lands at most one redraw behind.
    Sessions.Changed.Connect((session) => {
        const server = session.serverId;
        const key = sessionKey(server, session.id);
        if (cache.has(key) || dirty.has(key)) maybeRefresh(server, session.id, session.directory);
    });

    function show(props) {
        const session = Sessions.Get(props.sessionId);
        if (!session) return null;
        const server = session.serverId;
        const key = sessionKey(server, session.id);

        // The agent is running, or a click is still in flight: the pill has
        // nothing to run, and the next idle transition refetches in case the
        // plan changed during the turn. The execution handle owns that state,
        // so a run started from the panel behaves the same.
        if (executionFor(sessionTarget(session)).busy()) {
            dirty.add(key);
            return null;
        }

        if (dirty.delete(key) || !cache.has(key)) maybeRefresh(server, session.id, session.directory);

        const plan = cache.get(key);
        if (!plan) return null;

        const total = plan.steps.length;
        const done = plan.steps.reduce((count, step) => count + (step.status === "done" ? 1 : 0), 0);
        const label = total > 0 ? `${T("execute.pill")} · ${done}/${total}` : T("execute.pill");

        return {
            icon: "outline-video",
            tone: "success",
            label,
            title: T("execute.pillTitle", { title: plan.title }),
        };
    }

    function run(props) {
        const session = Sessions.Get(props.sessionId);
        if (!session) return;
        const plan = cache.get(sessionKey(session.serverId, session.id));
        if (!plan) return;
        // execute() refuses while busy (toast) — the pill is hidden then anyway.
        void executionFor(sessionTarget(session)).execute(plan);
    }

    /** The spec; init.js re-registers it on locale change. */
    function spec() {
        return { id: "execute-plan", order: 10, show, run };
    }

    return { spec };
}

module.exports = { createPlanPill };

// Session seeds and context blocks: the planning, replanning and AI session
// actions, plus the pure rules the surfaces share. Ports of
// src/gui/plan-context.ts, src/gui/work-item-context.ts, src/gui/plan-item.ts,
// src/gui/work-item-session.ts, src/plan-select.ts, src/work-plan.ts and
// src/gui/session-open.ts.
//
// The context blocks are pure and localized through `T`: the same block feeds
// every seed, and the seeds go in a user message, never in the persisted
// <plans-flow> role.

const { renderProductMap } = require("./work-map");
const { errorMessage } = require("./errors");
const { createRpc } = require("./rpc");
const { sessionModel, createSessionClient, sessionMetadata, markSessionTitle, PAUSE_AGENT } = require("./execution");

const OVERVIEW_LIMIT = 6000;
const MAP_LIMIT = 40;

function truncate(value, limit) {
    return value.length <= limit ? value : `${value.slice(0, limit).trimEnd()}…`;
}

/* ---------- context blocks (plan-context.ts + work-item-context.ts) ---------- */

/**
 * The product part of a session context: repository, product, overview and
 * the work map. Shared by the planning context and the work-item context.
 */
function productContextLines(input, T) {
    const lines = [T("work.plan.context.title")];
    if (input.repo) lines.push(T("work.plan.context.repo", { repo: input.repo }));
    lines.push(T("work.plan.context.product", { name: input.product.name }));

    const overview = input.product.overview?.trim();
    if (overview) {
        lines.push("", T("work.plan.context.overview"), "", truncate(overview, OVERVIEW_LIMIT));
    }

    const map = renderProductMap(
        input.map,
        { blockedBy: T("work.map.blockedBy"), more: T("work.map.more") },
        MAP_LIMIT,
    );
    if (map) lines.push("", T("work.plan.context.map", { count: input.map.length }), "", map);

    return lines;
}

function planContext(input, T) {
    const lines = productContextLines(input, T);
    lines.push("", T("work.plan.context.read"), T("work.plan.context.touches"));
    return lines.join("\n");
}

function workItemContext(input, T) {
    const lines = productContextLines(input, T);

    if (input.item) {
        const { id, title, status, body, blockedBy } = input.item;
        lines.push("", T("work.ai.context.item", { title, id }));
        lines.push(T("work.ai.context.status", { status }));
        if (blockedBy.length > 0) {
            lines.push(T("work.ai.context.blockedBy", { blockers: blockedBy.map((blocker) => blocker.title).join(", ") }));
        }
        lines.push(T("work.ai.context.body"), "", body.trim() || T("work.detail.noBody"));
    } else {
        lines.push(T("work.ai.context.productID", { id: input.product.id }));
    }

    lines.push("", T("work.ai.context.read"));
    return lines.join("\n");
}

/* ---------- pure rules (plan-select.ts + work-plan.ts) ---------- */

/**
 * Which plan the composer pill offers to run: only an `active` plan of the
 * routed session qualifies, and the most recently updated one wins.
 */
function pickRunnablePlan(plans, sessionID) {
    let best;
    for (const plan of plans) {
        if (plan.sessionID !== sessionID || plan.status !== "active") continue;
        if (!best || plan.updatedAt > best.updatedAt) best = plan;
    }
    return best;
}

/**
 * The item's own repository, else the product's primary, else the first.
 * A product always has at least one repository by construction.
 */
function repoForItem(product, repoID) {
    const explicit = repoID ? product.repos.find((repo) => repo.id === repoID) : undefined;
    return explicit ?? product.repos.find((repo) => repo.primary) ?? product.repos[0];
}

/* ---------- opening a session tab (session-open.ts) ---------- */

/**
 * Shows the session as a tab and then closes the overlay.
 *
 * Two rules live here because they are easy to get wrong apart:
 * - The tab belongs to the server that lists the session: ask the open
 *   sessions first and fall back to the caller's server.
 * - Open the tab BEFORE closing the overlay, so the dialog teardown does not
 *   happen while the app is still routing.
 *
 * @param {any} ctx the plugin context
 * @param {string} sessionID the session to show
 * @param {string} serverID the server to fall back to
 * @param {() => void} closeOverlay closes the overlay dialog
 */
function openSessionTab(ctx, sessionID, serverID, closeOverlay) {
    const { Sessions, Tabs } = ctx.services;
    const server = Sessions.List().find((entry) => entry.id === sessionID)?.serverId ?? serverID;
    Tabs.Open({ server, sessionId, focus: true });
    closeOverlay();
}

/* ---------- plan / replan a work item (plan-item.ts) ---------- */

/**
 * "Plan" action for a work item. With no plan it opens a fresh planning
 * session; with a plan it reuses the plan's session and asks for an edit of
 * the SAME plan (one plan per item).
 *
 * @param {object} input.ctx the plugin context
 * @param {string} input.server the bound server key
 * @param {object} input.detail the work item detail (item, product, map, plan)
 * @param {(key: string, args?: object) => string} input.T
 * @param {string} [input.directory] the chosen project directory; defaults to the item's repo
 */
async function planWorkItem({ ctx, server, detail, T, directory }) {
    const { Tabs } = ctx.services;
    const body = detail.item.body.trim() || T("work.detail.noBody");
    const plan = detail.plan;
    const repo = repoForItem(detail.product, detail.item.repoID ?? null);
    const targetDirectory = (directory ?? "").trim() || repo?.directory;

    const api = createRpc(ctx.services.Server, () => server);
    const sessions = createSessionClient(ctx.services.Server, () => server);

    // The planner gets its contract from the persisted <plans-flow> message,
    // so the seed only carries the item, the body and the save call.
    const prompt = plan
        ? T("work.replan.promptShort", {
              itemTitle: detail.item.title,
              itemId: detail.item.id,
              planId: plan.id,
              planTitle: plan.title,
              body,
          })
        : T("work.plan.promptShort", { itemTitle: detail.item.title, itemId: detail.item.id, body });
    // The repository, the product and the work map are per item: they belong
    // in the seed (a user message), never in the persisted <plans-flow> role.
    const seed = `${planContext({ repo: targetDirectory, product: detail.product, map: detail.map }, T)}\n\n${prompt}`;

    // Replanning continues in the session that wrote the plan, when it still
    // exists; a missing session falls through to a fresh one.
    if (plan) {
        const existing = await sessions.get(plan.sessionID).catch(() => undefined);
        if (existing) {
            try {
                // The update replaces the whole metadata object, so merge the
                // existing values first and tag the session as a replan.
                await sessions.update(existing.id, {
                    metadata: { ...(existing.metadata ?? {}), ...sessionMetadata("replan") },
                });
                await sessions.prompt(existing.id, { text: seed });
                Tabs.Open({ server, sessionId: existing.id, focus: true });
                return existing.id;
            } catch (error) {
                // The plan may live in a worktree a finished run already
                // removed; give it a fresh session in the repository instead
                // of failing.
                if (!/location not found/i.test(errorMessage(error))) throw error;
            }
        }
    }

    if (!targetDirectory) throw new Error(T("work.plan.error"));

    const agent = PAUSE_AGENT;
    const sessionContext = plan ? "replan" : "plan";
    const model = await sessionModel(api);

    const session = await sessions.create({
        agent,
        title: markSessionTitle(
            plan ? T("work.replan.title", { title: detail.item.title }) : T("work.plan.title", { title: detail.item.title }),
            sessionContext,
        ),
        metadata: sessionMetadata(sessionContext),
        model,
        location: { directory: targetDirectory },
    });

    await sessions.prompt(session.id, { text: seed });

    Tabs.Open({ server, sessionId: session.id, focus: true });
    return session.id;
}

/* ---------- create/edit a work item with AI (work-item-session.ts) ---------- */

/**
 * "Create/edit with AI" action for a work item. Opens a planning session with
 * the product context so the agent creates the item (work.save) or edits it
 * (work.update). The session runs in the project chosen in the picker; it is
 * never registered as a repository of the product or the item.
 *
 * @param {object} input.ctx the plugin context
 * @param {string} input.server the bound server key
 * @param {object} input.product the product
 * @param {Array} input.map the work map
 * @param {object} [input.item] the item being edited, when editing
 * @param {(key: string, args?: object) => string} input.T
 * @param {string} input.directory the chosen project directory
 * @param {"create"|"edit"} input.action picks the prompt and the title
 */
async function openWorkItemSession({ ctx, server, product, map, item, T, directory, action }) {
    const { Tabs } = ctx.services;
    const api = createRpc(ctx.services.Server, () => server);
    const sessions = createSessionClient(ctx.services.Server, () => server);

    // The planner gets its contract from the persisted <plans-flow> message,
    // so the seed only carries the context and the save/update call.
    const context = workItemContext(
        {
            repo: directory,
            product: { id: product.id, name: product.name, overview: product.overview },
            map,
            item:
                item &&
                { id: item.id, title: item.title, status: item.status, blockedBy: item.blockedBy, body: item.body },
        },
        T,
    );

    let prompt;
    if (action === "create") {
        prompt = T("work.ai.create.promptShort", { productID: product.id });
    } else {
        if (!item) throw new Error(T("work.ai.error"));
        prompt = T("work.ai.edit.promptShort", { title: item.title, id: item.id });
    }

    // The repository, the product and the work map are per item: they belong
    // in the seed (a user message), never in the persisted <plans-flow> role.
    const seed = `${context}\n\n${prompt}`;

    const agent = PAUSE_AGENT;
    const sessionContext = action === "create" ? "work-item-create" : "work-item-edit";
    const model = await sessionModel(api);

    const session = await sessions.create({
        agent,
        title: markSessionTitle(
            action === "create" ? T("work.ai.create.title") : T("work.ai.edit.title"),
            sessionContext,
        ),
        metadata: sessionMetadata(sessionContext),
        model,
        location: { directory },
    });

    await sessions.prompt(session.id, { text: seed });

    Tabs.Open({ server, sessionId: session.id, focus: true });
    return session.id;
}

module.exports = {
    productContextLines,
    planContext,
    workItemContext,
    pickRunnablePlan,
    repoForItem,
    openSessionTab,
    planWorkItem,
    openWorkItemSession,
};
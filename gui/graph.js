// The dependency graph for the Work screen: stage columns left to right
// (a dependency's column feeds the column of the item that waits for it),
// every edge listed under its nodes. The legacy canvas (absolute nodes, SVG
// arrows, pan/zoom) has no primitive in the new contract, so the graph
// reads as ordered columns with per-node dependency rows; explicit edges
// are removable (confirm), implicit ones are read-only. A Mermaid overview
// renders the same picture through `ui.markdown`.
//
// Port of src/gui/graph.tsx.

const ui = require("@opencode/ui");

const { errorMessage } = require("./errors");
const { layoutWorkGraph, wouldCreateCycle, isTerminalWorkStatus, pendingDeps } = require("./work-graph");

/** Same status pill tones as the work surface. */
function statusTone(status) {
    if (status === "doing") return "accent";
    if (status === "ready" || status === "done") return "success";
    if (status === "blocked") return "danger";
    return undefined;
}

/**
 * Build the graph surface for one product.
 * @param {object} bundle
 * @param {any} bundle.ctx the window context
 * @param {object} bundle.api the rpc client bound to the surface's server
 * @param {() => string | undefined | null} bundle.productID the selected product
 * @param {(id: string) => void} bundle.onOpen press a node: open its detail
 * @param {(id: string) => void} bundle.onAction the card action (plan/execute)
 * @param {(id: string) => boolean} [bundle.hasPlan] whether an active plan exists
 * @param {(id: string) => boolean} [bundle.isRunning] whether its plan executes
 * @param {() => void} [bundle.onMutated] a dependency changed: reload the surface
 */
function createWorkGraph(bundle) {
    const ctx = bundle.ctx;
    const { I18n, Toast, Dialog, Menu } = ctx.services;

    const T = (key, args) => I18n.T(key, args);
    const localeId = () => I18n.Locale().id;
    const K = (name) => `graph:${name}`;

    let graph = null;
    let loading = false;
    let error = "";
    let announcement = "";
    let mermaidOpen = false;
    let loadGen = 0;
    let lastProduct = null;

    const sig = ctx.CreateSignal();

    /* ---------- data ---------- */

    async function load(silent = false) {
        const productID = bundle.productID() ?? null;
        const gen = ++loadGen;
        // A product change drops the previous product's graph.
        if (productID !== lastProduct) {
            lastProduct = productID;
            graph = null;
            announcement = "";
        }
        if (!productID) {
            loading = false;
            error = "";
            sig.Fire();
            return;
        }
        if (!silent) {
            loading = true;
            error = "";
            sig.Fire();
        }
        try {
            const value = await bundle.api.getWorkGraph({ productID });
            if (gen !== loadGen) return;
            graph = value ?? null;
            error = "";
        } catch (cause) {
            if (gen !== loadGen) return;
            graph = null;
            error = errorMessage(cause);
        } finally {
            if (gen === loadGen) {
                loading = false;
                sig.Fire();
            }
        }
    }

    function nodeTitle(id) {
        const node = graph?.nodes.find((candidate) => candidate.id === id);
        return node?.title ?? id;
    }

    /** The explicit dependencies of a node that are not done or dropped. */
    function pendingDepsOf(id) {
        if (!graph) return [];
        return pendingDeps({
            blockedBy: graph.edges
                .filter((edge) => edge.itemID === id && edge.kind === "explicit")
                .map((edge) => {
                    const dep = graph.nodes.find((node) => node.id === edge.blocksID);
                    return { title: dep?.title ?? edge.blocksID, status: dep?.status ?? "ready" };
                }),
        });
    }

    /* ---------- dependency actions ---------- */

    async function addDep(from, target) {
        const edges = graph?.edges ?? [];
        if (wouldCreateCycle(edges, target, from)) {
            Toast.Error(T("work.graph.addError"), T("work.graph.cycle", { from: nodeTitle(from), to: nodeTitle(target) }));
            return;
        }
        try {
            await bundle.api.addWorkItemDep({ itemID: target, blocksID: from });
            announcement = T("work.graph.linkAdded", { target: nodeTitle(target), from: nodeTitle(from) });
            await load(true);
            if (bundle.onMutated) bundle.onMutated();
        } catch (cause) {
            Toast.Error(T("work.graph.addError"), errorMessage(cause));
        }
        sig.Fire();
    }

    async function removeEdge(edge) {
        if (edge.kind !== "explicit") return;
        const ok = await Dialog.ConfirmAsync({
            title: T("work.graph.removeTitle"),
            body: T("work.graph.removeMessage"),
            confirmLabel: T("work.graph.removeConfirm"),
            cancelLabel: T("cancel"),
            destructive: true,
        });
        if (!ok) return;
        try {
            await bundle.api.removeWorkItemDep({ itemID: edge.itemID, blocksID: edge.blocksID });
            await load(true);
            if (bundle.onMutated) bundle.onMutated();
        } catch (cause) {
            Toast.Error(T("work.graph.removeError"), errorMessage(cause));
        }
        sig.Fire();
    }

    /** The per-node "+" handle: the picked item ends up waiting for this one. */
    function openAddMenu(node) {
        const edges = graph?.edges ?? [];
        const items = (graph?.nodes ?? [])
            .filter((candidate) => candidate.id !== node.id)
            .map((candidate) => ({
                id: candidate.id,
                title: candidate.title,
                detail: T(`work.status.${candidate.status}`),
                // The client pre-checks cycles with wouldCreateCycle; the
                // server still validates the edge.
                enabled: !wouldCreateCycle(edges, candidate.id, node.id),
            }));
        if (items.length === 0) return;
        void Menu.OpenAsync({ anchorKey: K(`add-${node.id}`), items }).then((picked) => {
            if (picked) void addDep(node.id, picked);
        });
    }

    /* ---------- mermaid overview ---------- */

    function mermaidNode(id) {
        const node = graph?.nodes.find((candidate) => candidate.id === id);
        const title = (node?.title ?? id).replace(/"/g, "'");
        return `${id}["${title}"]`;
    }

    function mermaidSource() {
        if (!graph) return "";
        const lines = ["graph LR"];
        for (const edge of graph.edges) {
            const arrow = edge.kind === "explicit" ? "-->" : "-.->";
            lines.push(`    ${mermaidNode(edge.blocksID)} ${arrow} ${mermaidNode(edge.itemID)}`);
        }
        return lines.join("\n");
    }

    /* ---------- render ---------- */

    /** The graph's redraw version; the work surface folds it into its own. */
    function version() {
        return `${localeId()}:${sig.Version()}:${bundle.productID() ?? ""}:${mermaidOpen ? "m" : "c"}`;
    }

    function render(view) {
        return view.Memo(K("body"), version(), () => buildGraph(view));
    }

    function emptyState(icon, title, hint) {
        return ui.col({ w: "full", grow: 1, gap: 4, align: "center", justify: "center", py: 24 }, [
            ui.icon(icon, { size: 24, color: "icon-weaker" }),
            ui.text(title, { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
            ui.text(hint, { size: 12, color: "text-weak", textAlign: "center" }),
        ]);
    }

    function errorBox(message) {
        return ui.box({ w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" }, [
            ui.text(message, { size: 13, color: "status-danger-strong", wrap: true }),
        ]);
    }

    function buildGraph(view) {
        const productID = bundle.productID();
        if (!productID) {
            return emptyState("workspace", T("work.graph.select"), T("work.graph.selectHint"));
        }
        if (loading && !graph) {
            return ui.row({ w: "full", grow: 1, gap: 8, align: "center", justify: "center" }, [
                ui.loader({ size: 16 }),
                ui.text(T("work.loading"), { size: 13, color: "text-weak" }),
            ]);
        }
        if (error !== "") {
            return ui.col({ w: "full", grow: 1, gap: 10, pad: 12 }, [
                errorBox(T("work.error")),
                ui.row({ justify: "end" }, [
                    ui.button({
                        key: K("retry"),
                        text: T("work.retry"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => void load()),
                    }),
                ]),
            ]);
        }
        if (!graph || graph.nodes.length === 0) {
            return emptyState("workspace", T("work.graph.empty"), T("work.graph.emptyHint"));
        }

        const layout = layoutWorkGraph(graph.nodes, graph.edges);
        const placementOf = new Map();
        for (const placement of layout.placements) placementOf.set(placement.id, placement);

        const children = [];

        // Screen-reader announcement (linkAdded etc.); drawn only when set.
        if (announcement !== "") {
            children.push(ui.text(announcement, { role: "status", size: 12, color: "text-weak" }));
        }
        if (layout.hasCycle) {
            children.push(errorBox(T("work.graph.cycleBanner")));
        }

        // Header: the hint and the Mermaid overview toggle.
        children.push(
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(T("work.graph.hint"), { size: 12, color: "text-weak", grow: 1, wrap: true }),
                ui.button({
                    key: K("mermaid-toggle"),
                    text: mermaidOpen ? T("work.graph.mermaidHide") : T("work.graph.mermaidShow"),
                    icon: mermaidOpen ? "collapse" : "expand",
                    size: "small",
                    variant: mermaidOpen ? "contrast" : "ghost-muted",
                    pressed: mermaidOpen,
                    onPress: view.Handler(() => {
                        mermaidOpen = !mermaidOpen;
                        sig.Fire();
                    }),
                }),
            ])
        );

        if (mermaidOpen) {
            children.push(
                ui.box({ w: "full", pad: 10, radius: 8, fill: "surface-1", border: "border-weak", maxH: 280, scrollY: true }, [
                    ui.markdown({ source: "```mermaid\n" + mermaidSource() + "\n```" }),
                ])
            );
        }

        // Stage columns, left to right; the row scrolls horizontally when the
        // graph is wider than the pane (the legacy pan/zoom is dropped).
        const counts = new Map();
        for (const placement of layout.placements) {
            counts.set(placement.layer, (counts.get(placement.layer) ?? 0) + 1);
        }
        const stages = [...counts.entries()].sort((a, b) => a[0] - b[0]);

        const columns = stages.map(([layer, count]) => {
            const nodes = graph.nodes
                .filter((node) => placementOf.get(node.id)?.layer === layer)
                .sort((a, b) => {
                    if (a.rank !== b.rank) return a.rank - b.rank;
                    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
                    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
                });
            const columnChildren = [
                ui.row({ w: "full", gap: 4, align: "center" }, [
                    ui.text(T("work.graph.stage", { layer: layer + 1 }), { size: 11, weight: "medium", color: "text-weak" }),
                    count > 1 ? ui.text(T("work.graph.parallel"), { size: 11, color: "text-faint" }) : null,
                ]),
                ...nodes.map((node) => nodeCard(view, node)),
            ];
            return ui.col({ w: 230, gap: 8 }, columnChildren);
        });
        children.push(ui.row({ w: "full", grow: 1, gap: 36, scrollX: true }, columns));

        // Legend: explicit edges (removable) and implicit ones (read-only).
        children.push(
            ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
                ui.text(T("work.graph.explicit"), { size: 11, color: "text-faint" }),
                ui.text(T("work.graph.legendFlow"), { size: 11, color: "text-faint" }),
                ui.text("·", { size: 11, color: "text-faint" }),
                ui.text(T("work.graph.implicit"), { size: 11, color: "text-faint" }),
            ])
        );

        return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, children);
    }

    /* ---------- node card ---------- */

    function nodeCard(view, node) {
        const cardKey = K(`node-${node.id}`);
        const pending = pendingDepsOf(node.id);
        const hasPlan = bundle.hasPlan ? bundle.hasPlan(node.id) : false;
        const running = bundle.isRunning ? bundle.isRunning(node.id) : false;
        const actionable = !isTerminalWorkStatus(node.status) && Boolean(bundle.onAction);
        const actionBlocked = pending.length > 0;
        const tone = statusTone(node.status);

        const children = [
            ui.pill({ text: T(`work.status.${node.status}`), ...(tone ? { tone } : {}) }),
            ui.text(node.title, { size: 13, weight: "medium", color: "text-strong", wrap: true }),
        ];

        // The action: execute when the item has an active plan, plan it
        // otherwise; pending dependencies block it and the tooltip names them.
        if (actionable) {
            if (running) {
                children.push(
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        ui.pill({ text: T("run.item.running"), tone: "accent" }),
                    ])
                );
            } else {
                const label = hasPlan ? T("work.card.execute") : T("work.card.plan");
                children.push(
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        ui.iconButton({
                            key: K(`node-action-${node.id}`),
                            icon: hasPlan ? "outline-video" : "brain",
                            label,
                            help: actionBlocked ? T("work.plan.blocked", { deps: pending.join(", ") }) : label,
                            variant: "ghost-muted",
                            size: "small",
                            disabled: actionBlocked,
                            onPress: view.Handler(() => bundle.onAction(node.id)),
                        }),
                        // The "+" handle: pick the item that ends up waiting
                        // for this one (the legacy drag/keyboard link, as a menu).
                        ui.iconButton({
                            key: K(`add-${node.id}`),
                            icon: "plus",
                            label: T("work.graph.handle", { title: node.title }),
                            help: T("work.graph.handle", { title: node.title }),
                            variant: "ghost-muted",
                            size: "small",
                            onPress: view.Handler(() => openAddMenu(node)),
                        }),
                    ])
                );
            }
        }

        // The plan's progress, when the item carries one.
        if (node.plan) {
            const pct = node.plan.total === 0 ? 0 : Math.round((node.plan.done / node.plan.total) * 100);
            children.push(
                ui.row({ w: "full", gap: 6, align: "center" }, [
                    ui.row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
                        ui.box({ grow: pct, h: 5, fill: "status-success" }),
                        ui.box({ grow: Math.max(0, 100 - pct), h: 5 }),
                    ]),
                    ui.text(T("progress", { done: node.plan.done, total: node.plan.total }), { size: 11, color: "text-muted", noWrap: true }),
                ])
            );
        }

        // Dependency rows: explicit ones removable, implicit read-only.
        const depEdges = graph.edges.filter((edge) => edge.itemID === node.id);
        if (depEdges.length > 0) {
            const rows = depEdges.map((edge) => {
                const dep = graph.nodes.find((candidate) => candidate.id === edge.blocksID);
                const depTitle = dep?.title ?? edge.blocksID;
                const depTone = dep ? statusTone(dep.status) : undefined;
                return ui.row({ w: "full", gap: 6, align: "center" }, [
                    ui.text(depTitle, { size: 12, color: "text-base", wrap: true, grow: 1 }),
                    dep ? ui.pill({ text: T(`work.status.${dep.status}`), ...(depTone ? { tone: depTone } : {}) }) : null,
                    edge.kind === "explicit"
                        ? ui.iconButton({
                              key: K(`edge-remove-${edge.itemID}-${edge.blocksID}`),
                              icon: "close",
                              label: T("work.graph.removeEdge", { item: node.title, dep: depTitle }),
                              help: T("work.graph.removeHint"),
                              variant: "ghost-muted",
                              size: "small",
                              onPress: view.Handler(() => void removeEdge(edge)),
                          })
                        : null,
                ]);
            });
            children.push(
                ui.col({ w: "full", gap: 2 }, [
                    ui.text(T("work.graph.waitsFor"), { size: 11, color: "text-weaker" }),
                    ...rows,
                ])
            );
        }

        return ui.col(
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
                label: node.title,
                onPress: view.Handler((event) => {
                    // The action and handle buttons nest inside the card:
                    // ignore presses that came from a nested element (its own
                    // key), else both the action and the open fire.
                    if (event?.key !== undefined && event.key !== cardKey) return;
                    bundle.onOpen(node.id);
                }),
            },
            children
        );
    }

    return { render, load, version };
}

module.exports = { createWorkGraph };

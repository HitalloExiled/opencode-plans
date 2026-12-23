// The dependency graph for the Work screen: the legacy canvas, restored.
// Nodes are pinned at their layout coordinates (work-graph.js), the curved
// dependency edges are rasterized on a live `ui.surface` (the stats charts'
// pattern: one `Images.CreateSurface` id per size, updated in place with
// `Images.UpdateRgba`, so pan/zoom/hover never allocate a new id and never
// blink), and the viewport pans on pointer drag, zooms on wheel and header
// buttons, and resets with Fit. Hovering a node highlights its edges and
// dims the rest; clicking a solid edge removes it (confirm); implicit edges
// are dashed and read-only. Dragging a card onto another card adds the
// dependency — the legacy gesture, restored on the surface's pointer
// handlers: the card body is inert (no press or hover handler), so a press
// on it falls through to the surface beneath, which hit-tests the card and
// runs the link gesture (captured for the whole drag). A plain circle node
// sits on each card's right edge as the visible grab affordance (no glyph —
// the ring alone marks the grab point); it is inert
// too (only `ui.surface` receives pointer events on this contract), so a
// press on it falls through to the surface, whose hit-test — extended by the
// handle's overhang — starts the link. While the link drags, the source's
// right border stays tied to the pointer tip with the edge's own cubic in the
// link ink: the dragged edge the cursor carries (the legacy is-linking stroke).
//
// Degradations against the legacy, both contract-driven:
// - the edge raster is 1x (the contract exposes no device-pixel ratio), so
//   zooming past 100% upscales it slightly — the stats charts note the same;
// - the contract has no viewport measurement, so Fit resets the view to
//   100% at the origin instead of shrinking a too-wide graph to the pane
//   (the wheel and the zoom buttons cover wide graphs).
//
// Port of src/gui/graph.tsx.

const ui = require("@opencode/ui");

const { errorMessage } = require("./errors");
const {
    layoutWorkGraph,
    wouldCreateCycle,
    isTerminalWorkStatus,
    pendingDeps,
    GRAPH_NODE_WIDTH,
    GRAPH_NODE_HEIGHT,
    GRAPH_GAP_X,
    GRAPH_PAD,
} = require("./work-graph");

/** Same status pill tones as the work surface. */
function statusTone(status) {
    if (status === "doing") return "accent";
    if (status === "ready" || status === "done") return "success";
    if (status === "blocked") return "danger";
    return undefined;
}

/** The v1 "+" node on each card's right edge: an 18px circle straddling it. */
const HANDLE_SIZE = 18;
const HANDLE_OVERHANG = HANDLE_SIZE / 2;

/* ---------- edge raster (the stats charts' pattern, graph-shaped) ---------- */

function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Edge ink per theme: the legacy strokes resolve to --v2-text-text-muted
 * (explicit) and --v2-state-fg-warning (implicit); the literals are the ones
 * the stats charts verified against both schemes (charts.js palette).
 */
function edgePalette(dark) {
    return {
        explicit: dark ? "#aeaeae" : "#5c5c5c",
        implicit: dark ? "#f2cf76" : "#cb9f34",
        // The dragged edge: an accent stroke that reads as "in hand" in both
        // schemes (link ink, verified against both themes like the rest).
        link: dark ? "#8ab4f8" : "#1a73e8",
    };
}

/** Source-over one pixel; `a` is 0..1 coverage. Out-of-bounds is dropped. */
function putPx(buf, w, h, x, y, rgb, a) {
    if (a <= 0 || x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 4;
    const da = buf[i + 3] / 255;
    const oa = a + da * (1 - a);
    if (oa <= 0) return;
    const inv = 1 - a;
    buf[i] = Math.round((rgb[0] * a + buf[i] * da * inv) / oa);
    buf[i + 1] = Math.round((rgb[1] * a + buf[i + 1] * da * inv) / oa);
    buf[i + 2] = Math.round((rgb[2] * a + buf[i + 2] * da * inv) / oa);
    buf[i + 3] = Math.round(oa * 255);
}

/** Antialiased filled disc of radius `r` at (cx, cy). */
function disc(buf, w, h, cx, cy, r, rgb, a) {
    const x0 = Math.max(0, Math.floor(cx - r - 1));
    const x1 = Math.min(w - 1, Math.ceil(cx + r + 1));
    const y0 = Math.max(0, Math.floor(cy - r - 1));
    const y1 = Math.min(h - 1, Math.ceil(cy + r + 1));
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
            const c = Math.min(1, Math.max(0, r - d + 0.5));
            if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
        }
    }
}

/**
 * Antialiased thick segment from (x0, y0) to (x1, y1); `dash` is an
 * [on, off] px pattern along the segment like SVG's stroke-dasharray, and
 * `s0` is the arc length before this segment so the dash phase accumulates
 * along a whole curve (a path's dashes do the same).
 */
function segment(buf, w, h, x0, y0, x1, y1, width, rgb, a, dash, s0) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy;
    const len = Math.sqrt(len2);
    const hw = width / 2;
    const pad = hw + 1;
    const bx0 = Math.max(0, Math.floor(Math.min(x0, x1) - pad));
    const bx1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + pad));
    const by0 = Math.max(0, Math.floor(Math.min(y0, y1) - pad));
    const by1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1) + pad));
    const period = dash ? dash[0] + dash[1] : 0;
    for (let y = by0; y <= by1; y++) {
        for (let x = bx0; x <= bx1; x++) {
            const t = len2 > 0 ? Math.min(1, Math.max(0, ((x + 0.5 - x0) * dx + (y + 0.5 - y0) * dy) / len2)) : 0;
            const d = Math.hypot(x + 0.5 - (x0 + t * dx), y + 0.5 - (y0 + t * dy));
            let c = Math.min(1, Math.max(0, hw - d + 0.5));
            if (c > 0 && dash) {
                if (((s0 ?? 0) + t * len) % period > dash[0]) c = 0;
            }
            if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
        }
    }
}

/** Antialiased filled triangle: half-plane distance coverage per pixel. */
function triangle(buf, w, h, ax, ay, bx, by, cx, cy, rgb, a) {
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 1));
    const x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx) + 1));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 1));
    const y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by, cy) + 1));
    const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (area2 === 0) return;
    const sign = area2 > 0 ? 1 : -1;
    const lab = Math.hypot(bx - ax, by - ay) || 1;
    const lbc = Math.hypot(cx - bx, cy - by) || 1;
    const lca = Math.hypot(ax - cx, ay - cy) || 1;
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            const px = x + 0.5;
            const py = y + 0.5;
            const d1 = sign * ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / lab;
            const d2 = sign * ((cx - bx) * (py - by) - (cy - by) * (px - bx)) / lbc;
            const d3 = sign * ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) / lca;
            const c = Math.min(1, Math.max(0, Math.min(d1, d2, d3) + 0.5));
            if (c > 0) putPx(buf, w, h, x, y, rgb, a * c);
        }
    }
}

/**
 * The legacy edgePath as world-space samples: from the dependency's right
 * border to the dependent's left border minus 16, a cubic with the bend
 * clamped to [24, 80]. The samples stay ~2px apart so the hit test (radius
 * 7, the legacy's 14px hit stroke) never gaps and the raster stays smooth.
 */
/** The legacy cubic (bend clamped to [24, 80]) sampled ~2px apart, in world space. */
function curvePoints(x1, y1, x2, y2) {
    const bend = Math.max(24, Math.min(80, (x2 - x1) / 2));
    const cx1 = x1 + bend;
    const cx2 = x2 - bend;
    const steps = Math.min(160, Math.max(32, Math.round(Math.abs(x2 - x1) / 2)));
    const pts = [];
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        const b0 = u * u * u;
        const b1 = 3 * u * u * t;
        const b2 = 3 * u * t * t;
        const b3 = t * t * t;
        pts.push([b0 * x1 + b1 * cx1 + b2 * cx2 + b3 * x2, b0 * y1 + b1 * y1 + b2 * y2 + b3 * y2]);
    }
    return pts;
}

function edgePoints(edge, placementOf) {
    const dependency = placementOf.get(edge.blocksID);
    const dependent = placementOf.get(edge.itemID);
    if (!dependency || !dependent) return null;
    return curvePoints(
        dependency.x + GRAPH_NODE_WIDTH,
        dependency.y + GRAPH_NODE_HEIGHT / 2,
        dependent.x - 16,
        dependent.y + GRAPH_NODE_HEIGHT / 2
    );
}

/**
 * The legacy arrow marker (10x10 viewBox, refX 0 refY 5, orient auto) as a
 * filled triangle: the base straddles the path end across the normal, the
 * apex points 10px past it along the tangent.
 */
function arrowHead(buf, w, h, pts, rgb, alpha) {
    const [x2, y2] = pts[pts.length - 1];
    const [px, py] = pts[pts.length - 2];
    let tx = x2 - px;
    let ty = y2 - py;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    const nx = -ty;
    const ny = tx;
    triangle(buf, w, h, x2 - 5 * nx, y2 - 5 * ny, x2 + 10 * tx, y2 + 10 * ty, x2 + 5 * nx, y2 + 5 * ny, rgb, alpha);
}

/**
 * Paint every edge into the world-resolution buffer: explicit solid muted,
 * implicit dashed warning (the legacy tokens), the hovered node's edges thick
 * and full, the rest dimmed — the legacy's is-active/is-dim.
 */
function rasterEdges(buf, w, h, placementOf, edges, hovered, palette, link) {
    for (const edge of edges) {
        const pts = edgePoints(edge, placementOf);
        if (!pts) continue;
        const implicit = edge.kind === "implicit";
        const rgb = hexToRgb(implicit ? palette.implicit : palette.explicit);
        let alpha = implicit ? 0.85 : 1;
        let width = 1.75;
        if (hovered !== null) {
            if (edge.itemID === hovered || edge.blocksID === hovered) {
                width = 2.5;
                alpha = 1;
            } else {
                alpha = 0.2;
            }
        }
        if (implicit) {
            let s = 0;
            for (let i = 1; i < pts.length; i++) {
                const [x0, y0] = pts[i - 1];
                const [x1, y1] = pts[i];
                segment(buf, w, h, x0, y0, x1, y1, width, rgb, alpha, [5, 4], s);
                s += Math.hypot(x1 - x0, y1 - y0);
            }
        } else {
            for (const [x, y] of pts) disc(buf, w, h, x, y, width / 2, rgb, alpha);
            for (let i = 1; i < pts.length; i++) {
                const [x0, y0] = pts[i - 1];
                const [x1, y1] = pts[i];
                segment(buf, w, h, x0, y0, x1, y1, width, rgb, alpha, null, 0);
            }
        }
        arrowHead(buf, w, h, pts, rgb, alpha);
    }
    // The edge in hand: while a link drags, the source card's right border is
    // tied to the pointer tip with the same cubic, in the link ink, plus a grip
    // disc at the tip — the dragged edge the cursor carries.
    if (link) {
        const from = placementOf.get(link.from);
        if (from) {
            const pts = curvePoints(
                from.x + GRAPH_NODE_WIDTH,
                from.y + GRAPH_NODE_HEIGHT / 2,
                link.x,
                link.y
            );
            const rgb = hexToRgb(palette.link);
            for (const [x, y] of pts) disc(buf, w, h, x, y, 1.25, rgb, 1);
            for (let i = 1; i < pts.length; i++) {
                const [x0, y0] = pts[i - 1];
                const [x1, y1] = pts[i];
                segment(buf, w, h, x0, y0, x1, y1, 2.5, rgb, 1, null, 0);
            }
            disc(buf, w, h, link.x, link.y, 3.5, rgb, 0.9);
        }
    }
}

/* ---------- the live edge surface (the stats charts' pattern) ---------- */

/** Live surface slots: key -> { id, w, h, buf, last }. One surface per chart. */
const surfaceSlots = new Map();

/** The slot for a surface chart: id allocated once, released on size change. */
function surfaceSlot(Images, slot, w, h) {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    let st = surfaceSlots.get(slot);
    if (st && (st.w !== w || st.h !== h)) {
        try {
            Images.Release(st.id);
        } catch {
            /* the host already dropped it */
        }
        surfaceSlots.delete(slot);
        st = undefined;
    }
    if (!st) {
        const id = Images.CreateSurface(w, h);
        if (!id) return null;
        st = { id, w, h, buf: new Uint8Array(w * h * 4), sig: null };
        surfaceSlots.set(slot, st);
    }
    return st;
}

/**
 * Paint the edges into the graph's surface slot and upload only when the
 * raster changed, so a pan or zoom (which only move/scale the box) uploads
 * nothing. The slot id is persistent, so the fresh node per render draws the
 * already-loaded image without a blink. Returns null when the host refuses
 * the surface, so the caller degrades to nodes without edges.
 */
function edgePaint(Images, layout, placementOf, edges, hovered, dark, link) {
    const st = surfaceSlot(Images, "work-graph", layout.width, layout.height);
    if (!st) return null;
    // The raster only depends on the hover, the edges, the theme, the world
    // size and the dragged edge — never on the pan or the zoom. The signature
    // cache keeps pan/zoom/poll renders out of the raster and out of the
    // upload (the stats charts cache the same way); a host render budget of
    // 250 ms is what the per-render raster would blow on the poll path. The
    // link leg changes with the pointer, so during a drag it re-rasters per
    // move — the only state that legitimately does.
    const sig =
        `${hovered ?? "-"}|${dark ? 1 : 0}|${st.w}x${st.h}|` +
        `${link ? `${link.from}>${Math.round(link.x)},${Math.round(link.y)}` : "-"}` +
        edges.map((edge) => `${edge.kind}${edge.itemID}>${edge.blocksID}`).join(",");
    if (st.sig === sig) return st;
    st.buf.fill(0);
    rasterEdges(st.buf, st.w, st.h, placementOf, edges, hovered, edgePalette(dark), link);
    Images.UpdateRgba(st.id, st.buf, st.w, st.h);
    st.sig = sig;
    return st;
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
    const { I18n, Toast, Dialog, Theme, Images } = ctx.services;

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

    // View state: the legacy canvas transform (scale, tx, ty), the hovered
    // node and the live pan gesture. Every change fires the signal — the
    // pins, scales and the edge raster all read it at render time.
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let hovered = null;
    let panning = null; // { refX, refY, tx0, ty0 } while the pointer drags
    // Link-drag state (the legacy gesture, restored on the surface handlers):
    // the card the pointer pressed while dragging, and the card it drags over
    // (the drop target).
    let linkDragFrom = null;
    let overNode = null;
    let linkCursor = null; // world-space pointer tip while the link drags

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
            hovered = null;
            linkDragFrom = null;
            overNode = null;
            resetViewState();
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
            // The legacy fits once per loaded graph (first load / mode switch).
            // The 3 s poll reloads silently and must keep the user's pan and
            // zoom: resetting on a silent load would wipe them every 3 s while
            // the overlay stays on screen.
            if (!silent) resetViewState();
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

    /* ---------- viewport: pan, zoom, fit ---------- */

    function zoomBy(delta) {
        const next = Math.min(1.8, Math.max(0.35, zoom + delta));
        if (next === zoom) return;
        zoom = next;
        sig.Fire();
    }

    /** Fit: reset the view (the contract has no viewport measurement). */
    function resetView() {
        resetViewState();
        sig.Fire();
    }

    function resetViewState() {
        zoom = 1;
        panX = 0;
        panY = 0;
    }

    /** The node whose card — plus its "+" handle's overhang — covers a world-space point, or null. */
    function nodeAt(worldX, worldY) {
        if (!graph) return null;
        const layout = layoutWorkGraph(graph.nodes, graph.edges);
        for (const placement of layout.placements) {
            if (
                worldX >= placement.x && worldX <= placement.x + GRAPH_NODE_WIDTH + HANDLE_OVERHANG &&
                worldY >= placement.y && worldY <= placement.y + GRAPH_NODE_HEIGHT
            ) {
                return placement.id;
            }
        }
        return null;
    }

    /** Pressing a card body starts the link drag (the legacy gesture). */
    function startLink(nodeID) {
        if (linkDragFrom) return;
        linkDragFrom = nodeID;
        overNode = null;
        linkCursor = null;
        sig.Fire();
    }

    function onSurfaceDown(event) {
        // A link left armed by a gesture that ended off the surface is
        // abandoned by the next press.
        if (linkDragFrom) {
            linkDragFrom = null;
            overNode = null;
            linkCursor = null;
        }
        // The card body is inert: the press falls through to the surface, which
        // hit-tests the card and starts the link — a card press never pans. The
        // title link and the foot buttons are controls and consume their own
        // presses (contract 1.15 routes it to the innermost one).
        const node = nodeAt((event.x ?? 0) / zoom, (event.y ?? 0) / zoom);
        if (node) {
            startLink(node);
            return;
        }
        panning = { refX: event.x ?? 0, refY: event.y ?? 0, tx0: panX, ty0: panY };
        sig.Fire(); // the cursor flips to grabbing
    }

    function onSurfaceMove(event) {
        if (linkDragFrom) {
            // Captured gesture: track the drop target and the tip under the
            // pointer — the dragged edge follows the tip on every move.
            const wx = (event.x ?? 0) / zoom;
            const wy = (event.y ?? 0) / zoom;
            linkCursor = { x: wx, y: wy };
            const hit = nodeAt(wx, wy);
            if (hit !== overNode) overNode = hit;
            sig.Fire();
            return;
        }
        if (panning) {
            // Surface coordinates are element points, and the element moves with
            // the pan during the gesture: each event's (e - ref) already excludes
            // what was applied, so adding it to the current pan keeps the content
            // glued to the pointer — measured 1:1 on the 2.6.4 host (a drag of
            // +120 screen px lands the pan at +120).
            panX += (event.x ?? 0) - panning.refX;
            panY += (event.y ?? 0) - panning.refY;
            sig.Fire();
            return;
        }
        // Hover (no button pressed): highlight the card under the pointer. The
        // card is inert, so the surface is the hit target and delivers these.
        const hit = nodeAt((event.x ?? 0) / zoom, (event.y ?? 0) / zoom);
        if (hit !== hovered) {
            hovered = hit;
            sig.Fire();
        }
    }

    function onSurfaceUp(event) {
        if (linkDragFrom) {
            // Captured gesture: the drop lands on the card under the pointer.
            // Drag runs from the earlier item to the later one, so the drop
            // takes the dependency on the earlier item — the card dragged.
            const source = linkDragFrom;
            const target = overNode;
            linkDragFrom = null;
            overNode = null;
            linkCursor = null;
            if (target && target !== source) void addDep(source, target);
            sig.Fire();
            return;
        }
        if (!panning) return;
        const moved = Math.abs(panX - panning.tx0) + Math.abs(panY - panning.ty0);
        panning = null;
        if (moved < 4) {
            // A click, not a pan: hit-test the solid edges under the pointer.
            // Element points are the zoomed world, so divide by the zoom.
            const edge = edgeAt((event.x ?? 0) / zoom, (event.y ?? 0) / zoom);
            if (edge) void removeEdge(edge);
        }
        sig.Fire();
    }

    function onSurfaceScroll(event) {
        // The legacy wheel: deltaY * 0.001, clamped [0.35, 1.8].
        const dy = event.dy ?? 0;
        if (dy !== 0) zoomBy(-dy * 0.001);
    }

    /** The explicit edge under a world-space point, or null (radius 7). */
    function edgeAt(worldX, worldY) {
        if (!graph) return null;
        const layout = layoutWorkGraph(graph.nodes, graph.edges);
        const placementOf = new Map(layout.placements.map((placement) => [placement.id, placement]));
        for (const edge of graph.edges) {
            if (edge.kind !== "explicit") continue;
            const pts = edgePoints(edge, placementOf);
            if (!pts) continue;
            for (const [x, y] of pts) {
                const dx = x - worldX;
                const dy = y - worldY;
                if (dx * dx + dy * dy <= 49) return edge;
            }
        }
        return null;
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

        // Header: the hint, the zoom controls and the Mermaid overview toggle.
        children.push(
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(T("work.graph.hint"), { size: 12, color: "text-weak", grow: 1, wrap: true }),
                ui.iconButton({
                    key: K("zoom-in"),
                    icon: "plus",
                    label: T("work.graph.zoomIn"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: view.Handler(() => zoomBy(0.1)),
                }),
                ui.iconButton({
                    key: K("zoom-out"),
                    icon: "minus",
                    label: T("work.graph.zoomOut"),
                    variant: "ghost-muted",
                    size: "small",
                    onPress: view.Handler(() => zoomBy(-0.1)),
                }),
                ui.button({
                    key: K("fit"),
                    text: T("work.graph.fit"),
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(resetView),
                }),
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

        // The viewport: the legacy canvas. Stage labels, the edge surface, the
        // node cards and the legend are pinned into it; pan and zoom transform
        // all of them together (labels and cards scale about their top-left,
        // the surface's box is the zoomed world and its raster resamples into
        // the box, so panning never re-uploads anything).
        const counts = new Map();
        for (const placement of layout.placements) {
            counts.set(placement.layer, (counts.get(placement.layer) ?? 0) + 1);
        }
        const stages = [...counts.entries()].sort((a, b) => a[0] - b[0]);

        const viewportChildren = stages.map(([layer, count]) =>
            ui.row({
                key: K(`stage-${layer}`),
                pin: { left: (GRAPH_PAD + layer * (GRAPH_NODE_WIDTH + GRAPH_GAP_X)) * zoom + panX, top: panY },
                scale: zoom,
                origin: { x: 0, y: 0 },
                gap: 4,
                align: "center",
            }, [
                ui.text(T("work.graph.stage", { layer: layer + 1 }).toUpperCase(), { size: 10, weight: "medium", color: "text-faint" }),
                count > 1 ? ui.text(T("work.graph.parallel"), { size: 10, weight: "medium", color: "text-weak" }) : null,
            ]));

        const link = linkDragFrom && linkCursor ? { from: linkDragFrom, x: linkCursor.x, y: linkCursor.y } : null;
        const st = edgePaint(Images, layout, placementOf, graph.edges, hovered, Theme.IsDark(), link);
        if (st) {
            viewportChildren.push(ui.surface({
                key: K("edges"),
                w: Math.max(1, Math.round(layout.width * zoom)),
                h: Math.max(1, Math.round(layout.height * zoom)),
                pin: { left: panX, top: panY },
                fit: "fill",
                image: st.id,
                // The hand cursor belongs to the canvas pan; the link drag
                // keeps the handle's crosshair so the grab point reads true
                // for the whole gesture.
                cursor: linkDragFrom ? "crosshair" : panning ? "grabbing" : "grab",
                onPointerDown: view.Handler(onSurfaceDown),
                onPointerMove: view.Handler(onSurfaceMove),
                onPointerUp: view.Handler(onSurfaceUp),
                onScroll: view.Handler(onSurfaceScroll),
            }, null));
        }

        for (const node of graph.nodes) {
            const placement = placementOf.get(node.id);
            if (placement) {
                viewportChildren.push(nodeCard(view, node, placement));
                viewportChildren.push(nodeHandle(node, placement));
            }
        }

        // The legend: explicit edges (removable) and implicit ones (read-only),
        // pinned inside the viewport at the world's bottom-left so it travels
        // with pan and zoom. Two measurements shape this: `UiPin.bottom` does
        // not place the node on this host (the pinned legend vanished, `top`
        // shows), and in-flow content after the grow viewport is swallowed —
        // so the legend cannot live under the canvas either.
        viewportChildren.push(
            ui.row({
                key: K("legend"),
                pin: { left: panX + 6, top: panY + Math.round(layout.height * zoom) - 22 },
                gap: 6,
                align: "center",
                wrap: true,
            }, [
                ui.text(T("work.graph.explicit"), { size: 11, color: "text-faint" }),
                ui.text(T("work.graph.legendFlow"), { size: 11, color: "text-faint" }),
                ui.text("·", { size: 11, color: "text-faint" }),
                ui.text(T("work.graph.implicit"), { size: 11, color: "text-faint" }),
            ])
        );

        children.push(ui.box({ key: K("viewport"), w: "full", grow: 1, clip: true }, viewportChildren));

        return ui.col({ w: "full", h: "full", fill: "bg-base", pad: 12, gap: 10 }, children);
    }

    /* ---------- node card ---------- */

    function nodeCard(view, node, placement) {
        const cardKey = K(`node-${node.id}`);
        const titleKey = K(`node-title-${node.id}`);
        const pending = pendingDepsOf(node.id);
        const hasPlan = bundle.hasPlan ? bundle.hasPlan(node.id) : false;
        const running = bundle.isRunning ? bundle.isRunning(node.id) : false;
        const actionable = !isTerminalWorkStatus(node.status) && Boolean(bundle.onAction);
        const actionBlocked = pending.length > 0;
        const tone = statusTone(node.status);
        const dragging = linkDragFrom === node.id;

        // The title is the link to the item (pointer and keyboard); the rest of
        // the card is inert — a press on it falls through to the surface, which
        // hit-tests the card and starts the link drag onto another card (the
        // legacy gesture). Contract 1.15 routes the press to the innermost
        // control, so a press on the title opens the detail, the foot buttons
        // act, and only the inert body reaches the surface; there is no
        // click-vs-drag disambiguation on one node (the contract has neither).
        const titleLink = ui.col(
            {
                key: titleKey,
                w: "full",
                role: "link",
                label: node.title,
                focusable: true,
                // The title is a link: pointer cursor at rest, never the drag
                // cursor — the card body's grab cursor would otherwise cover it.
                cursor: dragging ? "crosshair" : "pointer",
                onPress: view.Handler((event) => {
                    if (event?.key !== undefined && event.key !== titleKey) return;
                    bundle.onOpen(node.id);
                }),
            },
            [
                ui.col({ hoverGroup: true }, [
                    ui.text(node.title, {
                        size: 12,
                        weight: "semibold",
                        color: "text-strong",
                        hoverGroupColor: "text-interactive",
                        wrap: true,
                        maxLines: 2,
                    }),
                ]),
            ]
        );

        const children = [
            ui.pill({ text: T(`work.status.${node.status}`), ...(tone ? { tone } : {}) }),
            titleLink,
            ui.box({ grow: 1 }), // the legacy foot sits at the card bottom
        ];

        // The foot: the action (execute when the item has an active plan, plan
        // otherwise), the "+" handle and the plan's progress — the legacy's
        // foot row; pending dependencies block the action and the tooltip
        // names them.
        const foot = [];
        if (actionable) {
            if (running) {
                foot.push(ui.pill({ text: T("run.item.running"), tone: "accent" }));
            } else {
                const label = hasPlan ? T("work.card.execute") : T("work.card.plan");
                foot.push(ui.iconButton({
                    key: K(`node-action-${node.id}`),
                    icon: hasPlan ? "outline-video" : "brain",
                    label,
                    help: actionBlocked ? T("work.plan.blocked", { deps: pending.join(", ") }) : label,
                    variant: "ghost-muted",
                    size: "small",
                    disabled: actionBlocked,
                    onPress: view.Handler(() => bundle.onAction(node.id)),
                }));
            }
        }
        if (node.plan) {
            const pct = node.plan.total === 0 ? 0 : Math.round((node.plan.done / node.plan.total) * 100);
            foot.push(
                ui.row({ grow: 1, gap: 6, align: "center" }, [
                    ui.row({ grow: 1, h: 5, fill: "surface-3", radius: 3, clip: true }, [
                        ui.box({ grow: pct, h: 5, fill: "status-success" }),
                        ui.box({ grow: Math.max(0, 100 - pct), h: 5 }),
                    ]),
                    ui.text(T("progress", { done: node.plan.done, total: node.plan.total }), { size: 11, color: "text-muted", noWrap: true }),
                ])
            );
        }
        if (foot.length > 0) children.push(ui.row({ w: "full", gap: 6, align: "center" }, foot));

        // The legacy node border: border-focus while hovered (its edges light
        // up with it). While a link drags over this card the ring is the drop
        // answer: focus when the edge would land, danger when it would close a
        // cycle; the source card itself keeps no ring (a self-drop is a no-op,
        // not an error).
        let border = hovered === node.id ? "border-focus" : "border-weak";
        if (linkDragFrom !== null && overNode === node.id && linkDragFrom !== node.id) {
            // The contract has no `border-danger` token (SemanticToken exposes only
            // border-strong/base/weak/focus plus status-danger/-bg/-strong), so the
            // danger ring uses `status-danger`. An invalid token would silently fail
            // to resolve and the ring would not render.
            border = wouldCreateCycle(graph?.edges ?? [], node.id, linkDragFrom)
                ? "status-danger"
                : "border-focus";
        }

        // The card is an inert visual pinned at the layout coords: the body
        // carries no press or hover handler, so it is not a hit target and a
        // press on it falls through to the surface beneath (the surface
        // hit-tests the card and runs the link). Hovering is delivered by the
        // surface too. The visual keeps the legacy's own scale about its
        // top-left (scale is a visual factor and does not change layout), and
        // the hit area is the layout card rect the surface tests against.
        return ui.col(
            {
                key: cardKey,
                w: GRAPH_NODE_WIDTH,
                h: GRAPH_NODE_HEIGHT,
                scale: zoom,
                origin: { x: 0, y: 0 },
                pin: { left: placement.x * zoom + panX, top: placement.y * zoom + panY },
                gap: 4,
                pad: 8,
                radius: 6,
                fill: "surface-1",
                border,
                clip: true,
                label: node.title,
                cursor: dragging ? "crosshair" : "grab",
                opacity: dragging ? 0.45 : 1,
            },
            children
        );
    }

    /* ---------- node "+" handle (the legacy edge affordance) ---------- */

    /**
     * The handle: a small circle straddling the card's right edge, the
     * visible grab affordance for the link drag (the ring alone — no glyph).
     * It is inert — only
     * `ui.surface` receives pointer events on this contract — so a press on it
     * falls through to the surface beneath, whose hit-test (nodeAt, extended by
     * HANDLE_OVERHANG) starts the link. The crosshair cursor marks the grab
     * point; hovering tints the ring like the legacy `is-active` state, and the
     * source card dims with it during a drag.
     */
    function nodeHandle(node, placement) {
        const active = hovered === node.id;
        const isSource = linkDragFrom === node.id;
        return ui.box(
            {
                key: K(`handle-${node.id}`),
                w: HANDLE_SIZE,
                h: HANDLE_SIZE,
                radius: HANDLE_SIZE / 2,
                fill: "surface-2",
                border: active ? "border-focus" : "border-strong",
                center: true,
                raise: true,
                scale: zoom,
                origin: { x: 0, y: 0 },
                pin: {
                    left: (placement.x + GRAPH_NODE_WIDTH - HANDLE_OVERHANG) * zoom + panX,
                    top: (placement.y + GRAPH_NODE_HEIGHT / 2 - HANDLE_OVERHANG) * zoom + panY,
                },
                cursor: "crosshair",
                label: T("work.graph.handle", { title: node.title }),
                opacity: isSource ? 0.45 : 1,
            },
            null
        );
    }

    return { render, load, version };
}

module.exports = { createWorkGraph };
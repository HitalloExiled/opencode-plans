// Plans GUI — the dialogs: product creation, work-item registration and the
// two project pickers ("Plan" and "Create/edit with AI"). Psychoscript port of
// src/gui/product-dialog.tsx, work-item-dialog.tsx, project-picker.tsx,
// plan-dialog.tsx and work-item-ai-dialog.tsx.
//
// The legacy picker is the shared DirectoryBrowser; the new contract has no
// equivalent, so the port simplifies it to a project listbox (one press
// confirms) plus an absolute-path field (Enter confirms). Everything else is
// parity: per-open context, busy/error state inside the dialog, and the same
// confirm flows — plan: ensure the directory as a product repo, store it on
// the item, open the planning session there; AI: open the session only (the
// directory is never registered).
//
// Reactivity: one factory instance owns host-owned editors (fixed creation
// order survives hot reload); per-open context lives in closure stashes, since
// only one dialog is open at a time (Dialog.Open closes the rest).

const ui = require("@opencode/ui");

const { errorMessage } = require("./errors");
const { repoForItem, planWorkItem, openWorkItemSession } = require("./seeds");

/**
 * Build the plans dialogs.
 * @param {object} bundle
 * @param {any} bundle.ctx the window context
 * @param {object} bundle.api the rpc client bound to the overlay server
 * @param {() => string | undefined | null} bundle.getServer the overlay server key
 * @param {(product: object) => void} bundle.onProductCreated a product was created
 * @param {(item: object) => void} bundle.onWorkItemCreated a work item was created
 * @param {(() => void) | undefined} bundle.onDialogClosed the overlay re-opens after a dialog closes
 */
function createDialogs(bundle) {
    const { ctx } = bundle;
    const { Dialog, Server, I18n } = ctx.services;

    const T = (key, args) => I18n.T(key, args);
    const localeId = () => I18n.Locale().id;
    const K = (name) => `dialog:${name}`;

    // Dialog.Open closes the sibling dialogs of the same plugin, so a dialog
    // opened on top of the overlay takes it down. Every close path reports
    // back through onDialogClosed so init.js can bring the overlay back.
    function dismiss() {
        Dialog.Close();
        bundle.onDialogClosed?.();
    }

    /* ---------- host-owned editors (fixed creation order) ---------- */

    const productNameEd = ctx.CreateEditor("");
    const itemTitleEd = ctx.CreateEditor("");
    const itemBodyEd = ctx.CreateEditor("");
    const pathEd = ctx.CreateEditor("");

    /* ---------- state ---------- */

    const productSig = ctx.CreateSignal();
    const itemSig = ctx.CreateSignal();
    const pickerSig = ctx.CreateSignal();

    let productBusy = false;
    let productError = "";
    let itemBusy = false;
    let itemError = "";
    let pickerBusy = false;
    let pickerError = "";

    // Per-open context; only one dialog is open at a time.
    let aiState = null; // { product, map, item, action }
    let planState = null; // { detail, onPlanned }
    let itemProductID = null; // the work-item dialog's product (data fallback)

    // The picker's project list: the host's projects, de-duplicated by directory.
    let projects = [];
    let projectsLoading = true;

    /* ---------- shared nodes ---------- */

    function errorBanner(message) {
        return ui.box(
            { w: "full", pad: 10, radius: 6, fill: "status-danger-bg", border: "status-danger" },
            [ui.text(message, { size: 13, color: "status-danger-strong", wrap: true })],
        );
    }

    function loadingRow(label) {
        return ui.row({ w: "full", gap: 8, align: "center", py: 12, justify: "center" }, [
            ui.loader({ size: 16 }),
            ui.text(label, { size: 13, color: "text-weak" }),
        ]);
    }

    /* ---------- actions ---------- */

    async function createProduct() {
        const name = productNameEd.Text().trim();
        if (!name || productBusy) return;
        productBusy = true;
        productError = "";
        productSig.Fire();
        try {
            const result = await bundle.api.createProduct({ name });
            if (!result?.ok || !result.product) {
                productError = result?.error ?? T("work.product.error");
                return;
            }
            // Close first, then the callback: it upserts, selects and re-opens
            // the overlay, and a later Dialog.Close would take that down.
            Dialog.Close();
            bundle.onProductCreated(result.product);
        } catch (cause) {
            productError = errorMessage(cause);
        } finally {
            productBusy = false;
            productSig.Fire();
        }
    }

    async function createItem(productID) {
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
    async function confirmPicker(mode, directory) {
        const trimmed = directory.trim();
        if (!trimmed || pickerBusy) return;
        pickerBusy = true;
        pickerError = "";
        pickerSig.Fire();
        try {
            const server = bundle.getServer();
            if (mode === "ai") {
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
    async function loadProjects() {
        projectsLoading = true;
        pickerSig.Fire();
        try {
            const server = bundle.getServer();
            const res = await Server.RequestAsync("GET", "/api/project", undefined, server ? { server } : undefined);
            if (res.ok && Array.isArray(res.json)) {
                const seen = new Set();
                const deduped = [];
                for (const project of res.json) {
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

    function renderProduct(view) {
        const version = `${localeId()}:${productNameEd.Version()}:${productSig.Version()}`;
        return view.Memo(K("product"), version, () => {
            const children = [
                ui.field({
                    key: K("product-name"),
                    editor: productNameEd,
                    label: T("work.product.name"),
                    placeholder: T("work.product.nameHint"),
                    onSubmit: view.Handler(() => void createProduct()),
                }),
                ui.text(T("work.product.reposHint"), { size: 12, color: "text-weak", wrap: true }),
            ];
            if (productError !== "") children.push(errorBanner(productError));
            children.push(
                ui.row({ w: "full", gap: 8, justify: "end" }, [
                    ui.button({
                        key: K("product-cancel"),
                        text: T("cancel"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => dismiss()),
                    }),
                    ui.button({
                        key: K("product-create"),
                        text: T("work.product.create"),
                        size: "small",
                        variant: "contrast",
                        loading: productBusy,
                        disabled: productBusy || productNameEd.Text().trim() === "",
                        onPress: view.Handler(() => void createProduct()),
                    }),
                ]),
            );
            return ui.col({ key: K("product-body"), w: "full", gap: 10 }, children);
        });
    }

    function renderWorkItem(view, productID) {
        const version = `${localeId()}:${itemTitleEd.Version()}:${itemBodyEd.Version()}:${itemSig.Version()}`;
        return view.Memo(K("work-item"), version, () => {
            const children = [
                ui.field({
                    key: K("item-title"),
                    editor: itemTitleEd,
                    label: T("work.detail.title"),
                    placeholder: T("work.newItem.placeholder"),
                    onSubmit: view.Handler(() => void createItem(productID)),
                }),
                ui.col({ w: "full", gap: 4 }, [
                    ui.text(T("work.detail.body"), { size: 12, color: "text-weak" }),
                    ui.field({ key: K("item-body"), editor: itemBodyEd, multiline: true, h: 96 }),
                ]),
                ui.text(T("work.newItem.hint"), { size: 12, color: "text-weak", wrap: true }),
            ];
            if (itemError !== "") children.push(errorBanner(itemError));
            children.push(
                ui.row({ w: "full", gap: 8, justify: "end" }, [
                    ui.button({
                        key: K("item-cancel"),
                        text: T("cancel"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => dismiss()),
                    }),
                    ui.button({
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
            return ui.col({ key: K("work-item-body"), w: "full", gap: 10 }, children);
        });
    }

    function renderPicker(view, mode) {
        const version = `${localeId()}:${pathEd.Version()}:${pickerSig.Version()}`;
        return view.Memo(K(`picker-${mode}`), version, () => {
            const hint = mode === "plan" ? T("work.plan.dialog.hint") : T("work.ai.dialog.hint");
            const children = [ui.text(hint, { size: 12, color: "text-weak", wrap: true })];

            if (projectsLoading) {
                children.push(loadingRow(T("work.loading")));
            } else if (projects.length === 0) {
                children.push(ui.text(T("work.plan.dialog.empty"), { size: 12, color: "text-weak" }));
            } else {
                const selected = pathEd.Text().trim();
                children.push(
                    ui.listbox(
                        {
                            key: K(`picker-list-${mode}`),
                            w: "full",
                            gap: 4,
                            maxH: 240,
                            scrollY: true,
                            label: T("work.plan.dialog.projects"),
                        },
                        projects.map((project) =>
                            ui.option(
                                {
                                    key: K(`picker-option-${project.id}`),
                                    focusable: true,
                                    selected: selected === project.directory,
                                    label: `${project.name} — ${project.directory}`,
                                    onPress: view.Handler(() => void confirmPicker(mode, project.directory)),
                                },
                                [
                                    ui.text(project.name, { size: 13, color: "text-base", wrap: true }),
                                    ui.text(project.directory, { size: 11, color: "text-weaker", wrap: true }),
                                ],
                            ),
                        ),
                    ),
                );
            }

            children.push(
                ui.field({
                    key: K(`picker-path-${mode}`),
                    editor: pathEd,
                    placeholder: T("work.plan.dialog.pathPlaceholder"),
                    onSubmit: view.Handler((event) => void confirmPicker(mode, event.text)),
                }),
            );

            if (pickerError !== "") children.push(errorBanner(pickerError));

            const confirmLabel =
                mode === "plan"
                    ? T("work.plan")
                    : aiState?.action === "edit"
                      ? T("work.ai.edit.button")
                      : T("work.ai.create.button");
            children.push(
                ui.row({ w: "full", gap: 8, justify: "end" }, [
                    ui.button({
                        key: K(`picker-cancel-${mode}`),
                        text: T("cancel"),
                        size: "small",
                        variant: "ghost",
                        onPress: view.Handler(() => dismiss()),
                    }),
                    ui.button({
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

            return ui.col({ key: K(`picker-body-${mode}`), w: "full", gap: 10 }, children);
        });
    }

    /* ---------- specs and open functions ---------- */

    /**
     * Fresh specs with current titles. init.js registers them and re-registers
     * on locale change (only while each dialog is closed).
     */
    function specs() {
        return [
            {
                id: "product",
                title: T("work.product.createTitle"),
                size: "normal",
                render: (view) => renderProduct(view),
                onDismiss: () => dismiss(),
            },
            {
                id: "work-item",
                title: T("work.newItem"),
                size: "normal",
                render: (view, props) => renderWorkItem(view, props?.data?.productID ?? itemProductID),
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
                title: planState?.detail
                    ? T("work.plan.dialog.title", { title: planState.detail.item.title })
                    : T("work.plan"),
                size: "tall",
                render: (view) => renderPicker(view, "plan"),
                onDismiss: () => dismiss(),
            },
        ];
    }

    function openProductDialog() {
        productNameEd.SetText("");
        productBusy = false;
        productError = "";
        productSig.Fire();
        Dialog.Open("product");
    }

    function openWorkItemDialog(productID) {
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
    function setAiContext(input) {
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

    function setPlanContext(input) {
        planState = { detail: input.detail, onPlanned: input.onPlanned ?? null };
        aiState = null;
        pickerBusy = false;
        pickerError = "";
        const repo = repoForItem(planState.detail.product, planState.detail.item.repoID ?? null);
        pathEd.SetText(repo?.directory ?? "");
    }

    function openAiDialog() {
        Dialog.Open("ai");
        void loadProjects();
    }

    function openPlanDialog() {
        Dialog.Open("plan");
        void loadProjects();
    }

    return {
        specs,
        openProductDialog,
        openWorkItemDialog,
        setAiContext,
        setPlanContext,
        openAiDialog,
        openPlanDialog,
    };
}

module.exports = { createDialogs };

// Plans RPC over the new Psychoscript contract: every read/write goes to the
// bound server's plans.db through `Server.RpcAsync` (rpcId `opencode.plans`).
// A screen shows data from ONE origin (its bound server), never the desktop
// main DB. The RPC envelope is `{ input }` -> `{ output }`; RpcAsync may or may
// not unwrap `output`, so we unwrap defensively (no plans output has an
// `output` key of its own, so this is safe either way).

const RPC_ID = "opencode.plans";

/**
 * Build the plans RPC client for a surface.
 * @param {any} Server the Server service
 * @param {() => string | undefined | null} getServer the surface's bound server key
 * @param {() => string | undefined | null} [getDirectory] the request-location scope
 *   (the routed session's directory); the server resolves the project from it
 *   (`ServerRequestOptions.directory`, the successor of the legacy
 *   `{ location: { directory } }`). Omitted on surfaces without a session.
 */
function createRpc(Server, getServer, getDirectory) {
    /**
     * Call one RPC method against the bound server.
     * @param {string} method
     * @param {any} input
     * @param {{ directory?: string | null }} [opts] extra request options
     */
    async function call(method, input, opts) {
        const server = getServer();
        const directory = opts?.directory ?? (getDirectory ? getDirectory() : null);
        const options = {};
        if (server) options.server = server;
        if (directory) options.directory = directory;
        const res = await Server.RpcAsync(RPC_ID, method, input, Object.keys(options).length > 0 ? options : undefined);
        if (!res.ok) {
            throw new Error(res.error || `plans RPC ${method} failed (HTTP ${res.status})`);
        }
        let json = res.json;
        if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
            json = json.output;
        }
        return json;
    }

    return {
        call,
        // plans
        status: () => call("status", {}),
        executing: () => call("executing", {}),
        list: (opts) => call("list", opts),
        count: (opts) => call("count", opts),
        get: (planID) => call("get", planID),
        save: (input) => call("save", input),
        update: (input) => call("update", input),
        setPlanWorkItem: (input) => call("setPlanWorkItem", input),
        setStep: (input) => call("setStep", input),
        remove: (input, opts) => call("remove", input, opts),
        move: (input, opts) => call("move", input, opts),
        setLocale: (locale) => call("setLocale", locale),
        // products
        listProducts: () => call("listProducts", {}),
        createProduct: (input) => call("createProduct", input),
        updateProduct: (input) => call("updateProduct", input),
        addProductRepo: (input) => call("addProductRepo", input),
        removeProductRepo: (input) => call("removeProductRepo", input),
        setProductPrimary: (input) => call("setProductPrimary", input),
        deleteProduct: (id) => call("deleteProduct", { id }),
        // work items
        listWorkItems: (input) => call("listWorkItems", input),
        getWorkItem: (id, opts) => call("getWorkItem", { id }, opts),
        saveWorkItem: (input) => call("saveWorkItem", input),
        setWorkItemStatus: (input) => call("setWorkItemStatus", input),
        moveWorkItem: (input) => call("moveWorkItem", input),
        placeWorkItem: (input) => call("placeWorkItem", input),
        getWorkGraph: (input) => call("getWorkGraph", input),
        deleteWorkItem: (id) => call("deleteWorkItem", { id }),
        setWorkItemRepo: (input) => call("setWorkItemRepo", input),
        ensureProductRepo: (input) => call("ensureProductRepo", input),
        addWorkItemDep: (input) => call("addWorkItemDep", input),
        removeWorkItemDep: (input) => call("removeWorkItemDep", input),
        setWorkItemParent: (input) => call("setWorkItemParent", input),
        // runs
        runPreflight: (input) => call("runPreflight", input),
        runStart: (input) => call("runStart", input),
        runActive: (input) => call("runActive", input),
        runGet: (runID) => call("runGet", { runID }),
        runCancel: (runID) => call("runCancel", { runID }),
        runResume: (runID) => call("runResume", { runID }),
        runRetry: (input) => call("runRetry", input),
        runSettings: (input) => call("runSettings", input),
        // execution
        executionBegin: (input) => call("executionBegin", input),
        executionEnd: (input) => call("executionEnd", input),
        // model
        modelDefault: (input) => call("modelDefault", input),
    };
}

/** Human-readable message for a caught RPC error. */
function rpcErrorMessage(e) {
    if (e && typeof e.message === "string" && e.message.length > 0) return e.message;
    return String(e);
}

module.exports = { createRpc, rpcErrorMessage, RPC_ID };
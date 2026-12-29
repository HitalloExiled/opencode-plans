/**
 * Plans RPC over the Psychoscript contract: every read/write goes to the
 * bound server's plans.db through `Server.RpcAsync` (rpcId `opencode.plans`).
 * A screen shows data from ONE origin (its bound server), never the desktop
 * main DB. The RPC envelope is `{ input }` -> `{ output }`; RpcAsync may or may
 * not unwrap `output`, so we unwrap defensively (no plans output has an
 * `output` key of its own, so this is safe either way).
 *
 * ESM source bundled by esbuild into gui/dist/init.js; the Psychoscript VM loads
 * only that bundle, so plain ESM exports are fine (no `export =`, no IIFE).
 */

export const RPC_ID = "opencode.plans";

/**
 * Build the plans RPC client for a surface.
 * @param Server the Server service
 * @param getServer the surface's bound server key
 * @param getDirectory the request-location scope (the routed session's
 *   directory); the server resolves the project from it
 *   (`ServerRequestOptions.directory`). Omitted on surfaces without a session.
 */
export function createRpc(
  Server: ServerService,
  getServer: () => string | undefined | null,
  getDirectory?: () => string | undefined | null,
): PlansRpcClient {
  /**
   * Call one RPC method against the bound server.
   * @param method the RPC method name
   * @param input the method input
   * @param opts extra request options (the request-location scope)
   */
  async function call(method: string, input?: unknown, opts?: RpcCallOptions): Promise<unknown> {
    const server = getServer();
    const directory = opts?.directory ?? (getDirectory ? getDirectory() : null);
    const options: ServerRequestOptions = {};
    if (server) options.server = server;
    if (directory) options.directory = directory;
    const res = await Server.RpcAsync(
      RPC_ID,
      method,
      input,
      Object.keys(options).length > 0 ? options : undefined,
    );
    if (!res.ok) {
      throw new Error(res.error || `plans RPC ${method} failed (HTTP ${res.status})`);
    }
    let json: unknown = res.json;
    if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
      json = (json as { output: unknown }).output;
    }
    return json;
  }

  return {
    call,
    // plans
    status: () => call("status", {}) as Promise<Status>,
    executing: () => call("executing", {}) as Promise<string[]>,
    list: (opts) => call("list", opts) as Promise<Plan[]>,
    count: (opts) => call("count", opts) as Promise<number>,
    get: (planID) => call("get", planID) as Promise<Plan | null>,
    save: (input) => call("save", input) as Promise<PlanResult>,
    update: (input) => call("update", input) as Promise<PlanResult>,
    setPlanWorkItem: (input) => call("setPlanWorkItem", input) as Promise<OpResult>,
    setStep: (input) => call("setStep", input) as Promise<PlanResult>,
    addDiscussion: (input) => call("addDiscussion", input) as Promise<PlanResult>,
    resolveDiscussion: (input) => call("resolveDiscussion", input) as Promise<PlanResult>,
    comment: (input) => call("comment", input) as Promise<PlanResult>,
    reopenDiscussion: (input) => call("reopenDiscussion", input) as Promise<PlanResult>,
    remove: (input, opts) => call("remove", input, opts) as Promise<PlanResult>,
    move: (input, opts) => call("move", input, opts) as Promise<PlanResult>,
    setLocale: (locale) => call("setLocale", locale) as Promise<null>,
    // products
    listProducts: () => call("listProducts", {}) as Promise<Product[]>,
    createProduct: (input) => call("createProduct", input) as Promise<ProductResult>,
    updateProduct: (input) => call("updateProduct", input) as Promise<ProductResult>,
    addProductRepo: (input) => call("addProductRepo", input) as Promise<ProductResult>,
    removeProductRepo: (input) => call("removeProductRepo", input) as Promise<ProductResult>,
    setProductPrimary: (input) => call("setProductPrimary", input) as Promise<ProductResult>,
    deleteProduct: (id) => call("deleteProduct", { id }) as Promise<OpResult>,
    // work items
    listWorkItems: (input) => call("listWorkItems", input) as Promise<WorkGroup[]>,
    getWorkItem: (id, opts) => call("getWorkItem", { id }, opts) as Promise<WorkItemDetail | null>,
    saveWorkItem: (input) => call("saveWorkItem", input) as Promise<WorkItemResult>,
    setWorkItemStatus: (input) => call("setWorkItemStatus", input) as Promise<WorkItemResult>,
    moveWorkItem: (input) => call("moveWorkItem", input) as Promise<WorkItemResult>,
    placeWorkItem: (input) => call("placeWorkItem", input) as Promise<WorkItemResult>,
    getWorkGraph: (input) => call("getWorkGraph", input) as Promise<WorkGraph>,
    deleteWorkItem: (id) => call("deleteWorkItem", { id }) as Promise<OpResult>,
    setWorkItemRepo: (input) => call("setWorkItemRepo", input) as Promise<WorkItemResult>,
    ensureProductRepo: (input) => call("ensureProductRepo", input) as Promise<EnsureRepoResult>,
    addWorkItemDep: (input) => call("addWorkItemDep", input) as Promise<OpResult>,
    removeWorkItemDep: (input) => call("removeWorkItemDep", input) as Promise<OpResult>,
    setWorkItemParent: (input) => call("setWorkItemParent", input) as Promise<OpResult>,
    // runs
    runPreflight: (input) => call("runPreflight", input) as Promise<PreflightView>,
    runStart: (input) => call("runStart", input) as Promise<RunStartView>,
    runActive: (input) => call("runActive", input) as Promise<RunView | null>,
    runGet: (runID) => call("runGet", { runID }) as Promise<RunView | null>,
    runCancel: (runID) => call("runCancel", { runID }) as Promise<OpResult>,
    runResume: (runID) => call("runResume", { runID }) as Promise<OpResult>,
    runRetry: (input) => call("runRetry", input) as Promise<OpResult>,
    runSettings: (input) => call("runSettings", input) as Promise<ProductResult>,
    // execution
    executionBegin: (input) => call("executionBegin", input) as Promise<ExecutionBeginView>,
    executionEnd: (input) => call("executionEnd", input) as Promise<OpResult>,
    // model
    modelDefault: (input) => call("modelDefault", input) as Promise<ModelDefaultResult>,
  };
}

/** Human-readable message for a caught RPC error. */
export function rpcErrorMessage(e: unknown): string {
  if (e && typeof e === "object") {
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(e);
}
// Turns any thrown value into a readable message for a toast.
//
// `Server.RpcAsync` failures and HTTP errors surface as plain objects shaped
// like `{ message, type, data? }`, not `Error`s: a bare `String(cause)` on
// such an object stringifies to "[object Object]", which is what a flaky
// `executionBegin`/`getWorkItem`/`move` call showed in the toast. Every catch
// that renders a toast or an inline error goes through this helper instead of
// inlining `instanceof Error ? ... : String(...)`.

/** An RPC failure shape: it has a string `message`, never an `Error`. */
const isRpcLikeError = (value) =>
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof value.message === "string";

/**
 * Extracts a human-readable message from anything a catch block can see:
 * an `Error`, an RPC error object, a string, or something unexpected.
 * Never returns "[object Object]".
 */
function errorMessage(cause) {
    if (cause instanceof Error) return cause.message;
    if (isRpcLikeError(cause)) return cause.message;
    if (typeof cause === "string") return cause;
    try {
        const json = JSON.stringify(cause);
        if (json && json !== "{}") return json;
    } catch {
        // Circular or non-serializable value: fall through to the last resort.
    }
    return String(cause);
}

/** Wraps `cause` as a real `Error`, extracting its message first. */
function toError(cause) {
    return cause instanceof Error ? cause : new Error(errorMessage(cause));
}

module.exports = { errorMessage, toError };
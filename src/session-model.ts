/**
 * The default model for the sessions the plugin creates.
 *
 * The plugin never passed `model` to `session.create`, so the sessions ran with
 * OpenCode's configured default. The user may pin one (optional): when unset,
 * the last used model wins, and with neither, OpenCode's default applies.
 *
 * The pinned model lives in the plugin storage (global per plugin ID, like
 * `locale`), as the JSON object the GUI submits through the RPC. The GUI has
 * no storage API, so it resolves the model through the `modelDefault` RPC and
 * passes the result to `session.create` itself.
 */

import type { Plugin } from "@opencode/plugin";
import type { ModelRef } from "./gui/contract.js";

/** The storage key of the pinned model. */
export const DEFAULT_MODEL_KEY = "defaultModel";

/** How many recent sessions to scan for the last used model. */
const LAST_USED_LIMIT = 5;

type Ctx = Plugin.Context;

/** Parse the stored value; a missing or malformed entry reads as unset. */
export function parseStoredModel(raw: unknown): ModelRef | undefined {
  if (raw === null || raw === undefined) return undefined;
  const value = raw as { id?: unknown; providerID?: unknown; variant?: unknown };
  if (
    typeof value.id !== "string" ||
    typeof value.providerID !== "string" ||
    (value.variant !== undefined && typeof value.variant !== "string")
  ) {
    return undefined;
  }
  return {
    id: value.id,
    providerID: value.providerID,
    ...(value.variant ? { variant: value.variant } : {}),
  };
}

/**
 * The model for a plugin-created session: the pinned one (when it still
 * exists), else the last used, else undefined (OpenCode's default applies).
 */
export async function resolveSessionModel(ctx: Ctx): Promise<ModelRef | undefined> {
  const explicit = parseStoredModel(await ctx.storage.get(DEFAULT_MODEL_KEY));
  if (explicit) {
    try {
      const models = await ctx.model.list();
      if (models.data.some((m) => m.id === explicit.id && m.providerID === explicit.providerID)) {
        return explicit;
      }
      // The pinned model no longer exists: fall through to the last used one.
    } catch {
      // The model list is unavailable; treat the pin as stale.
    }
  }
  try {
    const sessions = await ctx.session.list({ order: "desc", limit: LAST_USED_LIMIT });
    return sessions.data.find((session) => session.model)?.model;
  } catch {
    return undefined;
  }
}

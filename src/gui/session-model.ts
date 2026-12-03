/**
 * The effective model for sessions the plugin creates, resolved server-side.
 *
 * The GUI has no storage API: it asks the server for the resolved model
 * (pinned or last-used) through the `modelDefault` RPC and passes the result
 * to `session.create`. When nothing is resolved, `undefined` is returned and
 * OpenCode's default applies.
 */

import type { ServerRef } from "@opencode/plugin/gui";
import { PlansRpc, type ModelRef } from "./contract";

/** The effective model for the next plugin-created session. */
export async function sessionModel(client: ServerRef["client"]): Promise<ModelRef | undefined> {
  const result = await client.rpc(PlansRpc).modelDefault({});
  if (!result.ok) return undefined;
  return result.resolved;
}

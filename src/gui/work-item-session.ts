/**
 * "Create/edit with AI" action for a work item. Opens a planning session with
 * the initiative context so the agent creates the item (work.save) or edits
 * it (work.update). The session runs in the project chosen in the picker; it
 * is never registered as a repository of the initiative or the item.
 */

import type { Context, ServerRef } from "@opencode/plugin/gui";
import type { Location } from "@opencode/schema/location";
import { PlansRpc, type Initiative, type WorkItemDetail, type WorkMapEntry } from "./contract";
import type { Translate } from "./execute";
import { pauseAgent } from "../flow-rules.js";
import { markSessionTitle, sessionMetadata, type SessionContext } from "../session-context.js";
import { workItemContext } from "./work-item-context";
import { sessionModel } from "./session-model.js";

export type WorkItemSessionTarget = {
  server: ServerRef;
};

export async function openWorkItemSession(input: {
  ctx: Context;
  target: WorkItemSessionTarget;
  initiative: Initiative;
  map: readonly WorkMapEntry[];
  /** The item being edited, when editing an existing item. */
  item?: WorkItemDetail["item"] | undefined;
  t: Translate;
  /** The chosen OpenCode project directory. */
  directory: string;
  /** "create" or "edit" — picks the prompt and the session title. */
  action: "create" | "edit";
}): Promise<string> {
  const { ctx, target, initiative, map, item, t, directory, action } = input;

  // The dedicated planner gets the contract from the persisted <plans-flow>
  // message, so the seed only carries the context and the save/update call.
  // Native keeps the full prompt: it has no persisted role.
  const flow = await target.server.client.rpc(PlansRpc).getFlow({});
  const short = flow === "dedicated";

  const context = workItemContext(
    {
      repo: directory,
      initiative: { id: initiative.id, name: initiative.name, overview: initiative.overview },
      map,
      item:
        item &&
        { id: item.id, title: item.title, status: item.status, blockedBy: item.blockedBy, body: item.body },
    },
    t,
  );

  let prompt: string;
  if (action === "create") {
    prompt = short ? t("work.ai.create.promptShort", initiative.id, context) : t("work.ai.create.prompt", initiative.id, context);
  } else {
    if (!item) throw new Error(t("work.ai.error"));
    prompt = short ? t("work.ai.edit.promptShort", item.title, item.id, context) : t("work.ai.edit.prompt", item.title, item.id, context);
  }

  // The repository, the initiative and the work map are per item: they belong
  // in the seed (a user message), never in the persisted <plans-flow> role.
  const seed = `${context}\n\n${prompt}`;

  const agent = pauseAgent(flow);
  const sessionContext: SessionContext = action === "create" ? "work-item-create" : "work-item-edit";
  const model = await sessionModel(target.server.client);

  const session = await target.server.client.session.create({
    agent,
    title: markSessionTitle(
      action === "create" ? t("work.ai.create.title") : t("work.ai.edit.title"),
      sessionContext,
    ),
    metadata: sessionMetadata(sessionContext),
    model,
    // The client type brands the path; the value is the workspace directory.
    location: { directory: directory as Location.PublicRef["directory"] },
  });

  await target.server.client.session.prompt({ sessionID: session.id, text: seed });

  ctx.tabs.open({ server: target.server.id, id: session.id }, { focus: true });
  return session.id;
}

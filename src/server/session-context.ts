/**
 * Per-session context marker.
 *
 * OpenCode has no per-session icon (`Session.Info` carries only a title and
 * opaque metadata, and the session list/tab render the project avatar), so the
 * context stays visible as a title prefix and machine-readable under namespaced
 * metadata keys, ready for a host that renders one later.
 */

export type SessionContext =
  | "work-item-create"
  | "work-item-edit"
  | "plan"
  | "replan"
  | "run"
  | "merge";

/** Metadata keys the plugin sets on the sessions it creates. */
export const SESSION_CONTEXT_KEY = "plans.context";
export const SESSION_ICON_KEY = "plans.icon";

/** Emoji shown before the session title. */
const ICON: Record<SessionContext, string> = {
  "work-item-create": "📋",
  "work-item-edit": "📋",
  plan: "🧠",
  replan: "🧠",
  run: "▶️",
  merge: "🔀",
};

/** An icon from the app's catalog, for a host that renders it. */
const ICON_NAME: Record<SessionContext, string> = {
  "work-item-create": "checklist",
  "work-item-edit": "checklist",
  plan: "brain",
  replan: "brain",
  run: "fill-triangle-down",
  merge: "branch",
};

export function sessionIcon(context: SessionContext): string {
  return ICON[context];
}

export function sessionMetadata(context: SessionContext): Record<string, string> {
  return { [SESSION_CONTEXT_KEY]: context, [SESSION_ICON_KEY]: ICON_NAME[context] };
}

export function markSessionTitle(title: string, context: SessionContext): string {
  return `${ICON[context]} ${title}`;
}
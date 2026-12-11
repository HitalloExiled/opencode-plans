/**
 * Window-side registration for the Plans side panel and the global surface.
 *
 * The panel is a side tab (one per session). The global surface is two items
 * in the project/location menu ("Products" and "Plans"): each opens the large
 * overlay, fixed over the window, on its screen. The overlay mounts on
 * `window.bottom` — a single, always-mounted instance — because the menu slot
 * unmounts when the menu closes. No keyboard shortcuts.
 *
 * The composer pill is the quick path: it appears above the composer when the
 * session is idle with an active plan and runs that plan in one click.
 */

import type { SetupContext } from "@opencode/plugin/gui";
import { ComposerPill, Slot, Style } from "@opencode/plugin/gui";
import { registerSidePanel } from "opencode-shared/gui";
import { PlansMenuEntry, PlansOverlayMount } from "./launcher";
import { createPlanPill, PLAY_ICON_CSS } from "./pill";
import { PlansView } from "./view";

export const openPlansId = "plans";

export function setup(ctx: SetupContext<never>): () => void {
  registerSidePanel(ctx, {
    id: openPlansId,
    title: { pt: "Planos", en: "Plans" },
    icon: "checklist",
    order: 42,
    command: {
      title: { pt: "Abrir Planos", en: "Open Plans" },
      description: {
        pt: "Abre a aba de Planos no painel lateral",
        en: "Opens the Plans tab in the side panel",
      },
    },
    view: ({ session }) => <PlansView session={session} />,
  });

  // The entries are items in the project/location menu (the host mounts that
  // slot inside the menu, only while it is open); the overlay mounts
  // separately on window.bottom — a single, always-mounted instance.
  ctx.add(Slot, {
    at: "session.location.menu",
    render: () => <PlansMenuEntry />,
  });

  ctx.add(Slot, {
    at: "window.bottom",
    render: () => <PlansOverlayMount />,
  });

  const pill = createPlanPill(ctx);
  ctx.add(Style, PLAY_ICON_CSS);
  ctx.add(ComposerPill, () => ({
    id: "execute-plan",
    order: 10,
    show: (input) => pill.show(input.session),
  }));

  return () => undefined;
}

/**
 * The global plans surface: project-menu entries and the large overlay they
 * open.
 *
 * The entries are `session.location.menu` items — the host mounts that slot
 * inside the project/location menu, only while the menu is open — so the
 * overlay cannot ride them. It mounts on a `window.bottom` slot item instead:
 * a single, always-mounted instance, portaled over the window with the shared
 * `WorkBody`/`PlansBody`. Each entry opens the overlay on its screen; plans
 * and products are distinct entities (a plan may or may not belong to a
 * product's work item), so they stay separate entries.
 *
 * The overlay is ours, not `ctx.ui.Dialog`: the host caps dialogs at 980×600,
 * and this one is capped at 900×640, keeping a 10px gutter on smaller windows.
 * Esc, outside click, focus and scroll lock are handled here, following the
 * plan editor's overlay.
 */

import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { usePlugin } from "@opencode/plugin/gui";
import { ServerSelect, useServerSelection, type ServerSelection } from "opencode-shared/gui";
import { PlansRpc, type Product } from "./contract";
import { useT } from "./i18n";
import { globalTarget } from "./page";
import { closePlansOverlay, openPlansOverlay, overlayMode, plansOverlayOpen } from "./overlay-state";
import type { PlansTarget } from "./view";
import { PlansBody } from "./view";
import { WorkBody, workWideMode, openWorkTab } from "./work";
import { openProductDialog } from "./product-dialog";
import { productSelection } from "./product-selection";
import launcherCss from "./launcher.scss?inline";

const CSS = launcherCss;

const close = (): void => {
  closePlansOverlay();
};

/**
 * The project-menu entries: one per overlay screen. Clicking opens the
 * overlay on that screen. Icons match the screens ("workspace" for products,
 * "checklist" for plans).
 */
export function PlansMenuEntry() {
  const ctx = usePlugin();
  const t = useT();
  return (
    <>
      <ctx.ui.MenuItem label={t("menu.product")} icon="workspace" onSelect={() => openPlansOverlay("work")} />
      <ctx.ui.MenuItem label={t("menu.plans")} icon="checklist" onSelect={() => openPlansOverlay("plans")} />
    </>
  );
}

/**
 * The overlay mount: a `window.bottom` slot item, single and always mounted.
 * Renders nothing until the overlay opens; the portal carries it over the
 * window so the closed menu cannot take it down.
 */
export function PlansOverlayMount() {
  // Global surface: the server selector picks which server's plans.db loads;
  // it persists per screen and falls back to the session server, then builtin.
  const selection = useServerSelection("plans");
  const target = () => {
    if (!plansOverlayOpen()) return null;
    const server = selection.server();
    return server ? globalTarget(server) : null;
  };
  return (
    <Show when={target()}>
      {(current) => (
        <Portal>
          <style>{CSS}</style>
          <PlansModal target={() => current()} onClose={close} selection={selection} />
        </Portal>
      )}
    </Show>
  );
}

/** The overlay: scrim, header, and the shared PlansBody. */
function PlansModal(props: { target: () => PlansTarget; onClose: () => void; selection: ServerSelection }) {
  const ctx = usePlugin();
  const t = useT();
  const selection = productSelection(ctx);
  const [productId, setProductId] = createSignal<string | null>(selection.value?.id ?? null);
  const [products, setProducts] = createSignal<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = createSignal(false);
  const [emptyPrompted, setEmptyPrompted] = createSignal(false);
  const [productsRevision, setProductsRevision] = createSignal(0);
  let panel: HTMLDivElement | undefined;
  let previous: Element | null = null;

  const select = (id: string) => {
    setProductId(id);
    selection.set({ id });
  };

  const upsert = (product: Product) => {
    setProducts((list) => {
      const exists = list.some((entry) => entry.id === product.id);
      return exists
        ? list.map((entry) => (entry.id === product.id ? product : entry))
        : [...list, product];
    });
  };

  createEffect(() => {
    const stored = selection.value;
    if (stored !== undefined && stored.id !== productId()) setProductId(stored.id);
  });

  createEffect(() => {
    void productsRevision();
    void props.target()
      .server.client.rpc(PlansRpc)
      .listProducts({})
      .then((list) => {
        setProducts(list as Product[]);
        setProductsLoaded(true);
      })
      .catch(() => setProductsLoaded(true));
  });

  // With no product at all there is nothing to pick from: offer the create
  // dialog once per empty episode, then land on Settings to fill the rest in.
  createEffect(() => {
    if (!productsLoaded()) return;
    if (products().length > 0) {
      setEmptyPrompted(false);
      return;
    }
    if (emptyPrompted()) return;
    setEmptyPrompted(true);
    openProductDialog({
      ctx,
      server: props.target().server,
      onCreated: (product) => {
        upsert(product);
        select(product.id);
        openPlansOverlay("work");
        openWorkTab("settings");
      },
    });
  });

  createEffect(() => {
    const off = props.target()
      .server.client.rpc(PlansRpc)
      .events.on("changed", () => {
        setProductsRevision((n) => n + 1);
      });
    onCleanup(off);
  });

  // Resolve a missing/stale selection to the first product.
  createEffect(() => {
    const list = products();
    if (list.length === 0) return;
    const id = productId();
    if (!id || !list.some((entry) => entry.id === id)) select(list[0]!.id);
  });

  onMount(() => {
    previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // Focus the list itself (not the shell) so Home/End/PageUp/PageDown work
    // without a click.
    const list = panel?.querySelector(".os-scroll");
    if (list instanceof HTMLElement) list.focus();
    else panel?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      if (previous instanceof HTMLElement) previous.focus();
    });
  });

  // Keep Tab inside the overlay; the panel itself takes focus first.
  const trapTab = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || !panel) return;
    const focusables = panel.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const first = focusables[0];
    if (!first) {
      event.preventDefault();
      return;
    }
    const last = focusables[focusables.length - 1]!;
    const current = document.activeElement;
    if (event.shiftKey && (current === first || current === panel)) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (!event.shiftKey && current === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div class="plans-modal-scrim" onClick={() => props.onClose()}>
      <div
        ref={panel}
        class="plans-modal"
        classList={{ "is-board": overlayMode() === "work" && workWideMode() }}
        role="dialog"
        aria-modal="true"
        aria-label={t("page.title")}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={trapTab}
      >
        <div class="plans-modal-head">
          <ServerSelect
            label={t("serverSelect.label")}
            selection={props.selection}
            fallback={t("server.fallback")}
            class="plans-server-select"
          />
          <ctx.ui.IconButton icon="close" label={t("close")} onClick={() => props.onClose()} />
        </div>
        <div class="plans-modal-body">
          <Show when={overlayMode() === "work"}>
            <WorkBody
              target={() => ({
                server: props.target().server,
                visible: () => true,
              })}
              productID={productId() ?? undefined}
              products={products()}
              onSelectProduct={select}
              onProductChanged={upsert}
              onProductDeleted={(id) => {
                const remaining = products().filter((entry) => entry.id !== id);
                setProducts(remaining);
                const next = remaining[0];
                if (next) select(next.id);
                else {
                  setProductId(null);
                  selection.set({ id: null });
                }
              }}
            />
          </Show>
          <Show when={overlayMode() === "plans"}>
            <PlansBody target={props.target} />
          </Show>
        </div>
      </div>
    </div>
  );
}

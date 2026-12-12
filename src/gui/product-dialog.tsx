/**
 * Create a product: name plus an optional description. Editing lives on the
 * Work detail (Itens | Visão geral | Configurações); the repositories are born from
 * the Plan picker.
 */

import { createSignal, onMount, Show } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { ErrorBanner, SHARED_CSS } from "opencode-shared/gui";
import { PlansRpc, type Product } from "./contract";
import { DIALOG_SURFACE_CSS } from "./dialog-surface";
import { errorMessage } from "./errors";
import { useT } from "./i18n";
import productDialogCss from "./product-dialog.scss?inline";

const CSS = productDialogCss;

export type ProductDialogInput = {
  ctx: Context;
  server: ServerRef;
  onCreated: (product: Product) => void;
};

export function openProductDialog(input: ProductDialogInput): void {
  input.ctx.dialogs.open((dialog) => <ProductDialog {...input} close={() => dialog.close()} />);
}

function ProductDialog(props: ProductDialogInput & { close: () => void }) {
  const t = useT();
  let shell: HTMLDivElement | undefined;
  const [name, setName] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // The host layer mounts raw dialog content with pointer-events: none; the
  // root opts back in, and the name field takes focus (no app Dialog Content).
  onMount(() => {
    queueMicrotask(() => {
      shell?.querySelector<HTMLInputElement>("input")?.focus();
    });
  });

  const create = () => {
    const title = name().trim();
    if (!title || busy()) return;
    setBusy(true);
    setError(null);
    void props.server.client
      .rpc(PlansRpc)
      .createProduct({ name: title })
      .then((result) => {
        if (!result.ok || !result.product) {
          setError(result.error ?? t("work.product.error"));
          return;
        }
        props.onCreated(result.product);
        props.close();
      })
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <style>{SHARED_CSS + DIALOG_SURFACE_CSS + CSS}</style>
      <div class="product-dialog plans-dialog-surface" ref={shell}>
        <h2 class="product-dialog-title">{t("work.product.createTitle")}</h2>

        <props.ctx.ui.TextInput
          value={name()}
          onInput={(value) => setName(value)}
          label={t("work.product.name")}
          placeholder={t("work.product.nameHint")}
          onSubmit={create}
        />

        <p class="product-dialog-hint">{t("work.product.reposHint")}</p>

        <Show when={error()}>
          <ErrorBanner message={error()!} />
        </Show>

        <div class="product-dialog-actions">
          <props.ctx.ui.Button size="small" variant="ghost" onClick={props.close}>
            {t("cancel")}
          </props.ctx.ui.Button>
          <props.ctx.ui.Button
            size="small"
            variant="contrast"
            busy={busy()}
            disabled={busy() || !name().trim()}
            onClick={create}
          >
            {t("work.product.create")}
          </props.ctx.ui.Button>
        </div>
      </div>
    </>
  );
}

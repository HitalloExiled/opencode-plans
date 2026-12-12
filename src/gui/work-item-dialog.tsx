/**
 * Work item registration: title and need. The item is created in the selected
 * product without a repository; the Plan picker associates one later.
 */

import { createSignal, onMount } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { ErrorBanner, SHARED_CSS } from "opencode-shared/gui";
import { PlansRpc, type Product, type WorkItem } from "./contract";
import { DIALOG_SURFACE_CSS } from "./dialog-surface";
import { errorMessage } from "./errors";
import { useT } from "./i18n";
import workItemDialogCss from "./work-item-dialog.scss?inline";

const CSS = workItemDialogCss;

export type WorkItemDialogInput = {
  ctx: Context;
  server: ServerRef;
  product: Product;
  onCreated: (item: WorkItem) => void;
};

export function openWorkItemDialog(input: WorkItemDialogInput): void {
  input.ctx.dialogs.open((dialog) => <WorkItemDialog {...input} close={() => dialog.close()} />);
}

function WorkItemDialog(props: WorkItemDialogInput & { close: () => void }) {
  const t = useT();
  let shell: HTMLDivElement | undefined;
  const [title, setTitle] = createSignal("");
  const [body, setBody] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // Raw dialog content: the root opts back into pointer events and the title
  // takes focus (the host layer mounts it with neither).
  onMount(() => {
    queueMicrotask(() => {
      shell?.querySelector<HTMLInputElement>("input, textarea")?.focus();
    });
  });

  const create = () => {
    const value = title().trim();
    if (!value || busy()) return;
    setBusy(true);
    setError(null);
    void props.server.client
      .rpc(PlansRpc)
      .saveWorkItem({ productID: props.product.id, title: value, body: body() })
      .then((result) => {
        if (!result.ok || !result.item) {
          setError(result.error ?? t("work.create.error"));
          return;
        }
        props.onCreated(result.item);
        props.close();
      })
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <style>{SHARED_CSS + DIALOG_SURFACE_CSS + CSS}</style>
      <div class="work-item-dialog plans-dialog-surface" ref={shell}>
        <h2 class="work-item-dialog-title">{t("work.newItem")}</h2>

        <props.ctx.ui.TextInput
          value={title()}
          onInput={(value) => setTitle(value)}
          onSubmit={create}
          label={t("work.detail.title")}
          placeholder={t("work.newItem.placeholder")}
        />

        <label class="work-item-dialog-hint" for="work-item-dialog-body">{t("work.detail.body")}</label>
        <textarea
          id="work-item-dialog-body"
          value={body()}
          placeholder={t("work.detail.bodyHint")}
          onInput={(event) => setBody(event.currentTarget.value)}
        />

        <p class="work-item-dialog-hint">{t("work.newItem.hint")}</p>

        {error() && <ErrorBanner message={error()!} />}

        <div class="work-item-dialog-actions">
          <props.ctx.ui.Button size="small" variant="ghost" onClick={props.close}>
            {t("cancel")}
          </props.ctx.ui.Button>
          <props.ctx.ui.Button
            size="small"
            variant="contrast"
            busy={busy()}
            disabled={busy() || !title().trim()}
            onClick={create}
          >
            {t("work.newItem.add")}
          </props.ctx.ui.Button>
        </div>
      </div>
    </>
  );
}

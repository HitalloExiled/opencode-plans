/**
 * The "Create/edit with AI" picker: choose the OpenCode project where the
 * planning session opens, then the session starts with the initiative context
 * so the agent creates or edits the item. The chosen directory is only the
 * session location: it is never registered as a repository of the initiative
 * or the item.
 */

import { onMount } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { SHARED_CSS } from "opencode-shared/gui";
import { type Initiative, type WorkItemDetail, type WorkMapEntry } from "./contract";
import { DIALOG_SURFACE_CSS } from "./dialog-surface";
import { useT } from "./i18n";
import { ProjectPicker } from "./project-picker";
import { repoForItem } from "../work-plan";
import { openWorkItemSession } from "./work-item-session";
import workItemAiDialogCss from "./work-item-ai-dialog.scss?inline";

const CSS = workItemAiDialogCss;

export type WorkItemAiDialogInput = {
  ctx: Context;
  server: ServerRef;
  initiative: Initiative;
  map: readonly WorkMapEntry[];
  /** The item being edited, when editing an existing item. */
  item?: WorkItemDetail["item"] | undefined;
  /** "create" or "edit" — picks the title, the confirm label and the session title. */
  action: "create" | "edit";
  onOpened?: (sessionID: string) => void;
};

/** Opens the host dialog (above the Work overlay) with the project picker. */
export function openWorkItemAiDialog(input: WorkItemAiDialogInput): void {
  input.ctx.dialogs.open((dialog) => <WorkItemAiDialog {...input} close={() => dialog.close()} />);
}

function WorkItemAiDialog(props: WorkItemAiDialogInput & { close: () => void }) {
  const t = useT();
  let shell: HTMLDivElement | undefined;

  // The host layer mounts raw dialog content with pointer-events: none; the
  // root opts back in, and the first field takes focus (no app Dialog Content).
  onMount(() => {
    queueMicrotask(() => {
      shell?.querySelector<HTMLInputElement>("input, textarea")?.focus();
    });
  });

  const onConfirm = async (directory: string) => {
    const sessionID = await openWorkItemSession({
      ctx: props.ctx,
      target: { server: props.server },
      initiative: props.initiative,
      map: props.map,
      item: props.item,
      t,
      directory,
      action: props.action,
    });
    props.onOpened?.(sessionID);
    props.close();
  };

  return (
    <>
      <style>{SHARED_CSS + DIALOG_SURFACE_CSS + CSS}</style>
      <div class="work-item-ai-dialog plans-dialog-surface" ref={shell}>
        <h2 class="work-item-ai-dialog-title">
          {props.action === "create" ? t("work.ai.create.dialog.title") : t("work.ai.edit.dialog.title")}
        </h2>
        <p class="work-item-ai-dialog-hint">{t("work.ai.dialog.hint")}</p>

        <ProjectPicker
          ctx={props.ctx}
          server={props.server}
          initial={
            props.action === "create"
              ? repoForItem(props.initiative, null)?.directory
              : repoForItem(props.initiative, props.item?.repoID ?? null)?.directory
          }
          confirmLabel={props.action === "create" ? t("work.ai.create.button") : t("work.ai.edit.button")}
          onConfirm={onConfirm}
          onCancel={props.close}
        />
      </div>
    </>
  );
}

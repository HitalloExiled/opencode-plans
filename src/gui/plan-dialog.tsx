/**
 * The "Plan" picker: choose the OpenCode project where the planning session
 * opens. It lists the projects the host already knows and accepts an absolute
 * path for a new one. The chosen directory becomes a repository of the
 * initiative and the item's repository, then the session starts there.
 */

import { onMount } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { SHARED_CSS } from "opencode-shared/gui";
import { PlansRpc, type WorkItemDetail } from "./contract";
import { DIALOG_SURFACE_CSS } from "./dialog-surface";
import { useT } from "./i18n";
import { planWorkItem } from "./plan-item";
import { repoForItem } from "../work-plan";
import { ProjectPicker } from "./project-picker";
import planDialogCss from "./plan-dialog.scss?inline";

const CSS = planDialogCss;

export type PlanDialogInput = {
  ctx: Context;
  server: ServerRef;
  detail: WorkItemDetail;
  onPlanned?: (sessionID: string) => void;
};

/** Opens the host dialog (above the Work overlay) with the project picker. */
export function openPlanDialog(input: PlanDialogInput): void {
  input.ctx.dialogs.open((dialog) => <PlanDialog {...input} close={() => dialog.close()} />);
}

function PlanDialog(props: PlanDialogInput & { close: () => void }) {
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
    const ensured = await props.server.client
      .rpc(PlansRpc)
      .ensureInitiativeRepo({ initiativeID: props.detail.initiative.id, directory });
    if (!ensured.ok || !ensured.repo) {
      throw new Error(ensured.error ?? t("work.plan.repoError"));
    }
    const saved = await props.server.client.rpc(PlansRpc).setWorkItemRepo({
      id: props.detail.item.id,
      repoID: ensured.repo.id,
    });
    if (!saved.ok) throw new Error(saved.error ?? t("work.plan.repoError"));
    const sessionID = await planWorkItem({
      ctx: props.ctx,
      target: { server: props.server },
      detail: props.detail,
      t,
      directory,
    });
    props.onPlanned?.(sessionID);
    props.close();
  };

  return (
    <>
      <style>{SHARED_CSS + DIALOG_SURFACE_CSS + CSS}</style>
      <div class="plan-dialog plans-dialog-surface" ref={shell}>
        <h2 class="plan-dialog-title">{t("work.plan.dialog.title", props.detail.item.title)}</h2>
        <p class="plan-dialog-hint">{t("work.plan.dialog.hint")}</p>

        <ProjectPicker
          ctx={props.ctx}
          server={props.server}
          initial={repoForItem(props.detail.initiative, props.detail.item.repoID ?? null)?.directory}
          confirmLabel={t("work.plan")}
          onConfirm={onConfirm}
          onCancel={props.close}
        />
      </div>
    </>
  );
}

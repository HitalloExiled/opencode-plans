/**
 * The "Plan" picker: choose the OpenCode project where the planning session
 * opens. The shared directory browser is the dialog surface; the chosen
 * directory becomes a repository of the product and the item's repository,
 * then the session starts there.
 */

import type { Context, ServerRef } from "@opencode/plugin/gui";
import { SHARED_CSS } from "opencode-shared/gui";
import { PlansRpc, type WorkItemDetail } from "./contract";
import { useT } from "./i18n";
import { planWorkItem } from "./plan-item";
import { repoForItem } from "../work-plan";
import { ProjectPicker } from "./project-picker";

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

  const onConfirm = async (directory: string) => {
    const ensured = await props.server.client
      .rpc(PlansRpc)
      .ensureProductRepo({ productID: props.detail.product.id, directory });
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
      <style>{SHARED_CSS}</style>
      <ProjectPicker
        server={props.server}
        title={t("work.plan.dialog.title", props.detail.item.title)}
        hint={t("work.plan.dialog.hint")}
        initial={repoForItem(props.detail.product, props.detail.item.repoID ?? null)?.directory}
        confirmLabel={t("work.plan")}
        onConfirm={onConfirm}
        onCancel={props.close}
      />
    </>
  );
}

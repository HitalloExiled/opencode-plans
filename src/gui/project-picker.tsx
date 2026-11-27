/**
 * Shared project picker: lists the OpenCode projects the host already knows and
 * accepts an absolute path for a new one. The parent dialog owns the title,
 * the hint and the action that runs on confirm; the picker owns the selection
 * and the busy/error state.
 */

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { ErrorBanner, LoadingRow } from "opencode-shared/gui";
import { useT } from "./i18n";
import projectPickerCss from "./project-picker.scss?inline";

const CSS = projectPickerCss;

type HostProject = { id: string; name: string; directory: string };

export type ProjectPickerProps = {
  ctx: Context;
  server: ServerRef;
  /** Initial selected directory, when known. */
  initial?: string | undefined;
  /** Label of the confirm button. */
  confirmLabel: string;
  /** Runs with the chosen directory when the user confirms. */
  onConfirm: (directory: string) => Promise<void>;
  /** Runs when the user cancels. */
  onCancel: () => void;
};

export function ProjectPicker(props: ProjectPickerProps) {
  const t = useT();
  const [projects, setProjects] = createSignal<HostProject[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [query, setQuery] = createSignal("");
  const [manual, setManual] = createSignal("");
  const [selected, setSelected] = createSignal<string | undefined>(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    void props.server.client
      .project.list()
      .then((list) =>
        setProjects(
          (list ?? []).map((project) => ({
            id: project.id,
            name:
              project.name?.trim() ||
              project.canonical.split("/").filter(Boolean).pop() ||
              project.canonical,
            directory: project.canonical,
          })),
        ),
      )
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoading(false));
  });

  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase();
    if (!needle) return projects();
    return projects().filter(
      (project) =>
        project.name.toLowerCase().includes(needle) || project.directory.toLowerCase().includes(needle),
    );
  });

  const chooseManual = () => {
    const path = manual().trim();
    if (!path) return;
    setSelected(path);
    setError(null);
  };

  const confirm = () => {
    const directory = selected()?.trim();
    if (!directory || busy()) return;
    setBusy(true);
    setError(null);
    void props.onConfirm(directory)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <style>{CSS}</style>
      <props.ctx.ui.TextInput
        value={query()}
        onInput={(value) => setQuery(value)}
        label={t("work.plan.dialog.search")}
        placeholder={t("work.plan.dialog.searchHint")}
      />

      <div class="project-picker-list" role="listbox" aria-label={t("work.plan.dialog.projects")}>
        <Show when={loading()}>
          <LoadingRow label={t("work.loading")} />
        </Show>
        <For each={filtered()}>
          {(project) => (
            <button
              type="button"
              class="project-picker-row"
              classList={{ "is-selected": selected() === project.directory }}
              role="option"
              aria-selected={selected() === project.directory}
              onClick={() => setSelected(project.directory)}
            >
              <span class="project-picker-row-name">{project.name}</span>
              <span class="project-picker-row-path">{project.directory}</span>
            </button>
          )}
        </For>
        <Show when={!loading() && filtered().length === 0}>
          <span class="project-picker-empty">{t("work.plan.dialog.empty")}</span>
        </Show>
      </div>

      <div class="project-picker-add">
        <props.ctx.ui.TextInput
          value={manual()}
          onInput={(value) => setManual(value)}
          onSubmit={chooseManual}
          label={t("work.plan.dialog.path")}
          placeholder={t("work.plan.dialog.pathHint")}
        />
        <props.ctx.ui.Button size="small" variant="neutral" icon="plus" disabled={!manual().trim()} onClick={chooseManual}>
          {t("work.plan.dialog.addPath")}
        </props.ctx.ui.Button>
      </div>

      <Show when={selected()}>
        {(directory) => <span class="project-picker-row-path">{t("work.plan.dialog.selected", directory())}</span>}
      </Show>

      <Show when={error()}>
        <ErrorBanner message={error()!} />
      </Show>

      <div class="project-picker-actions">
        <props.ctx.ui.Button size="small" variant="ghost" onClick={props.onCancel}>
          {t("cancel")}
        </props.ctx.ui.Button>
        <props.ctx.ui.Button
          size="small"
          variant="contrast"
          busy={busy()}
          disabled={!selected() || busy()}
          onClick={confirm}
        >
          {props.confirmLabel}
        </props.ctx.ui.Button>
      </div>
    </>
  );
}

/**
 * Shared project picker: lists the OpenCode projects the host already knows and
 * accepts a directory for a new one. The parent dialog owns the title, the hint
 * and the action that runs on confirm; the picker owns the selection and the
 * busy/error state.
 *
 * Projects are de-duplicated by directory so the listbox keeps a single
 * aria-selected option. The list is a real listbox: one tab stop, arrow keys
 * move the active option (aria-activedescendant), Enter/Space commits it. On the
 * desktop a "Browse folder" button opens the app's native directory picker; on
 * the web (no ctx.desktop) the manual path field is the fallback.
 */

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Context, ServerRef } from "@opencode/plugin/gui";
import { ErrorBanner, LoadingRow } from "opencode-shared/gui";
import { errorMessage } from "./errors";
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
  // Desktop-only native picker; undefined on the web.
  const desktop = props.ctx.desktop;
  const [projects, setProjects] = createSignal<HostProject[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [query, setQuery] = createSignal("");
  const [manual, setManual] = createSignal("");
  const [selected, setSelected] = createSignal<string | undefined>(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [picking, setPicking] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Keyboard cursor inside the listbox (aria-activedescendant target).
  const [activeIndex, setActiveIndex] = createSignal(0);
  let listEl: HTMLDivElement | undefined;

  createEffect(() => {
    void props.server.client
      .project
      .list()
      .then((list) => {
        // De-duplicate by directory: the host can list the same project twice,
        // and a listbox must mark exactly one option as selected.
        const seen = new Set<string>();
        const deduped: HostProject[] = [];
        for (const project of list ?? []) {
          const directory = project.canonical;
          if (seen.has(directory)) continue;
          seen.add(directory);
          deduped.push({
            id: project.id,
            name:
              project.name?.trim() ||
              project.canonical.split("/").filter(Boolean).pop() ||
              project.canonical,
            directory,
          });
        }
        setProjects(deduped);
      })
      .catch((cause: unknown) => setError(errorMessage(cause)))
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

  // A new search restarts the cursor; the clamp keeps it inside the list.
  createEffect(() => {
    query();
    setActiveIndex(0);
  });
  createEffect(() => {
    const count = filtered().length;
    if (count === 0) return;
    if (activeIndex() >= count) setActiveIndex(count - 1);
  });
  // Keep the active option visible as the cursor moves.
  createEffect(() => {
    activeIndex();
    filtered();
    const options = listEl?.querySelectorAll<HTMLElement>('[role="option"]');
    options?.[activeIndex()]?.scrollIntoView({ block: "nearest" });
  });

  const activeId = createMemo(() => (filtered().length ? `project-option-${activeIndex()}` : undefined));

  const selectDirectory = (directory: string) => {
    setSelected(directory);
    setError(null);
  };

  const chooseManual = () => {
    const path = manual().trim();
    if (!path) return;
    selectDirectory(path);
  };

  // Desktop: the app's native directory picker. Returns the chosen absolute path.
  const browse = async () => {
    if (!desktop || picking()) return;
    setPicking(true);
    setError(null);
    try {
      const [folder] = (await desktop.pick({ directory: true, title: t("work.plan.dialog.browseTitle") })) ?? [];
      if (folder) selectDirectory(folder);
    } catch (cause: unknown) {
      setError(errorMessage(cause));
    } finally {
      setPicking(false);
    }
  };

  const onListKeyDown = (event: KeyboardEvent) => {
    const options = filtered();
    const count = options.length;
    if (count === 0) return;
    const current = activeIndex();
    let next = current;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (current + 1) % count;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (current - 1 + count) % count;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectDirectory(options[current]!.directory);
      return;
    } else return;
    event.preventDefault();
    setActiveIndex(next);
  };

  const confirm = () => {
    const directory = selected()?.trim();
    if (!directory || busy()) return;
    setBusy(true);
    setError(null);
    void props.onConfirm(directory)
      .catch((cause: unknown) => setError(errorMessage(cause)))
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

      <div
        ref={(el) => {
          listEl = el;
        }}
        class="project-picker-list"
        role="listbox"
        aria-label={t("work.plan.dialog.projects")}
        aria-activedescendant={activeId()}
        tabIndex={0}
        onKeyDown={onListKeyDown}
      >
        <Show when={loading()}>
          <LoadingRow label={t("work.loading")} />
        </Show>
        <For each={filtered()}>
          {(project, index) => (
            <div
              id={`project-option-${index()}`}
              role="option"
              aria-selected={selected() === project.directory}
              classList={{
                "project-picker-row": true,
                "is-selected": selected() === project.directory,
                "is-active": activeIndex() === index(),
              }}
              onClick={() => {
                setActiveIndex(index());
                selectDirectory(project.directory);
              }}
            >
              <span class="project-picker-row-name">{project.name}</span>
              <span class="project-picker-row-path">{project.directory}</span>
            </div>
          )}
        </For>
        <Show when={!loading() && filtered().length === 0}>
          <span class="project-picker-empty">{t("work.plan.dialog.empty")}</span>
        </Show>
      </div>

      <Show
        when={desktop}
        fallback={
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
        }
      >
        <div class="project-picker-add">
          <props.ctx.ui.Button
            size="small"
            variant="neutral"
            icon="folder"
            busy={picking()}
            disabled={picking()}
            onClick={browse}
          >
            {t("work.plan.dialog.browse")}
          </props.ctx.ui.Button>
        </div>
      </Show>

      {/* Always-present live region so the first selection is announced too. */}
      <div class="project-picker-selected" role="status" aria-live="polite">
        <Show when={selected()}>
          {(directory) => <span class="project-picker-row-path">{t("work.plan.dialog.selected", directory())}</span>}
        </Show>
      </div>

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
/**
 * Project picker: the shared server-aware directory browser (DirectoryBrowser)
 * IS the dialog surface — header with the server chip, folder search (typed
 * absolute paths select directly), recent-project chips, breadcrumb bar and an
 * expandable folder tree. The host's full project list lives behind the
 * "more projects" chip: its rows are final selections (one click confirms).
 *
 * The picker owns the confirm flow: busy and error state travel into the
 * browser, so a failed confirm stays visible inside the dialog. Projects are
 * de-duplicated by directory; the list is a real listbox (one tab stop, arrow
 * keys move the active option via aria-activedescendant, Enter/Space commits).
 */

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { ServerRef } from "@opencode/plugin/gui";
import { DirectoryBrowser, LoadingRow } from "opencode-shared/gui";
import { errorMessage } from "./errors";
import { useT } from "./i18n";
import projectPickerCss from "./project-picker.scss?inline";

const CSS = projectPickerCss;

type HostProject = { id: string; name: string; directory: string };

export type ProjectPickerProps = {
  server: ServerRef;
  /** Dialog heading (the browser's header title). */
  title: string;
  /** Explanatory line under the heading. */
  hint?: string | undefined;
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
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Keyboard cursor inside the listbox (aria-activedescendant target).
  const [activeIndex, setActiveIndex] = createSignal(0);
  let listEl: HTMLDivElement | undefined;

  createEffect(() => {
    void props.server.client
      .project
      .list()
      .then((list) => {
        // De-duplicate by directory: the host can list the same project twice.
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

  const list = createMemo(() => projects());

  // Keep the keyboard cursor inside the list as it changes.
  createEffect(() => {
    const count = list().length;
    if (count === 0) return;
    if (activeIndex() >= count) setActiveIndex(count - 1);
  });
  // Keep the active option visible as the cursor moves.
  createEffect(() => {
    activeIndex();
    list();
    const options = listEl?.querySelectorAll<HTMLElement>('[role="option"]');
    options?.[activeIndex()]?.scrollIntoView({ block: "nearest" });
  });

  const activeId = createMemo(() => (list().length ? `project-option-${activeIndex()}` : undefined));

  /** Final selection: one click (or Enter on the listbox) runs the confirm flow. */
  const confirm = (directory: string) => {
    const trimmed = directory.trim();
    if (!trimmed || busy()) return;
    setBusy(true);
    setError(null);
    void props.onConfirm(trimmed)
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  const onListKeyDown = (event: KeyboardEvent) => {
    const options = list();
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
      confirm(options[current]!.directory);
      return;
    } else return;
    event.preventDefault();
    setActiveIndex(next);
  };

  /** The host's full project list, revealed behind the "more projects" chip. */
  const renderMore = (currentDir: string) => (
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
      <For each={list()}>
        {(project, index) => (
          <div
            id={`project-option-${index()}`}
            role="option"
            aria-selected={currentDir === project.directory}
            classList={{
              "project-picker-row": true,
              "is-selected": currentDir === project.directory,
              "is-active": activeIndex() === index(),
            }}
            onClick={() => {
              setActiveIndex(index());
              confirm(project.directory);
            }}
          >
            <span class="project-picker-row-name">{project.name}</span>
            <span class="project-picker-row-path">{project.directory}</span>
          </div>
        )}
      </For>
      <Show when={!loading() && list().length === 0}>
        <span class="project-picker-empty">{t("work.plan.dialog.empty")}</span>
      </Show>
    </div>
  );

  return (
    <>
      <style>{CSS}</style>
      <DirectoryBrowser
        server={props.server}
        title={props.title}
        hint={props.hint}
        start={props.initial}
        labels={{
          recent: t("work.plan.dialog.browserRecent"),
          folders: t("work.plan.dialog.browserFolders"),
          location: t("work.plan.dialog.browserLocation"),
          searchPlaceholder: t("work.plan.dialog.searchPlaceholder"),
          search: t("work.plan.dialog.search"),
          empty: t("work.plan.dialog.browserEmpty"),
          emptySearch: t("work.plan.dialog.emptySearch"),
          loading: t("work.loading"),
          select: props.confirmLabel,
          cancel: t("cancel"),
          usePath: t("work.plan.dialog.usePath"),
          close: t("work.plan.dialog.close"),
          expand: t("work.plan.dialog.expand"),
        }}
        moreLabel={t("work.plan.dialog.moreProjects")}
        renderMore={renderMore}
        formatSelected={(path) => t("work.plan.dialog.selected", path)}
        error={error() ?? undefined}
        busy={busy()}
        onSelect={confirm}
        onCancel={props.onCancel}
      />
    </>
  );
}
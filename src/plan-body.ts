/**
 * Pure plan-body helpers: step extraction, template building and reassembly.
 *
 * No Node imports: the server tools and the GUI bundle share this module.
 * The stored body keeps an internal `<!-- plans:steps -->` placeholder where
 * the checklist was; `renderPlanBody` puts the live steps back and never
 * exposes the marker to the agent.
 */

export type ChecklistStatus = "todo" | "doing" | "done";

export type BodyStep = {
  /** Exact item text from the body. */
  text: string;
  status: ChecklistStatus;
  /** Zero-based line index in the source body. */
  lineIndex: number;
  /** Original source line. */
  line: string;
  /** Heading that opened the step section, when the item is inside one. */
  sectionHeadingIndex: number | null;
};

export const STEPS_PLACEHOLDER = "<!-- plans:steps -->";

const TASK_RE = /^\s*[-*+]\s+\[([ xX~>])\]\s+(.+?)\s*$/;
const NUM_RE = /^\s*\d+[.)]\s+(.+?)\s*$/;
const BULLET_RE = /^\s*[-*+]\s+(.+?)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const CANONICAL_STEP_RE = /^(passos|steps)\b/i;
const FALLBACK_STEP_RE =
  /^(tarefas|tasks|checklist|implementa[cç][aã]o|implementation)\b/i;

function isFence(line: string): boolean {
  return /^\s*```/.test(line);
}

/** Heading text without decoration/numbering, so `## 🚀 Passos` still matches. */
function stepHeadingKey(text: string): string {
  return text
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^\d+[.)]\s*/, "")
    .trim();
}

type StepCandidate = { index: number; level: number; canonical: boolean };

/** Every heading that could open a step section, in document order. */
function stepCandidates(body: string): StepCandidate[] {
  const lines = body.split(/\r?\n/);
  const out: StepCandidate[] = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = HEADING_RE.exec(line.trimEnd());
    if (!heading) continue;
    const key = stepHeadingKey(heading[2] ?? "");
    const canonical = CANONICAL_STEP_RE.test(key);
    if (!canonical && !FALLBACK_STEP_RE.test(key)) continue;
    out.push({ index, level: heading[1]?.length ?? 0, canonical });
  }
  return out;
}

/** Canonical sections first, then legacy names, each in document order. */
function candidatesByPriority(candidates: readonly StepCandidate[]): StepCandidate[] {
  return [
    ...candidates.filter((candidate) => candidate.canonical),
    ...candidates.filter((candidate) => !candidate.canonical),
  ];
}

/** Remove a leading step id rendered by `plans.get`, e.g. `(s1) `. */
function stripStepId(text: string): string {
  return text.replace(/^\(s\d+\)\s*/i, "");
}

/** Strip the light Markdown the model puts around a checklist item. */
export function cleanStepText(text: string): string {
  return stripStepId(text.trim())
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeStepText(text: string): string {
  return cleanStepText(text).toLowerCase();
}

function statusFromMarker(marker: string): ChecklistStatus {
  return /x/i.test(marker) ? "done" : /[~>]/.test(marker) ? "doing" : "todo";
}

function dedupeSteps(steps: readonly BodyStep[]): BodyStep[] {
  const seen = new Set<string>();
  const out: BodyStep[] = [];
  for (const step of steps) {
    const key = normalizeStepText(step.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(step);
  }
  return out;
}

/** Task/bullet items of a single candidate section, up to the next peer heading. */
function sectionItems(
  lines: readonly string[],
  section: StepCandidate,
): { tasks: BodyStep[]; items: BodyStep[] } {
  const tasks: BodyStep[] = [];
  const items: BodyStep[] = [];
  let inFence = false;
  for (let index = section.index + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const trimmed = line.trimEnd();
    if (isFence(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed.trim()) continue;

    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      if ((heading[1]?.length ?? 0) <= section.level) break;
      continue;
    }

    const task = TASK_RE.exec(trimmed);
    if (task) {
      const text = stripStepId(task[2] ?? "");
      if (!text) continue;
      tasks.push({
        text,
        status: statusFromMarker(task[1] ?? ""),
        lineIndex: index,
        line,
        sectionHeadingIndex: section.index,
      });
      continue;
    }

    const num = NUM_RE.exec(trimmed);
    const bullet = num ? null : BULLET_RE.exec(trimmed);
    const itemText = num ? num[1] : bullet?.[1];
    if (itemText === undefined) continue;
    const text = stripStepId(itemText);
    if (!text) continue;
    items.push({
      text,
      status: "todo",
      lineIndex: index,
      line,
      sectionHeadingIndex: section.index,
    });
  }
  return { tasks, items };
}

/** Task-list items anywhere, for legacy plan bodies with no step heading. */
function legacyTasks(lines: readonly string[]): BodyStep[] {
  const tasks: BodyStep[] = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const trimmed = line.trimEnd();
    if (isFence(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const task = TASK_RE.exec(trimmed);
    if (!task) continue;
    const text = stripStepId(task[2] ?? "");
    if (!text) continue;
    tasks.push({
      text,
      status: statusFromMarker(task[1] ?? ""),
      lineIndex: index,
      line,
      sectionHeadingIndex: null,
    });
  }
  return tasks;
}

/**
 * Extract the plan's checklist from a single step section.
 *
 * Candidates are the canonical `## Passos`/`## Steps` first, then the legacy
 * names (`## Tarefas`, `## Checklist`, `## Implementação`, ...). The first
 * candidate that yields items wins; inside it task-list items beat
 * numbered/bulleted ones. Sections are never merged or deduplicated against
 * each other, so notes under "Detalhes de implementação" stay in the body.
 *
 * Task-list items anywhere are the legacy path, and only when the body has no
 * step heading at all: "Invariantes", "Decisões" and acceptance criteria must
 * not become a checklist by accident. Fenced code is ignored.
 */
export function extractSteps(body: string): BodyStep[] {
  const lines = body.split(/\r?\n/);
  const candidates = stepCandidates(body);
  for (const section of candidatesByPriority(candidates)) {
    const { tasks, items } = sectionItems(lines, section);
    if (tasks.length > 0) return dedupeSteps(tasks).slice(0, 100);
    if (items.length > 0) return dedupeSteps(items).slice(0, 100);
  }
  if (candidates.length > 0) return [];
  return dedupeSteps(legacyTasks(lines)).slice(0, 100);
}

function isPlaceholder(line: string): boolean {
  return line.trim() === STEPS_PLACEHOLDER;
}

function hasContent(line: string | undefined): boolean {
  return !!line?.trim() && !isPlaceholder(line);
}

/** Drop headings whose own section ends up with no content (nested headings included). */
function removeEmptyHeadings(lines: readonly string[]): string[] {
  let current = [...lines];
  let changed = true;
  while (changed) {
    changed = false;
    const next: string[] = [];
    for (let index = 0; index < current.length; index++) {
      const line = current[index] ?? "";
      const heading = HEADING_RE.exec(line);
      if (!heading) {
        next.push(line);
        continue;
      }
      const level = heading[1]?.length ?? 0;
      let cursor = index + 1;
      let content = false;
      while (cursor < current.length) {
        const child = HEADING_RE.exec(current[cursor] ?? "");
        if (child && (child[1]?.length ?? 0) <= level) break;
        if (hasContent(current[cursor])) {
          content = true;
          break;
        }
        cursor++;
      }
      if (content) {
        next.push(line);
        continue;
      }
      changed = true;
      index = cursor - 1;
    }
    current = next;
  }
  return current;
}

function collapseBlankLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let blanks = 0;
  for (const line of lines) {
    if (line.trim()) {
      blanks = 0;
      out.push(line);
      continue;
    }
    blanks++;
    if (blanks <= 1) out.push("");
  }
  while (out.length > 0 && !out[out.length - 1]?.trim()) out.pop();
  return out;
}

/**
 * Remove the extracted step lines and leave one placeholder where the
 * checklist was. When `withSteps` is false, remove placeholders instead.
 */
export function buildTemplate(body: string, withSteps = true): string {
  const lines = body.split(/\r?\n/);

  const steps = extractSteps(body);
  if (steps.length === 0) {
    // Already a template: keep its placeholder rather than deleting it.
    if (lines.some(isPlaceholder)) return body;
    const cleaned = lines.filter((line) => !isPlaceholder(line));
    if (!withSteps) return collapseBlankLines(cleaned).join("\n").trim();

    // Explicit steps with no extracted checklist: use the existing step
    // heading when there is one, else add a dedicated section after the title.
    const section = candidatesByPriority(stepCandidates(cleaned.join("\n")))[0];
    if (section) {
      cleaned.splice(section.index + 1, 0, "", STEPS_PLACEHOLDER);
      return collapseBlankLines(cleaned).join("\n").trim();
    }

    const headingPos = cleaned.findIndex((line) => HEADING_RE.test(line));
    const insertAt = headingPos >= 0 ? headingPos + 1 : 0;
    cleaned.splice(insertAt, 0, "", "## Passos", "", STEPS_PLACEHOLDER);
    return collapseBlankLines(cleaned).join("\n").trim();
  }

  const removed = new Set(steps.map((step) => step.lineIndex));
  const anchorHeading =
    steps.find((step) => step.sectionHeadingIndex !== null)?.sectionHeadingIndex ?? null;
  const firstRemoved = Math.min(...steps.map((step) => step.lineIndex));

  const kept: { line: string; index: number }[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (removed.has(index) || isPlaceholder(lines[index] ?? "")) {
      continue;
    }
    kept.push({ line: lines[index] ?? "", index });
  }

  let insertAt: number;
  if (anchorHeading !== null) {
    const anchorPos = kept.findIndex((item) => item.index === anchorHeading);
    insertAt = anchorPos >= 0 ? anchorPos + 1 : 0;
    if (insertAt > 0 && kept[insertAt - 1]?.line.trim()) {
      kept.splice(insertAt, 0, { line: "", index: -1 });
      insertAt++;
    }
    kept.splice(insertAt, 0, { line: STEPS_PLACEHOLDER, index: -1 });
    if (kept[insertAt + 1]?.line.trim()) {
      kept.splice(insertAt + 1, 0, { line: "", index: -1 });
    }
  } else {
    insertAt = kept.filter((item) => item.index < firstRemoved).length;
    const block = ["", "## Passos", "", STEPS_PLACEHOLDER, ""];
    if (insertAt > 0 && kept[insertAt - 1]?.line.trim()) block.unshift("");
    kept.splice(insertAt, 0, ...block.map((line) => ({ line, index: -1 })));
  }

  return collapseBlankLines(kept.map((item) => item.line)).join("\n").trim();
}

function renderStepList(
  steps: readonly { text: string; status: ChecklistStatus; id?: string }[],
): string {
  if (steps.length === 0) return "(nenhum passo extraído do texto)";
  return steps
    .map((step) => {
      const mark = step.status === "done" ? "x" : step.status === "doing" ? "~" : " ";
      const id = step.id ? ` (${step.id})` : "";
      return `- [${mark}]${id} ${step.text}`;
    })
    .join("\n");
}

/**
 * Reassemble the stored template with the live steps. The placeholder never
 * reaches the caller, even if the body has more than one or an unknown shape.
 */
export function renderPlanBody(
  body: string,
  steps: readonly { text: string; status: ChecklistStatus; id?: string }[],
): string {
  const list = renderStepList(steps).split("\n");
  const lines = body.split(/\r?\n/);
  const hasPlaceholder = lines.some(isPlaceholder);

  if (hasPlaceholder) {
    let inserted = false;
    const next: string[] = [];
    for (const line of lines) {
      if (!isPlaceholder(line)) {
        next.push(line);
        continue;
      }
      if (!inserted) {
        next.push(...list);
        inserted = true;
      }
    }
    return collapseBlankLines(next).join("\n").trim();
  }

  const template = buildTemplate(body, steps.length > 0);
  if (template.split(/\r?\n/).some(isPlaceholder)) {
    return renderPlanBody(template, steps);
  }

  if (steps.length === 0) {
    return collapseBlankLines(body.split(/\r?\n/).filter((line) => !isPlaceholder(line)))
      .join("\n")
      .trim();
  }

  return collapseBlankLines(["## Passos", "", ...list, "", ...body.split(/\r?\n/)]).join("\n").trim();
}

/** The plan body without its extracted checklist, for the GUI detail. */
export function bodyWithoutSteps(body: string): string {
  const template = buildTemplate(body, false);
  const withoutPlaceholder = template
    .split(/\r?\n/)
    .filter((line) => !isPlaceholder(line));
  return collapseBlankLines(removeEmptyHeadings(withoutPlaceholder)).join("\n").trim();
}

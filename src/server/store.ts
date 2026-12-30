/**
 * Plans store — the single data layer behind both the GUI panel and the
 * `plans.*` server tools.
 *
 * It reads AND writes `plans.db` directly (no external CLI): the schema and
 * migrations are applied on first open (idempotent, gated by
 * `PRAGMA user_version`), and every mutation is plain SQL.
 *
 * SQLite access goes through the runtime's built-in `node:sqlite`
 * (`DatabaseSync`): in-process, synchronous and available in Bun, the
 * Electron main process and plain Node. That is the same backend the notes
 * plugin uses, so the GUI main process and the Bun server tools share one
 * implementation.
 */

import { mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { WORK_ITEM_TRANSITIONS, type WorkMapEntry } from "./contract.js";
import { computeImplicitDeps, type FootprintItem } from "./work-footprint.js";
import { sortWorkItems } from "./work-list.js";

import {
  buildTemplate,
  cleanStepText,
  extractSteps,
  normalizeStepText,
  renderPlanBody,
  STEPS_PLACEHOLDER,
} from "./plan-body.js";
import { tn, type NotificationLocale } from "./notifications.js";

/* ------------------------------------------------------------------ */
/* DB path                                                             */
/* ------------------------------------------------------------------ */

function expanduser(p: string): string {
  return p.startsWith("~") ? p.replace("~", homedir()) : p;
}

/** `$PLANS_DB`, else `$XDG_DATA_HOME/opencode/plans/plans.db`. */
export function plansDbPath(): string {
  const override = process.env.PLANS_DB;
  if (override) return expanduser(override);
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "plans", "plans.db");
}

/* ------------------------------------------------------------------ */
/* Minimal synchronous DB interface (node:sqlite shaped)               */
/* ------------------------------------------------------------------ */

export type DbStatement = {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
};

export type Db = {
  prepare(sql: string): DbStatement;
  exec?(sql: string): void;
  close?(): void;
};

/* ------------------------------------------------------------------ */
/* Backend: native node:sqlite (DatabaseSync)                          */
/* ------------------------------------------------------------------ */

type NativeStatement = {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
};

type NativeDatabase = {
  prepare(sql: string): NativeStatement;
  exec(sql: string): void;
  close(): void;
};

type NativeModule = {
  DatabaseSync?: new (path: string, options?: { timeout?: number }) => NativeDatabase;
  default?: { DatabaseSync?: new (path: string, options?: { timeout?: number }) => NativeDatabase };
};

async function nativeDb(path: string): Promise<Db> {
  const mod = (await import("node:sqlite")) as NativeModule;
  const Database = mod.DatabaseSync ?? mod.default?.DatabaseSync;
  if (typeof Database !== "function") {
    throw new Error("node:sqlite não expõe DatabaseSync");
  }

  const db = new Database(path, { timeout: 5000 });
  // The GUI main process and the Bun server tools use separate connections.
  // WAL lets readers keep working while the other side writes.
  try {
    db.exec("PRAGMA journal_mode = WAL");
  } catch {
    /* best effort; timeout still handles busy writers */
  }

  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        get(...params: unknown[]) {
          return statement.get(...params) ?? undefined;
        },
        all(...params: unknown[]) {
          return statement.all(...params);
        },
        run(...params: unknown[]) {
          const r = statement.run(...params);
          return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
        },
      } satisfies DbStatement;
    },
    exec(sql: string) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Schema DDL (embedded; all idempotent via IF NOT EXISTS)             */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 17;

const BASE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    project_directory TEXT NOT NULL,
    session_id TEXT NOT NULL,
    message_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    work_item_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plans_project ON plans(project_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_plans_session ON plans(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS plan_steps (
    plan_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    PRIMARY KEY (plan_id, position)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps(plan_id, position)`,
  // v16 — open discussions recorded against a plan while it executes; they
  // survive compaction and agent switches. Provenance: the session and step
  // where the discussion arose. `status` is `open` | `resolved`.
  `CREATE TABLE IF NOT EXISTS plan_discussions (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    session_id TEXT NOT NULL,
    step_id TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plan_discussions_plan ON plan_discussions(plan_id, created_at)`,
  // v17 — discussion threads: the root stays in `plan_discussions.text`; every
  // reply (argument, agreement, the closing comment) is a row here. `reply_to`
  // points at another comment OF THE SAME THREAD (null = replying to the root);
  // it never crosses threads, so a thread deletes in one statement.
  `CREATE TABLE IF NOT EXISTS discussion_comments (
    id TEXT PRIMARY KEY,
    discussion_id TEXT NOT NULL,
    role TEXT NOT NULL,
    session_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reply_to TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_discussion_comments_thread ON discussion_comments(discussion_id, created_at)`,
  // v3 — work items (US-01): a work item belongs to the user's PRODUCT,
  // which groups N repositories. `work_items.product_id` is ours, NOT the
  // OpenCode project id stored in `plans.project_id`.
  `CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    overview TEXT,
    base_branch TEXT,
    max_parallel INTEGER NOT NULL DEFAULT 2,
    verify_command TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS product_repos (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    directory TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_product_repos_product ON product_repos(product_id, position)`,
  `CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    repo_id TEXT,
    parent_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    rank INTEGER NOT NULL,
    origin TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_items_product ON work_items(product_id)`,
  `CREATE INDEX IF NOT EXISTS idx_work_items_product_status ON work_items(product_id, status, rank)`,
  `CREATE INDEX IF NOT EXISTS idx_work_items_repo ON work_items(repo_id)`,
  // v4 — dependencies: `item_id` is blocked by `blocks_id`. `kind`/`reason`
  // are ready for the implicit dependencies of the project runner (F4).
  `CREATE TABLE IF NOT EXISTS work_item_deps (
    item_id TEXT NOT NULL,
    blocks_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'explicit',
    reason TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (item_id, blocks_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_item_deps_item ON work_item_deps(item_id)`,
  `CREATE INDEX IF NOT EXISTS idx_work_item_deps_blocks ON work_item_deps(blocks_id)`,
  // v6 — product runs (F4): a run executes a product graph in
  // parallel, each item isolated in its own branch/worktree and merged once.
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    repo TEXT,
    status TEXT NOT NULL,
    max_parallel INTEGER NOT NULL DEFAULT 2,
    merge_session_id TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    error TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_active ON runs(product_id) WHERE status IN ('running', 'interrupted')`,
  `CREATE INDEX IF NOT EXISTS idx_runs_product ON runs(product_id, started_at DESC)`,
  // v14 — the merge session of manual executions, one per repository (runs keep
  // theirs on `runs.merge_session_id`).
  `CREATE TABLE IF NOT EXISTS merge_sessions (
    repo TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS run_items (
    run_id TEXT NOT NULL,
    work_item_id TEXT NOT NULL,
    status TEXT NOT NULL,
    plan_id TEXT,
    branch TEXT,
    worktree TEXT,
    session_id TEXT,
    started_at TEXT,
    finished_at TEXT,
    merged_sha TEXT,
    error TEXT,
    PRIMARY KEY (run_id, work_item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_run_items_status ON run_items(run_id, status)`,
  `CREATE TABLE IF NOT EXISTS merge_queue (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    product_id TEXT,
    repo TEXT,
    work_item_id TEXT NOT NULL,
    status TEXT NOT NULL,
    enqueued_at TEXT NOT NULL,
    claimed_at TEXT,
    finished_at TEXT,
    error TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_merge_queue_item ON merge_queue(run_id, work_item_id)`,
  `CREATE INDEX IF NOT EXISTS idx_merge_queue_fifo ON merge_queue(run_id, status, enqueued_at)`,
  `CREATE TABLE IF NOT EXISTS plan_touches (
    plan_id TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (plan_id, path)
  )`,
  // v10 — one row per plan execution (interactive or run), so "is anybody else
  // working on this repo?" is answerable across both paths.
  `CREATE TABLE IF NOT EXISTS executions (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    work_item_id TEXT,
    plan_id TEXT,
    session_id TEXT,
    mode TEXT NOT NULL,
    branch TEXT,
    worktree TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_executions_repo ON executions(repo, finished_at)`,
];

function apply(db: Db, statements: readonly string[]): void {
  for (const sql of statements) db.prepare(sql).run();
}

// v2 — `abandoned` became `archived`. Values are rewritten in place so the
// tool/UI status union has a single spelling.
const MIGRATION_002 = [`UPDATE plans SET status = 'archived' WHERE status = 'abandoned'`];

function hasTable(db: Db, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row !== undefined;
}

function hasColumn(db: Db, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
  return rows.some((row) => row.name === column);
}

export function initSchema(db: Db): void {
  // v7 — rename BEFORE applying BASE_SCHEMA: creating the new empty tables
  // first would skip the rename and strand the old rows in `projects`.
  if (hasTable(db, "projects")) {
    if (hasTable(db, "products")) {
      // A previous aborted migration can leave empty new tables behind; they
      // carry no data, so the old table wins.
      const rows = (db.prepare("SELECT COUNT(*) AS c FROM products").get() as { c?: number }).c ?? 0;
      if (rows === 0) {
        db.prepare("DROP TABLE products").run();
        if (hasTable(db, "product_repos")) {
          const repos = (db.prepare("SELECT COUNT(*) AS c FROM product_repos").get() as { c?: number }).c ?? 0;
          if (repos === 0) db.prepare("DROP TABLE product_repos").run();
        }
      }
    }
    if (!hasTable(db, "products")) {
      db.prepare("ALTER TABLE projects RENAME TO products").run();
    }
  }
  if (hasTable(db, "project_locations") && !hasTable(db, "product_repos")) {
    db.prepare("ALTER TABLE project_locations RENAME TO product_repos").run();
  }
  if (hasTable(db, "product_repos") && hasColumn(db, "product_repos", "project_id")) {
    db.prepare("ALTER TABLE product_repos RENAME COLUMN project_id TO product_id").run();
  }
  if (hasTable(db, "work_items") && hasColumn(db, "work_items", "project_id")) {
    db.prepare("ALTER TABLE work_items RENAME COLUMN project_id TO product_id").run();
  }
  if (hasTable(db, "work_items") && hasColumn(db, "work_items", "location_id")) {
    db.prepare("ALTER TABLE work_items RENAME COLUMN location_id TO repo_id").run();
  }
  if (hasTable(db, "runs") && hasColumn(db, "runs", "project_id")) {
    db.prepare("ALTER TABLE runs RENAME COLUMN project_id TO product_id").run();
  }

  // v15 — rename BEFORE applying BASE_SCHEMA: creating the new empty tables
  // first would skip the rename and strand the old rows in `initiatives`. The
  // concept was renamed initiative -> product; v7 introduced `initiatives`.
  if (hasTable(db, "initiatives")) {
    if (hasTable(db, "products")) {
      // A previous aborted migration can leave empty new tables behind; they
      // carry no data, so the old table wins.
      const rows = (db.prepare("SELECT COUNT(*) AS c FROM products").get() as { c?: number }).c ?? 0;
      if (rows === 0) {
        db.prepare("DROP TABLE products").run();
        if (hasTable(db, "product_repos")) {
          const repos = (db.prepare("SELECT COUNT(*) AS c FROM product_repos").get() as { c?: number }).c ?? 0;
          if (repos === 0) db.prepare("DROP TABLE product_repos").run();
        }
      }
    }
    if (!hasTable(db, "products")) {
      db.prepare("ALTER TABLE initiatives RENAME TO products").run();
    }
  }
  if (hasTable(db, "initiative_repos") && !hasTable(db, "product_repos")) {
    db.prepare("ALTER TABLE initiative_repos RENAME TO product_repos").run();
  }
  if (hasTable(db, "product_repos") && hasColumn(db, "product_repos", "initiative_id")) {
    db.prepare("ALTER TABLE product_repos RENAME COLUMN initiative_id TO product_id").run();
  }
  if (hasTable(db, "work_items") && hasColumn(db, "work_items", "initiative_id")) {
    db.prepare("ALTER TABLE work_items RENAME COLUMN initiative_id TO product_id").run();
  }
  if (hasTable(db, "runs") && hasColumn(db, "runs", "initiative_id")) {
    db.prepare("ALTER TABLE runs RENAME COLUMN initiative_id TO product_id").run();
  }
  if (hasTable(db, "merge_queue") && hasColumn(db, "merge_queue", "initiative_id")) {
    db.prepare("ALTER TABLE merge_queue RENAME COLUMN initiative_id TO product_id").run();
  }

  apply(db, BASE_SCHEMA);
  const current = schemaVersion(db);
  if (current < 2) {
    db.prepare("BEGIN").run();
    try {
      apply(db, MIGRATION_002);
      db.prepare("COMMIT").run();
    } catch (error) {
      try {
        db.prepare("ROLLBACK").run();
      } catch {
        /* best effort */
      }
      throw error;
    }
  }
  // v5 — the plan -> work item link. The index comes after the column so an
  // existing v4 database migrates in place.
  if (!hasColumn(db, "plans", "work_item_id")) {
    db.prepare("ALTER TABLE plans ADD COLUMN work_item_id TEXT").run();
  }
  db.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_work_item ON plans(work_item_id) WHERE work_item_id IS NOT NULL",
  ).run();

  // Old index names follow the renamed table; replace them with the new ones.
  db.prepare("DROP INDEX IF EXISTS idx_project_locations_project").run();
  db.prepare("DROP INDEX IF EXISTS idx_work_items_project").run();
  db.prepare("DROP INDEX IF EXISTS idx_work_items_project_status").run();
  db.prepare("DROP INDEX IF EXISTS idx_work_items_location").run();
  db.prepare("DROP INDEX IF EXISTS idx_runs_project").run();
  // v15 — the initiative-era index names follow the renamed tables; drop them
  // so the new product-named ones below are the only ones.
  db.prepare("DROP INDEX IF EXISTS idx_initiative_repos_initiative").run();
  db.prepare("DROP INDEX IF EXISTS idx_work_items_initiative").run();
  db.prepare("DROP INDEX IF EXISTS idx_work_items_initiative_status").run();
  db.prepare("DROP INDEX IF EXISTS idx_runs_initiative").run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_product_repos_product ON product_repos(product_id, position)",
  ).run();
  db.prepare("CREATE INDEX IF NOT EXISTS idx_work_items_product ON work_items(product_id)").run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_work_items_product_status ON work_items(product_id, status, rank)",
  ).run();
  db.prepare("CREATE INDEX IF NOT EXISTS idx_work_items_repo ON work_items(repo_id)").run();
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_runs_product ON runs(product_id, started_at DESC)",
  ).run();

  // v6 — per-product run settings (fresh databases already have them).
  if (!hasColumn(db, "products", "base_branch")) {
    db.prepare("ALTER TABLE products ADD COLUMN base_branch TEXT").run();
  }
  if (!hasColumn(db, "products", "max_parallel")) {
    db.prepare("ALTER TABLE products ADD COLUMN max_parallel INTEGER NOT NULL DEFAULT 2").run();
  }
  if (!hasColumn(db, "products", "verify_command")) {
    db.prepare("ALTER TABLE products ADD COLUMN verify_command TEXT").run();
  }
  // v13 — the column had no consumer; the overview carries the product text.
  if (hasColumn(db, "products", "description")) {
    db.prepare("ALTER TABLE products DROP COLUMN description").run();
  }
  // v12 — the product's overview, read by the agent when it plans.
  if (!hasColumn(db, "products", "overview")) {
    db.prepare("ALTER TABLE products ADD COLUMN overview TEXT").run();
  }

  // v9 — the run's repository, derived from its plans. Nullable: runs created
  // before this version fall back to the product's primary repository.
  if (!hasColumn(db, "runs", "repo")) {
    db.prepare("ALTER TABLE runs ADD COLUMN repo TEXT").run();
  }

  // v11 — merge entries without a run (manual executions). SQLite cannot relax
  // NOT NULL in place, so the table is rebuilt and the rows carried over.
  const mergeColumns = db.prepare("PRAGMA table_info(merge_queue)").all() as {
    name?: string;
    notnull?: number;
  }[];
  const runColumn = mergeColumns.find((column) => column.name === "run_id");
  if (runColumn?.notnull === 1) {
    db.prepare("BEGIN").run();
    try {
      db.prepare(
        `CREATE TABLE merge_queue_v11 (
          id TEXT PRIMARY KEY,
          run_id TEXT,
          product_id TEXT,
          repo TEXT,
          work_item_id TEXT NOT NULL,
          status TEXT NOT NULL,
          enqueued_at TEXT NOT NULL,
          claimed_at TEXT,
          finished_at TEXT,
          error TEXT
        )`,
      ).run();
      db.prepare(
        `INSERT INTO merge_queue_v11 (id, run_id, product_id, repo, work_item_id, status, enqueued_at, claimed_at, finished_at, error)
         SELECT id, run_id, NULL, NULL, work_item_id, status, enqueued_at, claimed_at, finished_at, error FROM merge_queue`,
      ).run();
      db.prepare("DROP TABLE merge_queue").run();
      db.prepare("ALTER TABLE merge_queue_v11 RENAME TO merge_queue").run();
      db.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_merge_queue_item ON merge_queue(run_id, work_item_id)",
      ).run();
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_merge_queue_fifo ON merge_queue(run_id, status, enqueued_at)",
      ).run();
      db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_merge_queue_manual ON merge_queue(repo, status, enqueued_at)",
      ).run();
      db.prepare("COMMIT").run();
    } catch (error) {
      try {
        db.prepare("ROLLBACK").run();
      } catch {
        /* best effort */
      }
      throw error;
    }
  }
  // Created after the rebuild: the old table has no `repo` column, so this can
  // only run once the v11 shape is in place.
  db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_merge_queue_manual ON merge_queue(repo, status, enqueued_at)",
  ).run();
  db.prepare(`PRAGMA user_version = ${SCHEMA_VERSION}`).run();
}

export function schemaVersion(db: Db): number {
  const row = db.prepare("PRAGMA user_version").get() as number | { user_version?: number } | null;
  return typeof row === "number" ? row : (row?.user_version ?? 0);
}

/* ------------------------------------------------------------------ */
/* Connection (memoized)                                               */
/* ------------------------------------------------------------------ */

export type Store = { db: Db; driver: "native" };

let storePromise: Promise<{ store: Store | null; reason: string }> | null = null;

function openDbPath(): string {
  const path = plansDbPath();
  const parent = path.slice(0, path.lastIndexOf("/"));
  if (parent) mkdirSync(parent, { recursive: true });
  return path;
}

function describeRuntime(): string {
  const g = globalThis as { bun?: { version?: string } };
  const parts: string[] = [];
  if (typeof process !== "undefined" && process.version) parts.push("node=" + process.version);
  if (g.bun?.version) parts.push("bun=" + g.bun.version);
  return parts.length ? parts.join(" ") : "unknown";
}

async function openStore(): Promise<{ store: Store | null; reason: string }> {
  try {
    const db = await nativeDb(openDbPath());
    initSchema(db);
    return { store: { db, driver: "native" }, reason: "" };
  } catch (err) {
    return {
      store: null,
      reason:
        `sqlite indisponível (${describeRuntime()}; node:sqlite): ` +
        (err instanceof Error ? err.message : String(err)),
    };
  }
}

export function getStore(): Promise<{ store: Store | null; reason: string }> {
  if (storePromise === null) storePromise = openStore();
  return storePromise;
}

export async function requireStore(): Promise<Store> {
  const { store, reason } = await getStore();
  if (store === null) throw new Error(reason);
  return store;
}

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type PlanStatus = "active" | "running" | "done" | "archived" | "superseded";
export type StepStatus = "todo" | "doing" | "done";

export type PlanRow = {
  id: string;
  project_id: string;
  project_directory: string;
  session_id: string;
  message_id: string | null;
  title: string;
  body: string;
  status: PlanStatus;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  work_item_id: string | null;
};

export type StepRow = {
  plan_id: string;
  position: number;
  step_id: string;
  text: string;
  status: StepStatus;
};

export type DiscussionStatus = "open" | "resolved";

/** Who wrote a thread comment (v17). */
export type CommentRole = "user" | "agent";

export type DiscussionCommentRow = {
  id: string;
  discussion_id: string;
  role: CommentRole;
  session_id: string;
  text: string;
  created_at: string;
  /** Parent comment of the same thread; null = replying to the root. */
  reply_to: string | null;
};

export type DiscussionRow = {
  id: string;
  plan_id: string;
  text: string;
  status: DiscussionStatus;
  session_id: string;
  step_id: string | null;
  created_at: string;
  resolved_at: string | null;
  /** The thread's comments, oldest first (v17); empty when there are none. */
  comments?: DiscussionCommentRow[];
};

export type Plan = PlanRow & {
  steps: StepRow[];
  /** Discussions recorded against the plan (v16); `open` ones survive compaction. */
  discussions?: DiscussionRow[];
  /** Files/globs the plan touches (F4). */
  touches?: string[];
};

export type ParsedStep = { text: string; status: StepStatus };

export type WriteError = { ok: false; error: string };
/** How a plan revision changed its steps (kept/added/removed + id remap). */
export type StepDiff = {
  kept: number;
  added: number;
  removed: number;
  /** Old → new step_id for surviving steps whose position changed. */
  remapped: Array<{ from: string; to: string; text: string }>;
};
export type SaveOk = { ok: true; plan: Plan; diff?: StepDiff | undefined };
export type DeleteOk = { ok: true; plan: Plan };

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

export function nowTimestamp(): string {
  return new Date().toISOString();
}

const TITLE_HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

function isFenceLine(line: string): boolean {
  return /^\s*```/.test(line);
}

/** Strip the light Markdown the model puts around a checklist item. */
export function cleanStep(text: string): string {
  return cleanStepText(text);
}

function truncate(text: string, max: number): string {
  const value = text.trim().replace(/[:：]\s*$/, "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Extract the plan's checklist (exact text) from a body. */
export function parseSteps(body: string): ParsedStep[] {
  return extractSteps(body).map((step) => ({ text: step.text, status: step.status }));
}

/** First heading, else first non-empty line; never empty. */
export function extractTitle(body: string, fallback = "Plan"): string {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (isFenceLine(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const heading = TITLE_HEADING_RE.exec(line);
    if (heading) return truncate(cleanStep(heading[2] ?? "") || fallback, 160);
    return truncate(cleanStep(line) || fallback, 160);
  }
  return fallback;
}

/**
 * A plan with no steps is active; a plan whose steps are all done is done.
 * `running` (set by the executor while it works the plan) is preserved by the
 * checklist and only transitions to `done` once every step is done. Explicit
 * terminal states (`archived`, `superseded`) are never overwritten by the
 * checklist.
 */
export function deriveStatus(steps: readonly { status: StepStatus }[], current: PlanStatus = "active"): PlanStatus {
  if (current === "archived" || current === "superseded") return current;
  if (steps.length > 0 && steps.every((step) => step.status === "done")) return "done";
  return current === "running" ? "running" : "active";
}

/** Preserve `done`/`doing` when a plan body is saved again. */
function mergeSteps(existing: readonly StepRow[], parsed: readonly ParsedStep[]): ParsedStep[] {
  // Statuses follow the step TEXT, never its position: a replanned step with a
  // new text starts from its own status (todo), so a done plan reopens instead
  // of inheriting "done" from whatever used to sit at that index.
  const byText = new Map<string, StepRow>();
  for (const step of existing) byText.set(normalizeStepText(step.text), step);
  return parsed.map((step) => {
    const match = byText.get(normalizeStepText(step.text));
    const status: StepStatus =
      step.status === "done" || match?.status === "done"
        ? "done"
        : step.status === "doing" || match?.status === "doing"
          ? "doing"
          : "todo";
    return { text: step.text, status };
  });
}

/**
 * What a revision did to the steps: kept (same normalized text), added (new),
 * removed (gone) and the id remap for survivors whose position shifted. Step ids
 * are positional (`s{index+1}`), so an insert/delete above a step renumbers it —
 * this diff is what lets the agent trust an in-place edit instead of recreating.
 */
export function diffSteps(
  oldSteps: readonly { step_id: string; text: string }[],
  newSteps: readonly { text: string }[],
): StepDiff {
  const oldByNorm = new Map<string, { step_id: string; text: string }>();
  for (const step of oldSteps) oldByNorm.set(normalizeStepText(step.text), step);
  const newNorms = new Set(newSteps.map((step) => normalizeStepText(step.text)));
  let kept = 0;
  const remapped: Array<{ from: string; to: string; text: string }> = [];
  newSteps.forEach((step, index) => {
    const old = oldByNorm.get(normalizeStepText(step.text));
    if (!old) return;
    kept += 1;
    const to = `s${index + 1}`;
    if (old.step_id !== to) remapped.push({ from: old.step_id, to, text: step.text });
  });
  return {
    kept,
    added: newSteps.filter((step) => !oldByNorm.has(normalizeStepText(step.text))).length,
    removed: oldSteps.filter((step) => !newNorms.has(normalizeStepText(step.text))).length,
    remapped,
  };
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

function stepsForPlans(db: Db, ids: readonly string[]): Map<string, StepRow[]> {
  const result = new Map<string, StepRow[]>();
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT plan_id, position, step_id, text, status
       FROM plan_steps
       WHERE plan_id IN (${placeholders})
       ORDER BY plan_id, position`,
    )
    .all(...ids) as StepRow[];
  for (const row of rows) {
    const list = result.get(row.plan_id);
    if (list) list.push(row);
    else result.set(row.plan_id, [row]);
  }
  return result;
}

/** Discussions per plan (oldest first), batched like `stepsForPlans`. */
function discussionsForPlans(db: Db, ids: readonly string[]): Map<string, DiscussionRow[]> {
  const result = new Map<string, DiscussionRow[]>();
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT id, plan_id, text, status, session_id, step_id, created_at, resolved_at
       FROM plan_discussions
       WHERE plan_id IN (${placeholders})
       ORDER BY plan_id, created_at ASC`,
    )
    .all(...ids) as DiscussionRow[];
  for (const row of rows) {
    const list = result.get(row.plan_id);
    if (list) list.push(row);
    else result.set(row.plan_id, [row]);
  }
  // attachComments mutates the rows in place; the map keeps its identity.
  attachComments(db, [...result.values()].flat());
  return result;
}

/**
 * Attaches each discussion's thread comments (oldest first), batched in one
 * query. Mutates and returns the same rows.
 */
function attachComments(db: Db, discussions: DiscussionRow[]): DiscussionRow[] {
  if (discussions.length === 0) return discussions;
  const ids = discussions.map((discussion) => discussion.id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT id, discussion_id, role, session_id, text, created_at, reply_to
       FROM discussion_comments
       WHERE discussion_id IN (${placeholders})
       ORDER BY discussion_id, created_at ASC`,
    )
    .all(...ids) as DiscussionCommentRow[];
  const byThread = new Map<string, DiscussionCommentRow[]>();
  for (const row of rows) {
    const list = byThread.get(row.discussion_id);
    if (list) list.push(row);
    else byThread.set(row.discussion_id, [row]);
  }
  for (const discussion of discussions) {
    discussion.comments = byThread.get(discussion.id) ?? [];
  }
  return discussions;
}

export type ListOptions = {
  projectID?: string | undefined;
  /** Canonical directory of the project; paired with `projectID` to match a
   *  directory that carries two project entries (duplicate stamps). */
  projectDirectory?: string | undefined;
  sessionID?: string | undefined;
  status?: PlanStatus | "all" | undefined;
  limit?: number | undefined;
  /** Rows to skip; pairs with `limit` for the global page's infinite scroll. */
  offset?: number | undefined;
};

function filterClause(opts: ListOptions): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.projectID) {
    if (opts.projectDirectory) {
      // One directory can carry two project entries (duplicate stamps); a plan
      // stamped with either belongs to this project.
      clauses.push("(project_id = ? OR project_directory = ?)");
      params.push(opts.projectID, opts.projectDirectory);
    } else {
      clauses.push("project_id = ?");
      params.push(opts.projectID);
    }
  }
  if (opts.sessionID) {
    clauses.push("session_id = ?");
    params.push(opts.sessionID);
  }
  if (opts.status && opts.status !== "all") {
    if (opts.status === "active") {
      // An executing plan is still an active one, so the default list keeps it visible.
      clauses.push("status IN ('active', 'running')");
    } else {
      clauses.push("status = ?");
      params.push(opts.status);
    }
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

export function listPlans(db: Db, opts: ListOptions = {}): Plan[] {
  const { where, params } = filterClause(opts);
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const offset = Math.max(0, opts.offset ?? 0);
  const sql = `SELECT * FROM plans${where}
               ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...params, limit, offset) as PlanRow[];
  const steps = stepsForPlans(
    db,
    rows.map((row) => row.id),
  );
  const discussions = discussionsForPlans(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    steps: steps.get(row.id) ?? [],
    discussions: discussions.get(row.id) ?? [],
  }));
}

/** Total rows a `listPlans` call with the same filters would page through. */
export function countPlans(db: Db, opts: ListOptions = {}): number {
  const { where, params } = filterClause(opts);
  const row = db.prepare(`SELECT COUNT(*) AS total FROM plans${where}`).get(...params) as
    | { total: number }
    | undefined;
  return row?.total ?? 0;
}

export function getPlan(db: Db, id: string): Plan | undefined {
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(id) as PlanRow | undefined;
  if (!row) return undefined;
  return {
    ...row,
    steps: stepsForPlans(db, [id]).get(id) ?? [],
    discussions: discussionsForPlans(db, [id]).get(id) ?? [],
    touches: planTouches(db, id),
  };
}

export function getPlanByWorkItem(db: Db, workItemID: string): Plan | undefined {
  const row = db.prepare("SELECT * FROM plans WHERE work_item_id = ?").get(workItemID) as PlanRow | undefined;
  if (!row) return undefined;
  return {
    ...row,
    steps: stepsForPlans(db, [row.id]).get(row.id) ?? [],
    discussions: discussionsForPlans(db, [row.id]).get(row.id) ?? [],
    touches: planTouches(db, row.id),
  };
}

/* ------------------------------------------------------------------ */
/* Writes                                                              */
/* ------------------------------------------------------------------ */

export type SetPlanWorkItemInput = {
  id: string;
  workItemID: string | null;
};

/**
 * Links a saved plan to a work item, or unlinks it with `workItemID: null`.
 * Same rule as `savePlan`: adopting an item that another plan already owns is
 * refused, so one item never points at two plans.
 */
export function setPlanWorkItem(db: Db, input: SetPlanWorkItemInput): Ok | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  if (input.workItemID !== null) {
    if (!getWorkItem(db, input.workItemID)) {
      return { ok: false, error: `work item não encontrado: ${input.workItemID}` };
    }
    // The item builds on top of its dependencies: linking a plan waits for them
    // to be merged (or dropped).
    const pending = pendingWorkItemDeps(db, input.workItemID);
    if (pending.length > 0) {
      return { ok: false, error: `depende de ${pending.map((dep) => dep.title).join(", ")}, que ainda não foi mergeado` };
    }
    const linked = db.prepare("SELECT id FROM plans WHERE work_item_id = ?").get(input.workItemID) as
      | { id?: string }
      | undefined;
    if (linked?.id !== undefined && linked.id !== plan.id) {
      return { ok: false, error: "este work item já tem um plano; edite o plano existente" };
    }
  }
  try {
    db.prepare("UPDATE plans SET work_item_id = ?, updated_at = ? WHERE id = ?").run(
      input.workItemID,
      nowTimestamp(),
      plan.id,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/**
 * A run that is still moving (`running`/`interrupted`) owns the location of its
 * items and plans: `runs.repo` is resolved from the plan's `project_directory`
 * while it runs, and a merge wakes on that same value. Nothing outside the
 * engine may rewrite a stamp a live run depends on.
 */
export function inActiveRun(db: Db, target: "plan" | "item", id: string): boolean {
  const column = target === "plan" ? "ri.plan_id" : "ri.work_item_id";
  return (
    db
      .prepare(
        `SELECT 1 AS one FROM run_items ri JOIN runs r ON r.id = ri.run_id
         WHERE ${column} = ? AND r.status IN ('running', 'interrupted') LIMIT 1`,
      )
      .get(id) !== undefined
  );
}

/**
 * A plan linked to a work item closes it when the plan finishes, and reopens it
 * when the plan goes back to active. Closing writes the status directly: this is
 * the engine deciding on a plan transition, not an agent moving a need, so it
 * does not go through `WORK_ITEM_TRANSITIONS`.
 */
export function closeWorkItemForPlan(
  db: Db,
  planID: string,
): { closed: string | null; reopened: string | null } {
  const plan = getPlan(db, planID);
  const itemID = plan?.work_item_id;
  if (!plan || !itemID) return { closed: null, reopened: null };
  const item = getWorkItem(db, itemID);
  if (!item) return { closed: null, reopened: null };

  // Inside a run the merge owns the closure: the plan finishing only enqueues
  // the item, it does not close it (and a merged item does not reopen here).
  if (inActiveRun(db, "item", item.id)) return { closed: null, reopened: null };

  const now = nowTimestamp();

  if (plan.status === "done") {
    if (item.status === "done" || item.status === "dropped") return { closed: null, reopened: null };
    // Every execution waits for a merge: outside a run the item queues one
    // instead of closing. `merge.done` is what closes it.
    enqueueManualMerge(db, {
      productID: item.product_id,
      repo: plan.project_directory,
      workItemID: item.id,
    });
    return { closed: null, reopened: null };
  }
  if (plan.status === "active" && item.status === "done") {
    db.prepare("UPDATE work_items SET status = 'ready', closed_at = NULL, updated_at = ? WHERE id = ?").run(now, item.id);
    db.prepare(
      "DELETE FROM merge_queue WHERE work_item_id = ? AND run_id IS NULL AND status IN ('queued', 'merging')",
    ).run(item.id);
    return { closed: null, reopened: item.id };
  }
  return { closed: null, reopened: null };
}

/**
 * Marks the item as being worked on when its plan starts executing. Like the
 * merge closure this is the engine deciding, not an agent moving a need, so it
 * writes the column directly; a finished or dropped item is never reopened.
 */
export function markWorkItemDoing(db: Db, workItemID: string): { moved: string | null } {
  const item = getWorkItem(db, workItemID);
  if (!item || item.status === "doing" || item.status === "done" || item.status === "dropped") {
    return { moved: null };
  }
  const now = nowTimestamp();
  db.prepare(
    "UPDATE work_items SET status = 'doing', closed_at = NULL, updated_at = ? WHERE id = ?",
  ).run(now, item.id);
  return { moved: item.id };
}

/**
 * Closes the item once its work is integrated — the merge queue in a parallel
 * run, or `run/<id>` in a solo one. The caller is the one that confirmed the
 * integration, so this writes the column directly (the agent transition table
 * does not apply to the engine closing a merged item).
 */
export function closeWorkItemForMerge(db: Db, workItemID: string): { closed: string | null } {
  const item = getWorkItem(db, workItemID);
  if (!item || item.status === "dropped") return { closed: null };
  if (item.status === "done") return { closed: item.id };
  const now = nowTimestamp();
  db.prepare("UPDATE work_items SET status = 'done', closed_at = ?, updated_at = ? WHERE id = ?").run(now, now, item.id);
  return { closed: item.id };
}

export type SavePlanInput = {
  id?: string | undefined;
  title?: string | undefined;
  body: string;
  projectID: string;
  projectDirectory: string;
  sessionID: string;
  messageID?: string | undefined;
  steps?: readonly { text: string; status?: StepStatus | undefined }[] | undefined;
  status?: PlanStatus | undefined;
  /** Locale for the running-plan guard message; defaults to en-us. */
  locale?: NotificationLocale | undefined;
  /** Links the plan to a work item; one plan per item. */
  workItemID?: string | null | undefined;
  /** Declared footprint: undefined keeps it, [] clears it. */
  touches?: readonly string[] | undefined;
};

function transaction<T>(db: Db, fn: () => T): T {
  db.prepare("BEGIN").run();
  try {
    const value = fn();
    db.prepare("COMMIT").run();
    return value;
  } catch (error) {
    try {
      db.prepare("ROLLBACK").run();
    } catch {
      /* best effort */
    }
    throw error;
  }
}

export function savePlan(db: Db, input: SavePlanInput): SaveOk | WriteError {
  const body = input.body.trim();
  if (!body) return { ok: false, error: "o corpo do plano está vazio" };
  if (!input.projectID) return { ok: false, error: "projectID é obrigatório" };
  if (!input.sessionID) return { ok: false, error: "sessionID é obrigatório" };

  const existing = input.id ? getPlan(db, input.id) : undefined;
  if (input.id && !existing) return { ok: false, error: `plano não encontrado: ${input.id}` };
  // A running plan's content is immutable: the user must pause it (status back
  // to active, which returns the session to the planner) before revising.
  // Progress and lifecycle use their own paths (setStep / setPlanStatus) and
  // never reach this guard, so marking steps and pausing stay free.
  if (existing && existing.status === "running") {
    return { ok: false, error: tn(input.locale ?? "en-us", "guard.running") };
  }

  const workItemID = input.workItemID === undefined ? (existing?.work_item_id ?? null) : input.workItemID;
  if (workItemID !== null) {
    if (!getWorkItem(db, workItemID)) return { ok: false, error: `work item não encontrado: ${workItemID}` };
    // An item is planned only after its dependencies are merged or dropped:
    // it builds on top of that work. A body edit keeps the link without
    // re-planning, so the gate runs only on an explicit workItemID.
    if (input.workItemID !== undefined && input.workItemID !== null) {
      const pending = pendingWorkItemDeps(db, workItemID);
      if (pending.length > 0) {
        return { ok: false, error: `depende de ${pending.map((dep) => dep.title).join(", ")}, que ainda não foi mergeado` };
      }
    }
    const linked = db.prepare("SELECT id FROM plans WHERE work_item_id = ?").get(workItemID) as
      | { id?: string }
      | undefined;
    if (linked?.id !== undefined && linked.id !== existing?.id) {
      return { ok: false, error: "este work item já tem um plano; edite o plano existente" };
    }
  }

  const isTemplate = body.split(/\r?\n/).some((line) => line.trim() === STEPS_PLACEHOLDER);
  const parsed =
    input.steps && input.steps.length > 0
      ? input.steps
          .map((step) => ({
            text: step.text.trim(),
            status: step.status ?? ("todo" as StepStatus),
          }))
          .filter((step) => step.text.length > 0)
      : isTemplate && existing
        ? existing.steps.map((step) => ({ text: step.text, status: step.status }))
        : parseSteps(body);
  // A body update without a step section must not erase the tracked steps.
  const effective =
    parsed.length === 0 && existing && !(input.steps && input.steps.length > 0)
      ? existing.steps.map((step) => ({ text: step.text, status: step.status }))
      : parsed;
  const steps = existing ? mergeSteps(existing.steps, effective) : effective;
  // A revision reports how the steps changed, so the agent trusts an in-place
  // edit instead of recreating the plan (ids are positional and can shift).
  const diff = existing ? diffSteps(existing.steps, steps) : undefined;
  // The stored body keeps a placeholder where the checklist was; `plans.get`
  // and the GUI reassemble it from plan_steps.
  const storedBody = buildTemplate(body, steps.length > 0 || isTemplate);
  const title = truncate(cleanStep(input.title?.trim() || existing?.title || extractTitle(body, "Plan")), 160);
  const status = input.status ?? deriveStatus(steps, existing?.status ?? "active");
  const now = nowTimestamp();
  const completedAt = status === "done" ? (existing?.completed_at ?? now) : null;
  const id = existing?.id ?? crypto.randomUUID();

  try {
    transaction(db, () => {
      if (existing) {
        // A caller that names another project re-stamps the plan: the RPC resolves
        // the session's current location on every save. A live run keeps its stamp,
        // because the engine resolves the repository from `project_directory`.
        const stamp = inActiveRun(db, "plan", id)
          ? { projectID: existing.project_id, projectDirectory: existing.project_directory }
          : { projectID: input.projectID, projectDirectory: input.projectDirectory };
        db.prepare(
          `UPDATE plans
           SET title = ?, body = ?, status = ?, updated_at = ?, completed_at = ?, message_id = ?,
               work_item_id = ?, project_id = ?, project_directory = ?
           WHERE id = ?`,
        ).run(
          title,
          storedBody,
          status,
          now,
          completedAt,
          input.messageID ?? existing.message_id,
          workItemID,
          stamp.projectID,
          stamp.projectDirectory,
          id,
        );
        db.prepare("DELETE FROM plan_steps WHERE plan_id = ?").run(id);
      } else {
        db.prepare(
          `INSERT INTO plans
             (id, project_id, project_directory, session_id, message_id, title, body, status,
              created_at, updated_at, completed_at, work_item_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.projectID,
          input.projectDirectory,
          input.sessionID,
          input.messageID ?? null,
          title,
          storedBody,
          status,
          now,
          now,
          completedAt,
          workItemID,
        );
      }

      const insert = db.prepare(
        `INSERT INTO plan_steps (plan_id, position, step_id, text, status)
         VALUES (?, ?, ?, ?, ?)`,
      );
      steps.forEach((step, index) => insert.run(id, index, `s${index + 1}`, step.text, step.status));
      // A plan marked done is done all the way down.
      if (status === "done") {
        db.prepare("UPDATE plan_steps SET status = 'done' WHERE plan_id = ?").run(id);
      }
      if (input.touches !== undefined) {
        db.prepare("DELETE FROM plan_touches WHERE plan_id = ?").run(id);
        for (const path of new Set(input.touches.map((entry) => entry.trim()).filter(Boolean))) {
          db.prepare("INSERT INTO plan_touches (plan_id, path) VALUES (?, ?)").run(id, path);
        }
      }
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  // A finished plan closes its work item; reopening it puts the item back.
  closeWorkItemForPlan(db, id);

  const plan = getPlan(db, id);
  if (!plan) return { ok: false, error: "plano gravado, mas não pôde ser lido de volta" };
  return { ok: true, plan, diff };
}

export type UpdatePlanInput = {
  id: string;
  title?: string | undefined;
  body?: string | undefined;
  status?: PlanStatus | undefined;
  locale?: NotificationLocale | undefined;
};

export function updatePlan(db: Db, input: UpdatePlanInput): SaveOk | WriteError {
  const existing = getPlan(db, input.id);
  if (!existing) return { ok: false, error: `plano não encontrado: ${input.id}` };
  // A status-only update is the lifecycle path: it bypasses savePlan (and the
  // running-plan content guard) so pausing a running plan back to active works.
  if (input.body === undefined && input.title === undefined) {
    if (input.status !== undefined) return setPlanStatus(db, existing.id, input.status);
    return { ok: true, plan: existing };
  }
  return savePlan(db, {
    id: existing.id,
    title: input.title ?? existing.title,
    body: input.body ?? existing.body,
    projectID: existing.project_id,
    projectDirectory: existing.project_directory,
    sessionID: existing.session_id,
    messageID: existing.message_id ?? undefined,
    status: input.status,
    locale: input.locale,
    // A title-only update must not lose steps when the stored body is already a
    // template (or has no checklist of its own).
    ...(input.body === undefined
      ? { steps: existing.steps.map((step) => ({ text: step.text, status: step.status })) }
      : {}),
  });
}

/**
 * Sets the plan's lifecycle status directly, without touching body or steps.
 * This is the lifecycle path — it is NOT subject to the running-plan content
 * guard: the executor marks `running`, the user pauses back to `active`, and
 * the planner archives. Status changes are always allowed.
 */
export function setPlanStatus(db: Db, id: string, status: PlanStatus): SaveOk | WriteError {
  const existing = getPlan(db, id);
  if (!existing) return { ok: false, error: `plano não encontrado: ${id}` };
  const now = nowTimestamp();
  const completedAt = status === "done" ? (existing.completed_at ?? now) : null;
  try {
    transaction(db, () => {
      db.prepare("UPDATE plans SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?").run(
        status,
        now,
        completedAt,
        id,
      );
      // A plan marked done is done all the way down.
      if (status === "done") {
        db.prepare("UPDATE plan_steps SET status = 'done' WHERE plan_id = ?").run(id);
      }
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  // The plan finishing closes/enqueues its work item; reopening puts it back.
  closeWorkItemForPlan(db, id);
  const plan = getPlan(db, id);
  if (!plan) return { ok: false, error: "status atualizado, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan };
}

export type SetStepInput = {
  id: string;
  stepID?: string | undefined;
  position?: number | undefined;
  /** Match a step by its text (normalized) — stable across reorders. */
  stepText?: string | undefined;
  status: StepStatus;
};

/**
 * Moves a plan to another session. Steps/status are untouched. When `stamp` is
 * given, the plan is re-stamped to the destination project — a directory can
 * carry two project entries (duplicate stamps), and the old stamp must not strand
 * the plan. A live run keeps its own stamp, because the engine resolves the
 * repository from `project_directory`.
 */
export function movePlan(
  db: Db,
  id: string,
  sessionID: string,
  stamp?: { projectID: string; projectDirectory: string } | undefined,
): SaveOk | WriteError {
  const plan = getPlan(db, id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${id}` };
  if (!sessionID) return { ok: false, error: "sessionID é obrigatório" };
  if (plan.session_id === sessionID) return { ok: true, plan };

  const restamp = stamp !== undefined && !inActiveRun(db, "plan", id);
  const now = nowTimestamp();
  try {
    if (restamp && stamp) {
      db.prepare(
        "UPDATE plans SET session_id = ?, updated_at = ?, project_id = ?, project_directory = ? WHERE id = ?",
      ).run(sessionID, now, stamp.projectID, stamp.projectDirectory, id);
    } else {
      db.prepare("UPDATE plans SET session_id = ?, updated_at = ? WHERE id = ?").run(sessionID, now, id);
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const updated = getPlan(db, id);
  if (!updated) return { ok: false, error: "plano movido, mas não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

/**
 * The session moved to another project, so the plans it owns follow it: the stamp
 * says where the session lives, not who wrote the plan. Plans a live run owns keep
 * their stamp. `session_id` does not change — only the directory. Returns the
 * re-stamped ids so the caller can emit a plan change for the panel.
 */
export function rehomePlansForSession(
  db: Db,
  sessionID: string,
  projectID: string,
  projectDirectory: string,
): string[] {
  if (!sessionID || !projectID || !projectDirectory) return [];

  const rows = db
    .prepare(
      `SELECT id FROM plans WHERE session_id = ? AND (project_id IS NOT ? OR project_directory IS NOT ?)`,
    )
    .all(sessionID, projectID, projectDirectory) as { id: string }[];
  if (rows.length === 0) return [];

  const now = nowTimestamp();
  const moved: string[] = [];
  transaction(db, () => {
    for (const row of rows) {
      if (inActiveRun(db, "plan", row.id)) continue;
      db.prepare("UPDATE plans SET project_id = ?, project_directory = ?, updated_at = ? WHERE id = ?").run(
        projectID,
        projectDirectory,
        now,
        row.id,
      );
      moved.push(row.id);
    }
  });
  return moved;
}

export function setStep(db: Db, input: SetStepInput): SaveOk | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  const stepText = input.stepText;
  const step = input.stepID
    ? plan.steps.find((item) => item.step_id === input.stepID)
    : input.position !== undefined
      ? plan.steps.find((item) => item.position === input.position)
      : stepText !== undefined
        ? plan.steps.find((item) => normalizeStepText(item.text) === normalizeStepText(stepText))
        : undefined;
  if (!step) return { ok: false, error: "passo não encontrado" };

  const now = nowTimestamp();
  const status = input.status;
  const steps = plan.steps.map((item) => {
    if (item.position === step.position) return { ...item, status };
    // A plan has at most one step in progress.
    if (status === "doing" && item.status === "doing") return { ...item, status: "todo" as StepStatus };
    return item;
  });
  const nextStatus = deriveStatus(steps, plan.status);
  const completedAt = nextStatus === "done" ? (plan.completed_at ?? now) : null;

  try {
    transaction(db, () => {
      if (status === "doing") {
        db.prepare(
          "UPDATE plan_steps SET status = 'todo' WHERE plan_id = ? AND status = 'doing' AND position <> ?",
        ).run(plan.id, step.position);
      }
      db.prepare("UPDATE plan_steps SET status = ? WHERE plan_id = ? AND position = ?").run(
        status,
        plan.id,
        step.position,
      );
      db.prepare("UPDATE plans SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?").run(
        nextStatus,
        now,
        completedAt,
        plan.id,
      );
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  // `deriveStatus` may have just finished the plan: the item follows.
  closeWorkItemForPlan(db, plan.id);

  const updated = getPlan(db, plan.id);
  if (!updated) return { ok: false, error: "passo atualizado, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

/* ------------------------------------------------------------------ */
/* Discussions (v16)                                                    */
/* ------------------------------------------------------------------ */

export type AddDiscussionInput = {
  /** The plan id the discussion belongs to. */
  id: string;
  text: string;
  /** Provenance: the session where the discussion arose. */
  sessionID: string;
  /** Provenance: the step it arose on, when known. */
  stepID?: string | undefined;
};

export type AddCommentInput = {
  /** The plan id the discussion belongs to. */
  id: string;
  discussionID: string;
  text: string;
  /** Provenance: the session the comment was posted from. */
  sessionID: string;
  /** Who wrote the comment. */
  role: CommentRole;
  /** Parent comment of the same thread; undefined = replying to the root. */
  replyTo?: string | undefined;
};

export type ResolveDiscussionInput = {
  /** The plan id. */
  id: string;
  discussionID: string;
  /** The closing comment — what was agreed, done or dropped. Mandatory. */
  comment: string;
  /** Provenance: the session the comment was posted from. */
  sessionID: string;
  /** Who posts the closing comment. */
  role: CommentRole;
  /** Parent comment of the same thread; undefined = replying to the root. */
  replyTo?: string | undefined;
};

export type ReopenDiscussionInput = {
  /** The plan id. */
  id: string;
  discussionID: string;
};

/** The plan's discussions, oldest first; `status` filters open/resolved. */
export function listDiscussions(db: Db, planID: string, status?: DiscussionStatus): DiscussionRow[] {
  const clauses = ["plan_id = ?"];
  const params: unknown[] = [planID];
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  const rows = db
    .prepare(
      `SELECT id, plan_id, text, status, session_id, step_id, created_at, resolved_at
       FROM plan_discussions WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
    )
    .all(...params) as DiscussionRow[];
  return attachComments(db, rows);
}

/**
 * Records an open discussion against a plan. It does not touch the body, steps
 * or the plan status: a discussion is a structured note that survives
 * compaction and agent switches. Returns the plan (with its discussions).
 */
export function addDiscussion(db: Db, input: AddDiscussionInput): SaveOk | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  const text = input.text.trim();
  if (!text) return { ok: false, error: "a discussão não pode ser vazia" };
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      db.prepare(
        `INSERT INTO plan_discussions (id, plan_id, text, status, session_id, step_id, created_at, resolved_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, NULL)`,
      ).run(crypto.randomUUID(), plan.id, text, input.sessionID, input.stepID ?? null, now);
      db.prepare("UPDATE plans SET updated_at = ? WHERE id = ?").run(now, plan.id);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const updated = getPlan(db, plan.id);
  if (!updated) return { ok: false, error: "discussão registrada, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

/** Whether a comment exists inside the given thread (reply_to never crosses threads). */
function findThreadComment(db: Db, discussionID: string, commentID: string): boolean {
  return (
    db
      .prepare("SELECT 1 AS ok FROM discussion_comments WHERE id = ? AND discussion_id = ?")
      .get(commentID, discussionID) !== undefined
  );
}

const insertComment = (
  db: Db,
  discussionID: string,
  role: CommentRole,
  sessionID: string,
  text: string,
  now: string,
  replyTo: string | null,
): void => {
  db.prepare(
    `INSERT INTO discussion_comments (id, discussion_id, role, session_id, text, created_at, reply_to)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(crypto.randomUUID(), discussionID, role, sessionID, text, now, replyTo);
};

/**
 * Posts a comment in an OPEN discussion thread (mid-thread): the thread grows
 * until `resolveDiscussion` posts the closing comment. Does not touch the plan
 * status. `replyTo` must be a comment of the same thread.
 */
export function addComment(db: Db, input: AddCommentInput): SaveOk | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  const discussion = db
    .prepare("SELECT id, status FROM plan_discussions WHERE id = ? AND plan_id = ?")
    .get(input.discussionID, plan.id) as { id?: string; status?: string } | undefined;
  if (!discussion) return { ok: false, error: `discussão não encontrada: ${input.discussionID}` };
  if (discussion.status === "resolved") {
    return { ok: false, error: "discussão resolvida; reabra-a no painel para comentar de novo" };
  }
  const text = input.text.trim();
  if (!text) return { ok: false, error: "o comentário não pode ser vazio" };
  if (input.replyTo && !findThreadComment(db, input.discussionID, input.replyTo)) {
    return { ok: false, error: `comentário de referência não encontrado no fio: ${input.replyTo}` };
  }
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      insertComment(db, input.discussionID, input.role, input.sessionID, text, now, input.replyTo ?? null);
      db.prepare("UPDATE plans SET updated_at = ? WHERE id = ?").run(now, plan.id);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const updated = getPlan(db, plan.id);
  if (!updated) return { ok: false, error: "comentário postado, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

/**
 * Resolves a discussion by POSTING THE CLOSING COMMENT: the comment IS the
 * outcome (what was agreed, done or dropped) — no typed outcome, the thread
 * carries it. Idempotent: re-resolving an already-resolved discussion UPDATES
 * the closing comment (the thread's last comment; mid-thread comments are
 * refused on resolved discussions, so the last one is always the closing).
 * Unknown discussion → error. `replyTo` must be a comment of the same thread.
 */
export function resolveDiscussion(db: Db, input: ResolveDiscussionInput): SaveOk | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  const discussion = db
    .prepare("SELECT id, status FROM plan_discussions WHERE id = ? AND plan_id = ?")
    .get(input.discussionID, plan.id) as { id?: string; status?: string } | undefined;
  if (!discussion) return { ok: false, error: `discussão não encontrada: ${input.discussionID}` };
  const comment = input.comment.trim();
  if (!comment) return { ok: false, error: "o comentário de fechamento não pode ser vazio" };
  if (input.replyTo && !findThreadComment(db, input.discussionID, input.replyTo)) {
    return { ok: false, error: `comentário de referência não encontrado no fio: ${input.replyTo}` };
  }
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      if (discussion.status === "resolved") {
        // Re-resolve updates the closing comment instead of appending a new one.
        const last = db
          .prepare(
            `SELECT id FROM discussion_comments WHERE discussion_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(input.discussionID) as { id?: string } | undefined;
        if (last) {
          db.prepare("UPDATE discussion_comments SET text = ?, reply_to = ? WHERE id = ?").run(
            comment,
            input.replyTo ?? null,
            last.id,
          );
        } else {
          // A resolved discussion without comments (legacy v16 rows): seed one.
          insertComment(db, input.discussionID, input.role, input.sessionID, comment, now, input.replyTo ?? null);
        }
      } else {
        insertComment(db, input.discussionID, input.role, input.sessionID, comment, now, input.replyTo ?? null);
        db.prepare("UPDATE plan_discussions SET status = 'resolved', resolved_at = ? WHERE id = ?").run(
          now,
          input.discussionID,
        );
      }
      db.prepare("UPDATE plans SET updated_at = ? WHERE id = ?").run(now, plan.id);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const updated = getPlan(db, plan.id);
  if (!updated) return { ok: false, error: "discussão atualizada, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

/**
 * Marks a discussion open again (the mirror of resolveDiscussion): status back
 * to `open`, resolved_at cleared. Idempotent: reopening an already-open
 * discussion is a no-op that returns the plan. Unknown discussion → error.
 */
export function reopenDiscussion(db: Db, input: ReopenDiscussionInput): SaveOk | WriteError {
  const plan = getPlan(db, input.id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${input.id}` };
  const existing = db
    .prepare("SELECT id, status FROM plan_discussions WHERE id = ? AND plan_id = ?")
    .get(input.discussionID, plan.id) as { id?: string; status?: string } | undefined;
  if (!existing) return { ok: false, error: `discussão não encontrada: ${input.discussionID}` };
  if (existing.status === "resolved") {
    const now = nowTimestamp();
    try {
      transaction(db, () => {
        db.prepare("UPDATE plan_discussions SET status = 'open', resolved_at = NULL WHERE id = ?").run(
          input.discussionID,
        );
        db.prepare("UPDATE plans SET updated_at = ? WHERE id = ?").run(now, plan.id);
      });
    } catch (error) {
      return { ok: false, error: reason(error) };
    }
  }
  const updated = getPlan(db, plan.id);
  if (!updated) return { ok: false, error: "discussão atualizada, mas o plano não pôde ser lido de volta" };
  return { ok: true, plan: updated };
}

export function deletePlan(db: Db, id: string): DeleteOk | WriteError {
  const plan = getPlan(db, id);
  if (!plan) return { ok: false, error: `plano não encontrado: ${id}` };
  try {
    transaction(db, () => {
      const discussionIds = db
        .prepare("SELECT id FROM plan_discussions WHERE plan_id = ?")
        .all(id) as Array<{ id: string }>;
      if (discussionIds.length > 0) {
        // Threads die with the plan: comments never cross threads, so one
        // statement clears them all.
        const placeholders = discussionIds.map(() => "?").join(",");
        db.prepare(
          `DELETE FROM discussion_comments WHERE discussion_id IN (${placeholders})`,
        ).run(...discussionIds.map((discussion) => discussion.id));
      }
      db.prepare("DELETE FROM plan_discussions WHERE plan_id = ?").run(id);
      db.prepare("DELETE FROM plan_steps WHERE plan_id = ?").run(id);
      db.prepare("DELETE FROM plan_touches WHERE plan_id = ?").run(id);
      db.prepare("DELETE FROM plans WHERE id = ?").run(id);
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, plan };
}

/* ------------------------------------------------------------------ */
/* Rendering / diagnostics                                             */
/* ------------------------------------------------------------------ */

export function planProgress(plan: Pick<Plan, "steps">): { done: number; doing: number; total: number } {
  return {
    done: plan.steps.filter((step) => step.status === "done").length,
    doing: plan.steps.filter((step) => step.status === "doing").length,
    total: plan.steps.length,
  };
}

export function renderPlanSummary(plan: Plan): string {
  const { done, doing, total } = planProgress(plan);
  const progress = doing > 0 ? `${done}/${total}, ${doing} doing` : `${done}/${total}`;
  const open = (plan.discussions ?? []).filter((discussion) => discussion.status === "open").length;
  const badge = open > 0 ? ` · ${open} discussão${open > 1 ? "ões" : ""} aberta${open > 1 ? "s" : ""}` : "";
  return `- [${plan.status}] ${plan.title} (${progress}) id=${plan.id} updated=${plan.updated_at}${badge}`;
}

/** Which discussions `renderPlanFull` (plans.get) shows. Default: open only. */
export type DiscussionFilter = "open" | "resolved" | "all";

export type RenderPlanFullOptions = {
  /** open (default) shows open threads + a closed-count mention; all shows every thread. */
  discussions?: DiscussionFilter;
  /** Locale for the discussion section; defaults to the plugin fallback (en-us). */
  locale?: NotificationLocale;
};

export function renderPlanFull(plan: Plan, opts?: RenderPlanFullOptions): string {
  const touches = plan.touches ?? [];
  const touchesLine =
    touches.length > 0
      ? `touches: ${touches.join(", ")}`
      : "touches: none (an empty footprint conflicts with everything and serializes)";
  const { done, doing, total } = planProgress(plan);
  const body = renderPlanBody(
    plan.body,
    plan.steps.map((step) => ({ id: step.step_id, text: step.text, status: step.status })),
  );
  const lines = [
    `# ${plan.title}`,
    `id: ${plan.id}`,
    `status: ${plan.status} (${done}/${total} passos${doing > 0 ? `, ${doing} em andamento` : ""})`,
    `project: ${plan.project_directory}`,
    `session: ${plan.session_id}`,
    `created: ${plan.created_at}`,
    `updated: ${plan.updated_at}`,
    touchesLine,
  ];
  if (plan.completed_at) lines.push(`completed: ${plan.completed_at}`);
  lines.push("", body);
  if (plan.steps.length > 0) {
    lines.push("", "Legenda: [x] done · [~] doing · [ ] todo");
  }
  // Threads reach the agent filtered by `discussions` (default: open only).
  // Closed threads collapse to a localized count mention pointing at
  // plans.get discussions='all' (user request 2026-12-30), so the default read
  // stays lean; 'all' restores the full record. The section copy is localized
  // (PT-BR + EN-US, EN-US fallback). Each shown comment mentions its parent by
  // an ~80-char excerpt so every line is self-contained. Open first, resolved
  // after — the outcome lives in the closing comment. The post-compaction tail
  // stays root-only (prefix cost).
  const filter = opts?.discussions ?? "open";
  const locale = opts?.locale ?? "en-us";
  const discussions = plan.discussions ?? [];
  const open = discussions.filter((discussion) => discussion.status === "open");
  const resolved = discussions.filter((discussion) => discussion.status === "resolved");
  const shown =
    filter === "all" ? [...open, ...resolved] : filter === "resolved" ? resolved : open;
  const hiddenResolved = filter === "open" ? resolved.length : 0;
  if (shown.length > 0 || hiddenResolved > 0) {
    lines.push("", tn(locale, "render.discussions"));
    for (const discussion of shown) {
      const where = discussion.step_id
        ? ` ${tn(locale, "render.discussion.step", discussion.step_id)}`
        : "";
      const state =
        discussion.status === "resolved"
          ? `${tn(locale, "render.discussion.resolved")} ${discussion.resolved_at ?? ""}`.trimEnd()
          : tn(locale, "render.discussion.open");
      lines.push(`- (${discussion.id})${where} ${state}`);
      lines.push(
        `    - ${tn(locale, "render.discussion.root")} · ${shortSession(discussion.session_id)} · ${discussion.created_at}: ${discussion.text}`,
      );
      for (const comment of discussion.comments ?? []) {
        // Every comment is self-contained: it mentions its parent (the root
        // when reply_to is null), so the agent can cite precisely even in
        // branched threads.
        const mention = ` [${tn(locale, "render.discussion.replies", mentionExcerpt(discussion, comment.reply_to))}]`;
        lines.push(
          `    - [${comment.role} · ${shortSession(comment.session_id)} · ${comment.created_at}]${mention} ${comment.text}`,
        );
      }
    }
    if (hiddenResolved > 0) {
      const key =
        hiddenResolved === 1 ? "render.discussion.closedCount.one" : "render.discussion.closedCount";
      lines.push(tn(locale, key, hiddenResolved));
    }
    if (open.length > 0 && filter !== "resolved") {
      lines.push(tn(locale, "render.discussion.resolveHint"));
    }
  }
  return lines.join("\n");
}

const MENTION_CHARS = 80;

/** Session ids are long; the render keeps a stable short prefix. */
function shortSession(sessionID: string): string {
  return sessionID.length > 12 ? sessionID.slice(0, 12) : sessionID;
}

/** The parent's text (root or comment) clipped to an ~80-char, single-line excerpt. */
function mentionExcerpt(discussion: DiscussionRow, replyTo: string | null | undefined): string {
  const parent =
    (discussion.comments ?? []).find((comment) => comment.id === replyTo)?.text ?? discussion.text;
  const oneLine = parent.replace(/\s+/g, " ").trim();
  return oneLine.length > MENTION_CHARS ? `${oneLine.slice(0, MENTION_CHARS)}…` : oneLine;
}

export type DoctorServer = {
  pid: number;
  hostname: string;
  appVersion?: string | undefined;
  dbPath: string;
};

export type DoctorInfo = {
  dbPath: string;
  version: number;
  plans: number;
  steps: number;
  driver: "sqlite";
  /** Which server process this is; lets `plans.doctor` show its identity. */
  server: DoctorServer;
};

export function doctorInfo(store: Store, appVersion?: string): DoctorInfo {
  const count = (sql: string): number => {
    const row = store.db.prepare(sql).get() as { c?: number } | undefined;
    return row?.c ?? 0;
  };
  return {
    dbPath: plansDbPath(),
    version: schemaVersion(store.db),
    plans: count("SELECT COUNT(*) AS c FROM plans"),
    steps: count("SELECT COUNT(*) AS c FROM plan_steps"),
    driver: "sqlite",
    server: {
      pid: process.pid,
      hostname: hostname(),
      ...(appVersion ? { appVersion } : {}),
      dbPath: plansDbPath(),
    },
  };
}

export function renderDoctor(info: DoctorInfo): string {
  return [
    "plans doctor",
    `  driver:  ${info.driver}`,
    `  db:      ${info.dbPath}`,
    `  version: ${info.version}`,
    `  plans:   ${info.plans}`,
    `  steps:   ${info.steps}`,
    `  server:  pid ${info.server.pid}@${info.server.hostname}`,
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* Work items — user products and containment (US-01)                  */
/* ------------------------------------------------------------------ */

export type WorkItemStatus = "backlog" | "ready" | "doing" | "blocked" | "done" | "dropped";
export type WorkOrigin = "user" | "agent";

export type ProductRow = {
  id: string;
  name: string;
  /** The overview: what the product is, for humans and for planning. */
  overview: string | null;
  /** Integration base for runs; null means the repo default branch. */
  base_branch: string | null;
  max_parallel: number;
  verify_command: string | null;
  created_at: string;
  updated_at: string;
};

export type ProductRepoRow = {
  id: string;
  product_id: string;
  directory: string;
  label: string;
  primary: boolean;
  position: number;
  created_at: string;
};

export type Product = ProductRow & { repos: ProductRepoRow[] };

export type WorkItemRow = {
  id: string;
  product_id: string;
  repo_id: string | null;
  parent_id: string | null;
  title: string;
  body: string;
  status: WorkItemStatus;
  rank: number;
  origin: WorkOrigin;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

export type WorkStoreError = { ok: false; error: string };

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Absolute path, no trailing slash (the root stays "/"). */
/** Absolute path, no trailing slash; the root stays "/", empty stays empty. */
export function normalizeWorkspaceDirectory(directory: string): string {
  const trimmed = directory.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || "/";
}

type RepoRow = {
  id: string;
  product_id: string;
  directory: string;
  label: string;
  is_primary: number;
  position: number;
  created_at: string;
};

function repoFrom(row: RepoRow): ProductRepoRow {
  return {
    id: row.id,
    product_id: row.product_id,
    directory: row.directory,
    label: row.label,
    primary: row.is_primary === 1,
    position: row.position,
    created_at: row.created_at,
  };
}

function reposFor(db: Db, productID: string): ProductRepoRow[] {
  const rows = db
    .prepare("SELECT * FROM product_repos WHERE product_id = ? ORDER BY position ASC, created_at ASC")
    .all(productID) as RepoRow[];
  return rows.map(repoFrom);
}

/** The product a repo already belongs to, if any. */
function repoOwner(db: Db, directory: string): string | undefined {
  const row = db.prepare("SELECT product_id FROM product_repos WHERE directory = ?").get(directory) as
    | { product_id?: string }
    | undefined;
  return row?.product_id;
}

export function getProduct(db: Db, id: string): Product | undefined {
  const row = db.prepare("SELECT * FROM products WHERE id = ?").get(id) as ProductRow | undefined;
  if (!row) return undefined;
  return { ...row, repos: reposFor(db, id) };
}

export function listProducts(db: Db): Product[] {
  const rows = db.prepare("SELECT * FROM products ORDER BY updated_at DESC, name ASC").all() as ProductRow[];
  return rows.map((row) => ({ ...row, repos: reposFor(db, row.id) }));
}

export type UpdateProductInput = {
  id: string;
  name?: string | undefined;
  overview?: string | null | undefined;
};

/** Renames and/or rewrites the overview; omitted fields are kept. */
export function updateProduct(db: Db, input: UpdateProductInput): ProductOk | WorkStoreError {
  const current = getProduct(db, input.id);
  if (!current) return { ok: false, error: `produto não encontrado: ${input.id}` };
  const name = input.name === undefined ? current.name : input.name.trim();
  if (!name) return { ok: false, error: "o nome do produto é obrigatório" };
  const overview = input.overview === undefined ? current.overview : input.overview?.trim() || null;

  try {
    db.prepare("UPDATE products SET name = ?, overview = ?, updated_at = ? WHERE id = ?").run(
      name,
      overview,
      nowTimestamp(),
      input.id,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const product = getProduct(db, input.id);
  if (!product) return { ok: false, error: "produto não encontrado após a atualização" };
  return { ok: true, product };
}

export type ProductRepoInput = {
  directory: string;
  label?: string | undefined;
};

export type CreateProductInput = {
  name: string;
  overview?: string | null | undefined;
  /** Repositories are optional: a new product can start empty. */
  repos?: readonly ProductRepoInput[] | undefined;
};

export type ProductOk = { ok: true; product: Product };
export type RepoOk = { ok: true; repo: ProductRepoRow };
export type Ok = { ok: true };

/**
 * A product is born with its repos: the first is `primary`, and a
 * directory can belong to one product only.
 */
export function createProduct(db: Db, input: CreateProductInput): ProductOk | WorkStoreError {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "o nome do produto é obrigatório" };
  const overview = input.overview?.trim() || null;

  const repos = (input.repos ?? []).map((repo) => {
    const directory = normalizeWorkspaceDirectory(repo.directory);
    if (!directory) return { directory: "", label: "" };
    return { directory, label: repo.label?.trim() || basename(directory) || directory };
  });
  for (const repo of repos) {
    if (!repo.directory) return { ok: false, error: "o diretório do repositório é obrigatório" };
  }
  const seen = new Set<string>();
  for (const repo of repos) {
    if (!isAbsolute(repo.directory)) {
      return { ok: false, error: `o repositório precisa de um caminho absoluto: ${repo.directory}` };
    }
    if (seen.has(repo.directory)) return { ok: false, error: `repositório duplicado: ${repo.directory}` };
    seen.add(repo.directory);
    if (repoOwner(db, repo.directory) !== undefined) {
      return { ok: false, error: `o repositório ${repo.directory} já pertence a outro produto` };
    }
  }

  const id = crypto.randomUUID();
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      db.prepare(
        "INSERT INTO products (id, name, overview, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id, name, overview, now, now);
      repos.forEach((repo, index) => {
        db.prepare(
          `INSERT INTO product_repos (id, product_id, directory, label, is_primary, position, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(crypto.randomUUID(), id, repo.directory, repo.label, index === 0 ? 1 : 0, index, now);
      });
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const product = getProduct(db, id);
  if (!product) return { ok: false, error: "produto não encontrado após a criação" };
  return { ok: true, product };
}

export function addProductRepo(db: Db, productID: string, input: ProductRepoInput): RepoOk | WorkStoreError {
  const product = getProduct(db, productID);
  if (!product) return { ok: false, error: `produto não encontrado: ${productID}` };
  const directory = normalizeWorkspaceDirectory(input.directory);
  if (!directory) return { ok: false, error: "o diretório do repositório é obrigatório" };
  if (!isAbsolute(directory)) {
    return { ok: false, error: `o repositório precisa de um caminho absoluto: ${directory}` };
  }
  const owner = repoOwner(db, directory);
  if (owner !== undefined) return { ok: false, error: `o repositório ${directory} já pertence a outro produto` };

  const id = crypto.randomUUID();
  const now = nowTimestamp();
  const label = input.label?.trim() || basename(directory) || directory;
  try {
    transaction(db, () => {
      db.prepare(
        `INSERT INTO product_repos (id, product_id, directory, label, is_primary, position, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      ).run(id, productID, directory, label, product.repos.length, now);
      db.prepare("UPDATE products SET updated_at = ? WHERE id = ?").run(now, productID);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const row = db.prepare("SELECT * FROM product_repos WHERE id = ?").get(id) as RepoRow | undefined;
  if (!row) return { ok: false, error: "repositório não encontrado após a criação" };
  return { ok: true, repo: repoFrom(row) };
}

export type RemoveLocationResult =
  | { ok: true }
  | { ok: false; error: string; needsConfirmation?: boolean; items?: number };

/**
 * Removes a repo. A repo with work items asks for confirmation; with
 * it, those items lose their repo (`repo_id = NULL`, falling back to
 * the primary when a plan starts) and the repo is removed.
 */
export function removeProductRepo(
  db: Db,
  productID: string,
  repoID: string,
  options: { confirm?: boolean } = {},
): RemoveLocationResult {
  const product = getProduct(db, productID);
  if (!product) return { ok: false, error: `produto não encontrado: ${productID}` };
  const repo = product.repos.find((item) => item.id === repoID);
  if (!repo) return { ok: false, error: "repositório não encontrado neste produto" };

  const counted = db.prepare("SELECT COUNT(*) AS c FROM work_items WHERE repo_id = ?").get(repoID) as
    | { c?: number }
    | undefined;
  const items = Number(counted?.c ?? 0);
  if (items > 0 && options.confirm !== true) {
    return {
      ok: false,
      error: `há ${items} work item(ns) neste repositório; confirme para removê-lo e deixá-los sem repositório`,
      needsConfirmation: true,
      items,
    };
  }

  const now = nowTimestamp();
  try {
    transaction(db, () => {
      if (items > 0) {
        db.prepare("UPDATE work_items SET repo_id = NULL, updated_at = ? WHERE repo_id = ?").run(
          now,
          repoID,
        );
      }
      db.prepare("DELETE FROM product_repos WHERE id = ?").run(repoID);
      if (repo.primary) {
        const next = product.repos.find((item) => item.id !== repoID);
        if (next) db.prepare("UPDATE product_repos SET is_primary = 1 WHERE id = ?").run(next.id);
      }
      db.prepare("UPDATE products SET updated_at = ? WHERE id = ?").run(now, productID);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export function setProductPrimary(db: Db, productID: string, repoID: string): Ok | WorkStoreError {
  const product = getProduct(db, productID);
  if (!product) return { ok: false, error: `produto não encontrado: ${productID}` };
  if (!product.repos.some((item) => item.id === repoID)) {
    return { ok: false, error: "repositório não encontrado neste produto" };
  }
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      db.prepare("UPDATE product_repos SET is_primary = 0 WHERE product_id = ?").run(productID);
      db.prepare("UPDATE product_repos SET is_primary = 1 WHERE id = ?").run(repoID);
      db.prepare("UPDATE products SET updated_at = ? WHERE id = ?").run(now, productID);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export type CreateWorkItemInput = {
  productID: string;
  repoID?: string | undefined;
  title: string;
  body?: string | undefined;
  origin?: WorkOrigin | undefined;
};

export type WorkItemOk = { ok: true; item: WorkItemRow };

function nextRank(db: Db, productID: string, status: WorkItemStatus): number {
  const row = db.prepare("SELECT COALESCE(MAX(rank), 0) AS r FROM work_items WHERE product_id = ? AND status = ?").get(
    productID,
    status,
  ) as { r?: number } | undefined;
  return (row?.r ?? 0) + 1;
}

/**
 * US-01 slice: the item belongs to a product and, optionally, to one of its
 * repos. Status/rank/parent/origin columns exist for the following USs;
 * here only the containment is enforced.
 */
export function createWorkItem(db: Db, input: CreateWorkItemInput): WorkItemOk | WorkStoreError {
  const title = input.title.trim();
  if (!title) return { ok: false, error: "o título do work item é obrigatório" };
  if (!input.productID) return { ok: false, error: "productID é obrigatório" };
  const product = db.prepare("SELECT id FROM products WHERE id = ?").get(input.productID) as
    | { id?: string }
    | undefined;
  if (!product?.id) return { ok: false, error: `produto não encontrado: ${input.productID}` };
  if (input.repoID) {
    const repo = db.prepare("SELECT product_id FROM product_repos WHERE id = ?").get(input.repoID) as
      | { product_id?: string }
      | undefined;
    if (!repo?.product_id) return { ok: false, error: "repositório não encontrado" };
    if (repo.product_id !== input.productID) {
      return { ok: false, error: "o repositório não pertence a este produto" };
    }
  }

  const id = crypto.randomUUID();
  const now = nowTimestamp();
  const status: WorkItemStatus = "backlog";
  try {
    db.prepare(
      `INSERT INTO work_items
         (id, product_id, repo_id, parent_id, title, body, status, rank, origin, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      input.productID,
      input.repoID ?? null,
      title,
      input.body?.trim() ?? "",
      status,
      nextRank(db, input.productID, status),
      input.origin ?? "user",
      now,
      now,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const item = getWorkItem(db, id);
  if (!item) return { ok: false, error: "item não encontrado após a criação" };
  return { ok: true, item };
}

export type DepEdgeRow = { itemID: string; blocksID: string; kind: string; reason: string | null };

/** Every dependency edge inside a product, with its kind and reason. */
export function depEdges(db: Db, productID: string): DepEdgeRow[] {
  return (
    db
      .prepare(
        `SELECT d.item_id AS itemID, d.blocks_id AS blocksID, d.kind AS kind, d.reason AS reason
           FROM work_item_deps d
           JOIN work_items w ON w.id = d.item_id
          WHERE w.product_id = ?`,
      )
      .all(productID) as DepEdgeRow[]
  ).map((row) => ({ itemID: row.itemID, blocksID: row.blocksID, kind: row.kind, reason: row.reason }));
}

export function getWorkItem(db: Db, id: string): WorkItemRow | undefined {
  return db.prepare("SELECT * FROM work_items WHERE id = ?").get(id) as WorkItemRow | undefined;
}

export type MoveWorkItemInput = {
  id: string;
  direction: "up" | "down";
};

/**
 * Moves the item one place inside its status and renumbers the group 1..N.
 * At the edges it is a no-op; the caller decides whether to disable the action.
 */
export type WorkItemDepInput = {
  /** The item that waits. */
  itemID: string;
  /** The item it depends on. */
  blocksID: string;
};

export type WorkItemDeps = {
  /** Items this one depends on. */
  blockedBy: WorkItemRow[];
  /** Items that depend on this one. */
  blocks: WorkItemRow[];
};

/** Whether `from` depends on `target`, directly or transitively. */
function dependsOn(db: Db, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const rows = db.prepare("SELECT blocks_id FROM work_item_deps WHERE item_id = ?").all(current) as {
      blocks_id: string;
    }[];
    for (const row of rows) stack.push(row.blocks_id);
  }
  return false;
}

/** A depends on B. Same product only; cycles are rejected; duplicates are no-ops. */
export function addWorkItemDep(db: Db, input: WorkItemDepInput): Ok | WorkStoreError {
  if (input.itemID === input.blocksID) {
    return { ok: false, error: "um work item não pode depender de si mesmo" };
  }
  const item = getWorkItem(db, input.itemID);
  if (!item) return { ok: false, error: `work item não encontrado: ${input.itemID}` };
  const blocker = getWorkItem(db, input.blocksID);
  if (!blocker) return { ok: false, error: `work item não encontrado: ${input.blocksID}` };
  if (item.product_id !== blocker.product_id) {
    return { ok: false, error: "os itens precisam pertencer ao mesmo produto" };
  }

  const exists = db
    .prepare("SELECT 1 AS one FROM work_item_deps WHERE item_id = ? AND blocks_id = ?")
    .get(input.itemID, input.blocksID) as { one?: number } | undefined;
  if (exists) return { ok: true };

  if (dependsOn(db, input.blocksID, input.itemID)) {
    return { ok: false, error: `dependência circular: ${blocker.title} já depende de ${item.title}` };
  }

  try {
    db.prepare(
      "INSERT INTO work_item_deps (item_id, blocks_id, kind, reason, created_at) VALUES (?, ?, 'explicit', NULL, ?)",
    ).run(input.itemID, input.blocksID, nowTimestamp());
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export function removeWorkItemDep(db: Db, input: WorkItemDepInput): Ok | WorkStoreError {
  try {
    db.prepare("DELETE FROM work_item_deps WHERE item_id = ? AND blocks_id = ?").run(
      input.itemID,
      input.blocksID,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export type SetWorkItemParentInput = {
  id: string;
  /** null clears the parent. */
  parentID?: string | null | undefined;
};

export function workItemChildren(db: Db, parentID: string): WorkItemRow[] {
  return db
    .prepare("SELECT * FROM work_items WHERE parent_id = ? ORDER BY rank ASC, created_at ASC")
    .all(parentID) as WorkItemRow[];
}

/**
 * Groups an item under a root parent. One level only: the parent cannot have a
 * parent and the item cannot have children. Dropping/closing the parent does
 * not touch the children.
 */
export function setWorkItemParent(db: Db, input: SetWorkItemParentInput): WorkItemOk | WorkStoreError {
  const current = getWorkItem(db, input.id);
  if (!current) return { ok: false, error: `work item não encontrado: ${input.id}` };
  const parentID = input.parentID ?? null;

  if (parentID !== null) {
    if (parentID === input.id) return { ok: false, error: "um work item não pode ser pai de si mesmo" };
    const parent = getWorkItem(db, parentID);
    if (!parent) return { ok: false, error: `work item não encontrado: ${parentID}` };
    if (parent.product_id !== current.product_id) {
      return { ok: false, error: "os itens precisam pertencer ao mesmo produto" };
    }
    if (parent.parent_id) {
      return { ok: false, error: "profundidade máxima de 1: o pai escolhido já é filho de outro item" };
    }
    const child = db
      .prepare("SELECT 1 AS one FROM work_items WHERE parent_id = ? LIMIT 1")
      .get(input.id) as { one?: number } | undefined;
    if (child) return { ok: false, error: "um item com filhos não pode ter pai" };
  }

  const now = nowTimestamp();
  try {
    db.prepare("UPDATE work_items SET parent_id = ?, updated_at = ? WHERE id = ?").run(parentID, now, input.id);
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: "item não encontrado após a mudança de pai" };
  return { ok: true, item };
}

/** Whether a run (or its merge queue) still references the item. */
function workItemInRun(db: Db, id: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS one FROM run_items WHERE work_item_id = ? UNION ALL SELECT 1 AS one FROM merge_queue WHERE work_item_id = ? LIMIT 1",
    )
    .get(id, id);
  return row !== undefined;
}

/**
 * Deletes a need. Dependencies go with it, its children become roots, and the
 * linked plan is kept (unlinked). Items referenced by a run are refused so the
 * run history stays consistent.
 */
export function deleteWorkItem(db: Db, id: string): Ok | WorkStoreError {
  const item = getWorkItem(db, id);
  if (!item) return { ok: false, error: `work item não encontrado: ${id}` };
  if (workItemInRun(db, id)) {
    return { ok: false, error: "o item faz parte de um run; cancele ou limpe a run antes de excluí-lo" };
  }
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      db.prepare("DELETE FROM work_item_deps WHERE item_id = ? OR blocks_id = ?").run(id, id);
      db.prepare("UPDATE work_items SET parent_id = NULL, updated_at = ? WHERE parent_id = ?").run(now, id);
      db.prepare("UPDATE plans SET work_item_id = NULL WHERE work_item_id = ?").run(id);
      db.prepare("DELETE FROM work_items WHERE id = ?").run(id);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/**
 * Deletes a product and everything it owns: items, dependencies,
 * repositories and the run history. Plans are kept, unlinked. An active run
 * blocks the deletion (cancel it first).
 */
export function deleteProduct(db: Db, id: string): Ok | WorkStoreError {
  const product = getProduct(db, id);
  if (!product) return { ok: false, error: `produto não encontrado: ${id}` };
  const active = db
    .prepare("SELECT 1 AS one FROM runs WHERE product_id = ? AND status IN ('running', 'interrupted') LIMIT 1")
    .get(id);
  if (active) return { ok: false, error: "o produto tem um run ativo; cancele a run antes de excluí-lo" };

  try {
    transaction(db, () => {
      db.prepare(
        "UPDATE plans SET work_item_id = NULL WHERE work_item_id IN (SELECT id FROM work_items WHERE product_id = ?)",
      ).run(id);
      db.prepare(
        "DELETE FROM work_item_deps WHERE item_id IN (SELECT id FROM work_items WHERE product_id = ?) OR blocks_id IN (SELECT id FROM work_items WHERE product_id = ?)",
      ).run(id, id);
      db.prepare("DELETE FROM merge_queue WHERE run_id IN (SELECT id FROM runs WHERE product_id = ?)").run(id);
      db.prepare("DELETE FROM run_items WHERE run_id IN (SELECT id FROM runs WHERE product_id = ?)").run(id);
      db.prepare("DELETE FROM runs WHERE product_id = ?").run(id);
      db.prepare("DELETE FROM work_items WHERE product_id = ?").run(id);
      db.prepare("DELETE FROM product_repos WHERE product_id = ?").run(id);
      db.prepare("DELETE FROM products WHERE id = ?").run(id);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export function workItemDeps(db: Db, itemID: string): WorkItemDeps {
  const blockedBy = db
    .prepare(
      "SELECT w.* FROM work_item_deps d JOIN work_items w ON w.id = d.blocks_id WHERE d.item_id = ? ORDER BY w.title ASC",
    )
    .all(itemID) as WorkItemRow[];
  const blocks = db
    .prepare(
      "SELECT w.* FROM work_item_deps d JOIN work_items w ON w.id = d.item_id WHERE d.blocks_id = ? ORDER BY w.title ASC",
    )
    .all(itemID) as WorkItemRow[];
  return { blockedBy, blocks };
}

/**
 * Dependencies that still gate an item: not done and not dropped. The item
 * builds on top of that work, so it cannot be planned before they are merged.
 */
export function pendingWorkItemDeps(db: Db, itemID: string): WorkItemRow[] {
  return workItemDeps(db, itemID).blockedBy.filter(
    (dep) => dep.status !== "done" && dep.status !== "dropped",
  );
}

/** Every card of a product with its blockers, for the planner's overview. */
export function productMap(db: Db, productID: string): WorkMapEntry[] {
  return sortWorkItems(listWorkItems(db, productID)).map((item) => ({
    id: item.id,
    title: item.title,
    status: item.status,
    blockedBy: workItemDeps(db, item.id).blockedBy.map((dep) => ({
      title: dep.title,
      status: dep.status,
    })),
  }));
}

export function moveWorkItem(db: Db, input: MoveWorkItemInput): WorkItemOk | WorkStoreError {
  const current = getWorkItem(db, input.id);
  if (!current) return { ok: false, error: `work item não encontrado: ${input.id}` };

  const siblings = listWorkItems(db, current.product_id).filter((item) => item.status === current.status);
  const index = siblings.findIndex((item) => item.id === current.id);
  if (index < 0) return { ok: false, error: "work item não encontrado na lista" };

  const target = input.direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= siblings.length) return { ok: true, item: current };

  const reordered = [...siblings];
  const moved = reordered.splice(index, 1)[0];
  if (!moved) return { ok: false, error: "work item não encontrado na lista" };
  reordered.splice(target, 0, moved);

  const now = nowTimestamp();
  try {
    transaction(db, () => {
      reordered.forEach((item, position) => {
        db.prepare("UPDATE work_items SET rank = ?, updated_at = ? WHERE id = ?").run(position + 1, now, item.id);
      });
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: "item não encontrado após a reordenação" };
  return { ok: true, item };
}

export function setWorkItemRepo(
  db: Db,
  input: { id: string; repoID: string },
): WorkItemOk | WorkStoreError {
  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: `work item não encontrado: ${input.id}` };
  const repo = db.prepare("SELECT id, product_id FROM product_repos WHERE id = ?").get(input.repoID) as
    | { id?: string; product_id?: string }
    | undefined;
  if (!repo?.id) return { ok: false, error: "repositório não encontrado" };
  if (repo.product_id !== item.product_id) {
    return { ok: false, error: "o repositório não pertence a este produto" };
  }
  try {
    db.prepare("UPDATE work_items SET repo_id = ?, updated_at = ? WHERE id = ?").run(
      input.repoID,
      nowTimestamp(),
      input.id,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const updated = getWorkItem(db, input.id);
  if (!updated) return { ok: false, error: "item não encontrado após trocar o repositório" };
  return { ok: true, item: updated };
}

export type EnsureRepoResult =
  | { ok: true; repo: ProductRepoRow; created: boolean }
  | WorkStoreError;

/** Reuses the repository when the product already has it, creates otherwise. */
export function ensureProductRepo(
  db: Db,
  productID: string,
  directory: string,
): EnsureRepoResult {
  const product = getProduct(db, productID);
  if (!product) return { ok: false, error: `produto não encontrado: ${productID}` };
  const normalized = normalizeWorkspaceDirectory(directory);
  if (!normalized) return { ok: false, error: "o diretório do repositório é obrigatório" };
  if (!isAbsolute(normalized)) {
    return { ok: false, error: `o repositório precisa de um caminho absoluto: ${normalized}` };
  }

  const existing = product.repos.find((repo) => normalizeWorkspaceDirectory(repo.directory) === normalized);
  if (existing) return { ok: true, repo: existing, created: false };

  const owner = repoOwner(db, normalized);
  if (owner !== undefined && owner !== productID) {
    return { ok: false, error: `o repositório ${normalized} já pertence a outro produto` };
  }

  const added = addProductRepo(db, productID, { directory: normalized });
  if (!added.ok) return added;
  return { ok: true, repo: added.repo, created: true };
}

export type PlaceWorkItemInput = {
  id: string;
  status: WorkItemStatus;
  /** Zero-based index inside the destination status. */
  position: number;
};

/**
 * Drops an item into another column at an exact index: the GUI board and the
 * accessible "move to" menu both land here. Transitions are validated like
 * `setWorkItemStatus`, and the destination group is renumbered 1..N.
 */
export function placeWorkItem(db: Db, input: PlaceWorkItemInput): WorkItemOk | WorkStoreError {
  const current = getWorkItem(db, input.id);
  if (!current) return { ok: false, error: `work item não encontrado: ${input.id}` };

  if (input.status !== current.status) {
    const allowed = WORK_ITEM_TRANSITIONS[current.status] ?? [];
    if (!allowed.includes(input.status)) {
      return { ok: false, error: `transição inválida: ${current.status} -> ${input.status}` };
    }
  }

  const siblings = listWorkItems(db, current.product_id).filter(
    (item) => item.status === input.status && item.id !== current.id,
  );
  const position = Math.max(0, Math.min(Math.trunc(input.position), siblings.length));
  const reordered = [...siblings];
  reordered.splice(position, 0, current);

  const now = nowTimestamp();
  const closedAt =
    input.status === "done" || input.status === "dropped" ? current.closed_at ?? now : null;

  try {
    transaction(db, () => {
      reordered.forEach((item, index) => {
        if (item.id === current.id) {
          db.prepare(
            "UPDATE work_items SET status = ?, rank = ?, updated_at = ?, closed_at = ? WHERE id = ?",
          ).run(input.status, index + 1, now, closedAt, item.id);
          return;
        }
        db.prepare("UPDATE work_items SET rank = ?, updated_at = ? WHERE id = ?").run(
          index + 1,
          now,
          item.id,
        );
      });
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: "item não encontrado após a movimentação" };
  return { ok: true, item };
}

export type SetWorkItemStatusInput = {
  id: string;
  status: WorkItemStatus;
};

/**
 * Moves the item through the allowed status graph. `done`/`dropped` close it;
 * any other status clears `closed_at`. Same status is a no-op.
 */
export function setWorkItemStatus(db: Db, input: SetWorkItemStatusInput): WorkItemOk | WorkStoreError {
  const current = getWorkItem(db, input.id);
  if (!current) return { ok: false, error: `work item não encontrado: ${input.id}` };
  if (current.status === input.status) return { ok: true, item: current };

  const allowed = WORK_ITEM_TRANSITIONS[current.status] ?? [];
  if (!allowed.includes(input.status)) {
    return { ok: false, error: `transição inválida: ${current.status} -> ${input.status}` };
  }

  const now = nowTimestamp();
  const closedAt = input.status === "done" || input.status === "dropped" ? now : null;
  // Land at the end of the destination section so the position is predictable.
  const rank = nextRank(db, current.product_id, input.status);
  try {
    db.prepare("UPDATE work_items SET status = ?, rank = ?, updated_at = ?, closed_at = ? WHERE id = ?").run(
      input.status,
      rank,
      now,
      closedAt,
      input.id,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: "item não encontrado após a mudança de status" };
  return { ok: true, item };
}

export type UpdateWorkItemInput = {
  id: string;
  title?: string | undefined;
  body?: string | undefined;
};

/** Edits the need (title/body). Status, rank, parent and deps have their own USs. */
export function updateWorkItem(db: Db, input: UpdateWorkItemInput): WorkItemOk | WorkStoreError {
  const current = getWorkItem(db, input.id);
  if (!current) return { ok: false, error: `work item não encontrado: ${input.id}` };
  const title = input.title === undefined ? current.title : input.title.trim();
  if (!title) return { ok: false, error: "o título do work item é obrigatório" };
  const body = input.body === undefined ? current.body : input.body;

  const now = nowTimestamp();
  try {
    db.prepare("UPDATE work_items SET title = ?, body = ?, updated_at = ? WHERE id = ?").run(
      title,
      body,
      now,
      input.id,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  const item = getWorkItem(db, input.id);
  if (!item) return { ok: false, error: "item não encontrado após a atualização" };
  return { ok: true, item };
}

export function listWorkItems(db: Db, productID: string): WorkItemRow[] {
  return db
    .prepare("SELECT * FROM work_items WHERE product_id = ? ORDER BY status ASC, rank ASC, created_at ASC")
    .all(productID) as WorkItemRow[];
}

/** Every item, for the global surface; the caller groups by product. */
export function listWorkItemsAll(db: Db): WorkItemRow[] {
  return db.prepare("SELECT * FROM work_items ORDER BY created_at ASC, rank ASC").all() as WorkItemRow[];
}

export type ProductResolution = {
  product: Product;
  repo: ProductRepoRow;
  match: "exact" | "ancestor";
};

/** `directory` is inside `ancestor` at a path boundary, never a name prefix. */
export function isInsideWorkspace(directory: string, ancestor: string): boolean {
  if (ancestor === "/") return directory !== "/";
  return directory.startsWith(`${ancestor}/`);
}

/**
 * The user product a session directory belongs to: an exact repo match,
 * else the deepest ancestor (nested products resolve by specificity), else
 * undefined ("no product").
 */
export function resolveProduct(db: Db, directory: string): ProductResolution | undefined {
  const target = normalizeWorkspaceDirectory(directory);
  if (!target) return undefined;

  const rows = db.prepare("SELECT * FROM product_repos").all() as RepoRow[];
  let exact: RepoRow | undefined;
  let ancestor: { row: RepoRow; depth: number } | undefined;
  for (const row of rows) {
    const repo = normalizeWorkspaceDirectory(row.directory);
    if (repo === target) {
      exact = row;
      break;
    }
    if (!isInsideWorkspace(target, repo)) continue;
    if (ancestor === undefined || repo.length > ancestor.depth) {
      ancestor = { row, depth: repo.length };
    }
  }

  const chosen = exact ?? ancestor?.row;
  if (!chosen) return undefined;
  const product = getProduct(db, chosen.product_id);
  if (!product) return undefined;
  return { product, repo: repoFrom(chosen), match: exact ? "exact" : "ancestor" };
}

/** A readable product name for an auto-created container. */
export function productNameForDirectory(directory: string): string {
  return basename(normalizeWorkspaceDirectory(directory)) || "Workspace";
}

export type EnsureProductResult =
  | { ok: true; product: Product; repo: ProductRepoRow; created: boolean }
  | WorkStoreError;

/**
 * The product for a session repo, created on first use. A subdirectory of
 * an existing repo reuses that product; the creation is idempotent and
 * the UNIQUE(directory) index is the final guard against two writers.
 */
export function ensureProductForDirectory(db: Db, input: string): EnsureProductResult {
  const directory = normalizeWorkspaceDirectory(input);
  if (!directory) return { ok: false, error: "o diretório do repositório é obrigatório" };
  if (!isAbsolute(directory)) {
    return { ok: false, error: `o repositório precisa de um caminho absoluto: ${directory}` };
  }

  const resolved = resolveProduct(db, directory);
  if (resolved) {
    return { ok: true, product: resolved.product, repo: resolved.repo, created: false };
  }

  const created = createProduct(db, {
    name: productNameForDirectory(directory),
    repos: [{ directory }],
  });
  if (created.ok) {
    const repo = created.product.repos[0];
    if (!repo) return { ok: false, error: "repositório não encontrado após a criação" };
    return { ok: true, product: created.product, repo, created: true };
  }

  // Another writer may have won the race between the resolve and the insert.
  const raced = resolveProduct(db, directory);
  if (raced) {
    return { ok: true, product: raced.product, repo: raced.repo, created: false };
  }
  return created;
}


/* ------------------------------------------------------------------ */
/* Product runs (F4)                                                   */
/* ------------------------------------------------------------------ */

export type RunStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";
export type RunItemStatus = "queued" | "running" | "merging" | "merged" | "failed" | "skipped";
export type MergeStatus = "queued" | "merging" | "merged" | "failed";

export type RunRow = {
  id: string;
  product_id: string;
  base_ref: string;
  /** The repository the run operates on; null on runs older than schema v9. */
  repo: string | null;
  status: RunStatus;
  max_parallel: number;
  merge_session_id: string | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
};

export type RunItemRow = {
  run_id: string;
  work_item_id: string;
  status: RunItemStatus;
  plan_id: string | null;
  branch: string | null;
  worktree: string | null;
  session_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  merged_sha: string | null;
  error: string | null;
};

export type MergeEntryRow = {
  id: string;
  /** Null on manual executions: the entry exists without a run. */
  run_id: string | null;
  product_id: string | null;
  repo: string | null;
  work_item_id: string;
  status: MergeStatus;
  enqueued_at: string;
  claimed_at: string | null;
  finished_at: string | null;
  error: string | null;
};

export type RunOk = { ok: true; run: RunRow };
export type RunItemOk = { ok: true; item: RunItemRow };

const RUN_TERMINAL = new Set<RunStatus>(["done", "failed", "cancelled"]);
/** Statuses where the item is finished, merged or not. */
const RUN_ITEM_DONE = new Set<RunItemStatus>(["merged", "failed", "skipped"]);

function clampParallel(value: number | undefined, fallback: number): number {
  const next = value ?? fallback;
  if (!Number.isFinite(next)) return fallback;
  return Math.max(1, Math.min(8, Math.trunc(next)));
}

export function getRun(db: Db, id: string): RunRow | undefined {
  return db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
}

export function listRuns(db: Db, productID: string, limit = 20): RunRow[] {
  return db
    .prepare("SELECT * FROM runs WHERE product_id = ? ORDER BY started_at DESC LIMIT ?")
    .all(productID, limit) as RunRow[];
}

/** The run that blocks a new one: running or interrupted, one per product. */
export function activeRun(db: Db, productID: string): RunRow | undefined {
  return db
    .prepare("SELECT * FROM runs WHERE product_id = ? AND status IN ('running', 'interrupted')")
    .get(productID) as RunRow | undefined;
}

/* ------------------------------------------------------------------ */
/* Executions — who is working on a repository right now               */
/* ------------------------------------------------------------------ */

export type ExecutionMode = "solo" | "worktree";

export type ExecutionRow = {
  id: string;
  repo: string;
  work_item_id: string | null;
  plan_id: string | null;
  session_id: string | null;
  mode: ExecutionMode;
  branch: string | null;
  worktree: string | null;
  started_at: string;
  finished_at: string | null;
};

export type StartExecutionInput = {
  repo: string;
  workItemID?: string | null;
  planID?: string | null;
  sessionID?: string | null;
  mode: ExecutionMode;
  branch: string;
  worktree?: string | null;
};

export type ExecutionOk = { ok: true; execution: ExecutionRow };

/** A row left open by a crashed app must not block solo executions forever. */
export const EXECUTION_STALE_HOURS = 12;

function executionCutoff(hours = EXECUTION_STALE_HOURS): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

export function getExecution(db: Db, id: string): ExecutionRow | undefined {
  return db.prepare("SELECT * FROM executions WHERE id = ?").get(id) as ExecutionRow | undefined;
}

export function startExecution(db: Db, input: StartExecutionInput): ExecutionOk | WriteError {
  const repo = input.repo.trim();
  if (!repo) return { ok: false, error: "o repositório da execução é obrigatório" };
  if (!input.branch.trim()) return { ok: false, error: "a branch da execução é obrigatória" };
  const id = crypto.randomUUID();
  try {
    db.prepare(
      `INSERT INTO executions (id, repo, work_item_id, plan_id, session_id, mode, branch, worktree, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      repo,
      input.workItemID ?? null,
      input.planID ?? null,
      input.sessionID ?? null,
      input.mode,
      input.branch.trim(),
      input.worktree ?? null,
      nowTimestamp(),
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const execution = getExecution(db, id);
  if (!execution) return { ok: false, error: "execução não encontrada após a criação" };
  return { ok: true, execution };
}

export function finishExecution(db: Db, id: string): Ok | WriteError {
  const execution = getExecution(db, id);
  if (!execution) return { ok: false, error: `execução não encontrada: ${id}` };
  if (execution.finished_at) return { ok: true };
  try {
    db.prepare("UPDATE executions SET finished_at = ? WHERE id = ?").run(nowTimestamp(), id);
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/** In-flight executions in a repository, ignoring rows older than the cutoff. */
export function activeExecutions(db: Db, repo: string, exceptID?: string): ExecutionRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM executions WHERE repo = ? AND finished_at IS NULL AND started_at >= ? ORDER BY started_at",
    )
    .all(repo.trim(), executionCutoff()) as ExecutionRow[];
  return exceptID ? rows.filter((row) => row.id !== exceptID) : rows;
}

/** Plans with an execution row still open, ignoring rows left by a crash. */
export function openPlanExecutions(db: Db, hours = EXECUTION_STALE_HOURS): string[] {
  const rows = db
    .prepare(
      "SELECT DISTINCT plan_id FROM executions WHERE finished_at IS NULL AND plan_id IS NOT NULL AND started_at >= ?",
    )
    .all(executionCutoff(hours)) as { plan_id: string }[];
  return rows.map((row) => row.plan_id);
}

/** Closes every open execution of a plan; idempotent. */
export function finishPlanExecutions(db: Db, planID: string): number {  const rows = db
    .prepare("SELECT id FROM executions WHERE plan_id = ? AND finished_at IS NULL")
    .all(planID) as { id: string }[];
  for (const row of rows) {
    db.prepare("UPDATE executions SET finished_at = ? WHERE id = ?").run(nowTimestamp(), row.id);
  }
  return rows.length;
}

/** Closes the rows a dead process left open; returns how many were closed. */
export function staleExecutions(db: Db, hours = EXECUTION_STALE_HOURS): number {
  const cutoff = executionCutoff(hours);
  const rows = db
    .prepare("SELECT id FROM executions WHERE finished_at IS NULL AND started_at < ?")
    .all(cutoff) as { id: string }[];
  for (const row of rows) {
    db.prepare("UPDATE executions SET finished_at = ? WHERE id = ?").run(nowTimestamp(), row.id);
  }
  return rows.length;
}

export type CreateRunInput = {
  productID: string;
  baseRef: string;
  maxParallel?: number | undefined;
  /** Resolved by the preflight from the items' plans; omitted by old callers. */
  repo?: string | undefined;
};

export function createRun(db: Db, input: CreateRunInput): RunOk | WorkStoreError {
  const baseRef = input.baseRef.trim();
  if (!baseRef) return { ok: false, error: "base_ref é obrigatório para executar o produto" };
  const product = db.prepare("SELECT max_parallel FROM products WHERE id = ?").get(input.productID) as
    | { max_parallel?: number }
    | undefined;
  if (!product) return { ok: false, error: `produto não encontrado: ${input.productID}` };
  if (activeRun(db, input.productID)) {
    return { ok: false, error: "já existe um run ativo neste produto; cancele ou aguarde o término" };
  }

  const id = crypto.randomUUID();
  try {
    db.prepare(
      `INSERT INTO runs (id, product_id, base_ref, repo, status, max_parallel, merge_session_id, started_at, finished_at, error)
       VALUES (?, ?, ?, ?, 'running', ?, NULL, ?, NULL, NULL)`,
    ).run(
      id,
      input.productID,
      baseRef,
      input.repo?.trim() || null,
      clampParallel(input.maxParallel, product.max_parallel ?? 2),
      nowTimestamp(),
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const run = getRun(db, id);
  if (!run) return { ok: false, error: "run não encontrado após a criação" };
  return { ok: true, run };
}

export type SetRunStatusInput = {
  id: string;
  status: RunStatus;
  error?: string | null | undefined;
};

/**
 * Moves the run through running -> (done | failed | cancelled | interrupted)
 * and lets an interrupted run resume. A terminal run never changes again.
 */
export function setRunStatus(db: Db, input: SetRunStatusInput): RunOk | WorkStoreError {
  const current = getRun(db, input.id);
  if (!current) return { ok: false, error: `run não encontrado: ${input.id}` };
  if (RUN_TERMINAL.has(current.status)) {
    return { ok: false, error: `run já terminou: ${current.status}` };
  }
  const allowed = current.status === "running" ? ["done", "failed", "cancelled", "interrupted"] : ["running", "cancelled", "failed"];
  if (!allowed.includes(input.status)) {
    return { ok: false, error: `transição de run inválida: ${current.status} -> ${input.status}` };
  }

  const now = nowTimestamp();
  const finishedAt = RUN_TERMINAL.has(input.status) ? now : null;
  const error = input.error === undefined ? current.error : input.error;
  try {
    db.prepare("UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?").run(
      input.status,
      finishedAt,
      error,
      input.id,
    );
  } catch (cause) {
    return { ok: false, error: reason(cause) };
  }
  const run = getRun(db, input.id);
  if (!run) return { ok: false, error: "run não encontrado após a mudança de status" };
  return { ok: true, run };
}

export function setRunMergeSession(db: Db, id: string, sessionID: string | null): RunOk | WorkStoreError {
  const current = getRun(db, id);
  if (!current) return { ok: false, error: `run não encontrado: ${id}` };
  try {
    db.prepare("UPDATE runs SET merge_session_id = ? WHERE id = ?").run(sessionID, id);
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const run = getRun(db, id);
  if (!run) return { ok: false, error: "run não encontrado após vincular a sessão de merge" };
  return { ok: true, run };
}

/** The merge session of a repository's manual executions, if one exists. */
export function getMergeSessionRepo(db: Db, repo: string): string | undefined {
  const row = db.prepare("SELECT session_id FROM merge_sessions WHERE repo = ?").get(repo.trim()) as
    | { session_id?: string }
    | undefined;
  return row?.session_id;
}

export function setMergeSessionRepo(db: Db, repo: string, sessionID: string): Ok | WorkStoreError {
  try {
    db.prepare(
      "INSERT INTO merge_sessions (repo, session_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at",
    ).run(repo.trim(), sessionID, nowTimestamp());
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/** Repositories with a manual merge still in the queue (boot recovery). */
export function listManualMergeRepos(db: Db): string[] {
  const rows = db
    .prepare(
      "SELECT DISTINCT repo FROM merge_queue WHERE run_id IS NULL AND status IN ('queued', 'merging') AND repo IS NOT NULL",
    )
    .all() as { repo?: string }[];
  return rows.map((row) => row.repo ?? "").filter((repo) => repo.length > 0);
}

export type CreateRunItemInput = {
  runID: string;
  workItemID: string;
  planID?: string | undefined;
  branch?: string | undefined;
  worktree?: string | undefined;
};

export function getRunItem(db: Db, runID: string, workItemID: string): RunItemRow | undefined {
  return db
    .prepare("SELECT * FROM run_items WHERE run_id = ? AND work_item_id = ?")
    .get(runID, workItemID) as RunItemRow | undefined;
}

export function listRunItems(db: Db, runID: string): RunItemRow[] {
  return db
    .prepare("SELECT * FROM run_items WHERE run_id = ? ORDER BY work_item_id")
    .all(runID) as RunItemRow[];
}

export function createRunItem(db: Db, input: CreateRunItemInput): RunItemOk | WorkStoreError {
  if (!getRun(db, input.runID)) return { ok: false, error: `run não encontrado: ${input.runID}` };
  if (getRunItem(db, input.runID, input.workItemID)) {
    return { ok: false, error: `o item já está neste run: ${input.workItemID}` };
  }
  try {
    db.prepare(
      `INSERT INTO run_items (run_id, work_item_id, status, plan_id, branch, worktree, session_id, started_at, finished_at, merged_sha, error)
       VALUES (?, ?, 'queued', ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
    ).run(
      input.runID,
      input.workItemID,
      input.planID ?? null,
      input.branch ?? null,
      input.worktree ?? null,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const item = getRunItem(db, input.runID, input.workItemID);
  if (!item) return { ok: false, error: "item do run não encontrado após a criação" };
  return { ok: true, item };
}

export type SetRunItemStatusInput = {
  runID: string;
  workItemID: string;
  status: RunItemStatus;
  planID?: string | undefined;
  branch?: string | undefined;
  worktree?: string | undefined;
  sessionID?: string | undefined;
  mergedSha?: string | undefined;
  error?: string | null | undefined;
};

/**
 * Patches an item in place. Queuing starts the clock when it leaves `queued`;
 * a finished status stamps `finished_at` once.
 */
export function setRunItemStatus(db: Db, input: SetRunItemStatusInput): RunItemOk | WorkStoreError {
  const current = getRunItem(db, input.runID, input.workItemID);
  if (!current) return { ok: false, error: `item do run não encontrado: ${input.workItemID}` };
  const now = nowTimestamp();
  const startedAt = current.started_at ?? (input.status !== "queued" ? now : null);
  const finishedAt = RUN_ITEM_DONE.has(input.status) ? current.finished_at ?? now : null;
  try {
    db.prepare(
      `UPDATE run_items
          SET status = ?, plan_id = ?, branch = ?, worktree = ?, session_id = ?,
              started_at = ?, finished_at = ?, merged_sha = ?, error = ?
        WHERE run_id = ? AND work_item_id = ?`,
    ).run(
      input.status,
      input.planID ?? current.plan_id,
      input.branch ?? current.branch,
      input.worktree ?? current.worktree,
      input.sessionID ?? current.session_id,
      startedAt,
      finishedAt,
      input.mergedSha ?? current.merged_sha,
      input.error === undefined ? current.error : input.error,
      input.runID,
      input.workItemID,
    );
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const item = getRunItem(db, input.runID, input.workItemID);
  if (!item) return { ok: false, error: "item do run não encontrado após a atualização" };
  return { ok: true, item };
}

export function getMergeEntry(db: Db, id: string): MergeEntryRow | undefined {
  return db.prepare("SELECT * FROM merge_queue WHERE id = ?").get(id) as MergeEntryRow | undefined;
}

export function listMergeQueue(db: Db, runID: string): MergeEntryRow[] {
  // rowid is insertion order; two enqueues can share the timestamp, so it is
  // what makes the queue FIFO for real.
  return db
    .prepare("SELECT * FROM merge_queue WHERE run_id = ? ORDER BY enqueued_at ASC, rowid ASC")
    .all(runID) as MergeEntryRow[];
}

/** Enqueues an item; enqueuing twice is a no-op. */
export function enqueueMerge(db: Db, input: { runID: string; workItemID: string }): Ok | WorkStoreError {
  if (!getRun(db, input.runID)) return { ok: false, error: `run não encontrado: ${input.runID}` };
  try {
    db.prepare(
      `INSERT OR IGNORE INTO merge_queue (id, run_id, work_item_id, status, enqueued_at, claimed_at, finished_at, error)
       VALUES (?, ?, ?, 'queued', ?, NULL, NULL, NULL)`,
    ).run(crypto.randomUUID(), input.runID, input.workItemID, nowTimestamp());
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export type ClaimMergeResult = { ok: true; entry: MergeEntryRow | null } | WorkStoreError;

/**
 * Claims the next queued item, FIFO. Only one `merging` per run: while one is
 * in flight the claim returns null rather than blocking.
 */
/**
 * Enqueues a manual execution's merge. There is no run, so the entry carries
 * the product and the repository instead; one pending entry per item.
 */
export function enqueueManualMerge(
  db: Db,
  input: { productID: string; repo: string; workItemID: string },
): Ok | WorkStoreError {
  const repo = input.repo.trim();
  if (!repo) return { ok: false, error: "o repositório da entrada é obrigatório" };
  const pending = db
    .prepare("SELECT 1 AS one FROM merge_queue WHERE work_item_id = ? AND status IN ('queued', 'merging') LIMIT 1")
    .get(input.workItemID);
  if (pending) return { ok: true };
  try {
    db.prepare(
      `INSERT INTO merge_queue (id, run_id, product_id, repo, work_item_id, status, enqueued_at, claimed_at, finished_at, error)
       VALUES (?, NULL, ?, ?, ?, 'queued', ?, NULL, NULL, NULL)`,
    ).run(crypto.randomUUID(), input.productID, repo, input.workItemID, nowTimestamp());
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/** Claims the oldest queued manual entry of a repository; one merge at a time. */
export function claimNextManualMerge(db: Db, repo: string): ClaimMergeResult {
  const target = repo.trim();
  if (!target) return { ok: true, entry: null };
  const busy = db
    .prepare("SELECT id FROM merge_queue WHERE repo = ? AND run_id IS NULL AND status = 'merging' LIMIT 1")
    .get(target);
  if (busy) return { ok: true, entry: null };

  const next = db
    .prepare(
      "SELECT * FROM merge_queue WHERE repo = ? AND run_id IS NULL AND status = 'queued' ORDER BY enqueued_at ASC, rowid ASC LIMIT 1",
    )
    .get(target) as MergeEntryRow | undefined;
  if (!next) return { ok: true, entry: null };

  const claimedAt = nowTimestamp();
  try {
    transaction(db, () => {
      const changed = db
        .prepare("UPDATE merge_queue SET status = 'merging', claimed_at = ? WHERE id = ? AND status = 'queued'")
        .run(claimedAt, next.id);
      if (!changed || changed.changes === 0) throw new Error("a fila mudou durante o claim; tente de novo");
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const entry = db.prepare("SELECT * FROM merge_queue WHERE id = ?").get(next.id) as MergeEntryRow | undefined;
  if (!entry) return { ok: false, error: "entrada da fila não encontrada após o claim" };
  return { ok: true, entry };
}

export function claimNextMerge(db: Db, runID: string): ClaimMergeResult {
  const busy = db
    .prepare("SELECT id FROM merge_queue WHERE run_id = ? AND status = 'merging' LIMIT 1")
    .get(runID);
  if (busy) return { ok: true, entry: null };

  const next = db
    .prepare(
      "SELECT * FROM merge_queue WHERE run_id = ? AND status = 'queued' ORDER BY enqueued_at ASC, rowid ASC LIMIT 1",
    )
    .get(runID) as MergeEntryRow | undefined;
  if (!next) return { ok: true, entry: null };

  const claimedAt = nowTimestamp();
  try {
    transaction(db, () => {
      const changed = db
        .prepare("UPDATE merge_queue SET status = 'merging', claimed_at = ? WHERE id = ? AND status = 'queued'")
        .run(claimedAt, next.id);
      if (!changed || changed.changes === 0) throw new Error("a fila mudou durante o claim; tente de novo");
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const entry = db.prepare("SELECT * FROM merge_queue WHERE id = ?").get(next.id) as MergeEntryRow | undefined;
  if (!entry) return { ok: false, error: "entrada da fila não encontrada após o claim" };
  return { ok: true, entry };
}

export type FinishMergeInput = {
  id: string;
  status: "merged" | "failed";
  mergedSha?: string | undefined;
  error?: string | null | undefined;
};

export function finishMerge(db: Db, input: FinishMergeInput): Ok | WorkStoreError {
  const current = db.prepare("SELECT * FROM merge_queue WHERE id = ?").get(input.id) as MergeEntryRow | undefined;
  if (!current) return { ok: false, error: `entrada da fila não encontrada: ${input.id}` };
  if (current.status !== "merging") {
    return { ok: false, error: `a entrada não está em merging: ${current.status}` };
  }
  try {
    db.prepare(
      "UPDATE merge_queue SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = 'merging'",
    ).run(input.status, nowTimestamp(), input.error ?? null, input.id);
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

/** A failed merge stops the queue: nothing else is claimed for this run. */
export function stopMergeQueue(db: Db, runID: string, error: string): number {
  const rows = db
    .prepare("SELECT id FROM merge_queue WHERE run_id = ? AND status = 'queued'")
    .all(runID) as { id: string }[];
  if (rows.length === 0) return 0;
  const now = nowTimestamp();
  try {
    transaction(db, () => {
      db.prepare(
        "UPDATE merge_queue SET status = 'failed', finished_at = ?, error = ? WHERE run_id = ? AND status = 'queued'",
      ).run(now, error, runID);
    });
  } catch {
    return 0;
  }
  return rows.length;
}

/* ------------------------------------------------------------------ */
/* Footprint and run settings                                          */
/* ------------------------------------------------------------------ */

export function planTouches(db: Db, planID: string): string[] {
  return (
    db.prepare("SELECT path FROM plan_touches WHERE plan_id = ? ORDER BY path ASC").all(planID) as {
      path: string;
    }[]
  ).map((row) => row.path);
}

/** Replaces the plan's footprint in one transaction. */
export function setPlanTouches(db: Db, planID: string, paths: readonly string[]): Ok | WorkStoreError {
  const clean = [...new Set(paths.map((path) => path.trim()).filter(Boolean))];
  try {
    transaction(db, () => {
      db.prepare("DELETE FROM plan_touches WHERE plan_id = ?").run(planID);
      for (const path of clean) {
        db.prepare("INSERT INTO plan_touches (plan_id, path) VALUES (?, ?)").run(planID, path);
      }
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  return { ok: true };
}

export type ProductRunSettings = {
  baseBranch?: string | null | undefined;
  maxParallel?: number | undefined;
  verifyCommand?: string | null | undefined;
};

export function setProductRunSettings(
  db: Db,
  productID: string,
  input: ProductRunSettings,
): ProductOk | WorkStoreError {
  const product = getProduct(db, productID);
  if (!product) return { ok: false, error: `produto não encontrado: ${productID}` };
  const baseBranch = input.baseBranch === undefined ? product.base_branch : input.baseBranch?.trim() || null;
  const maxParallel =
    input.maxParallel === undefined ? product.max_parallel : clampParallel(input.maxParallel, product.max_parallel);
  const verifyCommand =
    input.verifyCommand === undefined ? product.verify_command : input.verifyCommand?.trim() || null;
  try {
    db.prepare(
      "UPDATE products SET base_branch = ?, max_parallel = ?, verify_command = ?, updated_at = ? WHERE id = ?",
    ).run(baseBranch, maxParallel, verifyCommand, nowTimestamp(), productID);
  } catch (error) {
    return { ok: false, error: reason(error) };
  }
  const updated = getProduct(db, productID);
  if (!updated) return { ok: false, error: "produto não encontrado após atualizar as configurações" };
  return { ok: true, product: updated };
}


export type RecomputeImplicitResult =
  | { ok: true; added: number; edges: { itemID: string; blocksID: string }[] }
  | WorkStoreError;

/**
 * Rebuilds the implicit dependencies of a product from the current plans'
 * footprints. Only items that can run (ready/doing/blocked) with a plan take
 * part; an unknown footprint conflicts with everything. Explicit edges are
 * never touched and already order the pairs they connect.
 */
export function recomputeImplicitDeps(db: Db, productID: string): RecomputeImplicitResult {
  if (!getProduct(db, productID)) return { ok: false, error: `produto não encontrado: ${productID}` };

  const entries: FootprintItem[] = [];
  for (const item of listWorkItems(db, productID)) {
    if (item.status !== "ready" && item.status !== "doing" && item.status !== "blocked") continue;
    const plan = getPlanByWorkItem(db, item.id);
    if (!plan) continue;
    entries.push({
      id: item.id,
      rank: item.rank,
      createdAt: item.created_at,
      touches: plan.touches ?? planTouches(db, plan.id),
    });
  }

  const explicit = (
    db
      .prepare(
        `SELECT d.item_id, d.blocks_id
           FROM work_item_deps d
           JOIN work_items w ON w.id = d.item_id
          WHERE w.product_id = ? AND d.kind <> 'implicit'`,
      )
      .all(productID) as { item_id: string; blocks_id: string }[]
  ).map((row) => ({ itemID: row.item_id, blocksID: row.blocks_id }));

  const edges = computeImplicitDeps(entries, explicit);
  try {
    transaction(db, () => {
      db.prepare(
        "DELETE FROM work_item_deps WHERE kind = 'implicit' AND item_id IN (SELECT id FROM work_items WHERE product_id = ?)",
      ).run(productID);
      const insert = db.prepare(
        `INSERT OR IGNORE INTO work_item_deps (item_id, blocks_id, kind, reason, created_at)
         VALUES (?, ?, 'implicit', ?, ?)`,
      );
      const now = nowTimestamp();
      for (const edge of edges) insert.run(edge.itemID, edge.blocksID, edge.reason, now);
    });
  } catch (error) {
    return { ok: false, error: reason(error) };
  }

  return { ok: true, added: edges.length, edges: edges.map((edge) => ({ itemID: edge.itemID, blocksID: edge.blocksID })) };
}

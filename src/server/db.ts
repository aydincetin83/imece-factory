// Yerel durum: SQLite (node:sqlite, yerel bağımlılık yok). GitHub Issues gerçek kaynaktır; burası iş akışının durumudur.
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { dataDir } from "./config.ts";

// İlk açılışta ~/.ai-factory henüz yoktur; modül yüklenirken (config okunmadan önce) oluşturulur.
mkdirSync(dataDir, { recursive: true });
export const db = new DatabaseSync(process.env.AI_FACTORY_DB ?? path.join(dataDir, "factory.db"));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS project_settings (
  project_id TEXT PRIMARY KEY,
  overrides TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 2,
  labels TEXT NOT NULL DEFAULT '[]',
  issue_state TEXT NOT NULL DEFAULT 'open',
  status TEXT NOT NULL DEFAULT 'queued',   -- queued | running | waiting | blocked | paused | done | cancelled | human (needs-human: ajan almaz)
  stage TEXT NOT NULL DEFAULT 'queued',
  attempt INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  worktree TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  implementer TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  resume_at TEXT,                          -- paused iken: bu saatten sonra zamanlayıcı kendiliğinden sürdürür (boş: elle)
  merge_sha TEXT,                          -- ana daldaki merge commit'i
  live_at TEXT,                            -- bu commit'in canlıda görüldüğü an (boş: yayın bekliyor)
  ship_scope TEXT,                         -- işin değiştirdiği yer: server | app | both | none (boş: henüz bakılmadı, sunucu sayılır)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(project_id, issue_number)
);
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  stage TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  agent TEXT,
  status TEXT NOT NULL DEFAULT 'running',  -- running | passed | failed | interrupted
  summary TEXT NOT NULL DEFAULT '',
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  stage_run_id INTEGER,
  agent TEXT,
  kind TEXT NOT NULL,    -- log | tool | text | stage | status | error | system
  message TEXT NOT NULL,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,          -- decision | attention | repro
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected | answered | superseded | auto
  answer TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  previous_sha TEXT,                       -- yayından önce canlıda olan
  status TEXT NOT NULL DEFAULT 'running',  -- running | done | failed
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
`);
// Eski veritabanları: sonradan eklenen sütunlar.
const columns = new Set((db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name));
for (const c of ["resume_at", "merge_sha", "live_at", "ship_scope"]) if (!columns.has(c)) db.exec(`ALTER TABLE tasks ADD COLUMN ${c} TEXT`);

export type TaskRow = {
  id: number; project_id: string; issue_number: number; title: string; body: string; url: string;
  priority: number; labels: string; issue_state: string; status: string; stage: string; attempt: number;
  branch: string | null; worktree: string | null; pr_number: number | null; pr_url: string | null;
  implementer: string | null; cost_usd: number; note: string; resume_at: string | null;
  merge_sha: string | null; live_at: string | null; ship_scope: string | null; created_at: string; updated_at: string;
};
export type ReleaseRow = {
  id: number; project_id: string; sha: string; previous_sha: string | null; status: string; note: string; created_at: string; finished_at: string | null;
};
export type ApprovalRow = {
  id: number; task_id: number; kind: string; title: string; detail: string; status: string;
  answer: string | null; created_at: string; resolved_at: string | null;
};

export const now = () => new Date().toISOString();

export function getTask(id: number): TaskRow {
  const t = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
  if (!t) throw new Error(`iş yok: ${id}`);
  return t;
}

export function updateTask(id: number, patch: Partial<Omit<TaskRow, "id">>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const sql = `UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
  db.prepare(sql).run(...(keys.map((k) => (patch as Record<string, unknown>)[k]) as never[]), now(), id);
}

export function getOverrides(projectId: string): Record<string, unknown> {
  const r = db.prepare("SELECT overrides FROM project_settings WHERE project_id = ?").get(projectId) as { overrides: string } | undefined;
  return r ? JSON.parse(r.overrides) : {};
}

export function setOverrides(projectId: string, o: Record<string, unknown>) {
  db.prepare("INSERT INTO project_settings(project_id, overrides) VALUES(?, ?) ON CONFLICT(project_id) DO UPDATE SET overrides = excluded.overrides")
    .run(projectId, JSON.stringify(o));
}

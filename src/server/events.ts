// Olay yolu: her olay DB'ye yazılır ve ekrana SSE ile canlı gider.
import { EventEmitter } from "node:events";
import { db } from "./db.ts";

export const bus = new EventEmitter();
bus.setMaxListeners(100);

export type FactoryEvent = {
  id?: number; task_id: number | null; stage_run_id?: number | null; agent?: string | null;
  kind: "log" | "tool" | "text" | "stage" | "status" | "error" | "system" | "approval";
  message: string; ts?: string;
};

const MAX = 4000;

export function emit(e: FactoryEvent) {
  const clean = redact(e.message);
  const message = clean.length > MAX ? clean.slice(0, MAX) + " …(kısaltıldı)" : clean;
  const r = db.prepare("INSERT INTO events(task_id, stage_run_id, agent, kind, message) VALUES(?, ?, ?, ?, ?)")
    .run(e.task_id, e.stage_run_id ?? null, e.agent ?? null, e.kind, message);
  bus.emit("event", { ...e, message, id: Number(r.lastInsertRowid), ts: new Date().toISOString() });
}

/** Görünüm değişti (iş/onay/ajan durumu): ekran listeyi yeniden çeker. */
export function changed(what: "tasks" | "approvals" | "agents" | "projects" | "releases") {
  bus.emit("changed", what);
}

/** Sırları loga/ekrana sızdırmamak için bilinen değerleri maskeler. */
const secrets = new Set<string>();
export function registerSecret(v: string) { if (v && v.length >= 6) secrets.add(v); }
export function redact(s: string) {
  let out = s;
  for (const v of secrets) out = out.split(v).join("•••");
  return out;
}

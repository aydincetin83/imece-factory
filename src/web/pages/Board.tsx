import { useState } from "react";
import { api, closeHuman, progress, statusText, topicLabels, type Task } from "../api.ts";
import type { Store } from "../main.tsx";

const COLUMNS: Array<{ id: string; label: string; stages: string[] }> = [
  { id: "human", label: "Sizde", stages: [] },
  { id: "queue", label: "Kuyruk", stages: ["queued"] },
  { id: "analyze", label: "Analiz", stages: ["analyze", "decision"] },
  { id: "build", label: "Test yazımı · Geliştirme", stages: ["testWrite", "implement"] },
  { id: "verify", label: "Test · Review · Güvenlik", stages: ["test", "review", "security", "docs"] },
  { id: "pr", label: "PR", stages: ["pr", "prReview", "merge"] },
  { id: "ship", label: "Canlıya çıkış", stages: [] },
  { id: "done", label: "Bitti", stages: ["done"] },
];

export function Board({ s }: { s: Store }) {
  const [project, setProject] = useState("all");
  const [showCancelled, setShowCancelled] = useState(false);
  const [picked, setPicked] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem("etiketler") ?? "[]") as string[]; } catch { return []; } });
  const inScope = s.tasks.filter((t) => (project === "all" || t.project_id === project) && (showCancelled || t.status !== "cancelled"));
  const labels = topicLabels(inScope), active = picked.filter((l) => labels.includes(l));
  const pick = (next: string[]) => { setPicked(next); localStorage.setItem("etiketler", JSON.stringify(next)); };
  const tasks = active.length ? inScope.filter((t) => active.some((l) => t.labels.includes(l))) : inScope;
  const busyBy = new Map<number, string[]>();
  for (const a of s.agents) for (const b of a.busy) busyBy.set(b.taskId, [...(busyBy.get(b.taskId) ?? []), a.label]);

  return (
    <div>
      <div className="toolbar">
        <select value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="all">Tüm projeler</option>
          {s.projects.map((p) => <option key={p.id} value={p.id}>{p.cfg?.name ?? p.id}</option>)}
        </select>
        <label className="check"><input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} /> İptalleri göster</label>
        {s.projects.filter((p) => p.cfg && (project === "all" || p.id === project)).map((p) => (
          <label key={p.id} className="check" title="Aynı anda en fazla kaç iş çalışsın">
            {s.projects.length > 1 ? `${p.cfg!.name}: aynı anda` : "Aynı anda"}
            <select aria-label="Aynı anda çalışacak iş sayısı" value={p.cfg!.concurrency} onChange={async (e) => {
              const concurrency = Number(e.target.value);
              await api.put(`/api/projects/${p.id}/settings`, { concurrency }).then(() => s.toast(`Aynı anda en fazla ${concurrency} iş`)).catch((er) => s.toast(er.message, true));
            }}>{[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n}</option>)}</select>
            iş <span className="muted">({s.tasks.filter((t) => t.project_id === p.id && t.running).length} çalışıyor)</span>
          </label>
        ))}
        <span className="muted">Son eşitleme: {s.meta?.lastSync ? new Date(s.meta.lastSync).toLocaleTimeString("tr-TR") : "—"}</span>
      </div>
      {labels.length > 0 && <div className="toolbar labels" role="group" aria-label="Etiket filtresi">
        <button className={active.length ? "ghost" : "on"} aria-pressed={!active.length} onClick={() => pick([])}>Hepsi</button>
        {labels.map((l) => <button key={l} className={active.includes(l) ? "on" : "ghost"} aria-pressed={active.includes(l)} onClick={() => pick(active.includes(l) ? active.filter((x) => x !== l) : [...active, l])}>
          {l} <span className="muted">{inScope.filter((t) => t.labels.includes(l) && t.status !== "done").length}</span>
        </button>)}
      </div>}
      {s.projects.length === 0 && <div className="empty">Henüz bağlı proje yok. <button onClick={() => s.openTab("settings")}>Proje ekle</button></div>}
      <div className="board">
        {COLUMNS.map((col) => {
          const list = tasks.filter((t) => t.status === "human" ? col.id === "human" : col.id === "ship" ? t.release === "waiting" : col.id === "done" ? t.stage === "done" && t.release !== "waiting" : col.stages.includes(t.stage) || (col.id === "queue" && t.status === "cancelled" && t.stage === "queued"));
          return (
            <section key={col.id} className="col">
              <h3>{col.label} <span className="count">{list.length}</span></h3>
              {col.id === "ship" && s.releases.filter((r) => (project === "all" || r.projectId === project) && (r.last?.status === "running" || r.card?.ready || r.card?.problem)).map((r) => (
                <button key={r.projectId} className={r.card?.problem ? "ghost ship-link" : "go ship-link"} onClick={() => s.openTab("approvals")}>
                  {r.last?.status === "running" ? "Yayınlanıyor…" : r.card?.problem ? "Yayın engeli var" : "🚀 Canlıya al"} · {r.name}
                </button>
              ))}
              {list.map((t) => <Card key={t.id} t={t} s={s} busy={busyBy.get(t.id)} />)}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Card({ t, s, busy }: { t: Task; s: Store; busy?: string[] }) {
  const act = async (e: React.MouseEvent, what: "start" | "stop" | "cancel") => {
    e.stopPropagation();
    if (what === "cancel" && !confirm(`#${t.issue_number} iptal edilsin mi?`)) return;
    await api.post<{ started?: boolean }>(`/api/tasks/${t.id}/${what}`).then((r) => s.toast(what === "cancel" ? "İptal edildi" : what === "stop" ? "Durduruldu" : r.started ? "Başlatıldı" : "Sıraya alındı; yer açılınca başlayacak")).catch((er) => s.toast(er.message, true));
  };
  const items = t.status === "human" ? progress(t.body) : null;
  const close = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await closeHuman(t).then((ok) => ok && s.toast("Kapatıldı")).catch((er) => s.toast(er.message, true));
  };
  return (
    <article className={`card st-${t.status}`} onClick={() => s.openTask(t.id)}>
      <div className="card-top">
        <span className={`prio p${t.priority}`}>P{t.priority}</span>
        <span className="muted">{t.project_id} #{t.issue_number}</span>
        <span className={`st st-${t.status}`}>{statusText(t)}</span>
      </div>
      <div className="card-title">{t.title}</div>
      {topicLabels([t]).length > 0 && <div className="card-labels">{topicLabels([t]).map((l) => <span key={l}>{l}</span>)}</div>}
      {t.waitsFor.length > 0 && <div className="card-wait">Önce {t.waitsFor.map((n) => `#${n}`).join(", ")} bitmeli</div>}
      <div className="card-meta">
        <span>{t.status === "human" ? (items ? `${items.done}/${items.total} madde` : "Ajan almaz") : t.release === "waiting" ? "Merge edildi" : t.stageLabel}</span>
        {t.attempt > 0 && <span title="Geliştirmeye dönüş sayısı">↩ {t.attempt}</span>}
        {t.cost_usd > 0 && <span>${t.cost_usd.toFixed(2)}</span>}
        {t.pr_number && <a href={t.pr_url ?? "#"} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>PR #{t.pr_number}</a>}
      </div>
      {busy && <div className="card-agent"><span className="pulse" /> {busy.join(", ")}</div>}
      {t.note && t.status !== "running" && <div className="card-note">{t.note.slice(0, 160)}</div>}
      <div className="card-actions">
        {t.status === "human" && <button onClick={close}>Bitti, kapat</button>}
        {["queued", "paused", "cancelled"].includes(t.status) && !t.running && !t.waitsFor.length && <button onClick={(e) => act(e, "start")}>{t.status === "queued" ? "Başlat" : t.resume_at ? "Şimdi sürdür" : "Devam"}</button>}
        {(t.status === "running" || (t.status === "paused" && t.resume_at)) && <button className="ghost" onClick={(e) => act(e, "stop")}>Durdur</button>}
        {!["done", "cancelled", "human"].includes(t.status) && <button className="ghost" onClick={(e) => act(e, "cancel")}>İptal</button>}
      </div>
    </article>
  );
}

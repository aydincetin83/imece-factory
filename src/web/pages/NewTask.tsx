import { useState } from "react";
import { api, topicLabels } from "../api.ts";
import { Deps } from "../Deps.tsx";
import type { Store } from "../main.tsx";

export function NewTask({ s, onDone }: { s: Store; onDone: () => void }) {
  const ready = s.projects.filter((p) => p.cfg);
  const [projectId, setProjectId] = useState(ready[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState("P2");
  const [type, setType] = useState("feat");
  const [human, setHuman] = useState(false);
  const [deps, setDeps] = useState<number[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const known = topicLabels(s.tasks.filter((t) => t.project_id === projectId)).filter((l) => !["feat", "bug", "sec", "chore"].includes(l));
  const [busy, setBusy] = useState(false);
  if (!ready.length) return <div className="empty">Önce bir proje bağlayın (Ayarlar).</div>;
  return (
    <form className="form" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      try {
        const r = await api.post<{ url: string }>("/api/tasks", { projectId, title, body, priority, type, human, deps, labels: labels.filter((l) => known.includes(l)) });
        s.toast(`GitHub Issue açıldı: ${r.url}`);
        onDone();
      } catch (er) { s.toast((er as Error).message, true); } finally { setBusy(false); }
    }}>
      <h2>Yeni iş</h2>
      <p className="muted">İş, seçilen projenin GitHub deposunda factory etiketiyle bir Issue olarak açılır. GitHub'dan doğrudan açtığınız etiketli Issue'lar da aynı şekilde kuyruğa girer.</p>
      <label>Proje<select value={projectId} onChange={(e) => { setProjectId(e.target.value); setDeps([]); }}>{ready.map((p) => <option key={p.id} value={p.id}>{p.cfg!.name} ({p.cfg!.repo})</option>)}</select></label>
      <label>Başlık<input value={title} onChange={(e) => setTitle(e.target.value)} required minLength={3} placeholder="Ör. Dar ekranda tablo taşıyor" /></label>
      <label>Kim yapacak<select value={human ? "human" : "factory"} onChange={(e) => setHuman(e.target.value === "human")}>
        <option value="factory">Factory — ajanlar yapar</option><option value="human">Ben — ajan almaz, panoda "Sizde" durur</option>
      </select></label>
      <div className="row">
        <label>Öncelik<select value={priority} onChange={(e) => setPriority(e.target.value)}>
          <option value="P0">P0 — acil</option><option value="P1">P1 — yüksek</option><option value="P2">P2 — normal</option><option value="P3">P3 — düşük</option>
        </select></label>
        <label>Tür<select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="feat">Özellik</option><option value="bug">Hata</option><option value="sec">Güvenlik</option><option value="chore">Bakım</option>
        </select></label>
      </div>
      {known.length > 0 && <div className="toolbar labels" role="group" aria-label="Etiketler"><span className="muted">Etiketler</span>
        {known.map((l) => <button type="button" key={l} className={labels.includes(l) ? "on" : "ghost"} aria-pressed={labels.includes(l)} onClick={() => setLabels(labels.includes(l) ? labels.filter((x) => x !== l) : [...labels, l])}>{l}</button>)}
      </div>}
      <Deps value={deps} options={s.tasks.filter((t) => t.project_id === projectId)} onChange={setDeps} />
      <label>Açıklama<textarea rows={12} value={body} onChange={(e) => setBody(e.target.value)} placeholder={"Ne isteniyor, neden, beklenen davranış.\nKabul koşulları biliniyorsa madde madde.\nEkran görüntüsü/ bağlantı varsa ekleyin."} /></label>
      <div className="actions"><button disabled={busy}>{busy ? "Açılıyor…" : human ? "Issue aç, bana ekle" : "Issue aç ve kuyruğa ekle"}</button></div>
    </form>
  );
}

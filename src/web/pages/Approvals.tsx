import { useState } from "react";
import { api, type Approval, type Release } from "../api.ts";
import type { Store } from "../main.tsx";

export function Approvals({ s }: { s: Store }) {
  return (
    <div className="approvals">
      {s.releases.map((r) => <ReleaseCard key={r.projectId} r={r} s={s} />)}
      {s.approvals.map((a) => <Item key={a.id} a={a} s={s} />)}
      {!s.approvals.length && <div className="empty">Bekleyen karar yok. Bir iş karar sorarsa ya da takılırsa burada görünür.</div>}
    </div>
  );
}

const short = (sha?: string | null) => sha?.slice(0, 7) ?? "?";

function ReleaseCard({ r, s }: { r: Release; s: Store }) {
  const [busy, setBusy] = useState(false);
  const { card, last, tasks } = r, running = last?.status === "running";
  const call = async (path: string, body?: unknown) => {
    setBusy(true);
    try { await api.post(`/api/releases/${r.projectId}${path}`, body); }
    catch (e) { s.toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  const release = () => {
    const what = tasks.length ? `${tasks.map((t) => `#${t.issue_number}`).join(", ")} dahil ` : "";
    if (confirm(`${r.name}: ${what}${r.baseBranch} (${short(card?.target)}) CANLIYA alınacak. Emin misiniz?`)) void call("", { sha: card?.target });
  };
  return (
    <section className={`approval ${card?.problem || last?.status === "failed" ? "k-attention" : "k-deploy"}`}>
      <div className="approval-head">
        <span className="kind k-deploy">Canlıya çıkış</span>
        <b>{r.name}</b>
        <span className="muted small">
          {running ? `${short(last.sha)} yayınlanıyor` : !card ? "denetleniyor…" : card.ready ? `canlı ${short(card.live)} → ${r.baseBranch} ${short(card.target)}` : card.live ? `canlıdaki sürüm ${short(card.live)}` : ""}
        </span>
      </div>
      {tasks.length > 0 && <ul className="ship-tasks">{tasks.map((t) => (
        <li key={t.id}>
          <button className="link" onClick={() => s.openTask(t.id)}>#{t.issue_number} {t.title}</button>
          {t.risk && <span className="muted small"> · risk {t.risk}</span>}
          {t.migration && <span className="warn small"> · ⚠️ migration (geri alma migration'ı geri almaz)</span>}
          {t.summary && <div className="muted small">{t.summary}</div>}
          {t.unproven && <div className="warn small">⚠️ Hatanın düzeldiği testle kanıtlanmadı; yayından sonra elle doğrulayın. Neden: {t.unproven}</div>}
          {t.auto && <details className="small"><summary>🤖 Otomatik kararlar</summary><pre className="detail">{t.auto}</pre></details>}
        </li>
      ))}</ul>}
      {card && (card.ready || card.noServerChange) && card.commits.length > 0 && <details className="small"><summary>{card.commits.length} commit {card.ready ? "yayınlanacak" : "ana dalda (sunucuya dokunmuyor)"}</summary><pre className="detail">{card.commits.join("\n")}</pre></details>}
      {card && !running && !card.ready && !card.problem && <p className="muted small">{card.noServerChange ? "Sunucu yayını gerekmiyor: canlıdan bu yana yalnız uygulama paketi, belge ya da test değişti." : "Canlı güncel; yayınlanacak değişiklik yok."}</p>}
      {card?.problem && <pre className="detail bad">{card.problem}</pre>}
      {card?.warnings.map((w) => <pre key={w} className="detail warn">{w}</pre>)}
      {last?.status === "failed" && <pre className="detail bad">Son yayın ({short(last.sha)}) başarısız: {last.note}</pre>}
      {running && <div className="mini-log">{s.feed.filter((e) => e.agent === `deploy:${r.projectId}`).slice(-12).map((e) => <div key={e.id} className="ev ev-log">{e.message.slice(0, 300)}</div>)}</div>}
      <div className="actions">
        {card?.ready && !running && <button className="go" disabled={busy} onClick={release}>🚀 Canlıya al</button>}
        {!running && <button className="ghost" disabled={busy} onClick={() => call("/check")}>{busy ? "Denetleniyor…" : "Yeniden denetle"}</button>}
        {last && <a href={`/api/releases/${last.id}/log`} target="_blank" rel="noreferrer">Yayın logu</a>}
      </div>
    </section>
  );
}

function Item({ a, s }: { a: Approval; s: Store }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const act = async (action: "approve" | "reject" | "answer" | "retry", confirmText?: string, fixedAnswer?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    setBusy(true);
    try { await api.post(`/api/approvals/${a.id}`, { action, answer: fixedAnswer ?? (answer || undefined) }); s.toast("Kaydedildi"); }
    catch (e) { s.toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  return (
    <section className={`approval k-${a.kind}`}>
      <div className="approval-head">
        <span className={`kind k-${a.kind}`}>{a.kind === "decision" ? "Karar" : a.kind === "repro" ? "Yeniden üretilemedi" : "Takıldı"}</span>
        <b>{a.title}</b>
        <span className="muted small">{new Date(a.created_at).toLocaleString("tr-TR")}</span>
      </div>
      <pre className="detail">{a.detail}</pre>
      <div className="links">
        <a href={a.issue_url} target="_blank" rel="noreferrer">Issue #{a.issue_number}</a>
        {a.pr_url && <a href={a.pr_url} target="_blank" rel="noreferrer">PR</a>}
        <button className="link" onClick={() => s.openTask(a.task_id)}>Ayrıntı ve log</button>
      </div>
      {a.kind === "decision" && (
        <>
          <textarea placeholder="Cevaplarınız (analist bunlarla spesifikasyonu yeniden yazar)" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} />
          <div className="actions">
            <button disabled={busy || !answer.trim()} onClick={() => act("answer")}>Cevapla ve devam et</button>
            {a.detail.includes("→ Öneri:") && (
              <button className="ghost" disabled={busy} onClick={() => act("answer", undefined, "Önerilen seçenekleri onaylıyorum.")}>Önerileri kabul et</button>
            )}
            <button className="ghost danger" disabled={busy} onClick={() => act("reject", "İş iptal edilsin mi?")}>İşi iptal et</button>
          </div>
        </>
      )}
      {a.kind === "repro" && (
        <>
          <textarea placeholder="Ek bilgi: log, hata metni, adımlar, ortam (test yazarına gider)" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} />
          <div className="actions">
            <button disabled={busy || !answer.trim()} onClick={() => act("answer")}>Ek bilgiyle yeniden dene</button>
            <button className="ghost" disabled={busy} onClick={() => act("approve", "Hatanın düzeldiği testle kanıtlanmadan devam edilsin mi?")}>Kanıtsız devam et</button>
            <button className="ghost danger" disabled={busy} onClick={() => act("reject", "İş kapatılsın mı?")}>İşi kapat</button>
          </div>
        </>
      )}
      {a.kind === "attention" && (
        <>
          <textarea placeholder="İsteğe bağlı: not (ilgili ajana iletilir; test/review aşamasında durduysa iş geliştirmeden sürer)" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={3} />
          <div className="actions">
            <button disabled={busy} onClick={() => act("retry")}>Yeniden dene</button>
            <button className="ghost danger" disabled={busy} onClick={() => act("reject", "İş iptal edilsin mi?")}>İşi iptal et</button>
          </div>
        </>
      )}
    </section>
  );
}

import { useEffect, useState, type FormEvent } from "react";
import { api, STAGE_AGENT_LABELS, type Project } from "../api.ts";
import type { Store } from "../main.tsx";
import { fromForm, ProjectFile, toForm } from "./ProjectFile.tsx";

export function Settings({ s }: { s: Store }) {
  return (
    <div className="settings">
      {s.projects.map((p) => <ProjectSettings key={p.id} p={p} s={s} />)}
      <AddProject s={s} />
      <section className="panel">
        <h3>Sistem</h3>
        <dl className="kv">
          <dt>GitHub</dt><dd>{s.meta?.github.loggedIn ? "giriş yapılmış" : "giriş yok — terminalde: gh auth login"} <span className="muted small">{s.meta?.github.detail}</span></dd>
          <dt>Podman</dt><dd>{s.meta?.podman.ok ? "çalışıyor" : "çalışmıyor"} <span className="muted small">{s.meta?.podman.detail}</span></dd>
          <dt>Veri dizini</dt><dd><code>{s.meta?.dataDir}</code></dd>
        </dl>
      </section>
    </div>
  );
}

function AddProject({ s }: { s: Store }) {
  const [path, setPath] = useState("");
  const [setup, setSetup] = useState("npm ci");
  const [tests, setTests] = useState("npm test");
  const [rules, setRules] = useState(true);
  const [busy, setBusy] = useState(false);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.post<{ id: string; added: boolean; created: boolean }>("/api/projects", { path, setup, tests: tests.split("\n"), rules });
      s.toast(!r.added ? `Bu proje zaten bağlı: ${r.id}` : r.created ? `Bağlandı: ${r.id}. Diğer ayarları bu sayfadan yapabilirsiniz.` : `Bağlandı: ${r.id}. Projede hazır ayar dosyası vardı, o kullanıldı.`);
      if (r.added) setPath("");
      s.reload();
    } catch (err) { s.toast((err as Error).message, true); } finally { setBusy(false); }
  };
  return (
    <form className="panel" onSubmit={add}>
      <h3>Proje ekle</h3>
      <label>Proje klasörü<input value={path} onChange={(e) => setPath(e.target.value)} required placeholder="~/Projects/uygulamam" /></label>
      <div className="grid2">
        <label>Kurulum komutu<input value={setup} onChange={(e) => setSetup(e.target.value)} placeholder="Gerekmiyorsa boş bırakın" /></label>
        <label>Test komutları (her satıra bir tane)<textarea rows={2} value={tests} onChange={(e) => setTests(e.target.value)} /></label>
      </div>
      <label className="check"><input type="checkbox" checked={rules} onChange={(e) => setRules(e.target.checked)} /> Projeye iş açma kurallarını ekle: Claude gibi araçlara iş açtırdığınızda işleri doğru böler ve birbirine bağlar</label>
      <p className="muted small">Klasör bu bilgisayarda olmalı ve GitHub'daki bir depoya bağlı olmalı. Diğer ayarları ekledikten sonra bu sayfadan yaparsınız. Ayarlar projenizdeki <code>factory.yaml</code> dosyasında saklanır; dosya zaten varsa o kullanılır.</p>
      <div className="actions"><button disabled={busy}>{busy ? "Ekleniyor…" : "Projeyi ekle"}</button></div>
    </form>
  );
}

function ProjectSettings({ p, s }: { p: Project; s: Store }) {
  const [stages, setStages] = useState<Record<string, string>>(p.cfg?.stages ?? {});
  const [runner, setRunner] = useState(p.cfg?.runner ?? "local");
  const [profile, setProfile] = useState(p.cfg?.profile ?? "standard");
  const [concurrency, setConcurrency] = useState(p.cfg?.concurrency ?? 1);
  const [maxAttempts, setMaxAttempts] = useState(p.cfg?.maxAttempts ?? 3);
  const [budget, setBudget] = useState(p.cfg?.budgetUsdPerTask ?? 20);
  const [deployApproval, setDeployApproval] = useState(p.cfg?.deploy.requireApproval ?? true);
  const [decisions, setDecisions] = useState(p.cfg?.autonomy.decisions ?? "ask");
  const [retries, setRetries] = useState(p.cfg?.autonomy.transientRetries ?? 1);
  const [file, setFile] = useState(p.file && toForm(p.file));
  useEffect(() => {
    if (!p.cfg) return;
    setStages(p.cfg.stages); setRunner(p.cfg.runner); setProfile(p.cfg.profile); setConcurrency(p.cfg.concurrency); setMaxAttempts(p.cfg.maxAttempts);
    setBudget(p.cfg.budgetUsdPerTask); setDeployApproval(p.cfg.deploy.requireApproval);
    setDecisions(p.cfg.autonomy.decisions); setRetries(p.cfg.autonomy.transientRetries);
    setFile(p.file && toForm(p.file));
  }, [p]);
  const remove = async () => {
    if (!confirm(`${p.cfg?.name ?? p.id} factory'den çıkarılsın mı? Projenin klasörüne ve GitHub'a dokunulmaz.`)) return;
    try { await api.del(`/api/projects/${p.id}`); s.toast("Proje çıkarıldı"); s.reload(); } catch (e) { s.toast((e as Error).message, true); }
  };
  if (!p.cfg) return <section className="panel"><h3>{p.id}</h3><div className="banner">{p.error}</div><div className="actions"><button className="ghost" onClick={remove}>Projeyi çıkar</button></div></section>;

  const choices = [
    { v: "cross", l: "Karşı model (yazandan farklı)" }, { v: "same", l: "Aynı model (ayrı oturum)" },
    ...s.agents.filter((a) => a.kind !== "mcp-pull").map((a) => ({ v: a.id, l: `${a.label} · ${a.model || "varsayılan model"}${a.available && a.enabled ? "" : " (kullanılamıyor)"}` })),
  ];
  const save = async () => {
    try {
      if (file) await api.put(`/api/projects/${p.id}/file`, fromForm(file));
      await api.put(`/api/projects/${p.id}/settings`, { stages, profile, runner, concurrency, maxAttempts, budgetUsdPerTask: budget, deployRequireApproval: deployApproval, autonomyDecisions: decisions, transientRetries: retries });
      s.toast("Ayarlar kaydedildi"); s.reload();
    } catch (e) { s.toast((e as Error).message, true); }
  };
  return (
    <section className="panel">
      <h3>{p.cfg.name} <span className="muted small">{p.cfg.repo} · {p.path}</span></h3>
      <div className="grid2">
        <div>
          <h4>Aşama → ajan</h4>
          <table className="assign"><tbody>
            {Object.keys(STAGE_AGENT_LABELS).map((k) => (
              <tr key={k}><td>{STAGE_AGENT_LABELS[k]}</td><td>
                <select value={stages[k] ?? ""} onChange={(e) => setStages({ ...stages, [k]: e.target.value })}>
                  {(k === "testWrite" ? [...choices, { v: "off", l: "Kapalı (testleri geliştirici yazar)" }]
                    : k === "security" ? [...choices, { v: "off", l: "Kapalı (yalnız sır taraması ve araçlar)" }]
                    : k === "prReview" ? [...choices, { v: "off", l: "Kapalı (merge öncesi son bakış yok)" }] : choices)
                    .filter((c) => k === "implement" || k === "analyze" || k === "docs" ? !["cross", "same"].includes(c.v) : true)
                    .map((c) => <option key={c.v} value={c.v}>{c.l}</option>)}
                </select>
              </td></tr>
            ))}
          </tbody></table>
          <p className="muted small">Listede olmayan bir model için Ajanlar sayfasından profil ekleyin (ör. Claude Haiku, Gemini Flash). "Karşı model": geliştirmeyi yapan ajandan farklı bir ajan inceler. "Aynı model": geliştiren ajan, yazdığı oturumun bağlamını görmeden ayrı bir oturumda inceler. "Test yazımı": geliştirmeden önce başka bir ajan kabul testlerini yazar ve kırmızı olduklarını kanıtlar; testler kilitlenir, geliştirici yalnız yeşile çevirebilir. "PR son kapısı": kodu yeniden incelemez; review'dan sonra gelen değişikliklere (belgeler), kapsam dışı dosyalara, geri alınamaz adımlara ve CI'ya bakar.</p>
        </div>
        <div>
          <h4>Çalışma</h4>
          <label>Profil<select value={profile} onChange={(e) => setProfile(e.target.value as "lite" | "standard" | "strict")}>
            <option value="lite">Hafif: analiz → geliştirme → test → review → PR</option>
            <option value="standard">Standart: test yazarı ve güvenlik ajanı riske göre</option>
            <option value="strict">Sıkı: tüm kapılar her işte</option>
          </select></label>
          <p className="muted small">Hafif profilde test yazarı, güvenlik ajanı, PR son kapısı ve hedefli testler koşmaz. Standart profilde test yazarı düşük riskli işte,
            güvenlik ajanı hassas olmayan işte (yetki, API, migration, gizli bilgi, ödeme değmeyen) atlanır. Sır taraması ve güvenlik araçları her profilde koşar.</p>
          <label>Çalıştırıcı<select value={runner} onChange={(e) => setRunner(e.target.value as "local" | "podman")}>
            <option value="podman">Podman (iş başına yalıtılmış servisler)</option><option value="local">Yerel</option>
          </select></label>
          {runner === "podman" && p.cfg.services.length === 0 && <p className="muted small">Bu projede servis tanımlı değil: işler Podman olmadan yerelde koşar.</p>}
          {p.cfg.services.length > 0 && <p className="muted small">Servisler: {p.cfg.services.join(", ")} (Podman gerekir)</p>}
          <label>Eşzamanlı iş<input type="number" min={1} max={8} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} /></label>
          <label>Kapı başına en fazla deneme<input type="number" min={1} max={6} value={maxAttempts} onChange={(e) => setMaxAttempts(Number(e.target.value))} /></label>
          <label>İş başına bütçe (USD)<input type="number" min={1} step={1} value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></label>
          <h4>Otonomi</h4>
          <label>Karar soruları<select value={decisions} onChange={(e) => setDecisions(e.target.value as "ask" | "auto")}>
            <option value="ask">Her kararı bana sor</option>
            <option value="auto">Kritik değilse factory'nin önerisiyle ilerle</option>
          </select></label>
          <p className="muted small">Otomatik kararlar Issue'ya, iş loguna, PR açıklamasına ve yayın kartına yazılır. Her zaman size sorulanlar: yüksek risk, migration,
            analistin "kritik" dediği ya da önerisiz sorular, şu konulara değen sorular: ödeme, yetki, güvenlik, kişisel veri, yasal metin, veri silme{p.cfg.autonomy.criticalTopics.length ? `, ${p.cfg.autonomy.criticalTopics.join(", ")}` : ""}. Canlıya alma onayı ayrıdır.</p>
          <label>Geçici hatada kendiliğinden yeniden dene<input type="number" min={0} max={3} value={retries} onChange={(e) => setRetries(Number(e.target.value))} /></label>
          <p className="muted small">Ağ/TLS hatası, oran sınırı, model yoğunluğu gibi durumlarda 2, 10 ve 30 dk arayla aynı aşamadan yeniden dener; aşama geçilince hak tazelenir. Yayın kendiliğinden tekrarlanmaz.</p>
        </div>
      </div>
      {file && <ProjectFile f={file} onChange={setFile} approval={
        <label className="check"><input type="checkbox" checked={deployApproval} onChange={(e) => setDeployApproval(e.target.checked)} /> Canlıya almadan önce onay iste (kapalıysa her merge'den sonra kendiliğinden yayınlanır)</label>} />}
      <div className="actions">
        <button onClick={save}>Kaydet</button>
        <button className="ghost" onClick={async () => { await api.post(`/api/projects/${p.id}/labels`).then(() => s.toast("GitHub etiketleri kuruldu")).catch((e) => s.toast(e.message, true)); }}>GitHub etiketlerini kur</button>
        <button className="ghost" onClick={async () => { await api.post<{ files: string[] }>(`/api/projects/${p.id}/rules`).then((r) => s.toast(r.files.length ? `Projeye eklendi: ${r.files.join(", ")}` : "İş açma kuralları bu projede zaten var")).catch((e) => s.toast(e.message, true)); }}>İş açma kurallarını ekle</button>
        <button className="ghost" onClick={remove}>Projeyi çıkar</button>
      </div>
    </section>
  );
}

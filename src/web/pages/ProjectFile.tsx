// Proje dosyasındaki (factory.yaml) ayarların formu: kullanıcı dosyayı açmadan her şeyi buradan düzenler.
import type { ReactNode } from "react";
import type { Check, FileCfg, Service, Targeted } from "../api.ts";

type ServiceRow = Omit<Service, "env"> & { name: string; env: string };
/** Formun tuttuğu hâl: liste ve sözlükler yazılırken bozulmasın diye metin/satır olarak durur. */
export type FileForm = Omit<FileCfg, "services" | "env"> & { services: ServiceRow[]; env: string };

const envText = (e: Record<string, string>) => Object.entries(e).map(([k, v]) => `${k}=${v}`).join("\n");
const envOf = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.trim()).map((l) => {
  const i = l.indexOf("=");
  if (i < 1) throw new Error(`Ortam değişkeni AD=değer biçiminde olmalı: ${l}`);
  return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
}));
export const toForm = (f: FileCfg): FileForm => ({ ...f, env: envText(f.env), services: Object.entries(f.services).map(([name, s]) => ({ ...s, name, env: envText(s.env) })) });
export const fromForm = (f: FileForm): FileCfg => ({ ...f, env: envOf(f.env), services: Object.fromEntries(f.services.filter((s) => s.name.trim()).map(({ name, ...s }) => [name.trim(), { ...s, env: envOf(s.env) }])) });

function Text({ label, value, onChange, placeholder, hint }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; hint?: string }) {
  return <label>{label}<input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />{hint && <span className="small">{hint}</span>}</label>;
}
function Area({ label, value, onChange, placeholder, rows = 3 }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; rows?: number }) {
  return <label>{label}<textarea rows={rows} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} /></label>;
}
const Lines = ({ value, onChange, ...o }: { label: string; value: string[]; onChange: (v: string[]) => void; placeholder?: string; rows?: number }) =>
  <Area {...o} value={value.join("\n")} onChange={(v) => onChange(v.split("\n"))} />;
const Num = ({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) =>
  <label>{label}<input type="number" min={1} value={value} onChange={(e) => onChange(Number(e.target.value))} /></label>;
const Tick = ({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) =>
  <label className="check"><input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} /> {label}</label>;

/** Satır ekle/çıkar listesi. */
function Rows<T>({ title, hint, items, blank, onChange, children }: { title: string; hint?: string; items: T[]; blank: T; onChange: (v: T[]) => void; children: (item: T, set: (p: Partial<T>) => void) => ReactNode }) {
  return (
    <div className="rows">
      <h4>{title}</h4>
      {hint && <p className="muted small">{hint}</p>}
      {items.map((it, i) => (
        <div className="row-item" key={i}>
          <div className="row-fields">{children(it, (p) => onChange(items.map((x, j) => (j === i ? { ...x, ...p } : x))))}</div>
          <button type="button" className="ghost" onClick={() => onChange(items.filter((_, j) => j !== i))}>Sil</button>
        </div>
      ))}
      <button type="button" className="ghost" onClick={() => onChange([...items, blank])}>+ Ekle</button>
    </div>
  );
}

const CHECK: Check = { name: "", run: "", timeoutMin: 30, optional: false, locks: [] };
const Checks = ({ setup, ...o }: { title: string; hint?: string; items: Check[]; onChange: (v: Check[]) => void; setup?: boolean }) => (
  <Rows {...o} blank={CHECK}>{(c, set) => <>
    <Text label="Komut" value={c.run} onChange={(run) => set({ run, ...(c.name === c.run && { name: run }) })} placeholder="npm test" />
    <Text label="Ad" value={c.name} onChange={(name) => set({ name })} placeholder="boşsa komut yazılır" />
    <Text label="Klasör" value={c.cwd ?? ""} onChange={(cwd) => set({ cwd })} placeholder="boşsa çalışma klasörü" />
    {setup && <Text label="Bu varsa atla" value={c.creates ?? ""} onChange={(creates) => set({ creates })} placeholder="node_modules" />}
    <Num label="Süre sınırı (dk)" value={c.timeoutMin} onChange={(timeoutMin) => set({ timeoutMin })} />
    <Tick label="Başarısız olursa işi durdurma" value={c.optional} onChange={(optional) => set({ optional })} />
  </>}</Rows>
);

export function ProjectFile({ f, onChange, approval }: { f: FileForm; onChange: (f: FileForm) => void; approval: ReactNode }) {
  const set = (p: Partial<FileForm>) => onChange({ ...f, ...p });
  const deploy = (p: Partial<FileCfg["deploy"]>) => set({ deploy: { ...f.deploy, ...p } });
  const tests = (p: Partial<FileCfg["tests"]>) => set({ tests: { ...f.tests, ...p } });
  return (
    <div className="file-form">
      <details open>
        <summary>Kurulum ve test komutları</summary>
        <Checks title="Kurulum" hint="Her işin klasöründe testlerden önce bir kez çalışır." items={f.setup} onChange={(setup) => set({ setup })} setup />
        <Checks title="Testler" hint="Hepsi geçmeden iş ilerlemez." items={f.checks.test} onChange={(test) => set({ checks: { ...f.checks, test } })} />
        <Checks title="Güvenlik taramaları" items={f.checks.security} onChange={(security) => set({ checks: { ...f.checks, security } })} />
      </details>

      <details>
        <summary>Canlıya çıkış</summary>
        <p className="muted small">Projenizi canlıya alan komutu yazın. Kendi betiğiniz, bir skill'in içindeki betik ya da barındırma aracınızın komutu olabilir. Factory komutu bilgisayarınızda, yayınlanacak sürümün temiz bir kopyasında çalıştırır; <code>{"{{ref}}"}</code> yerine o sürümün commit numarasını koyar.</p>
        <Tick label="Bu projeyi canlıya al" value={f.deploy.enabled} onChange={(enabled) => deploy({ enabled })} />
        {f.deploy.enabled && <>
          {approval}
          <Text label="Yayın komutu" value={f.deploy.run} onChange={(run) => deploy({ run })} placeholder="bash scripts/deploy.sh {{ref}}" hint="Başarılıysa 0 koduyla bitmeli. Örnek (skill betiği): bash .claude/skills/yayinla/deploy.sh {{ref}}" />
          <Text label="Sağlık kontrolü" value={f.deploy.health} onChange={(health) => deploy({ health })} placeholder="curl -fsS https://example.com/health" hint="Yayından sonra çalışır; hata verirse yayın başarısız sayılır." />
          <Text label="Canlıdaki sürümü yazdıran komut" value={f.deploy.currentRef} onChange={(currentRef) => deploy({ currentRef })} placeholder="curl -fsS https://example.com/version" hint="Çıktısında canlıdaki commit numarası olmalı. Yazarsanız factory, canlıdaki bir değişikliği düşürecek yayını engeller." />
          <Text label="Geri alma komutu" value={f.deploy.rollback} onChange={(rollback) => deploy({ rollback })} placeholder="bash scripts/rollback.sh" hint="Sağlık kontrolü başarısız olursa çalışır." />
          <Num label="Süre sınırı (dk)" value={f.deploy.timeoutMin} onChange={(timeoutMin) => deploy({ timeoutMin })} />
          <div className="grid2">
            <Lines label="Ayrı uygulama paketine giden yollar (her satıra bir tane)" value={f.deploy.appPaths} onChange={(appPaths) => deploy({ appPaths })} placeholder="apps/mobile/**" />
            <Lines label="Yayın gerektirmeyen yollar (her satıra bir tane)" value={f.deploy.ignore} onChange={(ignore) => deploy({ ignore })} placeholder="docs/**" />
          </div>
        </>}
      </details>

      <details>
        <summary>Kurallar ve belgeler</summary>
        <Area label="Asla bozulmaması gereken kurallar" value={f.invariants} onChange={(invariants) => set({ invariants })} rows={5} />
        <Area label="Belge kuralları" value={f.docsInstructions} onChange={(docsInstructions) => set({ docsInstructions })} rows={4} />
        <div className="grid2">
          <Lines label="Ajanların okuyacağı dosyalar (her satıra bir tane)" value={f.context} onChange={(context) => set({ context })} placeholder="README.md" />
          <Lines label="Her zaman size sorulacak konular (her satıra bir tane)" value={f.autonomy.criticalTopics} onChange={(criticalTopics) => set({ autonomy: { ...f.autonomy, criticalTopics } })} placeholder="fiyat" />
        </div>
      </details>

      <details>
        <summary>Servisler ve ortam değişkenleri</summary>
        <Rows title="Servisler" hint="Her iş için Podman ile açılıp iş bitince silinen geçici servisler (ör. veritabanı). Çalıştırıcı Podman olmalı."
          items={f.services} blank={{ name: "", image: "", port: 5432, env: "", ready: "" }} onChange={(services) => set({ services })}>{(s, put) => <>
            <Text label="Ad" value={s.name} onChange={(name) => put({ name })} placeholder="postgres" />
            <Text label="İmaj" value={s.image} onChange={(image) => put({ image })} placeholder="docker.io/library/postgres:16-alpine" />
            <Num label="Port" value={s.port} onChange={(port) => put({ port })} />
            <Text label="Hazır mı komutu" value={s.ready ?? ""} onChange={(ready) => put({ ready })} placeholder="pg_isready -U postgres" />
            <Area label="Servisin değişkenleri (AD=değer)" value={s.env} onChange={(env) => put({ env })} rows={2} placeholder="POSTGRES_PASSWORD={{secret.pg}}" />
          </>}</Rows>
        <Area label="Projenin ortam değişkenleri (AD=değer, her satıra bir tane)" value={f.env} onChange={(env) => set({ env })} rows={4} placeholder="DATABASE_URL=postgres://postgres:{{secret.pg}}@127.0.0.1:{{services.postgres.port}}/postgres" />
        <p className="muted small"><code>{"{{secret.ad}}"}</code> her iş için üretilen paroladır, <code>{"{{services.ad.port}}"}</code> servisin portudur. Gerçek parolaları buraya yazmayın: bu ayarlar projenizdeki <code>factory.yaml</code> dosyasında durur.</p>
      </details>

      <details>
        <summary>Test dosyaları ve hedefli testler</summary>
        <Lines label="Test dosyalarının yolları (test yazarı yalnız buralara yazar)" value={f.tests.paths} onChange={(paths) => tests({ paths })} />
        <Rows title="Hedefli testler" hint="Tüm testler yerine yalnız ilgili test dosyalarını çalıştırır. {{files}} seçilen yolların, {{names}} dosya adlarının yerine geçer."
          items={f.tests.targeted} blank={{ name: "", match: [], run: "", locks: [], timeoutMin: 30, use: ["red", "test"], ports: [], ui: false } as Targeted} onChange={(targeted) => tests({ targeted })}>{(t, put) => <>
            <Text label="Ad" value={t.name} onChange={(name) => put({ name })} placeholder="tarayıcı testleri" />
            <Text label="Komut" value={t.run} onChange={(run) => put({ run })} placeholder="npx playwright test {{files}}" />
            <Text label="Klasör" value={t.cwd ?? ""} onChange={(cwd) => put({ cwd })} placeholder="boşsa çalışma klasörü" />
            <Num label="Süre sınırı (dk)" value={t.timeoutMin} onChange={(timeoutMin) => put({ timeoutMin })} />
            <Lines label="Dosyalar (her satıra bir tane)" value={t.match} onChange={(match) => put({ match })} rows={2} placeholder="e2e/**/*.spec.ts" />
            <Text label="Boş olması gereken portlar (virgülle)" value={t.ports.join(", ")} onChange={(v) => put({ ports: v.split(/[^0-9]+/).filter(Boolean).map(Number) })} placeholder="3000" />
            {(["red", "test"] as const).map((u) => <Tick key={u} label={u === "red" ? "Geliştirmeden önce kırmızı olduğunu doğrula" : "Test aşamasında çalıştır"} value={t.use.includes(u)} onChange={(on) => put({ use: on ? [...t.use, u] : t.use.filter((x) => x !== u) })} />)}
            <Tick label="Arayüz testi" value={t.ui} onChange={(ui) => put({ ui })} />
          </>}</Rows>
        <Tick label="Arayüz değiştiyse arayüz testi zorunlu olsun" value={f.tests.requireForUi} onChange={(requireForUi) => tests({ requireForUi })} />
      </details>

      <details>
        <summary>Genel</summary>
        <div className="grid2">
          <Text label="Proje adı" value={f.name} onChange={(name) => set({ name })} />
          <Text label="Ana dal" value={f.baseBranch} onChange={(baseBranch) => set({ baseBranch })} />
          <Text label="İş etiketi" value={f.issueLabel} onChange={(issueLabel) => set({ issueLabel })} hint="Bu etiketi taşıyan Issue'lar kuyruğa girer." />
          <Text label="Çalışma klasörü" value={f.workdir} onChange={(workdir) => set({ workdir })} hint="Komutların çalıştığı alt klasör; nokta = deponun kökü." />
        </div>
        <label>Ajanların komut izni<select value={f.agentTools.bash} onChange={(e) => set({ agentTools: { ...f.agentTools, bash: e.target.value as "open" | "list" } })}>
          <option value="open">Yasak listesi dışındaki her komut</option><option value="list">Yalnız aşağıdaki komutlar</option>
        </select></label>
        {f.agentTools.bash === "list" && <Lines label="İzinli komutlar (her satıra bir tane)" value={f.agentTools.developerBash} onChange={(developerBash) => set({ agentTools: { ...f.agentTools, developerBash } })} placeholder="npm test:*" />}
      </details>
    </div>
  );
}

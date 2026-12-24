export type Task = {
  /** Bağlı olduğu işlerden bitmemiş olanlar (issue no). */
  waitsFor: number[];
  /** Metindeki bütün bağlar; bitenler dahil. */
  dependsOn: number[];
  id: number; project_id: string; issue_number: number; title: string; body: string; url: string; priority: number;
  labels: string[]; status: string; stage: string; stageLabel: string; attempt: number; branch: string | null;
  pr_number: number | null; pr_url: string | null; implementer: string | null; cost_usd: number; note: string; resume_at: string | null;
  /** Merge olmuş işin yayın durumu; projede yayın tanımlı değilse null. */
  release: "waiting" | "live" | "app" | "none" | null;
  ship_scope: "server" | "app" | "both" | "none" | null;
  created_at: string; updated_at: string; running: boolean;
};
export type Approval = {
  id: number; task_id: number; kind: "decision" | "attention" | "repro"; title: string; detail: string; status: string;
  created_at: string; project_id: string; issue_number: number; issue_url: string; pr_url: string | null;
};
/** Proje başına tek "canlıya çıkış" kartı: canlı ile ana dal arasındaki fark ve son yayın. */
export type Release = {
  projectId: string; name: string; baseBranch: string; requireApproval: boolean;
  card: { target: string | null; live: string | null; commits: string[]; ready: boolean; noServerChange: boolean; problem: string; warnings: string[]; checkedAt: string } | null;
  last: { id: number; sha: string; status: "running" | "done" | "failed"; note: string; created_at: string; finished_at: string | null } | null;
  tasks: Array<{ id: number; issue_number: number; title: string; pr_url: string | null; summary: string; risk: string; migration: boolean; unproven: string; auto: string }>;
};
export type Agent = {
  id: string; label: string; kind: string; model?: string; enabled: boolean; available: boolean; detail: string;
  busy: Array<{ taskId: number; stage: string; since: string }>;
};
export type FEvent = { id: number; task_id: number | null; stage_run_id?: number | null; agent?: string | null; kind: string; message: string; ts: string };
export type Check = { name: string; run: string; cwd?: string; creates?: string; timeoutMin: number; optional: boolean; locks: string[] };
export type Targeted = { name: string; match: string[]; run: string; cwd?: string; locks: string[]; timeoutMin: number; use: Array<"red" | "test">; ports: number[]; ui: boolean };
export type Service = { image: string; port: number; env: Record<string, string>; ready?: string };
/** factory.yaml'ın ekrandan düzenlenen alanları. */
export type FileCfg = {
  name: string; baseBranch: string; issueLabel: string; workdir: string; context: string[]; invariants: string; docsInstructions: string;
  services: Record<string, Service>; env: Record<string, string>; setup: Check[]; checks: { test: Check[]; security: Check[] };
  tests: { paths: string[]; targeted: Targeted[]; requireForUi: boolean }; autonomy: { criticalTopics: string[] };
  agentTools: { bash: "open" | "list"; developerBash: string[] };
  deploy: { enabled: boolean; run: string; health: string; rollback: string; currentRef: string; appPaths: string[]; ignore: string[]; timeoutMin: number };
};
export type Project = {
  id: string; path: string; error?: string; overrides: Record<string, unknown>; file?: FileCfg;
  cfg?: {
    name: string; repo: string; baseBranch: string; profile: "lite" | "standard" | "strict"; runner: "local" | "podman"; concurrency: number; maxAttempts: number;
    budgetUsdPerTask: number; stages: Record<string, string>; deploy: { enabled: boolean; requireApproval: boolean };
    services: string[]; checks: { test: string[]; security: string[] };
    tests: { targeted: Array<{ name: string; use: string[]; ui: boolean }>; requireForUi: boolean };
    autonomy: { decisions: "ask" | "auto"; transientRetries: number; criticalTopics: string[] };
  };
};
export type Meta = {
  stages: { id: string; label: string }[]; stageAgentKeys: string[]; autopilot: boolean; lastSync: string; lastError: string;
  github: { installed: boolean; loggedIn: boolean; detail: string }; podman: { ok: boolean; detail: string }; locks: string[]; dataDir: string;
};

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `HTTP ${r.status}`);
  return j as T;
}
export const api = {
  get: <T,>(u: string) => req<T>("GET", u),
  post: <T,>(u: string, b?: unknown) => req<T>("POST", u, b ?? {}),
  put: <T,>(u: string, b: unknown) => req<T>("PUT", u, b),
  del: <T,>(u: string) => req<T>("DELETE", u),
};

export const STAGE_AGENT_LABELS: Record<string, string> = {
  analyze: "Analiz", testWrite: "Test yazımı (kabul testleri)", implement: "Geliştirme", review: "Kod review", security: "Güvenlik review", docs: "Belge", prReview: "PR son kapısı",
};
const STATUS_LABELS: Record<string, string> = {
  human: "Sizde", queued: "Kuyrukta", running: "Çalışıyor", waiting: "Onay bekliyor", blocked: "Takıldı", paused: "Durdu", done: "Bitti", cancelled: "İptal",
};
const ITEM = /^\s*[-*] \[([ xX])\] /;
/** Filtrede ve yeni iş formunda gösterilen etiketler: öncelik ve factory'nin kendi etiketleri hariç. */
export const topicLabels = (tasks: Task[]) => [...new Set(tasks.flatMap((t) => t.labels))].filter((l) => !/^(P[0-3]|factory(:.*)?|needs-human)$/.test(l)).sort((a, b) => a.localeCompare(b, "tr"));
/** İş metnindeki yapılacak maddeleri: biten / toplam (madde yoksa null). */
export function progress(body: string) {
  const items = body.split("\n").map((l) => ITEM.exec(l)?.[1]).filter((x) => x !== undefined);
  return items.length ? { done: items.filter((x) => x !== " ").length, total: items.length } : null;
}
/** İnsan işini kapatır; açık madde varsa sorarken söyler. */
export async function closeHuman(t: Pick<Task, "id" | "issue_number" | "body">) {
  const p = progress(t.body), left = p ? p.total - p.done : 0;
  if (!confirm(`#${t.issue_number} kapatılsın mı?${left ? ` ${left} madde henüz işaretli değil.` : ""} GitHub'daki Issue da kapanır.`)) return false;
  await api.post(`/api/tasks/${t.id}/close`);
  return true;
}
/** Duraklayan iş kendiliğinden sürecekse "Durdu" denmez: sırada mı, saat mi bekliyor gösterilir. */
export function statusText(t: Pick<Task, "status" | "resume_at" | "release" | "ship_scope">) {
  if (t.release === "live") return t.ship_scope === "both" ? "Sunucu canlıda · pakete hazır" : "Canlıda";
  if (t.release) return { waiting: "Yayın bekliyor", app: "Pakete hazır", none: "Yayın gerekmez" }[t.release];
  if (t.status !== "paused" || !t.resume_at) return STATUS_LABELS[t.status] ?? t.status;
  const at = new Date(t.resume_at);
  return at <= new Date() ? "Sırada" : `${at.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}'de sürecek`;
}

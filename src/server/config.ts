// Yapılandırma: genel (~/.ai-factory/config.yaml) + proje (<repo>/factory.yaml) + ekrandan yapılan ayarlar (DB).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

export const STAGE_AGENT_KEYS = ["analyze", "testWrite", "implement", "review", "security", "docs", "prReview"] as const;
export type StageAgentKey = (typeof STAGE_AGENT_KEYS)[number];
/** "off" seçilebilen aşamalar: test yazarı (testleri geliştirici yazar) ve PR son kapısı (merge öncesi son bakış yok). */
export const OPTIONAL_STAGES: readonly StageAgentKey[] = ["testWrite", "security", "prReview"];

const agentSchema = z.object({
  kind: z.enum(["claude-code", "gemini-cli", "mcp-pull"]),
  label: z.string().optional(),
  command: z.string().optional(),
  model: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
});
export type AgentConfig = z.infer<typeof agentSchema> & { id: string };

const globalSchema = z.object({
  port: z.number().default(4400),
  pollSeconds: z.number().min(15).default(60),
  autopilot: z.boolean().default(false),
  agents: z.record(z.string(), agentSchema).default({}),
  projects: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]+$/), path: z.string() })).default([]),
});
export type GlobalConfig = z.infer<typeof globalSchema>;

// "cross": yazan ajandan farklı bir ajan; "same": yazan ajan (ayrı, bağlamsız oturumda); başka değer: ajan id'si.
const stageAgent = z.string();
const checkSchema = z.object({
  name: z.string(),
  run: z.string(),
  cwd: z.string().optional(),
  locks: z.array(z.string()).default([]),
  timeoutMin: z.number().default(30),
  optional: z.boolean().default(false),
  /** Bu yol (çalışma dizinine göre) varsa adım atlanır; ör. node_modules. */
  creates: z.string().optional(),
});
export type Check = z.infer<typeof checkSchema>;

/** Hedefli test kuralı: yalnız seçilen test dosyalarını koşar (ör. etkilenen tarayıcı spec'leri). */
const targetedSchema = z.object({
  name: z.string(),
  /** Bu kuralın koştuğu test dosyaları (depo köküne göre glob). */
  match: z.array(z.string()).min(1),
  /** Komut; {{files}} = kuralın çalışma dizinine göre yollar, {{names}} = yalnız dosya adları. */
  run: z.string(),
  cwd: z.string().optional(),
  locks: z.array(z.string()).default([]),
  timeoutMin: z.number().default(30),
  /** red: test yazarının testlerinin geliştirmeden önce kırmızı olduğunu kanıtlar; test: test aşamasında etkilenenleri koşar. */
  use: z.array(z.enum(["red", "test"])).default(["red", "test"]),
  /** Bu portlardan biri doluysa boşalması beklenir, boşalmazsa iş insana bırakılır (ör. sabit portlu test sunucusu). */
  ports: z.array(z.number()).default([]),
  /** Arayüz testi mi (tests.requireForUi bunu arar). */
  ui: z.boolean().default(false),
});

const serviceSchema = z.object({
  image: z.string(),
  port: z.number(),
  env: z.record(z.string(), z.string()).default({}),
  ready: z.string().optional(), // konteyner içinde çalışan hazır olma komutu
});

export const PROFILES = ["lite", "standard", "strict"] as const;
export type Profile = (typeof PROFILES)[number];

export const projectSchema = z.object({
  name: z.string(),
  /** Hangi kapıların koşacağı. lite: analiz → geliştirme → test → kod review → PR → merge (test yazarı, güvenlik ajanı,
   *  PR son kapısı ve hedefli testler yok). standard: test yazarı düşük riskli işte, güvenlik ajanı hassas olmayan işte
   *  atlanır. strict: hepsi her zaman. Sır taraması ve checks.security her profilde koşar. stages.<aşama>: off her zaman kapatır. */
  profile: z.enum(PROFILES).default("standard"),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  baseBranch: z.string().default("main"),
  issueLabel: z.string().default("factory"),
  workdir: z.string().default("."),
  runner: z.enum(["local", "podman"]).default("local"),
  concurrency: z.number().min(1).max(8).default(1),
  /** Aynı kapının (test, review, CI…) en fazla kaç kez deneneceği; toplam tur sınırı bunun 3 katıdır. */
  maxAttempts: z.number().min(1).max(6).default(3),
  budgetUsdPerTask: z.number().default(20),
  context: z.array(z.string()).default([]),
  invariants: z.string().default(""),
  docsInstructions: z.string().default(""),
  services: z.record(z.string(), serviceSchema).default({}),
  setup: z.array(checkSchema).default([]),
  env: z.record(z.string(), z.string()).default({}),
  checks: z.object({
    test: z.array(checkSchema).default([]),
    security: z.array(checkSchema).default([]),
  }).prefault({}),
  tests: z.object({
    /** Test yazarının dokunabileceği ve kilitlenen yollar (depo köküne göre glob). */
    paths: z.array(z.string()).default(["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"]),
    targeted: z.array(targetedSchema).default([]),
    /** Arayüz değiştiyse en az bir arayüz testi (ui: true kural) koşulmalı; yoksa iş geliştirmeye döner. */
    requireForUi: z.boolean().default(false),
  }).prefault({}),
  autonomy: z.object({
    /** ask: her karar sorusu insana gider. auto: kritik olmayan sorularda analistin önerisiyle ilerlenir. */
    decisions: z.enum(["ask", "auto"]).default("ask"),
    /** Bu konulara değen sorular her zaman insana sorulur (yerleşik listeye eklenir: migration, ödeme, yetki, kişisel veri…). */
    criticalTopics: z.array(z.string()).default([]),
    /** Bir işte en fazla kaç tur otomatik karar verilir. */
    maxAutoRounds: z.number().min(1).max(3).default(2),
    /** Geçici hatalarda (ağ, TLS, oran sınırı, model aşırı yük) insana düşmeden önce kaç kez kendiliğinden yeniden denenir. */
    transientRetries: z.number().min(0).max(3).default(1),
  }).prefault({}),
  stages: z.object(Object.fromEntries(STAGE_AGENT_KEYS.map((k) => [k, stageAgent.optional()])) as Record<StageAgentKey, z.ZodOptional<z.ZodString>>).prefault({}),
  agentTools: z.object({
    /** open (varsayılan): test yazarı, geliştirici ve belgeci kendi worktree'sinde her kabuk komutunu çalıştırır; yasak listesi
     *  (push, gh, ssh, curl, psql, .env okuma…) yine geçerlidir. list: yalnız developerBash kalıpları (başsız modda onay
     *  verecek kimse olmadığından listede olmayan komut reddedilir). */
    bash: z.enum(["open", "list"]).default("open"),
    developerBash: z.array(z.string()).default([]),
  }).prefault({}),
  deploy: z.object({
    enabled: z.boolean().default(false),
    requireApproval: z.boolean().default(true),
    run: z.string().default(""),
    health: z.string().default(""),
    rollback: z.string().default(""),
    /** Canlıda çalışan commit'i yazdıran komut (çıktıdaki ilk 7–40 haneli hex alınır). Canlı koruması bunu kullanır. */
    currentRef: z.string().default(""),
    /** Sunucuya değil ayrı bir uygulama paketine (ör. mobil) giden yollar. Yalnız bunlar değiştiyse sunucu yayını gerekmez. */
    appPaths: z.array(z.string()).default([]),
    /** Yayını gerektirmeyen diğer yollar (belge, test…). Burada ve appPaths'te olmayan her dosya sunucu değişikliği sayılır. */
    ignore: z.array(z.string()).default([]),
    timeoutMin: z.number().default(20),
  }).prefault({}),
});
export type ProjectConfig = z.infer<typeof projectSchema>;

export const DEFAULT_STAGES: Record<StageAgentKey, string> = {
  analyze: "claude", testWrite: "cross", implement: "claude", review: "cross", security: "claude", docs: "claude", prReview: "cross",
};

export const dataDir = process.env.AI_FACTORY_HOME ?? path.join(os.homedir(), ".ai-factory");
export const globalConfigPath = path.join(dataDir, "config.yaml");

const DEFAULT_GLOBAL = `# AI Factory genel ayarları
port: 4400
pollSeconds: 60
autopilot: false   # true: kuyruktaki işleri öncelik sırasıyla kendisi alır
agents:
  claude:
    kind: claude-code
    label: Claude Opus
    command: claude
    model: opus          # takma ad: CLI en güncel Opus'a çözer
  claude-sonnet:
    kind: claude-code
    label: Claude Sonnet
    command: claude
    model: sonnet        # takma ad: CLI en güncel Sonnet'e çözer
  claude-haiku:
    kind: claude-code
    label: Claude Haiku
    command: claude
    model: haiku         # hızlı ve ucuz
  gemini:
    kind: gemini-cli
    label: Gemini
    command: gemini
    # model: boş = Gemini CLI'ın kendi varsayılanı (geçersiz ad hatası olmaz)
  gemini-flash:
    kind: gemini-cli
    label: Gemini Flash
    command: gemini
    model: gemini-2.5-flash
  antigravity:
    kind: mcp-pull
    label: Antigravity (MCP ile iş çeker)
    enabled: false
projects: []
`;

export function loadGlobal(): GlobalConfig {
  mkdirSync(dataDir, { recursive: true });
  if (!existsSync(globalConfigPath)) writeFileSync(globalConfigPath, DEFAULT_GLOBAL);
  return globalSchema.parse(YAML.parse(readFileSync(globalConfigPath, "utf8")) ?? {});
}

/** Otomatik pilot tercihi config.yaml'da durur: sunucu yeniden başlayınca kapanıp kuyruğu durdurmasın. */
export function saveAutopilot(on: boolean) {
  const doc = YAML.parseDocument(readFileSync(globalConfigPath, "utf8"));
  doc.set("autopilot", on);
  writeFileSync(globalConfigPath, doc.toString());
}

/** Ekranda model seçimi için öneriler. Listede olmayan bir ad da yazılabilir; tanınmazsa ajan CLI'ın varsayılanına düşer. */
export const MODEL_SUGGESTIONS: Record<"claude-code" | "gemini-cli", Array<{ value: string; label: string }>> = {
  "claude-code": [
    { value: "", label: "CLI varsayılanı" },
    { value: "opus", label: "Opus — en güçlü, pahalı (analiz, zor geliştirme)" },
    { value: "sonnet", label: "Sonnet — dengeli (geliştirme, review)" },
    { value: "haiku", label: "Haiku — hızlı ve ucuz (belge, basit review)" },
    { value: "fable", label: "Fable — en yeni amiral" },
  ],
  "gemini-cli": [
    { value: "", label: "CLI varsayılanı (otomatik)" },
    { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro — güçlü" },
    { value: "gemini-2.5-flash", label: "Gemini 2.5 Flash — hızlı ve ucuz" },
    { value: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite — en ucuz" },
  ],
};

export const agentInputSchema = z.object({
  kind: z.enum(["claude-code", "gemini-cli"]),
  label: z.string().trim().min(1).max(60),
  model: z.string().trim().max(80).regex(/^[\w.:@/-]*$/, "model adında yalnız harf, rakam ve . : @ / - _ olabilir").default(""),
  enabled: z.boolean().default(true),
});

/** Ajan profilini config.yaml'a yazar (yorumlar ve diğer alanlar korunur). */
export function saveAgent(id: string, input: z.infer<typeof agentInputSchema>) {
  if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new Error("ajan kimliği yalnız küçük harf, rakam ve - içerebilir (2–40)");
  const doc = YAML.parseDocument(readFileSync(globalConfigPath, "utf8"));
  const prev = (doc.getIn(["agents", id]) as YAML.YAMLMap | undefined)?.toJSON?.() as Record<string, unknown> | undefined;
  const next: Record<string, unknown> = { ...(prev ?? {}), kind: input.kind, label: input.label, command: prev?.command ?? (input.kind === "claude-code" ? "claude" : "gemini"), enabled: input.enabled };
  if (input.model) next.model = input.model; else delete next.model;
  doc.setIn(["agents", id], doc.createNode(next));
  writeFileSync(globalConfigPath, doc.toString());
}

export function deleteAgent(id: string) {
  const doc = YAML.parseDocument(readFileSync(globalConfigPath, "utf8"));
  doc.deleteIn(["agents", id]);
  writeFileSync(globalConfigPath, doc.toString());
}

export function agentsOf(g: GlobalConfig): AgentConfig[] {
  return Object.entries(g.agents).map(([id, a]) => ({ id, ...a }));
}

export function loadProjectFile(repoPath: string): ProjectConfig {
  const file = path.join(repoPath, "factory.yaml");
  if (!existsSync(file)) throw new Error(`${file} yok. Ayarlar → Proje ekle ile oluşturun.`);
  return projectSchema.parse(YAML.parse(readFileSync(file, "utf8")) ?? {});
}

/** Ekrandan yapılan ayarlar dosyadaki değerlerin üstüne yazılır. */
export type ProjectOverrides = Partial<Pick<ProjectConfig, "runner" | "concurrency" | "maxAttempts" | "budgetUsdPerTask" | "profile">> & {
  stages?: Partial<Record<StageAgentKey, string>>;
  deployRequireApproval?: boolean;
  autonomyDecisions?: "ask" | "auto";
  transientRetries?: number;
};

/** Dosya + ekran ayarları birleşmiş, aşama → ajan atamaları çözülmüş proje. */
export type ResolvedProject = ProjectConfig & { stagesResolved: Record<StageAgentKey, string> };

export function effectiveProject(file: ProjectConfig, o: ProjectOverrides): ResolvedProject {
  const merged: ProjectConfig = {
    ...file,
    profile: o.profile ?? file.profile,
    runner: o.runner ?? file.runner,
    concurrency: o.concurrency ?? file.concurrency,
    maxAttempts: o.maxAttempts ?? file.maxAttempts,
    budgetUsdPerTask: o.budgetUsdPerTask ?? file.budgetUsdPerTask,
    deploy: { ...file.deploy, requireApproval: o.deployRequireApproval ?? file.deploy.requireApproval },
    autonomy: { ...file.autonomy, decisions: o.autonomyDecisions ?? file.autonomy.decisions, transientRetries: o.transientRetries ?? file.autonomy.transientRetries },
  };
  const stagesResolved = { ...DEFAULT_STAGES } as Record<StageAgentKey, string>;
  for (const k of STAGE_AGENT_KEYS) stagesResolved[k] = o.stages?.[k] ?? file.stages[k] ?? DEFAULT_STAGES[k];
  return { ...merged, stagesResolved };
}

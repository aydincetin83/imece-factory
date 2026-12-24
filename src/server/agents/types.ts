export type AgentRole = "analyst" | "test-writer" | "developer" | "reviewer" | "security" | "docs" | "pr-reviewer";

export type AgentRunInput = {
  role: AgentRole;
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  /** Test yazarı, geliştirici ve belgeci dosya yazabilir; diğer roller salt okur. */
  canWrite: boolean;
  /** Geliştiricinin çalıştırabileceği ek kabuk komut kalıpları (factory.yaml → agentTools.developerBash). */
  bashAllow: string[];
  /** open: yazan roller her kabuk komutunu çalıştırır (yasak listesi hariç); list: yalnız bashAllow kalıpları. */
  bashMode: "open" | "list";
  timeoutMs: number;
  signal: AbortSignal;
  onEvent: (kind: "text" | "tool" | "log" | "error", message: string) => void;
};

/** permissionDenials: ajanın izin bekleyip reddedilen araç çağrıları (başsız modda onay verecek kimse yok). */
export type AgentRunResult = { ok: boolean; text: string; costUsd: number; error?: string; permissionDenials?: string[] };

export interface AgentAdapter {
  id: string;
  kind: string;
  label: string;
  model?: string;
  available(): Promise<{ ok: boolean; detail: string }>;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

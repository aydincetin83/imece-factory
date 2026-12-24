// CLI adaptörlerinin ortak davranışı: tanınmayan model adında varsayılan modele düşme.
import type { AgentConfig } from "../config.ts";
import type { AgentRunInput, AgentRunResult } from "./types.ts";

const MODEL_ERROR = /(model).*(not found|not_found|invalid|unknown|does not exist|not available|not supported|404)|(invalid|unknown|unsupported).*model/i;

/** Yapılandırılan model kabul edilmezse (eski/yanlış ad) CLI'ın varsayılan modeliyle bir kez daha dener. */
export async function runWithFallback(cfg: AgentConfig, i: AgentRunInput, once: (model: string | undefined) => Promise<AgentRunResult>): Promise<AgentRunResult> {
  const first = await once(cfg.model);
  if (first.ok || !cfg.model || !MODEL_ERROR.test(first.error ?? "")) return first;
  i.onEvent("log", `"${cfg.model}" modeli kabul edilmedi; CLI'ın varsayılan modeliyle yeniden deneniyor`);
  const second = await once(undefined);
  return { ...second, costUsd: second.costUsd + first.costUsd, permissionDenials: [...(first.permissionDenials ?? []), ...(second.permissionDenials ?? [])] };
}

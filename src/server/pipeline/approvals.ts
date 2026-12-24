// İnsan kararları: karar sorusuna cevap, takılan ya da yeniden üretilemeyen işi sürdürme. Canlı onayı release.ts'tedir.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db, getTask, now, type ApprovalRow } from "../db.ts";
import { changed, emit } from "../events.ts";
import { readFileIn, resetRounds, runDirOf, type Acceptance, type Stage } from "./context.ts";
import { cancelTask } from "./engine.ts";
import { enqueue } from "./queue.ts";

/** "Yeniden üretilemedi" kararını işin klasörüne yazar. info null: kanıtsız devam; dolu: test yazarına ek bilgi. */
export function resolveRepro(dir: string, info: string | null) {
  const f = (n: string) => path.join(dir, n);
  if (info !== null) {
    writeFileSync(f("testwrite-feedback.md"), `Hata yeniden üretilemedi demiştin. Kullanıcının verdiği ek bilgi (bununla yeniden üretmeyi dene):\n${info}`);
    return;
  }
  const a = JSON.parse(readFileSync(f("repro.json"), "utf8")) as Acceptance;
  writeFileSync(f("acceptance.json"), JSON.stringify(a));
  writeFileSync(f("acceptance.md"), `⚠️ Kırmızı kanıtı yok (kullanıcı onayıyla devam): ${a.unproven}\n\n${readFileIn(dir, "acceptance.md")}`);
  rmSync(f("testwrite-feedback.md"), { force: true });
}

const DEVELOPER_NOTE: readonly string[] = ["implement", "test", "review", "security", "docs", "pr", "prReview"];
/** Takılan işe yazılan kullanıcı notunu okuyacak ajana iletir ve işin döneceği aşamayı söyler. */
export function applyNote(dir: string, stage: string, note: string): Stage | undefined {
  const append = (name: string, text: string) => writeFileSync(path.join(dir, name), [readFileIn(dir, name).trim(), text].filter(Boolean).join("\n\n"));
  if (stage === "analyze" || stage === "queued") { append("answers.md", `Kullanıcı notu:\n${note}\n`); return; }
  if (stage === "testWrite") { append("testwrite-feedback.md", `Kullanıcı notu:\n${note}`); return; }
  // Not geliştiriciye yazılır: iş test/review'da durduysa bile geliştirmeden sürer, yoksa not hiç okunmazdı.
  if (DEVELOPER_NOTE.includes(stage)) { append("feedback.md", `Kullanıcı notu:\n${note}`); return "implement"; }
}

export async function resolveApproval(id: number, action: "approve" | "reject" | "answer" | "retry", answer?: string) {
  const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
  if (!a || a.status !== "pending") throw new Error("onay bulunamadı ya da çözülmüş");
  const t = getTask(a.task_id), dir = runDirOf(t.id);
  const status = action === "reject" ? "rejected" : action === "answer" ? "answered" : "approved";
  db.prepare("UPDATE approvals SET status = ?, answer = ?, resolved_at = ? WHERE id = ?").run(status, answer ?? null, now(), id);
  changed("approvals");
  emit({ task_id: t.id, kind: "approval", message: `✔ ${a.title} → ${status}${answer ? `: ${answer.slice(0, 300)}` : ""}` });
  if (action === "reject") { cancelTask(t.id); return; }

  let stage: Stage | undefined;
  switch (a.kind) {
    case "decision": {
      const f = path.join(dir, "answers.md");
      writeFileSync(f, `${readFileIn(dir, "answers.md")}\nSorular:\n${a.detail}\nCevap:\n${answer ?? "(onaylandı, ek cevap yok)"}\n`);
      stage = "analyze";
      break;
    }
    case "repro":
      resetRounds(t.id);
      resolveRepro(dir, action === "answer" ? (answer ?? "") : null);
      stage = action === "answer" ? "testWrite" : "implement";
      break;
    case "attention":
      resetRounds(t.id);
      if (answer?.trim()) stage = applyNote(dir, t.stage, answer.trim());
      break;
  }
  enqueue(t.id, stage && { stage });
}

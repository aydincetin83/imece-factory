import type { Task } from "./api.ts";

/** Önce bitmesi gereken işler: ekle / çıkar. */
export function Deps({ value, options, onChange, disabled }: { value: number[]; options: Task[]; onChange: (next: number[]) => void; disabled?: boolean }) {
  const free = options.filter((t) => !["done", "cancelled"].includes(t.status) && !value.includes(t.issue_number)).sort((a, b) => a.issue_number - b.issue_number);
  const name = (n: number) => { const t = options.find((x) => x.issue_number === n); return t ? `#${n} ${t.title.slice(0, 48)}${t.status === "done" ? " ✓ bitti" : ""}` : `#${n}`; };
  return (
    <div className="deps">
      <span className="muted">Önce bitmesi gerekenler</span>
      {value.map((n) => <button type="button" key={n} className="ghost" disabled={disabled} title="Bağı kaldır" onClick={() => onChange(value.filter((x) => x !== n))}>{name(n)} ✕</button>)}
      <select aria-label="Önce bitmesi gereken iş ekle" disabled={disabled} value="" onChange={(e) => onChange([...value, Number(e.target.value)])}>
        <option value="">+ iş ekle</option>
        {free.map((t) => <option key={t.id} value={t.issue_number}>{name(t.issue_number)}</option>)}
      </select>
    </div>
  );
}

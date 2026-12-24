import type { ReactNode } from "react";

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)]+)/g;
/** Satır içi kalın, kod ve bağlantı. HTML hiç yorumlanmaz: Issue metni düz veri olarak çizilir. */
function inline(s: string): ReactNode[] {
  return s.split(INLINE).map((x, i) => {
    if (x.startsWith("**") && x.length > 4) return <b key={i}>{inline(x.slice(2, -2))}</b>;
    if (x.startsWith("`") && x.length > 2) return <code key={i}>{x.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(x);
    if (link || /^https?:\/\//.test(x)) return <a key={i} href={link ? link[2] : x} target="_blank" rel="noreferrer">{link ? link[1] : x}</a>;
    return x;
  });
}

/** İnsan işinin metni: başlık, madde ve işaretlenebilir yapılacaklar. */
export function IssueText({ body, onCheck }: { body: string; onCheck: (line: number, text: string, done: boolean) => void }) {
  if (!body.trim()) return <p className="muted">Açıklama yok.</p>;
  return <>{body.split("\n").map((raw, i) => {
    const l = raw.replace(/\r$/, "");
    const item = /^\s*[-*] \[([ xX])\] (.*)$/.exec(l);
    if (item) {
      const on = item[1] !== " ";
      return <label key={i} className={`item ${on ? "on" : ""}`}><input type="checkbox" checked={on} onChange={() => onCheck(i, raw, !on)} /><span>{inline(item[2])}</span></label>;
    }
    const h = /^#{1,6} (.*)$/.exec(l), li = /^\s*[-*] (.*)$/.exec(l);
    if (h) return <h3 key={i}>{inline(h[1])}</h3>;
    if (li) return <ul key={i}><li>{inline(li[1])}</li></ul>;
    return l.trim() ? <p key={i}>{inline(l)}</p> : null;
  })}</>;
}

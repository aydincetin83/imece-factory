// Kaynak kilitleri: aynı portu/DB'yi kullanan adımlar (ör. sabit portlu tarayıcı testleri) sıraya girer.
const held = new Map<string, Promise<void>>();

export async function withLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort(); // sabit sıra: kilitlenme (deadlock) olmaz
  const releases: Array<() => void> = [];
  try {
    for (const k of sorted) {
      while (held.has(k)) await held.get(k);
      let release!: () => void;
      held.set(k, new Promise<void>((r) => (release = r)));
      releases.push(() => { held.delete(k); release(); });
    }
    return await fn();
  } finally {
    for (const r of releases.reverse()) r();
  }
}

export function heldLocks() { return [...held.keys()]; }

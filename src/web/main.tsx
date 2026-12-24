import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Agent, type Approval, type FEvent, type Meta, type Project, type Release, type Task } from "./api.ts";
import { Board } from "./pages/Board.tsx";
import { Agents } from "./pages/Agents.tsx";
import { Approvals } from "./pages/Approvals.tsx";
import { NewTask } from "./pages/NewTask.tsx";
import { Settings } from "./pages/Settings.tsx";
import { TaskDetail } from "./pages/TaskDetail.tsx";
import "./style.css";

type Tab = "board" | "agents" | "approvals" | "new" | "settings";

export type Store = {
  meta: Meta | null; tasks: Task[]; approvals: Approval[]; releases: Release[]; agents: Agent[]; projects: Project[]; feed: FEvent[];
  reload: () => void; openTask: (id: number) => void; openTab: (t: Tab) => void; toast: (m: string, err?: boolean) => void;
};

function App() {
  const [tab, setTab] = useState<Tab>("board");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [releases, setReleases] = useState<Release[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [feed, setFeed] = useState<FEvent[]>([]);
  const [openId, setOpenId] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Array<{ id: number; m: string; err?: boolean }>>([]);
  const [live, setLive] = useState(false);
  const liveListeners = useRef(new Set<(e: FEvent) => void>());

  const toast = useCallback((m: string, err?: boolean) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, m, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), err ? 8000 : 3500);
  }, []);

  const load = useCallback(async (what?: string) => {
    try {
      if (!what || what === "tasks") setTasks(await api.get<Task[]>("/api/tasks"));
      if (!what || what === "approvals" || what === "tasks") setApprovals(await api.get<Approval[]>("/api/approvals"));
      if (!what || what === "releases" || what === "tasks" || what === "projects") setReleases(await api.get<Release[]>("/api/releases"));
      if (!what || what === "agents") setAgents(await api.get<Agent[]>("/api/agents"));
      if (!what || what === "projects") { setProjects(await api.get<Project[]>("/api/projects")); setMeta(await api.get<Meta>("/api/meta")); }
    } catch (e) { toast((e as Error).message, true); }
  }, [toast]);

  useEffect(() => {
    void load();
    void api.get<FEvent[]>("/api/events/recent").then(setFeed).catch(() => {});
    const es = new EventSource("/api/stream");
    const timers = new Map<string, number>();
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false);
    es.addEventListener("changed", (m) => {
      const { what } = JSON.parse((m as MessageEvent).data) as { what: string };
      clearTimeout(timers.get(what));
      timers.set(what, window.setTimeout(() => void load(what), 250));
    });
    es.addEventListener("event", (m) => {
      const e = JSON.parse((m as MessageEvent).data) as FEvent;
      setFeed((f) => [...f.slice(-299), e]);
      liveListeners.current.forEach((fn) => fn(e));
    });
    const metaTimer = setInterval(() => void api.get<Meta>("/api/meta").then(setMeta).catch(() => {}), 30_000);
    return () => { es.close(); clearInterval(metaTimer); };
  }, [load]);

  const store: Store = { meta, tasks, approvals, releases, agents, projects, feed, reload: () => void load(), openTask: setOpenId, openTab: setTab, toast };
  const pending = approvals.length + releases.filter((r) => r.card?.ready && r.requireApproval && r.last?.status !== "running").length;
  const running = tasks.filter((t) => t.running).length;

  return (
    <div className="app">
      <header className="top">
        <div className="brand"><span className="logo">◆</span> Imece Factory</div>
        <nav>
          {([["board", "Pano"], ["agents", "Ajanlar"], ["approvals", "Onaylar"], ["new", "Yeni iş"], ["settings", "Ayarlar"]] as const).map(([k, l]) => (
            <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {l}{k === "approvals" && pending > 0 && <span className="badge">{pending}</span>}
              {k === "agents" && running > 0 && <span className="badge run">{running}</span>}
            </button>
          ))}
        </nav>
        <div className="status">
          <span className={`chip ${live ? "ok" : "bad"}`} title="Canlı bağlantı">{live ? "canlı" : "bağlantı yok"}</span>
          <span className={`chip ${meta?.github.loggedIn ? "ok" : "bad"}`} title={meta?.github.detail}>GitHub</span>
          <span className={`chip ${meta?.podman.ok ? "ok" : "warn"}`} title={meta?.podman.detail}>Podman</span>
          <label className={`autopilot ${meta?.autopilot ? "on" : ""}`} title="Açıkken boş yer oldukça kuyruktaki işleri öncelik sırasıyla kendisi başlatır; önkoşulu bitmemiş işi bekletir">
            <input type="checkbox" checked={!!meta?.autopilot} onChange={async (e) => {
              const on = e.target.checked; // beklemeden önce okunur: React kutuyu yanıt gelene dek eski haline döndürür
              try { await api.post("/api/autopilot", { on }); } catch (er) { toast((er as Error).message, true); return; }
              void load("projects");
              toast(on ? "Kuyruktan otomatik çekiliyor" : "Otomatik çekme kapalı; çalışan işler sürer");
            }} />
            Kuyruktan otomatik çek
          </label>
          <button className="ghost" onClick={async () => {
            const r = await api.post<{ lastError: string }>("/api/sync").catch((e) => { toast(e.message, true); return null; });
            if (r?.lastError) toast(r.lastError, true); else if (r) toast("GitHub ile eşitlendi");
          }}>Eşitle</button>
        </div>
      </header>
      {meta?.lastError && <div className="banner">{meta.lastError}</div>}
      <main>
        {tab === "board" && <Board s={store} />}
        {tab === "agents" && <Agents s={store} />}
        {tab === "approvals" && <Approvals s={store} />}
        {tab === "new" && <NewTask s={store} onDone={() => setTab("board")} />}
        {tab === "settings" && <Settings s={store} />}
      </main>
      {openId !== null && <TaskDetail id={openId} s={store} onClose={() => setOpenId(null)} subscribe={(fn) => { liveListeners.current.add(fn); return () => liveListeners.current.delete(fn); }} />}
      <div className="toasts">{toasts.map((t) => <div key={t.id} className={`toast ${t.err ? "err" : ""}`}>{t.m}</div>)}</div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

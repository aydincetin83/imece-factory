// Bağlı projeler: genel config'teki yol + projenin factory.yaml'ı + ekrandan yapılan ayarlar.
import { effectiveProject, loadGlobal, loadProjectFile, type ProjectConfig, type ProjectOverrides, type ResolvedProject } from "./config.ts";
import { getOverrides } from "./db.ts";

export type LoadedProject = { id: string; path: string; error?: string; cfg?: ResolvedProject; /** factory.yaml'daki hâli (ekran ayarları karışmamış). */ file?: ProjectConfig };

export function listProjects(): LoadedProject[] {
  return loadGlobal().projects.map((p) => {
    try {
      const file = loadProjectFile(p.path);
      return { id: p.id, path: p.path, file, cfg: effectiveProject(file, getOverrides(p.id) as ProjectOverrides) };
    } catch (e) {
      return { id: p.id, path: p.path, error: (e as Error).message };
    }
  });
}

export function project(id: string) {
  const p = listProjects().find((x) => x.id === id);
  if (!p) throw new Error(`proje yok: ${id}`);
  if (!p.cfg) throw new Error(`proje yapılandırması okunamadı: ${p.error}`);
  return { ...p, cfg: p.cfg };
}

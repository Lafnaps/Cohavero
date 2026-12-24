import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {readCatalogText} from './catalog-read-cache.ts';
import { modelConnections, connectionValid } from "./models.ts";
import type { Config } from "./config.ts";
import {requireProjectManifest, requireProjectRoot, resolveLaneKnowledge, listProjectManifestReads, resolveProjectIdentity} from './harness-runtime/project-manifest.ts';
import type { EntitySpec, Profile, Engine } from "./types.ts";
import {configuredGeminiProfiles} from "./gemini-profiles.ts";
export function header(file: string): Record<string, string> {
  return parseHeader(readCatalogText(file));
}
function parseHeader(text:string):Record<string,string> {
  const h: Record<string, string> = {};
  const block = text.match(/^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---/);
  for (const line of (block?.[1] || "").split(/\r?\n/)) {
    const m = line.match(/^([a-z_]+):\s*(.*?)\s*$/i);
    if (m) h[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return h;
}
function localNativeProfiles(cfg: Config, filterEngine?: 'codex' | 'claude'): Profile[] {
  const connections = modelConnections(cfg);
  return fs
    .readdirSync(cfg.userRoot, { withFileTypes: true })
    .filter(
      (x) =>
        x.isDirectory() &&
        /^\.(codex|claude)(-[\w-]+)?$/.test(x.name) &&
        (!filterEngine || x.name.startsWith('.' + filterEngine)),
    )
    .map((x) => {
      const engine: Engine = x.name.startsWith(".codex") ? "codex" : "claude";
      const dir = path.join(cfg.userRoot, x.name);
      const connection = connections.find((c) => c.profile === x.name);
      let model = "",
        effort = "medium";
      if (engine === "codex") {
        try {
          const config = fs.readFileSync(path.join(dir, "config.toml"), "utf8");
          model = config.match(/^model\s*=\s*"([^"\r\n]+)"/m)?.[1] || "";
          effort =
            config.match(/^model_reasoning_effort\s*=\s*"(\w+)"/m)?.[1] ||
            "medium";
        } catch {}
      }
      return {
        id: x.name,
        engine,
        path: dir,
        local: !!connection,
        label: connection?.label,
        provider: connection?.id || engine,
        hasLogin: connection
          ? connectionValid(cfg, connection)
          : fs.existsSync(
              path.join(
                dir,
                engine === "codex" ? "auth.json" : ".credentials.json",
              ),
            ),
        model,
        effort,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}

export function profilesForEngine(cfg: Config, engine: Engine): Profile[] {
  if (engine === "gemini") return configuredGeminiProfiles(cfg);
  return localNativeProfiles(cfg, engine);
}

export function profiles(cfg: Config): Profile[] {
  return [...localNativeProfiles(cfg), ...configuredGeminiProfiles(cfg)];
}
export function requireLocalEntity(_spec: EntitySpec) {}
function buildEntitySpec(
  cfg: Config,
  projectDir: string,
  projectId: string,
  charter: string,
  charterCount: number,
  selected?: Pick<EntitySpec, 'project' | 'entity' | 'charter'>,
): EntitySpec | null {
  try {
    const text = readCatalogText(charter),
      h = parseHeader(text);
    if (!h.entity || !h.workdir) return null;
    if (selected && h.entity !== selected.entity) return null;
    const engines = {} as EntitySpec["engines"];
    for (const engine of ["codex", "claude", "gemini"] as const) {
      const legacy = (h.engine || "claude") === engine;
      const val = (key: string) =>
        h[engine + "_" + key] ?? (legacy ? h[key] : "") ?? "";
      engines[engine] = {
        sessionId: val("session_id"),
        profile: val("home_profile"),
        model: val("model"),
        filter: val("profile_filter"),
      };
    }
    const available = fs.existsSync(h.workdir);
    return {
      id: h.entity_id || undefined,
      archived: ["true", "archived"].includes(h.archived || h.status || ""),
      project: projectId,
      entity: h.entity,
      title: h.title || h.entity,
      cwd: h.workdir,
      charter,
      ...resolveLaneKnowledge(projectDir, h.entity, h, charterCount),
      defaultEngine:
        (h.default_engine || h.engine) === "gemini" ? "gemini" : (h.default_engine || h.engine) === "codex" ? "codex" : "claude",
      lastEngine: ["codex", "claude", "gemini"].includes(h.last_engine)
        ? (h.last_engine as Engine)
        : undefined,
      description:
        (h.description || "").trim() ||
        text.match(/\*\*(?:Mandate|Role|Summary)\.\*\*\s*([^\r\n]+)/i)?.[1]?.trim() ||
        text.match(/^\*\*[^*\r\n]{1,32}\.\*\*\s*([^\r\n]+)/m)?.[1]?.trim() ||
        "",
      available,
      engines,
    };
  } catch {
    return null;
  }
}

export function entities(cfg: Config, selected?: Pick<EntitySpec,'project'|'entity'|'charter'>, onlyProjectId?: string): EntitySpec[] {
  if (!fs.existsSync(cfg.projects)) return [];
  if (selected) {
    // O(1) direct charter resolution without scanning sibling projects.
    // Preserves path-shape validation, symlink/junction containment, passport check,
    // sibling charter count for resolveLaneKnowledge, and fresh workdir/LAN enrollment.
    const projectsRoot = path.resolve(cfg.projects);
    const charterResolved = path.resolve(selected.charter);
    const rel = path.relative(projectsRoot, charterResolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [];
    const parts = rel.split(/[\\/]+/);
    if (parts.length !== 3) return [];
    const [dirName, entitiesDir, fileName] = parts;
    if (!dirName || dirName === '.' || dirName === '..' || dirName.startsWith('_')) return [];
    if (entitiesDir.toLowerCase() !== 'entities') return [];
    if (!fileName || !fileName.endsWith('.md')) return [];
    const projectDir = path.join(cfg.projects, dirName);
    const root = path.join(projectDir, 'Entities');
    const charter = path.join(root, fileName);
    if (path.resolve(root).toLowerCase() !== path.dirname(charterResolved).toLowerCase()) return [];
    try {
      const pStat = fs.lstatSync(projectDir);
      if (!pStat.isDirectory() || pStat.isSymbolicLink()) return [];
      const rStat = fs.lstatSync(root);
      if (!rStat.isDirectory() || rStat.isSymbolicLink()) return [];
      const cStat = fs.lstatSync(charter);
      if (!cStat.isFile() || cStat.isSymbolicLink()) return [];
      const realProjects = fs.realpathSync(projectsRoot);
      const realCharter = fs.realpathSync(charter);
      const realRel = path.relative(realProjects, realCharter);
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return [];
    } catch {
      return [];
    }
    const projectPassport = requireProjectManifest(projectDir);
    if (projectPassport.manifest.projectId !== selected.project) return [];
    const charterCount = fs.readdirSync(root).filter((x) => x.endsWith('.md')).length;
    const spec = buildEntitySpec(cfg, projectDir, projectPassport.manifest.projectId, charter, charterCount, selected);
    return spec ? [spec] : [];
  }
  const result: EntitySpec[] = [];
  // A scoped lookup must not depend on unrelated legacy projects having manifests.
  const only = onlyProjectId ? requireProjectRoot(cfg.projects, onlyProjectId).physicalProjectName : undefined;
  for (const dir of fs.readdirSync(cfg.projects, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith("_") || (only && dir.name !== only)) continue;
    const projectDir = path.join(cfg.projects, dir.name);
    const root = path.join(projectDir, "Entities");
    if (!fs.existsSync(root)) continue;
    const projectPassport = requireProjectManifest(projectDir);
    const mdFiles = fs.readdirSync(root).filter((x) => x.endsWith(".md"));
    const charterCount = mdFiles.length;
    for (const name of mdFiles) {
      const spec = buildEntitySpec(cfg, projectDir, projectPassport.manifest.projectId, path.join(root, name), charterCount);
      if (spec) result.push(spec);
    }
  }
  return result.sort(
    (a, b) =>
      a.project.localeCompare(b.project, "en") ||
      a.entity.localeCompare(b.entity, "en"),
  );
}

export interface ProjectSpec {
  id: string;
  name: string;
  manifestRevision: number;
  manifestSourceHash: string;
  manifestSource: string;
  description: string;
  status: string;
  registered: boolean;
  available: boolean;
  entry: string;
  entities: EntitySpec[];
  warnings: string[];
}
export function bindingToken(spec: EntitySpec, engine: Engine) {
  const b = spec.engines[engine];
  return JSON.stringify([spec.cwd, b.sessionId, b.profile, b.model]);
}
export interface ProjectSnapshot {
  projects: ProjectSpec[];
  entities: EntitySpec[];
  revision: string;
  checkedAt: string;
  error: string | null;
}
export interface WorkingProjectDirs {
  registry: Map<string, { description: string; status: string }>;
  discovered: string[];
  workingDirs: Set<string>;
}
export function discoverWorkingProjectDirs(cfg: Pick<Config, "projects">): WorkingProjectDirs {
  if (!fs.existsSync(cfg.projects))
    throw new Error("Projects vault is unavailable");
  const mapFile = path.join(cfg.projects, "PROJECT-MAP.md");
  const map = fs.existsSync(mapFile) ? fs.readFileSync(mapFile, "utf8") : "";
  const registry = new Map<string, { description: string; status: string }>();
  for (const line of map.split(/\r?\n/)) {
    const match = line.match(/^\|\s*\[\[Projects\/([^/]+)\//);
    if (!match) continue;
    const fields = line.replace(/\\\|/g, "¦").split("|");
    registry.set(match[1], {
      status: fields[2]?.trim() || "",
      description: fields[3]?.trim() || "",
    });
  }
  if (map && !registry.size)
    throw new Error(
      "PROJECT-MAP is temporarily empty or unreadable; previous catalog retained",
    );
  const discovered = fs
    .readdirSync(cfg.projects, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith("_") &&
        (fs.existsSync(path.join(cfg.projects, d.name, "Handoff.md")) ||
          fs.existsSync(path.join(cfg.projects, d.name, "Entities"))),
    )
    .map((d) => d.name);
  const pathKey = (name: string) =>
    process.platform === "win32" ? name.toLowerCase() : name;
  const workingByKey = new Map<string, string>();
  for (const name of discovered) {
    const k = pathKey(name);
    if (!workingByKey.has(k)) workingByKey.set(k, name);
  }
  for (const name of registry.keys()) {
    const k = pathKey(name);
    if (!workingByKey.has(k)) workingByKey.set(k, name);
  }
  return {
    registry,
    discovered,
    workingDirs: new Set(workingByKey.values()),
  };
}
export function projectSnapshot(cfg: Config): ProjectSnapshot {
  const { registry, workingDirs } = discoverWorkingProjectDirs(cfg);
  const registryByKey = new Map<string, { description: string; status: string }>();
  for (const [k, v] of registry.entries()) {
    const norm = process.platform === "win32" ? k.toLowerCase() : k;
    if (!registryByKey.has(norm)) registryByKey.set(norm, v);
  }
  const lookupRegistry = (dirName: string) =>
    registry.get(dirName) ??
    (process.platform === "win32" ? registryByKey.get(dirName.toLowerCase()) : undefined);
  const manifestReads = listProjectManifestReads(cfg.projects);
  for (const read of manifestReads) if (read.status === 'known' && resolveProjectIdentity(manifestReads, read.manifest.projectId).status === 'conflict')
    throw new Error('Multiple directories claim the same project UUID');
  const all = entities(cfg);
  const seenProjectIds = new Set<string>();
  const projects = [...workingDirs]
    .sort((a, b) => a.localeCompare(b, "ru"))
    .map((id) => {
      const dir = path.join(cfg.projects, id),
        entry = path.join(dir, "Handoff.md");
      const passport = requireProjectManifest(dir);
      const canonicalProjectId = passport.manifest.projectId.toLowerCase();
      if (seenProjectIds.has(canonicalProjectId))
        throw new Error('Multiple directories claim the same project UUID');
      seenProjectIds.add(canonicalProjectId);
      const es = all.filter((e) => e.project.toLowerCase() === passport.manifest.projectId.toLowerCase()),
        warnings: string[] = [];
      const entDir = path.join(dir, "Entities");
      if (fs.existsSync(entDir))
        for (const file of fs
          .readdirSync(entDir)
          .filter((f) => f.endsWith(".md"))) {
          const full = path.join(entDir, file),
            h = header(full);
          const projectMismatch =
            !!h.project &&
            (process.platform === "win32"
              ? h.project.toLowerCase() !== id.toLowerCase()
              : h.project !== id);
          if (
            !h.entity ||
            !h.workdir ||
            h.entity !== path.basename(file, ".md") ||
            projectMismatch
          )
            throw new Error(
              "Incomplete or inconsistent charter " +
                id +
                "/" +
                file +
                "; previous catalog retained",
            );
        }
      const regEntry = lookupRegistry(id);
      if (!regEntry)
        warnings.push("Project discovered on disk but missing from PROJECT-MAP");
      if (!fs.existsSync(entry)) warnings.push("Entry file Handoff.md is unavailable");
      return {
        id: passport.manifest.projectId,
        name: passport.manifest.name,
        manifestRevision: passport.manifest.revision,
        manifestSourceHash: passport.sourceHash,
        manifestSource: passport.sourcePath,
        status: regEntry?.status || '',
        description: passport.manifest.description.trim()
          ? passport.manifest.description
          : regEntry?.description || '',
        registered: !!regEntry,
        available: fs.existsSync(entry),
        entry,
        entities: es,
        warnings,
      };
    });
  const revision = createHash("sha256")
    .update(JSON.stringify(projects))
    .digest("hex");
  return {
    projects,
    entities: all,
    revision,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

// Only the small registry/charter layer is scanned; no Work, transcript or profile recursion.
export class ProjectCatalog {
  value: ProjectSnapshot = {
    projects: [],
    entities: [],
    revision: "",
    checkedAt: "",
    error: null,
  };
  constructor(private cfg: Config) {
    try {
      const saved = JSON.parse(
        fs.readFileSync(path.join(cfg.runtime, "project-catalog.json"), "utf8"),
      );
      if (saved.root === cfg.projects && saved.snapshot?.projects?.every((p: any) => typeof p.name === "string" && /^[0-9a-f-]{36}$/i.test(p.id))) this.value = saved.snapshot;
    } catch {}
    this.refresh();
  }
  refresh(): boolean {
    const before = this.value.revision + String(this.value.error);
    try {
      const next = projectSnapshot(this.cfg);
      if (
        this.value.projects.some((p) => p.registered) &&
        !next.projects.some((p) => p.registered)
      )
        throw new Error(
          "PROJECT-MAP is unavailable or empty; previous catalog retained",
        );
      if (next.revision !== this.value.revision || this.value.error) {
        const dest = path.join(this.cfg.runtime, "project-catalog.json");
        fs.writeFileSync(
          dest + ".next",
          JSON.stringify({ root: this.cfg.projects, snapshot: next }),
        );
        fs.renameSync(dest + ".next", dest);
      }
      this.value = next;
    } catch (e: any) {
      this.value = {
        ...this.value,
        checkedAt: new Date().toISOString(),
        error: e.message,
      };
    }
    return before !== this.value.revision + String(this.value.error);
  }
}

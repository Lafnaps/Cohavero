import fs from "node:fs";
import {requireProjectRoot} from './harness-runtime/project-manifest.ts';

import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import { projectSnapshot, entities } from "./catalog.ts";

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const conflict = (message: string) =>
  Object.assign(new Error(message), { status: 409 });
function safeName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)
  )
    throw new Error(
      "Name must use ASCII letters, digits, hyphens, or underscores, up to 80 characters",
    );
  return value;
}
function text(value: unknown, label: string, max: number) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > max ||
    /[\x00-\x1f]/.test(value)
  )
    throw new Error(
      label + ": enter a single-line text up to " + max + " characters",
    );
  return value.trim();
}
function ownPath(root: string, target: string) {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
    throw new Error("Path escapes the selected directory");
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
      throw new Error("Symbolic links inside a new entity path are not supported");
  }
}
// Atomic, no replacement: an existing charter can never be overwritten, including by another writer.
function createFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".aw-" + randomUUID() + ".tmp";
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx");
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(tmp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}
export function createEntity(cfg: Config, raw: any) {
  const id = String(raw.id || "");
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw new Error("Invalid creation ID");
  const project = String(raw.project ?? "");
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(project)) throw new Error("Project UUID is required");
  const
    entity = safeName(raw.entity);
  const title = text(raw.title, "Title", 120),
    purpose = text(raw.purpose, "Purpose", 2000);
  const engine =
    raw.engine === "claude"
      ? "claude"
      : raw.engine === "gemini"
        ? "gemini"
        : "codex";
  if (Object.hasOwn(raw, 'remote')) throw Error('Remote LAN hosts have been decommissioned');
  const request = { project, entity, title, purpose, engine },
    requestHash = hash(JSON.stringify(request));
  const receipts = path.join(cfg.runtime, "entity-creations");
  fs.mkdirSync(receipts, { recursive: true });
  const receiptFile = path.join(receipts, id + ".json");
  let receipt: any;
  if (fs.existsSync(receiptFile)) {
    receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
    if (receipt.requestHash !== requestHash)
      throw conflict("Creation ID already belongs to a different request");
    if (receipt.complete) {
      const existing = entities(cfg).find(
        (e) => e.project === project && e.entity === entity,
      );
      if (!existing)
        throw conflict(
          "Previously created entity was deleted or modified; automatic recreation is disabled",
        );
      return {
        entity: existing,
        duplicate: true,
        warning: receipt.warning || "",
      };
    }
  }
  const snapshot = projectSnapshot(cfg),
    p = snapshot.projects.find((p) => p.id === project);
  if (!p || !p.registered || !p.available)
    throw new Error("An available project from PROJECT-MAP with Handoff.md is required");
  // Read the current project entry before adding a role; keep the existing owner's state unchanged.
  fs.readFileSync(p.entry, "utf8");
  const {projectRoot: projectDir, physicalProjectName} = requireProjectRoot(cfg.projects, project);
  const
    entityDir = path.join(projectDir, "Entities", entity);
  const cwd = path.join(cfg.work, "sessions", "entities", physicalProjectName, entity);
  const charter = path.join(projectDir, "Entities", entity + ".md"),
    memory = path.join(entityDir, "memory");
  const restore = path.join(entityDir, "Handoff.md"),
    shim = path.join(projectDir, "RUN", "RUN-" + entity + ".cmd");
  if (
    !receipt &&
    (snapshot.entities.some(
      (e) => e.project === project && e.entity.toLowerCase() === entity.toLowerCase(),
    ) ||
      fs.existsSync(entityDir) ||
      fs.existsSync(cwd) ||
      fs.existsSync(shim) ||
      fs.existsSync(charter))
  )
    throw conflict(
      "Entity or its files already exist. Open it from the project list or choose a different name",
    );
  const slug = cwd.replace(/[:\\/]/g, "-");
  const created = receipt?.created || new Date().toISOString().slice(0, 10);
  const fields: Record<string, string> = {
    entity_id: id.toLowerCase(),
    entity,
    project: physicalProjectName,
    project_abbr: physicalProjectName,
    title,
    description: purpose,
    engine,
    default_engine: engine,
    model: "",
    run_kit_version: "3",
    workdir: cwd,
    memory_slug: slug,
    transcript_slug: slug,
    restore,
    memory_kit: memory,
    memory_backup: path.join(projectDir, "_archive", "memory-backup"),
    session_id: "",
    home_profile: "",
    gemini_session_id: "",
    gemini_home_profile: "",
    gemini_model: "",
    claude_session_id: "",
    claude_home_profile: "",
    claude_model: "",
    codex_session_id: "",
    codex_home_profile: "",
    codex_model: "",
    created,
  };
  const charterText =
    "---\n" +
    Object.entries(fields)
      .map(([k, v]) => k + ": " + v)
      .join("\n") +
    "\n---\n# " +
    title +
    "\n\n**Mandate.** " +
    purpose +
    "\n\n**Inputs.** Before starting work, read this charter, the shared project entry `" +
    p.entry +
    "`, your state `" +
    restore +
    "`, your memory `" +
    memory +
    "`, the project Inbox, and PROJECT-MAP.md. Project instructions and STORAGE.md are mandatory.\n\n" +
    "**Working data.** The current working directory is this entity's dedicated folder outside the project vault. Get paths to source repositories and live systems from the project entry; do not create a duplicate repository automatically.\n\n" +
    "**State and memory.** Maintain your own state in restore and memory in memory_kit. The shared project Handoff belongs to the lead entity; route new cross-cutting knowledge through Inbox.\n\n" +
    "**Save.** Update your state by replacing sections in place, update memory and its index, and route cross-cutting updates to the relevant Inbox files; then run the standard Save-WorkspaceEntity.ps1 command from bootstrap with Entity " +
    entity +
    ", Project " +
    physicalProjectName +
    ". No terminal RunFile is required for a web session.\n\n" +
    "**Communication.** Reply in the owner's language. Empty session IDs mean a fresh history; never claim another entity's session.\n";
  const files: [string, string][] = [
    [
      path.join(memory, "MEMORY.md"),
      "# Memory: " +
        entity +
        "\n\nIndex of role facts and pitfalls. Shared project files: `" +
        projectDir +
        "`.\n",
    ],
    [
      restore,
      "# " +
        title +
        " - state\n\n## Current task\n\nEntity created by the owner via Agent Workspace. Purpose: " +
        purpose +
        "\n\nShared project entry: `" +
        p.entry +
        "`. No initial task has been assigned yet.\n\n## Completed\n\nCharter, dedicated memory directory, and working directory created.\n\n## In-progress actions and processes\n\nNo runs yet.\n\n## Next steps\n\nRead the shared project entry and await the owner's assignment.\n\n## Blockers\n\nNone identified; selected account readiness is checked on launch.\n",
    ],
    [
      path.join(cwd, "AGENTS.md"),
      "# " +
        entity +
        "\n\nBefore starting work, read the charter `" +
        charter +
        "`, project entry `" +
        p.entry +
        "`, state `" +
        restore +
        "`, and project rules. Keep working files here; store durable knowledge in your project files memory and state.\n",
    ],
    [
      path.join(cwd, "CLAUDE.md"),
      "# " +
        entity +
        "\n\nInstructions are in AGENTS.md in this folder and in the charter `" +
        charter +
        "`.\n",
    ],
    // New entities are opened through the web. Keep the legacy shim collision
    // check above, but never create a terminal launcher or read an external kit.
    [charter, charterText], // Publish the discoverable charter only after its support files exist.
  ];
  for (const [file] of files)
    ownPath(file.startsWith(cwd) ? cfg.work : cfg.projects, file);
  if (!receipt) {
    receipt = {
      id,
      requestHash,
      created,
      files: files.map(([file, content]) => ({ file, sha256: hash(content) })),
      complete: false,
    };
    createFile(receiptFile, JSON.stringify(receipt));
  }
  // A retry may finish only its own exact files; it must not adopt somebody else's edits.
  if (
    JSON.stringify(receipt.files) !==
    JSON.stringify(
      files.map(([file, content]) => ({ file, sha256: hash(content) })),
    )
  )
    throw conflict(
      "Creation inputs changed; incomplete operation requires reconciliation",
    );
  for (const [file, content] of files) {
    if (fs.existsSync(file)) {
      if (hash(fs.readFileSync(file, "utf8")) !== hash(content))
        throw conflict("File changed after creation started: " + file);
    } else createFile(file, content);
  }
  let warning = "";
  try {
    const inbox = path.join(projectDir, "Inbox.md");
    ownPath(cfg.projects, inbox);
    const marker = "[WORKSPACE-ENTITY-" + id + "]";
    if (!fs.existsSync(inbox)) throw new Error("Inbox is missing");
    if (!fs.readFileSync(inbox, "utf8").includes(marker))
      fs.appendFileSync(
        inbox,
        "\n- [ ] " +
          new Date().toISOString() +
          " AgentWorkspace -> " +
          project +
          " " +
          marker +
          ": owner created entity " +
          entity +
          ' ("' +
          title +
          '"). Charter: Entities/' +
          entity +
          ".md; state/memory: Entities/" +
          entity +
          "/. Purpose: " +
          purpose +
          ". Existing entities are unchanged; no runs yet.\n",
      );
  } catch (e: any) {
    warning = "Entity created, but failed to write Inbox note: " + e.message;
  }
  receipt.complete = true;
  receipt.warning = warning;
  fs.writeFileSync(receiptFile + ".next", JSON.stringify(receipt));
  fs.renameSync(receiptFile + ".next", receiptFile);
  return {
    entity: entities(cfg).find(
      (e) => e.project === project && e.entity === entity,
    ),
    duplicate: false,
    warning,
  };
}

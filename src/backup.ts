import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { profiles } from "./catalog.ts";
import { modelConnections } from "./models.ts";
import { backupLocalNative, nativeBackupRequirements, createNativeBackupCapture, type NativeBackupOptions } from "./backup-local-native.ts";
import { resolveConversationNativeSourceAsync } from "./native-read.ts";
import {backupGeminiNative} from './backup-gemini-native.ts';
import { fileDigest } from "./data-limits.ts";
import {exportCanonicalStorageWorker,BACKUP_EXPORT_BUDGET_MS} from './backup-export-worker.ts';
import {trackBackupExport,type BackupRecoveryOwner} from './backup-recovery.ts';
import { workspaceDatabase, type Config } from "./config.ts";
import { isStrictStorageConfigured } from "./storage-routing.ts";
import { engineVersionsRoot, MANAGED_ENGINES, resolveEngineExecutable } from "./engine-versions.ts";
import type { Store } from "./store.ts";
import type {Conversation,Profile} from './types.ts';
import {backupDiagnosticSync,backupDiagnosticAsync} from './backup-diagnostics.ts';

export async function backupNativeHistory(cfg:Config,c:Conversation,all:Profile[],root:string,options:NativeBackupOptions={}) {
  return backupDiagnosticAsync('backup.native.local_attempt',async()=>{
  if(String(c.engine)==='gemini')return backupGeminiNative(cfg,c,root,options);
  const selected=all.find(p=>p.id===c.profile && p.engine===c.engine);
  if(!selected)throw Error('Backup: profile missing '+c.profile);
  // The destination must agree with the snapshotted conversation. A fresh chat
  // can still read its exact original account until RUN performs the first copy.
  // Use projection-free resolution so large compressed transcripts flow directly
  // into backupLocalNative's streaming verification without viewing size caps.
  const reading=await resolveConversationNativeSourceAsync(cfg,c,{signal:options.signal,deadline:options.deadline});
  const source=all.find(p=>p.id===reading.profile && p.engine===c.engine);
  if(!source)throw Error('Backup: source profile missing '+reading.profile);
  return backupLocalNative(c,source,{...selected,path:path.join(root,'native',selected.id)},path.join(root,'transfer-receipts'),options);
  });
}
export async function exportBackup(cfg: Config, store: Store,owner?:BackupRecoveryOwner,signal?:AbortSignal) {
  return backupDiagnosticAsync('backup.export',async()=>{
  const deadline=Date.now()+BACKUP_EXPORT_BUDGET_MS;
  const checkAborted=()=>{if(signal?.aborted)throw Object.assign(Error('Backup request aborted by client'),{code:'BACKUP_ABORTED'});};
  checkAborted();
  const parent = path.join(cfg.work, "backup-exports");
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink())
    throw Error("Backup export parent is linked");
  const root = path.join(
    cfg.work,
    "backup-exports",
    new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID(),
  );
  fs.mkdirSync(parent, { recursive: true });
  const realParent=fs.realpathSync(parent);
  fs.mkdirSync(root); // Exclusive ownership: never clean up a pre-existing export.
  const identity=fs.lstatSync(root,{bigint:true});
  let recovery:ReturnType<typeof trackBackupExport>;
  try {
    recovery=trackBackupExport(cfg,root,owner);
    const result=await writeExport(cfg,store,root,deadline,signal);
    checkAborted();
    if(Date.now()>deadline)throw Object.assign(Error('Backup export timeout'),{code:'BACKUP_TIMEOUT'});
    recovery?.ready();return result;
  } catch(error) {
    if((error as any)?.remoteChildMayBeAlive)throw error; // Do not mark ready/clean while a child may write.
    try {
      recovery?.ready(); // The exporter has stopped even when cleanup is refused.
      if(fs.existsSync(root)) {
        const current=fs.lstatSync(root,{bigint:true});
        if(current.isSymbolicLink() || !current.isDirectory() || current.dev!==identity.dev || current.ino!==identity.ino ||
          fs.lstatSync(parent).isSymbolicLink() || fs.realpathSync(parent)!==realParent ||
          fs.realpathSync(root)!==path.join(realParent,path.basename(root)))
          throw Error('Failed export cleanup target changed');
        await backupDiagnosticAsync('backup.export.cleanup',()=>fs.promises.rm(root,{recursive:true}));
      }
      recovery?.discard();
    } catch(cleanup) {
      throw new AggregateError([error,cleanup],'Backup failed; incomplete export could not be safely removed');
    }
    throw error;
  }
  });
}

function verifyHistoryCatalogStateForBackup(cfg: Config, snapshot: DatabaseSync): {present: false} {
  const setting = cfg.historyCatalog;
  if (setting && typeof setting === 'object' && setting.mode === 'retired') {
    const {receiptId, verifiedSha256} = setting;
    if (
      typeof receiptId !== 'string' ||
      !/^[\w.:-]{8,128}$/.test(receiptId) ||
      typeof verifiedSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(verifiedSha256)
    ) {
      throw Object.assign(Error('Invalid history catalog retirement config'), {
        code: 'HISTORY_CATALOG_RETIREMENT_INVALID',
        status: 409,
      });
    }
    if (!snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_store_meta'").get()) {
      throw Object.assign(Error('History catalog retirement receipt missing (no harness_store_meta)'), {
        code: 'HISTORY_CATALOG_RETIREMENT_MISSING',
        status: 409,
      });
    }
    const row = snapshot
      .prepare("SELECT value FROM harness_store_meta WHERE key='history_catalog_retirement'")
      .get() as {value: string} | undefined;
    if (!row) {
      throw Object.assign(Error('History catalog retirement receipt missing in workspace metadata'), {
        code: 'HISTORY_CATALOG_RETIREMENT_MISSING',
        status: 409,
      });
    }
    let stored: any;
    try {
      stored = JSON.parse(row.value);
    } catch {
      throw Object.assign(Error('History catalog retirement receipt JSON is invalid'), {
        code: 'HISTORY_CATALOG_RETIREMENT_INVALID',
        status: 409,
      });
    }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw Object.assign(Error('History catalog retirement receipt must be a JSON object'), {
        code: 'HISTORY_CATALOG_RETIREMENT_INVALID',
        status: 409,
      });
    }
    const contentMeta = snapshot
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_content_store'")
      .get()
      ? (snapshot.prepare('SELECT main_uuid FROM storage_content_store WHERE id=1').get() as
          | {main_uuid?: string}
          | undefined)
      : undefined;
    const coldMeta = snapshot
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_cold_store'")
      .get()
      ? (snapshot.prepare('SELECT main_uuid FROM storage_cold_store WHERE id=1').get() as
          | {main_uuid?: string}
          | undefined)
      : undefined;
    const expectedMainUuid = contentMeta?.main_uuid ?? coldMeta?.main_uuid;
    if (
      stored.mode !== 'retired' ||
      stored.receiptId !== receiptId ||
      stored.verifiedSha256 !== verifiedSha256 ||
      typeof stored.mainUuid !== 'string' ||
      !stored.mainUuid ||
      typeof expectedMainUuid !== 'string' ||
      !expectedMainUuid ||
      stored.mainUuid !== expectedMainUuid
    ) {
      throw Object.assign(Error('History catalog retirement receipt mismatch against workspace database'), {
        code: 'HISTORY_CATALOG_RETIREMENT_MISMATCH',
        status: 409,
      });
    }
    return {present: false as const};
  }

  const candidatePath = path.resolve(
    typeof setting === 'string'
      ? setting
      : path.join(cfg.databasePath ? path.dirname(cfg.databasePath) : cfg.runtime, 'history-catalog.sqlite'),
  );
  let existsOnDisk = false;
  try {
    fs.lstatSync(candidatePath);
    existsOnDisk = true;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existsOnDisk) {
    throw Object.assign(
      Error(
        `Active legacy historyCatalog exists at "${candidatePath}" without verified retirement; migrate and retire historyCatalog before exporting backup`,
      ),
      {code: 'HISTORY_CATALOG_NOT_RETIRED', status: 409},
    );
  }
  return {present: false as const};
}

async function writeExport(cfg:Config,store:Store,root:string,deadline:number,signal?:AbortSignal) {
  const checkAborted=()=>{
    if(signal?.aborted)throw Object.assign(Error('Backup request aborted by client'),{code:'BACKUP_ABORTED'});
    if(Date.now()>deadline)throw Object.assign(Error('Backup export timeout'),{code:'BACKUP_TIMEOUT'});
  };
  checkAborted();
  const workspaceSnapshotDest=path.join(root, "workspace.sqlite");
  await backupDiagnosticAsync('backup.workspace.snapshot',()=>store.snapshot(workspaceSnapshotDest,{signal,deadline}));
  checkAborted();
  const baselines = {present: false as const};
  let historyCatalog: {present: false} = {present: false};
  const snapshot = new DatabaseSync(path.join(root, "workspace.sqlite"), {
    readOnly: true,
  });
  const rows = (table: string) =>
    snapshot
      .prepare("SELECT data FROM " + table)
      .all()
      .map((r: any) => JSON.parse(r.data));
  let chats:any[],attachments:any[],engines:any[];
  let localRequirements:ReturnType<typeof nativeBackupRequirements>=[];
  try {
  historyCatalog = verifyHistoryCatalogStateForBackup(cfg, snapshot);
  localRequirements=nativeBackupRequirements(snapshot);
  chats = backupDiagnosticSync('backup.snapshot.conversations',()=>rows("conversations"));
  attachments = backupDiagnosticSync('backup.snapshot.attachments',()=>rows("attachments"));
  engines = backupDiagnosticSync('backup.snapshot.engines',()=>snapshot
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='engine_updates'",
    )
    .get()
    ? rows("engine_updates")
    : []);
  } finally { snapshot.close(); }
  let inventory: any[] = [];
  async function copy(from: string, relative: string) {
    checkAborted();
    const to = path.resolve(root, relative),contained=path.relative(root,to);
    if(!contained || contained==='..' || contained.startsWith('..'+path.sep) || path.isAbsolute(contained))
      throw Error('Backup destination escapes export');
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(from, to);
    inventory.push({ kind: "file", original: from, relative });
    return to;
  }
  async function tree(from: string, to: string, skip = new Set<string>()) {
    checkAborted();
    for (const d of await fs.promises.readdir(from, { withFileTypes: true })) {
      checkAborted();
      if (skip.has(d.name) || d.isSymbolicLink()) continue;
      const a = path.join(from, d.name),
        b = path.join(to, d.name);
      if (d.isDirectory()) await tree(a, b, skip);
      else await copy(a, b);
    }
  }
  await backupDiagnosticAsync('backup.attachments.copy',async()=>{for (const a of attachments)
    if(!a.storage)await copy(a.path, path.join("attachments", a.id, a.name));});
  const sessions = path.join(cfg.work, "sessions");
  await backupDiagnosticAsync('backup.sessions.copy',async()=>{if (fs.existsSync(sessions))
    await tree(sessions, "sessions", new Set(["node_modules", ".git", ".svn"]));});
  const all = backupDiagnosticSync('backup.profiles.read',()=>profiles(cfg));
  const engineRefs: any[] = [];
  await backupDiagnosticAsync('backup.engines.copy',async()=>{for (const s of engines) {
    const required = new Set(
      [
        s.baseline,
        s.desired,
        ...Object.values(s.profiles).flatMap((p: any) => [p.current, p.pin]),
      ].filter(Boolean),
    );
    for (const r of s.releases) {
      if (required.has(r.id) && !r.backup)
        throw Error("Engine backup is not yet confirmed: " + r.id);
      if (!r.backup) continue;
      await copy(
        path.join(r.directory, "engine-manifest.json"),
        path.join("engines", r.id, "engine-manifest.json"),
      );
      engineRefs.push({ id: r.id, engine: r.engine, ...r.backup });
    }
  }
  await fs.promises.mkdir(path.join(root, "engines"), { recursive: true });
  await fs.promises.writeFile(
    path.join(root, "engines", "index.json"),
    JSON.stringify(engineRefs, null, 2),
  );
  // S1S8-P1-06 + R2-P1-01: Archive S5 versioned engine folders and current.json pointers atomically
  // with SHA-256 manifest, ensuring pointer, manifest activeVersion, and archived binary ALWAYS match.
  const s5Root = engineVersionsRoot(cfg);
  const s5ManifestEntries: Array<{
    engine: string;
    activeVersion: string | null;
    files: Array<{ path: string; bytes: number; sha256: string }>;
  }> = [];
  if (fs.existsSync(s5Root)) {
    const collectS5Files = async (
      srcDir: string,
      relPrefix: string,
      out: Array<{ path: string; bytes: number; sha256: string }>,
      seen: Set<string>,
    ) => {
      for (const entry of await fs.promises.readdir(srcDir, { withFileTypes: true })) {
        checkAborted();
        if (
          entry.isSymbolicLink() ||
          entry.name.startsWith(".staging-") ||
          entry.name.startsWith(".removing-") ||
          entry.name.startsWith("current.json.tmp.")
        ) continue;
        if (entry.name === "current.json" && relPrefix.split("/").length === 3) continue;
        const srcFull = path.join(srcDir, entry.name);
        const relPosix = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await collectS5Files(srcFull, relPosix, out, seen);
        } else if (entry.isFile() && !seen.has(relPosix)) {
          const destFull = await copy(srcFull, relPosix.split("/").join(path.sep));
          const [st, sha256] = await Promise.all([
            fs.promises.stat(destFull),
            fileDigest(destFull, {signal, deadline}),
          ]);
          seen.add(relPosix);
          out.push({
            path: relPosix,
            bytes: st.size,
            sha256,
          });
        }
      }
    };
    for (const engine of MANAGED_ENGINES) {
      const engineDir = path.join(s5Root, engine);
      if (!fs.existsSync(engineDir) || !fs.statSync(engineDir).isDirectory()) continue;
      // 1) Snapshot current.json bytes FIRST so concurrent pointer switches cannot create a torn archive.
      const ptrPath = path.join(engineDir, "current.json");
      let ptrBytes: Buffer | null = null;
      let capturedVersion: string | null = null;
      let capturedExeRel: string | null = null;
      if (fs.existsSync(ptrPath) && fs.statSync(ptrPath).isFile()) {
        ptrBytes = await fs.promises.readFile(ptrPath);
        try {
          const parsed = JSON.parse(ptrBytes.toString("utf8"));
          if (typeof parsed?.version === "string" && parsed.version && typeof parsed?.executable === "string" && parsed.executable) {
            capturedVersion = parsed.version;
            capturedExeRel = parsed.executable.replace(/\\/g, "/").replace(/^\/+/, "");
          }
        } catch {}
      }
      // 2) Copy all non-staging version folders (excluding current.json which is written from captured bytes).
      const files: Array<{ path: string; bytes: number; sha256: string }> = [];
      const seen = new Set<string>();
      await collectS5Files(engineDir, `engines/s5/${engine}`, files, seen);
      // 3) If current.json pointed to an active version, verify its binary is present in the captured archive.
      if (ptrBytes && capturedVersion && capturedExeRel) {
        const expectedExePosix = `engines/s5/${engine}/${capturedVersion}/${capturedExeRel}`;
        if (!seen.has(expectedExePosix)) {
          const missingVersionDir = path.join(engineDir, capturedVersion);
          if (fs.existsSync(missingVersionDir) && fs.statSync(missingVersionDir).isDirectory()) {
            await collectS5Files(missingVersionDir, `engines/s5/${engine}/${capturedVersion}`, files, seen);
          }
        }
        if (!seen.has(expectedExePosix)) {
          throw Error(`Inconsistent S5 engine snapshot for ${engine}: active pointer ${capturedVersion} references missing file ${capturedExeRel}`);
        }
        const ptrRelPosix = `engines/s5/${engine}/current.json`;
        const ptrDest = path.resolve(root, ptrRelPosix.split("/").join(path.sep));
        await fs.promises.mkdir(path.dirname(ptrDest), { recursive: true });
        await fs.promises.writeFile(ptrDest, ptrBytes);
        seen.add(ptrRelPosix);
        files.push({
          path: ptrRelPosix,
          bytes: ptrBytes.length,
          sha256: createHash("sha256").update(ptrBytes).digest("hex"),
        });
      }
      if (files.length) {
        files.sort((a, b) => a.path.localeCompare(b.path));
        s5ManifestEntries.push({
          engine,
          activeVersion: capturedVersion,
          files,
        });
      }
    }
  }
  if (s5ManifestEntries.length) {
    await fs.promises.writeFile(
      path.join(root, "engines", "s5-manifest.json"),
      JSON.stringify({ version: 1, engines: s5ManifestEntries }, null, 2),
    );
  }
  });
  checkAborted();
  await backupDiagnosticAsync('backup.model_config.copy',async()=>{for (const connection of modelConnections(cfg))
    await copy(
      path.join(cfg.userRoot, connection.profile, "config.toml"),
      path.join("native", connection.profile, "config.toml"),
    );});
  checkAborted();
  await backupDiagnosticAsync('backup.runtime_state.copy',async()=>{for (const name of [
    "model-connections.json",
    "entity-creations",
    "model-creations",
    "run-transfers",
    "task-generations",
    "event-bodies",
  ]) {
    checkAborted();
    const from = path.join(name === "event-bodies" ? path.dirname(workspaceDatabase(cfg)) : cfg.runtime, name);
    if (fs.existsSync(from)) {
      if (fs.statSync(from).isDirectory())
        await tree(from, path.join("runtime-state", name));
      else await copy(from, path.join("runtime-state", name));
    }
  }
  });
  checkAborted();
  const canonical=await backupDiagnosticAsync('backup.canonical_storage.export',()=>exportCanonicalStorageWorker({
    snapshot:workspaceSnapshotDest,root,dataRoot:path.dirname(workspaceDatabase(cfg)),inventory,
  },{signal,deadline}));
  checkAborted();
  const canonicalStorage=canonical.canonicalStorage;
  inventory=canonical.inventory;
  const remoteNative:unknown[]=[];
  const localNative:Awaited<ReturnType<typeof backupNativeHistory>>[]=[];
  const nativeCapture=createNativeBackupCapture(path.join(root,'native'));
  for (const c of chats) {
    checkAborted();
    if (c.nativeId && !c.executionHostId && !cfg.testMode) {
      localNative.push(await backupNativeHistory(cfg,c,all,root,{deadline,requirements:localRequirements,capture:nativeCapture,signal}));
    }
  }
  if (!cfg.testMode) {
    const normPath = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
    for (const r of localRequirements) {
      if (!r.mutationProofRequired) continue;
      const verified =
        nativeCapture.verifiedRequirements.has(r) ||
        Array.from(nativeCapture.entries.values()).some(
          (e) => e.nativeId === r.nativeId && normPath(e.file) === normPath(r.file),
        );
      if (!verified) {
        throw Error(
          `Snapshot-required unarchived native generation unverified after ${r.mutationProofRequired} (${r.engine}/${r.profile}/${r.nativeId}: ${r.bytes} bytes)`,
        );
      }
    }
  }
  const source = fileURLToPath(new URL("..", import.meta.url));
  const releaseManifest=path.join(source,'release-manifest.json');
  const compactSource=fs.existsSync(releaseManifest)&&JSON.parse(fs.readFileSync(releaseManifest,'utf8')).kind==='cohavero-compact-release';
  await backupDiagnosticAsync('backup.source.copy',()=>tree(
    source,
    "source",
    new Set([
      ...(compactSource?[]:["node_modules", "dist"]),
      ".svn",
      ".git",
      "test-results",
      "playwright-report",
    ]),
  ));
  await backupDiagnosticAsync('backup.web.copy',()=>tree(cfg.assets, "web"));
  checkAborted();
  await fs.promises.writeFile(
    path.join(root, "config.json"),
    JSON.stringify(cfg, null, 2),
  );
  await fs.promises.writeFile(
    path.join(root, "restore-map.json"),
    JSON.stringify(
      {
        version: 2,
        baselines,
        historyCatalog,
        canonicalStorage,
        sqliteStorage:canonical.sqliteStorage,
        remoteNative,
        localNative,
        localNativeVersion: 2,
        sourceStorageMode: isStrictStorageConfigured(cfg) ? "strict" : "portable",
        createdAt: new Date().toISOString(),
        conversations: chats.map((c) => ({
          id: c.id,
          nativeId: c.nativeId,
          profile: c.profile,
          engine: c.engine,
          cwd: c.cwd,
          runFile: c.runFile,
          status: c.status,
          executionHostId:c.executionHostId ?? null,
          installationId:null,
          workspaceBindingId:null,
        })),
        files: inventory,
      },
      null,
      2,
    ),
  );
  const manifest: any[] = [];
  async function scan(dir: string) {
    checkAborted();
    for (const d of await fs.promises.readdir(dir, { withFileTypes: true })) {
      checkAborted();
      const f = path.join(dir, d.name);
      if (d.isDirectory()) await scan(f);
      else {
        const bytes = (await fs.promises.stat(f)).size;
        manifest.push({
          path: path.relative(root, f).replaceAll("\\", "/"),
          bytes,
          sha256: await fileDigest(f, {signal, deadline}),
        });
      }
    }
  }
  await backupDiagnosticAsync('backup.manifest.hash',()=>scan(root));
  checkAborted();
  await fs.promises.writeFile(
    path.join(root, "manifest.json"),
    JSON.stringify({ version: 1, files: manifest }, null, 2),
  );
  return {
    root,
    files: manifest.length,
    bytes: manifest.reduce((n, x) => n + x.bytes, 0),
  };
}

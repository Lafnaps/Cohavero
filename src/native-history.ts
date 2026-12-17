import fs from "node:fs";
export {prepareNativeContinuation,inspectNativeContinuation,verifyNativeContinuation} from './native-continuation.ts';
import {requireGeminiHistory} from "./gemini-protocol.ts";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Profile, Conversation } from "./types.ts";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function walk(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const result: string[] = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (d.isSymbolicLink()) continue;
    const p = path.join(root, d.name);
    if (d.isDirectory()) result.push(...walk(p));
    else if (d.name.endsWith(".jsonl")) result.push(p);
  }
  return result;
}
export function nativeFile(profile: Profile, id: string): string {
  if(profile.engine==="gemini")return requireGeminiHistory(profile,id);
  if (!uuid.test(id)) throw new Error("Invalid native session ID");
  const root = path.join(
    profile.path,
    profile.engine === "codex" ? "sessions" : "projects",
  );
  const files = walk(root).filter((p) =>
    profile.engine === "codex"
      ? path.basename(p).endsWith("-" + id + ".jsonl")
      : path.basename(p) === id + ".jsonl",
  );
  if (files.length !== 1)
    throw new Error("Native history missing or ambiguous: " + id);
  return files[0];
}
function stableBytes(file: string): Buffer {
  const before = fs.statSync(file);
  const bytes = fs.readFileSync(file);
  const after = fs.statSync(file);
  if (
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    bytes.length !== after.size
  )
    throw new Error("Native history is still being written");
  return bytes;
}
function hash(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

/** Account selection is not permission to replace a different native branch. */
export function assertNativeTransferDestination(c: Conversation, source: Profile, target: Profile) {
  if (!c.nativeId || source.id === target.id) return;
  if(c.engine==="gemini")throw Error("Gemini cross-profile native migration is not verified");
  const sourceFile = nativeFile(source, c.nativeId);
  const root = path.join(target.path, target.engine === 'codex' ? 'sessions' : 'projects');
  const targets = walk(root).filter(p => target.engine === 'codex'
    ? path.basename(p).endsWith('-' + c.nativeId + '.jsonl') : path.basename(p) === c.nativeId + '.jsonl');
  if (!targets.length) return;
  const conflict = () => Object.assign(Error('The selected account already has history for this session and branch match is unverified. Histories were preserved; choose which branch to continue first. Nothing was overwritten.'),
    {status:409, code:'NATIVE_BRANCH_CONFLICT'});
  if (targets.length !== 1 || fs.statSync(sourceFile).size !== fs.statSync(targets[0]).size) throw conflict();
  // Legacy synchronous callers must not hash multi-gigabyte journals on the
  // manager event loop. Web account controls use prepareNativeContinuation.
  if(fs.statSync(sourceFile).size>16*1024*1024)throw conflict();
  const stableHash = (file:string) => {
    const before=fs.statSync(file), digest=createHash('sha256'), fd=fs.openSync(file,'r'), buffer=Buffer.alloc(256*1024);
    try {let n;while((n=fs.readSync(fd,buffer,0,buffer.length,null))>0)digest.update(buffer.subarray(0,n));}
    finally {fs.closeSync(fd);}
    const after=fs.statSync(file);
    if(before.size!==after.size || before.mtimeMs!==after.mtimeMs)throw Error('History is changing; wait for the current turn to finish.');
    return digest.digest('hex');
  };
  if(stableHash(sourceFile)!==stableHash(targets[0]))throw conflict();
}
function publish(file: string, bytes: Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".workspace-" + randomUUID();
  fs.writeFileSync(tmp, bytes, { flag: "wx" });
  const fd = fs.openSync(tmp, "r+");
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
  if (hash(fs.readFileSync(file)) !== hash(bytes))
    throw new Error("Native history copy failed verification");
}
export function transferHistory(
  c: Conversation,
  source: Profile,
  target: Profile,
  work: string,
) {
  if(c.engine==="gemini")throw Error("Gemini SQLite history must not be copied as JSONL");
  if (source.engine !== target.engine || source.engine !== c.engine)
    throw new Error("Cross-engine transfer is forbidden");
  if (!c.nativeId) throw new Error("No native session to transfer");
  const sourceFile = nativeFile(source, c.nativeId);
  const bytes = stableBytes(sourceFile);
  if (source.engine === "codex") {
    const first = JSON.parse(
      bytes.subarray(0, bytes.indexOf(10)).toString("utf8"),
    );
    if (first.type !== "session_meta" || first.payload.id !== c.nativeId)
      throw new Error("Native header ID mismatch");
  }
  const relative = path.relative(source.path, sourceFile);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("Invalid native path");
  const dest = path.join(target.path, relative);
  const evidence = path.join(work, "profile-transfers", randomUUID());
  fs.mkdirSync(evidence, { recursive: true });
  if (fs.existsSync(dest)) {
    const old = stableBytes(dest);
    fs.writeFileSync(path.join(evidence, "destination-before.jsonl"), old);
  }
  publish(dest, bytes);
  const descendants: any[] = [];
  if (source.engine === "codex") {
    const candidates = walk(path.join(source.path, "sessions"))
      .map((file) => {
        const fd = fs.openSync(file, "r");
        const head = Buffer.alloc(128 * 1024);
        let count = 0;
        try {
          count = fs.readSync(fd, head);
        } finally {
          fs.closeSync(fd);
        }
        const end = head.subarray(0, count).indexOf(10);
        if (end < 0) return null;
        try {
          const p = JSON.parse(head.subarray(0, end).toString("utf8")).payload;
          return {
            file,
            id: p.id,
            parent:
              p.parent_thread_id ||
              p.source?.subagent?.thread_spawn?.parent_thread_id,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as { file: string; id: string; parent: string }[];
    const family = new Set([c.nativeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const child of candidates)
        if (family.has(child.parent) && !family.has(child.id)) {
          family.add(child.id);
          changed = true;
        }
    }
    for (const child of candidates.filter(
      (x) => x.id !== c.nativeId && family.has(x.id),
    )) {
      const content = stableBytes(child.file),
        destination = path.join(
          target.path,
          path.relative(source.path, child.file),
        );
      if (fs.existsSync(destination))
        fs.writeFileSync(
          path.join(evidence, child.id + "-before.jsonl"),
          stableBytes(destination),
        );
      publish(destination, content);
      descendants.push({
        id: child.id,
        parent: child.parent,
        destination,
        sha256: hash(content),
        bytes: content.length,
      });
    }
  }
  // Claude keeps subagent transcripts and session assets beside its root transcript.
  if (source.engine === "claude") {
    const side = sourceFile.slice(0, -6);
    if (fs.existsSync(side)) {
      const copy = (from: string, to: string) => {
        for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
          if (entry.isSymbolicLink())
            throw new Error("Linked native sidecar requires explicit recovery");
          const a = path.join(from, entry.name),
            b = path.join(to, entry.name);
          if (entry.isDirectory()) {
            fs.mkdirSync(b, { recursive: true });
            copy(a, b);
          } else publish(b, stableBytes(a));
        }
      };
      copy(side, dest.slice(0, -6));
    }
  }
  const receipt = {
    sessionId: c.nativeId,
    engine: c.engine,
    source: source.id,
    target: target.id,
    sourceFile,
    destination: dest,
    sha256: hash(bytes),
    bytes: bytes.length,
    descendants,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(evidence, "receipt.json"),
    JSON.stringify(receipt, null, 2),
  );
  return receipt;
}
// PowerShell/remote boundaries retain the deterministic code in text even when
// Error properties cannot cross the process boundary (e.g. an FS ETIMEDOUT).
const nativeHistoryFailure=(error:any)=>error?.nativeHistory===true||/\bCodexNativeHistory[A-Za-z]+:/.test(String(error?.message||error||''));
export function isTransportFailure(error: any): boolean {
  if(nativeHistoryFailure(error))return false;
  const info = error?.codexErrorInfo;
  const code = (
    typeof info === "string"
      ? info
      : Object.keys(info || {})[0] || error?.code || ""
  )
    .replace(/_/g, "")
    .toLowerCase();
  const status = (
    typeof info === "object" ? (Object.values(info || {})[0] as any) : null
  )?.httpStatusCode;
  if (status === 401 || status === 403 || status === 429) return false;
  if (
    [
      "responsestreamdisconnected",
      "responsestreamconnectionfailed",
      "responsetoomanyfailedattempts",
    ].includes(code)
  )
    return true;
  if (
    code === "httpconnectionfailed" &&
    (!status || status === 408 || status >= 500)
  )
    return true;
  return /ECONNRESET|ETIMEDOUT|temporarily unavailable|network error|stream disconnected|idle timeout waiting for (?:websocket|sse)/i.test(
    String(error?.message || "") + " " + String(error?.additionalDetails || ""),
  );
}
export function classifyFailure(
  error: any,
): "quota" | "auth" | "transient" | "other" {
  if(nativeHistoryFailure(error))return 'other';
  const code =
    typeof error?.codexErrorInfo === "string"
      ? error.codexErrorInfo
      : error?.code || "";
  const message = String(error?.message || error || "");
  if (
    code === "unauthorized" ||
    /\b(unauthorized|authentication_error|invalid_api_key)\b|not logged in|please (?:run|log in)/i.test(
      message,
    )
  )
    return "auth";
  if (
    ["usageLimitExceeded", "rateLimitExceeded"].includes(code) ||
    /usage limit|rate_limit_error|you.ve hit your limit|quota exceeded/i.test(
      message,
    )
  )
    return "quota";
  if (
    isTransportFailure(error) ||
    ["serverOverloaded", "internalServerError"].includes(code) ||
    /ECONNRESET|ETIMEDOUT|temporarily unavailable|network error/i.test(message)
  )
    return "transient";
  return "other";
}
export function hasUnfinishedTools(thread: any): boolean {
  for (const turn of thread?.turns || [])
    for (const item of turn.items || []) {
      if (item.type === "userMessage" || item.type === "agentMessage") continue;
      if (["inProgress", "running", "pending"].includes(item.status))
        return true;
      if (
        item.agentsStates &&
        Object.values(item.agentsStates).some((x: any) =>
          ["running", "pendingInit"].includes(x.status),
        )
      )
        return true;
    }
  return false;
}
export function findMessageTurn(thread: any, messageId: string): any | null {
  return (
    (thread?.turns || []).find((turn: any) =>
      (turn.items || []).some(
        (item: any) =>
          item.type === "userMessage" &&
          (item.clientId === messageId ||
            (item.content || []).some(
              (p: any) =>
                typeof p.text === "string" &&
                p.text.includes(
                  "[AgentWorkspace message_id=" + messageId + "]",
                ),
            )),
      ),
    ) || null
  );
}

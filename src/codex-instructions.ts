import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const uncertain = () => new Error("Codex developer instructions update is unconfirmed. Reconciliation is required; automatic re-insertion and starting a new turn are disallowed.");

// A receipt records a successful protocol operation, not model comprehension.
// No native history or instruction text is stored or edited here. The pending
// file is deliberately durable: timeout, crash and malformed ACK cannot replay
// a history mutation on the next adapter/process start, even with different text.
export class CodexInstructions {
  private file: string;
  private pending: string;
  private key: string;
  constructor(runtime: string, profilePath: string, threadId: string) {
    this.key = hash(JSON.stringify([path.resolve(profilePath), threadId]));
    const dir = path.join(runtime, "codex-instructions");
    fs.mkdirSync(dir, {recursive: true});
    this.file = path.join(dir, this.key + ".json");
    this.pending = path.join(dir, this.key + ".pending.json");
  }
  async ensure(text: string, deliver: () => Promise<void>, guard: () => void) {
    guard();
    const digest = hash(text);
    let fd: number;
    try { fd = fs.openSync(this.pending, "wx"); }
    catch (error: any) { if (error.code === "EEXIST") throw uncertain(); throw error; }
    try {
      fs.writeFileSync(fd, JSON.stringify({version: 1, key: this.key, hash: digest}));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    let receipt: unknown;
    let present = true;
    try { receipt = JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch (error: any) { if (error.code !== "ENOENT") throw uncertain(); present = false; }
    // Only ENOENT means absent. Falsy JSON and coerced fields cannot authorize
    // a history mutation; invalid existing receipts retain the pending fence.
    if (present) {
      if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) throw uncertain();
      const value = receipt as Record<string, unknown>;
      if (typeof value.version !== "number" || value.version !== 1 ||
          typeof value.key !== "string" || value.key !== this.key ||
          typeof value.hash !== "string" || !/^[a-f0-9]{64}$/.test(value.hash)) throw uncertain();
      if (value.hash === digest) {
        fs.unlinkSync(this.pending);
        return 'retained_receipt' as const;
      }
    }
    await deliver();
    guard();
    const temp = this.file + "." + randomUUID() + ".tmp";
    const output = fs.openSync(temp, "wx");
    try {
      fs.writeFileSync(output, JSON.stringify({version: 1, key: this.key, hash: digest}));
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
    fs.renameSync(temp, this.file);
    fs.unlinkSync(this.pending);
    return 'accepted' as const;
  }
}

export function currentInstructions(text: string) {
  return "Current AgentWorkspace instructions. This block replaces only previously generated AgentWorkspace launch and workflow instructions in this session. All other instructions and history remain unchanged.\n\n" + text;
}

import fs from "node:fs";
import { createHash } from "node:crypto";
import { conversationNativeFile } from "./native-read.ts";
import { transcriptMessage } from "./workspace-insights.ts";
import { nativeHistoryIndexes, type NativeIndexStatus } from "./native-history-index.ts";
import type { Config } from "./config.ts";
import type { Conversation } from "./types.ts";

const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
const chunkSize = 256 * 1024,
  maxLine = 2 * 1024 * 1024;
const files = new Map<string, { file: string; profile: string; until: number }>();
const progressPageCache = new Map<string, any>();
const PROGRESS_CACHE_MAX = 24;
type Cursor = {
  source: string;
  end: number;
  size: number;
  stamp: number;
  claudeTools?: string[];
  indexEpoch?: string;
};

// Public progress text only. Never expose reasoning or tool arguments.
export function progressRecords(row: any, toolMessage = false) {
  if (
    row.type === "response_item" &&
    row.payload?.role === "assistant" &&
    row.payload.phase === "commentary"
  ) {
    const message = transcriptMessage(row);
    return message
      ? [{ ...message, itemId: row.payload.id || "", part: 0 }]
      : [];
  }
  const content = row.message?.content;
  if (
    row.type !== "assistant" ||
    !Array.isArray(content) ||
    !(
      toolMessage ||
      row.message.stop_reason === "tool_use" ||
      content.some((b: any) => b.type === "tool_use")
    )
  )
    return [];
  return content.flatMap((block: any, index: number) => {
    if (block.type !== "text") return [];
    const message = transcriptMessage({
      ...row,
      message: { ...row.message, content: [block] },
    });
    return message
      ? [
          {
            ...message,
            phase: "commentary",
            itemId: row.uuid ? row.uuid + "-" + index : "",
            part: index,
          },
        ]
      : [];
  });
}

// A read-only projection. Never insert old owner prompts into the work queue.
// The conversation's binding is authoritative, even before Save-Entity updates its charter.
export async function chatHistory(
  cfg: Config,
  c: Conversation,
  encoded = "",
  budget = 16 * 1024 * 1024,
  mode: "history" | "progress" | "timeline" | "terminal" = "history",
  options: {indexStatusOnly?:boolean} = {},
) {
  const empty = { messages: [], cursor: null, hasMore: false };
  if (!c.nativeId) return empty;
  if (!new RegExp("^\\." + c.engine + "(?:-[\\w-]+)?$").test(c.profile))
    throw Error("Invalid history profile");
  const cutoff = Date.parse(c.createdAt);
  if (!Number.isFinite(cutoff)) throw Error("Web chat start time is unknown");
  const key = c.profile + ":" + c.nativeId;
  const lookupKey = [cfg.userRoot,key,c.canonicalBinding,c.runFile,c.nativePath].join(':');
  let cached = files.get(lookupKey);
  if (!cached || cached.until < Date.now() || !fs.existsSync(cached.file)) {
    cached = {
      ...conversationNativeFile(cfg,c),
      until: Date.now() + 60000,
    };
    files.set(lookupKey, cached);
    while (files.size > 32) files.delete(files.keys().next().value!);
  }
  let cursor: Cursor | undefined;
  if (encoded) {
    try {
      if (encoded.length > (mode === "progress" ? 4096 : 1024)) throw Error();
      cursor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (
        !cursor ||
        !Number.isSafeInteger(cursor.end) ||
        cursor.end < 0 ||
        !Number.isSafeInteger(cursor.size) ||
        cursor.size < cursor.end ||
        !Number.isFinite(cursor.stamp) ||
        (cursor.indexEpoch !== undefined && (typeof cursor.indexEpoch !== 'string' || cursor.indexEpoch.length > 100)) ||
        (cursor.claudeTools !== undefined &&
          (!Array.isArray(cursor.claudeTools) ||
            cursor.claudeTools.length > 16 ||
            cursor.claudeTools.some(
              (id) => typeof id !== "string" || id.length > 100,
            )))
      )
        throw Error();
    } catch {
      throw Error("Invalid history cursor");
    }
  }
  const fd = await fs.promises.open(cached.file, "r");
  try {
    const stat = await fd.stat();
    if (!stat.size) return empty;
    const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    await fd.read(header, 0, header.length, 0);
    const newline = header.indexOf(10);
    if (c.engine === "codex") {
      if (newline < 0) throw Error("History header has not been written yet");
      const meta = JSON.parse(header.subarray(0, newline).toString("utf8"));
      if (meta.type !== "session_meta" || meta.payload?.id !== c.nativeId)
        throw Error("History belongs to a different session");
    }
    const source = hash(
      JSON.stringify([
        c.id,
        key,
        c.createdAt,
        cached.file,
        stat.ino,
        stat.birthtimeMs,
        hash(header.subarray(0, Math.max(0, newline))),
        ...(mode !== "history" ? [mode] : []),
      ]),
    );
    if (
      cursor &&
      (cursor.source !== source ||
        stat.size < cursor.size ||
        (stat.size === cursor.size && stat.mtimeMs !== cursor.stamp))
    )
      throw Error("History file changed. Reload history from the beginning.");
    const size = cursor?.size ?? stat.size,
      stamp = cursor?.stamp ?? stat.mtimeMs;
    const progressCacheKey =
      mode === "progress"
        ? JSON.stringify([source, size, stamp, stat.size, stat.mtimeMs, cutoff, encoded || "", budget])
        : "";
    if (progressCacheKey) {
      const hit = progressPageCache.get(progressCacheKey);
      if (hit) {
        progressPageCache.delete(progressCacheKey);
        progressPageCache.set(progressCacheKey, hit);
        return structuredClone(hit);
      }
    }
    let nativeIndex:NativeIndexStatus|undefined;
    if(cfg.cache && (mode === 'history' || mode === 'timeline')) {
      const indexed=await nativeHistoryIndexes.page(
        {cache:cfg.cache,file:cached.file,engine:c.engine,nativeId:c.nativeId},
        {end:cursor?.end??size,size,cutoff,mode,budget,epoch:cursor?.indexEpoch,statusOnly:options.indexStatusOnly},
      );
      nativeIndex=indexed.status;
      if(options.indexStatusOnly)return {...empty,nativeIndex};
      if(indexed.lines) {
        const messages=indexed.lines.map(({start,line})=>{
          const message=transcriptMessage(JSON.parse(line),true)!;
          return {...message,text:message.text,position:start,id:'native:'+hash(key+':'+start+':'+line)};
        }).reverse();
        const after=await fd.stat();
        if(after.size<size || (after.size===stat.size && after.mtimeMs!==stat.mtimeMs))throw Error('History file changed while reading');
        const resume=indexed.resume||0,skippedOversized=indexed.skippedOversized||0;
        return {
          messages,hasMore:resume>0,
          cursor:resume>0?Buffer.from(JSON.stringify({source,end:resume,size,stamp,indexEpoch:nativeIndex.epoch})).toString('base64url'):null,
          sessionId:c.nativeId,profile:c.profile,sourceProfile:cached.profile,
          snapshot:{source,size,stamp},skippedOversized,sourceFile:cached.file,nativeIndex,
          warning:skippedOversized?`Quick view skipped entries larger than 2 MiB. The full source is saved on the server: ${cached.file}`:'',
        };
      }
    }
    if(options.indexStatusOnly)return {...empty,nativeIndex:{state:'unavailable' as const,scannedBytes:0,totalBytes:size}};
    let pos = cursor?.end ?? size,
      resume = pos,
      readBytes = 0;
    let pending = Buffer.alloc(0),
      oversized = false,
      discardTail = true;
    const messages: any[] = [];
    let skippedOversized=0;
    const claudeTools = new Set(cursor?.claudeTools || []);
    const consume = (prefix: Buffer, start: number) => {
      if(!discardTail && (oversized || prefix.length+pending.length>maxLine))skippedOversized++;
      if (
        !discardTail &&
        !oversized &&
        prefix.length + pending.length <= maxLine
      ) {
        const line = Buffer.concat([prefix, pending]).toString("utf8");
        try {
          const row = JSON.parse(line),
            message = transcriptMessage(row, mode !== 'progress');
          if (mode === "progress") {
            const group =
              row.type === "assistant" &&
              typeof row.message?.id === "string" &&
              row.message.id.length <= 100
                ? row.message.id
                : "";
            if (
              group &&
              (row.message.stop_reason === "tool_use" ||
                row.message.content?.some?.((b: any) => b.type === "tool_use"))
            ) {
              claudeTools.add(group);
              while (claudeTools.size > 16)
                claudeTools.delete(claudeTools.values().next().value!);
            }
            for (const entry of progressRecords(
              row,
              !!group && claudeTools.has(group),
            ).reverse()) {
              if (Date.parse(entry.createdAt) >= cutoff)
                messages.push({
                  ...entry,
                  text: entry.text,
                  order: [0, start, entry.part],
                  id: entry.itemId
                    ? "native-" + entry.itemId
                    : "record:" +
                      hash(key + ":" + start + ":" + line + ":" + entry.part),
                });
            }
            // Native records are chronological; the managed chat begins at cutoff.
            if (
              message &&
              Number.isFinite(Date.parse(message.createdAt)) &&
              Date.parse(message.createdAt) < cutoff
            )
              resume = 0;
          }
          // New web messages already have durable delivery state and authors in SQLite.
          if (
            mode !== "progress" &&
            message &&
            (mode === "timeline" || mode === "terminal" || message.phase !== "commentary") &&
            (mode === "terminal" || Date.parse(message.createdAt) < cutoff)
          ) {
            messages.push({
              ...message,
              text: message.text,
              position: start,
              id: "native:" + hash(key + ":" + start + ":" + line),
            });
          }
        } catch {
          /* Skip incomplete/non-message native records. */
        }
      }
      discardTail = false;
      oversized = false;
      pending = Buffer.alloc(0);
      if (mode !== "progress" || resume !== 0) resume = start;
    };
    outer: while (pos > 0 && readBytes < budget) {
      const left = Math.max(0, pos - chunkSize),
        bytes = Buffer.alloc(pos - left);
      const read = await fd.read(bytes, 0, bytes.length, left);
      if (read.bytesRead !== bytes.length)
        throw Error("History file changed while reading");
      readBytes += bytes.length;
      let right = bytes.length;
      for (let i = bytes.length - 1; i >= 0; i--)
        if (bytes[i] === 10) {
          consume(bytes.subarray(i + 1, right), left + i + 1);
          right = i;
          if (mode === "progress" && resume === 0) break outer;
          if (messages.length >= 60) break outer;
        }
      if (!oversized && !discardTail) {
        if (right + pending.length > maxLine) {
          oversized = true;
          pending = Buffer.alloc(0);
        } else pending = Buffer.concat([bytes.subarray(0, right), pending]);
      }
      pos = left;
      if (pos === 0) {
        consume(Buffer.alloc(0), 0);
        resume = 0;
      }
      // Advance through oversized tool records without retaining them or stalling pagination.
      else if (readBytes >= budget && (oversized || discardTail)) resume = pos;
    }
    const after = await fd.stat();
    if (
      after.size < size ||
      (after.size === stat.size && after.mtimeMs !== stat.mtimeMs)
    )
      throw Error("History file changed while reading");
    const result = {
      messages: messages.reverse(),
      hasMore: resume > 0,
      cursor:
        resume > 0
          ? Buffer.from(
              JSON.stringify({
                source,
                end: resume,
                size,
                stamp,
                ...((nativeIndex?.epoch || cursor?.indexEpoch) ? {indexEpoch:nativeIndex?.epoch || cursor?.indexEpoch} : {}),
                ...(mode === "progress"
                  ? { claudeTools: [...claudeTools] }
                  : {}),
              }),
            ).toString("base64url")
          : null,
      sessionId: c.nativeId,
      profile: c.profile,
      sourceProfile: cached.profile,
      snapshot: { source, size, stamp },
      skippedOversized,
      sourceFile: cached.file,
      ...(nativeIndex ? {nativeIndex} : {}),
      warning:(skippedOversized || oversized) ? `Quick view skipped entries larger than 2 MiB. The full source is saved on the server: ${cached.file}` : '',
    };
    if (progressCacheKey) {
      progressPageCache.delete(progressCacheKey);
      progressPageCache.set(progressCacheKey, structuredClone(result));
      while (progressPageCache.size > PROGRESS_CACHE_MAX) {
        progressPageCache.delete(progressPageCache.keys().next().value!);
      }
    }
    return result;
  } finally {
    await fd.close();
  }
}

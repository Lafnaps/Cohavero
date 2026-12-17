// Real CLI + production adapter + MCP, with deterministic local providers and fresh profiles.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { zstdDecompressSync, deflateSync, crc32 } from "node:zlib";
import { CodexAgent } from "../src/codex.ts";
import { ClaudeAgent } from "../src/claude-sdk.ts";
import { nativeFile } from "../src/native-history.ts";
import type { Agent, Conversation, Profile } from "../src/types.ts";
import type { Config } from "../src/config.ts";

if (process.env.AW_ENGINE_OWNED === "1") {
  const line = await new Promise<string>((resolve, reject) => {
    process.stdin.once("data", (d) => resolve(d.toString().trim()));
    process.stdin.once("end", () =>
      reject(Error("Ownership handshake missing")),
    );
  });
  assert.equal(line, "OWNED");
  process.stdin.pause();
}

const [engine, from, to, evidence] = process.argv.slice(2);
assert(["codex", "claude"].includes(engine));
const root = path.join(
  process.env.AW_ENGINE_CACHE || path.dirname(evidence),
  "smoke-" + randomUUID(),
);
fs.mkdirSync(evidence, { recursive: true });
for (const d of ["profile", "cwd", "cache", "runtime", "work"])
  fs.mkdirSync(path.join(root, d), { recursive: true });
const seed = "ENGINE_SEED_" + randomUUID(),
  midStages = new Map<string, number>(),
  seen: any[] = [],
  mcp: any[] = [],
  logs: any[] = [];
const file = path.join(root, "cwd", "result.txt");
fs.writeFileSync(file, seed);
const image = path.join(root, "cwd", "image.png");
const chunk = (name: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(name), data]),
    len = Buffer.alloc(4),
    crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
fs.writeFileSync(
  image,
  Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
    chunk("IEND", Buffer.alloc(0)),
  ]),
);
const service = http.createServer(async (req, res) => {
  try {
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p);
    let raw = Buffer.concat(parts);
    if (req.headers["content-encoding"] === "zstd")
      raw = zstdDecompressSync(raw);
    const data = raw.length ? JSON.parse(raw.toString()) : {};
    if (req.url?.startsWith("/internal/conversations/")) {
      const op = req.url.split("/").at(-1);
      mcp.push({ op, data });
      if (op === "publish_result") {
        assert.equal(path.resolve(data.path), path.resolve(file));
        assert.equal(fs.readFileSync(file, "utf8"), seed);
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          id: randomUUID(),
          accepted: true,
          entities: [{ address: "Fixture/Peer" }],
          summary: seed,
        }),
      );
      return;
    }
    if (req.url?.includes("count_tokens")) {
      res.setHeader("Content-Type", "application/json");
      res.end('{"input_tokens":100}');
      return;
    }
    if (req.url?.includes("/models")) {
      res.setHeader("Content-Type", "application/json");
      res.end('{"data":[{"id":"engine-fixture"}]}');
      return;
    }
    if (!req.url?.includes("responses") && !req.url?.includes("messages")) {
      res.writeHead(404);
      res.end("{}");
      return;
    }
    const content = JSON.stringify(data.input || data.messages || []);
    fs.writeFileSync(
      path.join(evidence, "last-provider-request.json"),
      JSON.stringify(data, null, 2),
    );
    const matches = [
        ...content.matchAll(/AgentWorkspace message_id=([a-f0-9-]+)/g),
      ],
      mid = matches.at(-1)?.[1];
    if (!mid) {
      // Native auxiliary requests may precede the actual turn.
      res.writeHead(400);
      res.end(
        '{"error":{"type":"invalid_request_error","message":"fixture requires message id"}}',
      );
      return;
    }
    assert(content.includes(seed), "Resumed history must retain seed");
    // Claude may name a session in a separate request carrying the same message
    // marker. It is not a model turn and must not consume a fixture stage.
    const auxiliaryTitle = engine === "claude" && !data.tools?.length &&
      !!data.output_config?.format?.schema?.properties?.title;
    const stage = midStages.get(mid) || 0;
    const op =
      auxiliaryTitle ? null : stage === 0 ? "send_work" : stage === 1 ? "publish_result" : null;
    let args =
      stage === 0
        ? { to: "Fixture/Peer", key: mid + "-peer", text: seed }
        : { path: file };
    const allTools = [
      ...(data.tools || []),
      ...(data.input || [])
        .filter((x: any) => x.type === "additional_tools")
        .flatMap((x: any) => x.tools || []),
    ];
    const ns = allTools.find(
      (t: any) => t.type === "namespace" && t.name === "mcp__agent_workspace",
    );
    const code = allTools
      .find((t: any) => t.type === "namespace" && t.name === "functions")
      ?.tools?.find((t: any) => t.name === "exec");
    let tool = op
      ? (ns?.tools || allTools).find((t: any) => String(t.name).endsWith(op))
      : null;
    const search = op && !tool && engine === "claude" &&
      allTools.find((t: any) => t.name === "ToolSearch");
    if (search) {
      tool = search;
      args = { query: "select:mcp__agent_workspace__" + op, max_results: 1 } as any;
    }
    if (op) assert(tool || code, "MCP tool not discovered: " + op);
    if (!search && !auxiliaryTitle) midStages.set(mid, stage + 1);
    const hasImage = (x: any): boolean =>
      !!x &&
      typeof x === "object" &&
      (["input_image", "image"].includes(x.type) ||
        Object.values(x).some((v) =>
          Array.isArray(v) ? v.some(hasImage) : hasImage(v),
        ));
    seen.push({
      mid,
      stage,
      engine,
      image: hasImage(data.input || data.messages),
      seed: true,
    });
    const n = seen.length;
    res.setHeader("Content-Type", "text/event-stream");
    const event = (type: string, value: any) =>
      res.write("event: " + type + "\ndata: " + JSON.stringify(value) + "\n\n");
    if (engine === "codex") {
      const custom = op && !tool && code;
      const item: any = custom
        ? {
            type: "custom_tool_call",
            id: "ct_" + n,
            call_id: "call_" + n,
            namespace: "functions",
            name: "exec",
            input: `text(await tools.mcp__agent_workspace__${op}(${JSON.stringify(args)}));`,
          }
        : tool
          ? {
              type: "function_call",
              id: "fc_" + n,
              call_id: "call_" + n,
              ...(ns ? { namespace: ns.name } : {}),
              name: tool.name,
              arguments: JSON.stringify(args),
            }
          : {
              type: "message",
              id: "msg_" + n,
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [
                { type: "output_text", text: "ENGINE_OK", annotations: [] },
              ],
            };
      const response = {
        id: "resp_" + n,
        object: "response",
        model: "engine-fixture",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        output: [item],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      };
      let seq = 0;
      const ev = (type: string, p: any) =>
        event(type, { type, sequence_number: seq++, ...p });
      ev("response.created", {
        response: { ...response, status: "in_progress", output: [] },
      });
      ev("response.output_item.added", {
        output_index: 0,
        item: custom
          ? { ...item, input: "" }
          : tool
            ? { ...item, arguments: "" }
            : { ...item, status: "in_progress", content: [] },
      });
      if (custom) {
        ev("response.custom_tool_call_input.delta", {
          item_id: item.id,
          output_index: 0,
          delta: item.input,
        });
        ev("response.custom_tool_call_input.done", {
          item_id: item.id,
          output_index: 0,
          input: item.input,
        });
      } else if (tool) {
        ev("response.function_call_arguments.delta", {
          item_id: item.id,
          output_index: 0,
          delta: item.arguments,
        });
        ev("response.function_call_arguments.done", {
          item_id: item.id,
          output_index: 0,
          arguments: item.arguments,
        });
      } else {
        ev("response.content_part.added", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        ev("response.output_text.delta", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: "ENGINE_OK",
        });
      }
      ev("response.output_item.done", { output_index: 0, item });
      ev("response.completed", { response });
    } else {
      const block = tool
        ? { type: "tool_use", id: "toolu_" + n, name: tool.name, input: args }
        : { type: "text", text: auxiliaryTitle ? '{"title":"Engine compatibility"}' : "ENGINE_OK" };
      const message = {
        id: "msg_" + n,
        type: "message",
        role: "assistant",
        model: data.model,
        content: [block],
        stop_reason: tool ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 20 },
      };
      if (!data.stream) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(message));
        return;
      }
      event("message_start", {
        type: "message_start",
        message: { ...message, content: [], stop_reason: null },
      });
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: tool
          ? { ...block, input: {} }
          : { type: "text", text: "" },
      });
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: tool
          ? { type: "input_json_delta", partial_json: JSON.stringify(args) }
          : { type: "text_delta", text: block.type === "text" ? block.text : "" },
      });
      event("content_block_stop", { type: "content_block_stop", index: 0 });
      event("message_delta", {
        type: "message_delta",
        delta: {
          stop_reason: tool ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 20 },
      });
      event("message_stop", { type: "message_stop" });
    }
    res.end();
  } catch (e: any) {
    logs.push({ error: e.stack });
    if (!res.headersSent) res.writeHead(500);
    res.end(JSON.stringify({ error: { message: e.message } }));
  }
});
await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
const port = (service.address() as any).port;
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
process.env.ANTHROPIC_API_KEY = "fixture-not-a-real-key";
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
process.env.DISABLE_AUTOUPDATER = "1";
process.env.DISABLE_UPDATES = "1";
fs.writeFileSync(
  path.join(root, "profile", "config.toml"),
  `model="gpt-6.1-sol"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`,
);
const cfg: any = {
  runtime: path.join(root, "runtime"),
  work: path.join(root, "work"),
  cache: path.join(root, "cache"),
  node: process.execPath,
  userRoot: root,
  managerPort: port,
  testMode: false,
  engineUpdatesManaged: true,
};
const profile: Profile = {
  id: "." + engine + "-fixture",
  engine: engine as any,
  path: path.join(root, "profile"),
  hasLogin: true,
  model: "",
  effort: "low",
};
let conversation: Conversation = {
  id: randomUUID(),
  title: "Engine compatibility",
  project: "Fixture",
  entity: "Worker",
  cwd: path.join(root, "cwd"),
  engine: engine as any,
  profile: profile.id,
  model: "",
  effort: "low",
  nativeId: null,
  nativePath: null,
  status: "idle",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  error: null,
  pool: [profile.id],
  autoContinue: false,
  retryAt: null,
  runFile: null,
  bootstrap: "Read-only deterministic compatibility fixture.",
  task: "",
  taskState: "",
  testSession: true,
};
let agent: Agent | undefined;
const proof: any = {
  engine,
  from,
  to,
  root,
  accepted: false,
  cloudCalls: 0,
  checks: [],
};
try {
  for (const [index, executable] of [from, to, from].entries()) {
    const runCfg = { ...cfg, [engine]: executable } as Config;
    agent =
      engine === "codex" ? new CodexAgent(runCfg) : new ClaudeAgent(runCfg);
    let complete!: (v: any) => void, fail!: (e: any) => void;
    const done = new Promise((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    // Attach a handler before startup can report a process failure.
    void done.catch(() => {});
    const native = await agent.start(conversation, profile, {
      event(method, p) {
        logs.push({ method, p });
        if (method === "turn/completed") {
          if (p.turn.status === "completed") complete(p);
          else fail(Error(JSON.stringify(p)));
        }
      },
      request(method) {
        fail(Error("Unexpected request: " + method));
      },
      exit(error) {
        fail(Error(error));
      },
    });
    if (conversation.nativeId) assert.equal(native.id, conversation.nativeId);
    conversation.nativeId = native.id;
    conversation.nativePath = native.path || conversation.nativePath;
    Object.assign((agent as any).conversation, conversation);
    const id = randomUUID();
    const attachments =
      index === 1
        ? [
            {
              id: randomUUID(),
              name: "image.png",
              mime: "image/png",
              size: fs.statSync(image).size,
              sha256: createHash("sha256")
                .update(fs.readFileSync(image))
                .digest("hex"),
              path: image,
              createdAt: new Date().toISOString(),
            },
          ]
        : [];
    await agent.send(
      {
        id,
        conversationId: conversation.id,
        role: "user",
        text:
          index === 0 ? seed : "Continue previous compatibility conversation.",
        attachments: attachments.map((a) => a.id),
        status: "queued",
        nativeTurnId: null,
        createdAt: new Date().toISOString(),
      },
      attachments,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      done,
      new Promise(
        (_, reject) =>
          (timer = setTimeout(
            () => reject(Error("Native smoke timeout")),
            60000,
          )),
      ),
    ]).finally(() => clearTimeout(timer));
    assert(mcp.filter((x) => x.op === "send_work").length >= index + 1);
    assert(mcp.filter((x) => x.op === "publish_result").length >= index + 1);
    await agent.close();
    agent = undefined;
    conversation.nativePath = nativeFile(profile, conversation.nativeId!);
    assert(conversation.nativePath && fs.existsSync(conversation.nativePath));
    proof.checks.push(
      index === 0
        ? "baseline turn + MCP work + file"
        : index === 1
          ? "candidate resume same ID + tools + image"
          : "previous binary resumes updated history",
    );
  }
  assert(
    seen.some((v) => v.image),
    "Image was not delivered to provider",
  );
  proof.accepted = true;
  proof.nativeId = conversation.nativeId;
  proof.calls = seen.length;
} finally {
  await agent?.close();
  service.closeAllConnections();
  await new Promise<void>((r) => service.close(() => r()));
  fs.writeFileSync(
    path.join(evidence, "result.json"),
    JSON.stringify(proof, null, 2),
  );
  fs.writeFileSync(
    path.join(evidence, "events.json"),
    JSON.stringify({ seen, mcp, logs }, null, 2),
  );
}
console.log(JSON.stringify(proof));

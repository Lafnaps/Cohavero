import readline from "node:readline";
const [port, conversationId] = process.argv.slice(2);
const taskProxyToken = process.env.AW_TASK_PROXY_TOKEN;
const proxyMode = process.env.AW_TASK_PROXY_MODE;
if (proxyMode !== undefined && proxyMode !== "") {
  process.stderr.write(`Retired or unsupported AW_TASK_PROXY_MODE: ${proxyMode}\n`);
  process.exit(1);
}
const planItemSchema = {
  type: "object",
  properties: {
    step: { type: "string" },
    status: { type: "string", enum: ["pending", "in_progress", "completed"] },
  },
  required: ["step", "status"],
  additionalProperties: false,
};
const checkItemSchema = {
  type: "object",
  properties: {
    text: { type: "string" },
    status: { type: "string", enum: ["passed", "failed", "not_run"] },
  },
  required: ["text", "status"],
  additionalProperties: false,
};
const workerDefaults = {
  role: { type: "string", enum: ["code", "audit", "arch"], description: "Select the worker role and its configured defaults." },
  env: { type: "object", additionalProperties: { type: "string" }, description: "Non-sensitive environment variables for the worker and verification command." },
  checkWhitespace: { type: "boolean", description: "Run the host whitespace and line-ending check before committing worktree changes." },
};
const workerOptions = {
  ...workerDefaults,
  toolIdleTimeoutSeconds: { type: "integer", minimum: 60, maximum: 1800, description: "Inactivity timeout while a worker tool is running." },
};
const tools = [
  {
    name: "update_task",
    description:
      "Update the current owner task card: title, goal, plan and checks. For an incoming colleague task use report_work.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        goal: { type: "string" },
        plan: { type: "array", items: planItemSchema },
        checks: { type: "array", items: checkItemSchema },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_entities",
    description: "List permanent project/entity addresses for work messages.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "send_work",
    description:
      "Durably send a task or informational note to another project entity. Reuse the same key on retry. A task needs a result; a note does not wake a sleeping recipient.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "project/entity address or permanent ID" },
        key: { type: "string", description: "Stable intent key, 8-128 chars; reuse on retry" },
        text: { type: "string" },
        kind: { type: "string", enum: ["task", "note"] },
        attachments: {
          type: "array",
          maxItems: 32,
          description: "Attachment IDs returned by publish_result (never local file paths).",
          items: { type: "string", minLength: 1 },
        },
      },
      required: ["to", "key", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_work",
    description:
      "Cancel an obsolete queued, unstarted dispatched (queued in lane and not yet sent to the engine, e.g. waiting for quota), waiting_children, or waiting_owner delegated work within the current active owner task tree (never cancels running, already-started, or uncertain turns).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        cancelQueuedChildren: { type: "boolean" },
        reason: { type: "string", maxLength: 500 },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_work",
    description:
      "Read the current task, child results and userTasks for the current chat. Do not poll repeatedly.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "report_work",
    description:
      "Report the current incoming colleague work task, then end the turn. completed requires full result and no unfinished children; continue gives nextStep; waiting_children waits for colleagues; waiting_owner waits for owner/external input.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string", enum: ["completed", "continue", "waiting_owner", "waiting_children"] },
        waitFor: { type: "string", enum: ["owner", "external"] },
        summary: { type: "string", maxLength: 64000 },
        nextStep: { type: "string", maxLength: 4000 },
        attachments: {
          type: "array",
          maxItems: 32,
          description: "Attachment IDs returned by publish_result.",
          items: { type: "string", minLength: 1 },
        },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "report_task",
    description:
      "Report progress or completion on the current owner task. completed closes the task; continue requests the next authorized step (immediately, or delayed via resumeAfterSeconds 30..3600); waiting_children waits for delegated work; waiting_owner pauses for owner/external input.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["completed", "waiting_owner", "waiting_children", "continue"] },
        waitFor: { type: "string", enum: ["owner", "external"] },
        summary: { type: "string", maxLength: 4000 },
        nextStep: { type: "string", maxLength: 4000 },
        resumeAfterSeconds: {
          type: "integer",
          description: "Optional delay in seconds before the next continue check: 0 (immediate) or 30..3600. Allowed only when status='continue'.",
        },
        progressCursor: {
          type: "string",
          maxLength: 160,
          description: "Optional short progress cursor (e.g. 'checked 3/10 files' or receipt ID) when making multi-step progress within the same plan step.",
        },
        publishPath: { type: "string", description: "Optional local file path to publish atomically before reporting." },
        plan: { type: "array", items: planItemSchema },
        checks: { type: "array", items: checkItemSchema },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "allocate_work_dir",
    description:
      "Allocate (or reuse for the same active task/work) a canonical host-validated Work directory with workspace-meta.json and return current Work/Scratch/Archives/Vault paths. Use on demand instead of inventing arbitrary directories.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", minLength: 1, maxLength: 120, description: "Short topic slug for the Work directory (e.g. 'G164-Storage-Pilot')." },
        retention: { type: "string", enum: ["keep", "30d", "ephemeral"], description: "Review policy in Work (default '30d'; Work is preserved by default and never auto-deleted silently)." },
        summary: { type: "string", maxLength: 300, description: "Brief purpose of this Work folder." },
        reproducibilityBasis: { type: "string", maxLength: 160, description: "Why files are reproducible or why they must be kept." },
        laneSubdir: { type: "boolean", description: "Allocate a lane-specific subdirectory inside the shared task Work folder." },
      },
      required: ["topic"],
      additionalProperties: false,
    },
  },
  {
    name: "publish_result",
    description:
      "Attach an existing local result file to this chat so the owner can download it (an attachment card is posted in chat automatically; if referencing it in Markdown text, use the exact returned url /api/files/<id> with no leading spaces, arrows, angle brackets, or zero-width characters). Pass the returned id to report_work/send_work attachments.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "start_audit",
    description:
      "Launch an asynchronous read-only cross-model sidecar audit in this project workdir (supports Codex, Gemini, Claude; server automatically attaches owner request and git diff; default cap 2 rounds per owner request). Immediately returns auditId; end the current turn with report_task(status='waiting_children') and the manager will automatically wake this lane with the structured verdict.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Optional stable idempotency key (3-128 chars, e.g. 'audit-round-1')." },
        engine: { type: "string", enum: ["auto", "codex", "gemini", "claude"], description: "Optional target engine; omit or 'auto' for automatic cross-engine selection." },
        profile: { type: "string", description: "Optional profile ID (e.g. '.codex', '.gemini')." },
        model: { type: "string", description: "Optional model ID or human name/alias (e.g. 'GPT-6.2-Astra', 'Gemini 4 Neon', 'Claude Opus 5.5', 'codex', 'opus', 'auto')." },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "Optional reasoning effort." },
        goal: { type: "string", description: "Short clear description of what the auditor must verify." },
        scope: { type: "string", description: "Optional summary of changes made and checks run." },
        criteria: { type: "array", items: { type: "string" }, maxItems: 20, description: "Optional acceptance criteria list." },
        skills: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string" }, description: "Active skill names to include explicitly." },
        kbRefs: { type: "array", minItems: 1, maxItems: 5, uniqueItems: true, items: { type: "string" }, description: "Markdown paths relative to the project KB or @shared/<topic>/<path>.md for subscribed topics." },
        focusFiles: { type: "array", items: { type: "string" }, maxItems: 40, description: "Optional list of key files to prioritize." },
        maxRounds: { type: "integer", minimum: 1, maximum: 5, description: "Optional lower cap on audit rounds for this task (default 2)." },
        workdir: { type: "string", description: "Optional absolute path to the code repository directory when it differs from this lane's working directory (e.g. Vault-rooted lanes)." },
        timeoutSeconds: { type: "integer", minimum: 60, maximum: 1200, description: "Optional timeout in seconds (60..1200; default 600s, or 900s for xhigh/max effort)." },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "get_audit",
    description:
      "Read status and structured verdict of a sidecar audit in this chat (omit id to list recent audits). Do not poll in a loop; use waiting_children instead.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "start_workers",
    description:
      "Launch a batch of 1 to 12 ephemeral development workers in one call (isolated git worktrees with server-enforced allowedPaths, optional verifyCommand, and weighted multi-account scheduling from config.json workerPool.profiles). Requires a stable idempotency key per batch; immediately returns batchId and workerIds. End the current turn with report_task(status='waiting_children') and the manager will automatically wake this lane when the wave finishes.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", minLength: 3, maxLength: 128, description: "Required stable idempotency key (3-128 chars, e.g. 'wave-1'); reuse the same key on retry within the same task." },
        wakeOn: { type: "string", enum: ["all", "each"], description: "Wake policy: 'all' (default, one consolidated wake after all workers finish) or 'each' (incremental wake per worker)." },
        ...workerDefaults,
        linkIgnoredDirs: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$" }, description: "Host-approved ignored dependency directories for native worktrees. Read only. Set this to [] on a worker to clear the batch default." },
        wslDistro: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$", description: "Default allowed WSL distribution for Codex workers on Windows." },
        workdir: { type: "string", description: "Optional default absolute path to the repository directory for all workers in the batch." },
        baseRef: { type: "string", description: "Git revision for worker checkouts, including detached read-only checkouts. Defaults to HEAD in Git repositories." },
        workers: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Short human label for this worker (e.g. 'parser-fix')." },
              goal: { type: "string", description: "Clear task goal for this worker." },
              ...workerOptions,
              prompt: { type: "string", description: "Optional detailed implementation instructions." },
              engine: { type: "string", enum: ["auto", "codex", "gemini", "claude"], description: "Optional target engine (default 'auto')." },
              profile: { type: "string", description: "Optional allowlisted profile ID or 'auto' (default 'auto')." },
              model: { type: "string", description: "Optional model ID override." },
              effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "Optional reasoning effort." },
              workspace: { type: "string", enum: ["worktree", "read_only"], description: "Isolation mode: 'worktree' (default, isolated git worktree branch) or 'read_only'." },
              workdir: { type: "string", description: "Optional per-worker repository directory override." },
              baseRef: { type: "string", description: "Optional per-worker git base ref override." },
              allowedPaths: { type: "array", items: { type: "string" }, maxItems: 64, description: "Optional repository-relative path/glob allowlist enforced fail-closed after completion. For workspace='worktree', an explicit empty array [] is rejected; pass concrete patterns or ['**'] for full-repo access." },
              skills: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string" }, description: "Active skill names to include explicitly." },
              kbRefs: { type: "array", minItems: 1, maxItems: 5, uniqueItems: true, items: { type: "string" }, description: "Markdown paths relative to the project KB or @shared/<topic>/<path>.md for subscribed topics." },
              linkIgnoredDirs: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$" }, description: "Host-approved ignored dependency directories for native worktrees. Read only. Set this to [] on a worker to clear the batch default." },
              wslDistro: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$", description: "Run Codex and verification in this allowed WSL distribution on Windows." },
              verifyTimeoutSeconds: { type: "integer", minimum: 30, maximum: 900, description: "Timeout for a worktree verifyCommand, capped by the worker timeout (default 300)." },
              verifyCommand: { type: "string", description: "Optional verification command executed automatically inside the worktree after scope verification (worktree mode only)." },
              timeoutSeconds: { type: "integer", minimum: 60, maximum: 3600, description: "Optional per-worker timeout in seconds (60..3600)." },
              idleTimeoutSeconds: { type: "integer", minimum: 30, maximum: 1800, description: "Optional per-worker inactivity timeout in seconds (30..1800) before considering the model stalled." },
            },
            required: ["goal"],
            additionalProperties: false,
          },
        },
      },
      required: ["key", "workers"],
      additionalProperties: false,
    },
  },
  {
    name: "start_worker",
    description:
      "Convenience wrapper around start_workers to launch a single ephemeral development worker in an isolated git worktree or read-only directory. Requires a stable idempotency key.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", minLength: 3, maxLength: 128, description: "Required stable idempotency key (3-128 chars); reuse on retry within the same task." },
        label: { type: "string", description: "Short human label for this worker." },
        goal: { type: "string", description: "Clear task goal for this worker." },
        ...workerOptions,
        prompt: { type: "string", description: "Optional detailed instructions." },
        engine: { type: "string", enum: ["auto", "codex", "gemini", "claude"] },
        profile: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
        workspace: { type: "string", enum: ["worktree", "read_only"] },
        workdir: { type: "string" },
        baseRef: { type: "string" },
        allowedPaths: { type: "array", items: { type: "string" }, maxItems: 64, description: "Optional repository-relative path/glob allowlist; empty array [] is rejected for worktree mode." },
        skills: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string" }, description: "Active skill names to include explicitly." },
        kbRefs: { type: "array", minItems: 1, maxItems: 5, uniqueItems: true, items: { type: "string" }, description: "Markdown paths relative to the project KB or @shared/<topic>/<path>.md for subscribed topics." },
        linkIgnoredDirs: { type: "array", maxItems: 8, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$" }, description: "Host-approved ignored dependency directories for native worktrees. Read only. Set this to [] on a worker to clear the batch default." },
        wslDistro: { type: "string", pattern: "^[A-Za-z0-9._-]{1,64}$", description: "Run Codex and verification in this allowed WSL distribution on Windows." },
        verifyTimeoutSeconds: { type: "integer", minimum: 30, maximum: 900, description: "Timeout for a worktree verifyCommand, capped by the worker timeout (default 300)." },
        verifyCommand: { type: "string" },
        timeoutSeconds: { type: "integer", minimum: 60, maximum: 3600 },
        idleTimeoutSeconds: { type: "integer", minimum: 30, maximum: 1800, description: "Optional per-worker inactivity timeout in seconds (30..1800) before considering the model stalled." },
      },
      required: ["key", "goal"],
      additionalProperties: false,
    },
  },
  {
    name: "get_workers",
    description:
      "Inspect status, branches, diffs, verification results, and transcript attachments of ephemeral worker batches in this chat (omit both batchId and workerId to list recent batches). Do not poll in a loop; use waiting_children instead.",
    inputSchema: {
      type: "object",
      properties: {
        batchId: { type: "string" },
        workerId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cancel_worker",
    description:
      "Cancel a running or queued ephemeral worker (by workerId) or an entire batch (by batchId), terminating child process trees and cleaning up temporary worktrees.",
    inputSchema: {
      type: "object",
      properties: {
        workerId: { type: "string" },
        batchId: { type: "string" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];
function reply(id, result, error) {
  process.stdout.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      ...(error ? { error: { code: -32603, message: String(error) } } : { result }),
    }) + "\n",
  );
}
async function handleMessage(v) {
  try {
    if (v.method === "initialize")
      reply(v.id, {
        protocolVersion: v.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "agent-workspace", version: "1.0.0" },
      });
    else if (v.method === "tools/list") reply(v.id, { tools });
    else if (v.method === "ping") reply(v.id, {});
    else if (v.method === "tools/call") {
      if (!tools.some((tool) => tool.name === v.params?.name)) throw new Error("Unknown tool");
      const r = await fetch(
        `http://127.0.0.1:${Number(port)}/internal/conversations/${conversationId}/${v.params.name}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(taskProxyToken ? { "x-aw-task-token": taskProxyToken } : {}),
          },
          body: JSON.stringify(v.params.arguments || {}),
        },
      );
      const result = await r.json();
      reply(v.id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(!r.ok ? { isError: true } : {}),
      });
    } else reply(v.id, null, "Unsupported method");
  } catch (e) {
    reply(v.id, null, e.message);
  }
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  let v;
  try {
    v = JSON.parse(line);
  } catch {
    continue;
  }
  if (v.id === undefined) continue;
  void handleMessage(v);
}

import { fileURLToPath } from "node:url";
import type { Conversation } from "./types.ts";
import type { Config } from "./config.ts";
export function taskServer(cfg: Config, c: Conversation) {
  const rawMode = (cfg as {taskProxyMode?: unknown}).taskProxyMode;
  const retiredMode =
    cfg.retiredTaskProxyMode !== undefined && cfg.retiredTaskProxyMode !== ''
      ? cfg.retiredTaskProxyMode
      : rawMode !== undefined && rawMode !== null && rawMode !== ''
        ? String(rawMode)
        : undefined;
  if (retiredMode !== undefined) {
    throw Error(`Retired or unsupported taskProxyMode is refused before tool selection: ${JSON.stringify(retiredMode)}`);
  }
  return {
    command: cfg.node,
    args: [
      fileURLToPath(new URL("../scripts/task-mcp.mjs", import.meta.url)),
      String(cfg.managerPort),
      c.id,
    ],
    ...(cfg.taskProxyToken ? {env:{AW_TASK_PROXY_TOKEN:cfg.taskProxyToken}} : {}),
  };
}
export function taskInstructions(c: Conversation, includeGoal = true) {
  return (
    "\nAt the start of an owner task, call agent_workspace.update_task with a short meaningful title, goal, and plan; follow-up clarifications and \"Continue\" belong to the same task. Update the plan after each meaningful milestone. report_task closes the whole task only with status completed; a standalone reply does not finish it. Report actual verification checks and their results; do not treat a command exit code as proof of verification. Use report_work for an assignment from another entity. With waiting_owner, set waitFor=owner when a human answer or action is required; use waitFor=external only for an external event that requires no owner action. " +
    "\nRecord outcomes and new knowledge in project Handoff/Memory on the server, put diagnostics in Work, and attach relevant files. " +
    "\nAttach local deliverables for the owner to download using agent_workspace.publish_result (the attachment card appears in chat automatically; if you also include the link in text, write the exact /api/files/<id> without spaces, arrows, angle brackets, or invisible characters). " +
    "\nOne-shot cross-model audit: if the owner asks to review work with another model (or to audit and fix findings), do not create a new lane; call agent_workspace.start_audit(model, goal, scope, criteria, focusFiles) and end the current turn via report_task(status='waiting_children'). The manager will run a read-only audit (attaching the owner request and git diff automatically) and wake the lane with the verdict (limit: 2 rounds per owner request). " +
    "\nEphemeral worker pool: when workerPool is enabled in config.json and you need parallel isolated development workers (each in its own git worktree with optional allowedPaths and verifyCommand), launch an entire wave in one call via agent_workspace.start_workers({ key: 'wave-1', workers: [...] }) (or start_worker with a stable key), then end the turn with report_task(status='waiting_children'). Use get_workers / cancel_worker to inspect or stop workers. " +
    (c.engine === "codex"
      ? "\nCodex internal subagents: after spawn_agent, always call wait_agent in the same turn and collect results from all spawned helpers before the final reply. This differs from delegating long-running work via send_work. Do not finish a turn with unawaited internal helpers, and do not spawn additional helpers just to check their status. "
      : "") +
    (c.engine === "gemini"
      ? "\nGemini background commands: before calling report_task(waiting_children/completed) and ending the turn, wait for running background tasks to finish or stop unneeded ones via manage_task(Action='kill'). An unfinished background command holds the ACP turn open until the silence timeout and blocks delivery of queued messages. " +
        "\nFor medium background commands (5-25 min within a turn), pass NotificationTimeoutSeconds=600. When that one-shot notification fires, report progress. If the command is still running, arm schedule(DurationSeconds=600, TimerCondition=<taskId>) before waiting again. Repeat to report progress regularly and avoid silent stalls. " +
        "\nFor long external jobs (> 20-30 min, such as large transfers, multi-hour syncs, remote SSH jobs, or soak runs), do not hold an ACP run_command open for hours. Launch a detached resumable process with a PID and log file. Use manage_task(Action='list') to confirm 0 open background tasks, then yield via report_task(status='continue', resumeAfterSeconds=600..900) so owner and colleague messages and restarts are not blocked. " +
        "\nGemini MCP tool calls: invoke agent_workspace tools (update_task, send_work, start_audit, start_workers, report_task, report_work) one call_mcp_tool per model turn; do not combine update_task with send_work, start_audit, start_workers, or report_task in the same parallel tool batch, because parallel generic MCP tool calls can trigger upstream Gemini HTTP 400 INVALID_ARGUMENT stream aborts. "
      : "") +
    (c.entity
      ? "\nTo communicate with entities across any project, use agent_workspace.list_entities/send_work/get_work/report_work. The recipient is project/entity, and the sender is set by the server. On network error, retry with the same key instead of creating a new intent. Child assignments for the current task are linked automatically. After sending, end the turn by reporting continue with an authorized independent nextStep, or waiting_children if further work depends on the results. Use report_task for an owner task and report_work for an incoming assignment; the manager continues according to the reported status. Close an incoming AgentWorkspace assignment with report_work, not report_task. Still write knowledge belonging to another domain into its Inbox; mail does not replace that memory or expand your mandate. Do not spontaneously resume historical tasks."
      : "") +
    (c.dispatchActivation
      ? "\nMail-triggered activation: restore context and handle only the incoming assignment and related replies. Any previous long-running task goal is paused for this activation. A new direct message from the owner takes priority."
      : `\nOwner task turn completion contract: ${includeGoal && c.task ? `current goal: ${c.task}.` : "the current goal is in the incoming message; owner clarifications supersede the previous goal."} If the task is not finished in this turn, explicitly call agent_workspace.report_task before ending the turn: continue with a specific authorized nextStep (and when waiting on an external process/build/rental, pass resumeAfterSeconds from 30 to 3600 instead of shell sleep; for a series of steps within one plan item, pass a short progressCursor), waiting_children when waiting on delegated work, waiting_owner (waitFor=owner only when a human decision is needed; waitFor=external for an open external event without auto-polling), or completed once the full result is achieved. Do not perform unauthorized risky or paid actions outside explicit owner approval. Owner stop and new messages take priority.`)
  );
}

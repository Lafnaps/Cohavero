import type { HelpCatalog } from '../types.ts';

// Additional chrome for help-dialog.tsx, including the home cards and system diagram.
export const dialog = {
  subtitle: "Using Cohavero",
  section: "Help section",
  navigation: "Help topics",
  reader: "Help content",
  results: "Search results",
  matches: "Topics found",
  home: "Getting started",
  intro: "Choose an action or search. Your draft stays in chat and the agent keeps working while help is open.",
  more: "How it works",
  system: "From message to execution",
  browser: "Browser",
  send: "You send a task",
  server: "Server",
  queue: "The manager stores the queue",
  agent: "Agent",
  run: "Engine, account and project files",
} as const;
export type HelpDialogLabels = Record<keyof typeof dialog, string>;

export const enHelp = {
  ui: {
    dialogTitle: "Help",
    searchPlaceholder: "Try quota, history or save",
    searchAriaLabel: "Search help",
    clearSearch: "Clear search",
    backToHome: "All topics",
    relatedHeading: "Related topics",
    noResults: "No matches. Try another word or browse all topics.",
    close: "Close help",
    loadError: "Could not load help.",
    loading: "Loading help…",
  },
  topics: [
    {
      id: "start", title: "Give a task and get the result",
      summary: "From choosing a project to checking the answer.",
      keywords: "start new opening web chat launch lane first step",
      related: ["system","delivery","tasks"],
      body: `1. Select the project. Expand it to choose an entity if there are several. On a narrow screen, **☰** opens the list.
2. If you see an old conversation, select **Open web chat**. Check the proposed engine and account. The dialog explains whether the previous session can continue or a new one will use project memory.
3. Describe the result and constraints. For example, “Find the cause of the error, fix it and tell me how you checked it.” Attach a file or screenshot with **+**, or paste an image.
4. Select **↑**. On a desktop with a mouse, **Enter** sends and **Shift+Enter** adds a line. The mode beside the arrow controls delivery while the agent is busy.
5. Check the status and **Progress**. **Task** shows the plan, checks and result. Reply in chat or use the question form if the agent needs input.

Opening a page assigns no work. Work starts when you send a task or the queue delivers an authorized assignment.

**New chat** starts a separate conversation. Open the entity’s existing chat first to keep its history together.

To add a permanent role to a registered, available project, select **＋ Entity** in the project overview or the entity’s **Information and settings**. Enter a name, purpose and launch settings, then choose **Create entity**. This creates a lasting role with its own responsibilities.`,
    },
    {
      id: "system", title: "How the system works",
      summary: "Projects, entities, lanes, chats, tasks and accounts.",
      keywords: "architecture server FixtureHost manager browser model profile window background process memory terminal",
      related: ["terminal","save","mail"],
      body: `- A **project** groups files, knowledge and entities in a work area such as MobileDemo or ExampleProject.
- An **entity** is a persistent role with a charter and memory. A project can have several.
- A **lane** or **session** runs an agent in Windows Terminal or under the web manager.
- A **chat** holds a conversation with an entity or a separate personal conversation. Several tasks can follow one another there.
- A **task** has a goal, plan, checks and completion criteria. Clarifications and “Continue” usually belong to the same task.
- The **engine** runs the agent, for example Codex or Claude. Choose a **model** within it. The **account** (profile such as **.codex-test1**) supplies requests and quota.

The browser controls the manager on the server. It stores chats and the queue, starts agent processes and monitors them. Web lanes have no separate Windows Terminal windows. See the account in the chat header and settings.

Closing a tab or shutting down the laptop running the browser leaves an active server working. Shutting down the server stops execution. Files and the database retain history and knowledge.

**History and knowledge complement each other.** Chats record what was said. Handoff and Memory hold selected conclusions and current state. Importing an old chat does not automatically make every statement current knowledge.`,
    },
    {
      id: "delivery", title: "Send now, send later or stop",
      summary: "Choose when a busy agent receives your message.",
      keywords: "queue pause resume steer command stop manual",
      related: ["tasks","terminal","troubleshooting"],
      body: `Select **⌄ beside the send arrow** in web chat. The default is **After step**.

- **Now** gives Codex a clarification in its current turn. Claude and Gemini interrupt their reply before the new message. Existing changes remain. If the engine cannot take a clarification, the interface explains why.
- **After step** waits for the current response including tool calls. The task may still have more steps.

Use **■** above the chat or **⋯ → Stop** to halt the turn and delivery of the entire selected web lane’s queue. Saved messages remain. **Queued · delivery paused** means the agent has yet to receive it. Open **Paused by you** in the header or **⋯** and choose **Resume**, or send a new message. Stopping leaves existing files and actions in place.

**Waiting for command** means automatic continuation is off. Select that status and **Continue one step**. A command in chat advances only the current task. Automatic mode stays off. Choose **Write a command** to clarify or when messages are already queued. A normal pause is expected.

Answer an open question in its form or in chat. These two delivery modes apply to the managed web chat. Ordinary RUN delivery and assignments to another entity have separate receipts.`,
    },
    {
      id: "status", title: "Statuses and new results",
      summary: "Understand activity, waits and unread results.",
      keywords: "running busy indicators waiting status quota reconnect progress viewed",
      related: ["tasks","results","troubleshooting"],
      body: `- **Running** shows a spinning blue ring even on narrow screens. For multiple entities the number counts running lanes. The tooltip and project overview show the total.
- **Queued** means the message was accepted and awaits execution.
- **Waiting** means no step is running. Select **Why?** or **Reason** in the top notice for the reason and full message. **Reply required** indicates an open question or confirmation. Other waits can resolve on their own.
- **×** hides the short notice in this browser without changing the task or queue. Details remain in the header status. It stays hidden across reloads until the next status message, or only in this tab if storage is blocked.
- **Waiting for RUN** concerns a previous external session. You can read history. Terminal controls and session transfer are unavailable on the web.
- Old repeated RUN conflicts appear once with a count and time. Diagnostics stay intact. Checks run every 15 seconds without duplicating entries. After unconfirmed delivery, reconcile the result first. A chat stopped by this error offers **Resume** in the notice and **⋯**. Answer an open request on its card. Resume is hidden during reconciliation or a running turn.
- **Waiting for colleagues** means an assignment to another entity remains open. **Waiting for quota** needs an authorized account with available quota.
- **Waiting to retry** or **Checking state** means another attempt is pending or an unfinished turn is being reconciled. A purple spinning **Reconnecting** ring signals confirmed model connection recovery. Avoid duplicate submissions until delivery is clear.
- **Ready** or **Answer ready** means the agent is idle. Check the task card to see if the whole task finished.
- **Paused** indicates an owner stop. For **Error**, read the reason and check the result. **Terminal open** means the server detected RUN. An open window alone tells you little about activity.

A still clock in a warm color indicates a wait, two bars an owner stop and a red diamond an error. The project list and chat header use the same turn and open task state. New answers flash green briefly. Old answers stay still on page load. Unread markers follow their own rules.

Select the header status for step duration, latest action and age. Timing starts at confirmed native execution, excluding queue time. Unknown starts stay blank. Silence alone cannot establish a hang. On server disconnect stale indicators stop showing activity. Page recovery and model reconnection are separate.

Animation sends no requests, stops in hidden tabs and respects **Reduced motion**. Labels, colors and shapes stay visible.

**New** and **New results** mark unseen versions. Keep the end of the result visible for about a second or select **Mark as read**. **Keep unread** requires manual acknowledgement. A new version appears again.`,
    },
    {
      id: "terminal", title: "Archived session history",
      summary: "Read previous sessions without opening a terminal.",
      keywords: "terminal RUN archive origin profile control",
      related: ["history","save","troubleshooting"],
      body: `**⋯ → Archived session history** opens the entity’s saved conversations even with Terminal closed. Details show the source, account and native session. Changing the source keeps the same chat.

Interactive terminal controls, sending to Terminal and transferring control between the web and RUN are unavailable here. Earlier RUN history is retained. Use the normal input for web chat. Manual mode and Stop are separate actions. Opening history keeps your draft unsent.`,
    },
    {
      id: "history", title: "Find history and archives",
      summary: "Check three sources when messages seem to be missing.",
      keywords: "archive earlier native chat branches entire history",
      related: ["terminal","tasks","save"],
      body: `1. **Web chat** contains messages from the current managed chat.
2. **Native history / RUN** contains saved Codex or Claude conversations linked to the entity. They can precede new web messages.
3. **Chat archive** holds older imported project conversations. Choose one and use **Earlier**, **Beginning** or **Latest**. Search covers that whole conversation. **Assistant branches** adds child conversations to the list.

Archives are read-only. Opening one leaves the current session and old tasks alone. The former storage location determines the archived project. A conversation may cover more than one area.

Use **Show previous messages** for partial web history. Set the header task filter to **All messages**.

If a source or account is missing, the server cannot read that binding now. This alone cannot establish deletion during an update. Other archives remain separate. A new web chat can start from Handoff and Memory without recovering the missing messages.`,
    },
    {
      id: "tasks", title: "Tasks, steps and progress",
      summary: "Read the plan and verify the outcome.",
      keywords: "task goal plan reports checks stages assistant progress diagnostics",
      related: ["delivery","results","mail"],
      body: `Open **Tasks** in the header to inspect the goal, plan, state, report and checks. The agent records these as it works. Read what it verified and any limitations before relying on a result. An absent plan has yet to be recorded.

Use **Edit title and goal** for corrections. Also send a clarification in chat to steer an active turn.

**Progress** lists public updates and important events with times. In chat, updates collapse after confirmed completion of the **whole task**. A single answer, owner or colleague wait, pause or error leaves the task open. Resuming expands the updates. Progress keeps every entry and chat still shows errors.

An agent can name and close a stage of a longer task. The stage’s updates collapse after its confirmed final reply. Other work continues. Find stages, results and times in **Tasks**. A simple answer or a checked plan item cannot close a stage. Progress keeps all updates.

Toggle **⋯ → Collapse completed tasks and stages**. Messages of uncertain status or ownership stay visible. Older conversations without tasks use the main agent’s final reply. These updates contain public reports only.

An **assistant** or **child agent** belongs to the current session. A name such as **/root/review** identifies its role. Other projects’ permanent entities use their own names.

Filter by task or **All messages** in the header. For an independent goal choose **⋯ → New task in this chat**. Look for confirmed completion on the task card.

Choose continuation for the task when sending your message. State a concrete outcome. Automatic continuation can request the next step within that goal. Owner questions and explicit stops still need your attention.

For technical failure records open **⋯ → Diagnostics**. Use chat and **Progress** for everyday reading.`,
    },
    {
      id: "results", title: "Files, images and results",
      summary: "Attach a file, view an image or quote a message.",
      keywords: "attachments upload download screenshot quote changes checks",
      related: ["tasks","history","settings"],
      body: `Use **+** in the composer for a device file or paste an image. The draft shows the attachment until you send. **×** removes it. Each file can be up to 64 MB.

For a file on the server use **⋯ → Attach project file**, or **+** on a phone. Find it in the project file panel and select the attachment button beside it.

Select a thumbnail for a larger preview. Download separately. Select text within one message and choose **Quote** to add it to your draft.

The **Details** tabs **Results**, **Changes**, **Checks** and **Files** collect available history and project files. Ask the agent to **attach the result** for a downloadable document, archive or script. Local files can remain on the host.

Review changes and checks alongside the final report. A missing check record provides no evidence that the check ran.`,
    },
    {
      id: "models", title: "Models, effort, accounts and quota",
      summary: "Change models and manage usage.",
      keywords: "profile limits reserve reset settings local Fast model ID",
      related: ["system","settings","troubleshooting"],
      body: `See the model, effort and account in the header. Open **⋯ → Chat settings**.

- Pick an available account for the same engine and a model, then **Apply model**. Use **Enter another model ID** for an exact ID. Stop current work first if prompted. Return to chat to resume a stopped turn or answer on the request card.
- Choose a level and **Apply effort** for the next step. Support varies by model. Higher effort may take longer and cost more.
- When quota runs out, wait for renewal or choose an authorized account. Set the account list and **Reserve owner quota for background work** to keep some quota for yourself. Select **Save settings**.

**Accounts and quota** below the list shows usage windows, snapshot time and account sessions including ordinary terminals when detected. Missing data gives no basis to assume 100% remains. Switching consumes the other account’s quota and uses session continuation to preserve history.

**Use 1 reset** explicitly spends one available Codex reset. If the result is unconfirmed, use **Check this reset** to check the previous attempt.

For local models open **Settings → Models**. A compatible running server and valid account are required. Listing GLM, Qwen or Kimi does not start a server or verify availability.`,
    },
    {
      id: "mail", title: "Assignments between entities",
      summary: "Choose another recipient and track delivery.",
      keywords: "assignments delegation mail queue automatic manual receipt",
      related: ["tasks","status","delivery"],
      body: `Choose **⋯ → @ Another recipient** in the composer or use **+** on a phone. This creates a separate assignment for that entity. The **Assignments** panel shows all projects and supports direct creation.

Agents can delegate work linked to a parent task. The sender shows **Waiting for colleagues** while awaiting a result. Messages identify the sender.

Assignments enter the server queue. If the recipient is idle, check **Mail and automatic startup** in its header.

- **Automatic** allows the manager to start it with an available account and no session conflict.
- **Manual only** requires manual handling. A waiting assignment remains queued.
- **Paused** suspends automatic processing for this entity.

Check the reason in **Assignments**. Project pauses also apply. An open Terminal has separate controls. Old pending mail never automatically becomes a new task.

Delivered is a receipt. The result arrives separately as a reply or report. Unconfirmed delivery requires reconciliation before further action to prevent duplicates.`,
    },
    {
      id: "save", title: "Save work and change computers",
      summary: "What survives a failure or a change of device.",
      keywords: "save handoff crash backup sync memory recovery draft",
      related: ["system","terminal","troubleshooting"],
      body: `The server saves **messages and queue state** continuously. The engine keeps separate native history. Accepted messages survive closing the browser. **Drafts** are local to this browser and may be absent elsewhere.

Ask the agent to **save its state** before switching devices or sessions and after important stages. It updates Handoff, memory and relevant Inbox entries, then runs the entity’s normal save procedure. This captures decisions and knowledge beyond the transcript.

Type a save request or select **⋯ → Request save** to queue it after the current step. Read the agent’s final report to confirm success. The processed receipt alone is insufficient.

After a server failure, the manager reconciles history and incomplete work on startup. Interrupted responses may require your decision. Previous effects can persist. Execution stops while the server is off. Restart behavior depends on Windows service settings.

Server backups with restore checks recover files. Knowledge sync delivers them between machines. Save requests record current conclusions.

In another browser open the same server and chat. For local RUN on a different computer, first save, close the previous RUN, wait for knowledge sync and check native history. **Vault sync alone cannot transfer all engine files.**`,
    },
    {
      id: "settings", title: "Navigation, alerts and updates",
      summary: "Search, resize panels and use shortcuts.",
      keywords: "settings notifications sound keyboard updates versions rollback",
      related: ["status","models","history"],
      body: `Search above the list filters projects and chats. **Ctrl+K** opens quick navigation. **Search messages** covers available history. Archive search stays within the selected conversation.

Drag either panel divider. Double-click the **Details** divider to reset its width. Small screens overlay panels on chat. **Compact / Normal / Detailed** changes history display only.

With a mouse, **Enter** sends and **Shift+Enter** adds a line. On a phone **Enter** adds a line and **↑** sends. **Escape** closes help or a panel. **Tab** moves focus. Select text in one message or prefix each quoted line with >. Start your reply without > on the next line. A bar and background mark the quote.

Under **Settings → Alerts** enable completion alerts and **Test alert**. Enable them again after reloading or opening another tab. The tab must be visible. Sound and vibration depend on browser support. Unsupported options are disabled. Closed pages, locked screens and ordinary Terminal sessions receive no background alerts.

**Settings → Engines and updates** covers checking and preparing Codex and Claude versions, application policy, pinning an account version and rollback. The manager switches managed sessions according to activity and checks. Ordinary RUN sessions keep running without automatic restart.

**Refresh projects** rereads the server catalog. Disk synchronization is separate.`,
    },
    {
      id: "troubleshooting", title: "Troubleshooting",
      summary: "Recover connection, find missing messages and check delivery.",
      keywords: "offline problem NetworkError reconnect failed missing error update support",
      related: ["history","delivery","status","save"],
      body: `### Missing history
Check **All messages**, load earlier messages, check the engine in entity information and open **Chat archive**. Ask for the missing source to be checked. Starting a new chat cannot recover the old file.

### Sent but idle
Read the receipt and status. An owner pause, quota or colleague wait can delay delivery. Check the recipient. Previous RUN history is read-only.

### Disconnected or NetworkError
If prompted, allow local network access for this site. Check your home network or WireGuard and server access. In **Server connection** select **Connect** if paused. The panel and button disappear on recovery. Repeated attempts stop deliberately after denial. Previously loaded help remains available.

### Unsure about delivery
Use **Check delivery** or the offered retry of the same request to retain its delivery ID. Avoid copying it into a new message. The first request may have arrived.

### Long silence
Check the last time in **Progress**, task state and quota. The manager reconciles history first during recovery. If nothing changes, tell Orchestration the project, entity, time, status and error text. **Diagnostics** can help.

### Unexpected behavior after an update
Reload the page or use **Ctrl+F5** on a computer. If it persists, attach a screenshot and describe the triggering action. Keep browser data intact to preserve drafts.`,
    },
  ],
} as const satisfies HelpCatalog;
export default enHelp;

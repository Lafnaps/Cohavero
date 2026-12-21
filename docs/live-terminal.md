# Live terminal

Use **Tools > Data & alerts > Live terminal** to see a running CLI on a phone
and enter a line in the same process. The terminal runs in tmux. Cohavero
does not start a shell, list panes or resume an agent from a transcript.

## Try it locally

Start with the [standard installation](../README.md#quick-start-5-minutes). Install
tmux on the same host as the launcher. For a Windows launcher, use tmux in
the default WSL distribution. Run the tmux commands below inside that
distribution. A Windows console session outside WSL cannot be attached.

1. In a separate console, create a disposable echo demo.

   ```sh
   tmux new-session -d -s cohavero-demo -P -F '#{pane_id}' cat
   ```

   The result is a pane ID such as `%3`. To select an existing dedicated CLI
   instead, run `tmux list-panes -a -F '#{pane_id} #{session_name} #{pane_current_command}'`
   and identify its pane. Use the same user and tmux server for both steps.

2. Start Cohavero from an interactive console. Replace `3` with the number
   from the previous step. Include the usual `--dir` if needed.

   ```sh
   npm start -- --terminal-pane 3
   ```

3. Open the workspace in a browser. Choose **Tools > Data & alerts > Live
   terminal** and enter the private access code from the launch console.
   Type a line and tap **Send**. With the demo, the terminal echoes the
   line and `cat` prints it again. A blank **Enter** sends just a return.
   The arrow, Tab and Esc buttons send individual keys.

4. Close the dialog to clear the local view, code and draft. The process
   keeps running. Stop Cohavero with Ctrl+C to revoke the code for all
   clients. Omit the option on the next launch to disable the feature.
   To end only the demo, run `tmux send-keys -t =cohavero-demo: C-d`.

## Access and limits

Treat the code as permission to read and type in the selected terminal.
Keep it private. Avoid sharing a general shell or a pane that will drop
into one after the CLI exits. Do not select a Cohavero-managed worker.
The pane is independent of chat lanes, their Stop controls and the database.

Local use works on direct loopback. For a phone, use an existing authenticated
HTTPS workspace with an explicit `allowedHosts` list, following
[SECURITY.md](../SECURITY.md). A plain HTTP LAN connection does not offer
the tool. The stock host and origin checks and CSP still apply.

The web service reads a plain-text snapshot every second while the dialog
is visible. It starts with the visible pane and includes up to 120 extra
rows as scrollback grows after launch, capped at 65,536 UTF-16 code units. Scroll up to read older output. Return to the bottom to follow new
output. This view does not emulate a full terminal or transfer files.
Use the regular chat composer for file attachments.

A timeout locks input and preserves the last screen and draft. Reconnects
only read. If delivery is uncertain, check the CLI before deciding whether
to send again. A replaced process or tmux server requires a new launch.
Input is blocked in copy mode and in synchronized or input-disabled panes.

## Verify the integration

After `npm run build`, run `node tests/terminal-browser.mjs` on Linux or WSL
with tmux and Playwright's Chromium and WebKit installed. It creates a
temporary instance, a private tmux server and a line reader. It checks startup
with and without the option, real input, connection loss, rotation and a
replaced pane. It never needs a provider login. The HTTP contract tests in
`npm test` run without tmux.

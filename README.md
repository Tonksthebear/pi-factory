# pi-factory

`pi-factory` is a self-contained Pi coding agent extension. It runs Factory tasks, isolated `git worktree` checkouts, automated gates, cross-family reviews, and role swaps on top of `@earendil-works/pi-coding-agent` and `@earendil-works/pi-durable`.

## Installation

Install `pi-factory` from npm with Pi's `npm:` prefix so Pi discovers the extension from `package.json` (`pi.extensions`):

```bash
pi install npm:pi-factory
```

To install from a local checkout:

```bash
cd /path/to/pi-factory
npm ci
npm run build
pi install .
```

You can also pass the checkout path from another directory: `pi install /path/to/pi-factory`.

`pi-factory` requires Node.js `>=22.0.0`.

## Quick start (project setup)

Before creating your first task on a fresh daemon, register a local Git repository as a Factory project.

If you installed from npm, run the CLI with `npx` (or run `npm install -g pi-factory` to put `pi-factory` on `PATH`):

```bash
npx pi-factory add-project myproj /path/to/your/repo MY
```

If you installed from a local checkout, run the compiled CLI entry point (or run `npm link` to put `pi-factory` on `PATH`):

```bash
node ./dist/src/daemon/cli.js add-project myproj /path/to/your/repo MY
```

Then create a task inside Pi (or via the CLI):

```text
/factory create-task myproj "Add health endpoint" --brief "Add GET /health returning 200 OK." --proof "GET /health returns 200."
```

## Architecture

`pi-factory` isolates runtime imports behind two adapter directories so the core engine and store stay independent:

- `src/host/` — The host boundary. `types.ts` defines `FactoryHost` with no Pi imports. `pi-durable.ts` runs durable conversations in SQLite (`pi.agent`, `pi.inbox`, `pi.live`, `pi.usage`). `git.ts` manages local `git worktree` checkouts, check commands, and local merges. `sandbox.ts` enforces OS-level shell sandboxing (`sandbox-exec`, failing closed when unavailable). `plugin-host.ts` composes them as `PiPluginHost`.
- `src/store/` — Append-only SQLite `MIGRATIONS` and synchronous store transactions. The database enforces task phase transitions (`MIGRATIONS[3]`) and one running gate run per task (`MIGRATIONS[6]`).
- `src/engine/` — Task lifecycle, gate runner, cross-family review (`modelFamily`), self-judging rules (`refuseOwn`, `refuseLoosening`), decision cards, role swaps (`swap-thread`), and local merges.
- `src/operations/` — The single operations registry (`src/operations/index.ts` and `src/operations/registry.ts`). One definition generates durable agent tools, Pi extension tools (`pi.registerTool`), and `/factory` slash commands (`pi.registerCommand`).
- `src/daemon/` — Local Unix-socket daemon (`pi-factoryd`) with live event streaming (`subscribe_events`) and standalone CLI (`pi-factory`). Tasks survive terminal closes, and multiple Pi sessions share one Factory state.
- `src/extension/` — The Pi extension entry point (`src/extension/index.ts`). It registers role-scoped tools and `/factory` commands, enforces `pi.on("tool_call")` sandboxing, delivers live watch notices through `pi.sendMessage()`, persists active-branch UI state through `pi.appendEntry()`, and renders interactive `pi-tui` views.

## Configuration

`pi-factory` works with zero configuration by default. You can customize its behavior with environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_FACTORY_DATA_DIR` | OS data dir (`~/.pi-factory`) | Directory for SQLite databases, daemon lock, socket, and `factoryd.token`. |
| `PI_FACTORY_SOCKET` | `<dataDir>/factoryd.sock` | Unix socket path for `pi-factoryd`. |
| `PI_FACTORY_HTTP_PORT` | _(disabled)_ | Loopback (`127.0.0.1`) HTTP and WebSocket API port for `pi-factoryd` (`0` selects an ephemeral port). |
| `PI_FACTORY_WEB_DIR` | _(empty)_ | Directory containing a static SPA bundle served by `pi-factoryd` with `index.html` fallback. |
| `PI_FACTORY_ALLOWED_ORIGINS` | _(empty)_ | Comma-separated opt-in HTTPS/VPN origins (for example `https://my-mac.tailnet.ts.net`) added to the HTTP/WS `Host`, `Origin`, and CSP `connect-src` allowlists. |
| `PI_FACTORY_TRUST_PROXY` | `false` | Set to `1` or `true` behind a local HTTPS reverse proxy so `X-Forwarded-Proto: https` adds `Secure` to the `HttpOnly; SameSite=Strict` session cookie. |
| `PI_FACTORY_VAPID_SUBJECT` | _(first HTTPS allowed origin, or `mailto:pi-factory@example.com`)_ | Optional VAPID contact URI (`mailto:you@example.com` or `https://...`) for Web Push. Updates `<dataDir>/vapid.json` without rotating the existing keypair. |
| `PI_FACTORY_ROLE` | `human` | Active session role for tool visibility and `tool_call` sandboxing (`human`, `worker`, `reviewer`, `delegate`). |
| `PI_FACTORY_TOKEN` | _(empty)_ | Per-thread bearer token required for `worker`, `reviewer`, and `delegate` sessions. Thread sessions never fall back to `factoryd.token`. |
| `PI_FACTORY_PROTECTED_PATHS` | _(empty)_ | Comma-separated relative path prefixes (for example `.github/**,migrations/`) blocked from writes and edits on resolved paths and in shell subprocesses. |
| `PI_FACTORY_WATCH_TRIGGER_TURN` | `false` | Set to `1` or `true` so watch notices delivered by `pi.sendMessage()` trigger a model turn in a delegate session. |

### In-harness `tool_call` sandboxing

The extension hooks `pi.on("tool_call", ...)` to block unsafe actions before a tool executes:

- **Vouched identity for thread sessions**: `worker`, `reviewer`, and `delegate` sessions require a valid `PI_FACTORY_TOKEN` matching their configured role via the daemon (`whoami`) and never fall back to the local human credential (`factoryd.token`). If daemon recovery rotates a delegate's credential, restart the Pi session with the fresh `PI_FACTORY_TOKEN`.
- **Read-only reviewers (`PI_FACTORY_ROLE=reviewer`)**: Blocks `write`, `edit`, and all `factory_*` tools except `factory_get_task` and `factory_review`. Wraps `bash` execution in the OS kernel read-only sandbox (`sandbox-exec` with `(deny file-write*)`), failing closed when an OS sandbox is unavailable.
- **Protected directories and paths**: Resolves symlinks on targets and parent directories before checking `PI_FACTORY_DATA_DIR`, `PI_FACTORY_PROTECTED_PATHS`, and project/task `protected-paths` configured via `/factory protected-paths`, and enforces the same policy on `bash` subprocesses via the OS kernel sandbox (failing closed when unavailable).
- **Self-judging and gate-loosening blocks (`PI_FACTORY_ROLE=worker`)**: Uses the vouched thread's owned tasks and projects to block `factory_review`, `factory_decide` on own-task cards, `factory_cancel` on own tasks, `factory_set_check` on own projects, and `factory_set_pipeline` changes that loosen an owned task's gate (using the same `loosens()` check as `Engine.setPipeline`).

## `/factory` commands

Every command below is generated from `src/operations/index.ts`. Run `/factory help` inside Pi to see live usage.

### Registry commands

- `/factory create-task <project> <title> [--brief <value>] [--proof <value>] [--pipeline <value>] [--pipeline-id <value>] [--parent-key <value>] [--orchestrator <value>] [--scope <value>] [--labels <value>] [--exclusive <value>] [--depends-on <value>] [--priority <value>] [--start <value>]` — Create a task in a project; it starts when a slot is free.
- `/factory create-ticket <project> <request> [--unblocks <value>] [--regresses <value>] [--labels <value>] [--review <value>]` — Create a free-text ticket in shaping phase and spawn its shaping orchestrator.
- `/factory start-task <key>` — Start a drafting task so it enters the queue.
- `/factory amend <key> [--brief <value>] [--proof <value>]` — Update a task's brief or acceptance criteria without resetting unrelated state.
- `/factory pause <key>` — Pause an open task or goal without cancelling it.
- `/factory resume <key>` — Resume a paused task or goal.
- `/factory priority <key> <priority>` — Set an open task's scheduling priority (higher starts first).
- `/factory shaping-agents <project> <role> [--provider <value>] [--model <value>] [--reasoning <value>] [--permission <value>] [--clear <value>]` — Show, set, or clear a project's ticket shaping orchestrator and reviewer agents.
- `/factory list-tasks [--project <value>] [--phase <value>]` — List tasks, optionally of one project or phase.
- `/factory get-task <key>` — Show a task: its stage, gate runs, cards and threads.
- `/factory thread <id> [--limit <value>]` — Show a thread's status, recent transcript messages, and active tool state.
- `/factory cards [--task <value>] [--status <value>]` — List cards, optionally of one task.
- `/factory decide <card> <option> [--note <value>] [--hand-up <value>] [--ask-person <value>]` — Answer a card with an option, hand it up to the next holder, or ask the person from a stop card.
- `/factory steer <key> <text> [--thread <value>]` — Send guidance to a task's active worker without resetting task or gate state.
- `/factory message <key> <text> [--thread <value>]` — Send a message to a task or goal's orchestrator thread without resetting task state.
- `/factory tell <thread> <text>` — Send a direct attributed message to another thread in the same Factory daemon.
- `/factory watch <task> [--project <value>] [--pipeline <value>] [--kinds <value>] [--mode <value>] [--until <value>] [--thread <value>]` — Subscribe a thread to task, project, or pipeline Factory events.
- `/factory unwatch <id> [--task <value>] [--thread <value>]` — Remove one watch by id, or matching watches for a task or thread.
- `/factory watches [--thread <value>]` — List persisted event watches, all or for one thread.
- `/factory events [--since <value>] [--task <value>] [--project <value>] [--limit <value>]` — Read Factory events since a cursor, oldest first.
- `/factory delegate <project> <thread>` — Show, set, or clear a project's delegate thread (`"none"` clears).
- `/factory tell-person <project> <text>` — Read a project's Today status note (omit `<text>`), or replace it as the project's current delegate.
- `/factory lead <key> <thread>` — Show, set, or clear a task or goal's lead thread (`"none"` clears).
- `/factory slice <project> <action> <name> <lead> [--scope <value>] [--labels <value>]` — List a project's standing slices, create one, or hand one over to another lead.
- `/factory cancel <key>` — Cancel a task; its worktree stays.
- `/factory set-pipeline <key> [--pipeline <value>]` — Replace a task's pipeline while it is queued or building.
- `/factory set-check <project> <name> [--command <value>]` — Set or remove a project check command.
- `/factory swap-thread [--thread <value>] [--task <value>] [--role <value>] [--project <value>] [--slice <value>] [--provider <value>] [--model <value>] [--reason <value>] [--request-id <value>]` — Swap an active worker, respondent, orchestrator, delegate, or lead thread onto another model.
- `/factory repair` — Reconcile missing worktrees, pending stops, swaps, and held threads on a running daemon.
- `/factory pipelines` — List built-in presets and saved pipelines, and which projects default to each.
- `/factory pipeline <id> [--project <value>] [--full <value>]` — Show a pipeline by id, or the default pipeline of a project.
- `/factory save-pipeline <pipeline>` — Save or update a named pipeline in SQLite; running tasks keep theirs.
- `/factory remove-pipeline <id>` — Remove a saved pipeline; projects using it fall back to default.
- `/factory use-pipeline <project> <pipeline-id>` — Assign a built-in or saved pipeline as a project's default.
- `/factory base-branch <project> <branch> [--clear <value>]` — Show or set a project's base branch; `--clear` restores the repo default.
- `/factory limit <project> <count>` — Show or set max concurrent in-flight tasks for a project; `"none"` removes the limit.
- `/factory role-agents <project> <role> [--provider <value>] [--model <value>] [--reasoning <value>] [--permission <value>] [--clear <value>]` — Show, set, or clear per-role provider/model/permission overrides for a project.
- `/factory key-prefix <project> <prefix>` — Show or set a project's task key prefix (2 to 6 letters) for new tasks.
- `/factory protected-paths <project> [--add <value>] [--remove <value>] [--clear <value>]` — Show, add, remove, or clear a project's protected path globs.
- `/factory shared-paths <project> [--globs <value>] [--clear <value>]` — Show, replace, or clear a project's shared path globs (exempt from overlap blocking).
- `/factory overlap-policy <project> <policy>` — Show or set a project's overlap policy (`"run"` or `"wait"`).
- `/factory providers` — List the model providers and their models.
- `/factory help` — Print all available `/factory` commands.

### Interactive `pi-tui` views

The Pi extension adds interactive views on top of the registry commands:

- `/factory` (aliases: `/factory dashboard`, `/factory board`, `/factory ui`) — In an interactive Pi TUI session (`ctx.hasUI === true`), bare `/factory` opens the full-viewport 3-pane BB-style Factory workspace directly (`ctx.ui.custom()`). In headless/non-UI mode, bare `/factory` falls back to `/factory help`. Responsive layouts: `>= 130` cols shows 3 panes side by side; `96–129` cols shows 2 panes with `t` toggling the thread console; `< 96` cols (including `80×24`) shows a single switchable pane with a minimal 2-line context-aware footer:
  - **Left Sidebar**: Projects grouped with delegate status and elapsed time, plus nested goal trees and child task chips (`Enter` on a task opens its Ticket View in the Center Pane).
  - **Center Workspace**: Human-first hero header (`Nothing needs you` vs `N cards need you`, running count, `[+ New task (n)]`, `[+ New ticket (N)]`) and 3 tabs:
    - `1` (`Today`): **Needs you** open cards with inline option preview (`Enter` opens and focuses the thread that needs you in the Thread Console without closing the dashboard; `c` answers the card inline), **From delegates** latest `tell-person` notes per project, and **Running now** active tasks (`Enter` opens the Ticket View).
    - `2` (`Work`): Filterable task and goal tree (`f` / `Tab` cycles `active`, `queued`, `done`, `all`); `Enter` opens the full scrollable BB-style **Ticket View** in the Center Pane.
    - `3` (`Agents`): Active and idle threads (`worker`, `reviewer`, `orchestrator`, `delegate`, `lead`) with model, tokens, and `LiveDoc` status (`Enter` focuses the thread in the Right Thread Console).
    - **Ticket View**: Scrollable detail view (`j`/`k`, `PageUp`/`PageDown`, `g`/`G`) showing header metadata (key, title, phase/stage/round, pipeline, priority, paused badge, branch), original request and wrapped brief, numbered acceptance criteria with evidence/status, pipeline stages and gate run results, goal children and dependencies (`Tab`/`Enter` to jump), open cards (`c` to answer), attached threads, and recent events. Press `Esc` or `Backspace` to return to the previous tab without closing the dashboard.
  - **Right Pane (Live Thread Console)**: Docked live Pi conversation with streaming `LiveDoc` output, active tool status, collapsible/expandable tool-call blocks (`o`), full-featured multi-line bottom composer (`i` / `Enter` to type, `Left` / `Right` / `Home` / `End` cursor movement, `Shift+Enter` or `Alt+Enter` for newlines, `Up` / `Down` sent-message history, `Enter` to send via `steer` / `message` / `tell` with optimistic echo), and inline actions:
    - `z`: Toggle full-screen zoom on the active thread console (`z` or `Esc` pops back to the workspace).
    - `o`: Expand or collapse tool-call arguments and outputs inline.
    - `c`: Answer an open decision card for the selected task.
    - `s`: Open the `swap-thread` model picker for the selected task.
    - `p`: Pause or resume the selected task inline.
  - **Workspace navigation & quick actions**: `h` / `l` or `Ctrl+Left` / `Ctrl+Right` switches pane focus, `b` toggles the sidebar, `t`: Open the live thread viewer / focus or toggle the Thread Console, `n` / `N` opens quick New Task / New Ticket prompts, `r` refreshes, and `q` or `Esc` closes the workspace and unsubscribes all streams.
- `/factory thread <id>` — Open the interactive live thread viewer and console (`ctx.ui.custom()`) subscribed to real-time updates via `subscribe_thread` (falls back to formatted transcript output when `ctx.hasUI` is `false`).
  - `j` / `k`, arrow keys, or `PageUp` / `PageDown`: Scroll the conversation transcript.
  - `g` / `G`: Jump to the top or jump to the bottom and re-enable auto-follow.
  - `i` or `Enter`: Focus the bottom input prompt to send a message directly to the viewed thread (routes via `steer` for a task's active worker, `message` for an orchestrator, or `tell` for any other thread).
  - `Esc`: Exit input mode, or close the viewer and unsubscribe when in browse mode (`q` also closes in browse mode).
- `/factory answer [card-id]` — Open a `ctx.ui.select()` modal to pick and answer an open decision card (press `Esc` on any prompt, including the optional note, to cancel without answering).
- `/factory swap [task-key]` — Open a `ctx.ui.select()` picker to swap an active task onto another provider and model.

The extension maintains a persistent status footer (`ctx.ui.setStatus`) that updates live from daemon events, persists active-branch UI state through `pi.appendEntry()`, and delivers watch notices and open cards into active sessions through `pi.sendMessage()`.

## Agent tools

The single operations registry generates all `factory_*` agent tools. Role rules control which session receives each tool:

| Tool | Roles | Purpose |
| --- | --- | --- |
| `factory_create_task` | `any` | Create a Factory task. |
| `factory_create_ticket` | `any` | Create a free-text ticket in shaping phase and spawn its shaping orchestrator. |
| `factory_shape_task` | `orchestrator` | Finalize a shaping ticket into a single structured task. |
| `factory_propose_tasks` | `orchestrator` | Decompose a shaping ticket into a multi-task goal with child tasks. |
| `factory_start_task` | `any` | Start a drafting task so it enters the queue. |
| `factory_amend` | `any` | Update a task's brief or acceptance criteria without resetting unrelated state. |
| `factory_pause` | `any` | Pause an open task or goal without cancelling it. |
| `factory_resume` | `any` | Resume a paused task or goal. |
| `factory_priority` | `any` | Set an open task's scheduling priority (higher starts first). |
| `factory_shaping_agents` | `any` | Show, set, or clear a project's shaping orchestrator and reviewer agents. |
| `factory_list_tasks` | `any` | List Factory tasks with their phase. |
| `factory_get_task` | `any`, `reviewer` | Inspect a task, its gate runs, cards, and threads. |
| `factory_thread` | `any` | Inspect a durable thread's transcript, tool calls, and live status. |
| `factory_submit` | `worker` | Submit stage work and criterion evidence to the gate. |
| `factory_ask` | `worker`, `orchestrator` | Open a decision card with 2 to 4 options. |
| `factory_review` | `reviewer` | Record a `pass` or `fail` independent review. |
| `factory_cards` | `any` | List decision cards. |
| `factory_decide` | `any` | Answer a decision card, escalate with `handUp`, or open a human card from a stop card with `askPerson`. |
| `factory_steer` | `any` | Send durable guidance to a task's active worker without resetting task or gate state. |
| `factory_message` | `any` | Send a durable message to a task or goal's orchestrator thread. |
| `factory_tell` | `any` | Send a direct attributed message to another thread in the same daemon. |
| `factory_watch` | `any` | Subscribe a thread to task, project, or pipeline Factory events. |
| `factory_unwatch` | `any` | Remove persisted watch subscriptions by ID, task, or thread. |
| `factory_watches` | `any` | List persisted event watch subscriptions. |
| `factory_events` | `any` | Read Factory events since a cursor, oldest first. |
| `factory_delegate` | `any` | Show, set, or clear a project's delegate thread. |
| `factory_tell_person` | `any` | Read or update a project's Today status note for the human. |
| `factory_lead` | `any` | Show, set, or clear a task or goal's lead thread. |
| `factory_slice` | `any` | List, create, or hand over standing project slices with lead threads. |
| `factory_cancel` | `any` | Cancel a task that has not merged. |
| `factory_set_pipeline` | `any` | Replace a task's pipeline while queued or building. |
| `factory_set_check` | `any` | Set or remove a project check command. |
| `factory_swap_thread` | `any` | Swap an active Factory thread onto another model. |
| `factory_repair` | `any` | Reconcile worktrees, pending stops, swaps, and held threads. |
| `factory_pipelines` | `any` | List built-in presets and saved pipelines. |
| `factory_pipeline` | `any` | Show a pipeline by ID or a project's default pipeline. |
| `factory_save_pipeline` | `any` | Save or update a named pipeline in SQLite. |
| `factory_remove_pipeline` | `any` | Remove a saved pipeline. |
| `factory_use_pipeline` | `any` | Assign a built-in or saved pipeline as a project's default. |
| `factory_base_branch` | `any` | Show or set a project's base branch. |
| `factory_limit` | `any` | Show or set max concurrent in-flight tasks for a project. |
| `factory_role_agents` | `any` | Show, set, or clear per-role provider/model/permission overrides. |
| `factory_key_prefix` | `any` | Show or set a project's task key prefix. |
| `factory_protected_paths` | `any` | Show, add, remove, or clear a project's protected path globs. |
| `factory_shared_paths` | `any` | Show, replace, or clear a project's shared path globs. |
| `factory_overlap_policy` | `any` | Show or set a project's overlap policy (`run` or `wait`). |
| `factory_providers` | `any` | List available model providers and models. |

## Tickets, multi-task goals, and lifecycle controls

Use `/factory create-ticket` when you have a free-text request instead of a full brief and acceptance criteria. The Factory places the ticket in `shaping` and spawns a shaping orchestrator thread configured by `/factory shaping-agents`.

```text
/factory shaping-agents myproj orchestrator --provider anthropic --model claude-sonnet-4-6
/factory shaping-agents myproj reviewer --provider openai --model gpt-5.2
/factory create-ticket myproj "Add rate limiting to the login endpoint and document the headers" --review true
```

The shaping orchestrator inspects the repository, asks clarifying questions with `factory_ask` when needed, and finalizes the ticket:

- Call `factory_shape_task` to produce one structured task (title, brief, acceptance criteria, optional scope, dependencies, priority, or pipeline).
- Call `factory_propose_tasks` to produce a `plan-verify` multi-task goal with child tasks and `dependsOn` links.

When `--review true` is set, a cross-family plan reviewer checks the shaped output before the Factory queues the task or creates the goal children. For a `plan-verify` goal, child tasks unlock automatically as their dependencies reach `done`. After every child reaches `done`, the Factory wakes the goal's verifier on a fresh checkout that includes the merged child commits. Cancelling a goal cancels all unfinished child tasks atomically.

Control task lifecycles with `/factory start-task`, `/factory amend`, `/factory pause`, `/factory resume`, and `/factory priority`:

```text
/factory create-task myproj "Add metrics" --brief "Expose /metrics." --proof "GET /metrics returns 200." --start false
/factory start-task MY-1
/factory priority MY-1 50
/factory amend MY-1 --brief "Expose /metrics in Prometheus text format." --proof "GET /metrics returns 200 with Prometheus text."
/factory pause MY-1
/factory resume MY-1
```

## `swap-thread` examples

Swap an active task's worker onto another model by task key:

```text
/factory swap-thread --task PIF-1 --provider openai --model gpt-5.4 --reason "Switch to a second model family after two failed rounds"
```

Swap by explicit thread ID with role disambiguation and an idempotency key:

```text
/factory swap-thread --thread 42 --role respondent --provider anthropic --model claude-sonnet-4-6 --reason "Primary reviewer provider hit rate limit" --request-id swap-42-1
```

Or open the interactive picker inside Pi:

```text
/factory swap PIF-1
```

## Daemon management

`pi-factory` starts `pi-factoryd` automatically when you run a tool, a `/factory` command, or the standalone CLI. With `npx` (npm install), `node ./dist/src/daemon/cli.js` (local checkout), or `pi-factory` on `PATH`:

```bash
npx pi-factory add-project myproj /path/to/repo MY
npx pi-factory list-tasks
npx pi-factory get-task MY-1
npx pi-factory web
npx pi-factory repair
npx pi-factory stop
```

To run the daemon explicitly with a custom data directory, socket, loopback HTTP/WebSocket API, or static web bundle:

```bash
npx pi-factoryd --data-dir ~/.pi-factory --socket ~/.pi-factory/factoryd.sock --http-port 0 --web-dir /path/to/pi-factory-web/dist
```

When HTTP is enabled, `pi-factoryd` binds only to `127.0.0.1`, writes its active URL to `<dataDir>/factoryd.http` (mode `0600`), and removes that file on shutdown. `pi-factory web` ensures the daemon runs with HTTP enabled and prints a single-use launch URL (`http://127.0.0.1:<port>/auth?token=<nonce>`) that exchanges into an `HttpOnly; SameSite=Strict` session cookie and redirects to `/`. All HTTP and WebSocket requests enforce a strict `Host` allowlist and strict `Content-Security-Policy` headers. Mutating HTTP requests and WebSocket upgrades also enforce a strict `Origin` allowlist, and all `/api/*` endpoints (`GET /api/health`, `GET /api/bootstrap`, `POST /api/op/:name`, `GET /api/tasks/:key`, `GET /api/threads/:id/transcript`, `GET /api/push/vapid-key`, `POST /api/push/subscribe`, `DELETE /api/push/subscribe`, `POST /api/push/test`, and `WS /api/ws`) require cookie or bearer-token authentication.

### VPN, HTTPS reverse proxy, and iOS PWA Web Push

`pi-factoryd` always binds to `127.0.0.1` by default and includes built-in RFC 8291 (`aes128gcm`) and RFC 8292 (VAPID) Web Push support with zero external accounts or dependencies. On first HTTP start, the daemon generates a local ECDSA P-256 VAPID keypair in `<dataDir>/vapid.json` (mode `0600`) and stores push subscriptions in SQLite.

To receive locked-screen iOS Home Screen PWA and desktop push notifications over a private VPN (such as Tailscale Serve or Caddy):

1. Start `pi-factoryd` on a fixed loopback port with your HTTPS VPN origin and trusted proxy headers enabled:

   ```bash
   PI_FACTORY_HTTP_PORT=4319 \
   PI_FACTORY_WEB_DIR=/path/to/pi-factory-web/dist \
   PI_FACTORY_ALLOWED_ORIGINS=https://my-mac.tailnet.ts.net \
   PI_FACTORY_TRUST_PROXY=1 \
   PI_FACTORY_VAPID_SUBJECT=mailto:you@example.com \
   npx pi-factoryd
   ```

   When `PI_FACTORY_VAPID_SUBJECT` is omitted and `PI_FACTORY_ALLOWED_ORIGINS` contains an `https://` origin, `pi-factoryd` uses that `https://` origin as the VAPID subject (compatible with Apple Push). Setting `PI_FACTORY_VAPID_SUBJECT` updates the subject in `<dataDir>/vapid.json` without rotating the existing keypair.

2. Point your HTTPS reverse proxy at `http://127.0.0.1:4319` and forward `Host` and `X-Forwarded-Proto: https` (for example, `tailscale serve --bg http://127.0.0.1:4319`).
3. Open `https://my-mac.tailnet.ts.net` on iOS Safari, tap **Share → Add to Home Screen**, open the installed web app, sign in, and enable notifications.
4. `pi-factoryd` automatically dispatches encrypted push notifications for human-held decision cards (`card_opened`), failed gates (`gate_failed`), and merged tasks (`merged`), and removes expired subscriptions when the push service returns `404` or `410`.

To stop a running daemon from the CLI (or programmatically via `DaemonClient.shutdown()`):

```bash
npx pi-factory stop
# Or from a local checkout:
node ./dist/src/daemon/cli.js stop
```

`pi-factoryd` holds an exclusive lock (`factoryd.lock`), writes a local human bearer token (`factoryd.token`, mode `0600`), streams live events to subscribed Pi sessions, and waits for startup reconciliation before accepting client requests.

## Troubleshooting

- **Daemon connection closed or stale socket**: Run `/factory repair` or any `/factory` command again. The extension automatically reconnects and restarts `pi-factoryd` if the previous process exited.
- **Missing or broken worktree after a crash**: Run `/factory repair` to reconcile missing worktrees and release held conversations once their checkouts are usable.
- **Tool call blocked by sandbox or rotated delegate credential**: Check `PI_FACTORY_ROLE`, `PI_FACTORY_TOKEN`, and `PI_FACTORY_PROTECTED_PATHS`. `worker`, `reviewer`, and `delegate` sessions require a vouched `PI_FACTORY_TOKEN` matching their role and never fall back to `factoryd.token`. If `pi-factoryd` restarts and rotates a delegate's token, exit and restart the Pi session with the fresh `PI_FACTORY_TOKEN`. Reviewers run read-only under the OS shell sandbox (failing closed if unavailable), workers cannot self-judge or loosen their own task's gate, and no session can read `factoryd.token` inside `PI_FACTORY_DATA_DIR`.
- **Interactive overlay unavailable**: `/factory` (dashboard), `/factory board`, `/factory answer`, and `/factory swap` require an interactive Pi TUI session (`ctx.hasUI === true`). In headless or print mode, bare `/factory` falls back to `/factory help`; use `/factory list-tasks`, `/factory cards`, `/factory decide`, and `/factory swap-thread`; `/factory thread <id>` falls back automatically to formatted transcript output.

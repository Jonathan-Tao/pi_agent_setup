# pi_agent_setup

Portable Pi agent configuration. Managed files are symlinked into `~/.pi/agent`, so edits made there immediately appear in this repository's working tree.

## Set up a new machine with Pi

1. Install Pi and Git.
2. Clone and enter this repository:

   ```sh
   git clone git@github.com:Jonathan-Tao/pi_agent_setup.git
   cd pi_agent_setup
   ```

3. Start Pi from the repository:

   ```sh
   pi
   ```

4. Tell the agent:

   > Set up this machine's Pi configuration to match the shared setup in this repository. Run the installer, inspect this host, and create or update my machine-local `~/AGENTS.md` without overwriting existing instructions. Do not put machine-specific information or secrets in the repository.

The repository's `AGENTS.md` directs Pi through the setup. The agent will:

1. Run `./install.sh`.
2. Back up conflicting managed files under `~/.pi/agent/backups/`.
3. Link the shared configuration into `~/.pi/agent`.
4. Inspect the host and create or update the untracked, machine-local `~/AGENTS.md`.
5. Ask you to restart Pi or run `/reload`.

For a non-agent installation, run `./install.sh` directly and create `~/AGENTS.md` using the guidance below.

## Machine-local context

`~/AGENTS.md` is not part of this repository. It gives Pi host-specific context without leaking those details into the shared setup. Preserve anything already in the file and keep it short. Include only useful facts such as:

```markdown
# Machine context (pi)

- **OS:** [distribution and base]
- **Desktop:** [desktop and display protocol]
- **Shell:** [interactive shell]
- **Packages:** [preferred package manager]
- **Project locations:** [important local paths, if any]

Keep this file short. Project-specific rules go in each repository's `AGENTS.md`.
```

The setting-up agent should discover these values from the host rather than copying another machine's values. Do not include passwords, API keys, tokens, account data, or other secrets.

## Managed configuration

- `AGENTS.md` — global instructions/system-prompt context
- `settings.json`, `keybindings.json`, `presets.json`
- `agents/` and `extensions/`

## Daily use

- Use [`/plan`](extensions/plan-mode/README.md) or Shift+Tab for read-only investigation. Use `/thinking` for reasoning effort.
- Use `/tools` to change individual tools. Use `/preset web-dev` for Playwright, `/preset delegate` for subagents, and `/preset implement` for the startup tools. Ctrl+Shift+U cycles tool presets. No preset changes the model.
- Use `/approval ask` to confirm commands and changes. `/approval auto` permits normal work. Both modes block selected destructive commands and writes to system device paths. These checks are not an OS sandbox.
- Pi's native `find` and `grep` use `fd` and `rg`. The shell can use those binaries directly. `google_search` searches the web. `pdf` uses Poppler for local documents. Playwright loads on first use.
- Use `/ps` to inspect background commands. Pi stops them on session replacement, reload, or exit. During planning or a quota pause, results wait for the next prompt instead of starting a run.
- Press Enter in an empty editor to interrupt and submit queued text once, in Pi's order (steering, then follow-ups). Escape cancels forced submission. Alt+Up restores the queue for editing.
- Use `/btw <question>` for isolated research, `/btw stop` to cancel, and `/copy-all` for the current conversation. Notifications run only in the TUI.

## Delegation

For research help during planning, enable `subagent` first or start Pi with `pi --preset delegate --plan`. Both roles use the current model in an in-memory Pi SDK session. `fast` uses low reasoning and read-only tools. `agent` inherits the parent's reasoning level and can use its active shell, edit and write tools. Calls pass through the parent's permission checks. Neither role can delegate again. The managed role prompts live in `agents/`. Project agents and arbitrary working-directory overrides are not loaded.

Use `agent` and `task` for one job, `tasks` for parallel jobs, or `chain` for sequential jobs with `{previous}`. A batch accepts up to eight tasks. Up to three readers and one writer run together. Expand the progress display for complete results.

## Quota handoff

The TUI shows context use separately from the remaining Codex subscription windows. `/usage` shows reset times. Pi reads response headers and stream events, not a separate account endpoint. Missing or expired data shows as unknown. Other providers do not trigger quota pauses.

At 5% remaining or less, Pi pauses unfinished work after the tool batch. It stops child sessions, saves a handoff in the current branch and asks Pi to compact. Very short sessions retain their full context. If compaction fails or quota is exhausted, resume manually from the original transcript.

Automatic continuation is off by default. Use `/continue on` to arm one automatic resume after the last limiting window resets. Keep Pi open. Use `/continue off` or Escape to disarm it. Pi requires a known reset, an unchanged idle session, no pending input, and no open dialog. It does not approve plans or launch a background service. After restarting Pi, resume the session manually.

## Development

Use `pi update` for Pi itself. Run `npm ci --ignore-scripts` at the repository root after `./install.sh` to install development dependencies. Run `npm run check` and `npm test`. The tests use a local simulated provider and temporary sessions. They do not need a subscription.

The background terminal and copy extensions were adapted from [Ben Davis's public Pi setup](https://github.com/davis7dotsh/my-pi-setup).

Commit and push repository changes normally when you want them available to other machines. The setup intentionally excludes credentials (`auth.json`), sessions, trust decisions, caches, downloaded packages, and generated model data.

## Portability

Keep machine-specific paths, operating-system details, package-manager preferences, hardware notes, and other host-local instructions in context files outside this repository (for example, a parent-directory `AGENTS.md`). Files committed here must remain portable across machines.

# Plan mode

Use `/plan on`, `/plan off`, or `/plan` to toggle. The shortcuts are Shift+Tab and Ctrl+Alt+P. Start Pi with `--plan` or `--preset plan` for read-only investigation.

Plan mode filters the current tool selection. It allows `read`, `find`, `grep`, `ls`, `question`, `google_search`, and `pdf`. If `subagent` was enabled, only `fast` tasks can run. Mixed batches are blocked. The execution gate applies to nested calls. It is not a sandbox for user commands or installed extensions.

Pi offers four choices after the final answer contains `Plan:` and a numbered list:

- **Execute plan** restores the previous tool selection before the next request.
- **Execute plan (clear planning context)** starts a child session with the approved plan. If cancelled, use `/plan-execute-clear` to retry. A new planning prompt invalidates the pending handoff.
- **Stay in plan mode** or Escape keeps the read-only restriction.
- **Exit plan mode** restores the previous tool selection without starting implementation.

The extension owns `/tools` and `/preset` so they cannot change the selection during planning. It restores state from the current branch on reload, resume, and tree navigation. Pi handles compaction. The approved plan remains available during execution.

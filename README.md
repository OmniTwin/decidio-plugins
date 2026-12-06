# Decidio plugins

Decidio is your organisation's record of what was decided or approved, by whom, and whether it still holds. This repository is
Decidio's plugin marketplace for Claude Code.

| Plugin | For | What it does |
|---|---|---|
| `decidio` | Anyone who works with their organisation's decisions | The assistant checks your organisation's decisions, approvals and policies in Decidio whenever they could change the answer. The Decidio connector and the skill that says when to look. |
| `decidio-approvals` | Developers using Claude Code | A person approves Claude Code's destructive commands (`rm -rf`, `git push --force`, `DROP TABLE`, `terraform apply`, ...) before they run. Installs `decidio` with it. |

## Install in Claude Code

```
/plugin marketplace add OmniTwin/decidio-plugins
/plugin install decidio@decidio
/plugin install decidio-approvals@decidio
```

Install `decidio-approvals` only if you want approvals for Claude Code's commands; `decidio` alone gives you the context.

## Using Codex or Cursor?

`decidio-approvals` is for Claude Code only: its hooks don't run in other coding agents. Approvals for Codex and Cursor are
installed by Decidio's command line instead, on the computer the agent runs on:

| Coding agent | Command |
|---|---|
| Codex (CLI and Desktop) | `npx @decidio/sdk connect --host codex` |
| Cursor (agent CLI and desktop app) | `npx @decidio/sdk connect --host cursor` |
| Claude Code, without the plugin | `npx @decidio/sdk connect` |

Codex's sandbox has no network access, so run `connect` outside it (Codex asks you to approve that) or in a terminal. Codex then
runs Decidio's hook only after you trust it once in Codex → Settings → Hooks.

More: https://decidioai.com/coding-agents/ and https://decidioai.com/llms.txt

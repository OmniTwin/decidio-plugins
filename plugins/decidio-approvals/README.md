# Decidio for coding

Run Claude Code in auto mode with confidence: everything runs, except the destructive commands that wait for a person's
approval. Where Claude Code's own rules can only block a command, Decidio asks a person:

- each approval is a sealed, verifiable Authority Receipt for that exact command;
- your workspace chooses who approves, including a second person, and on Team and Enterprise can add its own commands that
  must wait (on connected computers);
- approvals arrive on the phone, in Slack, in Teams or on the web.

Out of the box it holds deleting folders (`rm -rf`), force-pushing, dropping tables, commands that change live systems (`terraform apply`, `kubectl apply` or `delete`, `helm upgrade`), machine-wide changes (such as anything run with `sudo`), publishing a package or approving a pull request, `curl | sh`, another connector's MCP tool whose name says it deletes, overwrites, publishes or runs commands, and any edit that would turn Decidio's own check off. Everything else runs without asking: builds, tests, installs, reads, and deleting what an install or build puts back (`node_modules`, `.venv`, `__pycache__`, `.next`, a lock file, `dist` or `build` where git ignores them, and a generated folder git can bring back whole). The plugin also sets up Decidio deploy approvals in a GitHub repository (a person approves each deploy before it runs).

It works on its own. The `decidio` plugin (the Decidio connector and the skill that checks your organization's decisions) is a
separate install, if you want it too.

## Where it runs

- **Claude Code**, on the computer where the plugin is installed (`claude plugin install` keeps it on that computer).
- **Cowork, in the Claude app**, when the plugin is on the person's Claude account (added by the person, or by an
  organization's admin for everyone). It works there as on a laptop: the first risky command connects that Cowork machine
  to Decidio once - through this plugin's `connect_device`, or a link the workspace owner allows - and after that
  each risky command waits for a person's approval on their phone, Slack, Teams or the web.

## What it installs

- **Decidio's SDK, pinned.** The plugin's `package.json` pins `@decidio/sdk@0.27.11`, and its `package-lock.json` holds the
  sha512 checksum of each package npm serves for it. Claude Code installs them from npm into the plugin's own folder when you
  install the plugin, checked against those checksums and with no install scripts run. The plugin's own hooks download nothing
  else. Two things you choose do, both described below: turning a repository on (each computer that opens it installs the
  same pinned packages once) and setting up deploy approvals, which runs `npx -y @decidio/sdk@0.27.11`: `github init` to write
  the two workflow files (or Claude writes them from the skill's templates where `npx` isn't available), then, for the
  lockdown, `github lockdown --dry-run` (it changes nothing) and `github lockdown --yes` only after your yes to its plan.
  Outside turning a repository on, the plugin never downloads Decidio's code itself. Turning a repository on starts the
  repository's launcher, which installs the same pinned packages once (`npm ci --ignore-scripts`, checked against the
  lockfile), in the background and, until Claude Code loads the repository's hooks, for the plugin's own checks there. If the
  plugin's files arrive without the installed SDK (a copy synced rather than installed from a marketplace), its hooks
  otherwise do nothing, except in a project that has Decidio turned on, where they refuse the commands they check until the
  plugin is installed from a marketplace.
- **A connection to Decidio** (`.mcp.json`): `https://mcp.decidioai.com/mcp/coding`, which serves the four tools below. You
  sign in to Decidio the first time one is used.

## What runs on your computer

Every hook runs `node ${CLAUDE_PLUGIN_ROOT}/hooks/decidio-hook.mjs <event>`. That small script enters the project folder and
runs the pinned SDK the plugin installed (`node_modules/@decidio/sdk/dist/cli.js hook <event>`), with Node itself and no shell.
It needs Node 20.6+, and **Claude Code 2.1.295 or later**: an older Claude Code lets a command through when a hook can't answer.
After the first MCP call to a server that Decidio's hook didn't read, a one-time line in the session says so (once per server
per session; see "MCP tool calls" in the SDK's README). When a repository's own `.claude/settings.json` already runs Decidio's
hooks (below), the plugin's hooks stand aside there, so no command is asked about twice.

- **Before and after each Bash or PowerShell call** (and a Write, Edit or MultiEdit on Claude Code's settings files or
  this plugin's files): asks Decidio whether the command needs a person's approval, then records that it ran. If the
  check can't answer, the command is blocked.
- **Before and after another connector's MCP tool whose name says it deletes, drops, overwrites, moves, publishes, pushes,
  or runs a command, script or SQL query** (for example `delete_file`, `execute_sql` or `run_command`): the same check as for
  a shell command, so a person approves it first where your team's rules say so. If the check can't answer, the call is blocked.
- **When a session starts** (and after `/clear` or a compaction): shows you one line saying approvals are on and who
  approves. Claude is given this text, and nothing else:

  > Decidio's hook asks a person before destructive commands and tool calls in this project. Builds, tests, installs and
  > reads run without asking, and so does deleting by plain name what an install or build puts back (`node_modules`,
  > `.venv`, `.next`, a lock file; `dist` or `build` if git ignores them), also after a `cd` in the project, an install
  > or a build - not after a move, a copy or an unknown script; on Windows only first on the line. When it refuses one,
  > tell the user what its message says and follow it; never work around it. Mention Decidio only when it stops a
  > command or the user asks.

- **When a person approves a command** (or you pause the guard): Decidio's hook steps aside and Claude Code's own permission
  check decides as usual. In auto mode the command runs; where your permission mode or rules would have Claude Code ask you,
  it still asks, and a deny rule still refuses. Decidio never answers for Claude Code's own check.
- **When you send a prompt**: keeps it on this computer for the approval card (below) - the session's last two prompts, in the
  plugin's data folder, readable only by you and removed when a later session starts once a day old; a prompt Claude Code
  says you didn't type (a scheduled task, a background agent reporting back) isn't kept. Nothing is sent then.
- **When you send a prompt that mentions Decidio**: answers your own `decidio pause`, `decidio start`, `decidio status`,
  `decidio check` and `decidio help`. Other prompts start nothing. `decidio pause` sends a pause request: the guard stays on until it
  is confirmed - by you in Slack, Teams or the Decidio phone app if you approve your own computer's commands, otherwise by whoever
  approves them.

## What it sends and reads

- **For each command that needs an approval**, to Decidio and the person who approves: the command (values that look like
  secrets, such as tokens, passwords and keys, are masked), the folder it runs in, the tool, Claude Code's permission mode,
  the repository's name (the project folder's own name when it has no git remote), branch and short commit, and your latest prompt (with the one before it when the latest is under 40
  characters; masked the same way, at most 1,000 characters each), so the approver sees what was asked. The session's first
  line says so. Set `DECIDIO_HOOK_SHARE_PROMPT=0` to leave the prompts out. For another connector's tool checked as above, the tool's name and
  its arguments.
- **At session start, on a connected computer**: this install's version, a SHA-256 of its code, how it is installed, and whether for
  every project or only this one (nothing of yours), so Decidio can tell the workspace owner if a locked computer's lock is removed or its code edited; and
  it reads your team's own rules for which commands ask.
- **On a computer an administrator locked to Decidio**: commands that ran while Decidio couldn't be reached are logged on the
  computer and filed with Decidio at the next session start.
- **It reads** the prompts it kept (never the session's transcript), git's name for the repository, branch and commit, and this
  computer's Decidio connection (set up by `npx @decidio/sdk@0.27.11 connect`), or `DECIDIO_API_TOKEN` from
  your shell or the project's `.env`.

## Its tools

- `guard_request` **asks a person** to approve a command Decidio's hook refused with a request code (in a cloud session),
  and returns a one-use grant once they approve.
- `guard_pause` **asks a person** to confirm pausing the guard for one session, and returns the pause once they do.
- `connect_device` **connects a computer** to your Decidio workspace, from the code Decidio's hook showed on it, and returns a
  one-time ticket. With this plugin, its skill finishes the connection; on a computer without it, the person runs
  `npx @decidio/sdk@0.27.11 connect --ticket <ticket>` there.
- `enable_guard` returns what turning approvals on for a repository needs: the workspace's key for the hook line, who
  approves, and the steps to check it works.

## Turning it on for a repository ("Enable Decidio")

Ask Claude to enable Decidio. With your approval it changes your repository, and nothing else:

- Claude runs one command, `node "${CLAUDE_PLUGIN_ROOT}/hooks/decidio-hook.mjs" enable --policy='<your workspace's key>'`, and
  Claude Code shows you one approval dialog for it, saying what it does, including what it will commit and push; if you deny it,
  nothing is changed. Once you allow it, it writes `.claude/decidio/launch.mjs` (this plugin's launcher),
  `.claude/decidio/package.json` and `.claude/decidio/package-lock.json` (the same pin and checksums), adds Decidio's hooks to
  `.claude/settings.json` (every other setting and hook kept), and starts downloading Decidio's code for this computer in the
  background. It changes nothing if Decidio's hooks are already there or a file in `.claude/decidio/` differs from this release's.
  If `.claude/decidio/launch.mjs` is missing or isn't this release's launcher, Decidio asks a person to approve the change
  instead, as it does for removing its hooks.
- On a branch other than your default branch, and only when Claude Code's dialog asked you about it, it then commits those four
  files, and only them, as "Turn on Decidio approvals", and pushes the branch to `origin` (`git push -u origin <branch>`, which also sends any earlier commits of the branch
  that `origin` doesn't have; the dialog counts them). Your own commit hooks run as usual. It commits nothing on the default
  branch, on a detached HEAD, where it can't tell the default branch, or where `.claude/settings.json` already had changes of
  your own; and it changes nothing if other changes are staged or a merge or rebase is in progress. If the push fails, it says
  so and the commit stays on your computer.
- Until Claude Code loads the repository's new hooks in that session, the plugin runs them itself, so the next command is
  checked too, and once.
- Once committed, every session that opens the repository runs Decidio's hooks, with or without this plugin - a cloud
  session, and each teammate's clone. The first time a computer runs them, the launcher downloads the same pinned packages
  from npm into that person's cache folder (`~/.cache/decidio/sdk`, or `%LOCALAPPDATA%\decidio\sdk` on Windows), checked
  against the checksums in `.claude/decidio/package-lock.json` (npm refuses a package whose checksum differs, and nothing
  runs), and the session says so once.

### Updating a repository's Decidio

When a repository's committed Decidio is from an earlier release than this plugin's, a session that opens it says so once, at its
start, naming both releases. Type `decidio update`, as a prompt of its own, to update it in that session; Claude runs nothing
for it, and there is no dialog, because you typed it. Decidio's hook then:

- checks that `.claude/decidio/launch.mjs` is one of Decidio's released launchers, unchanged, that `.claude/decidio/package.json`
  pins the same release, and that Decidio's hook lines in `.claude/settings.json` are its own, with one workspace key; otherwise
  it changes nothing and says why;
- rewrites `.claude/decidio/launch.mjs`, `package.json` and `package-lock.json` to this plugin's, and Decidio's hooks in
  `.claude/settings.json` to this release's, with the same workspace key, keeping every other setting and hook as it was;
- on a branch other than your default branch, commits those four files, and only them, as "Update Decidio approvals to
  <version>", and pushes the branch (saying how many earlier commits of the branch the push sends too); on the default branch,
  it commits nothing and gives you the commit command. It changes
  nothing if other changes are staged or a merge or rebase is in progress.

The update takes effect from the next command, and the new release downloads in the background. It never moves a repository to
an older release, or to a pre-release. Set `DECIDIO_NO_UPDATE_CHECK=1` to stop the notice.

To turn it off: remove Decidio's hooks from `.claude/settings.json` and the `.claude/decidio/` folder (Decidio asks a person
before a change that removes its hooks), turn coding agents off in Decidio (Settings → Coding agents), or pause it for one
session by typing `decidio pause`. Uninstalling the plugin removes its own hooks and tools. Claude can't disable or uninstall
the plugin, or edit its files or Claude Code's settings to switch it off, without a person's approval; you can, yourself, in
`/plugin`.

## Setup

1. Add the plugin from the Decidio marketplace, `OmniTwin/decidio-plugins`.
   - **In Claude Code:** `/plugin marketplace add OmniTwin/decidio-plugins`, then `claude plugin install decidio-approvals@decidio`.
   - **In the Claude app** (for Cowork): Customize › Plugins › Add › Add marketplace, enter `OmniTwin/decidio-plugins`, then
     add `decidio-approvals`.
2. The first destructive command shows a link: the workspace owner opens it, checks the code and taps Allow, once for
   every project on this computer. Or run `npx @decidio/sdk@0.27.11 connect` yourself.

Privacy: https://decidioai.com/privacy/product - License: MIT - Publisher: OmniTwin Technologies Inc.

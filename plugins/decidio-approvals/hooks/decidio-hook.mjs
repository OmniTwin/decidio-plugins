#!/usr/bin/env node
// Decidio approvals: the ONE hook launcher. It has two roles, decided by where the file sits.
//
// AS THE PLUGIN (hooks/decidio-hook.mjs in the decidio-approvals plugin): every hook in hooks.json runs
// `node ${CLAUDE_PLUGIN_ROOT}/hooks/decidio-hook.mjs <event>` in exec form, so no hook command holds a shell variable, a command
// substitution or an inline program, and Windows runs the same line as macOS and Linux. Claude Code installs the plugin's
// package.json dependency (the pinned @decidio/sdk, checked against the sha512 in package-lock.json) into the plugin's own
// node_modules when the plugin is installed; this file runs that copy. Nothing is downloaded here. A plugin whose files arrived without
// that copy (one added in claude.ai and synced to a cloud session) runs no SDK: it stands aside, except that a write turning Decidio on
// for the project is put to the person in Claude Code's own dialog (turnOnWrite), and where the project already has Decidio on it fails
// closed.
// When the project's .claude/settings.json already runs Decidio's hooks itself (the committed launcher below), the plugin stands
// aside: it exits 0 and prints nothing, so one command is never asked about twice (the second claim of one approval would be
// refused). The one exception is the session that turned Decidio on (HANDOVER below): until Claude Code itself has run the
// committed launcher there, the plugin runs it, and each call is claimed once, so it is checked once.
//
// AS THE COMMITTED LAUNCHER (copied by "Enable Decidio" to <repository>/.claude/decidio/launch.mjs, with the plugin's package.json
// and package-lock.json beside it): the repository's own hook lines run `node "$CLAUDE_PROJECT_DIR/.claude/decidio/launch.mjs" <event>`,
// for everyone who opens the repository, with or without the plugin. The SDK lives in a per-user cache folder,
// <cache>/decidio/sdk/<version>-<first 12 hex of the lockfile's sha256> (<cache>: %LOCALAPPDATA% on Windows, else $XDG_CACHE_HOME or
// ~/.cache). If it isn't there yet, the launcher copies package.json and package-lock.json into a fresh temporary folder beside it,
// runs `npm ci --ignore-scripts --omit=dev` there (npm refuses any package whose sha512 differs from the lockfile's), checks the
// installed version is the pinned one, and only then renames the folder into place. Another hook that got there first is success.
// On any failure the temporary folder is removed and the hook fails closed. The SDK's session hook then tells the person, once,
// that Decidio's code was downloaded for this repository's hooks.
//
// In both roles, the rest is what the hook always did:
//   1. Enter the project folder Claude Code names (CLAUDE_PROJECT_DIR); if it can't, exit 1 (pretool: a deny), so a gate that
//      cannot answer never answers yes. The SDK starts in the home folder and is told the project in DECIDIO_HOOK_CWD.
//   2. Run the SDK's hook, `node <sdk>/dist/cli.js hook <event> [--unconnected=tell] [--policy=<key>]`, with Node itself
//      (process.execPath) and no shell, passing stdin, stdout and stderr through, and exit with its exit code.
//   3. For `prompt`: the prompt the person typed is kept on this computer for the approval card (keepPrompt, below), then the SDK
//      starts only when the prompt's JSON mentions Decidio (any case); every other prompt costs one read and one small write.
//   4. For `pretool`: the launcher passes the SDK's answer on only when the SDK exited 0 and said nothing (a call it lets alone)
//      or exactly one JSON object in the answer's shape (answerOk); if the SDK can't start, exits otherwise, says something
//      else, or runs past 140 s, the launcher prints a deny itself. DECIDIO_HOOK_STARTED_AT tells the SDK when this began.
//   5. For `notice`: the one-time line to the person after an MCP call Decidio didn't check, answered here in this process
//      (the SDK's own notice line, verbatim). It never errors: any surprise is silence and exit 0.
// Two commands that aren't hooks: `enable --policy='<key>'` (the plugin only: "Enable Decidio" in one command, after Claude Code's dialog;
// see ENABLE below) and `warm` (the committed launcher only: the one-time download, started by enable, with no hook waiting on it).
// The release pin moves with the SDK: every release sets SDK below, and package.json's pin, to the SDK's version.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const SDK = "@decidio/sdk@0.27.11";
const SDK_VERSION = SDK.slice(SDK.lastIndexOf("@") + 1);
// The launchers of Decidio's earlier releases (sha256 of the file, line endings read as \n), and the SDK each one pins: a repository
// whose .claude/decidio/launch.mjs is one of these can be moved to this release by `decidio update` (UPDATE below). Each release adds
// the one before it.
const RELEASED_LAUNCHERS = {
  "7a3441a7674c36eb53dbfcedff3f79b05313a13b7a03f0cdcce19c6fb151bd69": "0.27.0",
  "edee8dd07469b937d8b2e7ed693cedfb56633ff57c746bd5b0c68dc374b2e3c2": "0.27.1",
  "a26b98be8f529031abb17fca3cc0cd37310857d6727ef45965fc0188d4cafeda": "0.27.2",
  "28d55719d0b5032d00da1f9068b4df4fd6047e81dea60e3442d45bf6acaa855e": "0.27.3",
  "9a50d8c67a8b1b87127cff9dc114c1d9aae811330db89c7db95db98ec224ff51": "0.27.4",
  "851cd83d0e280fe1e1c2c8f04087378feae6f9dc68079a9b6f07d2896ac022a5": "0.27.5",
  "d8c2fe2d1e693dc8c981380447a6f40282504473f429a648e8a3e30c18b7ae72": "0.27.6",
  "856acbe7829e724e0b3bdc9242096c43cbcf7029a84ff85ac6803aeb88285e67": "0.27.7",
  "7e1e408a6dd47d8c4fa6c7af9624f914fba0be7ac801148f4d30ada7d59ecd27": "0.27.8",
  "42851c46cbb8635d694af3b18ba42fb3dca5d30ead6d9ddb7913646106e23643": "0.27.9",
  "d1b19e1b7732b1142622eb8993f20820cfd4c3657923d359eb37e20adf3e851a": "0.27.10",
};
const EVENTS = ["pretool", "posttool", "session", "prompt"];
// The words the committed pretool line may add after its event: an unconnected computer is told once, and the workspace's key.
const EXTRA_ARG = /^(?:--unconnected=tell|--policy=[A-Za-z0-9_-]{20,64})$/;

const HERE = dirname(fileURLToPath(import.meta.url));
// <repository>/.claude/decidio/launch.mjs is the committed launcher; anywhere else this file is the plugin's.
const COMMITTED = basename(fileURLToPath(import.meta.url)) === "launch.mjs" && basename(HERE) === "decidio" && basename(dirname(HERE)) === ".claude";
const event = process.argv[2];

/** The plugin's stand-aside: the project's .claude/settings.json runs Decidio's own pretool hook, so this plugin would ask a second
 *  time. Only an exact Decidio line counts - a PreToolUse group whose matcher covers Bash, a handler that blocks on failure and isn't
 *  async, its command exactly the committed launcher's (and that launcher present) - so a mention of the launcher anywhere else
 *  never switches the plugin off. Read defensively: an unreadable or invalid file means "don't stand aside". */
const COMMITTED_PRETOOL = /^node "\$CLAUDE_PROJECT_DIR\/\.claude\/decidio\/launch\.mjs" pretool( --unconnected=tell)?( --policy=[A-Za-z0-9_-]{20,64})?$/;
function projectRunsDecidio() {
  return committedPretoolLine() !== null;
}
/** The project's committed pretool line, exactly as projectRunsDecidio counts it, or null. */
function committedPretoolLine() {
  try {
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const doc = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
    const groups = doc && typeof doc === "object" && !Array.isArray(doc) && doc.hooks && typeof doc.hooks === "object" ? doc.hooks.PreToolUse : null;
    if (!Array.isArray(groups)) return null;
    const launcherThere = existsSync(join(dir, ".claude", "decidio", "launch.mjs"));
    for (const g of groups) {
      if (!g || typeof g.matcher !== "string" || !g.matcher.split("|").includes("Bash") || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!h || h.type !== "command" || typeof h.command !== "string" || h.onFailure !== "block" || h.async === true || h.args !== undefined || h.if !== undefined) continue;
        if (launcherThere && COMMITTED_PRETOOL.test(h.command)) return h.command;
      }
    }
  } catch { /* unreadable or not JSON: the plugin keeps running */ }
  return null;
}

/** The per-user cache folder: the committed launcher installs into it, and both roles keep the hand-over's markers in it. */
function cacheBase() {
  const home = homedir();
  if (process.platform === "win32") return process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  return process.env.XDG_CACHE_HOME || join(home, ".cache");
}
const sha40 = (text) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 40);
// THE HAND-OVER. Claude Code may load a repository's committed hooks only some calls after "Enable Decidio" wrote them, and the
// plugin stands aside as soon as the settings name them. So, in the session that turned Decidio on, the plugin runs the committed
// launcher itself until Claude Code has run it once (the `ran` marker), and both claim each call before checking it: the second
// claimant of one call says nothing. Markers live in <cache>/decidio/sessions/<sha256 of the session id>/, one per project.
/** This session's marker paths for the project folder `top`, or null when either can't be named. */
function sessionPaths(sessionId, top) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  let real;
  try { real = realpathSync.native(top); } catch { return null; }
  const dir = join(cacheBase(), "decidio", "sessions", sha40(sessionId));
  const tag = sha40(real);
  return { dir, enabled: join(dir, `enabled-${tag}`), ran: join(dir, `ran-${tag}`) };
}
/** Claim one call: true when this process claimed it, or a claim couldn't be written (then it is checked: a double ask, never a
 *  skipped check); false only when another process claimed it first. */
function claim(dir, name) {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, name), "", { flag: "wx", mode: 0o600 }); return true; }
  catch (e) {
    if (e?.code !== "EEXIST") return true;
    // the two claimants of one call start within milliseconds: a claim file older than ten seconds is no one's claim of this call
    try { return Date.now() - statSync(join(dir, name)).mtimeMs >= 10_000; } catch { return true; }
  }
}
/** The name a call is claimed under: the tool call's id for pretool and posttool; for prompt (which has no id) the prompt in a
 *  five-second window, the window before it counting while its claim is under three seconds old (two hooks for one prompt start
 *  within milliseconds; the same prompt typed again later is a new claim). null: nothing to claim by. */
function claimName(ev, o, dir) {
  if (ev === "pretool" || ev === "posttool") return typeof o.tool_use_id === "string" && o.tool_use_id ? `${ev}-${sha40(o.tool_use_id)}` : null;
  if (ev !== "prompt" || typeof o.prompt !== "string") return null;
  const now = Date.now(), win = Math.floor(now / 5000), base = `prompt-${sha40(o.prompt)}`;
  try { if (now - statSync(join(dir, `${base}-${win - 1}`)).mtimeMs < 3000) return `${base}-${win - 1}`; } catch { /* no claim in the window before */ }
  return `${base}-${win}`;
}
// ENABLE (the plugin only; not a hook): `node "${CLAUDE_PLUGIN_ROOT}/hooks/decidio-hook.mjs" enable --policy='<key>'`, run by Claude
// from the repository's top folder after Claude Code's own dialog (the plugin's pretool answers `ask` for exactly this line, enableCall
// below, and the dialog says what it will do with git: enablePlan). It copies this launcher, package.json and package-lock.json to
// .claude/decidio/ and adds Decidio's hooks - the plugin's own hooks.json, each line through .claude/decidio/launch.mjs, the pretool
// keyed - to .claude/settings.json, keeping every other setting and hook. It changes nothing, and says why, when the key isn't a key,
// the folder isn't a repository's top, the settings file isn't a JSON object, Decidio's hooks are already there or Decidio is on here
// by other configuration, a file already in .claude/decidio/ differs, or (where it would commit) git has other changes staged, the
// settings file has changes that aren't committed, or a merge, rebase, cherry-pick or revert is in progress. Then it starts the
// committed launcher's one-time download in the background (`warm`), so no hook waits on it. On a branch other than the default
// branch it commits the four files, and only them, as "Turn on Decidio approvals", and pushes the branch to origin; on the default
// branch, or where it can't tell the default, it commits nothing. A commit or push that fails is said; the files stay written.
const POLICY_KEY = /^[A-Za-z0-9_-]{20,64}$/;
const COMMITTED_CMD = 'node "$CLAUDE_PROJECT_DIR/.claude/decidio/launch.mjs" ';
// One of Decidio's committed hook lines, exactly (its workspace key, on the pretool line, captured).
const LAUNCHER_LINE = /^node "\$CLAUDE_PROJECT_DIR\/\.claude\/decidio\/launch\.mjs" (?:pretool|posttool|session|prompt|notice)(?: --unconnected=tell)?(?: --policy=([A-Za-z0-9_-]{20,64}))?$/;
/** The repository's hook set, from this plugin's hooks.json: every event, matcher, if, timeout, onFailure and statusMessage, each line
 *  running .claude/decidio/launch.mjs, the pretool with the workspace's key. */
function committedHooks(key) {
  const src = JSON.parse(readFileSync(join(HERE, "hooks.json"), "utf8")).hooks;
  return Object.fromEntries(Object.entries(src).map(([ev, groups]) => [ev, groups.map((g) => ({ ...(g.matcher !== undefined ? { matcher: g.matcher } : {}), hooks: g.hooks.map((h) => {
    const o = { type: h.type };
    if (h.if) o.if = h.if;
    o.command = COMMITTED_CMD + h.args[1] + (h.args[1] === "pretool" ? ` --unconnected=tell --policy=${key}` : "");
    for (const k of ["timeout", "onFailure", "statusMessage"]) if (h[k] !== undefined) o[k] = h[k];
    return o;
  }) }))]));
}
/** The files enable writes and commits, as git names them from the repository's top (the SDK's SETUP_COMMIT_FILES). */
const SETUP_FILES = [".claude/settings.json", ".claude/decidio/launch.mjs", ".claude/decidio/package.json", ".claude/decidio/package-lock.json"];
const SETUP_MESSAGE = "Turn on Decidio approvals";
/** git in `top`, with no shell, no prompt for a password and no fsmonitor program: { code (null: git didn't run or timed out), out, err }. */
function git(top, args, ms = 5000) {
  const r = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: top, encoding: "utf8", timeout: ms, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { code: r.error || r.status === null ? null : r.status, out: String(r.stdout ?? "").trim(), err: String(r.stderr ?? "").trim() };
}
/** git's last line of complaint, as plain text of at most 200 characters. */
const gitSays = (r) => ([...(r.err || r.out).split("\n").map((l) => l.trim()).filter(Boolean)].pop() ?? (r.code === null ? "git didn't run or didn't finish" : `exit ${r.code}`)).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 200);
/** What enable will do with git in `top` - read only, the same answer for the dialog and for the run: { commit: true, push, branch },
 *  { commit: false, why } (the files are written, nothing committed), or { refuse } (nothing is changed). */
function enablePlan(top) {
  const head = git(top, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (head.code === null) return { commit: false, why: "git can't be run here" };
  if (head.code !== 0 || !head.out) return { commit: false, why: "this checkout isn't on a branch" };
  const branch = head.out;
  const def = git(top, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  let dflt = def.code === 0 && def.out.startsWith("origin/") ? def.out.slice("origin/".length) : null;
  if (!dflt) {   // a clone made by init and fetch has no origin/HEAD: ask origin (the push needs it anyway)
    const ls = git(top, ["ls-remote", "--symref", "origin", "HEAD"], 10_000);
    dflt = ls.code === 0 ? (/^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(ls.out)?.[1] ?? null) : null;
  }
  if (!dflt) return { commit: false, why: `git here can't tell the default branch, so "${branch}" might be it` };
  if (dflt === branch) return { commit: false, why: `"${branch}" is the default branch` };
  const ignored = git(top, ["check-ignore", "--", ...SETUP_FILES]);   // exit 1: none of them is ignored
  if (ignored.code !== 1) return { commit: false, why: ignored.code === 0 ? `git ignores ${ignored.out.split("\n")[0]} here` : "git can't say whether it ignores those files here" };
  const gd = git(top, ["rev-parse", "--absolute-git-dir"]);
  if (gd.code !== 0 || !gd.out) return { refuse: "git's folder can't be read" };
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].some((f) => existsSync(join(gd.out, f)))) return { refuse: "a merge, rebase, cherry-pick or revert is in progress here" };
  const staged = git(top, ["diff", "--cached", "--quiet", "--no-ext-diff"]);
  if (staged.code !== 0) return { refuse: staged.code === 1 ? "other changes are already staged (enable commits only its own files: commit or unstage them first)" : "git can't say what is staged" };
  const st = git(top, ["status", "--porcelain", "--", SETUP_FILES[0]]);
  if (st.code !== 0 || st.out) return { commit: false, why: ".claude/settings.json already had changes that weren't committed, and they aren't Decidio's to commit" };
  const push = git(top, ["remote", "get-url", "origin"]).code === 0;
  // a push sends every commit of the branch that origin doesn't have: the dialog counts the earlier ones
  const earlier = push ? git(top, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"]) : null;
  const ahead = earlier && earlier.code === 0 && /^\d+$/.test(earlier.out) ? Number(earlier.out) : earlier ? null : 0;
  if (ahead === null) return { commit: false, why: "git can't say which commits of this branch origin already has" };
  return { commit: true, push, branch, ahead };
}
/** The record that Claude Code's dialog asked for this enable line, here: <cache>/decidio/enable/<sha256 of the folder>.json, holding
 *  the key and the branch the dialog named. enable commits and pushes only when it finds one under ten minutes old for the same key and
 *  branch (and removes it), so an enable line the dialog didn't ask about - another shape, or run in a terminal - commits nothing. */
const enableAskedAt = (top) => { try { return join(cacheBase(), "decidio", "enable", `${sha40(realpathSync.native(top))}.json`); } catch { return null; } };
function noteEnableAsked(top, key, plan) {
  try { const f = enableAskedAt(top); if (!f) return; mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); writeFileSync(f, JSON.stringify({ at: Date.now(), key, branch: plan.commit ? plan.branch : null }), { mode: 0o600 }); }
  catch { /* no record: enable then commits nothing */ }
}
function takeEnableAsked(top, key, branch) {
  const f = enableAskedAt(top);
  if (!f) return false;
  let o = null;
  try { o = JSON.parse(readFileSync(f, "utf8")); } catch { return false; }
  try { rmSync(f, { force: true }); } catch { /* used once anyway: it is ten minutes at most */ }
  return !!o && o.key === key && o.branch === branch && typeof o.at === "number" && Date.now() - o.at >= 0 && Date.now() - o.at < 600_000;
}
/** Any other tool call here (Bash, PowerShell, Monitor, an MCP tool), after the dialog was shown, removes the record: a "no" (or an ask that reached no one) is followed by
 *  another call, which the plugin's pretool sees before it runs, so the record never outlives it. */
function dropEnableAsked(input) {
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || enableCall(input)) return;
    const f = enableAskedAt(process.cwd());
    if (f && existsSync(f)) rmSync(f, { force: true });
  } catch { /* not a call */ }
}
const INSTALL_NOTE = " It then installs Decidio's pinned SDK for .claude/decidio/ in the background (npm ci, checked against the lockfile).";
/** The enable dialog's sentence about git, after TURN_ON_ASK. */
function enableTail(plan) {
  if (plan.refuse) return ` It will stop without changing anything: ${plan.refuse}.`;
  if (!plan.commit) return ` Nothing is committed or pushed: ${plan.why}.${INSTALL_NOTE}`;
  const with_ = !plan.ahead ? "" : ` with ${plan.ahead === 1 ? "1 earlier commit" : `${plan.ahead} earlier commits`} of this branch that origin doesn't have yet`;
  return ` Then it commits ${SETUP_FILES.join(", ")}, and only them, to the branch "${plan.branch}" as "${SETUP_MESSAGE}"${plan.push ? `, and pushes "${plan.branch}" to origin${with_} (git push -u origin ${plan.branch})` : "; there is no remote named origin, so nothing is pushed"}.${INSTALL_NOTE}`;
}
/** A hook handler that is Decidio's: the committed launcher's line, or a `hook <event>` line naming Decidio. */
const decidioHandler = (h) => !!h && typeof h.command === "string" && (/[\\/]\.claude[\\/]+decidio[\\/]+launch\.mjs/.test(h.command) || (/decidio/i.test(h.command) && /\bhook (?:pretool|posttool|session|prompt|notice)\b/.test(h.command)));
function enableRepo(args) {
  const stop = (why) => { process.stderr.write(`Decidio: approvals were not turned on - ${why}. Nothing was changed.\n`); process.exit(1); };
  const key = /^--policy=(.*)$/.exec(args[0] ?? "")?.[1];
  if (args.length !== 1 || key === undefined || !POLICY_KEY.test(key)) stop("the command takes exactly --policy='<the policyKey enable_guard returned>', 20 to 64 letters, digits, - or _");
  const top = process.cwd();
  if (!existsSync(join(top, ".git"))) stop(`run it from the repository's top folder (${top} has no .git)`);
  if (projectHasDecidio()) {
    const older = repoSetup(top);
    stop(older.from ? `Decidio is already on in this repository, at ${older.from}; to update it to ${SDK_VERSION} here, type "decidio update" in this session yourself` : "Decidio is already on in this repository (.claude/settings.json, .claude/settings.local.json or .env)");
  }
  // no link on the way (the files would land in its target): .claude and .claude/decidio are real folders where they exist, and
  // the settings file and the three files are regular files
  for (const p of [".claude", join(".claude", "decidio")]) { try { if (!lstatSync(join(top, p)).isDirectory()) stop(`${p} isn't a folder (a link or a file)`); } catch (e) { if (e?.code !== "ENOENT") stop(`${p} can't be read`); } }
  for (const p of [join(".claude", "settings.json"), ...["launch.mjs", "package.json", "package-lock.json"].map((n) => join(".claude", "decidio", n))]) { try { if (!lstatSync(join(top, p)).isFile()) stop(`${p} isn't a regular file`); } catch (e) { if (e?.code !== "ENOENT") stop(`${p} can't be read`); } }
  const settingsAt = join(top, ".claude", "settings.json");
  let doc = {};
  if (existsSync(settingsAt)) {
    try { doc = JSON.parse(readFileSync(settingsAt, "utf8")); } catch { stop(".claude/settings.json isn't valid JSON"); }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) stop(".claude/settings.json isn't a JSON object");
  }
  if (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks))) stop(".claude/settings.json's hooks isn't an object");
  for (const list of Object.values(doc.hooks ?? {})) {
    if (!Array.isArray(list)) stop(".claude/settings.json has a hooks event that isn't a list");
    if (list.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(decidioHandler))) stop("Decidio's hooks are already in .claude/settings.json");
  }
  const files = [["launch.mjs", fileURLToPath(import.meta.url)], ["package.json", join(HERE, "..", "package.json")], ["package-lock.json", join(HERE, "..", "package-lock.json")]];
  const texts = [];
  for (const [name, from] of files) {
    let text;
    try { text = readFileSync(from, "utf8"); } catch { stop(`the plugin's ${name} is missing (reinstall the decidio-approvals plugin)`); }
    const to = join(top, ".claude", "decidio", name);
    if (existsSync(to)) { let cur = null; try { cur = readFileSync(to, "utf8"); } catch { /* unreadable: differs */ } if (cur === null || cur.replace(/\r\n/g, "\n") !== text.replace(/\r\n/g, "\n")) stop(`.claude/decidio/${name} is already there and differs from this release's (remove .claude/decidio/ first)`); }
    // written with \n line endings: a Windows checkout of the plugin has \r\n, which git's line-ending rule would rewrite on commit
    texts.push([to, text.replace(/\r\n/g, "\n")]);
  }
  let hooks;
  try { hooks = committedHooks(key); } catch { stop("the plugin's hooks/hooks.json can't be read (reinstall the decidio-approvals plugin)"); }
  let plan = enablePlan(top);
  if (plan.refuse) stop(plan.refuse);
  // what the dialog said: commit and push only when Claude Code's dialog asked for this line here, naming this branch
  if (plan.commit && !takeEnableAsked(top, key, plan.branch)) plan = { commit: false, why: "Claude Code's dialog didn't ask about committing it here (run the command Decidio's skill gives, or commit the four files yourself)" };
  const merged = { ...doc, hooks: { ...(doc.hooks ?? {}) } };
  for (const [ev, groups] of Object.entries(hooks)) merged.hooks[ev] = [...(merged.hooks[ev] ?? []), ...groups];
  try {
    mkdirSync(join(top, ".claude", "decidio"), { recursive: true });
    for (const [to, text] of texts) if (!existsSync(to)) writeFileSync(to, text);
    const tmp = `${settingsAt}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n");
    renameSync(tmp, settingsAt);
  } catch (e) { stop(`a file couldn't be written (${e instanceof Error ? e.message : String(e)})`); }
  // the first download, now and in the background (the committed launcher's own checks), so it never sits in front of a hook
  try { spawn(process.execPath, [join(top, ".claude", "decidio", "launch.mjs"), "warm"], { cwd: top, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, CLAUDE_PROJECT_DIR: top } }).unref(); } catch { /* the first hook downloads it instead */ }
  const n = Object.values(hooks).reduce((s, g) => s + g.length, 0);
  let said = ` Nothing was committed or pushed: ${plan.why}. Other sessions and teammates get the hooks once these files are committed and reach the default branch.`;
  if (plan.commit) {
    // the four files only (a pathspec commit), with the person's own commit hooks; then the branch to origin, no shell, no password prompt
    const add = git(top, ["add", "--", ...SETUP_FILES], 15_000);
    const made = add.code === 0 ? git(top, ["commit", "-q", "-m", SETUP_MESSAGE, "--", ...SETUP_FILES], 40_000) : add;
    if (made.code !== 0) said = ` They were not committed (git said: ${gitSays(made)})${add.code === 0 ? "; the four files are staged" : ""}.`;
    else {
      const sha = git(top, ["rev-parse", "--short", "HEAD"]).out;
      said = ` Committed to "${plan.branch}"${sha ? ` as ${sha}` : ""} ("${SETUP_MESSAGE}").`;
      if (!plan.push) said += " Not pushed: there is no remote named origin.";
      else {
        const pushed = git(top, ["push", "-u", "origin", plan.branch], 45_000);
        said += pushed.code === 0 ? ` Pushed "${plan.branch}" to origin.` : ` The push failed (git said: ${gitSays(pushed)}), so the commit is on this computer only; push "${plan.branch}" when you can.`;
      }
      said += " Other sessions and teammates get the hooks once the branch reaches the default branch.";
    }
  }
  process.stdout.write(`Decidio approvals are on for this repository: ${n} hooks added to .claude/settings.json (every other setting kept), and .claude/decidio/launch.mjs, package.json and package-lock.json written. Decidio's code is being downloaded in the background for this computer's hooks.${said}\n`);
  process.exit(0);
}
if (!COMMITTED && event === "enable") enableRepo(process.argv.slice(3));
// UPDATE (the plugin only; the person's own typed "decidio update", answered by the plugin's prompt hook in a repository whose
// .claude/settings.json runs the committed launcher). It moves an earlier release's setup to this release: the three files in
// .claude/decidio/ become this plugin's, and Decidio's hook groups in .claude/settings.json become this release's (the workspace key and
// every other setting kept). It changes nothing, and says why, when the launcher isn't one of Decidio's released ones (it was edited, or
// it is newer), package.json was edited, a hook group mixes Decidio's command with another, the groups carry more than one key, Decidio
// is also on by other configuration, a folder or file on the way is a link, or this plugin is a pre-release. Then it starts the new
// release's download in the background (`warm`) and, with enable's git rules, commits the four files on a branch other than the default
// as "Update Decidio approvals to <version>" and pushes the branch to origin. A typed command is the person's consent, as for
// "decidio pause"; a prompt Claude Code marks as not the person's changes nothing.
/** A version a.b.c newer than b.c.d (plain releases only). */
function semverNewer(a, b) {
  const pa = /^(\d+)\.(\d+)\.(\d+)$/.exec(a), pb = /^(\d+)\.(\d+)\.(\d+)$/.exec(b);
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i++) { if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) > Number(pb[i]); }
  return false;
}
/** The repository's committed setup, read only: { from, key, doc } when it is an earlier Decidio release this one can replace, { same }
 *  when it is this release, else { problem } (why it can't be updated). */
function repoSetup(top) {
  const sha = (t) => createHash("sha256").update(t.replace(/\r\n/g, "\n"), "utf8").digest("hex");
  try {
    for (const d of [".claude", join(".claude", "decidio")]) if (!lstatSync(join(top, d)).isDirectory()) return { problem: `${d} isn't a folder (a link or a file)` };
    for (const f of [join(".claude", "settings.json"), ...["launch.mjs", "package.json", "package-lock.json"].map((n) => join(".claude", "decidio", n))]) if (!lstatSync(join(top, f)).isFile()) return { problem: `${f.split(sep).join("/")} isn't a regular file` };
  } catch { return { problem: "one of Decidio's four files isn't there" }; }
  let launcher, pkg, doc;
  try { launcher = readFileSync(join(top, ".claude", "decidio", "launch.mjs"), "utf8"); } catch { return { problem: ".claude/decidio/launch.mjs can't be read" }; }
  const mine = sha(readFileSync(fileURLToPath(import.meta.url), "utf8"));
  if (sha(launcher) === mine) return { same: true };
  const from = RELEASED_LAUNCHERS[sha(launcher)];
  if (!from) return { problem: ".claude/decidio/launch.mjs isn't one of Decidio's released launchers (it was changed, or it is from a newer release than this plugin's - update the plugin instead)" };
  if (!/^\d+\.\d+\.\d+$/.test(SDK_VERSION) || !semverNewer(SDK_VERSION, from)) return { problem: `this plugin's release (${SDK_VERSION}) isn't a newer release than the repository's (${from})` };
  try { pkg = JSON.parse(readFileSync(join(top, ".claude", "decidio", "package.json"), "utf8")); } catch { return { problem: ".claude/decidio/package.json isn't valid JSON" }; }
  const deps = pkg && typeof pkg === "object" ? pkg.dependencies : null;
  if (!deps || typeof deps !== "object" || JSON.stringify(Object.keys(deps)) !== '["@decidio/sdk"]' || deps["@decidio/sdk"] !== from) return { problem: `.claude/decidio/package.json was changed (it must pin only @decidio/sdk ${from}, as its launcher does)` };
  try { doc = JSON.parse(readFileSync(join(top, ".claude", "settings.json"), "utf8")); } catch { return { problem: ".claude/settings.json isn't valid JSON" }; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return { problem: ".claude/settings.json has no hooks object" };
  const keys = new Set();
  for (const list of Object.values(doc.hooks)) {
    if (!Array.isArray(list)) return { problem: ".claude/settings.json has a hooks event that isn't a list" };
    for (const g of list) {
      const hs = g && Array.isArray(g.hooks) ? g.hooks : [];
      const ours = hs.filter((h) => h && typeof h.command === "string" && h.command.startsWith(COMMITTED_CMD));
      if (ours.length && ours.length !== hs.length) return { problem: "a hook group in .claude/settings.json runs Decidio's launcher beside another command" };
      if (!ours.length && hs.some(decidioHandler)) return { problem: "Decidio is also on in .claude/settings.json by another hook line" };
      for (const h of ours) { const m = LAUNCHER_LINE.exec(h.command); if (!m || h.args !== undefined) return { problem: "a Decidio hook line in .claude/settings.json was changed" }; if (m[1]) keys.add(m[1]); }
    }
  }
  if (keys.size !== 1) return { problem: keys.size ? "Decidio's hook lines in .claude/settings.json carry more than one workspace key" : "Decidio's hook lines in .claude/settings.json carry no workspace key" };
  for (const f of ["settings.local.json"]) {
    try { const t = readFileSync(join(top, ".claude", f), "utf8"); if (/decidio/i.test(t) && /--policy=[A-Za-z0-9_-]{20,64}/.test(t)) return { problem: `Decidio is also on here by .claude/${f}` }; } catch { /* no such file */ }
  }
  try { if (/^\s*(?:export\s+)?DECIDIO_[A-Z_]+\s*=/m.test(readFileSync(join(top, ".env"), "utf8"))) return { problem: "Decidio is also on here by .env" }; } catch { /* no .env */ }
  return { from, key: [...keys][0], doc };
}
/** Write `text` to `to` through a temporary file beside it, renamed into place (a hook may be reading the file at that moment). */
function writeInPlace(to, text) {
  const tmp = `${to}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, to);
}
/** `decidio update` in the repository `top`: the one line to tell the person. */
function updateRepo(top) {
  const not = (why) => `Decidio: this repository's Decidio wasn't updated - ${why}. Nothing was changed.`;
  if (!existsSync(join(top, ".git"))) return not(`this folder (${top}) isn't a repository's top`);
  const s = repoSetup(top);
  if (s.same) return `Decidio: this repository's Decidio already runs ${SDK_VERSION}, this plugin's release. Nothing was changed.`;
  if (s.problem) return not(s.problem);
  const texts = [];
  for (const [name, from] of [["launch.mjs", fileURLToPath(import.meta.url)], ["package.json", join(HERE, "..", "package.json")], ["package-lock.json", join(HERE, "..", "package-lock.json")]]) {
    try { texts.push([join(top, ".claude", "decidio", name), readFileSync(from, "utf8").replace(/\r\n/g, "\n")]); }
    catch { return not(`the plugin's ${name} is missing (reinstall the decidio-approvals plugin)`); }
  }
  let hooks;
  try { hooks = committedHooks(s.key); } catch { return not("the plugin's hooks/hooks.json can't be read (reinstall the decidio-approvals plugin)"); }
  const plan = enablePlan(top);
  if (plan.refuse) return not(plan.refuse);
  // Decidio's groups out, this release's in at the end of each event's list; every other group, and every other setting, as it was
  const merged = { ...s.doc, hooks: {} };
  for (const [ev, list] of Object.entries(s.doc.hooks)) {
    const kept = list.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.some((h) => h && typeof h.command === "string" && h.command.startsWith(COMMITTED_CMD))));
    if (kept.length || hooks[ev]) merged.hooks[ev] = kept;
  }
  for (const [ev, groups] of Object.entries(hooks)) merged.hooks[ev] = [...(merged.hooks[ev] ?? []), ...groups];
  try {
    for (const [to, text] of texts) writeInPlace(to, text);
    writeInPlace(join(top, ".claude", "settings.json"), JSON.stringify(merged, null, 2) + "\n");
  } catch (e) { return `Decidio: the update stopped partway (${e instanceof Error ? e.message : String(e)}) - check .claude/decidio/ and .claude/settings.json with git status, and restore them with git checkout if they changed.`; }
  try { spawn(process.execPath, [join(top, ".claude", "decidio", "launch.mjs"), "warm"], { cwd: top, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, CLAUDE_PROJECT_DIR: top } }).unref(); } catch { /* the first hook downloads it instead */ }
  const message = `Update Decidio approvals to ${SDK_VERSION}`;
  const how = `git add ${SETUP_FILES.join(" ")} && git commit -m "${message}"`;
  let said = ` Nothing was committed: ${plan.why}. To commit it: ${how}`;
  if (plan.commit) {
    // within the prompt hook's 15 s (Claude Code's limit for it, the SDK's own too): add 2 s, commit 4 s, push 7 s
    const add = git(top, ["add", "--", ...SETUP_FILES], 2_000);
    const made = add.code === 0 ? git(top, ["commit", "-q", "-m", message, "--", ...SETUP_FILES], 4_000) : add;
    if (made.code !== 0) said = ` It wasn't committed (git said: ${gitSays(made)}); to commit it: ${how}`;
    else {
      const sha = git(top, ["rev-parse", "--short", "HEAD"]).out;
      said = ` Committed to "${plan.branch}"${sha ? ` as ${sha}` : ""} ("${message}").`;
      if (!plan.push) said += " Not pushed: there is no remote named origin.";
      else {
        const pushed = git(top, ["push", "-u", "origin", plan.branch], 7_000);
        // a push sends every commit of the branch origin doesn't have: the line names the earlier ones (counted before the update's commit)
        const earlier = !plan.ahead ? "" : `, with ${plan.ahead === 1 ? "1 earlier commit" : `${plan.ahead} earlier commits`} of this branch that origin didn't have`;
        said += pushed.code === 0 ? ` Pushed "${plan.branch}" to origin${earlier}.` : ` The push didn't finish (git said: ${gitSays(pushed)}), so the commit is on this computer only; run git push -u origin ${plan.branch} when you can.`;
      }
    }
  }
  return `Decidio: this repository's Decidio is updated from ${s.from} to ${SDK_VERSION}: .claude/decidio/launch.mjs, package.json and package-lock.json are this release's, and so are Decidio's hooks in .claude/settings.json (its workspace key and every other setting kept). It takes effect from the next command in this session; the new release is being downloaded in the background.${said}`;
}
/** prompt only (the plugin, in a repository that runs the committed launcher): is this the person's own "decidio update"? Then the
 *  answer, as the line Claude is told to reply with; else null (the prompt goes on as before). */
function updatePrompt(input) {
  let o;
  try { o = JSON.parse(input.toString("utf8")); } catch { return null; }
  if (!o || typeof o !== "object" || typeof o.prompt !== "string" || !/^\s*decidio\s+update\s*[.!]?\s*$/i.test(o.prompt)) return null;
  if (o.source != null && o.source !== "user") return 'Decidio: "decidio update" works only on a prompt you type yourself - nothing was changed.';
  try { return updateRepo(process.cwd()); } catch (e) { return `Decidio: the update failed (${e instanceof Error ? e.message : String(e)}) - check .claude/decidio/ and .claude/settings.json with git status.`; }
}
/** The relay: Claude is told the hook handled the prompt and the one line to reply with (the SDK's own shape for "decidio pause"). */
const relayLine = (heard, line) => JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `Decidio's hook has already handled "${heard}" - there is nothing for you to run or call. Reply to the user with exactly this line and nothing else: ${line}` } }) + "\n";
/** prompt only (the plugin, in a repository that runs the committed launcher): the one line that says this repository's Decidio is an
 *  earlier release and how to update it - once per session, on the person's first prompt that isn't a "decidio ..." word, or null. No
 *  network: the plugin's own release is the newer one. Not for a pre-release or DECIDIO_NO_UPDATE_CHECK. */
// On the first prompt, not at SessionStart: in a cloud session the plugin can finish loading after the session started, and Claude
// Code then drops that plugin's SessionStart output (its systemMessage and context). A prompt's context reaches Claude everywhere.
function updateNotice(input) {
  try {
    if (process.env.DECIDIO_NO_UPDATE_CHECK || !/^\d+\.\d+\.\d+$/.test(SDK_VERSION)) return null;
    let o = null;
    try { o = JSON.parse(input.toString("utf8")); } catch { return null; }
    if (!o || typeof o !== "object" || typeof o.prompt !== "string" || /^\s*decidio\b/i.test(o.prompt)) return null;   // the hook's own words first
    if (o.source != null && o.source !== "user") return null;
    const top = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const s = repoSetup(top);
    if (!s.from) return null;
    const paths = sessionPaths(o.session_id, top);
    if (!paths) return null;
    const mark = join(paths.dir, `update-said-${sha40(realpathSync.native(top))}`);
    if (existsSync(mark)) return null;
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    writeFileSync(mark, "", { mode: 0o600 });
    return `Decidio: this repository's Decidio runs ${s.from}, and ${SDK_VERSION} is out. Type "decidio update" to update it here: it rewrites Decidio's four files to ${SDK_VERSION} and, on a branch that isn't the default, commits and pushes them.`;
  } catch { return null; }
}
/** The notice for Claude: tell the person the line once, then do what they asked (the prompt goes on). */
const noticeContext = (line) => JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `Decidio's hook has a one-line notice for the user. Start your reply with this line, as written, once, then do what they asked: ${line}` } }) + "\n";
/** The plugin's pretool: is this call exactly the enable command for this project - `node "<this launcher>" enable --policy='<key>'`
 *  (the skill's form; the key unquoted too, so that line is asked as well), the launcher spelled as Node resolved it or as
 *  $CLAUDE_PLUGIN_ROOT gives it (and the same file by its real path), run from the project folder? The call when it is; null for
 *  anything else and anything unreadable (the call then keeps its answer: the SDK's, or standing aside). */
function enableCall(input) {
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || typeof o !== "object" || o.tool_name !== "Bash" || !o.tool_input || typeof o.tool_input.command !== "string") return null;
    const m = /^node "([^"$`!\r\n]+)" enable --policy=(?:'[A-Za-z0-9_-]{20,64}'|[A-Za-z0-9_-]{20,64})$/.exec(o.tool_input.command);
    if (!m) return null;
    // the path exactly as written - this file's own, or $CLAUDE_PLUGIN_ROOT's spelling of it (the skill's text, substituted) - and the
    // same file by its real path
    const own = fileURLToPath(import.meta.url), root = process.env.CLAUDE_PLUGIN_ROOT;
    const spelled = [own, ...(root ? [`${root}/hooks/decidio-hook.mjs`, join(root, "hooks", "decidio-hook.mjs")] : [])];
    if (!spelled.includes(m[1])) return null;
    const real = (p) => realpathSync.native(p);
    if (real(resolve(m[1])) !== real(own)) return null;
    if (typeof o.cwd !== "string" || !o.cwd || real(resolve(o.cwd)) !== real(process.cwd())) return null;
    return o;
  } catch { return null; }
}
/** The enable dialog was shown in this session for this project: the hand-over's start (a marker; session folders two days old are
 *  removed). Best effort: without it the plugin stands aside as before. */
function markEnabled(sessionId) {
  try {
    const s = sessionPaths(sessionId, process.cwd());
    if (!s) return;
    const base = dirname(s.dir);
    try { for (const n of readdirSync(base)) { const at = join(base, n); if (Date.now() - statSync(at).mtimeMs > 2 * 86_400_000) rmSync(at, { recursive: true, force: true }); } } catch { /* nothing to sweep */ }
    mkdirSync(s.dir, { recursive: true, mode: 0o700 });
    writeFileSync(s.enabled, "", { mode: 0o600 });
  } catch { /* no hand-over: the plugin stands aside once the settings name the committed launcher, as before */ }
}
/** Are the repository's .claude/decidio/launch.mjs, package.json and package-lock.json byte for byte this plugin's own (line endings
 *  read as \n), each a regular file in real folders? Only then does the plugin run that launcher. */
function ownCopy(top) {
  try {
    for (const d of [".claude", join(".claude", "decidio")]) if (!lstatSync(join(top, d)).isDirectory()) return false;
    const mine = [fileURLToPath(import.meta.url), join(HERE, "..", "package.json"), join(HERE, "..", "package-lock.json")];
    return ["launch.mjs", "package.json", "package-lock.json"].every((n, i) => {
      const at = join(top, ".claude", "decidio", n);
      return lstatSync(at).isFile() && readFileSync(at, "utf8").replace(/\r\n/g, "\n") === readFileSync(mine[i], "utf8").replace(/\r\n/g, "\n");
    });
  } catch { return false; }
}
// The plugin where the project's .claude/settings.json already runs Decidio's committed hooks: it stands aside (session, notice:
// at once; pretool, posttool and prompt: after reading the call, unless this is the hand-over - handover() below).
const HANDOVER_LINE = COMMITTED ? null : committedPretoolLine();
if (HANDOVER_LINE !== null && !["pretool", "posttool", "prompt"].includes(event)) process.exit(0);

/** Is Decidio on for this project by its own configuration - a Decidio hook line carrying the workspace's key (--policy=) in its
 *  .claude/settings.json or .claude/settings.local.json, or a DECIDIO_ value in its .env? Read defensively: unreadable is "no". */
function projectHasDecidio() {
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  for (const f of ["settings.json", "settings.local.json"]) {
    try {
      const text = readFileSync(join(dir, ".claude", f), "utf8");
      if (/decidio/i.test(text) && /--policy=[A-Za-z0-9_-]{20,64}/.test(text)) return true;
    } catch { /* no such file */ }
  }
  try { if (/^\s*(?:export\s+)?DECIDIO_[A-Z_]+\s*=/m.test(readFileSync(join(dir, ".env"), "utf8"))) return true; } catch { /* no .env */ }
  return false;
}

/** The plugin without its SDK, where the project doesn't have Decidio on: is this pretool call a write that would turn Decidio on here -
 *  Claude's Write, Edit or MultiEdit of a file in the project's .claude/decidio/, or of its .claude/settings.json or
 *  .claude/settings.local.json with text that names the committed launcher (.claude/decidio/launch.mjs)? Every Bash and MCP call reaches
 *  this pretool too, so the tool and the path are read from the call itself; a write elsewhere (~/.claude) isn't the repository's.
 *  Read defensively: anything unreadable is "no" (the plugin then stands aside, as it does for every other call). */
function turnOnWrite(input) {
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || typeof o !== "object" || !["Write", "Edit", "MultiEdit"].includes(o.tool_name)) return false;
    const t = o.tool_input;
    if (!t || typeof t !== "object" || typeof t.file_path !== "string" || !t.file_path) return false;
    const project = process.cwd();   // the project folder: entered above
    const rel = relative(project, resolve(typeof o.cwd === "string" && o.cwd ? o.cwd : project, t.file_path)).split(sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return false;
    if (/^\.claude\/decidio\/./i.test(rel)) return true;
    if (!/^\.claude\/settings(?:\.local)?\.json$/i.test(rel)) return false;
    const text = [t.content, t.new_string, ...(Array.isArray(t.edits) ? t.edits.map((e) => e && e.new_string) : [])].filter((x) => typeof x === "string").join("\n");
    return /\.claude[\\/]+decidio[\\/]+launch\.mjs/i.test(text);
  } catch { return false; }
}
/** What the person is asked in Claude Code's own dialog before such a write: the SDK's own words for it (GUARD_TURN_ON_ASK). */
const TURN_ON_ASK = "This turns on Decidio approvals for this repository: Decidio's hooks are added to .claude/settings.json, and its launcher, package.json and package-lock.json are written to .claude/decidio/, so destructive commands here wait for a person's approval, for everyone who opens this repository once it's committed.";

if (event === "notice") {
const require = createRequire(import.meta.url);
"decidio hook notice";(function(){function go(raw){try{const fs=require("fs"),p=require("path"),os=require("os"),E=process.env;const i=JSON.parse(raw);if(!i||typeof i!=="object"||Array.isArray(i))return;if(i.agent_id!==undefined&&i.agent_id!==null)return;const t=typeof i.tool_name==="string"?i.tool_name:"";if(!t.startsWith("mcp__")||new RegExp("^mcp__.+__(?:(?:[^_-]+[_-])*|.*[a-z])(?:(?:[Dd]elete|DELETE|[Dd]rop|DROP|[Dd]estroy|DESTROY|[Pp]urge|PURGE|[Tt]erminate|TERMINATE|[Tt]runcate|TRUNCATE|[Ww]ipe|WIPE|[Rr]eset|RESET|[Ff]lush|FLUSH|[Rr]emove|REMOVE|[Pp]rune|PRUNE|[Uu]npublish|UNPUBLISH|[Yy]ank|YANK|[Dd]eprecate|DEPRECATE|[Aa]rchive|ARCHIVE|[Rr]ollback|ROLLBACK|[Pp]ublish|PUBLISH|[Ss]ql|SQL|[Ee]xecute|EXECUTE|[Ee]xec|EXEC|[Ss]tatement|STATEMENT|[Mm]igration|MIGRATION|[Mm]igrate|MIGRATE|[Ss]hell|SHELL|[Tt]erminal|TERMINAL|[Bb]ash|BASH|[Cc]ommand|COMMAND|[Cc]md|CMD|[Ss]pawn|SPAWN)|(?:[Ff]orce|FORCE)[_-]?(?:[Pp]ush|PUSH)|(?:[Cc]reate|CREATE)[_-]?(?:[Rr]elease|RELEASE)|(?:[Ww]rite|WRITE|[Ee]dit|EDIT|[Mm]ove|MOVE|[Rr]ename|RENAME|[Cc]opy|COPY|[Ss]ave|SAVE|[Pp]ut|PUT|[Cc]reate|CREATE|[Uu]pdate|UPDATE|[Aa]ppend|APPEND)[_-]?(?:[Ff]ile|FILE)|(?:[Ww]rite|WRITE|[Ee]dit|EDIT|[Mm]ove|MOVE|[Rr]ename|RENAME|[Cc]opy|COPY|[Ss]ave|SAVE|[Pp]ut|PUT|[Cc]reate|CREATE|[Uu]pdate|UPDATE|[Aa]ppend|APPEND)[_-]?(?:[Tt]ext|TEXT)[_-]?(?:[Ff]ile|FILE)|(?:[Ee]dit|EDIT)[_-]?(?:[Bb]lock|BLOCK)|(?:[Ss]tart|START)[_-]?(?:[Pp]rocess|PROCESS)|(?:[Rr]un|RUN)[_-]?(?:[Cc]ommand|COMMAND|[Ss]cript|SCRIPT))").test(t))return;const s=i.mcp_server&&typeof i.mcp_server.name==="string"?i.mcp_server.name:t.slice(5,Math.max(5,t.lastIndexOf("__")));if(/decidio/i.test(s))return;const c=[...s.replace(/[\p{Cc}\p{Cf}]/gu,"")],n=c.length>64?c.slice(0,63).join("")+"\u2026":c.join("");const id=typeof i.session_id==="string"?i.session_id:"";if(!n||!id)return;const w=process.platform==="win32",h=w?(E.USERPROFILE??os.homedir()):(E.HOME??os.homedir());const d=E.CLAUDE_PLUGIN_DATA?p.join(E.CLAUDE_PLUGIN_DATA,"hooks"):p.join(w?(E.LOCALAPPDATA??p.join(h,"AppData","Local")):(E.XDG_CONFIG_HOME??p.join(h,".config")),"decidio","hooks");fs.mkdirSync(d,{recursive:true});fs.writeFileSync(p.join(d,"notice-"+require("crypto").createHash("sha256").update(id+"\0"+s,"utf8").digest("hex")),"",{flag:"wx"});process.stdout.write(JSON.stringify({systemMessage:"Claude just used "+n+" via MCP. This call isn\u0027t protected by Decidio - to have "+n+"\u0027s calls approved first, see \"MCP tool calls\" at https://www.npmjs.com/package/@decidio/sdk"})+"\n")}catch(e){}}process.stdout.on("error",function(){});let raw="";process.stdin.setEncoding("utf8");process.stdin.on("data",function(c){if(raw===null)return;raw+=c;if(raw.length>4e6){raw=null;process.stdin.destroy()}});process.stdin.on("end",function(){if(raw!==null)go(raw)});process.stdin.on("error",function(){})})()
} else {   // every other event: the pinned SDK's hook (this block is the rest of the file)
const PRETOOL = event === "pretool";
const PRETOOL_LIMIT_MS = 140_000;   // under the hook's own 150 s timeout, above the SDK's 120 s hold cap
const STARTED_AT = Date.now();
// How long a first download may take, inside each hook's own timeout (pretool 150 s, posttool 30 s, session and prompt 15 s).
const INSTALL_LIMIT_MS = { pretool: 90_000, posttool: 25_000, session: 12_000, prompt: 12_000, warm: 300_000 }[event] ?? 12_000;
const extra = process.argv.slice(3);
let answered = false;
// Where the prompts the person types are kept for the approval card: the plugin's own data folder, or, for the committed launcher,
// its cache folder (<cache>/decidio/prompts). The SDK is told this folder (DECIDIO_HOOK_PROMPT_DIR) and never reads the session's
// transcript when a launcher runs it.
const PROMPT_DIR = !COMMITTED && process.env.CLAUDE_PLUGIN_DATA ? join(process.env.CLAUDE_PLUGIN_DATA, "prompts") : join(cacheBase(), "decidio", "prompts");
/** prompt only: keep the prompt the person typed, on this computer, for the approval card. The SDK reads it only when a command
 *  needs a person's approval, masks values that look like secrets and sends at most its first 1,000 characters with that request.
 *  The session's last two prompts are kept (the one before joins the card when the latest is short, such as "yes"), each up to
 *  16,384 characters, in one file per session that only this user can read; the SDK removes files a day old. A prompt Claude Code
 *  says the person didn't type (a scheduled task, a background agent reporting back, another session's message) is not kept, nor
 *  any prompt when DECIDIO_HOOK_SHARE_PROMPT=0. It never fails the prompt: any problem keeps nothing. */
function keepPrompt(input) {
  if (process.env.DECIDIO_HOOK_SHARE_PROMPT === "0") return;
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || typeof o.session_id !== "string" || !o.session_id || typeof o.prompt !== "string" || !o.prompt.trim()) return;
    if (o.source != null && o.source !== "user") return;
    mkdirSync(PROMPT_DIR, { recursive: true, mode: 0o700 });
    const file = join(PROMPT_DIR, `prompt-${createHash("sha256").update(o.session_id, "utf8").digest("hex").slice(0, 40)}.json`);
    let kept = [];
    try {
      const prev = JSON.parse(readFileSync(file, "utf8"));
      if (prev && prev.v === 2 && Array.isArray(prev.p)) kept = prev.p.filter((x) => x && typeof x.t === "string" && typeof x.n === "number");
    } catch { /* nothing kept yet for this session */ }
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 2, p: [...kept, { t: o.prompt.slice(0, 16_384), n: o.prompt.length }].slice(-2) }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* the card goes without the prompt */ }
}
/** The pretool answer's shape - the same rule as the SDK's hookAnswerOk: one object with no permission decision (Claude Code's own check decides), or a PreToolUse decision of allow, deny or ask with
 *  its reason. Anything else - a decision Claude Code doesn't know, another host's shape - is refused here. */
function answerOk(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  if (!("hookSpecificOutput" in o)) return true;
  const h = o.hookSpecificOutput;
  return !!h && typeof h === "object" && !Array.isArray(h) && h.hookEventName === "PreToolUse"
    && ["allow", "deny", "ask"].includes(h.permissionDecision) && typeof h.permissionDecisionReason === "string";
}
/** pretool only: the launcher's own deny, printed once (a gate that cannot answer never answers yes). */
function denyAndExit(why) {
  if (answered) return;
  answered = true;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Decidio hook: ${why} - refusing this tool call (fail closed). Nothing ran.` } }) + "\n");
  process.exit(0);
}
/** Any role, any event: refuse (pretool) or exit 1 (the others), saying why on stderr. */
function fail(why) {
  process.stderr.write(`decidio-hook: ${why}\n`);
  if (PRETOOL) denyAndExit(why);
  process.exit(1);
}
// `warm` (the committed launcher only, started by the plugin's enable): the one-time download, with no hook waiting on it
const WARM = COMMITTED && event === "warm" && extra.length === 0;
if (!WARM && (!EVENTS.includes(event) || !extra.every((a) => EXTRA_ARG.test(a)) || extra.length > 2)) fail("Decidio's hook line is malformed");
const dir = process.env.CLAUDE_PROJECT_DIR;
if (dir) {
  try {
    process.chdir(dir);
  } catch (e) {
    process.stderr.write(`decidio-hook: can't enter the project folder (${e instanceof Error ? e.message : String(e)})\n`);
    fail("Decidio's hook can't enter the project folder");
  }
}

/** The version of the @decidio/sdk installed under `root` (its node_modules), or null. */
function installedVersion(root) {
  try { return JSON.parse(readFileSync(join(root, "node_modules", "@decidio", "sdk", "package.json"), "utf8")).version ?? null; } catch { return null; }
}
const cliIn = (root) => join(root, "node_modules", "@decidio", "sdk", "dist", "cli.js");
const ready = (root) => installedVersion(root) === SDK_VERSION && existsSync(cliIn(root));

/** One cmd.exe command line from its words (npm is npm.cmd on Windows, which Node starts only through a shell): a word with a space
 *  or a cmd special in it is double-quoted; null when a word holds what cmd can't carry inside quotes (%, ! or a quote). */
function winCmdLine(words) {
  if (words.some((w) => /["%!\r\n\0]/.test(w))) return null;
  return words.map((w) => (w === "" || /[\s&|<>^()@,;=]/.test(w) ? `"${w}"` : w)).join(" ");
}
/** Run `npm ci` in `cwd` (the temporary folder, never the project), within `ms`. Resolves to null on success, else the reason. */
function npmCi(cwd, ms) {
  return new Promise((done) => {
    const win = process.platform === "win32";
    const beside = join(dirname(process.execPath), win ? "npm.cmd" : "npm");
    const npm = existsSync(beside) ? beside : (win ? "npm.cmd" : "npm");
    // --ignore-scripts: no package's install script runs; npm checks each package's sha512 against the lockfile (EINTEGRITY otherwise)
    const args = ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"];
    const env = { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" };   // cmd.exe: never an npm from the current folder, only PATH's
    let child;
    if (win) {
      const line = winCmdLine([npm, ...args]);
      if (line === null) return done(`npm's path has a character Windows' cmd can't carry (${npm})`);
      child = spawn(line, { cwd, env, shell: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    } else child = spawn(npm, args, { cwd, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    const err = [];
    child.stderr.on("data", (c) => { if (err.length < 64) err.push(c); });
    const timer = setTimeout(() => { child.kill("SIGTERM"); done(`npm didn't finish within ${Math.round(ms / 1000)} s`); }, ms);
    child.on("error", (e) => { clearTimeout(timer); done(`couldn't start npm (${e.message}) - Decidio's hooks need Node 20.6+ and npm`); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return done(null);
      const last = Buffer.concat(err).toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
      const integrity = last.find((l) => /EINTEGRITY|integrity/i.test(l));
      done(`npm ci failed (${integrity ?? last.pop() ?? `exit ${code}`})`);
    });
  });
}
/** The committed launcher's cache folder for this lockfile, after checking package.json and package-lock.json beside this file pin
 *  the version it runs: { final, lockText } or { problem }. */
function committedTarget() {
  let pkgText, lockText;
  try {
    pkgText = readFileSync(join(HERE, "package.json"), "utf8");
    lockText = readFileSync(join(HERE, "package-lock.json"), "utf8");
  } catch { return { problem: "Decidio's package.json or package-lock.json is missing beside .claude/decidio/launch.mjs" }; }
  try {
    const pin = JSON.parse(pkgText)?.dependencies?.["@decidio/sdk"];
    const locked = JSON.parse(lockText)?.packages?.["node_modules/@decidio/sdk"]?.version;
    if (pin !== SDK_VERSION || locked !== SDK_VERSION) return { problem: `.claude/decidio's package.json and package-lock.json must pin @decidio/sdk ${SDK_VERSION}, the version launch.mjs runs` };
    // only Decidio's two packages, each the exact tarball of its locked version on the public npm registry, with a sha512 that npm
    // then checks
    const pkgs = JSON.parse(lockText)?.packages ?? {};
    const allowed = ["", "node_modules/@decidio/sdk", "node_modules/@decidio/verify"];
    const stray = Object.keys(pkgs).filter((k) => !allowed.includes(k));
    const tarball = (k, e) => { const n = k.slice("node_modules/@decidio/".length); return `https://registry.npmjs.org/@decidio/${n}/-/${n}-${e?.version}.tgz`; };
    const offRegistry = Object.entries(pkgs).filter(([k, e]) => k !== "" && allowed.includes(k) && !(e?.resolved === tarball(k, e) && /^sha512-[A-Za-z0-9+/]{86}==$/.test(String(e?.integrity ?? ""))));
    if (stray.length || offRegistry.length) return { problem: `.claude/decidio/package-lock.json may hold only @decidio/sdk and @decidio/verify from https://registry.npmjs.org/, each its own version's tarball with a sha512 (it has ${[...stray, ...offRegistry.map(([k]) => `${k} from elsewhere`)].join(", ")})` };
  } catch { return { problem: ".claude/decidio's package.json or package-lock.json isn't valid JSON" }; }
  return { final: join(cacheBase(), "decidio", "sdk", `${SDK_VERSION}-${createHash("sha256").update(lockText, "utf8").digest("hex").slice(0, 12)}`) };
}
/** Install the pinned SDK into `final` through a temporary folder beside it: null on success, else the reason. */
async function committedInstall(final) {
  const base = dirname(final);
  let tmp;
  try {
    mkdirSync(base, { recursive: true });
    // a temporary folder an earlier hook left (its hook timed out mid-install) is removed once it is ten minutes old
    for (const n of readdirSync(base)) {
      if (!n.startsWith(".tmp-")) continue;
      try { if (Date.now() - statSync(join(base, n)).mtimeMs > 600_000) rmSync(join(base, n), { recursive: true, force: true }); } catch { /* another hook's cleanup */ }
    }
    tmp = mkdtempSync(join(base, `.tmp-${SDK_VERSION}-`));
    copyFileSync(join(HERE, "package.json"), join(tmp, "package.json"));
    copyFileSync(join(HERE, "package-lock.json"), join(tmp, "package-lock.json"));
  } catch (e) {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    return `Decidio's cache folder can't be written (${e instanceof Error ? e.message : String(e)})`;
  }
  const why = await npmCi(tmp, Math.max(1_000, INSTALL_LIMIT_MS - (Date.now() - STARTED_AT)));
  if (why || !ready(tmp)) {
    rmSync(tmp, { recursive: true, force: true });
    return `Decidio's code (@decidio/sdk ${SDK_VERSION}) couldn't be installed for this repository's hooks: ${why ?? "the installed version isn't the pinned one"}`;
  }
  try {
    // the next session hook on this computer tells the person, once, that Decidio's code was downloaded for this repository
    writeFileSync(join(tmp, ".notice-pending"), "");
    renameSync(tmp, final);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    if (ready(final)) return null;   // another hook installed the same lockfile first
    return `Decidio's code couldn't be moved into its cache folder (${e instanceof Error ? e.message : String(e)})`;
  }
  return null;
}

/** Run the SDK's hook from `root`; `input` (stdin, already read) is written to it, else it reads this process's stdin. */
function runHook(root, fetched, input) {
  relay([cliIn(root), "hook", event, ...extra], {
    // the SDK starts in the person's home folder, never the project's; it is told the project (DECIDIO_HOOK_CWD) and works in it
    cwd: homedir(),
    env: { ...process.env, DECIDIO_HOOK_CWD: process.cwd(), DECIDIO_HOOK_PROMPT_DIR: PROMPT_DIR, ...(PRETOOL ? { DECIDIO_HOOK_STARTED_AT: String(STARTED_AT) } : {}), ...(fetched ? { DECIDIO_SDK_FETCHED: "1" } : {}) },
  }, input);
}
/** Run `node <args>` (the SDK's hook, or in the hand-over the repository's launcher) and pass its answer on: pretool's only when it
 *  exited 0 and said nothing or one answer in the right shape (else the launcher's own deny); the other events' exit code. */
function relay(args, opts, input) {
  const child = spawn(process.execPath, args, {
    stdio: [input === undefined ? "inherit" : "pipe", PRETOOL ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
    ...opts,
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig));
  child.on("error", (e) => fail(`Decidio's hook couldn't start (${e.message})`));
  if (PRETOOL) {
    const out = [];
    child.stdout.on("data", (c) => out.push(c));
    const timer = setTimeout(() => { child.kill("SIGTERM"); denyAndExit("Decidio's hook didn't answer in time"); }, Math.max(1_000, PRETOOL_LIMIT_MS - (Date.now() - STARTED_AT)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (answered) return;
      const text = Buffer.concat(out).toString("utf8").trim();
      if (code !== 0) return denyAndExit(`Decidio's hook failed (${code === null ? "stopped by a signal" : `exit ${code}`})`);
      let ok = text === "";   // exit 0, nothing said: a call the hook lets alone (Claude Code's own check decides)
      if (!ok) { try { ok = answerOk(JSON.parse(text)); } catch { ok = false; } }
      if (!ok) return denyAndExit("Decidio's hook gave an answer this launcher doesn't understand");
      answered = true;
      if (text) process.stdout.write(text + "\n");
      process.exit(0);
    });
  } else child.on("exit", (code) => process.exit(code ?? 1));
  if (input !== undefined) child.stdin.end(input);
}

/** All of stdin, read once. */
const readAll = () => new Promise((done) => {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => done(Buffer.concat(chunks)));
  process.stdin.on("error", () => done(Buffer.concat(chunks)));
});

/** The plugin's hand-over: in the session whose enable dialog it showed (the `enabled` marker), until Claude Code has run the committed
 *  launcher there (the `ran` marker), and only while that launcher is this plugin's own file, it runs the repository's committed line
 *  for this event itself - the pretool with the line's own words (its key) - and passes the answer on. Otherwise it stands aside. */
async function handover(input) {
  let o = null;
  try { o = JSON.parse(input.toString("utf8")); } catch { /* not a call: stand aside */ }
  const top = process.cwd();   // the project folder: entered above
  const s = o && typeof o === "object" ? sessionPaths(o.session_id, top) : null;
  if (!s || !existsSync(s.enabled) || existsSync(s.ran) || !ownCopy(top)) process.exit(0);
  const words = event === "pretool" ? HANDOVER_LINE.slice(COMMITTED_CMD.length).split(" ") : [event];
  relay([join(top, ".claude", "decidio", "launch.mjs"), ...words], { cwd: top, env: { ...process.env, CLAUDE_PROJECT_DIR: top, DECIDIO_VIA_PLUGIN: "1" } }, input);
}
/** The committed launcher, in the session that turned Decidio on (the `enabled` marker): note that Claude Code runs it now (`ran`;
 *  not when the plugin runs it, DECIDIO_VIA_PLUGIN), and claim this call - true when the plugin's run of this launcher claimed it
 *  first, so this run says nothing. In every other session: false, after one existsSync. */
function claimedElsewhere(input) {
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || typeof o !== "object") return false;
    const s = sessionPaths(o.session_id, process.cwd());
    if (!s || !existsSync(s.enabled)) return false;
    if (process.env.DECIDIO_VIA_PLUGIN !== "1") { try { writeFileSync(s.ran, "", { flag: "wx", mode: 0o600 }); } catch { /* there already (its time is the first run), or the plugin keeps handing over: still one check per call */ } }
    // the plugin stops handing over once `ran` is written; calls it was already running finish within a hook's time (150 s)
    try { if (Date.now() - statSync(s.ran).mtimeMs >= 150_000) return false; } catch { /* no `ran` yet: claim */ }
    const name = claimName(event, o, s.dir);
    return name !== null && !claim(s.dir, name);
  } catch { return false; }
}

async function main() {
  let input;
  if (PRETOOL && !COMMITTED) { input = await readAll(); dropEnableAsked(input); }
  if (HANDOVER_LINE !== null && event === "prompt") {
    input ??= await readAll();
    const line = updatePrompt(input);
    if (line !== null) { process.stdout.write(relayLine("decidio update", line)); process.exit(0); }
    const notice = updateNotice(input);
    if (notice !== null) { process.stdout.write(noticeContext(notice)); process.exit(0); }
  }
  if (HANDOVER_LINE !== null) return handover(input ?? await readAll());
  if (COMMITTED && (event === "pretool" || event === "posttool" || event === "prompt")) {
    input = await readAll();
    if (claimedElsewhere(input)) process.exit(0);
  }
  if (event === "prompt") {
    input ??= await readAll();
    keepPrompt(input);
    if (!/decidio/i.test(input.toString("utf8"))) process.exit(0);
  }
  if (PRETOOL && !COMMITTED) {
    // the plugin's enable command, exactly (enableCall), where Decidio isn't on here yet: Claude Code's own dialog before it writes
    input ??= await readAll();
    const call = projectHasDecidio() ? null : enableCall(input);
    if (call) {
      markEnabled(call.session_id);
      const plan = enablePlan(process.cwd());
      noteEnableAsked(process.cwd(), /--policy='?([A-Za-z0-9_-]{20,64})'?$/.exec(call.tool_input.command)[1], plan);
      answered = true;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: TURN_ON_ASK + enableTail(plan) } }) + "\n");
      process.exit(0);
    }
  }
  if (!COMMITTED) {
    const root = join(HERE, "..");
    if (!ready(root)) {
      // The plugin's files arrived without its installed SDK (a copy that was synced, not installed by Claude Code's plugin installer).
      // The plugin never downloads anything itself: where the project has Decidio on, it fails closed; elsewhere it stands aside -
      // except that a write turning Decidio on here (the plugin's "Enable Decidio") is put to the person in Claude Code's own dialog,
      // as the SDK does once installed, so nothing changes the repository's settings without their yes.
      if (!projectHasDecidio()) {
        if (PRETOOL && turnOnWrite(input)) {
          answered = true;
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: TURN_ON_ASK } }) + "\n");
        }
        process.exit(0);
      }
      const why = "Decidio's SDK isn't installed with the decidio-approvals plugin, and this project has Decidio turned on - install the plugin from a plugin marketplace (Claude Code's plugin installer adds its SDK); until then, Decidio's hook refuses the commands it checks here";
      if (event === "session") { process.stdout.write(JSON.stringify({ systemMessage: `Decidio: ${why}.` }) + "\n"); process.exit(0); }
      fail(why);
    }
    return runHook(root, false, input);
  }
  const t = committedTarget();
  if ("problem" in t) fail(t.problem);
  if (WARM) { if (!ready(t.final)) { const why = await committedInstall(t.final); if (why) fail(why); } process.exit(0); }
  if (!ready(t.final)) {
    // a first download: pretool's and posttool's input is read while npm runs (a large input never waits on the install), then handed on
    const reading = input === undefined && (event === "pretool" || event === "posttool") ? readAll() : null;
    const why = await committedInstall(t.final);
    if (why) fail(why);
    if (reading) input = await reading;
  }
  runHook(t.final, event === "session" && takeNotice(t.final), input);
}
/** session only: the download's notice is due (its marker is in the cache folder) - taken once: the marker is removed. */
function takeNotice(root) {
  const f = join(root, ".notice-pending");
  if (!existsSync(f)) return false;
  try { rmSync(f, { force: true }); } catch { /* shown again next session */ }
  return true;
}
main().catch((e) => fail(`Decidio's hook failed (${e instanceof Error ? e.message : String(e)})`));
}

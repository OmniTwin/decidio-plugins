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
// refused).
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
// Two commands that aren't hooks: `enable --policy=<key>` (the plugin only: "Enable Decidio" in one command, after Claude Code's dialog;
// see ENABLE below) and `warm` (the committed launcher only: the one-time download, started by enable, with no hook waiting on it).
// The release pin moves with the SDK: every release sets SDK below, and package.json's pin, to the SDK's version.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const SDK = "@decidio/sdk@0.27.2";
const SDK_VERSION = SDK.slice(SDK.lastIndexOf("@") + 1);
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
  try {
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const doc = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"));
    const groups = doc && typeof doc === "object" && !Array.isArray(doc) && doc.hooks && typeof doc.hooks === "object" ? doc.hooks.PreToolUse : null;
    if (!Array.isArray(groups)) return false;
    const launcherThere = existsSync(join(dir, ".claude", "decidio", "launch.mjs"));
    for (const g of groups) {
      if (!g || typeof g.matcher !== "string" || !g.matcher.split("|").includes("Bash") || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!h || h.type !== "command" || typeof h.command !== "string" || h.onFailure !== "block" || h.async === true || h.args !== undefined || h.if !== undefined) continue;
        if (launcherThere && COMMITTED_PRETOOL.test(h.command)) return true;
      }
    }
  } catch { /* unreadable or not JSON: the plugin keeps running */ }
  return false;
}
// ENABLE (the plugin only; not a hook): `node "${CLAUDE_PLUGIN_ROOT}/hooks/decidio-hook.mjs" enable --policy=<key>`, run by Claude from
// the repository's top folder after Claude Code's own dialog (the plugin's pretool answers `ask` for exactly this line, enableCall
// below). It copies this launcher, package.json and package-lock.json to .claude/decidio/ and adds Decidio's hooks - the plugin's own
// hooks.json, each line through .claude/decidio/launch.mjs, the pretool keyed - to .claude/settings.json, keeping every other setting
// and hook. It changes nothing, and says why, when the key isn't a key, the folder isn't a repository's top, the settings file isn't a
// JSON object, Decidio's hooks are already there or Decidio is on here by other configuration, or a file already in .claude/decidio/
// differs. Then it starts the committed launcher's one-time download in the background (`warm`), so no hook waits on it.
const POLICY_KEY = /^[A-Za-z0-9_-]{20,64}$/;
const COMMITTED_CMD = 'node "$CLAUDE_PROJECT_DIR/.claude/decidio/launch.mjs" ';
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
/** A hook handler that is Decidio's: the committed launcher's line, or a `hook <event>` line naming Decidio. */
const decidioHandler = (h) => !!h && typeof h.command === "string" && (/[\\/]\.claude[\\/]+decidio[\\/]+launch\.mjs/.test(h.command) || (/decidio/i.test(h.command) && /\bhook (?:pretool|posttool|session|prompt|notice)\b/.test(h.command)));
function enableRepo(args) {
  const stop = (why) => { process.stderr.write(`Decidio: approvals were not turned on - ${why}. Nothing was changed.\n`); process.exit(1); };
  const key = /^--policy=(.*)$/.exec(args[0] ?? "")?.[1];
  if (args.length !== 1 || key === undefined || !POLICY_KEY.test(key)) stop("the command takes exactly --policy=<the policyKey enable_guard returned>, 20 to 64 letters, digits, - or _");
  const top = process.cwd();
  if (!existsSync(join(top, ".git"))) stop(`run it from the repository's top folder (${top} has no .git)`);
  if (projectHasDecidio()) stop("Decidio is already on in this repository (.claude/settings.json, .claude/settings.local.json or .env)");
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
  process.stdout.write(`Decidio approvals are on for this repository: ${n} hooks added to .claude/settings.json (every other setting kept), and .claude/decidio/launch.mjs, package.json and package-lock.json written. Decidio's code is being downloaded in the background for this computer's hooks.\n`);
  process.exit(0);
}
if (!COMMITTED && event === "enable") enableRepo(process.argv.slice(3));
/** The plugin's pretool: is this call exactly the enable command for this project - `node "<this launcher>" enable --policy=<key>`, the
 *  launcher spelled as Node resolved it or as $CLAUDE_PLUGIN_ROOT gives it (and the same file by its real path), run from the project
 *  folder? Anything else, and anything unreadable, is "no" (the call then keeps its answer: the SDK's, or standing aside). */
function enableCall(input) {
  try {
    const o = JSON.parse(input.toString("utf8"));
    if (!o || typeof o !== "object" || o.tool_name !== "Bash" || !o.tool_input || typeof o.tool_input.command !== "string") return false;
    const m = /^node "([^"$`!\r\n]+)" enable --policy=([A-Za-z0-9_-]{20,64})$/.exec(o.tool_input.command);
    if (!m) return false;
    // the path exactly as written - this file's own, or $CLAUDE_PLUGIN_ROOT's spelling of it (the skill's text, substituted) - and the
    // same file by its real path
    const own = fileURLToPath(import.meta.url), root = process.env.CLAUDE_PLUGIN_ROOT;
    const spelled = [own, ...(root ? [`${root}/hooks/decidio-hook.mjs`, join(root, "hooks", "decidio-hook.mjs")] : [])];
    if (!spelled.includes(m[1])) return false;
    const real = (p) => realpathSync.native(p);
    if (real(resolve(m[1])) !== real(own)) return false;
    if (typeof o.cwd !== "string" || !o.cwd || real(resolve(o.cwd)) !== real(process.cwd())) return false;
    return true;
  } catch { return false; }
}
if (!COMMITTED && projectRunsDecidio()) process.exit(0);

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
const TURN_ON_ASK = "This turns on Decidio approvals for this repository: Decidio's hooks are added to .claude/settings.json (with its launcher in .claude/decidio/), so destructive commands here wait for a person's approval, for everyone who opens this repository once it's committed.";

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

/** The per-user cache folder the committed launcher installs into. */
function cacheBase() {
  const home = homedir();
  if (process.platform === "win32") return process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  return process.env.XDG_CACHE_HOME || join(home, ".cache");
}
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
  const child = spawn(process.execPath, [cliIn(root), "hook", event, ...extra], {
    stdio: [input === undefined ? "inherit" : "pipe", PRETOOL ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
    // the SDK starts in the person's home folder, never the project's; it is told the project (DECIDIO_HOOK_CWD) and works in it
    cwd: homedir(),
    env: { ...process.env, DECIDIO_HOOK_CWD: process.cwd(), DECIDIO_HOOK_PROMPT_DIR: PROMPT_DIR, ...(PRETOOL ? { DECIDIO_HOOK_STARTED_AT: String(STARTED_AT) } : {}), ...(fetched ? { DECIDIO_SDK_FETCHED: "1" } : {}) },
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

async function main() {
  let input;
  if (event === "prompt") {
    input = await readAll();
    keepPrompt(input);
    if (!/decidio/i.test(input.toString("utf8"))) process.exit(0);
  }
  if (PRETOOL && !COMMITTED) {
    // the plugin's enable command, exactly (enableCall), where Decidio isn't on here yet: Claude Code's own dialog before it writes
    input = await readAll();
    if (!projectHasDecidio() && enableCall(input)) {
      answered = true;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: TURN_ON_ASK } }) + "\n");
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

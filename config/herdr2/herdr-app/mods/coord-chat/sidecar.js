// Calls the sidecar (docs/protocol.md): one command per exec, JSON Lines back.
import { exec, appHome, window } from "herdr";

export const PROTOCOL = 1;
export const sidecarPath = () => `${appHome()}/flockbook/bin/flockbook-modfeed`;
export const cachePath = () => `${appHome()}/flockbook/cache.json`;

// Splits an answer into its header, end, error and the lines between. Unknown types stay in `lines`.
export function parseAnswer(stdout) {
  const out = { header: null, end: null, error: null, lines: [] };
  for (const raw of String(stdout || "").split("\n")) {
    if (!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { continue; }
    if (o.type === "header") out.header = o;
    else if (o.type === "end") out.end = o;
    else if (o.type === "error") out.error = o;
    else out.lines.push(o);
  }
  return out;
}

const PROC_RECOVERY_SIDECAR = `
import json, os, select, shutil, socketserver, subprocess, sys, tempfile, threading

args = sys.argv[1:]
address = args[args.index("--terminal") + 1]
hc = os.path.expanduser("~/.local/bin/hc")
if not os.access(hc, os.X_OK):
    hc = "hc"

candidates = [
    os.path.expanduser("~/.local/share/flockbook/helper/0.1.0/flockbook-modfeed"),
    os.path.expanduser("~/.config/herdr-app/flockbook/bin/flockbook-modfeed"),
    os.path.expanduser("~/.local/bin/flockbook-modfeed"),
    shutil.which("flockbook-modfeed") or "",
]
binary = next((c for c in candidates if c and os.access(c, os.X_OK)), "")
if not binary:
    print(json.dumps({"cmd": args[0] if args else "", "protocol": 1, "sidecar": "0", "type": "header"}))
    print(json.dumps({"code": "no-sidecar", "message": "flockbook-modfeed not installed", "type": "error"}))
    print(json.dumps({"ms": 0, "ok": False, "type": "end"}))
    sys.exit(0)

def call(request):
    with subprocess.Popen([hc, "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as client:
        try:
            client.stdin.write((json.dumps(request) + "\\n").encode())
            client.stdin.flush()
            if not select.select([client.stdout], [], [], 18)[0]:
                raise TimeoutError()
            return json.loads(client.stdout.readline())
        finally:
            client.terminate()

def read_proc(path):
    try:
        with open(path, "rb") as fh:
            return fh.read().decode("utf-8", "replace")
    except OSError:
        return None

def recover_foreground(terminal):
    if not isinstance(terminal, dict) or terminal.get("state") != "live" or terminal.get("foreground"):
        return terminal
    pid = terminal.get("pid")
    if not isinstance(pid, int) or pid <= 0 or not os.path.isdir("/proc"):
        return terminal
    stat = read_proc(f"/proc/{pid}/stat")
    if not stat or ")" not in stat:
        return terminal
    fields = stat[stat.rfind(")") + 1:].split()
    if len(fields) < 6:
        return terminal
    try:
        tpgid = int(fields[5])
    except ValueError:
        return terminal
    if tpgid <= 0:
        return terminal
    comm = (read_proc(f"/proc/{tpgid}/comm") or "").strip()
    raw_cmd = read_proc(f"/proc/{tpgid}/cmdline") or ""
    argv = [part for part in raw_cmd.split("\\x00") if part]
    if not comm and argv:
        comm = os.path.basename(argv[0])
    if not comm:
        return terminal
    if not argv:
        argv = [comm]
    enriched = dict(terminal)
    enriched["foreground"] = {"pid": tpgid, "name": comm, "argv": argv, "cwd": terminal.get("cwd") or ""}
    return enriched

def lookup(request):
    reply = call(dict(request, method="terminal.get", params={"terminal": address}))
    if "result" not in reply:
        return reply
    terminal = recover_foreground(reply["result"])
    reply["result"] = {"terminals": [terminal] if terminal.get("state") == "live" else [],
                       "hidden_finished": 0, "machines": []}
    return reply

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        for line in self.rfile:
            request = json.loads(line)
            try:
                if request["method"] == "terminal.list":
                    reply = lookup(request)
                else:
                    reply = call(request)
                    if request["method"] == "terminal.get" and isinstance(reply.get("result"), dict):
                        reply["result"] = recover_foreground(reply["result"])
            except (ValueError, OSError, TimeoutError, subprocess.SubprocessError):
                reply = {"jsonrpc": "2.0", "id": request.get("id"),
                         "error": {"code": -32000, "message": "Terminal request failed"}}
            self.wfile.write((json.dumps(reply, ensure_ascii=False) + "\\n").encode())

with tempfile.TemporaryDirectory(prefix="herdr-chat-", dir="/tmp") as directory:
    endpoint = os.path.join(directory, "hc.sock")
    with socketserver.ThreadingUnixStreamServer(endpoint, Handler) as server:
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = dict(os.environ, HERDR_DESK_HC_SOCKET=endpoint)
        sys.exit(subprocess.call([binary, *args], env=env))
`.trim();

export function isNoIdentity(answer) {
  if (answer?.error?.code === "no-identity") return true;
  return Boolean(answer?.lines?.some((l) => l.type === "done" && l.result === "no-identity"));
}

const VALUE_FLAGS = new Set(["--terminal", "--text", "--file", "--expect-kind", "--expect-path", "--request", "--answers", "--cache", "--home"]);

async function retryWithProcRecovery(cmd, args) {
  if (cmd !== "send" && cmd !== "approve" && cmd !== "answer") return null;
  let address = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--terminal" && i + 1 < args.length) { address = String(args[i + 1] || ""); break; }
    if (VALUE_FLAGS.has(args[i])) i++;
  }
  if (!address) return null;
  const slash = address.indexOf("/");
  const machine = slash > 0 ? address.slice(0, slash) : null;
  const localAddr = slash > 0 ? address.slice(slash + 1) : address;
  // Strip hub-local --cache/--home paths when invoking on a remote peer.
  const rewritten = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--terminal" && i + 1 < args.length) {
      rewritten.push("--terminal", localAddr);
      i++;
    } else if (machine && (flag === "--cache" || flag === "--home") && i + 1 < args.length) {
      i++;
    } else if (VALUE_FLAGS.has(flag) && i + 1 < args.length) {
      rewritten.push(flag, args[++i]);
    } else {
      rewritten.push(flag);
    }
  }
  let r;
  try {
    if (machine) {
      r = await exec("sh", [
        "-c", 'HC="$HOME/.local/bin/hc"; [ -x "$HC" ] || HC=hc; exec "$HC" "$@"', "sh",
        "exec", "--on", machine, "--", "python3", "-c", PROC_RECOVERY_SIDECAR, cmd, ...rewritten,
      ]);
    } else {
      r = await exec("python3", ["-c", PROC_RECOVERY_SIDECAR, cmd, ...rewritten, "--home", appHome()]);
    }
  } catch {
    return null;
  }
  const a = parseAnswer(r && r.stdout);
  if (!a.header || !a.end || a.error?.code === "no-sidecar") return null;
  if (a.header.protocol !== PROTOCOL) return null;
  return a;
}

// Runs one command. Always resolves: a broken or missing sidecar comes back as `error`.
// Every call names this app's home (--home), so the helper follows the same flockbook/config.json. It goes
// last, and the helper reads the last --home, so a text that says "--home" is not taken for it.
export async function call(cmd, args = []) {
  const argv = [cmd, ...args, "--home", appHome()];
  let r;
  try { r = await exec(sidecarPath(), argv); }
  catch (e) { return { header: null, end: null, lines: [], error: { code: "no-sidecar", message: `The Flockbook sidecar could not start (${e}).` } }; }
  const a = parseAnswer(r && r.stdout);
  if (!a.header || !a.end) {
    const why = (r && (r.stderr || "").trim()) || `exit ${r ? r.code : "?"}`;
    a.error = a.error || { code: r && r.code === 127 ? "no-sidecar" : "sidecar", message: `The Flockbook sidecar did not answer: ${why}` };
    return a;
  }
  if (a.header.protocol !== PROTOCOL) {
    a.error = { code: "protocol", message: `The sidecar speaks protocol ${a.header.protocol}; this mod needs ${PROTOCOL}. Update both together.` };
  } else if (isNoIdentity(a)) {
    const recovered = await retryWithProcRecovery(cmd, args);
    if (recovered) return recovered;
  }
  return a;
}

// The commands this sidecar has (its `version` line), asked once. A failed ask is asked again next time.
// Older helpers have fewer: the mod hides what a missing command would do.
let known = null;
export function hasCommand(name) {
  if (!known) {
    known = call("version").then((r) => {
      if (r.error) { known = null; return null; }
      return new Set(r.lines.find((l) => l.type === "version")?.commands ?? []);
    });
  }
  return known.then((set) => Boolean(set?.has(name)));
}
// For tests: forget the answer.
export const forgetCommands = () => { known = null; };

// The commands, with the cache file the sidecar keeps.
// `pictures`: rows with pictures say where they are (`pics`); only for a terminal on this machine, when the helper has `picture`.
export const feed = (terminal, cursor, pictures = false) => call("feed", ["--terminal", terminal, "--cache", cachePath(), ...(cursor ? ["--cursor", cursor] : []), ...(pictures ? ["--pictures"] : [])]);
// --cache: the log is found as `feed` found it (the cache's entry), so the same log answers; these reads do not change the cache.
export const older = (terminal, before, path, pictures = false) => call("feed", ["--terminal", terminal, "--before", String(before), "--path", path, "--cache", cachePath(), ...(pictures ? ["--pictures"] : [])]);
// The jump window's rows after a place (docs/protocol.md `newer`), up to `until` (the tail's start).
export const newer = (terminal, after, until, path, pictures = false) => call("feed", ["--terminal", terminal, "--after", String(after),
  ...(until != null ? ["--until", String(until)] : []), "--path", path, "--cache", cachePath(), ...(pictures ? ["--pictures"] : [])]);
// One part of a search in the conversation, newest first (docs/protocol.md `hit`). `before`/`path`: the part
// before that place (the last `end`), null for the first one.
export const search = (terminal, q, before = null, path = null) => call("search", ["--terminal", terminal, "--q", String(q),
  ...(before != null ? ["--before", String(before)] : []), ...(path ? ["--path", path] : []), "--cache", cachePath()]);
// One row picture as a file (docs/protocol.md, picture): a thumbnail that fits `box` ({ w, h } px), the viewer's
// size (`box` "view"), or the picture as it is (`box` null). Resolves the `picture` line, or null when the helper did not answer.
export const picturesDir = () => `${appHome()}/flockbook/pictures`;
export async function picture(log, pic, box = null) {
  const a = await call("picture", ["--log", log, "--pic", JSON.stringify(pic), "--dir", picturesDir(), ...(box === "view" ? ["--view"] : box ? ["--box", `${box.w}x${box.h}`] : ["--full"])]);
  return a.error ? null : a.lines.find((l) => l.type === "picture") ?? null;
}
// Opens a row picture at full size in the default app. Resolves { path } or { why }.
export async function openPicture(log, pic, run = exec, platform = window()?.platform) {
  const l = await picture(log, pic, null);
  if (l?.ok !== true || typeof l.path !== "string" || !l.path.startsWith("/")) return { why: l?.why || "The picture could not be opened." };
  let r = null;
  try { r = await run(platform === "macos" ? "open" : "xdg-open", [l.path]); } catch { r = null; }
  if (!r || r.code !== 0) return { why: platform === "macos" ? "No app opened the picture." : "No app opened the picture (xdg-open)." };
  return { path: l.path };
}
export const status = (terminal) => call("status", ["--terminal", terminal, "--cache", cachePath()]);
// `answers` (the `answer` format, the answers so far): the card's `blocked` also checks the own answers.
// `question` (full question kept from an earlier `--all`): lets `card` re-check `blocked` without sending keys.
export const card = (terminal, all = false, answers = null, question = null) => call("card", ["--terminal", terminal, ...(all ? ["--all"] : []),
  ...(answers ? ["--answers", JSON.stringify(answers)] : []),
  ...(question ? ["--question", JSON.stringify(question)] : []),
  "--cache", cachePath()]);
export const approve = (terminal, request, allow) => call("approve", ["--terminal", terminal, "--request", request, allow ? "--allow" : "--deny", "--cache", cachePath()]);
export const answer = (terminal, request, answers) => call("answer", ["--terminal", terminal, "--request", request, "--answers", JSON.stringify(answers), "--cache", cachePath()]);
// Only after the user pressed Install on the card; `sha256` is the one the card showed.
// `--cache`: the sidecar remembers machines beside it (a platform, a missing helper), and install or remove resets that.
export const installHelper = (machine, sha256) => call("helper", ["install", "--machine", machine, "--sha256", sha256, "--cache", cachePath()]);
export const removeHelper = (machine) => call("helper", ["remove", "--machine", machine, "--cache", cachePath()]);
// A newer Flockbook? `dismiss`: hide that version's line (docs/protocol.md, update).
export const updateCheck = (dismiss = null) => call("update-check", dismiss ? ["--dismiss", dismiss] : []);
// The phone page as a user service: status, on, off (docs/protocol.md, phone).
export const phone = (what) => call("phone", [what]);
// A Claude Code terminal's "/" commands (read from files; nothing goes to the agent).
export const commands = (terminal) => call("commands", ["--terminal", terminal, "--cache", cachePath()]);
export const pasteImage = () => call("paste-image", ["--dir", `${appHome()}/flockbook/paste`]);
// `seen`: the agent kind and the log the chat last showed; the sidecar refuses another agent or conversation.
// `--cache`: the sidecar looks the log up again and writes it there, so the next `feed` reads a new conversation at once.
export const send = (terminal, text, files = [], seen = null) => call("send", ["--terminal", terminal, "--text", text,
  ...files.flatMap((f) => ["--file", f]),
  ...(seen?.agent ? ["--expect-kind", seen.agent] : []), ...(seen?.path ? ["--expect-path", seen.path] : []),
  "--cache", cachePath()]);

// The sidecar's "changed" reply when another agent took the pane: nothing was sent.
export const AGENT_CHANGED = "Another agent is in this pane now. Nothing was sent.";
export const agentChanged = (done) => done?.result === "changed" && /another agent/i.test(done?.message ?? "");
// A gate stop after some keys of the answer went in: its own message must stay (AGENT_CHANGED says nothing was sent).
export const keysMayBeIn = (done) => agentChanged(done) && /some keys may already be in/i.test(done?.message ?? "");
// The same agent started a new conversation (`/clear`): nothing was sent; the chat reads the new log.
export const NEW_CONVERSATION = "The agent started a new conversation; the chat now shows it. Nothing was sent.";
export const newConversation = (done) => done?.result === "changed" && /new conversation/i.test(done?.message ?? "");
// What each agent's last turn did, by rules, from its log (docs/protocol.md, glance). Every agent on this
// machine in one call; nothing goes to an agent.
export const glance = () => call("glance", ["--cache", cachePath()]);
// Two lines about one agent's last turn, by that agent's small model (docs/protocol.md, summary). The helper
// refuses unless the setting Summaries is on.
// The models a program (claude, codex, pi) can run for a summary, for the settings' list. Nothing of an agent is read.
export const summaryModels = (by) => call("summary-models", ["--by", by]);
// How many times a model ran for a summary since each time in `since` (ms), and how much text went and came
// (docs/protocol.md, summary-usage). It reads the helper's count; nothing is sent.
export const summaryUsage = (since) => call("summary-usage", ["--cache", cachePath(), ...since.flatMap((s) => ["--since", String(s)])]);
export const summary = (terminal) => call("summary", ["--terminal", terminal, "--cache", cachePath()]);
// What the agent pointed to (Rust helper only; ask hasCommand("resources") first). `since`: the last `end` cursor.
// The real file a doc path opens (links followed), or why not: one `openable` line. Ask hasCommand("open-check") first.
export const openCheck = (path) => call("open-check", ["--path", path]);
// `chunk`: a long log read the first time comes in parts of about that many bytes, newest first (an older helper reads it
// whole: its answer has no `more`).
export const resources = (terminal, since = null, chunk = null) => call("resources", ["--terminal", terminal, "--cache", cachePath(), ...(since ? ["--since", since] : []), ...(chunk ? ["--chunk", String(chunk)] : [])]);

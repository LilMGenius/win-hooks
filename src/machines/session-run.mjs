// One headless agent session on a runner, the half that runs there. The queue (queue.mjs) copies this file to <runner root>/bin and
// starts it detached, so it outlives the connection that started it; it imports nothing outside Node, since the runner holds no checkout
// of this product. The session folder holds prompt.txt, launch.json (what to run: mode, model, minutes, effort, the agent CLI, the model
// routes, the session's environment and optional needs) and work\, the working folder. The CLI runs with its config in the session folder and holds no
// sign-in or key: it reaches the model through a route on the runner that answers with a placeholder token.
// Writes out\stream.jsonl (the events of every run), out\result.md (the last answer), out\continues.json (the runs, the continuations and
// why they stopped), out\session.json, out\status.json and out\DONE; nothing on the console.
//   node session-run.mjs <session dir>                      start the session launch.json describes
//   node session-run.mjs --resume <session dir> [--note <file>]   continue a finished write session whose STATUS.md has no DONE or
//                                                           BLOCKED line; with a note, first one turn whose prompt is the note
//   node session-run.mjs --after <session dir> [--note <file>]    wait until the session's running wrapper ends, then as --resume
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// A write session that ends its turn while its STATUS.md has no DONE or BLOCKED line runs again on the same conversation (the CLI's
// --resume): a headless session has nobody to wake it after it put a long check in the background, and three sessions measured on
// one night used 17 to 30 minutes of 120 or 150 minute budgets that way.
const CONTINUE_PROMPT = 'Read the results of your background commands and finish the remaining work. Do not end your turn until the last line of STATUS.md is DONE or BLOCKED. Do not put long commands in the background; wait for them to finish.';
const ROUTE_PROMPT = 'The model connection dropped and the previous turn ended midway. Continue the work and finish it. Do not end your turn until the last line of STATUS.md is DONE or BLOCKED. Do not put long commands in the background; wait for them to finish.';
const FAIL_FAST_PROMPT = 'The CLI exited unexpectedly. Inspect the existing checkout, git status and STATUS.md before repeating any work. ' + CONTINUE_PROMPT;
// Windows can report the native fail-fast exit as either an unsigned DWORD or a signed int32. The code is not a diagnosis.
const failFast = (code) => code === 0xc0000409 || code === -1073740791;
// At most 3 continuations: each measured stop needed one turn more to read its background result and finish, and three leave room for a
// check that was cut short and runs again, a fix, and the check of the fix. Every continuation reads the whole conversation again (one
// first run read 7.5 M cached tokens in 111 turns), so a continuation that leaves STATUS.md byte for byte as it was ends the chain.
const MAX_CONTINUES = 3;
// A continuation starts only with 5 minutes of budget left: its first turn reads the conversation and the background output, and a full
// repository check alone took 14 to 22 minutes on a runner lane.
const MIN_LEFT_MS = 5 * 60000;
// A note's turn runs at least 30 minutes whatever is left of a budget set before the note existed: three quarters of the shortest budget
// a session was given when notes were first used.
const NOTE_MIN_MS = Number(process.env.SESSION_RUN_NOTE_MIN_MS || 30 * 60000);
// A background command still running when the answer came is waited for, since its output is what the continued turn reads, for at most
// 30 minutes: a full repository check took 857 s and 1,310 s on a loaded runner lane. Then it is stopped and the session runs it again.
const LEFTOVER_WAIT_MS = 30 * 60000;
const POLL_MS = Number(process.env.SESSION_RUN_POLL_MS || 10000);
// A running wrapper still alive this long after its CLI answered is taken as one that waits for what the CLI left running.
const AFTER_ANSWER_MS = Number(process.env.SESSION_RUN_AFTER_ANSWER_MS || 60000);
// After the answer the CLI has this long to close by itself before the run is ended.
const GRACE_MS = Number(process.env.SESSION_RUN_GRACE_MS || 20000);
// A run that ends because the model route failed is no verdict of the session: a runner put to sleep kept its tunnel down for 8 minutes,
// and a run and its continuation both ended on "API Error: Connection refused" after the CLI's ten retries. The CLI marks such a run
// with an error result whose text starts "API Error". Before every continuation the wrapper waits until the route answers, at most
// ROUTE_WAIT_MS (20 minutes, over twice that outage); a continuation after a route failure counts neither as one of MAX_CONTINUES nor
// as unchanged STATUS.md, and at most MAX_ROUTE_CONTINUES of them run (each waited for the route first, so a fifth failure means the
// route broke again).
const ROUTE_WAIT_MS = Number(process.env.SESSION_RUN_ROUTE_WAIT_MS || 20 * 60000);
const ROUTE_POLL_MS = Number(process.env.SESSION_RUN_ROUTE_POLL_MS || 15000);
const MAX_ROUTE_CONTINUES = 4;
const routeFailed = (e) => Boolean(e?.is_error) && /^API Error/.test(String(e?.result ?? ''));
// GPT and Grok both answer through the opencodex route (routes.gpt).
const isGpt = (model) => /^(?:gpt-|(?:xai\/)?grok-)/i.test(String(model ?? ''));

const READ = ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch', 'TodoWrite', 'Task'];
const FILE_WRITES = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
const READ_DENY = [...FILE_WRITES, 'Bash'];
// In the normal permission mode a bare Bash rule covers redirects, scripts and compound commands at every agent level.
const WRITE = [...READ, ...FILE_WRITES, 'Bash'];
const OPT_IN_TOOLS = ['uv', 'python', 'docker', 'codex'];
const bashCommands = (tools) => tools.flatMap((tool) => [`Bash(${tool}:*)`, `Bash(${tool}.exe:*)`]);
// Deny ordinary direct push, sign and account invocations even with Bash allowed. The runner must still have no
// credentials or signing keys: a rule matches the tool call, not commands inside a script it launches.
const WRITE_DENY = [
  ...bashCommands(['gh', 'gpg', 'gpg2']),
  ...['git', 'git.exe'].flatMap((git) => [
    'push:*', '* push', '* push *', 'send-pack:*', '* send-pack', '* send-pack *', '* --gpg-sign*',
    ...['commit', 'commit-tree', 'merge', 'rebase', 'cherry-pick', 'revert', 'pull', 'am']
      .flatMap((command) => [`${command} -S*`, `${command} * -S*`, `* ${command} -S*`, `* ${command} * -S*`]),
    ...['-s*', '--sign', '-u*', '--local-user*']
      .flatMap((flag) => [`tag ${flag}`, `tag * ${flag}`, `* tag ${flag}`, `* tag * ${flag}`]),
  ].map((args) => `Bash(${git} ${args})`)),
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const LEAD = /^[\s>*_`#-]+/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Processes started under the given CLI pids since the session began, found by parent links (which they keep after the CLI exits) and
// only among processes newer than the session, so a reused pid cannot take a stranger. [{ pid, name }]
function tree(rootPids, since) {
  const roots = rootPids.filter(Boolean).map(Number);
  if (!roots.length) return [];
  const ps = '$roots = @(' + roots.join(',') + "); $since = [datetime]::Parse('" + since + "').ToUniversalTime(); $all = Get-CimInstance Win32_Process; $kids = @{}; foreach ($p in $all) { $k = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($k)) { $kids[$k] = @() }; $kids[$k] += $p }; $todo = New-Object System.Collections.Queue; foreach ($r in $roots) { $todo.Enqueue($r) }; $hit = @{}; while ($todo.Count) { $x = $todo.Dequeue(); if ($kids.ContainsKey($x)) { foreach ($c in $kids[$x]) { $id = [int]$c.ProcessId; if ($id -ne $PID -and $roots -notcontains $id -and -not $hit.ContainsKey($id) -and $c.CreationDate.ToUniversalTime() -ge $since) { $hit[$id] = $c.Name; $todo.Enqueue($id) } } } }; foreach ($k in $hit.Keys) { [string]$k + ' ' + $hit[$k] }";
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return String(r.stdout ?? '').split(/\r?\n/).filter((l) => /^\d+ /.test(l)).map((l) => { const i = l.indexOf(' '); return { pid: Number(l.slice(0, i)), name: l.slice(i + 1).trim() }; });
}
const names = (list) => list.map((p) => p.name + ' ' + p.pid).join(', ');
function stop(list) { for (const p of list) { try { process.kill(p.pid); } catch {} } return names(list); }

// A result is an answer when it has a turn or a text: the CLI also prints empty results of no turn, once for each background task it had
// been told about and once at the start of a resumed conversation, and then goes on working.
const answer = (e) => Number(e.num_turns) > 0 || Boolean(e.result);
// What the stream holds: the conversation id, and over its answers the CLI time, the turns and the last answer; and the highest cost
// estimate, which the CLI counts up within one process.
function readStream(file) {
  const s = { sessionId: null, model: null, usedMs: 0, turns: 0, costMax: 0, results: 0, last: null };
  if (!fs.existsSync(file)) return s;
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (l[0] !== '{') continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.session_id) s.sessionId = e.session_id;
    if (e.type === 'system' && e.model) s.model = e.model;
    if (e.type !== 'result') continue;
    s.costMax = Math.max(s.costMax, Number(e.total_cost_usd) || 0);
    if (!answer(e)) continue;
    s.results++; s.usedMs += Number(e.duration_ms) || 0; s.turns += Number(e.num_turns) || 0; s.last = e;
  }
  return s;
}

// The last non-empty line of STATUS.md, and the file's hash to see whether a continuation changed it. A prompt may say the working folder
// or the session folder, so of work\STATUS.md and <session>\STATUS.md the one written last counts.
function statusLine(work) {
  const f = [path.join(work, 'STATUS.md'), path.join(path.dirname(work), 'STATUS.md')].filter((x) => fs.existsSync(x)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!f) return { line: null, hash: null };
  const text = fs.readFileSync(f, 'utf8');
  return { line: text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? null, hash: crypto.createHash('sha256').update(text).digest('hex') };
}
const finalWord = (line) => { const m = String(line ?? '').replace(LEAD, '').match(/^(DONE|BLOCKED)\b/); return m ? m[1] : null; };

// What to run, from launch.json. A session started before launch.json existed keeps its settings in out\session.json, and a resumed one
// reads its mode, model, minutes and effort from there.
function readLaunch(dir) {
  const launch = JSON.parse(fs.readFileSync(path.join(dir, 'launch.json'), 'utf8'));
  if (!launch.cli || !launch.routes?.claude) throw new Error('launch.json names no agent CLI or no model route');
  if (launch.effort && !EFFORTS.includes(launch.effort)) throw new Error('effort ' + launch.effort + ' is not one the CLI takes: ' + EFFORTS.join(', '));
  return launch;
}

async function main(op) {
  const again = op === '--resume' || op === '--after';
  const dir = path.resolve(again ? process.argv[3] : process.argv[2]);
  const ni = again ? process.argv.indexOf('--note') : -1;
  const noteFile = ni > 3 && process.argv[ni + 1] ? path.resolve(process.argv[ni + 1]) : null;
  const noteText = noteFile ? fs.readFileSync(noteFile, 'utf8') : null;
  const out = path.join(dir, 'out'), work = path.join(dir, 'work'), config = path.join(dir, 'config'), tmp = path.join(dir, 'tmp');
  for (const d of [out, work, config, tmp]) fs.mkdirSync(d, { recursive: true });
  const launch = readLaunch(dir);
  // The CLI reads personal skills from its config folder, here config\skills, so the session links the runner user's skills folder,
  // which the runner skill sync keeps linked to the person's skill sources.
  const userSkills = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.claude', 'skills'), sessionSkills = path.join(config, 'skills');
  if (fs.existsSync(userSkills) && !fs.existsSync(sessionSkills)) fs.symlinkSync(userSkills, sessionSkills, 'junction');
  const note = (s) => fs.appendFileSync(path.join(out, 'runner.log'), new Date().toISOString() + ' ' + s + '\n');
  const streamFile = path.join(out, 'stream.jsonl'), contFile = path.join(out, 'continues.json'), doneFile = path.join(out, 'DONE'), pidFile = path.join(dir, 'pid.txt');
  let meta;
  if (again) meta = JSON.parse(fs.readFileSync(path.join(out, 'session.json'), 'utf8'));
  else {
    meta = { mode: launch.mode === 'write' ? 'write' : 'read', model: launch.model, minutes: Number(launch.minutes), startedAt: new Date().toISOString(), ...(launch.effort ? { effort: launch.effort } : {}) };
    fs.writeFileSync(path.join(out, 'session.json'), JSON.stringify(meta, null, 1) + '\n');
  }
  const prompt = fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
  const keepsStatus = meta.mode === 'write' && /STATUS\.md/.test(prompt);
  const continuePrompt = launch.continuePrompt ?? CONTINUE_PROMPT, routePrompt = launch.routePrompt ?? ROUTE_PROMPT;

  // With Bash pre-approved, opt-in commands stay unavailable by default through deny rules, which take precedence.
  const needs = Array.isArray(launch.needs) ? launch.needs : [];
  const write = meta.mode === 'write';
  const allow = write ? WRITE : READ;
  const deny = write ? [...WRITE_DENY, ...bashCommands(OPT_IN_TOOLS.filter((tool) => !needs.includes(tool)))] : READ_DENY;
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ permissions: { allow, deny } }, null, 1) + '\n');
  const base = isGpt(meta.model) ? launch.routes.gpt : launch.routes.claude;
  if (!base) throw new Error('no model route configured for ' + meta.model);
  const routeUrl = base.replace(/\/$/, '') + '/v1/models';
  const token = launch.token ?? 'relay';
  // null when the route answers 200, else what it answered.
  const routeDown = async () => {
    try { const r = await fetch(routeUrl, { headers: { authorization: 'Bearer ' + token, 'x-api-key': token }, signal: AbortSignal.timeout(15000) }); return r.status === 200 ? null : 'HTTP ' + r.status; }
    catch (e) { return String(e?.cause?.code ?? e?.code ?? e?.message ?? e); }
  };
  const env = { ...process.env, ...(launch.env ?? {}), CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', TEMP: tmp, TMP: tmp };
  delete env.ANTHROPIC_API_KEY;
  env.PATH = [...(launch.pathPrefix ?? []), process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter);
  delete env.Path;
  // With no background tasks the model cannot end its turn while a command runs, and a foreground command may take 30 minutes by default
  // and 45 at most, about twice the longest full check measured (1,310 s), where the CLI's own limits are 2 and 10 minutes.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  env.BASH_DEFAULT_TIMEOUT_MS = '1800000';
  env.BASH_MAX_TIMEOUT_MS = '2700000';
  // The runner holds no login, so a fetch from the repository's own origin fails at once instead of asking.
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';

  const oldPids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number) : [];
  const cliPids = again && oldPids[1] ? [oldPids[1]] : [];
  const prev = again ? readStream(streamFile) : null;
  const cont = again && fs.existsSync(contFile) ? JSON.parse(fs.readFileSync(contFile, 'utf8')) : { count: 0, usedMs: prev?.usedMs ?? 0, costBefore: prev?.costMax ?? 0, sessionId: prev?.sessionId ?? null, runs: [] };
  cont.cap = MAX_CONTINUES;
  const save = (phase) => { if (phase) cont.phase = phase; fs.writeFileSync(contFile, JSON.stringify(cont, null, 1) + '\n'); };
  const budgetLeft = () => meta.minutes * 60000 - cont.usedMs;

  // A running wrapper cannot be continued from beside it: wait until it ends. It ends by itself once the CLI and everything it started
  // have closed (its DONE appears); one whose stream stays silent a minute after the answer keeps waiting while its CLI's processes run,
  // at most LEFTOVER_WAIT_MS, and is then ended here with what is left. A watcher with a note never ends it, since a wrapper that
  // continues its own session would lose its turn, and it reads that wrapper's continues.json again once it has ended.
  if (op === '--after') {
    if (noteText === null) save('watching the running wrapper');
    else note('watching the running wrapper to deliver the note ' + noteFile);
    const [wrapper, cli] = oldPids;
    let answeredAt = null, offset = 0, how;
    for (;;) {
      if (fs.existsSync(doneFile)) { how = 'it ended by itself'; break; }
      if (!alive(wrapper)) { how = 'it is gone'; break; }
      let st = null; try { st = fs.statSync(streamFile); } catch {}
      if (!answeredAt && st && st.size > offset) { const fd = fs.openSync(streamFile, 'r'); const from = Math.max(0, offset - 64); const buf = Buffer.alloc(st.size - from); fs.readSync(fd, buf, 0, buf.length, from); fs.closeSync(fd); if (buf.includes('"type":"result"')) answeredAt = Date.now(); offset = st.size; }
      if (noteText === null && answeredAt && st && Date.now() - st.mtimeMs > AFTER_ANSWER_MS) {
        const left = tree([cli], meta.startedAt);
        if (!left.length || Date.now() - answeredAt > LEFTOVER_WAIT_MS) {
          const s = stop(left);
          for (const p of [cli, wrapper]) { try { process.kill(p); } catch {} }
          how = 'it still waited after the answer, so it was ended' + (left.length ? ' with ' + s : '');
          break;
        }
      }
      await sleep(answeredAt || noteText !== null ? POLL_MS : 30000);
    }
    note('running wrapper: ' + how);
    if (noteText !== null && fs.existsSync(contFile)) { try { Object.assign(cont, JSON.parse(fs.readFileSync(contFile, 'utf8'))); cont.cap = MAX_CONTINUES; } catch {} }
    if (!cont.runs.length) { const p2 = readStream(streamFile); cont.usedMs = p2.usedMs; cont.costBefore = p2.costMax; cont.sessionId = p2.sessionId ?? cont.sessionId; }
  }

  const stream = fs.createWriteStream(streamFile, { flags: 'a' });
  const errLog = fs.createWriteStream(path.join(out, 'cli.err.log'), { flags: 'a' });
  let open = true;
  const runCli = (text, resumeId, minMs = 60000) => new Promise((resolve) => {
    const limit = Math.max(minMs, budgetLeft());
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', meta.model, '--allowedTools', allow.join(',')];
    if (resumeId) args.push('--resume', resumeId);
    if (meta.effort) args.push('--effort', meta.effort);
    const [cmd, pre] = /\.m?js$/i.test(launch.cli) ? [process.execPath, [launch.cli]] : [launch.cli, []];
    const t0 = Date.now();
    const child = spawn(cmd, [...pre, ...args], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    if (child.pid) { cliPids.push(child.pid); fs.writeFileSync(pidFile, process.pid + ' ' + child.pid + '\n'); }
    note((resumeId ? 'continued run' : 'run') + ' started, cli pid ' + child.pid + ', ' + Math.round(limit / 60000) + ' min of the budget left');
    let pending = '', answered = false, cost = 0, grace = null, ended = false, timedOut = false, code = null, exitedAt = null, failed = false;
    child.stdout.on('data', (d) => {
      if (open) stream.write(d);
      pending += d.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const l of lines) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        if (e.session_id) cont.sessionId = e.session_id;
        if (e.type === 'result') {
          cost = Math.max(cost, Number(e.total_cost_usd) || 0);
          if (answer(e)) failed = routeFailed(e);
          // The answer is in: the CLI has GRACE_MS to close by itself, then this run ends.
          if (answer(e)) { answered = true; if (!grace) grace = setTimeout(() => end('result, then the CLI did not close'), GRACE_MS); }
        } else if (e.type === 'assistant' || e.type === 'user') {
          // The model works again, so the result before was not the end of the run.
          answered = false; clearTimeout(grace); grace = null;
        }
      }
    });
    child.stderr.on('data', (d) => { if (open) errLog.write(d); });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
    const timer = setTimeout(() => { timedOut = true; note('time limit, stopping'); spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); setTimeout(() => end('time limit'), 5000); }, limit);
    child.on('error', (err) => { note('the CLI did not start: ' + err.message); end('the CLI did not start'); });
    child.on('exit', (c) => { code = c; exitedAt = new Date().toISOString(); setTimeout(() => end('exit ' + c), 1500); });
    function end(why) {
      if (ended) return;
      ended = true;
      clearTimeout(timer); clearTimeout(grace);
      // The CLI itself goes; what it started is left for the step after the run.
      if (alive(child.pid)) { try { process.kill(child.pid); } catch {} }
      const ms = Date.now() - t0;
      cont.usedMs += ms;
      cont.runs.push({ at: new Date(t0).toISOString(), cliPid: child.pid ?? null, exitedAt, exit: code, ms, why, answered, continued: Boolean(resumeId), costUsdByCli: cost, ...(failed ? { routeFailed: true } : {}) });
      save();
      resolve({ why, code, answered, timedOut, routeFailed: failed });
    }
  });

  let last;
  if (!again) { save('running'); last = await runCli(prompt, null); }
  else {
    let st = {}; try { st = JSON.parse(fs.readFileSync(path.join(out, 'status.json'), 'utf8')); } catch {}
    const p = readStream(streamFile);
    last = { why: st.ended ?? 'an earlier run', code: st.exit ?? null, answered: p.results > 0, timedOut: Boolean(st.timedOut), routeFailed: routeFailed(p.last) };
  }
  // A person who resumes a session by hand has judged it worth one more turn, so that turn is not refused as unchanged STATUS.md.
  let byHand = op === '--resume';
  const whyStop = () => {
    const s = statusLine(work);
    if (!keepsStatus) return meta.mode === 'write' ? 'its prompt keeps no STATUS.md' : 'a read session is not continued';
    const word = finalWord(s.line);
    if (word) return 'STATUS.md ends with ' + word;
    if (last.timedOut) return 'the time limit';
    if (failFast(last.code)) {
      if (cont.failFastResumes) return 'the CLI failed after one fail-fast resume';
    } else {
      if (!last.answered) return 'the last run gave no answer (' + last.why + ')';
      if (last.routeFailed && (cont.routeCount ?? 0) >= MAX_ROUTE_CONTINUES) return 'the model route failed after ' + MAX_ROUTE_CONTINUES + ' continuations that waited for it';
      if (!last.routeFailed && cont.count >= MAX_CONTINUES) return 'continued ' + MAX_CONTINUES + ' times without a DONE or BLOCKED line';
      if (!last.routeFailed && !byHand && cont.count > 0 && s.hash === cont.hashBefore) return 'the last continuation left STATUS.md as it was';
    }
    if (budgetLeft() < MIN_LEFT_MS) return Math.max(0, Math.round(budgetLeft() / 60000)) + ' min of the budget left';
    if (!cont.sessionId) return 'no conversation id to continue';
    return null;
  };
  // A note: one turn on the session's conversation whose prompt is the note word for word, before the continuation rules and whatever
  // STATUS.md says, since whoever wrote the note judged the work to need it.
  if (noteText !== null) {
    const waitFrom = Date.now();
    let down = cont.sessionId ? await routeDown() : 'no conversation id to continue';
    while (down && cont.sessionId && Date.now() - waitFrom < ROUTE_WAIT_MS) { await sleep(ROUTE_POLL_MS); down = await routeDown(); }
    if (down) note('note not delivered: ' + down);
    else {
      const sha = crypto.createHash('sha256').update(noteText).digest('hex');
      cont.notes = [...(cont.notes ?? []), { at: new Date().toISOString(), file: noteFile, sha256: sha, chars: noteText.length }];
      cont.hashBefore = statusLine(work).hash;
      fs.rmSync(doneFile, { force: true });
      save('note ' + cont.notes.length);
      note('note ' + cont.notes.length + ' delivered as a resumed turn: ' + noteFile + ', sha256 ' + sha.slice(0, 16) + ', STATUS.md ends ' + JSON.stringify(statusLine(work).line));
      last = await runCli(noteText, cont.sessionId, NOTE_MIN_MS);
      byHand = true;
    }
  }
  let reason;
  for (;;) {
    reason = whyStop();
    if (reason) break;
    // A background command still running is waited for: its output is what the continued turn reads.
    let left = tree(cliPids, meta.startedAt);
    if (left.length) {
      save('waiting for ' + left.length + ' left-over processes');
      note('waiting for ' + left.length + ' left-over processes before continuing: ' + names(left));
      const until = Date.now() + Math.min(LEFTOVER_WAIT_MS, Math.max(0, budgetLeft() - MIN_LEFT_MS));
      while (left.length && Date.now() < until) { await sleep(POLL_MS); left = tree(cliPids, meta.startedAt); }
      note(left.length ? 'stopped ' + left.length + ' still running: ' + stop(left) : 'the left-over processes ended by themselves');
    }
    // The route first: a continuation into a broken route only spends the CLI's ten retries again.
    const waitFrom = Date.now();
    let down = await routeDown();
    if (down) {
      save('waiting for the model route');
      note('the model route does not answer (' + down + '), waiting up to ' + Math.round(ROUTE_WAIT_MS / 60000) + ' min');
      while (down && Date.now() - waitFrom < ROUTE_WAIT_MS) { await sleep(ROUTE_POLL_MS); down = await routeDown(); }
      if (down) { reason = 'the model route did not answer for ' + Math.round((Date.now() - waitFrom) / 60000) + ' min (' + down + ')'; break; }
      note('the model route answers again after ' + Math.round((Date.now() - waitFrom) / 1000) + ' s');
    }
    const s = statusLine(work);
    const crashExit = failFast(last.code) ? last.code : null;
    const afterRoute = !crashExit && Boolean(last.routeFailed);
    // A left-over process may have written a final status while we waited.
    if (crashExit && finalWord(s.line)) { reason = 'STATUS.md ends with ' + finalWord(s.line); break; }
    if (crashExit) cont.failFastResumes = 1;
    else if (afterRoute) cont.routeCount = (cont.routeCount ?? 0) + 1;
    else cont.count++;
    byHand = false;
    cont.hashBefore = s.hash;
    fs.rmSync(doneFile, { force: true });
    const which = crashExit ? 'resume after Windows fail-fast exit ' + crashExit
      : afterRoute ? 'continuation after the model route failed, ' + cont.routeCount + ' of ' + MAX_ROUTE_CONTINUES : 'continuation ' + cont.count + ' of ' + MAX_CONTINUES;
    save(which);
    note(which + ': STATUS.md ends ' + JSON.stringify(s.line) + ', ' + Math.round(budgetLeft() / 60000) + ' min of the budget left');
    last = await runCli(crashExit ? FAIL_FAST_PROMPT : afterRoute ? routePrompt : continuePrompt, cont.sessionId);
    // An empty resume did not recover the interrupted turn, even if the CLI exited zero.
    if (crashExit && !last.answered && !last.code && !last.timedOut) {
      last = { ...last, code: crashExit, why: 'fail-fast resume gave no answer (' + last.why + ')' };
    }
  }

  // The end: what the session left running goes, and the records are written from the whole stream.
  const left = tree(cliPids, meta.startedAt);
  const stopped = stop(left);
  open = false;
  await new Promise((r) => stream.end(r));
  errLog.end();
  const all = readStream(streamFile);
  if (all.last?.result) fs.writeFileSync(path.join(out, 'result.md'), String(all.last.result) + '\n');
  const cost = Math.round(((cont.costBefore ?? 0) + cont.runs.reduce((a, r) => a + (Number(r.costUsdByCli) || 0), 0)) * 1e6) / 1e6;
  const status = { mode: meta.mode, model: meta.model, effort: meta.effort ?? null, modelSeen: all.model, startedAt: meta.startedAt, endedAt: new Date().toISOString(), exit: last.code ?? null, ended: last.why, timedOut: Boolean(last.timedOut), isError: all.last?.is_error ?? null, subtype: all.last?.subtype ?? null, turns: all.turns, durationMs: cont.usedMs, costUsdByCli: cost, usage: all.last?.usage ?? null, continues: cont.count, continuesCap: MAX_CONTINUES, routeContinues: cont.routeCount ?? 0, failFastResumes: cont.failFastResumes ?? 0, continueStop: reason, statusLine: statusLine(work).line, cli: launch.cliVersion ?? null, host: process.env.COMPUTERNAME ?? null };
  fs.writeFileSync(path.join(out, 'status.json'), JSON.stringify(status, null, 1) + '\n');
  fs.writeFileSync(doneFile, status.endedAt + '\n');
  save('done: ' + reason);
  note('end: ' + reason + '; continued ' + cont.count + ' time(s); left-over processes stopped: ' + (left.length ? left.length + ': ' + stopped : '0'));
  setTimeout(() => process.exit(0), 300);
}

const op = process.argv[2];
main(op).catch((e) => {
  try { fs.appendFileSync(path.join(path.resolve(String(op).startsWith('--') ? process.argv[3] : process.argv[2]), 'out', 'runner.log'), new Date().toISOString() + ' wrapper error: ' + (e?.stack ?? e) + '\n'); } catch {}
  process.exit(1);
});

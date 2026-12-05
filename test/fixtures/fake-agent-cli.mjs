// A test double of the agent CLI for machines-session-run.test.mjs: prints the stream-json events the session wrapper reads and edits
// STATUS.md the way a session does. FAKE_PLAN: background (the first run leaves a child running and no status line, a continued run
// writes DONE), blocked (the first run ends on BLOCKED), never (every run adds a line and never writes DONE), still (a continued run
// leaves STATUS.md as it was), route (the first two calls end the way the CLI ends when the model route is down: retries, a synthetic
// message and an error result "API Error: Connection refused"; the third writes DONE). The fail-fast plans simulate a Windows process
// exit before a result, optionally without a conversation id, again on resume, or followed by an empty resume.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const d of process.stdin) prompt += d;
const plan = process.env.FAKE_PLAN || 'background';
const id = resume ?? 'fake-conversation-1';
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const n = fs.existsSync('calls.jsonl') ? fs.readFileSync('calls.jsonl', 'utf8').split('\n').filter(Boolean).length : 0;
const flag = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
fs.appendFileSync('calls.jsonl', JSON.stringify({ resume, prompt, model: flag('--model'), background: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS ?? null, maxTimeout: process.env.BASH_MAX_TIMEOUT_MS ?? null, gitPrompt: process.env.GIT_TERMINAL_PROMPT ?? null, baseUrl: process.env.ANTHROPIC_BASE_URL ?? null, extra: process.env.FAKE_EXTRA ?? null, allowed: flag('--allowedTools'), effort: flag('--effort') }) + '\n');
if (plan !== 'fail-fast-no-id') emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: id });
if (plan.startsWith('fail-fast') && (!resume || plan === 'fail-fast-loop')) {
  if (!resume) fs.writeFileSync('checkpoint.txt', 'work saved before the CLI exited');
  await new Promise((r) => process.stdout.write('', r));
  process.exit(0xc0000409);
}
if (plan === 'fail-fast-empty') {
  emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: id, result: '' });
  await new Promise((r) => process.stdout.write('', r));
  process.exit(0);
}
if (plan === 'route' && n < 2) {
  for (let a = 1; a <= 2; a++) emit({ type: 'system', subtype: 'api_retry', attempt: a, max_retries: 10, retry_delay_ms: 10, error_status: null, error: 'unknown', session_id: id });
  emit({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: Connection refused (ECONNREFUSED)' }] }, error: 'server_error', session_id: id });
  emit({ type: 'result', subtype: 'success', is_error: true, num_turns: 1, duration_ms: 900, total_cost_usd: 0.02, session_id: id, result: 'API Error: Connection refused (ECONNREFUSED)' });
  process.exit(0);
}
// A resumed conversation first prints an empty result of no turn, then the real turn.
if (resume) {
  emit({ type: 'system', subtype: 'task_notification', session_id: id });
  emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, duration_ms: 46, total_cost_usd: 0, session_id: id, result: '' });
  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: id });
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_WORK_MS || 3000)));
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node --test' } }] } });
}
const add = (l) => fs.appendFileSync('STATUS.md', l + '\n');
if (!resume) {
  if (plan === 'blocked') add('BLOCKED fake-session no runner today');
  else add('- running: the full check, in the background');
  // The background command: a child that outlives the CLI and keeps its output open, detached as the CLI's background shells were.
  // It lives 10 s: the wrapper finds it by starting Windows PowerShell for Get-CimInstance, and on the loaded leader a 4 s child had
  // already ended by the time that read came back, so the wrapper logged no wait (machines-session-run test line 58, 2026-12-04).
  if (plan === 'background') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref();
} else if (plan === 'never') add('- still working at ' + Date.now());
else if (plan === 'still') { /* a turn that leaves STATUS.md as it was */ }
else add('DONE fake-session 0123abcd');
emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } });
emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, duration_ms: 1200, total_cost_usd: 0.01, session_id: id, result: resume ? 'continued answer' : 'first answer' });

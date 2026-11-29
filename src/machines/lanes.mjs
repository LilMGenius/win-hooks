// How many jobs a machine carries at once. For each count asked, that many copies of one command run together in the machine's lanes
// while the machine's own memory and processor are sampled; the answer is the largest count measured with every job passing, with
// the figures behind it. A larger count is never extrapolated: the figures show the headroom and a person decides whether to measure
// further. summarizeRound and measureLanes are pure over what they are given; startRealSampler reads the machine.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAMPLE_MARKER = '@@agenv-sample ';
const SAMPLE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lanes', 'sample.ps1');

// The sampling script for a number of seconds, without its comment lines.
export const sampleScript = (seconds) => readFileSync(SAMPLE_SCRIPT, 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n').replace('__SECONDS__', String(Math.ceil(seconds)));

export function parseSamples(text) {
  const samples = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith(SAMPLE_MARKER)) continue;
    try { samples.push(JSON.parse(line.slice(SAMPLE_MARKER.length))); } catch { /* a line cut short by a stopped sampler is no sample */ }
  }
  return samples;
}

const round1 = (n) => Math.round(n * 10) / 10;

export function summarizeRound({ jobs, results, baselineCommitMB, samples }) {
  const commits = samples.map((s) => s.commitMB);
  return {
    jobs,
    passed: results.every((r) => r.exit === 0),
    run_s: results.map((r) => r.seconds),
    commit_gb_added: commits.length ? round1((Math.max(...commits) - baselineCommitMB) / 1024) : null,
    cpu_peak_pct: samples.length ? Math.max(...samples.map((s) => s.cpu)) : null,
    avail_gb_min: samples.length ? round1(Math.min(...samples.map((s) => s.availMB)) / 1024) : null,
    samples: samples.length,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// runJob(jobs, index) runs one job and answers { exit, seconds }; startSampler(jobs) answers { baseline(), stop() }.
export async function measureLanes({ counts, runJob, startSampler, settleMs = 3000 }) {
  const measured = {};
  for (const jobs of counts) {
    if (settleMs && Object.keys(measured).length) await sleep(settleMs);
    const sampler = await startSampler(jobs);
    let results;
    let baselineCommitMB;
    let samples;
    try {
      baselineCommitMB = await sampler.baseline();
      results = await Promise.all(Array.from({ length: jobs }, (_, i) => runJob(jobs, i)));
    } finally {
      samples = sampler.stop();
    }
    measured['c' + jobs] = summarizeRound({ jobs, results, baselineCommitMB, samples });
  }
  const green = Object.values(measured).filter((r) => r.passed).map((r) => r.jobs);
  return {
    lanes: green.length ? Math.max(...green) : null,
    basis: 'Lanes is the largest count measured with every job passing, read from the machine\'s own memory and processor while that many copies of one command ran at once (' + new Date().toISOString().slice(0, 10) + '). A larger count was not measured and is not extrapolated; the figures below show the headroom.',
    measured,
  };
}

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

// One line per count, in words a person reads.
export function laneWords(result) {
  const one = result.measured.c1 ? mean(result.measured.c1.run_s) : null;
  return Object.values(result.measured).map((r) => {
    const each = mean(r.run_s);
    const slower = r.jobs > 1 && one ? ' (' + (each >= one ? '+' : '') + Math.round(((each - one) / one) * 100) + '% against one)' : '';
    return r.jobs + (r.jobs === 1 ? ' job' : ' jobs') + ' at once: ' + round1(each) + ' s' + (r.jobs > 1 ? ' each' : '') + slower
      + (r.commit_gb_added === null ? ', memory not read' : ', ' + r.commit_gb_added + ' GB more memory in use')
      + (r.cpu_peak_pct === null ? ', processor not read' : ', processor peak ' + r.cpu_peak_pct + '%') + '.' + (r.passed ? '' : ' At least one job failed.');
  });
}

// Reads the machine while the jobs run: command is { executable, args } that runs sampleScript() (transport.powershellCommand).
export function startRealSampler(command) {
  const child = spawn(command.executable, command.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  child.stdout.on('data', (c) => { text += c.toString('utf8'); });
  return {
    async baseline(timeoutMs = 45_000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const [first] = parseSamples(text);
        if (first) return first.commitMB;
        await sleep(200);
      }
      child.kill();
      throw new Error('The machine gave no memory reading in ' + timeoutMs / 1000 + ' seconds, so nothing was measured.');
    },
    stop() {
      child.kill();
      return parseSamples(text);
    },
  };
}

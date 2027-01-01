import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./run-sandbox-loop.mjs', import.meta.url));
const preload = new URL('./fixtures/local-sandbox.mjs', import.meta.url).href;

function probe(seconds, { delay = 0, earlyExit = '', failAt = '' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'probe-a2-'));
  try {
    mkdirSync(join(cwd, 'evidence'));
    const args = ['--import', preload, entry];
    if (seconds !== undefined) args.push(String(seconds));
    const child = spawnSync(process.execPath, args, {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: '/bin:/usr/bin',
        DELAY: String(delay),
        EARLY_EXIT: String(earlyExit),
        FAIL_AT: failAt,
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, failAt ? 1 : 0, child.stderr);
    const read = (name) => readFileSync(join(cwd, name), 'utf8');
    const result = 'evidence/run-result.json';
    const failure = 'evidence/auth-failure.txt';
    assert.equal(existsSync(join(cwd, failure)), Boolean(failAt), child.stderr);
    assert.equal(existsSync(join(cwd, result)), !failAt);
    return {
      stdout: child.stdout,
      trace: read('trace').trim().split('\n').map((line) => JSON.parse(line)),
      result: failAt ? undefined : JSON.parse(read(result)),
      failure: failAt ? read(failure) : undefined,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function checkLoop(argument, delay) {
  const seconds = argument ?? 1500;
  const { stdout, trace, result } = probe(argument, { delay });
  // Independent model: count multiples of the effective period in [0, seconds).
  const period = 5 + delay;
  const count = Math.ceil(seconds / period);
  const ticks = Array.from(
    { length: count },
    (_, i) => `tick ${i + 1} at ${1_700_000_000 + i * period}\n`,
  );
  const label = `duration=${argument}, delay=${delay}`;
  assert.equal(stdout, ticks.join('') + `DONE after ${count} ticks\n`, label);
  assert.deepEqual(trace, [
    ['create', seconds * 1000 + 60_000],
    ['run', 'sh', '-c', true],
    ['drained'],
    ['wait'],
    ['stop'],
  ], label);
  assert.deepEqual(result, {
    requestedDurationSeconds: seconds,
    elapsedMs: 250 + count * period * 1000 + 125,
    exitCode: 0,
    tickCount: count,
    completed: true,
  }, label);
}

test('heartbeat schedule and evidence for every duration 0..20s and sleep delay in {0, 2}s', () => {
  for (let seconds = 0; seconds <= 20; seconds++) {
    for (const delay of [0, 2]) checkLoop(seconds, delay);
  }
});

test('omitting the duration runs the full 25-minute schedule', () => {
  checkLoop(undefined, 0);
});

for (const exitCode of [0, 23]) {
  test(`exit ${exitCode} before DONE preserves the partial output and marks the run incomplete`, () => {
    const { stdout, result, trace } = probe(10, { earlyExit: exitCode });
    assert.equal(stdout, 'tick 1 at 1700000000\n');
    assert.deepEqual(result, {
      requestedDurationSeconds: 10,
      elapsedMs: 375,
      exitCode,
      tickCount: 1,
      completed: false,
    });
    assert.deepEqual(trace.at(-1), ['stop']);
  });
}

for (const [failAt, phases] of [
  ['create', ['create']],
  ['run', ['create', 'run', 'stop']],
  ['logs', ['create', 'run', 'stop']],
  ['wait', ['create', 'run', 'drained', 'wait', 'stop']],
]) {
  test(`failure at ${failAt} records the error and releases any acquired sandbox once`, () => {
    const { stdout, trace, failure } = probe(5, { failAt });
    assert.deepEqual(trace.map(([name]) => name), phases);
    assert.match(failure, new RegExp(`^Probe run failed: failure at ${failAt}\\n`));
    if (failAt === 'logs') assert.equal(stdout, 'tick 1 at 1700000000\n');
  });
}

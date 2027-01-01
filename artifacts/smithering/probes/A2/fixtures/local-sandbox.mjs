// Preload only in the probe's disposable child process (Node >= 22.15).
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@vercel/sandbox') return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

function phase(name, ...args) {
  appendFileSync('trace', JSON.stringify([name, ...args]) + '\n');
  if (process.env.FAIL_AT === name) throw new Error(`failure at ${name}`);
}

// The shell still evaluates the probe's arithmetic, loop, and output. Virtual
// sleep advances by the requested interval plus any scheduling delay.
const epoch = 1_700_000_000;
const clock = `
  now=${epoch}
  date() { echo "$now"; }
  sleep() {
    if [ -n "$EARLY_EXIT" ]; then exit "$EARLY_EXIT"; fi
    now=$((now + $1 + DELAY))
  }
  trap 'echo "$now" > end-time' 0
`;

let time = epoch * 1000;
Date.now = () => time;

export const Sandbox = {
  async create({ timeout }) {
    phase('create', timeout);
    time += 250; // provisioning
    return {
      async runCommand({ cmd, args: [flag, script], detached }) {
        phase('run', cmd, flag, detached);
        const run = spawnSync(cmd, [flag, clock + script], { encoding: 'utf8', timeout: 20_000 });
        if (run.error) throw run.error;
        if (run.stderr || run.signal) throw new Error(run.stderr || run.signal);
        return {
          async *logs() {
            for (const data of run.stdout.split(/(?<=\n)/)) {
              yield { data };
              if (process.env.FAIL_AT === 'logs') throw new Error('failure at logs');
            }
            phase('drained');
          },
          async wait() {
            phase('wait');
            const elapsedSeconds = Number(readFileSync('end-time', 'utf8')) - epoch;
            time += elapsedSeconds * 1000 + 125; // command time plus wait response
            return { exitCode: run.status };
          },
        };
      },
      async stop() {
        // An error handler calling process.exit must first await cleanup.
        await new Promise((resolve) => setImmediate(resolve));
        phase('stop');
      },
    };
  },
};

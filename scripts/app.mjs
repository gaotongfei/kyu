import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATABASE_UNAVAILABLE_EXIT_CODE = 78;

/** Own both children until they exit; never shell out, unref, or leave a background daemon. */
export function superviseApp({
  mode,
  args = [],
  spawnChild = spawn,
  signals = process,
  kill = process.kill.bind(process),
  log = (message) => process.stderr.write(`[app] ${message}\n`),
  shutdownTimeoutMs = 45_000,
}) {
  if (mode !== 'dev' && mode !== 'start') {
    throw new Error('App mode must be dev or start');
  }
  const commands = [
    ['web', [require.resolve('next/dist/bin/next'), mode, ...args]],
    ['worker', ['--import', require.resolve('tsx'), resolve(root, 'collector/worker.ts')]],
  ];
  const grouped = process.platform !== 'win32';
  return new Promise((done) => {
    const children = [];
    let stopping = false;
    let result = 0;
    let deadline;
    let spawning = true;
    let finished = false;

    const send = (entry, signal) => {
      if (!entry.child.pid || entry.groupClosed) {
        return;
      }
      if (signal === 'SIGKILL') {
        entry.groupClosed = true;
      }
      try {
        if (grouped) {
          // POSIX descendant ownership: see ARCHITECTURE.md.
          kill(-entry.child.pid, signal);
        } else if (!entry.exited) {
          entry.child.kill(signal);
        }
      } catch {
        // ESRCH is expected when a child/group has already gone away. Never echo raw OS errors.
      }
    };
    const finish = () => {
      if (finished || spawning || !stopping || children.some((entry) => !entry.exited)) {
        return;
      }
      finished = true;
      clearTimeout(deadline);
      signals.removeListener('SIGINT', onInterrupt);
      signals.removeListener('SIGTERM', onTerminate);
      signals.removeListener('SIGHUP', onHangup);
      done(result);
    };
    const stop = (code, signal = 'SIGTERM') => {
      if (!stopping) {
        stopping = true;
        result = code;
        deadline = setTimeout(() => {
          log('Shutdown deadline reached; terminating remaining app processes.');
          result ||= 1;
          children.forEach((entry) => send(entry, 'SIGKILL'));
        }, shutdownTimeoutMs);
      }
      children.forEach((entry) => send(entry, signal));
      finish();
    };
    const onInterrupt = () => stop(130, 'SIGINT');
    const onTerminate = () => stop(143);
    const onHangup = () => stop(129);
    signals.on('SIGINT', onInterrupt);
    signals.on('SIGTERM', onTerminate);
    signals.on('SIGHUP', onHangup);

    for (const [name, command] of commands) {
      if (stopping) {
        break;
      }
      try {
        const child = spawnChild(process.execPath, command, {
          cwd: root,
          env: { ...process.env, NODE_ENV: mode === 'dev' ? 'development' : 'production' },
          stdio: 'inherit',
          shell: false,
          detached: grouped,
        });
        const entry = { name, child, exited: false, groupClosed: false };
        children.push(entry);
        child.once('error', () => {
          entry.exited = true;
          send(entry, 'SIGKILL');
          log(`${name === 'web' ? 'Web' : 'Collection worker'} process could not start.`);
          stop(1);
        });
        child.once('exit', (code, signal) => {
          entry.exited = true;
          send(entry, 'SIGKILL');
          if (
            !stopping &&
            name === 'worker' &&
            code === DATABASE_UNAVAILABLE_EXIT_CODE &&
            !signal
          ) {
            // The worker already emitted an explicit, safe setup diagnostic. Keep web setup alive.
            return;
          }
          if (!stopping) {
            log(
              `${name === 'web' ? 'Web' : 'Collection worker'} process exited; stopping app processes.`
            );
            stop(name === 'web' && !signal ? (code ?? 1) : 1);
          }
          finish();
        });
      } catch {
        log('App process could not start.');
        stop(1);
      }
    }
    spawning = false;
    finish();
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  superviseApp({ mode: process.argv[2], args: process.argv.slice(3) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write('[app] App processes could not start.\n');
      process.exitCode = 1;
    });
}

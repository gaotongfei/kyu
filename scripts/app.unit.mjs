import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { superviseApp } from './app.mjs';

function fixture(options = {}) {
  const children = [];
  const signals = new EventEmitter();
  const killed = [];
  const logs = [];
  const pending = superviseApp({
    mode: 'dev',
    args: ['--port', '3456', '--hostname', '127.0.0.1'],
    signals,
    log: (message) => logs.push(message),
    kill: (pid, signal) => {
      killed.push([pid, signal]);
      if (signal === 'SIGKILL' && options.exitOnKill) {
        children.find((child) => child.pid === -pid)?.emit('exit', null, 'SIGKILL');
      }
    },
    spawnChild: (command, args, spawnOptions) => {
      const child = new EventEmitter();
      child.pid = 90_000 + children.length;
      child.command = command;
      child.args = args;
      child.options = spawnOptions;
      children.push(child);
      return child;
    },
    ...options,
  });
  return { children, signals, killed, logs, pending };
}

test('launches Next CLI and a separate tsx worker, forwards Next args without a shell', async () => {
  const f = fixture();
  assert.equal(f.children.length, 2);
  const [web, worker] = f.children;
  assert.equal(web.command, process.execPath);
  assert.deepEqual(web.args.slice(1), ['dev', '--port', '3456', '--hostname', '127.0.0.1']);
  assert.equal(web.options.shell, false);
  assert.equal(web.options.stdio, 'inherit');
  assert.equal(web.options.env.NODE_ENV, 'development');
  assert.equal(worker.args[0], '--import');
  assert.match(worker.args[2], /collector\/worker\.ts$/);
  assert.equal(worker.options.shell, false);
  f.signals.emit('SIGTERM');
  assert.deepEqual(f.killed, [
    [-web.pid, 'SIGTERM'],
    [-worker.pid, 'SIGTERM'],
  ]);
  web.emit('exit', 0, null);
  worker.emit('exit', 0, null);
  assert.equal(await f.pending, 143);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.signals.listenerCount('SIGHUP'), 0);
});

test('missing-database exit is the only worker exit that leaves web setup available', async () => {
  const f = fixture();
  f.children[1].emit('exit', 78, null);
  assert.equal(
    f.killed.some(([pid]) => pid === -f.children[0].pid),
    false
  );
  f.children[0].emit('exit', 0, null);
  assert.equal(await f.pending, 0);
  assert.deepEqual(
    f.killed.filter(([pid]) => pid === -f.children[1].pid),
    [[-f.children[1].pid, 'SIGKILL']]
  );
});

test('unexpected worker exit, including success, shuts down the web sibling', async () => {
  const f = fixture();
  f.children[1].emit('exit', 0, null);
  assert.ok(f.killed.some(([pid, signal]) => pid === -f.children[0].pid && signal === 'SIGTERM'));
  f.children[0].emit('exit', 0, null);
  assert.equal(await f.pending, 1);
  assert.deepEqual(
    f.killed.filter(([pid]) => pid === -f.children[1].pid),
    [[-f.children[1].pid, 'SIGKILL']]
  );
});

test('spawn errors close siblings and do not echo raw diagnostics', async () => {
  const f = fixture();
  f.children[1].emit('error', new Error('private-db-url provider-key raw-dump'));
  f.children[0].emit('exit', 0, null);
  assert.equal(await f.pending, 1);
  assert.equal(
    f.logs.some((line) => /private|provider|raw-dump/.test(line)),
    false
  );
});

test('forwards SIGINT, then force-kills unresponsive process groups at the deadline', async () => {
  const f = fixture({ shutdownTimeoutMs: 10, exitOnKill: true });
  f.signals.emit('SIGINT');
  assert.equal(await f.pending, 130);
  assert.ok(f.killed.some(([, signal]) => signal === 'SIGINT'));
  assert.ok(f.killed.some(([, signal]) => signal === 'SIGKILL'));
  assert.ok(f.logs.some((line) => /deadline/.test(line)));
});

test('start uses production mode, and unsupported modes never spawn', async () => {
  const f = fixture({ mode: 'start' });
  assert.equal(f.children[0].args[1], 'start');
  assert.equal(f.children[0].options.env.NODE_ENV, 'production');
  f.children[0].emit('exit', 5, null);
  f.children[1].emit('exit', 0, null);
  assert.equal(await f.pending, 5);
  assert.throws(() => superviseApp({ mode: 'build' }), /dev or start/);
});

test(
  'actual supervisor reaps separate child groups without running Next or the production worker',
  { timeout: 10_000 },
  async () => {
    const signals = new EventEmitter();
    const children = [];
    const pending = superviseApp({
      mode: 'dev',
      signals,
      log: () => {},
      shutdownTimeoutMs: 1000,
      spawnChild: (_command, _args, options) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          ...options,
          stdio: 'ignore',
        });
        children.push(child);
        return child;
      },
    });
    signals.emit('SIGTERM');
    assert.equal(await pending, 143);
    for (const child of children) {
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    }
  }
);

test(
  'SIGHUP terminates the actual supervisor and both owned inert child groups',
  { timeout: 10_000 },
  async () => {
    const program = `
    import { spawn } from 'node:child_process';
    import { superviseApp } from ${JSON.stringify(new URL('./app.mjs', import.meta.url).href)};
    const pids = [];
    const code = await superviseApp({
      mode: 'dev', log: () => {}, shutdownTimeoutMs: 1000,
      spawnChild: (_command, _args, options) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...options, stdio: 'ignore' });
        pids.push(child.pid);
        if (pids.length === 2) process.send(pids);
        return child;
      },
    });
    process.exit(code);
  `;
    const supervisor = spawn(process.execPath, ['--input-type=module', '-e', program], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let pids = [];
    let verifiedClosed = false;
    const exited = new Promise((done) =>
      supervisor.once('exit', (code, signal) => done({ code, signal }))
    );
    try {
      pids = await new Promise((done, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Inert supervisor fixture did not become ready')),
          3000
        );
        supervisor.once('message', (message) => {
          clearTimeout(timeout);
          done(
            Array.isArray(message)
              ? message.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
              : []
          );
        });
      });
      assert.equal(pids.length, 2);
      supervisor.kill('SIGHUP');
      assert.deepEqual(await exited, { code: 129, signal: null });
      for (const pid of pids) {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      }
      verifiedClosed = true;
    } finally {
      if (supervisor.exitCode === null && supervisor.signalCode === null) {
        supervisor.kill('SIGKILL');
        await exited;
      }
      if (!verifiedClosed) {
        for (const pid of pids) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {}
        }
      }
    }
  }
);

test('worker executable with no env files or URL exits unavailable without a database/provider', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kyu-worker-no-env-'));
  try {
    const env = { ...process.env, NODE_ENV: 'test' };
    delete env.DATABASE_URL;
    const require = createRequire(import.meta.url);
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        require.resolve('tsx'),
        fileURLToPath(new URL('../collector/worker.ts', import.meta.url)),
      ],
      { cwd, env, encoding: 'utf8', timeout: 10_000 }
    );
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /DATABASE_URL is not set/);
    assert.equal(result.stdout, '');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

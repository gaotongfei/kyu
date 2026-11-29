import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { PgBoss, TestClock } from 'pg-boss';
import { setCompanyEnabled } from '../companies/repository';
import { connectDatabase } from '../db/core';
import { collectionEmployers, collectionSearches } from '../db/schema';
import { ProviderHttp } from './http';
import { COLLECTION_QUEUE, createCollectionQueue } from './queue';
import { runCollection } from './run';
import { PostgresCollectionStore } from './store';
import type { RunReport, SavedSearch } from './types';

// Never load .env or accept a supplied database URL. Only this owned, labeled PG18 fixture is used.
const owner = randomUUID();
const container = `kyu-queue-test-${owner}`;
const password = randomUUID();
let created = false;
let databaseUrl: string;
let connection: ReturnType<typeof connectDatabase>;
const bosses: PgBoss[] = [];
const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

before(
  async () => {
    docker(
      'run',
      '--detach',
      '--rm',
      '--pull=missing',
      '--name',
      container,
      '--label',
      `kyu.queue-test=${owner}`,
      '--tmpfs',
      '/var/lib/postgresql:rw,noexec,nosuid',
      '-e',
      'POSTGRES_DB=kyu_queue_test',
      '-e',
      'POSTGRES_USER=kyu_test',
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-p',
      '127.0.0.1::5432',
      'postgres:18-alpine'
    );
    created = true;
    for (let attempt = 0; ; attempt += 1) {
      try {
        docker(
          'exec',
          container,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'kyu_test',
          '-d',
          'kyu_queue_test'
        );
        break;
      } catch {
        if (attempt >= 119) {
          throw new Error('Owned queue-test PostgreSQL did not become ready');
        }
        await sleep(250);
      }
    }
    const address = docker('port', container, '5432/tcp');
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    databaseUrl = `postgresql://kyu_test:${password}@${address}/kyu_queue_test`;
    connection = connectDatabase(databaseUrl);
    await migrate(connection.db, { migrationsFolder: './db/migrations' });
  },
  { timeout: 60_000 }
);

after(async () => {
  try {
    await Promise.allSettled(bosses.map((boss) => boss.stop({ graceful: false })));
    await connection?.client.end({ timeout: 5 });
  } finally {
    if (created) {
      assert.equal(
        docker('inspect', '--format', '{{index .Config.Labels "kyu.queue-test"}}', container),
        owner
      );
      docker('stop', '--time', '5', container);
    }
  }
});

function fixture(schema: string) {
  const clock = new TestClock('2030-01-01T12:58:00Z');
  const logs: string[] = [];
  const makeBoss = () => {
    const boss = new PgBoss({
      connectionString: databaseUrl,
      schema,
      clock,
      persistWarnings: false,
      superviseIntervalSeconds: 1,
      maintenanceIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
      cronMonitorIntervalSeconds: 1,
    });
    bosses.push(boss);
    return boss;
  };
  const makeQueue = (boss: PgBoss, run: () => Promise<Pick<RunReport, 'status'>>) =>
    createCollectionQueue({ boss, run, log: (message) => logs.push(message) });
  const advance = async (hour: number, minute = 0) => {
    await clock.setTime(
      `2030-01-01T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:10Z`
    );
    await clock.tick(3000);
  };
  return { clock, logs, makeBoss, makeQueue, advance };
}

async function waitFor(check: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(message);
    }
    await sleep(10);
  }
}

async function waitForState(boss: PgBoss, id: string, state: string) {
  await waitFor(
    async () => (await boss.findJobs(COLLECTION_QUEUE, { id }))[0]?.state === state,
    `Fixture job did not reach ${state}`
  );
}

test(
  'real pg-boss persists one hourly UTC schedule and globally deduplicates active work',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_schedule_test');
    const first = f.makeBoss();
    const second = f.makeBoss();
    let executions = 0;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const pending = new Promise<void>((done) => {
      release = done;
    });
    const run = async () => {
      executions += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await pending;
      active -= 1;
      return { status: 'partial' as const };
    };
    const one = f.makeQueue(first, run);
    const two = f.makeQueue(second, run);
    try {
      await one.start();
      await two.start();
      await f.clock.tick(3000);
      const schedules = await first.getSchedules(COLLECTION_QUEUE);
      assert.equal(schedules.length, 1);
      assert.equal(schedules[0].cron, '0 * * * *');
      assert.equal(schedules[0].timezone, 'UTC');
      assert.equal(schedules[0].options?.missed, 'skip');
      assert.equal(schedules[0].options?.retryLimit, 0);
      assert.equal(schedules[0].options?.expireInSeconds, 1800);
      assert.equal((await first.getQueue(COLLECTION_QUEUE))?.policy, 'exclusive');
      assert.equal((await first.findJobs(COLLECTION_QUEUE)).length, 0);
      assert.equal(executions, 0);
      await f.advance(13);
      await waitFor(async () => executions === 1, 'Scheduled fixture handler did not execute');
      const [job] = await first.findJobs(COLLECTION_QUEUE);
      assert.equal(job.state, 'active');
      assert.equal(job.data, null); // no company snapshot is stored in scheduled delivery
      assert.equal(job.retryLimit, 0);
      // Test-only duplicate insertion; runtime/startup/UI have no send path.
      assert.equal(await second.send(COLLECTION_QUEUE, null), null);
      assert.equal((await second.findJobs(COLLECTION_QUEUE)).length, 1);
      assert.equal(maxActive, 1);
      release();
      await waitForState(first, job.id, 'completed');
      assert.deepEqual((await first.findJobs(COLLECTION_QUEUE, { id: job.id }))[0].output, {
        status: 'partial',
      });
      await one.stop();
      await two.stop();
      const restarted = f.makeBoss();
      const later = f.makeQueue(restarted, async () => {
        executions += 1;
        return { status: 'success' };
      });
      await later.start();
      assert.equal((await restarted.getSchedules(COLLECTION_QUEUE)).length, 1);
      assert.equal((await restarted.findJobs(COLLECTION_QUEUE)).length, 1);
      assert.equal(executions, 1);
      await f.advance(14);
      await waitFor(async () => executions === 2, 'Distinct next-hour cycle did not execute');
      assert.equal((await restarted.findJobs(COLLECTION_QUEUE)).length, 2);
      await later.stop();
    } finally {
      release();
      await one.stop();
      await two.stop();
    }
  }
);

test(
  'scheduled handler reads current database permission; no enabled or newly disabled companies make no requests',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_selection_test');
    await connection.db.update(collectionEmployers).set({ enabled: false });
    await connection.db.delete(collectionSearches);
    const search: SavedSearch = {
      id: 'queue-fixture',
      name: 'Queue fixture',
      enabled: true,
      titlePhrases: ['software engineer'],
      countries: [],
      locationPhrases: [],
      allowUnknownLocation: false,
      workArrangements: [],
      allowUnknownWorkArrangement: false,
    };
    await connection.db.insert(collectionSearches).values({ id: search.id, config: search });
    const requests: string[] = [];
    const reports: RunReport[] = [];
    const boss = f.makeBoss();
    const queue = f.makeQueue(boss, async () => {
      const report = await runCollection(
        new PostgresCollectionStore(connection.db, connection.client),
        {
          now: () => new Date(f.clock.now()),
          http: new ProviderHttp({
            // Never call global fetch; even the enabled company's response is an in-memory fixture.
            fetch: async (url) => {
              requests.push(String(url));
              assert.equal(
                String(url),
                'https://api.ashbyhq.com/posting-api/job-board/ashby?includeCompensation=true'
              );
              return new Response(JSON.stringify({ apiVersion: '1', jobs: [] }));
            },
          }),
        }
      );
      reports.push(report);
      return report;
    });
    try {
      await queue.start();
      await f.advance(13);
      await waitFor(async () => reports.length === 1, 'No-op database cycle did not finish');
      assert.equal(reports[0].status, 'skipped');
      assert.equal(requests.length, 0);
      await setCompanyEnabled(connection.db, 'ashby:ashby', true);
      await f.clock.tick(5000);
      assert.equal(reports.length, 1); // enablement does not enqueue
      await boss.pauseQueue(COLLECTION_QUEUE);
      await f.advance(14);
      const queued = await boss.findJobs(COLLECTION_QUEUE);
      assert.equal(queued.filter((job) => job.state === 'created').length, 1);
      await setCompanyEnabled(connection.db, 'ashby:ashby', false);
      await boss.resumeQueue(COLLECTION_QUEUE);
      await f.clock.tick(3000);
      await waitFor(
        async () => reports.length === 2,
        'Disabled-before-execution cycle did not finish'
      );
      assert.equal(reports[1].status, 'skipped');
      assert.equal(requests.length, 0);
      await setCompanyEnabled(connection.db, 'ashby:ashby', true);
      await f.clock.tick(3000);
      assert.equal(requests.length, 0);
      await f.advance(15);
      await waitFor(
        async () => reports.length === 3,
        'Enabled next-cycle collection did not finish'
      );
      assert.equal(reports[2].status, 'success');
      assert.deepEqual(
        reports[2].sources.map((source) => source.source),
        ['ashby:ashby']
      );
      assert.equal(requests.length, 1);
    } finally {
      await queue.stop();
    }
  }
);

test(
  'standalone worker boots only against the owned fixture and closes cleanly on both signals',
  { timeout: 30_000 },
  async () => {
    await connection.db.update(collectionEmployers).set({ enabled: false });
    const cwd = mkdtempSync(join(tmpdir(), 'kyu-worker-owned-db-'));
    const require = createRequire(resolve('package.json'));
    try {
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        // No existing .env, keys, provider fixtures or user database can enter this executable test.
        const child = spawn(
          process.execPath,
          ['--import', require.resolve('tsx'), resolve('collector/worker.ts')],
          {
            cwd,
            env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: databaseUrl },
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        let diagnostics = '';
        child.stderr.on('data', (chunk) => {
          diagnostics += String(chunk);
        });
        try {
          await waitFor(
            async () => diagnostics.includes('ready: hourly UTC collection scheduled'),
            'Owned-database worker did not become ready'
          );
          assert.equal(diagnostics.includes(databaseUrl), false);
          assert.equal(diagnostics.includes(password), false);
          child.kill(signal);
          await waitFor(
            async () => child.exitCode !== null || child.signalCode !== null,
            'Owned-database worker did not stop'
          );
          assert.equal(child.exitCode, 0);
          assert.equal(child.signalCode, null);
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await new Promise((done) => child.once('exit', done));
          }
        }
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);

test(
  'failed or abandoned deliveries are terminal, with no automatic replay on recovery',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_recovery_test');
    const boss = f.makeBoss();
    let executions = 0;
    const run = async () => {
      executions += 1;
      if (executions === 1) {
        throw new Error('private database URL SQL key response dump');
      }
      return { status: 'success' as const };
    };
    const queue = f.makeQueue(boss, run);
    await queue.start();
    try {
      await f.advance(13);
      await waitFor(async () => executions === 1, 'Failure fixture did not execute');
      const [failed] = await boss.findJobs(COLLECTION_QUEUE);
      await waitForState(boss, failed.id, 'failed');
      const [terminal] = await boss.findJobs(COLLECTION_QUEUE, { id: failed.id });
      assert.equal(terminal.retryLimit, 0);
      assert.equal(terminal.retryCount, 0);
      assert.equal(JSON.stringify(terminal.output).includes('private database'), false);
      assert.equal(
        f.logs.some((line) => line.includes('private database')),
        false
      );
      await f.advance(13, 5);
      assert.equal(executions, 1);
      await boss.offWork(COLLECTION_QUEUE);
      await f.advance(14);
      // Simulate a process dying after a durable claim, before acknowledging completion.
      const [abandoned] = await boss.fetch(COLLECTION_QUEUE);
      assert.ok(abandoned);
      await f.advance(14, 31);
      await boss.supervise(COLLECTION_QUEUE);
      await waitForState(boss, abandoned.id, 'failed');
      assert.equal((await boss.findJobs(COLLECTION_QUEUE, { id: abandoned.id }))[0].retryCount, 0);
      await queue.stop();
      const restarted = f.makeBoss();
      const recovery = f.makeQueue(restarted, run);
      await recovery.start();
      await f.clock.tick(3000);
      assert.equal(executions, 1);
      await f.advance(15);
      await waitFor(
        async () => executions === 2,
        'Recovery did not wait for a distinct scheduled cycle'
      );
      assert.equal((await restarted.findJobs(COLLECTION_QUEUE)).length, 3);
      await recovery.stop();
    } finally {
      await queue.stop();
    }
  }
);

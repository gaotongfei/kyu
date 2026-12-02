import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { PgBoss, TestClock } from 'pg-boss';
import { hasPendingCompanySyncs, setCompanyEnabled } from '../companies/repository';
import { connectDatabase } from '../db/core';
import {
  collectionEmployers,
  collectionJobs,
  collectionProviderCooldowns,
  collectionRequestBudget,
  collectionSearches,
} from '../db/schema';
import { ProviderHttp } from './http';
import { COLLECTION_QUEUE, createCollectionQueue } from './queue';
import { runCollection } from './run';
import { PostgresCollectionStore } from './store';
import type { CollectionTrigger, RunReport, SavedSearch } from './types';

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
  const makeQueue = (
    boss: PgBoss,
    run: (trigger: CollectionTrigger) => Promise<Pick<RunReport, 'status'>>,
    hasPendingSyncs: () => Promise<boolean> = async () => false
  ) => createCollectionQueue({ boss, run, hasPendingSyncs, log: (message) => logs.push(message) });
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
  'one active pg-boss delivery globally; pending hourly work takes priority without replacing a wake',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_schedule_test');
    const first = f.makeBoss();
    const second = f.makeBoss();
    const executions: CollectionTrigger[] = [];
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const pending = new Promise<void>((done) => {
      release = done;
    });
    const run = async (trigger: CollectionTrigger) => {
      executions.push(trigger);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await pending;
      active -= 1;
      return { status: 'partial' as const };
    };
    const one = f.makeQueue(first, run);
    const two = f.makeQueue(second, run);
    try {
      const legacy = 'kyu-collection';
      await first.start();
      await first.createQueue(legacy, { policy: 'exclusive' });
      await first.schedule(legacy, '0 * * * *');
      const legacyJob = await first.send(legacy, null);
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
      assert.equal((await first.getQueue(COLLECTION_QUEUE))?.policy, 'singleton');
      assert.equal((await first.getSchedules(legacy)).length, 0);
      assert.deepEqual(
        (await first.findJobs(legacy)).map((job) => job.id),
        [legacyJob]
      );
      assert.equal((await first.findJobs(COLLECTION_QUEUE)).length, 0);
      assert.equal(executions.length, 0);
      const wake = { name: COLLECTION_QUEUE, options: { singletonKey: 'collection' } };
      await first.upsert(wake);
      await f.clock.tick(3000);
      await waitFor(async () => executions.length === 1, 'Enable wake did not execute');
      const [job] = await first.findJobs(COLLECTION_QUEUE);
      assert.equal(job.state, 'active');
      assert.equal(job.data, null);
      assert.equal(job.retryLimit, 0);
      await Promise.all([first.upsert(wake), second.upsert(wake)]);
      assert.equal((await second.findJobs(COLLECTION_QUEUE, { queued: true })).length, 1);
      await f.advance(13);
      const waiting = await second.findJobs(COLLECTION_QUEUE, { queued: true });
      assert.equal(waiting.length, 2); // the hourly slot survived the active and waiting wakes
      await second.upsert(wake);
      const refreshed = await second.findJobs(COLLECTION_QUEUE, { queued: true });
      assert.deepEqual(
        refreshed.map(({ data, priority }) => ({ data, priority })),
        waiting.map(({ data, priority }) => ({ data, priority }))
      );
      assert.deepEqual([...executions], ['enable']);
      release();
      await waitForState(first, job.id, 'completed');
      await f.clock.tick(8000);
      await waitFor(async () => executions.length === 3, 'Waiting deliveries did not drain');
      assert.deepEqual([...executions], ['enable', 'hourly', 'enable']);
      assert.equal(maxActive, 1);
      assert.deepEqual((await first.findJobs(COLLECTION_QUEUE, { id: job.id }))[0].output, {
        status: 'partial',
      });
      await one.stop();
      await two.stop();
      const restarted = f.makeBoss();
      const later = f.makeQueue(restarted, async (trigger) => {
        executions.push(trigger);
        return { status: 'success' };
      });
      await later.start();
      assert.equal((await restarted.getSchedules(COLLECTION_QUEUE)).length, 1);
      assert.equal((await restarted.findJobs(COLLECTION_QUEUE)).length, 3);
      assert.equal(executions.length, 3);
      await f.advance(14);
      await waitFor(
        async () => executions.length === 4,
        'Distinct next-hour cycle did not execute'
      );
      assert.equal(executions[3], 'hourly');
      assert.equal((await restarted.findJobs(COLLECTION_QUEUE)).length, 4);
      await later.stop();
    } finally {
      release();
      await one.stop();
      await two.stop();
    }
  }
);

test(
  'an enable wake leaves requests unclaimed when a waiting hourly delivery is row-locked',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_priority_lock_test');
    const boss = f.makeBoss();
    const executions: CollectionTrigger[] = [];
    const queue = f.makeQueue(boss, async (trigger) => {
      executions.push(trigger);
      return { status: 'success' };
    });
    try {
      await queue.start();
      await boss.pauseQueue(COLLECTION_QUEUE);
      const wake = await boss.upsert({
        name: COLLECTION_QUEUE,
        options: { singletonKey: 'collection' },
      });
      await f.advance(13);
      const [hourly] = await boss.findJobs(COLLECTION_QUEUE, {
        queued: true,
        data: { trigger: 'hourly' },
      });
      assert.ok(hourly);
      await connection.client.begin(async (tx) => {
        // pg-boss's wake upsert can lock this same row while a worker fetch skips locked jobs.
        await tx`select id from pgboss_priority_lock_test.job where name = ${COLLECTION_QUEUE} and id = ${hourly.id} for update`;
        await boss.resumeQueue(COLLECTION_QUEUE);
        await f.clock.tick(5000);
        await waitForState(boss, wake.jobs[0], 'completed');
        const [skipped] = await boss.findJobs(COLLECTION_QUEUE, { id: wake.jobs[0] });
        assert.deepEqual(skipped.output, { status: 'skipped' });
        assert.equal(executions.length, 0);
      });
      await f.clock.tick(5000);
      await waitForState(boss, hourly.id, 'completed');
      assert.deepEqual([...executions], ['hourly']);
    } finally {
      await queue.stop();
    }
  }
);

test(
  'enable wakes and hourly runs retain unfiltered jobs and still honor pending scope, permission and cooldowns',
  { timeout: 30_000 },
  async () => {
    const f = fixture('pgboss_selection_test');
    await connection.db.update(collectionEmployers).set({ enabled: false, syncRequestedAt: null });
    await connection.db.delete(collectionSearches);
    await connection.db.delete(collectionRequestBudget);
    await connection.db
      .update(collectionEmployers)
      .set({ enabled: true })
      .where(eq(collectionEmployers.source, 'ashby:linear'));
    const search: SavedSearch = {
      id: 'queue-fixture',
      name: 'Queue fixture',
      enabled: false,
      titlePhrases: ['software engineer'],
      countries: [],
      locationPhrases: [],
      allowUnknownLocation: false,
      workArrangements: [],
      allowUnknownWorkArrangement: false,
    };
    const requests: string[] = [];
    const reports: RunReport[] = [];
    const boss = f.makeBoss();
    const queue = f.makeQueue(
      boss,
      async (trigger) => {
        const report = await runCollection(
          new PostgresCollectionStore(connection.db, connection.client),
          {
            trigger,
            now: () => new Date(f.clock.now()),
            http: new ProviderHttp({
              sleep: async () => {},
              fetch: async (url) => {
                requests.push(String(url));
                return new Response(
                  JSON.stringify({
                    apiVersion: '1',
                    jobs: [{ id: 'fixture-marketing', title: 'Marketing Manager', isListed: true }],
                  })
                );
              },
            }),
          }
        );
        reports.push(report);
        return report;
      },
      () => hasPendingCompanySyncs(connection.db)
    );
    const source = 'ashby:ashby';
    const enable = (enabled: boolean) => setCompanyEnabled(connection.db, source, enabled);
    const waitForWake = () =>
      waitFor(
        async () => (await boss.findJobs(COLLECTION_QUEUE, { queued: true })).length === 1,
        'Durable pending request did not queue a wake'
      );
    const finish = async (count: number) => {
      await f.clock.tick(5000);
      await waitFor(async () => reports.length === count, 'Collection delivery did not finish');
      return reports[count - 1];
    };
    try {
      await enable(true); // Persist the request before the worker starts.
      await queue.start();
      await waitForWake();
      const noFilters = await finish(1);
      assert.equal(noFilters.trigger, 'enable');
      assert.equal(noFilters.status, 'success');
      assert.deepEqual(
        noFilters.sources.map(({ source, retained }) => ({ source, retained })),
        [{ source, retained: 1 }]
      );
      assert.equal(await hasPendingCompanySyncs(connection.db), false);
      assert.equal(requests.length, 1);
      const [retained] = await connection.db.select().from(collectionJobs);
      assert.equal(retained.title, 'Marketing Manager');
      assert.deepEqual(retained.matchedSearchIds, []);
      const firstBudget = await connection.db.select().from(collectionRequestBudget);

      await connection.db.insert(collectionSearches).values({ id: search.id, config: search });
      await boss.pauseQueue(COLLECTION_QUEUE);
      await enable(false);
      await enable(true);
      await waitForWake();
      await enable(false);
      await boss.resumeQueue(COLLECTION_QUEUE);
      const disabled = await finish(2);
      assert.equal(disabled.status, 'skipped');
      assert.equal(disabled.sources.length, 0);
      assert.equal(requests.length, 1);

      await connection.db.insert(collectionProviderCooldowns).values({
        provider: 'ashby',
        blockedUntil: new Date(f.clock.now() + 30_000),
      });
      await enable(true);
      await waitForWake();
      const cooled = await finish(3);
      assert.equal(cooled.sources[0].status, 'skipped');
      assert.match(cooled.sources[0].message ?? '', /cooldown active/);
      assert.deepEqual(await connection.db.select().from(collectionRequestBudget), firstBudget);
      assert.equal(await hasPendingCompanySyncs(connection.db), false);
      assert.equal(requests.length, 1);

      await f.advance(13);
      const hourly = await finish(4);
      assert.equal(hourly.trigger, 'hourly');
      assert.equal(hourly.status, 'success');
      assert.deepEqual(
        hourly.sources.map((entry) => entry.source),
        ['ashby:linear', source]
      );
      assert.deepEqual(
        hourly.sources.map((entry) => entry.retained),
        [1, 1]
      );
      assert.equal(requests.length, 3);
      const [hourlyBudget] = await connection.db.select().from(collectionRequestBudget);

      await boss.pauseQueue(COLLECTION_QUEUE);
      await enable(false);
      await enable(true);
      await waitForWake();
      await enable(true);
      await enable(false);
      await enable(true);
      await boss.resumeQueue(COLLECTION_QUEUE);
      const targeted = await finish(5);
      assert.equal(targeted.trigger, 'enable');
      assert.equal(targeted.status, 'success');
      assert.deepEqual(
        targeted.sources.map((entry) => entry.source),
        [source]
      );
      assert.deepEqual(requests.slice(3), [
        'https://api.ashbyhq.com/posting-api/job-board/ashby?includeCompensation=true',
      ]);
      assert.equal(await hasPendingCompanySyncs(connection.db), false);
      const [budget] = await connection.db.select().from(collectionRequestBudget);
      const sameHour = budget.hourStartedAt.getTime() === hourlyBudget.hourStartedAt.getTime();
      assert.equal(budget.attempts, sameHour ? hourlyBudget.attempts + 1 : 1);
      assert.equal(budget.enableAttempts, sameHour ? hourlyBudget.enableAttempts + 1 : 1);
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

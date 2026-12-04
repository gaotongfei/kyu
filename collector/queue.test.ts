/** @jest-environment node */
import { EventEmitter } from 'node:events';
import type { Job, Queue, ScheduleOptions, StopOptions, UpdateRequest, WorkOptions } from 'pg-boss';
import {
  COLLECTION_CRON,
  COLLECTION_EXPIRATION_SECONDS,
  COLLECTION_QUEUE,
  COLLECTION_STOP_TIMEOUT_MS,
  createCollectionQueue,
  type CollectionBoss,
} from './queue';
import type { CollectionTrigger, RunReport } from './types';
import { startCollectionWorker } from './worker';

type Handler = (jobs: Job<object | null>[]) => Promise<Pick<RunReport, 'status'>>;

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

class FakeBoss extends EventEmitter implements CollectionBoss {
  handler?: Handler;
  policy: Queue['policy'] = 'singleton';
  start = jest.fn(async () => {});
  createQueue = jest.fn(async () => {});
  getQueue = jest.fn(async () => ({ policy: this.policy }));
  updateQueue = jest.fn(async () => {});
  schedule = jest.fn(
    async (_name: string, _cron: string, _data: object, _options: ScheduleOptions) => {}
  );
  unschedule = jest.fn(async (_name: string) => {});
  work = jest.fn(async (_name: string, _options: WorkOptions, handler: Handler) => {
    this.handler = handler;
    return 'worker-fixture';
  });
  upsert = jest.fn(async (_request: UpdateRequest) => {});
  findJobs = jest.fn<Promise<object[]>, []>(async () => []);
  stop = jest.fn(async (_options: StopOptions) => {});
}

function job(data: object | null = { trigger: 'hourly' }): Job<object | null> {
  return {
    id: 'job-fixture',
    name: COLLECTION_QUEUE,
    data,
    retryCount: 0,
    expireInSeconds: COLLECTION_EXPIRATION_SECONDS,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

function fixture(status: RunReport['status'] = 'success') {
  const boss = new FakeBoss();
  const run = jest.fn(async (_trigger: CollectionTrigger) => ({ status }));
  const log = jest.fn();
  const hasPendingSyncs = jest.fn(async () => false);
  const options = { boss, run, log, hasPendingSyncs };
  return { ...options, queue: createCollectionQueue(options) };
}

describe('automatic collection queue', () => {
  test('keeps one prioritized hourly UTC schedule, with one active collection and no retries', async () => {
    const { boss, run, queue } = fixture();
    await queue.start();
    expect(COLLECTION_CRON).toBe('0 * * * *');
    expect(boss.createQueue).toHaveBeenCalledWith(COLLECTION_QUEUE, {
      policy: 'singleton',
      retryLimit: 0,
      expireInSeconds: 1800,
    });
    expect(boss.updateQueue).toHaveBeenCalledWith(COLLECTION_QUEUE, {
      retryLimit: 0,
      expireInSeconds: 1800,
    });
    expect(boss.schedule).toHaveBeenCalledTimes(1);
    expect(boss.schedule).toHaveBeenCalledWith(
      COLLECTION_QUEUE,
      '0 * * * *',
      { trigger: 'hourly' },
      {
        key: '',
        singletonKey: 'collection',
        priority: 1,
        tz: 'UTC',
        missed: 'skip',
        retryLimit: 0,
        expireInSeconds: 1800,
      }
    );
    expect(boss.unschedule).toHaveBeenCalledWith('kyu-collection');
    expect(boss.work).toHaveBeenCalledWith(
      COLLECTION_QUEUE,
      {
        batchSize: 1,
        localConcurrency: 1,
        pollingIntervalSeconds: 2,
      },
      expect.any(Function)
    );
    await jest.advanceTimersByTimeAsync(1);
    expect(boss.upsert).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await boss.handler!([job()]);
    expect(run).toHaveBeenCalledWith('hourly');
  });

  test('fails closed if an existing queue has a weaker immutable policy', async () => {
    const { boss, queue } = fixture();
    boss.policy = 'standard';
    await expect(queue.start()).rejects.toThrow('singleton policy');
    expect(boss.schedule).not.toHaveBeenCalled();
    expect(boss.work).not.toHaveBeenCalled();
  });

  test('only durable pending work queues a wake; dispatch failures can retry without leaking details', async () => {
    const { boss, queue, hasPendingSyncs, log, run } = fixture();
    hasPendingSyncs.mockResolvedValue(true);
    boss.upsert.mockRejectedValueOnce(new Error('private SQL dump'));
    await queue.start();
    await jest.advanceTimersByTimeAsync(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('will retry'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private SQL dump');
    await jest.advanceTimersByTimeAsync(2000);
    expect(boss.upsert).toHaveBeenCalledTimes(2);
    expect(boss.upsert).toHaveBeenLastCalledWith({
      name: COLLECTION_QUEUE,
      options: { singletonKey: 'collection' },
    });
    await boss.handler!([job(null)]);
    expect(run).toHaveBeenCalledWith('enable');
    await queue.stop();
    await jest.advanceTimersByTimeAsync(4000);
    expect(boss.upsert).toHaveBeenCalledTimes(2);
  });

  test('a wake skips claiming company requests when an hourly run is still queued', async () => {
    const { boss, queue, run } = fixture();
    await queue.start();
    boss.findJobs.mockResolvedValueOnce([{ id: 'waiting-hourly' }]);
    await expect(boss.handler!([job(null)])).resolves.toEqual({ status: 'skipped' });
    expect(run).not.toHaveBeenCalled();
    expect(boss.findJobs).toHaveBeenCalledWith(COLLECTION_QUEUE, {
      queued: true,
      data: { trigger: 'hourly' },
      limit: 1,
    });
    await expect(boss.handler!([job()])).resolves.toEqual({ status: 'success' });
    await expect(boss.handler!([job(null)])).resolves.toEqual({ status: 'success' });
    expect(run.mock.calls).toEqual([['hourly'], ['enable']]);
  });

  test('refuses concurrent handlers, oversized batches and aborted claims', async () => {
    const { boss, run, queue } = fixture();
    let release!: () => void;
    run.mockImplementationOnce(async () => {
      await new Promise<void>((done) => {
        release = done;
      });
      return { status: 'success' };
    });
    await queue.start();
    const first = boss.handler!([job()]);
    await expect(boss.handler!([job()])).rejects.toThrow('local execution ownership');
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await first;
    await expect(boss.handler!([job(), job()])).rejects.toThrow('local execution ownership');
    await expect(boss.handler!([])).rejects.toThrow('local execution ownership');
    await expect(boss.handler!([{ ...job(), signal: AbortSignal.abort() }])).rejects.toThrow();
    await boss.handler!([job()]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  test.each(['partial', 'failed', 'skipped'] as const)(
    'a logical %s result is terminal, not a queue retry',
    async (status) => {
      const { boss, queue } = fixture(status);
      await queue.start();
      await expect(boss.handler!([job()])).resolves.toEqual({ status });
      expect(boss.upsert).not.toHaveBeenCalled();
    }
  );

  test('never forwards diagnostic objects or raw runner errors to logs or job output', async () => {
    const secret = 'postgresql://user:password@database/private SELECT key provider-dump';
    const { boss, queue, log, run } = fixture();
    await queue.start();
    boss.emit('error', new Error(secret));
    boss.emit('warning', { message: secret, sql: secret, values: [secret] });
    run.mockRejectedValueOnce(new Error(secret));
    await expect(boss.handler!([job()])).rejects.toThrow('no automatic retry');
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    // The local guard resets even after failures, but nothing enqueues a replacement job.
    await expect(boss.handler!([job()])).resolves.toEqual({ status: 'success' });
    expect(boss.upsert).not.toHaveBeenCalled();
  });

  test('stop is idempotent, stops admission and requests bounded graceful pool closure', async () => {
    const { boss, queue, run } = fixture();
    await queue.start();
    const first = queue.stop();
    expect(queue.stop()).toBe(first);
    await first;
    expect(boss.stop).toHaveBeenCalledTimes(1);
    expect(boss.stop).toHaveBeenCalledWith({
      graceful: true,
      close: true,
      timeout: COLLECTION_STOP_TIMEOUT_MS,
    });
    await expect(boss.handler!([job()])).rejects.toThrow('local execution ownership');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('collection worker resource ownership', () => {
  test('missing DATABASE_URL allows setup without creating resources', async () => {
    const resources = jest.fn();
    const log = jest.fn();
    await expect(startCollectionWorker({ resources, log })).resolves.toBeNull();
    expect(resources).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('DATABASE_URL is not set'));
  });

  test('does not run on startup and closes the collection client after boss shutdown', async () => {
    const { boss, run, log, hasPendingSyncs } = fixture();
    const close = jest.fn(async () => {
      expect(boss.stop).toHaveBeenCalledTimes(1);
    });
    const worker = await startCollectionWorker({
      databaseUrl: 'fixture-only',
      log,
      resources: async () => ({ boss, run, close, hasPendingSyncs }),
    });
    expect(run).not.toHaveBeenCalled();
    await worker!.stop();
    await worker!.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('closes both resources on startup failure without leaking its cause', async () => {
    const { boss, run, log, hasPendingSyncs } = fixture();
    boss.start.mockRejectedValueOnce(new Error('private connection SQL/key'));
    const close = jest.fn(async () => {});
    await expect(
      startCollectionWorker({
        databaseUrl: 'fixture-only',
        log,
        resources: async () => ({ boss, run, close, hasPendingSyncs }),
      })
    ).rejects.toThrow('check database configuration and migrations');
    expect(boss.stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SQL/key');
  });

  test('still closes the collection client if queue shutdown fails', async () => {
    const { boss, run, log, hasPendingSyncs } = fixture();
    const close = jest.fn(async () => {});
    const worker = await startCollectionWorker({
      databaseUrl: 'fixture-only',
      log,
      resources: async () => ({ boss, run, close, hasPendingSyncs }),
    });
    boss.stop.mockRejectedValueOnce(new Error('fixture queue shutdown error'));
    await expect(worker!.stop()).rejects.toThrow('fixture queue shutdown error');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

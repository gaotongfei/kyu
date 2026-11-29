/** @jest-environment node */
import { EventEmitter } from 'node:events';
import type { Job, Queue, ScheduleOptions, StopOptions, WorkOptions } from 'pg-boss';
import {
  COLLECTION_CRON,
  COLLECTION_EXPIRATION_SECONDS,
  COLLECTION_QUEUE,
  COLLECTION_STOP_TIMEOUT_MS,
  createCollectionQueue,
  type CollectionBoss,
} from './queue';
import type { RunReport } from './types';
import { startCollectionWorker } from './worker';

type Handler = (jobs: Job[]) => Promise<Pick<RunReport, 'status'>>;
class FakeBoss extends EventEmitter implements CollectionBoss {
  handler?: Handler;
  policy: Queue['policy'] = 'exclusive';
  start = jest.fn(async () => {});
  createQueue = jest.fn(async () => {});
  getQueue = jest.fn(async () => ({ policy: this.policy }));
  updateQueue = jest.fn(async () => {});
  schedule = jest.fn(
    async (_name: string, _cron: string, _data: null, _options: ScheduleOptions) => {}
  );
  work = jest.fn(async (_name: string, _options: WorkOptions, handler: Handler) => {
    this.handler = handler;
    return 'worker-fixture';
  });
  send = jest.fn();
  stop = jest.fn(async (_options: StopOptions) => {});
}

function job(): Job {
  return {
    id: 'job-fixture',
    name: COLLECTION_QUEUE,
    data: {},
    retryCount: 0,
    expireInSeconds: COLLECTION_EXPIRATION_SECONDS,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

function fixture(status: RunReport['status'] = 'success') {
  const boss = new FakeBoss();
  const run = jest.fn(async () => ({ status }));
  const log = jest.fn();
  return { boss, run, log, queue: createCollectionQueue({ boss, run, log }) };
}

describe('automatic collection queue', () => {
  test('uses one hourly UTC schedule, globally exclusive policy, no retries or startup send', async () => {
    const { boss, run, queue } = fixture();
    await queue.start();
    expect(COLLECTION_CRON).toBe('0 * * * *');
    expect(boss.createQueue).toHaveBeenCalledWith(COLLECTION_QUEUE, {
      policy: 'exclusive',
      retryLimit: 0,
      expireInSeconds: 1800,
    });
    expect(boss.updateQueue).toHaveBeenCalledWith(COLLECTION_QUEUE, {
      retryLimit: 0,
      expireInSeconds: 1800,
    });
    expect(boss.schedule).toHaveBeenCalledTimes(1);
    expect(boss.schedule).toHaveBeenCalledWith(COLLECTION_QUEUE, '0 * * * *', null, {
      key: '',
      tz: 'UTC',
      missed: 'skip',
      retryLimit: 0,
      expireInSeconds: 1800,
    });
    expect(boss.work).toHaveBeenCalledWith(
      COLLECTION_QUEUE,
      {
        batchSize: 1,
        localConcurrency: 1,
        pollingIntervalSeconds: 2,
      },
      expect.any(Function)
    );
    expect(boss.send).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await boss.handler!([job()]);
    expect(run).toHaveBeenCalledWith();
  });

  test('fails closed if an existing queue has a weaker immutable policy', async () => {
    const { boss, queue } = fixture();
    boss.policy = 'singleton'; // unlimited queued jobs is not the approved contract
    await expect(queue.start()).rejects.toThrow('exclusive policy');
    expect(boss.schedule).not.toHaveBeenCalled();
    expect(boss.work).not.toHaveBeenCalled();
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
      expect(boss.send).not.toHaveBeenCalled();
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
    expect(boss.send).not.toHaveBeenCalled();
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
    const { boss, run, log } = fixture();
    const close = jest.fn(async () => {
      expect(boss.stop).toHaveBeenCalledTimes(1);
    });
    const worker = await startCollectionWorker({
      databaseUrl: 'fixture-only',
      log,
      resources: async () => ({ boss, run, close }),
    });
    expect(run).not.toHaveBeenCalled();
    await worker!.stop();
    await worker!.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('closes both resources on startup failure without leaking its cause', async () => {
    const { boss, run, log } = fixture();
    boss.start.mockRejectedValueOnce(new Error('private connection SQL/key'));
    const close = jest.fn(async () => {});
    await expect(
      startCollectionWorker({
        databaseUrl: 'fixture-only',
        log,
        resources: async () => ({ boss, run, close }),
      })
    ).rejects.toThrow('check database configuration and migrations');
    expect(boss.stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SQL/key');
  });

  test('still closes the collection client if queue shutdown fails', async () => {
    const { boss, run, log } = fixture();
    const close = jest.fn(async () => {});
    const worker = await startCollectionWorker({
      databaseUrl: 'fixture-only',
      log,
      resources: async () => ({ boss, run, close }),
    });
    boss.stop.mockRejectedValueOnce(new Error('fixture queue shutdown error'));
    await expect(worker!.stop()).rejects.toThrow('fixture queue shutdown error');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

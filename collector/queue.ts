import type {
  FindJobsOptions,
  Job,
  Queue,
  QueueOptions,
  ScheduleOptions,
  StopOptions,
  UpdateQueueOptions,
  UpdateRequest,
  WorkOptions,
} from 'pg-boss';
import type { CollectionTrigger, RunReport } from './types';

const LEGACY_COLLECTION_QUEUE = 'kyu-collection';
export const COLLECTION_QUEUE = 'kyu-collection-v2';
export const COLLECTION_CRON = '0 * * * *';
export const COLLECTION_EXPIRATION_SECONDS = 1800;
export const COLLECTION_STOP_TIMEOUT_MS = 30_000;

const collectionKey = 'collection';
const hourlyJob = { trigger: 'hourly' } as const;
const dispatchIntervalMs = 2_000;
const jobOptions: QueueOptions = {
  retryLimit: 0,
  expireInSeconds: COLLECTION_EXPIRATION_SECONDS,
};

type CycleResult = Pick<RunReport, 'status'>;

/** Narrow injectable surface; all options come from the installed pg-boss API. */
export interface CollectionBoss {
  on(event: 'error' | 'warning', listener: (value: unknown) => void): unknown;
  start(): Promise<unknown>;
  createQueue(name: string, options: Omit<Queue, 'name'>): Promise<void>;
  getQueue(name: string): Promise<Pick<Queue, 'policy'> | null>;
  updateQueue(name: string, options: UpdateQueueOptions): Promise<void>;
  schedule(
    name: string,
    cron: string,
    data: typeof hourlyJob,
    options: ScheduleOptions
  ): Promise<void>;
  unschedule(name: string): Promise<void>;
  upsert(request: UpdateRequest): Promise<unknown>;
  findJobs(name: string, options: FindJobsOptions): Promise<unknown[]>;
  work(
    name: string,
    options: WorkOptions,
    handler: (jobs: Job<object | null>[]) => Promise<CycleResult>
  ): Promise<string>;
  stop(options: StopOptions): Promise<void>;
}

export function createCollectionQueue(options: {
  boss: CollectionBoss;
  run: (trigger: CollectionTrigger) => Promise<CycleResult>;
  hasPendingSyncs: () => Promise<boolean>;
  log: (event: string) => void;
}) {
  const { boss, run, hasPendingSyncs, log } = options;
  let active = false;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  let dispatchTimer: ReturnType<typeof setTimeout> | undefined;
  let dispatchPromise: Promise<void> | undefined;
  let dispatchFailed = false;

  function scheduleDispatch(delay: number) {
    dispatchTimer = setTimeout(() => {
      dispatchPromise = dispatch().finally(() => {
        if (!stopping) {
          scheduleDispatch(dispatchIntervalMs);
        }
      });
    }, delay);
    dispatchTimer.unref();
  }

  async function dispatch() {
    try {
      if ((await hasPendingSyncs()) && !stopping) {
        // A wake may reuse, but must never rewrite, a queued hourly job. See collector/SPEC.md.
        await boss.upsert({ name: COLLECTION_QUEUE, options: { singletonKey: collectionKey } });
      }
      dispatchFailed = false;
    } catch {
      if (!dispatchFailed && !stopping) {
        log('dispatch-error: pending company syncs could not be queued; will retry');
      }
      dispatchFailed = true;
    }
  }

  // Queue diagnostics and delivery policy: see collector/SPEC.md.
  boss.on('error', () => log('queue-error: check database availability and queue configuration'));
  boss.on('warning', () => log('queue-warning: check queue health'));

  return {
    async start(): Promise<void> {
      await boss.start();
      await boss.createQueue(COLLECTION_QUEUE, { policy: 'singleton', ...jobOptions });
      const queue = await boss.getQueue(COLLECTION_QUEUE);
      if (queue?.policy !== 'singleton') {
        throw new Error('Collection queue requires the singleton policy');
      }
      await boss.updateQueue(COLLECTION_QUEUE, jobOptions);
      await boss.schedule(COLLECTION_QUEUE, COLLECTION_CRON, hourlyJob, {
        ...jobOptions,
        key: '',
        singletonKey: collectionKey,
        priority: 1,
        tz: 'UTC',
        missed: 'skip',
      });
      await boss.unschedule(LEGACY_COLLECTION_QUEUE);
      await boss.work(
        COLLECTION_QUEUE,
        { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 2 },
        async (jobs) => {
          if (stopping || active || jobs.length !== 1 || jobs[0].signal.aborted) {
            throw new Error('Collection cycle could not acquire local execution ownership');
          }
          active = true;
          try {
            const { data } = jobs[0];
            if (data !== null && (!('trigger' in data) || data.trigger !== 'hourly')) {
              throw new Error('Invalid collection job');
            }
            if (
              data === null &&
              (await boss.findJobs(COLLECTION_QUEUE, { queued: true, data: hourlyJob, limit: 1 }))
                .length > 0
            ) {
              return { status: 'skipped' };
            }
            const report = await run(data === null ? 'enable' : 'hourly');
            log(`cycle-${report.status}`);
            return { status: report.status };
          } catch {
            log('cycle-error: collection outcome may be incomplete; no delivery retry');
            throw new Error('Collection cycle could not complete; no automatic retry');
          } finally {
            active = false;
          }
        }
      );
      scheduleDispatch(0);
      log('ready: hourly UTC collection scheduled');
    },
    stop(): Promise<void> {
      stopping = true;
      clearTimeout(dispatchTimer);
      stopPromise ??= Promise.all([
        boss.stop({ graceful: true, timeout: COLLECTION_STOP_TIMEOUT_MS, close: true }),
        dispatchPromise,
      ]).then(() => {});
      return stopPromise;
    },
  };
}

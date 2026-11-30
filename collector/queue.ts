import type {
  Job,
  Queue,
  QueueOptions,
  ScheduleOptions,
  StopOptions,
  UpdateQueueOptions,
  WorkOptions,
} from 'pg-boss';
import type { RunReport } from './types';

export const COLLECTION_QUEUE = 'kyu-collection';
export const COLLECTION_CRON = '0 * * * *';
export const COLLECTION_EXPIRATION_SECONDS = 1800;
export const COLLECTION_STOP_TIMEOUT_MS = 30_000;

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
  schedule(name: string, cron: string, data: null, options: ScheduleOptions): Promise<void>;
  work(
    name: string,
    options: WorkOptions,
    handler: (jobs: Job[]) => Promise<CycleResult>
  ): Promise<string>;
  stop(options: StopOptions): Promise<void>;
}

export function createCollectionQueue(options: {
  boss: CollectionBoss;
  run: () => Promise<CycleResult>;
  log: (event: string) => void;
}) {
  const { boss, run, log } = options;
  let active = false;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  // Queue diagnostics and delivery policy: see collector/SPEC.md.
  boss.on('error', () => log('queue-error: check database availability and queue configuration'));
  boss.on('warning', () => log('queue-warning: check queue health'));

  return {
    async start(): Promise<void> {
      await boss.start();
      await boss.createQueue(COLLECTION_QUEUE, { policy: 'exclusive', ...jobOptions });
      // Existing-queue policy: see collector/SPEC.md.
      const queue = await boss.getQueue(COLLECTION_QUEUE);
      if (queue?.policy !== 'exclusive') {
        throw new Error('Collection queue requires the exclusive policy');
      }
      await boss.updateQueue(COLLECTION_QUEUE, jobOptions);
      await boss.schedule(COLLECTION_QUEUE, COLLECTION_CRON, null, {
        ...jobOptions,
        key: '',
        tz: 'UTC',
        missed: 'skip',
      });
      await boss.work(
        COLLECTION_QUEUE,
        { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 2 },
        async (jobs) => {
          if (stopping || active || jobs.length !== 1 || jobs[0].signal.aborted) {
            throw new Error('Collection cycle could not acquire local execution ownership');
          }
          active = true;
          try {
            const report = await run();
            log(`cycle-${report.status}`);
            return { status: report.status };
          } catch {
            log('cycle-error: collection outcome may be incomplete; waiting for the next cycle');
            throw new Error('Collection cycle could not complete; no automatic retry');
          } finally {
            active = false;
          }
        }
      );
      log('ready: hourly UTC collection scheduled');
    },
    stop(): Promise<void> {
      stopping = true;
      stopPromise ??= boss.stop({
        graceful: true,
        timeout: COLLECTION_STOP_TIMEOUT_MS,
        close: true,
      });
      return stopPromise;
    },
  };
}

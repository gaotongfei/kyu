import { randomUUID } from 'node:crypto';
import { collectBoard } from './boards';
import { boardKey } from './config';
import { CollectionStopped, ProviderError, ProviderHttp } from './http';
import { COLLECTION_REQUEST_LIMIT } from './limits';
import type { CollectionStore } from './store-contract';
import type { CollectionTrigger, RunReport, SourceResult } from './types';

function failureMessage(error: unknown): string {
  return error instanceof ProviderError
    ? error.message
    : 'Source response or persistence could not be verified';
}

export async function runCollection(
  store: CollectionStore,
  options: {
    http?: ProviderHttp;
    now?: () => Date;
    maxBoardJobs?: number;
    trigger?: CollectionTrigger;
  } = {}
): Promise<RunReport> {
  if (
    options.maxBoardJobs !== undefined &&
    (!Number.isInteger(options.maxBoardJobs) ||
      options.maxBoardJobs < 1 ||
      options.maxBoardJobs > 2000)
  ) {
    throw new Error('Board-job limit must be between 1 and 2000');
  }
  const now = options.now ?? (() => new Date());
  const trigger = options.trigger ?? 'hourly';
  const http = (options.http ?? new ProviderHttp()).forBoards({
    paceFirst: true,
    onCooldown: (host, until) =>
      store.deferProvider(host === 'api.ashbyhq.com' ? 'ashby' : 'greenhouse', until),
  });
  const requests = { attempted: 0, limit: COLLECTION_REQUEST_LIMIT };
  const report: RunReport = {
    id: randomUUID(),
    startedAt: now().toISOString(),
    finishedAt: null,
    status: 'running',
    trigger,
    sources: [],
    requests,
    hirebase: {
      requestedBudget: 0,
      reserved: 0,
      returned: 0,
      uncertain: 0,
      providerRemaining: null,
      period: now().toISOString().slice(0, 7),
    },
  };
  const release = await store.acquireLock();
  let started = false;
  try {
    const sources = trigger === 'enable' ? await store.claimPendingSyncs() : undefined;
    if (sources?.length === 0) {
      report.status = 'skipped';
      report.finishedAt = now().toISOString();
      return report;
    }
    const config = await store.loadConfig(sources);
    await store.startRun(report, config);
    started = true;
    const boards = config.boards.filter((board) => board.enabled);
    if (!boards.length || !config.searches.some((search) => search.enabled)) {
      report.status = 'skipped';
      report.message = !boards.length ? 'No enabled companies' : 'No enabled role/location filters';
    } else {
      if (trigger === 'hourly') {
        report.removedOutOfScope = await store.prune(config.searches);
      }
      for (const board of boards) {
        const source = boardKey(board);
        let outcome: SourceResult;
        try {
          const guarded = http.guarded(async () => {
            await store.assertLock();
            const availableAt = await store.providerAvailableAt(board.provider);
            if (availableAt && availableAt.getTime() > now().getTime()) {
              throw new CollectionStopped('Provider cooldown active; collection requests skipped');
            }
            const reservation = await store.reserveBoardAttempt(source, now(), trigger);
            if (reservation === 'disabled') {
              throw new CollectionStopped(
                'Company disabled or retired; remaining requests skipped'
              );
            }
            if (reservation === 'limited') {
              throw new CollectionStopped('Hourly request allowance reached; requests skipped');
            }
          });
          const result = await collectBoard(board, guarded, {
            maxJobs: options.maxBoardJobs,
            concurrency: 1,
          });
          const stillEnabled = await store.isBoardEnabled(source);
          const requestedComplete = result.complete && stillEnabled;
          const persisted = await store.persistSource(result.jobs, {
            source,
            complete: requestedComplete,
            searches: config.searches,
            observedAt: now(),
          });
          const complete = persisted.complete;
          outcome = {
            source,
            provider: board.provider,
            status: complete ? 'success' : 'partial',
            fetched: result.fetched,
            ...persisted,
            message:
              !stillEnabled || (requestedComplete && !complete)
                ? 'Company disabled or retired during refresh; completeness not established'
                : result.message,
          };
          await store.noteBoard(
            board,
            {
              status: outcome.status as 'success' | 'partial',
              message: outcome.message,
              verified: true,
              successful: complete,
            },
            now()
          );
        } catch (error) {
          outcome = {
            source,
            provider: board.provider,
            status: error instanceof CollectionStopped ? 'skipped' : 'failed',
            complete: false,
            fetched: 0,
            retained: 0,
            deactivated: 0,
            message: failureMessage(error),
          };
          await store.noteBoard(
            board,
            {
              status: outcome.status === 'skipped' ? 'partial' : 'failed',
              message: outcome.message,
              verified: false,
              successful: false,
            },
            now()
          );
        }
        report.sources.push(outcome);
        requests.attempted = http.requestCount;
        await store.saveReport(report);
      }
      const incomplete = report.sources.some((source) => source.status !== 'success');
      const hasSuccess = report.sources.some((source) => source.status === 'success');
      report.status = incomplete ? (hasSuccess ? 'partial' : 'failed') : 'success';
    }
    report.finishedAt = now().toISOString();
    await store.saveReport(report);
    return report;
  } catch (error) {
    if (started) {
      report.status = 'failed';
      requests.attempted = http.requestCount;
      report.finishedAt = now().toISOString();
      await store.saveReport(report);
    }
    throw error;
  } finally {
    await release();
  }
}

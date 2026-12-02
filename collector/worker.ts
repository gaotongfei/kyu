import { loadEnvConfig } from '@next/env';
import { createCollectionQueue, type CollectionBoss } from './queue';
import type { CollectionTrigger, RunReport } from './types';

// The supervisor treats only this exit code as an intentionally unavailable worker.
const DATABASE_UNAVAILABLE_EXIT_CODE = 78;
const SHUTDOWN_DEADLINE_MS = 40_000;

interface WorkerResources {
  boss: CollectionBoss;
  run: (trigger: CollectionTrigger) => Promise<Pick<RunReport, 'status'>>;
  hasPendingSyncs: () => Promise<boolean>;
  close: () => Promise<void>;
}

async function createResources(databaseUrl: string): Promise<WorkerResources> {
  const [
    { PgBoss },
    { connectDatabase },
    { hasPendingCompanySyncs },
    { runCollection },
    { PostgresCollectionStore },
  ] = await Promise.all([
    import('pg-boss'),
    import('../db/core'),
    import('../companies/repository'),
    import('./run'),
    import('./store'),
  ]);
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: 'pgboss',
    application_name: 'kyu-collection-worker',
    connectionTimeoutMillis: 10_000,
    // Queue diagnostic persistence: see collector/SPEC.md.
    persistWarnings: false,
    openTelemetry: { enabled: false },
  });
  const { db, client } = connectDatabase(databaseUrl);
  return {
    boss,
    run: (trigger) => runCollection(new PostgresCollectionStore(db, client), { trigger }),
    hasPendingSyncs: () => hasPendingCompanySyncs(db),
    close: () => client.end({ timeout: 5 }),
  };
}

const operatorLog = (event: string) => process.stderr.write(`[collection] ${event}\n`);

/** No environment loading, connections or queue execution until explicitly started. */
export async function startCollectionWorker(options: {
  databaseUrl?: string;
  log?: (event: string) => void;
  resources?: (databaseUrl: string) => Promise<WorkerResources>;
}) {
  const log = options.log ?? operatorLog;
  if (!options.databaseUrl) {
    log('unavailable: DATABASE_URL is not set; web setup remains available, collection is paused');
    return null;
  }
  const resources = await (options.resources ?? createResources)(options.databaseUrl);
  const queue = createCollectionQueue({ ...resources, log });
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    stopPromise ??= (async () => {
      try {
        await queue.stop();
      } finally {
        await resources.close();
      }
    })();
    return stopPromise;
  };
  try {
    await queue.start();
    return { stop };
  } catch {
    try {
      await stop();
    } catch {
      log('shutdown-error: collection connections could not close cleanly');
    }
    throw new Error(
      'Collection worker could not start; check database configuration and migrations'
    );
  }
}

async function main(): Promise<void> {
  // Executable/environment lifecycle: see ARCHITECTURE.md and collector/SPEC.md.
  loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production', {
    info: () => {},
    error: () =>
      operatorLog('environment-error: check local environment file permissions and syntax'),
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) {
      return;
    }
    stopping = true;
    const deadline = setTimeout(() => {
      operatorLog('shutdown-timeout: interrupted work will not be automatically replayed');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    try {
      const worker = await startup;
      await worker?.stop();
    } catch {
      operatorLog('worker-error: check database configuration, migrations and queue health');
      process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
      // Interrupted-cycle shutdown/recovery: see collector/SPEC.md.
      process.exit(process.exitCode ?? 0);
    }
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  const startup = startCollectionWorker({ databaseUrl: process.env.DATABASE_URL });
  try {
    const worker = await startup;
    if (!worker) {
      process.removeListener('SIGTERM', shutdown);
      process.removeListener('SIGINT', shutdown);
      process.exitCode = DATABASE_UNAVAILABLE_EXIT_CODE;
    }
  } catch {
    await shutdown();
  }
}

// Executable/import boundary: see ARCHITECTURE.md.
if (typeof require !== 'undefined' && require.main === module) {
  main().catch(() => {
    operatorLog('worker-error: check database configuration, migrations and queue health');
    process.exitCode = 1;
  });
}

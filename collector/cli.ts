import { loadEnvConfig } from '@next/env';
import { connectDatabase } from '../db/core';
import { OperatorError, parseCollectorArgs } from './arguments';
import { PostgresCollectionStore } from './store';

async function main(): Promise<void> {
  const command = parseCollectorArgs(process.argv.slice(2));
  if (command.command === 'help') {
    process.stdout.write(`Collection runs automatically on an hourly pg-boss schedule.
  yarn collect:purge --source ashby:example --job-id ID --confirm delete

Purge deletes one source record and suppresses future ingestion. No provider request is made.
`);
    return;
  }
  loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');
  if (!process.env.DATABASE_URL) {
    throw new OperatorError(
      'DATABASE_URL is not set. Configure it locally and apply the migrations.'
    );
  }
  const { db, client } = connectDatabase(process.env.DATABASE_URL);
  try {
    const store = new PostgresCollectionStore(db, client);
    const release = await store.acquireLock();
    try {
      await store.purge(command.source, command.sourceJobId);
      process.stdout.write(
        `${JSON.stringify({ status: 'deleted', source: command.source, sourceJobId: command.sourceJobId })}\n`
      );
    } finally {
      await release();
    }
  } finally {
    await client.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ status: 'failed', message: error instanceof OperatorError ? error.message : 'Purge could not complete. Check database configuration, migrations, and whether collection holds the lock.' })}\n`
  );
  process.exitCode = 1;
});

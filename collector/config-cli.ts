import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSeedConfig, parseConfig } from './config';
import { downloadCandidates, mergeCandidates } from './directory';
import { directorySeedSql } from './seed';

async function main(): Promise<void> {
  const [command = 'validate', ...selected] = process.argv.slice(2);
  if (command === 'validate' && !selected.length) {
    const config = loadSeedConfig();
    process.stdout.write(
      `${JSON.stringify({
        valid: true,
        candidates: config.boards.length,
        savedFilters: config.searches.length,
        purpose: 'migration seed only',
      })}\n`
    );
    return;
  }
  if (command === 'seed-sql' && !selected.length) {
    process.stdout.write(`${directorySeedSql(loadSeedConfig())}\n`);
    return;
  }
  if (command !== 'import' || !selected.length) {
    throw new Error(
      'Usage: yarn collect:config validate | seed-sql | import provider:slug [provider:slug ...]'
    );
  }
  const root = process.cwd();
  const employersPath = join(root, 'collector', 'employers.json');
  const searchesJson = readFileSync(join(root, 'collector', 'searches.json'), 'utf8');
  const existing = parseConfig(readFileSync(employersPath, 'utf8'), searchesJson);
  const imported = await downloadCandidates(selected);
  const boards = mergeCandidates(existing.boards, imported);
  const output = `${JSON.stringify(boards, null, 2)}\n`;
  parseConfig(output, searchesJson);
  const temporaryPath = `${employersPath}.tmp`;
  writeFileSync(temporaryPath, output, { flag: 'wx' });
  renameSync(temporaryPath, employersPath);
  process.stdout.write(
    `${JSON.stringify({ added: boards.length - existing.boards.length, enabled: false })}\n`
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Configuration command failed'}\n`
  );
  process.exitCode = 1;
});

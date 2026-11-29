import { jobId } from './normalize';

export class OperatorError extends Error {}

export type CollectorCommand =
  | { command: 'help' }
  | { command: 'purge'; source: string; sourceJobId: string };

export function parseCollectorArgs(args: string[]): CollectorCommand {
  if (
    !args.length ||
    (args.length === 1 && ['--help', '-h'].includes(args[0])) ||
    (args.length === 2 && args[0] === 'purge' && ['--help', '-h'].includes(args[1]))
  ) {
    return { command: 'help' };
  }
  if (args[0] !== 'purge') {
    throw new OperatorError(
      'Job collection runs automatically. The CLI supports purge only; Hirebase searches are paused.'
    );
  }
  const tokens = args.slice(1);
  const flags = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i];
    const value = tokens[i + 1];
    if (!key.startsWith('--') || flags.has(key) || value === undefined || value.startsWith('--')) {
      throw new OperatorError(
        'Expected distinct --option value pairs. Run yarn collect:purge --help.'
      );
    }
    flags.set(key, value);
  }
  if (
    flags.size !== 3 ||
    flags.get('--confirm') !== 'delete' ||
    !flags.has('--source') ||
    !flags.has('--job-id')
  ) {
    throw new OperatorError('Purge requires --source, --job-id and --confirm delete.');
  }
  const source = flags.get('--source')!;
  if (!/^(hirebase|(?:ashby|greenhouse):[A-Za-z0-9][A-Za-z0-9_-]{0,79})$/.test(source)) {
    throw new OperatorError('Invalid purge source identity.');
  }
  let sourceJobId: string;
  try {
    sourceJobId = jobId(flags.get('--job-id'));
  } catch {
    throw new OperatorError('Invalid purge job identifier.');
  }
  return { command: 'purge', source, sourceJobId };
}

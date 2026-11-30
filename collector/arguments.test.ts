/** @jest-environment node */
import { parseCollectorArgs } from './arguments';

test('help describes the automatic collector rather than offering manual collection', () => {
  for (const args of [[], ['--help'], ['purge', '--help']]) {
    expect(parseCollectorArgs(args)).toEqual({ command: 'help' });
  }
});

test.each(['0', '2', 'available', '500'])('rejects legacy manual collection: %s', (budget) => {
  expect(() => parseCollectorArgs(['--hirebase-budget', budget])).toThrow('automatically');
});

test.each([
  ['--max-board-jobs', '5'],
  ['purge', '--source', 'hirebase', '--job-id', 'x'],
  ['purge', '--source', 'https://evil.test', '--job-id', 'x', '--confirm', 'delete'],
  ['purge', '--source', 'hirebase', '--job-id', '../x', '--confirm', 'delete'],
  ['purge', '--source', 'hirebase', '--source', 'hirebase', '--job-id', 'x', '--confirm', 'delete'],
  ['purge', '--source', 'hirebase', '--job-id', 'x', '--confirm', 'delete', '--unknown', 'x'],
  ['purge', '--source', 'hirebase', '--job-id', 'x', '--confirm'],
])('rejects unsafe, ambiguous or unconfirmed arguments: %j', (...args) => {
  expect(() => parseCollectorArgs(args)).toThrow();
});

test('purges only an explicitly confirmed source identity, including historical Hirebase data', () => {
  for (const source of ['ashby:example', 'hirebase']) {
    expect(
      parseCollectorArgs(['purge', '--source', source, '--job-id', 'job-1', '--confirm', 'delete'])
    ).toEqual({ command: 'purge', source, sourceJobId: 'job-1' });
  }
});

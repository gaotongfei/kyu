/** @jest-environment node */
jest.mock('server-only', () => ({}));
jest.mock('../db', () => ({ getDb: jest.fn(() => ({ fixture: true })) }));
jest.mock('./repository', () => ({ listCompanies: jest.fn(), setCompanyEnabled: jest.fn() }));

import { getDb } from '../db';
import { CompanyError, type CompanyPage } from './model';
import { listCompanies, setCompanyEnabled } from './repository';
import { loadCompanies, updateCompanyEnabled } from './server';

const originalDatabaseUrl = process.env.DATABASE_URL;
const fixture: CompanyPage = {
  companies: [
    {
      company: 'Fixture company',
      source: 'ashby:fixture-company',
      provider: 'ashby',
      enabled: false,
    },
  ],
  total: 1,
  enabledCount: 0,
  page: 1,
  pageCount: 1,
  query: 'Fixture',
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DATABASE_URL = 'postgresql://fixture.invalid/unused';
});
afterEach(() => {
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test('configuration is checked before obtaining a lazy database for reads or writes', async () => {
  delete process.env.DATABASE_URL;
  await expect(loadCompanies()).resolves.toEqual({ kind: 'unavailable', reason: 'configuration' });
  await expect(updateCompanyEnabled('ashby:fixture-company', true)).resolves.toEqual({
    ok: false,
    error: 'Database is not configured. Set DATABASE_URL and retry.',
  });
  expect(getDb).not.toHaveBeenCalled();
  expect(listCompanies).not.toHaveBeenCalled();
  expect(setCompanyEnabled).not.toHaveBeenCalled();
});

test('reads only the shared database directory with the requested query and page', async () => {
  jest.mocked(listCompanies).mockResolvedValue(fixture);
  await expect(loadCompanies('Fixture', 2)).resolves.toEqual({ kind: 'ready', value: fixture });
  expect(listCompanies).toHaveBeenCalledWith({ fixture: true }, 'Fixture', 2);
  expect(setCompanyEnabled).not.toHaveBeenCalled();
});

test.each([true, false])('persists the explicit desired enabled value %s', async (enabled) => {
  jest.mocked(setCompanyEnabled).mockResolvedValue(undefined);
  await expect(updateCompanyEnabled('ashby:fixture-company', enabled)).resolves.toEqual({
    ok: true,
  });
  expect(setCompanyEnabled).toHaveBeenCalledWith(
    { fixture: true },
    'ashby:fixture-company',
    enabled
  );
  expect(listCompanies).not.toHaveBeenCalled();
});

test('database read failures never expose SQL or credentials', async () => {
  jest.mocked(listCompanies).mockRejectedValue(new Error('SELECT secret; password=never-expose'));
  await expect(loadCompanies()).resolves.toEqual({ kind: 'unavailable', reason: 'database' });
});

test('database initialization failure has the same safe unavailable and mutation contracts', async () => {
  jest.mocked(getDb).mockImplementationOnce(() => {
    throw new Error('postgresql://secret-password');
  });
  await expect(loadCompanies()).resolves.toEqual({ kind: 'unavailable', reason: 'database' });
  jest.mocked(getDb).mockImplementationOnce(() => {
    throw new Error('postgresql://secret-password');
  });
  await expect(updateCompanyEnabled('ashby:fixture-company', true)).resolves.toEqual({
    ok: false,
    error: 'Could not save. Check the database connection and retry.',
  });
});

test('mutation failures provide recovery without echoing driver or repository messages', async () => {
  jest
    .mocked(setCompanyEnabled)
    .mockRejectedValue(new Error('SELECT secret; password=never-expose'));
  await expect(updateCompanyEnabled('ashby:fixture-company', true)).resolves.toEqual({
    ok: false,
    error: 'Could not save. Check the database connection and retry.',
  });
  jest.mocked(setCompanyEnabled).mockRejectedValue(new CompanyError('private validation detail'));
  await expect(updateCompanyEnabled('ashby:retired-fixture', true)).resolves.toEqual({
    ok: false,
    error: 'Company is unavailable. Refresh the directory and retry.',
  });
});

test.each([
  [null, true],
  ['ashby:fixture-company', 'false'],
  ['ashby:fixture-company', null],
])(
  'rejects nonserializable/invalid primitive changes before database access',
  async (source, enabled) => {
    await expect(updateCompanyEnabled(source as string, enabled as boolean)).resolves.toMatchObject(
      {
        ok: false,
        error: expect.stringContaining('Refresh the directory'),
      }
    );
    expect(getDb).not.toHaveBeenCalled();
    expect(setCompanyEnabled).not.toHaveBeenCalled();
  }
);

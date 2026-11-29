/** @jest-environment node */
jest.mock('../../companies/server', () => ({ loadCompanies: jest.fn() }));
jest.mock('../../components/CompanyDirectory/CompanyDirectory', () => ({
  CompanyDirectory: jest.fn(),
}));

import { loadCompanies } from '../../companies/server';
import { CompanyDirectory } from '../../components/CompanyDirectory/CompanyDirectory';
import CompaniesPage, { dynamic } from './page';

beforeEach(() => jest.clearAllMocks());

test('companies are loaded dynamically with bounded unambiguous GET inputs', async () => {
  const result = { kind: 'unavailable' as const, reason: 'database' as const };
  jest.mocked(loadCompanies).mockResolvedValue(result);
  const element = await CompaniesPage({
    searchParams: Promise.resolve({ q: ' Fixture ', page: '2' }),
  });
  expect(dynamic).toBe('force-dynamic');
  expect(loadCompanies).toHaveBeenCalledWith('Fixture', 2);
  expect(element.type).toBe(CompanyDirectory);
  expect(element.props).toEqual({ result, query: 'Fixture' });
});

test('duplicate parameters are not forwarded to the database boundary', async () => {
  jest.mocked(loadCompanies).mockResolvedValue({ kind: 'unavailable', reason: 'configuration' });
  await CompaniesPage({ searchParams: Promise.resolve({ q: ['one', 'two'], page: ['1', '2'] }) });
  expect(loadCompanies).toHaveBeenCalledWith('', 1);
});

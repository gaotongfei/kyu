import { companyHref, companySearch } from './search';

test('bounds and normalizes company search while preserving literal wildcard characters', () => {
  expect(companySearch({ q: '  Fixture %_\\ board\u0000\n ', page: '2' })).toEqual({
    query: 'Fixture %_\\ board',
    page: 2,
  });
  expect(companySearch({ q: 'x'.repeat(500), page: '99999' })).toEqual({
    query: 'x'.repeat(120),
    page: 10000,
  });
});

test('does not accept duplicate query/page values', () => {
  expect(companySearch({ q: ['one', 'two'], page: ['2', '3'] })).toEqual({ query: '', page: 1 });
  expect(companySearch({ q: ['one'], page: ['2'] })).toEqual({ query: '', page: 1 });
});

test.each([undefined, '', '0', '-1', '1.5', 'NaN', '1e2', '100000', ' 2', '2 '])(
  'uses the first page for invalid page %s',
  (page) => expect(companySearch({ page }).page).toBe(1)
);

test('GET links preserve literal company/board searches without double encoding or wildcard interpretation', () => {
  expect(companyHref()).toBe('/companies');
  expect(companyHref('Fixture & %_\\', 2)).toBe('/companies?q=Fixture+%26+%25_%5C&page=2');
  expect(companyHref('Fixture', 1)).toBe('/companies?q=Fixture');
});

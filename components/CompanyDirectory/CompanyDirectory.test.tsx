jest.mock('../../app/companies/actions', () => ({ setCompanyEnabled: jest.fn() }));

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { setCompanyEnabled } from '../../app/companies/actions';
import Loading from '../../app/companies/loading';
import type { CompanyPage, CompanyResult } from '../../companies/model';
import type { CompanyMutationResult } from '../../companies/server';
import { CompanyDirectory } from './CompanyDirectory';

// Explicit fixtures only; no providers, real directory seeds or database connections.
function fixturePage(overrides: Partial<CompanyPage> = {}): CompanyPage {
  return {
    companies: [
      { source: 'ashby:fixture-one', company: 'Fixture One', provider: 'ashby', enabled: true },
      {
        source: 'greenhouse:fixture-two',
        company: 'Fixture Two',
        provider: 'greenhouse',
        enabled: false,
      },
    ],
    total: 2,
    enabledCount: 1,
    page: 1,
    pageCount: 1,
    query: '',
    ...overrides,
  };
}

function showPage(overrides: Partial<CompanyPage> = {}) {
  const result: CompanyResult = { kind: 'ready', value: fixturePage(overrides) };
  return render(<CompanyDirectory result={result} />);
}

function switchFor(company: 'One' | 'Two') {
  return screen.getByRole('switch', { name: new RegExp(`Collection for Fixture ${company}`) });
}

function deferred() {
  let resolve!: (value: CompanyMutationResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<CompanyMutationResult>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => jest.resetAllMocks());

test('renders enabled and disabled rows, global count, provider/source identity and shared navigation', () => {
  showPage({ enabledCount: 9 });
  expect(screen.getByRole('heading', { name: 'Companies', level: 1 })).toBeInTheDocument();
  const nav = screen.getByRole('navigation', { name: 'Main navigation' });
  expect(within(nav).getByRole('link', { name: 'Companies' })).toHaveAttribute(
    'aria-current',
    'page'
  );
  expect(within(nav).getByRole('link', { name: 'Discover' })).toHaveAttribute('href', '/jobs');
  expect(within(nav).getByRole('link', { name: 'Resumes' })).toHaveAttribute('href', '/resumes');
  expect(screen.getByText('9 enabled · 2 companies')).toBeInTheDocument();
  expect(switchFor('One')).toHaveAttribute('aria-checked', 'true');
  expect(switchFor('Two')).toHaveAttribute('aria-checked', 'false');
  expect(screen.getByText('Enabled')).toBeInTheDocument();
  expect(screen.getByText('Disabled')).toBeInTheDocument();
  expect(screen.getByText('ashby:fixture-one')).toBeInTheDocument();
  expect(screen.getByText('greenhouse:fixture-two')).toBeInTheDocument();
  expect(screen.getByText('Ashby')).toBeInTheDocument();
  expect(screen.getByText('Greenhouse')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /collect|filter/i })).not.toBeInTheDocument();
  expect(setCompanyEnabled).not.toHaveBeenCalled();
});

test.each([
  ['One', 'ashby:fixture-one', false, 0],
  ['Two', 'greenhouse:fixture-two', true, 2],
] as const)(
  'persists an explicit target for %s and only changes confirmed state after success',
  async (name, source, target, count) => {
    const request = deferred();
    jest.mocked(setCompanyEnabled).mockReturnValue(request.promise);
    showPage();
    const control = switchFor(name);
    control.focus();
    fireEvent.click(control);
    expect(setCompanyEnabled).toHaveBeenCalledWith(source, target);
    expect(control).toHaveAttribute('aria-checked', String(!target));
    expect(control).toHaveAttribute('aria-disabled', 'true');
    expect(control).toHaveAttribute('aria-busy', 'true');
    expect(control).toHaveFocus();
    expect(
      screen.getByRole('status', { name: `Saving Fixture ${name}` }).querySelector('svg')
    ).not.toBeNull();
    expect(screen.getByText('1 enabled · 2 companies')).toBeInTheDocument();
    fireEvent.click(control);
    expect(setCompanyEnabled).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve({ ok: true }));
    expect(control).toHaveAttribute('aria-checked', String(target));
    expect(control).toHaveAttribute('aria-disabled', 'false');
    expect(control).toHaveFocus();
    expect(
      screen.queryByRole('status', { name: `Saving Fixture ${name}` })
    ).not.toBeInTheDocument();
    expect(screen.getByText(`${count} enabled · 2 companies`)).toBeInTheDocument();
  }
);

test('a failure retains confirmed state and retries the same explicit target without a stale inversion', async () => {
  jest.mocked(setCompanyEnabled).mockResolvedValueOnce({
    ok: false,
    error: 'Could not save. Check the database connection and retry.',
  });
  showPage();
  fireEvent.click(switchFor('One'));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Check the database connection and retry.'
  );
  expect(switchFor('One')).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByText('1 enabled · 2 companies')).toBeInTheDocument();
  expect(switchFor('One')).toHaveAccessibleDescription(
    'Could not save. Check the database connection and retry.'
  );
  const retry = deferred();
  jest.mocked(setCompanyEnabled).mockReturnValueOnce(retry.promise);
  const retryButton = screen.getByRole('button', { name: 'Retry saving Fixture One' });
  retryButton.focus();
  fireEvent.click(retryButton);
  expect(setCompanyEnabled).toHaveBeenNthCalledWith(2, 'ashby:fixture-one', false);
  expect(switchFor('One')).toHaveFocus();
  expect(switchFor('One')).toHaveAttribute('aria-checked', 'true');
  await act(async () => retry.resolve({ ok: true }));
  expect(switchFor('One')).toHaveAttribute('aria-checked', 'false');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText('0 enabled · 2 companies')).toBeInTheDocument();
});

test('transport failures retain the disabled state and never echo exception details', async () => {
  jest
    .mocked(setCompanyEnabled)
    .mockRejectedValueOnce(new Error('secret internal transport detail'));
  showPage();
  fireEvent.click(switchFor('Two'));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not save. Check your connection and retry.'
  );
  expect(screen.queryByText(/secret internal/)).not.toBeInTheDocument();
  expect(switchFor('Two')).toHaveAttribute('aria-checked', 'false');
  expect(screen.getByText('1 enabled · 2 companies')).toBeInTheDocument();
});

test('independent row saves preserve both confirmed choices and the global count', async () => {
  const first = deferred();
  const second = deferred();
  jest
    .mocked(setCompanyEnabled)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  showPage();
  fireEvent.click(switchFor('One'));
  fireEvent.click(switchFor('Two'));
  await act(async () => second.resolve({ ok: true }));
  expect(screen.getByText('2 enabled · 2 companies')).toBeInTheDocument();
  await act(async () => first.resolve({ ok: true }));
  expect(switchFor('One')).toHaveAttribute('aria-checked', 'false');
  expect(switchFor('Two')).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByText('1 enabled · 2 companies')).toBeInTheDocument();
});

test('uses native bounded GET company/board search, starts searches on page one, and preserves literals in pagination', () => {
  showPage({ query: 'Fixture & %_', page: 2, pageCount: 3, total: 102 });
  const form = screen.getByRole('form', { name: 'Search companies' });
  expect(form).toHaveAttribute('method', 'get');
  expect(form).toHaveAttribute('action', '/companies');
  const query = screen.getByRole('searchbox', { name: 'Company or board' });
  expect(query).toHaveValue('Fixture & %_');
  expect(query).toHaveAttribute('maxlength', '120');
  expect(form.querySelector('[name="page"]')).toBeNull();
  expect(screen.getByRole('button', { name: 'Search' })).toHaveAttribute('type', 'submit');
  expect(screen.getByRole('link', { name: 'Reset search' })).toHaveAttribute('href', '/companies');
  expect(screen.getByRole('link', { name: 'Previous page' })).toHaveAttribute(
    'href',
    '/companies?q=Fixture+%26+%25_'
  );
  expect(screen.getByRole('link', { name: 'Next page' })).toHaveAttribute(
    'href',
    '/companies?q=Fixture+%26+%25_&page=3'
  );
  expect(screen.getByText('51–52 of 102')).toBeInTheDocument();
  expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
});

test('shows exactly the supplied 50-row page with no unavailable boundary links', () => {
  const companies: CompanyPage['companies'] = Array.from({ length: 50 }, (_, index) => ({
    company: `Fixture ${index}`,
    source: `ashby:fixture-${index}`,
    provider: 'ashby',
    enabled: false,
  }));
  showPage({ companies, total: 51, pageCount: 2, enabledCount: 0 });
  expect(screen.getAllByRole('switch')).toHaveLength(50);
  expect(screen.getByText('1–50 of 51')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Previous page' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Next page' })).toHaveAttribute(
    'href',
    '/companies?page=2'
  );
});

test('last page has only a previous page link', () => {
  showPage({ page: 2, pageCount: 2, total: 52 });
  expect(screen.getByRole('link', { name: 'Previous page' })).toHaveAttribute('href', '/companies');
  expect(screen.queryByRole('link', { name: 'Next page' })).not.toBeInTheDocument();
});

test('distinguishes an empty directory from an empty literal search with appropriate recovery', () => {
  const view = showPage({ companies: [], total: 0, enabledCount: 0 });
  expect(screen.getByRole('heading', { name: 'No companies yet.' })).toBeInTheDocument();
  expect(screen.getByText(/Apply the company directory migration/)).toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  view.rerender(
    <CompanyDirectory
      result={{ kind: 'ready', value: fixturePage({ companies: [], total: 0, query: '%_' }) }}
    />
  );
  expect(screen.getByRole('heading', { name: 'No companies match.' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Clear search' })).toHaveAttribute('href', '/companies');
  expect(screen.queryByText(/Apply the company directory migration/)).not.toBeInTheDocument();
});

test.each([
  ['configuration', 'Database not configured', /Set DATABASE_URL/],
  ['database', 'Companies unavailable', /Check the database connection/],
] as const)(
  'distinguishes %s unavailability without fabricated rows or counts',
  (reason, heading, guidance) => {
    render(<CompanyDirectory result={{ kind: 'unavailable', reason }} query="Fixture" />);
    expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(guidance);
    expect(screen.getByRole('link', { name: 'Retry' })).toHaveAttribute(
      'href',
      '/companies?q=Fixture'
    );
    expect(screen.getByRole('link', { name: 'Companies' })).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ enabled/)).not.toBeInTheDocument();
  }
);

test('loading retains navigation and provides an honest accessible status without invented rows', () => {
  render(<Loading />);
  expect(
    screen.getByRole('status', { name: 'Loading companies' }).querySelector('svg')
  ).not.toBeNull();
  expect(screen.getByRole('link', { name: 'Companies' })).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
});

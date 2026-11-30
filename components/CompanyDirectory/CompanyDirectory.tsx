'use client';

import { useId, useRef, useState } from 'react';
import { setCompanyEnabled } from '../../app/companies/actions';
import { companyHref } from '../../app/companies/search';
import type { CompanyPage, CompanyResult, CompanySummary } from '../../companies/model';
import { SiteHeader } from '../SiteHeader/SiteHeader';
import classes from './CompanyDirectory.module.css';

const PAGE_SIZE = 50;
const providerNames = { ashby: 'Ashby', greenhouse: 'Greenhouse' };

function CompanyRow({
  company,
  onSaved,
}: {
  company: CompanySummary;
  onSaved: (source: string, enabled: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ message: string; target: boolean } | null>(null);
  const saving = useRef(false);
  const switchRef = useRef<HTMLButtonElement>(null);
  const errorId = useId();

  async function save(target: boolean) {
    if (saving.current) {
      return;
    }
    saving.current = true;
    setPending(true);
    setFailure(null);
    try {
      const result = await setCompanyEnabled(company.source, target);
      if (result.ok) {
        onSaved(company.source, target);
      } else {
        setFailure({ message: result.error, target });
      }
    } catch {
      setFailure({ message: 'Could not save. Check your connection and retry.', target });
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  return (
    <li className={classes.row}>
      <div className={classes.identity}>
        <h2>{company.company}</h2>
        <div className={classes.source}>{company.source}</div>
      </div>
      <div className={classes.provider}>{providerNames[company.provider]}</div>
      <div className={classes.control}>
        {pending && (
          <span role="status" aria-label={`Saving ${company.company}`}>
            <svg
              className={classes.spinner}
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M21 12a9 9 0 1 1-9-9" />
            </svg>
          </span>
        )}
        <button
          type="button"
          role="switch"
          ref={switchRef}
          className={classes.switch}
          aria-label={`Collection for ${company.company} (${company.source})`}
          aria-checked={company.enabled}
          aria-disabled={pending}
          aria-busy={pending}
          aria-describedby={failure ? errorId : undefined}
          onClick={() => save(!company.enabled)}
        >
          <span className={classes.track} aria-hidden="true" />
          <span className={classes.state} aria-hidden="true">
            {company.enabled ? 'Enabled' : 'Disabled'}
          </span>
        </button>
      </div>
      {failure && (
        <div className={classes.rowError}>
          <p role="alert" id={errorId}>
            {failure.message}
          </p>
          <button
            className={classes.button}
            type="button"
            aria-label={`Retry saving ${company.company}`}
            onClick={() => {
              switchRef.current?.focus();
              void save(failure.target);
            }}
          >
            Retry
          </button>
        </div>
      )}
    </li>
  );
}

function ReadyDirectory({ page }: { page: CompanyPage }) {
  const [companies, setCompanies] = useState(page.companies);
  const [enabledCount, setEnabledCount] = useState(page.enabledCount);

  function saved(source: string, enabled: boolean) {
    const previous = companies.find((company) => company.source === source);
    if (!previous || previous.enabled === enabled) {
      return;
    }
    setCompanies((current) =>
      current.map((company) => (company.source === source ? { ...company, enabled } : company))
    );
    setEnabledCount((current) => current + (enabled ? 1 : -1));
  }

  return (
    <>
      <div className={classes.toolbar}>
        <SearchForm query={page.query} />
        <div className={classes.count} role="status" aria-live="polite" aria-atomic="true">
          {enabledCount} enabled · {page.total} {page.total === 1 ? 'company' : 'companies'}
        </div>
      </div>
      {companies.length ? (
        <ul className={classes.list} aria-label="Companies">
          {companies.map((company) => (
            <CompanyRow key={company.source} company={company} onSaved={saved} />
          ))}
        </ul>
      ) : (
        <section className={classes.empty}>
          <h2>{page.query ? 'No companies match.' : 'No companies yet.'}</h2>
          {page.query ? (
            <a href="/companies">Clear search</a>
          ) : (
            <p>
              Apply the company directory migration, then <a href="/companies">refresh</a>.
            </p>
          )}
        </section>
      )}
      <footer className={classes.footer}>
        <span>
          {page.total ? (page.page - 1) * PAGE_SIZE + 1 : 0}–
          {Math.min((page.page - 1) * PAGE_SIZE + companies.length, page.total)} of {page.total}
        </span>
        {page.pageCount > 1 && (
          <nav aria-label="Company pages" className={classes.pagination}>
            {page.page > 1 ? (
              <a href={companyHref(page.query, page.page - 1)}>Previous page</a>
            ) : (
              <span aria-disabled="true">Previous page</span>
            )}
            <span>
              Page {page.page} of {page.pageCount}
            </span>
            {page.page < page.pageCount ? (
              <a href={companyHref(page.query, page.page + 1)}>Next page</a>
            ) : (
              <span aria-disabled="true">Next page</span>
            )}
          </nav>
        )}
      </footer>
    </>
  );
}

function SearchForm({ query }: { query: string }) {
  return (
    <form method="get" action="/companies" aria-label="Search companies" className={classes.search}>
      <label className={classes.srOnly} htmlFor="company-query">
        Company or board
      </label>
      <input
        id="company-query"
        name="q"
        type="search"
        placeholder="Company or board"
        defaultValue={query}
        maxLength={120}
      />
      <button className={classes.button} type="submit">
        Search
      </button>
      {query && <a href="/companies">Reset search</a>}
    </form>
  );
}

export function CompanyDirectory({
  result,
  query = '',
}: {
  result: CompanyResult;
  query?: string;
}) {
  return (
    <div className={classes.directory}>
      <div className={classes.frame}>
        <SiteHeader activePage="companies" />
        <main className={classes.main}>
          <h1>Companies</h1>
          {result.kind === 'ready' ? (
            <ReadyDirectory key={JSON.stringify(result.value)} page={result.value} />
          ) : (
            <>
              <SearchForm query={query} />
              <section role="alert" className={classes.unavailable}>
                <h2>
                  {result.reason === 'configuration'
                    ? 'Database not configured'
                    : 'Companies unavailable'}
                </h2>
                <p>
                  {result.reason === 'configuration'
                    ? 'Set DATABASE_URL and apply database migrations, then retry.'
                    : 'Check the database connection and migrations, then retry.'}
                </p>
                <a href={companyHref(query)}>Retry</a>
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

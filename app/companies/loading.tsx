import { SiteHeader } from '../../components/SiteHeader/SiteHeader';
import classes from '../../components/CompanyDirectory/CompanyDirectory.module.css';

export default function Loading() {
  return (
    <div className={classes.directory}>
      <div className={classes.frame}>
        <SiteHeader activePage="companies" />
        <main className={classes.main}>
          <h1>Companies</h1>
          <span role="status" aria-label="Loading companies">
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
        </main>
      </div>
    </div>
  );
}

import 'server-only';
import { CompanyError, type CompanyResult } from './model';
import { listCompanies, setCompanyEnabled } from './repository';

export type CompanyMutationResult = { ok: true } | { ok: false; error: string };

export async function loadCompanies(query = '', page = 1): Promise<CompanyResult> {
  if (!process.env.DATABASE_URL) {
    return { kind: 'unavailable', reason: 'configuration' };
  }
  try {
    const { getDb } = await import('../db');
    return { kind: 'ready', value: await listCompanies(getDb(), query, page) };
  } catch {
    return { kind: 'unavailable', reason: 'database' };
  }
}

export async function updateCompanyEnabled(
  source: string,
  enabled: boolean
): Promise<CompanyMutationResult> {
  if (typeof source !== 'string' || typeof enabled !== 'boolean') {
    return { ok: false, error: 'Invalid company change. Refresh the directory and retry.' };
  }
  if (!process.env.DATABASE_URL) {
    return { ok: false, error: 'Database is not configured. Set DATABASE_URL and retry.' };
  }
  try {
    const { getDb } = await import('../db');
    await setCompanyEnabled(getDb(), source, enabled);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof CompanyError
          ? 'Company is unavailable. Refresh the directory and retry.'
          : 'Could not save. Check the database connection and retry.',
    };
  }
}

import type { BoardProvider } from '../collector/types';

export interface CompanySummary {
  source: string;
  company: string;
  provider: BoardProvider;
  enabled: boolean;
}

export interface CompanyPage {
  companies: CompanySummary[];
  total: number;
  enabledCount: number;
  page: number;
  pageCount: number;
  query: string;
}

export type CompanyResult =
  | { kind: 'ready'; value: CompanyPage }
  | { kind: 'unavailable'; reason: 'configuration' | 'database' };

export class CompanyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompanyError';
  }
}

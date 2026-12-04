import type { UsageLedger } from './hirebase';
import type {
  Board,
  BoardProvider,
  CollectedJob,
  CollectionConfig,
  CollectionTrigger,
  RunReport,
  SavedSearch,
} from './types';

export interface CollectionStore {
  acquireLock(): Promise<() => Promise<void>>;
  assertLock(): Promise<void>;
  claimPendingSyncs(): Promise<string[]>;
  loadConfig(sources?: string[]): Promise<CollectionConfig>;
  isBoardEnabled(source: string): Promise<boolean>;
  reserveBoardAttempt(
    source: string,
    at: Date,
    trigger: CollectionTrigger
  ): Promise<'allowed' | 'disabled' | 'limited'>;
  providerAvailableAt(provider: BoardProvider): Promise<Date | null>;
  deferProvider(provider: BoardProvider, until: Date): Promise<void>;
  startRun(report: RunReport, config: CollectionConfig): Promise<void>;
  saveReport(report: RunReport): Promise<void>;
  prune(searches: SavedSearch[]): Promise<number>;
  persistSource(
    jobs: CollectedJob[],
    options: {
      source: string;
      complete: boolean;
      searches: SavedSearch[];
      observedAt: Date;
    }
  ): Promise<{ retained: number; deactivated: number; complete: boolean }>;
  noteBoard(
    board: Board,
    outcome: {
      status: 'success' | 'partial' | 'failed';
      message: string | null;
      verified: boolean;
      successful: boolean;
    },
    observedAt: Date
  ): Promise<void>;
  ledger(account: string, period: string, runId: string): Promise<UsageLedger>;
  purge(source: string, sourceJobId: string): Promise<void>;
}

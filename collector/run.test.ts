/** @jest-environment node */
import { loadSeedConfig } from './config';
import { ProviderHttp } from './http';
import { runCollection } from './run';
import type { CollectionStore } from './store-contract';
import type { CollectionConfig, SavedSearch } from './types';

const search: SavedSearch = {
  id: 'software',
  name: 'Software',
  enabled: true,
  titlePhrases: ['software engineer'],
  countries: ['CA'],
  locationPhrases: [],
  allowUnknownLocation: false,
  workArrangements: [],
  allowUnknownWorkArrangement: false,
};
function fixtureConfig(): CollectionConfig {
  const config = loadSeedConfig();
  return {
    boards: [
      config.boards.find((board) => board.provider === 'ashby')!,
      config.boards.find((board) => board.provider === 'greenhouse')!,
    ].map((board) => ({ ...board, enabled: true })),
    searches: [{ ...search }],
  };
}
function fixtureStore(config = fixtureConfig()) {
  const release = jest.fn(async () => {});
  const store: jest.Mocked<CollectionStore> = {
    acquireLock: jest.fn(async () => release),
    assertLock: jest.fn(async () => {}),
    claimPendingSyncs: jest.fn(async () => []),
    loadConfig: jest.fn(async () => config),
    isBoardEnabled: jest.fn<
      ReturnType<CollectionStore['isBoardEnabled']>,
      Parameters<CollectionStore['isBoardEnabled']>
    >(async () => true),
    reserveBoardAttempt: jest.fn<
      ReturnType<CollectionStore['reserveBoardAttempt']>,
      Parameters<CollectionStore['reserveBoardAttempt']>
    >(async (source) => ((await store.isBoardEnabled(source)) ? 'allowed' : 'disabled')),
    providerAvailableAt: jest.fn<
      ReturnType<CollectionStore['providerAvailableAt']>,
      Parameters<CollectionStore['providerAvailableAt']>
    >(async () => null),
    deferProvider: jest.fn<
      ReturnType<CollectionStore['deferProvider']>,
      Parameters<CollectionStore['deferProvider']>
    >(async () => {}),
    startRun: jest.fn<
      ReturnType<CollectionStore['startRun']>,
      Parameters<CollectionStore['startRun']>
    >(async () => {}),
    saveReport: jest.fn<
      ReturnType<CollectionStore['saveReport']>,
      Parameters<CollectionStore['saveReport']>
    >(async () => {}),
    prune: jest.fn<ReturnType<CollectionStore['prune']>, Parameters<CollectionStore['prune']>>(
      async () => 0
    ),
    persistSource: jest.fn<
      ReturnType<CollectionStore['persistSource']>,
      Parameters<CollectionStore['persistSource']>
    >(async (jobs, options) => ({
      retained: jobs.length,
      deactivated: 0,
      complete: options.complete,
    })),

    noteBoard: jest.fn<
      ReturnType<CollectionStore['noteBoard']>,
      Parameters<CollectionStore['noteBoard']>
    >(async () => {}),
    ledger: jest.fn<ReturnType<CollectionStore['ledger']>, Parameters<CollectionStore['ledger']>>(
      async () => ({
        used: 0,
        reserve: jest.fn(async () => 'reservation'),
        settle: jest.fn(async () => {}),
      })
    ),
    purge: jest.fn<ReturnType<CollectionStore['purge']>, Parameters<CollectionStore['purge']>>(
      async () => {}
    ),
  };
  return { store, release, config };
}
function http(fetcher: typeof fetch, onSleep?: () => void) {
  let clock = 0;
  return new ProviderHttp({
    fetch: fetcher,
    sleep: async (ms) => {
      if (clock > 0) {
        onSleep?.();
      }
      clock += ms;
    },
    now: () => clock,
  });
}
const ashby = {
  apiVersion: '1',
  jobs: [
    {
      id: 'job-one',
      title: 'Software Engineer',
      descriptionPlain: 'Fixture text',
      location: 'Toronto, Canada',
      address: { postalAddress: { addressCountry: 'CAN' } },
      isListed: true,
    },
  ],
};
const greenhouse = {
  jobs: [1, 2].map((id) => ({
    id,
    title: 'Software Engineer',
    location: { name: 'Toronto, Canada' },
  })),
  meta: { total: 2 },
};

test('retains independent successes and reports failures without leaking secrets', async () => {
  const { store, release } = fixtureStore();
  const fetcher = jest.fn(async (url) => {
    if (String(url).includes('ashbyhq')) {
      return new Response(JSON.stringify(ashby));
    }
    throw new Error('provider error with a secret');
  });
  const report = await runCollection(store, { http: http(fetcher) });
  expect(report.status).toBe('partial');
  expect(report.sources.map((source) => source.status)).toEqual(['success', 'failed']);
  expect(report.requests).toEqual({ attempted: 4, limit: 50 });
  expect(store.persistSource).toHaveBeenCalledTimes(1);
  expect(store.noteBoard).toHaveBeenLastCalledWith(
    expect.any(Object),
    expect.objectContaining({ verified: false, successful: false }),
    expect.any(Date)
  );
  expect(JSON.stringify(report)).not.toContain('secret');
  expect(store.ledger).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

test.each(['no companies', 'all disabled'])(
  '%s is an explicit no-op without provider calls or catalog pruning',
  async (scenario) => {
    const { store, config, release } = fixtureStore();
    if (scenario === 'no companies') {
      config.boards = [];
    }
    if (scenario === 'all disabled') {
      config.boards.forEach((board) => {
        board.enabled = false;
      });
    }
    const fetcher = jest.fn();
    const report = await runCollection(store, { http: http(fetcher) });
    expect(report).toMatchObject({ status: 'skipped', sources: [], requests: { attempted: 0 } });
    expect(report.message).toContain('No enabled');
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.prune).not.toHaveBeenCalled();
    expect(store.persistSource).not.toHaveBeenCalled();
    expect(store.ledger).not.toHaveBeenCalled();
    expect(store.loadConfig).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalled();
  }
);

test.each(['hourly', 'enable'] as const)(
  '%s collection works without an enabled filter',
  async (trigger) => {
    const { store, config } = fixtureStore();
    config.searches = trigger === 'hourly' ? [] : [{ ...search, enabled: false }];
    config.boards = config.boards.slice(0, 1);
    store.claimPendingSyncs.mockResolvedValue(['ashby:ashby']);
    const fetcher = jest.fn(async () => new Response(JSON.stringify(ashby)));
    const report = await runCollection(store, { trigger, http: http(fetcher) });
    expect(report.status).toBe('success');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.persistSource).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ title: 'Software Engineer' })]),
      expect.objectContaining({ source: 'ashby:ashby', searches: config.searches })
    );
  }
);

test('enable delivery with nothing to claim avoids a misleading empty run report', async () => {
  const { store, release } = fixtureStore();
  const fetcher = jest.fn();
  const report = await runCollection(store, { trigger: 'enable', http: http(fetcher) });
  expect(report).toMatchObject({
    status: 'skipped',
    trigger: 'enable',
    requests: { attempted: 0 },
  });
  expect(store.claimPendingSyncs).toHaveBeenCalledTimes(1);
  expect(store.loadConfig).not.toHaveBeenCalled();
  expect(store.startRun).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

test('a denied shared allowance never calls the provider or prunes from an enable delivery', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(0, 1);
  store.claimPendingSyncs.mockResolvedValue(['ashby:ashby']);
  store.reserveBoardAttempt.mockResolvedValue('limited');
  const fetcher = jest.fn();
  const report = await runCollection(store, { trigger: 'enable', http: http(fetcher) });
  expect(store.loadConfig).toHaveBeenCalledWith(['ashby:ashby']);
  expect(store.reserveBoardAttempt).toHaveBeenCalledWith('ashby:ashby', expect.any(Date), 'enable');
  expect(store.prune).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(report.sources[0]).toMatchObject({ status: 'skipped', complete: false, deactivated: 0 });
});

test('only enabled companies receive requests; connected Hirebase credentials never trigger work', async () => {
  const { store, config } = fixtureStore();
  config.boards[1].enabled = false;
  const fetcher = jest.fn(
    async (_url: Parameters<typeof fetch>[0]) => new Response(JSON.stringify(ashby))
  );
  const previous = process.env.HIREBASE_API_KEY;
  process.env.HIREBASE_API_KEY = 'never-used';
  try {
    const report = await runCollection(store, { http: http(fetcher) });
    expect(report.status).toBe('success');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain('api.ashbyhq.com');
    expect(store.isBoardEnabled).toHaveBeenCalledWith('ashby:ashby');
    expect(store.isBoardEnabled).not.toHaveBeenCalledWith(expect.stringContaining('greenhouse'));
    expect(report.hirebase).toMatchObject({ requestedBudget: 0, returned: 0, reserved: 0 });
    expect(store.ledger).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) {
      delete process.env.HIREBASE_API_KEY;
    } else {
      process.env.HIREBASE_API_KEY = previous;
    }
  }
});

test('database disablement overrides a previously loaded enabled snapshot', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(0, 1);
  store.isBoardEnabled.mockResolvedValue(false);
  const fetcher = jest.fn();
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).not.toHaveBeenCalled();
  expect(store.persistSource).not.toHaveBeenCalled();
  expect(report.sources[0]).toMatchObject({ status: 'skipped', complete: false });
});

test('rechecks permission after retry waits, preventing calls after disablement', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(0, 1);
  let enabled = true;
  store.isBoardEnabled.mockImplementation(async () => enabled);
  const fetcher = jest.fn(async () => new Response('{}', { status: 503 }));
  await runCollection(store, {
    http: http(fetcher, () => {
      enabled = false;
    }),
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(store.persistSource).not.toHaveBeenCalled();
});

test('disablement between list and pay detail prevents detail requests and cannot close jobs', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(1);
  let enabled = true;
  store.isBoardEnabled.mockImplementation(async () => enabled);
  const fetcher = jest.fn(async () => new Response(JSON.stringify(greenhouse)));
  const report = await runCollection(store, {
    http: http(fetcher, () => {
      enabled = false;
    }),
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(store.persistSource).toHaveBeenCalledWith(
    expect.arrayContaining([expect.objectContaining({ detailsComplete: false })]),
    expect.objectContaining({ source: expect.stringContaining('greenhouse:'), complete: false })
  );
  expect(report.sources[0]).toMatchObject({ status: 'partial', complete: false, deactivated: 0 });
});

test('disablement during an in-flight list also prevents closure', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(0, 1);
  let enabled = true;
  store.isBoardEnabled.mockImplementation(async () => enabled);
  const fetcher = jest.fn(async () => {
    enabled = false;
    return new Response(JSON.stringify(ashby));
  });
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(store.persistSource).toHaveBeenCalledWith(
    expect.any(Array),
    expect.objectContaining({ complete: false })
  );
  expect(report.sources[0].complete).toBe(false);
});

test('enforces the hard invocation cap and reports unattempted enabled sources', async () => {
  const { store, config } = fixtureStore();
  const template = config.boards[0];
  config.boards = Array.from({ length: 60 }, (_, i) => ({
    ...template,
    slug: `company-${i}`,
    boardUrl: `https://jobs.ashbyhq.com/company-${i}`,
  }));
  const fetcher = jest.fn(async () => new Response(JSON.stringify(ashby)));
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).toHaveBeenCalledTimes(50);
  expect(report.requests).toEqual({ attempted: 50, limit: 50 });
  expect(report.status).toBe('partial');
  expect(report.sources.slice(50)).toHaveLength(10);
  expect(
    report.sources.slice(50).every((source) => source.status === 'skipped' && !source.complete)
  ).toBe(true);
});

test('Greenhouse details consume the same cap; unverified details make the refresh partial', async () => {
  const { store, config } = fixtureStore();
  config.boards = config.boards.slice(1);
  const jobs = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, title: 'Software Engineer' }));
  const fetcher = jest.fn(async (url) => {
    if (String(url).includes('?content=true')) {
      return new Response(JSON.stringify({ jobs, meta: { total: jobs.length } }));
    }
    const id = Number(String(url).split('/').at(-1)!.split('?')[0]);
    return new Response(JSON.stringify({ id, pay_input_ranges: [] }));
  });
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).toHaveBeenCalledTimes(50);
  expect(report.requests?.attempted).toBe(50);
  expect(report.sources[0]).toMatchObject({ status: 'partial', complete: false });
  const [saved, scope] = store.persistSource.mock.calls[0];
  expect(scope.complete).toBe(false);
  expect(saved).toHaveLength(60);
  expect(saved.filter((job) => job.detailsComplete === false)).toHaveLength(11);
});

test('an unserviceable provider throttle blocks its other boards but not another provider', async () => {
  const { store, config } = fixtureStore();
  config.boards.splice(1, 0, {
    ...config.boards[0],
    slug: 'second',
    boardUrl: 'https://jobs.ashbyhq.com/second',
  });
  const fetcher = jest.fn(async (url) =>
    String(url).includes('ashbyhq')
      ? new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } })
      : new Response(JSON.stringify({ jobs: [], meta: { total: 0 } }))
  );
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(report.sources.map((source) => source.status)).toEqual(['failed', 'skipped', 'success']);
});

test('persisted cooldowns skip one provider without consuming attempts or stopping another', async () => {
  const { store } = fixtureStore();
  store.providerAvailableAt.mockImplementation(async (provider) =>
    provider === 'ashby' ? new Date(Date.now() + 3_600_000) : null
  );
  const fetcher = jest.fn(async (url) => {
    expect(String(url)).toContain('boards-api.greenhouse.io');
    return new Response(JSON.stringify({ jobs: [], meta: { total: 0 } }));
  });
  const report = await runCollection(store, { http: http(fetcher) });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(report.requests?.attempted).toBe(1);
  expect(report.sources.map((source) => source.status)).toEqual(['skipped', 'success']);
  expect(store.reserveBoardAttempt).not.toHaveBeenCalledWith(
    'ashby:ashby',
    expect.any(Date),
    'hourly'
  );
});

test('rejects invalid limits or overlapping collectors before side effects', async () => {
  const { store } = fixtureStore();
  await expect(runCollection(store, { maxBoardJobs: 2001 })).rejects.toThrow('limit');
  expect(store.acquireLock).not.toHaveBeenCalled();
  store.acquireLock.mockRejectedValue(new Error('Collector lock is busy'));
  await expect(runCollection(store)).rejects.toThrow('busy');
  expect(store.loadConfig).not.toHaveBeenCalled();
  expect(store.startRun).not.toHaveBeenCalled();
});

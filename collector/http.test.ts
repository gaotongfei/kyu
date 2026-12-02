/** @jest-environment node */
import { mapBounded, ProviderHttp } from './http';
import { COLLECTION_REQUEST_LIMIT } from './limits';

const url = 'https://api.hirebase.org/v2/jobs/search';
const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers });

test('rejects arbitrary hosts, credentials, ports and redirects', async () => {
  const fetcher = jest.fn();
  const http = new ProviderHttp({ fetch: fetcher });
  for (const target of [
    'http://api.hirebase.org/x',
    'https://evil.test',
    'https://api.hirebase.org:444/x',
    'https://key@api.hirebase.org/x',
  ]) {
    await expect(http.request(target)).rejects.toThrow('allowlisted');
  }
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValue(reply({}, 302));
  await expect(http.request(url)).rejects.toThrow('302');
  expect(fetcher).toHaveBeenCalledWith(
    url,
    expect.objectContaining({ redirect: 'error', cache: 'no-store' })
  );
});

test('retries safe requests and rate limits, respecting bounded Retry-After', async () => {
  const fetcher = jest
    .fn()
    .mockResolvedValueOnce(reply({}, 503))
    .mockResolvedValueOnce(reply({}, 429, { 'Retry-After': '1' }))
    .mockResolvedValue(reply({ jobs: [] }));
  const sleep = jest.fn().mockResolvedValue(undefined);
  const http = new ProviderHttp({ fetch: fetcher, sleep });
  await expect(http.request(url)).resolves.toMatchObject({ data: { jobs: [] } });
  expect(sleep.mock.calls).toEqual([[250], [1000]]);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('does not retry quota failures, long waits or ambiguous POSTs', async () => {
  for (const response of [
    reply({}, 429, { 'X-Billing-Code': 'limit_exceeded' }),
    reply({}, 429, { 'Retry-After': '3600' }),
    reply({}, 500),
  ]) {
    const fetcher = jest.fn().mockResolvedValue(response);
    await expect(
      new ProviderHttp({ fetch: fetcher }).request(url, { method: 'POST' })
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  const fetcher = jest.fn().mockRejectedValue(new Error('contains secret'));
  await expect(
    new ProviderHttp({ fetch: fetcher }).request(url, { method: 'POST' })
  ).rejects.toThrow('failed or timed out');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('enforces retry, response-size and valid-JSON bounds', async () => {
  const fetcher = jest.fn().mockResolvedValue(reply({}, 500));
  await expect(
    new ProviderHttp({ fetch: fetcher, sleep: async () => {} }).request(url)
  ).rejects.toThrow('500');
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(
    new ProviderHttp({
      fetch: jest.fn().mockResolvedValue(reply({ payload: 'large' })),
      maxBytes: 3,
    }).request(url)
  ).rejects.toThrow('size limit');
  await expect(
    new ProviderHttp({ fetch: jest.fn().mockResolvedValue(new Response('{bad')) }).request(url)
  ).rejects.toThrow('invalid');
});

test('lease guards run before every attempt and block further provider requests', async () => {
  const fetcher = jest.fn().mockResolvedValue(reply({}, 503));
  let checks = 0;
  const http = new ProviderHttp({ fetch: fetcher, sleep: async () => {} }).guarded(async () => {
    checks += 1;
    if (checks > 1) {
      throw new Error('Collector lease lost');
    }
  });
  await expect(http.request(url)).rejects.toThrow('lease lost');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('board sessions serialize and pace all requests across guarded clients', async () => {
  let clock = 0;
  let active = 0;
  let maximum = 0;
  const starts: number[] = [];
  const fetcher = jest.fn(async () => {
    starts.push(clock);
    active += 1;
    maximum = Math.max(maximum, active);
    await Promise.resolve();
    active -= 1;
    return reply({});
  });
  const session = new ProviderHttp({
    fetch: fetcher,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).forBoards();
  const first = session.guarded(async () => {});
  const second = session.guarded(async () => {});
  await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      (i % 2 ? first : second).request('https://api.ashbyhq.com/posting-api/job-board/fixture')
    )
  );
  expect(maximum).toBe(1);
  expect(starts).toEqual([0, 1000, 2000, 3000, 4000]);
  expect(session.requestCount).toBe(5);
  await expect(session.request(url, { method: 'POST' })).rejects.toThrow('allowlisted');
  expect(session.requestCount).toBe(5);
});

test('a new production cycle paces its first request after the preceding cycle', async () => {
  let clock = 0;
  const starts: number[] = [];
  const http = new ProviderHttp({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    fetch: async () => {
      starts.push(clock);
      return reply({ jobs: [] });
    },
  });
  await http.forBoards({ paceFirst: true }).request('https://api.ashbyhq.com/first');
  await http.forBoards({ paceFirst: true }).request('https://api.ashbyhq.com/second');
  expect(starts).toEqual([1000, 2000]);
});

test('the hard board-session budget includes every retry and is shared across guards', async () => {
  let clock = 0;
  const starts: number[] = [];
  const fetcher = jest.fn(async () => {
    starts.push(clock);
    return reply({}, 503);
  });
  const session = new ProviderHttp({
    fetch: fetcher,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).forBoards();
  for (let i = 0; i < 17; i += 1) {
    await expect(
      session.guarded(async () => {}).request('https://api.ashbyhq.com/x')
    ).rejects.toThrow();
  }
  expect(fetcher).toHaveBeenCalledTimes(COLLECTION_REQUEST_LIMIT);
  expect(session.requestCount).toBe(COLLECTION_REQUEST_LIMIT);
  expect(starts.every((time, i) => i === 0 || time - starts[i - 1] >= 1000)).toBe(true);
});

test('checks permission after pacing and after provider Retry-After', async () => {
  let clock = 0;
  let enabled = true;
  const starts: number[] = [];
  const fetcher = jest.fn(async () => {
    starts.push(clock);
    return reply({}, 429, { 'Retry-After': '2' });
  });
  const session = new ProviderHttp({
    fetch: fetcher,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      enabled = false;
    },
  })
    .forBoards()
    .guarded(async () => {
      if (!enabled) {
        throw new Error('Disabled');
      }
    });
  await expect(session.request('https://api.ashbyhq.com/x')).rejects.toThrow('Disabled');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(clock).toBe(2000);
});

test('records long Retry-After cooldowns for subsequent cycles and fails closed if recording fails', async () => {
  const clock = Date.parse('2026-11-27T12:00:00Z');
  const deferred: Date[] = [];
  const fetcher = jest.fn(async () => reply({}, 429, { 'Retry-After': '7200' }));
  const session = new ProviderHttp({ fetch: fetcher, now: () => clock }).forBoards({
    onCooldown: async (host, until) => {
      expect(host).toBe('api.ashbyhq.com');
      deferred.push(until);
    },
  });
  await expect(session.request('https://api.ashbyhq.com/x')).rejects.toThrow('429');
  expect(deferred[0].toISOString()).toBe('2026-11-27T14:00:00.000Z');
  await expect(session.request('https://api.ashbyhq.com/y')).rejects.toThrow('paused');
  expect(fetcher).toHaveBeenCalledTimes(1);

  const failed = new ProviderHttp({ fetch: fetcher, now: () => clock }).forBoards({
    onCooldown: async () => {
      throw new Error('secret SQL diagnostic');
    },
  });
  await expect(failed.request('https://api.ashbyhq.com/x')).rejects.toThrow(
    'cooldown could not be saved'
  );
  await expect(failed.request('https://api.ashbyhq.com/y')).rejects.toThrow('paused');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('bounds concurrent workers while preserving order', async () => {
  let active = 0;
  let maximum = 0;
  const values = await mapBounded([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await Promise.resolve();
    active -= 1;
    return value * 2;
  });
  expect(maximum).toBe(2);
  expect(values).toEqual([2, 4, 6, 8, 10]);
  await expect(mapBounded([], 5, async () => 0)).rejects.toThrow();
});

import { COLLECTION_REQUEST_LIMIT } from './limits';

export interface HttpReply {
  data: unknown;
  headers: Headers;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    public readonly definitelyUnbilled = false
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

const COLLECTION_INTERVAL_MS = 1000;

export class CollectionStopped extends ProviderError {}

type BoardPolicy = {
  attempts: number;
  lastStarted: number | null;
  paceFirst: boolean;
  pausedHosts: Set<string>;
  tail: Promise<void>;
  onCooldown?: (host: string, until: Date) => Promise<void>;
};

export interface HttpOptions {
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  maxBytes?: number;
  retries?: number;
  maxRetryWaitMs?: number;
  beforeRequest?: () => Promise<void>;
  now?: () => number;
}

export class ProviderHttp {
  private readonly fetcher: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly retries: number;
  private readonly maxRetryWaitMs: number;
  private readonly beforeRequest?: () => Promise<void>;
  private readonly now: () => number;

  constructor(
    options: HttpOptions = {},
    private readonly boardPolicy?: BoardPolicy
  ) {
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxBytes = options.maxBytes ?? 8_000_000;
    this.retries = options.retries ?? 2;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 10000;
    this.beforeRequest = options.beforeRequest;
    this.now = options.now ?? Date.now;
  }

  private options(): HttpOptions {
    return {
      fetch: this.fetcher,
      sleep: this.sleep,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxBytes,
      retries: this.retries,
      maxRetryWaitMs: this.maxRetryWaitMs,
      beforeRequest: this.beforeRequest,
      now: this.now,
    };
  }

  forBoards(
    options: { onCooldown?: (host: string, until: Date) => Promise<void>; paceFirst?: boolean } = {}
  ): ProviderHttp {
    return new ProviderHttp(this.options(), {
      attempts: 0,
      lastStarted: null,
      paceFirst: options.paceFirst ?? false,
      pausedHosts: new Set(),
      tail: Promise.resolve(),
      onCooldown: options.onCooldown,
    });
  }

  get requestCount(): number {
    return this.boardPolicy?.attempts ?? 0;
  }

  guarded(check: () => Promise<void>): ProviderHttp {
    return new ProviderHttp(
      {
        fetch: this.fetcher,
        sleep: this.sleep,
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxBytes,
        retries: this.retries,
        maxRetryWaitMs: this.maxRetryWaitMs,
        now: this.now,
        beforeRequest: async () => {
          await this.beforeRequest?.();
          await check();
        },
      },
      this.boardPolicy
    );
  }

  request(url: string, init: RequestInit = {}): Promise<HttpReply> {
    if (!this.boardPolicy) {
      return this.performRequest(url, init);
    }
    const pending = this.boardPolicy.tail.then(() => this.performRequest(url, init));
    this.boardPolicy.tail = pending.then(
      () => {},
      () => {}
    );
    return pending;
  }

  private async performRequest(url: string, init: RequestInit): Promise<HttpReply> {
    const target = new URL(url);
    const allowed = ['api.hirebase.org', 'api.ashbyhq.com', 'boards-api.greenhouse.io'];
    if (
      target.protocol !== 'https:' ||
      !allowed.includes(target.hostname) ||
      (this.boardPolicy !== undefined && target.hostname === 'api.hirebase.org') ||
      target.port ||
      target.username ||
      target.password ||
      target.hash
    ) {
      throw new ProviderError('Provider target is not allowlisted', null, true);
    }
    const method = init.method ?? 'GET';
    for (let attempt = 0; ; attempt += 1) {
      if (this.boardPolicy) {
        if (this.boardPolicy.attempts >= COLLECTION_REQUEST_LIMIT) {
          throw new CollectionStopped('Invocation request limit reached; remaining work skipped');
        }
        if (this.boardPolicy.pausedHosts.has(target.hostname)) {
          throw new CollectionStopped('Provider paused after throttling; remaining work skipped');
        }
        if (this.boardPolicy.lastStarted !== null) {
          const delay = COLLECTION_INTERVAL_MS - (this.now() - this.boardPolicy.lastStarted);
          if (delay > 0) {
            await this.sleep(delay);
          }
        } else if (this.boardPolicy.paceFirst) {
          await this.sleep(COLLECTION_INTERVAL_MS);
          this.boardPolicy.paceFirst = false;
        }
      }
      await this.beforeRequest?.();
      if (this.boardPolicy) {
        this.boardPolicy.attempts += 1;
        this.boardPolicy.lastStarted = this.now();
      }
      let response: Response;
      try {
        response = await this.fetcher(url, {
          ...init,
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          cache: 'no-store',
        });
      } catch {
        if (method === 'GET' && attempt < this.retries) {
          await this.sleep(Math.min(250 * 2 ** attempt, this.maxRetryWaitMs));
          continue;
        }
        throw new ProviderError('Provider request failed or timed out');
      }
      if (!response.ok) {
        const quota = response.headers.get('x-billing-code') === 'limit_exceeded';
        const retryable =
          !quota && (response.status === 429 || (method === 'GET' && response.status >= 500));
        const retryAfter = response.headers.get('retry-after');
        let delay = 250 * 2 ** attempt;
        if (retryAfter) {
          const seconds = Number(retryAfter);
          delay = Number.isFinite(seconds)
            ? Math.max(0, seconds * 1000)
            : Math.max(0, Date.parse(retryAfter) - this.now());
        }
        await response.body?.cancel();
        const throttled = response.status === 429 || (retryable && retryAfter !== null);
        const canRetry =
          retryable &&
          attempt < this.retries &&
          Number.isFinite(delay) &&
          delay <= this.maxRetryWaitMs;
        if (this.boardPolicy && throttled) {
          const cooldown = Number.isFinite(delay) ? Math.max(0, delay) : 3_600_000;
          const wait =
            !canRetry && response.status === 429 && !retryAfter
              ? Math.max(cooldown, 3_600_000)
              : cooldown;
          try {
            await this.boardPolicy.onCooldown?.(
              target.hostname,
              new Date(Math.min(this.now() + wait, 8_640_000_000_000_000))
            );
          } catch {
            this.boardPolicy.pausedHosts.add(target.hostname);
            throw new CollectionStopped(
              'Provider cooldown could not be saved; remaining work skipped'
            );
          }
        }
        if (canRetry) {
          await this.sleep(delay);
          continue;
        }
        if (this.boardPolicy && (response.status === 429 || (retryable && retryAfter))) {
          this.boardPolicy.pausedHosts.add(target.hostname);
        }
        throw new ProviderError(
          quota ? 'Provider allowance exhausted' : `Provider returned HTTP ${response.status}`,
          response.status,
          response.status >= 400 && response.status < 500
        );
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new ProviderError('Provider returned an empty response');
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          bytes += value.byteLength;
          if (bytes > this.maxBytes) {
            throw new ProviderError('Provider response exceeds the size limit');
          }
          chunks.push(value);
        }
        return {
          data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
          headers: response.headers,
        };
      } catch (error) {
        if (error instanceof ProviderError) {
          throw error;
        }
        throw new ProviderError('Provider response is invalid or incomplete JSON');
      } finally {
        await reader.cancel();
      }
    }
  }
}

export async function mapBounded<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new Error('Provider concurrency must be between 1 and 4');
  }
  const results: R[] = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= items.length) {
          break;
        }
        results[index] = await task(items[index], index);
      }
    })
  );
  return results;
}

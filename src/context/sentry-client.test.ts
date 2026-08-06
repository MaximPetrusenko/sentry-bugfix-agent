import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SentryMcpClient } from './sentry-client.js';

type Mock = ReturnType<typeof vi.fn>;

let fetchMock: Mock;

function respond(body: unknown, init: { status?: number; ok?: boolean } = {}): unknown {
  const status = init.status ?? 200;
  return {
    ok: init.ok ?? status < 400,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function client(baseUrl = 'https://sentry.test/api/0'): SentryMcpClient {
  return new SentryMcpClient({ token: 'sntrys_abc', organization: 'acme', baseUrl });
}

/** The URL the client requested on its Nth call. */
function urlOf(call = 0): string {
  return String((fetchMock.mock.calls[call] as [string, ...unknown[]])[0]);
}

interface RequestInitLike {
  headers?: Record<string, string>;
  method?: string;
  body?: string;
}

function optionsOf(call = 0): RequestInitLike {
  return (fetchMock.mock.calls[call] as [string, RequestInitLike])[1];
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('listIssues', () => {
  it('queries the organization issues endpoint', async () => {
    fetchMock.mockResolvedValue(respond([]));

    await client().listIssues({ project: 'demo' });

    expect(urlOf()).toContain('https://sentry.test/api/0/organizations/acme/issues/');
    expect(urlOf()).toContain('project=demo');
  });

  it('sends the auth token', async () => {
    fetchMock.mockResolvedValue(respond([]));

    await client().listIssues({ project: 'demo' });

    expect(optionsOf().headers?.['Authorization']).toBe('Bearer sntrys_abc');
  });

  it('defaults to unresolved issues', async () => {
    fetchMock.mockResolvedValue(respond([]));

    await client().listIssues({ project: 'demo' });

    expect(decodeURIComponent(urlOf())).toContain('query=is:unresolved');
  });

  it('passes through an explicit query, limit and environment', async () => {
    fetchMock.mockResolvedValue(respond([]));

    await client().listIssues({
      project: 'demo',
      query: 'is:resolved',
      limit: 5,
      environment: 'staging',
    });

    const url = decodeURIComponent(urlOf());
    expect(url).toContain('query=is:resolved');
    expect(url).toContain('limit=5');
    expect(url).toContain('environment=staging');
  });

  it('omits environment when not given', async () => {
    fetchMock.mockResolvedValue(respond([]));

    await client().listIssues({ project: 'demo' });

    expect(urlOf()).not.toContain('environment=');
  });

  it('returns the issues the API sent', async () => {
    fetchMock.mockResolvedValue(respond([{ id: '1', title: 'boom' }]));

    expect(await client().listIssues({ project: 'demo' })).toEqual([{ id: '1', title: 'boom' }]);
  });

  it('throws with the status and body when the API fails', async () => {
    fetchMock.mockResolvedValue(respond('forbidden', { status: 403 }));

    await expect(client().listIssues({ project: 'demo' })).rejects.toThrow(
      /Sentry API error 403.*forbidden/,
    );
  });
});

describe('getIssue', () => {
  it('requests the issue by id', async () => {
    fetchMock.mockResolvedValue(respond({ id: 'issue-1' }));

    const issue = await client().getIssue('issue-1');

    expect(urlOf()).toBe('https://sentry.test/api/0/issues/issue-1/');
    expect(issue).toEqual({ id: 'issue-1' });
  });

  it('throws when the issue cannot be fetched', async () => {
    fetchMock.mockResolvedValue(respond('not found', { status: 404 }));

    await expect(client().getIssue('issue-1')).rejects.toThrow(/Sentry API error 404/);
  });
});

describe('getLatestEvent', () => {
  it('resolves to null when the issue has no events', async () => {
    fetchMock.mockResolvedValue(respond('', { status: 404 }));

    expect(await client().getLatestEvent('issue-1')).toBeNull();
  });

  it('throws on other API errors', async () => {
    fetchMock.mockResolvedValue(respond('boom', { status: 500 }));

    await expect(client().getLatestEvent('issue-1')).rejects.toThrow(/Sentry API error 500/);
  });

  it('maps stack frames across exception values', async () => {
    fetchMock.mockResolvedValue(
      respond({
        exception: {
          values: [
            {
              stacktrace: {
                frames: [
                  {
                    filename: 'src/app.ts',
                    function: 'handler',
                    lineno: 10,
                    colno: 2,
                    in_app: true,
                    context_line: 'throw new Error()',
                    module: 'app',
                  },
                ],
              },
            },
          ],
        },
      }),
    );

    const event = await client().getLatestEvent('issue-1');

    expect(event?.stackTrace).toEqual([
      {
        filename: 'src/app.ts',
        function: 'handler',
        lineNo: 10,
        colNo: 2,
        context: [[10, 'throw new Error()']],
        inApp: true,
        module: 'app',
      },
    ]);
  });

  it('defaults absent frame fields rather than leaving them undefined', async () => {
    fetchMock.mockResolvedValue(
      respond({ exception: { values: [{ stacktrace: { frames: [{}] } }] } }),
    );

    expect((await client().getLatestEvent('issue-1'))?.stackTrace?.[0]).toEqual({
      filename: null,
      function: null,
      lineNo: null,
      colNo: null,
      context: [],
      inApp: false,
      module: null,
    });
  });

  it('returns an empty stack when the event carries no exception', async () => {
    fetchMock.mockResolvedValue(respond({}));

    expect((await client().getLatestEvent('issue-1'))?.stackTrace).toEqual([]);
  });
});

describe('getEventCount24h', () => {
  it('sums the counts across stat buckets', async () => {
    fetchMock.mockResolvedValue(
      respond({
        stats: [
          [1, 3],
          [2, 4],
        ],
      }),
    );

    expect(await client().getEventCount24h('issue-1')).toBe(7);
  });

  it('reports zero when the API call fails', async () => {
    // Note: a failing Sentry API is indistinguishable from a quiet issue here,
    // which can under-state severity.
    fetchMock.mockResolvedValue(respond('', { status: 500 }));

    expect(await client().getEventCount24h('issue-1')).toBe(0);
  });

  it('reports zero when there are no stats', async () => {
    fetchMock.mockResolvedValue(respond({}));

    expect(await client().getEventCount24h('issue-1')).toBe(0);
  });

  it('asks only for the last 24 hours', async () => {
    fetchMock.mockResolvedValue(respond({ stats: [] }));

    await client().getEventCount24h('issue-1');

    const since = Number(/since=(\d+)/.exec(urlOf())?.[1]);
    const expected = Math.floor(Date.now() / 1000) - 86400;
    expect(Math.abs(since - expected)).toBeLessThan(5);
  });
});

describe('resolveIssue', () => {
  it('posts the comment before marking the issue resolved', async () => {
    fetchMock.mockResolvedValue(respond({}));

    await client().resolveIssue('issue-1', 'fixed by PR 7');

    expect(urlOf(0)).toBe('https://sentry.test/api/0/issues/issue-1/comments/');
    expect(optionsOf(0).method).toBe('POST');
    expect(optionsOf(0).body).toBe(JSON.stringify({ text: 'fixed by PR 7' }));

    expect(urlOf(1)).toBe('https://sentry.test/api/0/issues/issue-1/');
    expect(optionsOf(1).method).toBe('PUT');
    expect(optionsOf(1).body).toBe(JSON.stringify({ status: 'resolved' }));
  });

  it('throws when the issue cannot be resolved', async () => {
    fetchMock
      .mockResolvedValueOnce(respond({}))
      .mockResolvedValueOnce(respond('conflict', { status: 409 }));

    await expect(client().resolveIssue('issue-1', 'c')).rejects.toThrow(
      /Failed to resolve issue issue-1.*conflict/,
    );
  });
});

describe('SentryMcpClient defaults', () => {
  it('talks to sentry.io when no base URL is configured', async () => {
    fetchMock.mockResolvedValue(respond({}));

    await new SentryMcpClient({ token: 't', organization: 'acme' }).getIssue('issue-1');

    expect(urlOf()).toBe('https://sentry.io/api/0/issues/issue-1/');
  });
});

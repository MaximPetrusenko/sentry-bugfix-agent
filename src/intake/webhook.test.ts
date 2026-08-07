import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createWebhookServer, verifySignature } from './webhook.js';
import type { Config } from '../config.js';
import type { Pipeline } from '../pipeline.js';
import type { SentryEvent } from '../types.js';

const SECRET = 'test-webhook-secret';

function makeConfig(overrides: Partial<Config['sentry']> = {}): Config {
  return {
    sentry: {
      token: 'sentry-token',
      webhookSecret: SECRET,
      organization: 'acme',
      projects: ['demo-app'],
      blockedProjects: [],
      environments: ['staging'],
      pollIntervalSeconds: 0,
      ...overrides,
    },
    github: {
      token: 'gh-token',
      repos: [{ sentryProject: '*', owner: 'acme', repo: 'demo-app', baseBranch: 'main' }],
      draftPullRequests: true,
    },
    agentProvider: 'anthropic',
    anthropic: { apiKey: 'sk-test', model: 'claude-opus-4-8', maxTokensPerTurn: 8192 },
    guardrails: {
      allowedPaths: ['src/**'],
      deniedPaths: ['.github/**'],
      maxDiffLines: 200,
      maxAgentRunsPerHour: 5,
      maxAgentRunsPerDay: 20,
    },
    triage: {
      severity: {
        criticalPatterns: [],
        majorPatterns: [],
        securityPatterns: ['security'],
        frequencyThreshold: { major: 10, critical: 100 },
      },
      skipPatterns: [],
      useLlmClassification: false,
    },
    audit: { logPath: './test-audit.jsonl' },
    feedback: { autoResolveOnMerge: false },
    server: { port: 0, host: '127.0.0.1' },
  };
}

function sign(body: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(body, 'utf-8').digest('hex');
}

interface PostOptions {
  resource?: string;
  signature?: string;
  omitSignature?: boolean;
}

/**
 * Boots the real Express app on an ephemeral port so the routes are exercised
 * through actual HTTP, including express.json() body parsing — which the
 * signature check depends on.
 */
async function withServer(
  config: Config,
  pipeline: Pipeline,
  run: (post: (payload: unknown, options?: PostOptions) => Promise<Response>) => Promise<void>,
): Promise<void> {
  const app = createWebhookServer(config, pipeline);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    await run(async (payload, options = {}) => {
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'sentry-hook-resource': options.resource ?? 'event_alert',
      };
      if (!options.omitSignature) {
        headers['sentry-hook-signature'] = options.signature ?? sign(body);
      }
      return fetch(`http://127.0.0.1:${port}/webhook/sentry`, {
        method: 'POST',
        headers,
        body,
      });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makePipeline(): Pipeline & { processEvent: ReturnType<typeof vi.fn> } {
  return { processEvent: vi.fn().mockResolvedValue(undefined) };
}

function eventAlert(event: Record<string, unknown>): unknown {
  return { data: { event } };
}

/** Waits for the fire-and-forget dispatch the handler kicks off before responding. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('verifySignature', () => {
  it('accepts a signature matching the body and secret', () => {
    const body = JSON.stringify({ hello: 'world' });
    expect(verifySignature(body, sign(body), SECRET)).toBe(true);
  });

  it('rejects a signature produced with a different secret', () => {
    const body = JSON.stringify({ hello: 'world' });
    expect(verifySignature(body, sign(body, 'other-secret'), SECRET)).toBe(false);
  });

  it('rejects a signature for different content', () => {
    expect(verifySignature(JSON.stringify({ a: 1 }), sign('something else'), SECRET)).toBe(false);
  });

  it('rejects a malformed signature instead of throwing', () => {
    expect(verifySignature(JSON.stringify({ a: 1 }), 'not-hex', SECRET)).toBe(false);
  });

  it('hashes objects by their JSON form, matching the parsed request body', () => {
    const payload = { hello: 'world' };
    expect(verifySignature(payload, sign(JSON.stringify(payload)), SECRET)).toBe(true);
  });
});

describe('webhook server', () => {
  it('serves health without authentication', async () => {
    const app = createWebhookServer(makeConfig(), makePipeline());
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('rejects a request with no signature header', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging' }), { omitSignature: true });
      expect(res.status).toBe(401);
      expect(pipeline.processEvent).not.toHaveBeenCalled();
    });
  });

  it('rejects a request whose signature does not match', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging' }), {
        signature: sign('a different body'),
      });
      expect(res.status).toBe(401);
      expect(pipeline.processEvent).not.toHaveBeenCalled();
    });
  });

  it('acknowledges but ignores webhook resources other than events and issues', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging' }), { resource: 'installation' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ processed: false });
      expect(pipeline.processEvent).not.toHaveBeenCalled();
    });
  });

  it('reports an unparseable payload without dispatching', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post({ nothing: 'useful' });
      expect(await res.json()).toMatchObject({ processed: false, reason: 'unparseable' });
      expect(pipeline.processEvent).not.toHaveBeenCalled();
    });
  });

  it('filters out events from environments that are not monitored', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'production', event_id: 'e1' }));
      expect(await res.json()).toMatchObject({ processed: false, reason: 'environment_filtered' });
      expect(pipeline.processEvent).not.toHaveBeenCalled();
    });
  });

  it('dispatches an event from a monitored environment', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging', event_id: 'evt-1' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ processed: true });

      await flush();
      expect(pipeline.processEvent).toHaveBeenCalledTimes(1);
    });
  });

  it('still responds 200 when the pipeline rejects, so Sentry does not retry', async () => {
    const pipeline = makePipeline();
    pipeline.processEvent.mockRejectedValue(new Error('pipeline exploded'));

    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging', event_id: 'evt-1' }));
      expect(res.status).toBe(200);
      await flush();
    });
  });

  it('accepts the issue resource as well as event_alert', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post(eventAlert({ environment: 'staging', event_id: 'evt-1' }), {
        resource: 'issue',
      });
      expect(await res.json()).toMatchObject({ processed: true });
    });
  });
});

describe('webhook payload normalization', () => {
  async function dispatchedEvent(payload: unknown, config = makeConfig()): Promise<SentryEvent> {
    const pipeline = makePipeline();
    let captured: SentryEvent | undefined;

    await withServer(config, pipeline, async (post) => {
      await post(payload);
      await flush();
      captured = pipeline.processEvent.mock.calls[0]?.[0] as SentryEvent | undefined;
    });

    if (!captured) throw new Error('pipeline was never called');
    return captured;
  }

  it('maps exception values onto errorType and message', async () => {
    const event = await dispatchedEvent(
      eventAlert({
        environment: 'staging',
        event_id: 'evt-1',
        exception: { values: [{ type: 'TypeError', value: 'x is not a function' }] },
      }),
    );

    expect(event.errorType).toBe('TypeError');
    expect(event.message).toBe('x is not a function');
  });

  it('flattens stack frames across exception values', async () => {
    const event = await dispatchedEvent(
      eventAlert({
        environment: 'staging',
        exception: {
          values: [
            {
              stacktrace: {
                frames: [
                  {
                    filename: 'src/app.ts',
                    function: 'getUser',
                    lineno: 10,
                    colno: 3,
                    in_app: true,
                    context_line: 'return user.name;',
                  },
                ],
              },
            },
          ],
        },
      }),
    );

    expect(event.stackTrace).toHaveLength(1);
    expect(event.stackTrace[0]).toMatchObject({
      filename: 'src/app.ts',
      function: 'getUser',
      lineNo: 10,
      colNo: 3,
      inApp: true,
      context: [[10, 'return user.name;']],
    });
  });

  it('defaults absent frame fields to null rather than undefined', async () => {
    const event = await dispatchedEvent(
      eventAlert({
        environment: 'staging',
        exception: { values: [{ stacktrace: { frames: [{}] } }] },
      }),
    );

    expect(event.stackTrace[0]).toMatchObject({
      filename: null,
      function: null,
      lineNo: null,
      colNo: null,
      module: null,
      inApp: false,
      context: [],
    });
  });

  it('reads tags supplied as an array of pairs', async () => {
    const event = await dispatchedEvent(
      eventAlert({
        environment: 'staging',
        tags: [
          ['release', '1.2.3'],
          ['server', 'web-1'],
        ],
      }),
    );

    expect(event.tags).toEqual({ release: '1.2.3', server: 'web-1' });
  });

  it('falls back to the environment tag when the field is absent', async () => {
    const event = await dispatchedEvent(eventAlert({ tags: { environment: 'staging' } }));
    expect(event.environment).toBe('staging');
  });

  it('falls back to the payload issue id when the event carries none', async () => {
    const event = await dispatchedEvent({
      data: { event: { environment: 'staging' }, issue: { id: 'issue-42' } },
    });

    expect(event.issueId).toBe('issue-42');
  });

  it('prefers the issue id on the event itself', async () => {
    const event = await dispatchedEvent({
      data: { event: { environment: 'staging', issue: { id: 'from-event' } }, issue: { id: 'x' } },
    });

    expect(event.issueId).toBe('from-event');
  });

  it('falls back to groupID when no issue object is present', async () => {
    const event = await dispatchedEvent(eventAlert({ environment: 'staging', groupID: 'group-7' }));

    expect(event.issueId).toBe('group-7');
  });

  it('reads the project slug from the payload when absent on the event', async () => {
    const event = await dispatchedEvent({
      data: { event: { environment: 'staging' }, project: { slug: 'demo-app' } },
    });

    expect(event.projectSlug).toBe('demo-app');
  });

  it('normalizes breadcrumbs and fills in their defaults', async () => {
    const event = await dispatchedEvent(
      eventAlert({
        environment: 'staging',
        breadcrumbs: { values: [{ message: 'clicked' }] },
      }),
    );

    expect(event.breadcrumbs).toEqual([
      { type: 'default', category: '', message: 'clicked', timestamp: '', level: 'info' },
    ]);
  });

  it('treats a payload with only data (no nested event) as the event', async () => {
    const event = await dispatchedEvent({ data: { environment: 'staging', event_id: 'evt-9' } });
    expect(event.id).toBe('evt-9');
  });

  it('defaults the environment to unknown, which is then filtered out', async () => {
    const pipeline = makePipeline();
    await withServer(makeConfig(), pipeline, async (post) => {
      const res = await post({ data: { event: { event_id: 'evt-1' } } });
      expect(await res.json()).toMatchObject({ reason: 'environment_filtered' });
    });
  });
});

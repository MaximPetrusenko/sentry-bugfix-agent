import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { Octokit } from '@octokit/rest';
import { verifyGitHubSignature, extractSentryIssueId } from './feedback.js';
import { createWebhookServer } from '../intake/webhook.js';
import type { Config } from '../config.js';
import type { Pipeline } from '../pipeline.js';
import type { AuditLog } from '../guardrails/audit-log.js';
import type { SentryClientInterface } from '../context/sentry-client.js';

const GH_SECRET = 'gh-webhook-secret';

type Mock = ReturnType<typeof vi.fn>;

interface AuditEntry {
  phase: string;
  action: string;
  detail?: Record<string, unknown>;
}

function makeConfig(overrides: { githubSecret?: string; autoResolve?: boolean } = {}): Config {
  return {
    sentry: {
      token: 't',
      webhookSecret: 'sentry-secret',
      organization: 'acme',
      projects: ['*'],
      blockedProjects: [],
      environments: ['staging'],
      pollIntervalSeconds: 0,
    },
    github: {
      token: 'gh',
      ...(overrides.githubSecret === undefined ? {} : { webhookSecret: overrides.githubSecret }),
      repos: [{ sentryProject: '*', owner: 'acme', repo: 'demo', baseBranch: 'main' }],
      draftPullRequests: true,
    },
    agentProvider: 'anthropic',
    anthropic: { apiKey: 'sk', model: 'm', maxTokensPerTurn: 100 },
    guardrails: {
      allowedPaths: ['src/**'],
      deniedPaths: [],
      maxDiffLines: 200,
      maxAgentRunsPerHour: 5,
      maxAgentRunsPerDay: 20,
    },
    triage: {
      severity: {
        criticalPatterns: [],
        majorPatterns: [],
        securityPatterns: [],
        frequencyThreshold: { major: 10, critical: 100 },
      },
      skipPatterns: [],
      useLlmClassification: false,
    },
    audit: { logPath: './t.jsonl' },
    feedback: { autoResolveOnMerge: overrides.autoResolve ?? false },
    server: { port: 0, host: '127.0.0.1' },
  };
}

function sign(body: string, secret = GH_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(Buffer.from(body, 'utf-8')).digest('hex')}`;
}

function prPayload(overrides: Record<string, unknown> = {}): unknown {
  return {
    action: 'closed',
    pull_request: {
      number: 7,
      html_url: 'https://github.com/acme/demo/pull/7',
      merged: true,
      labels: [{ name: 'agent-fix' }],
      head: { ref: 'fix/1234567-type-error' },
      ...overrides,
    },
  };
}

interface Harness {
  post: (
    payload: unknown,
    options?: { signature?: string; omitSignature?: boolean; event?: string },
  ) => Promise<Response>;
  entries: AuditEntry[];
  resolveIssue: Mock;
}

async function withFeedbackServer(
  config: Config,
  run: (h: Harness) => Promise<void>,
  sentryOverrides: Partial<SentryClientInterface> = {},
): Promise<void> {
  const entries: AuditEntry[] = [];
  const auditLog: AuditLog = {
    append(entry): Promise<void> {
      entries.push(entry);
      return Promise.resolve();
    },
    getPath: (): string => './t.jsonl',
  };

  const resolveIssue = vi.fn().mockResolvedValue(undefined);
  const sentryClient = {
    getIssue: vi.fn(),
    getEventCount24h: vi.fn(),
    listIssues: vi.fn(),
    getLatestEvent: vi.fn(),
    resolveIssue,
    ...sentryOverrides,
  };

  const pipeline: Pipeline = { processEvent: vi.fn().mockResolvedValue(undefined) };
  const app = createWebhookServer(config, pipeline, {
    octokit: {} as Octokit,
    sentryClient,
    auditLog,
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    await run({
      entries,
      resolveIssue,
      post: async (payload, options = {}) => {
        const body = JSON.stringify(payload);
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-github-event': options.event ?? 'pull_request',
        };
        if (!options.omitSignature) {
          headers['x-hub-signature-256'] = options.signature ?? sign(body);
        }
        const res = await fetch(`http://127.0.0.1:${port}/webhook/github`, {
          method: 'POST',
          headers,
          body,
        });
        // The handler dispatches without awaiting before replying.
        await new Promise((r) => setImmediate(r));
        return res;
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('verifyGitHubSignature', () => {
  const body = Buffer.from(JSON.stringify({ a: 1 }), 'utf-8');

  it('accepts a signature over the raw body', () => {
    const sig = `sha256=${createHmac('sha256', GH_SECRET).update(body).digest('hex')}`;
    expect(verifyGitHubSignature(body, sig, GH_SECRET)).toBe(true);
  });

  it('rejects a signature made with a different secret', () => {
    const sig = `sha256=${createHmac('sha256', 'other').update(body).digest('hex')}`;
    expect(verifyGitHubSignature(body, sig, GH_SECRET)).toBe(false);
  });

  it('rejects a signature over different bytes', () => {
    const sig = `sha256=${createHmac('sha256', GH_SECRET).update(Buffer.from('other')).digest('hex')}`;
    expect(verifyGitHubSignature(body, sig, GH_SECRET)).toBe(false);
  });

  it('rejects when the raw body was not captured', () => {
    expect(verifyGitHubSignature(undefined, 'sha256=abc', GH_SECRET)).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(verifyGitHubSignature(body, undefined, GH_SECRET)).toBe(false);
  });

  it('rejects a malformed signature instead of throwing', () => {
    expect(verifyGitHubSignature(body, 'garbage', GH_SECRET)).toBe(false);
  });
});

describe('extractSentryIssueId', () => {
  it('reads the marker the PR title carries', () => {
    expect(extractSentryIssueId({ title: 'fix: boom [sentry-1234567]' })).toBe('1234567');
  });

  it('recovers an id containing hyphens, which the branch name cannot', () => {
    // Sentry short IDs look like MYPROJ-123. Split out of `fix/<id>-<slug>`
    // they would truncate at the first hyphen.
    const pr = { title: 'fix: boom [sentry-MYPROJ-123]', head: { ref: 'fix/MYPROJ-123-boom' } };

    expect(extractSentryIssueId(pr)).toBe('MYPROJ-123');
  });

  it('prefers the title over the branch name', () => {
    const pr = { title: 'fix: boom [sentry-111]', head: { ref: 'fix/222-boom' } };

    expect(extractSentryIssueId(pr)).toBe('111');
  });

  it('falls back to the branch name when the title has no marker', () => {
    expect(extractSentryIssueId({ title: 'fix: boom', head: { ref: 'fix/333-boom' } })).toBe('333');
  });

  it('ignores a marker that is not at the end of the title', () => {
    const pr = { title: '[sentry-999] copied into a title', head: { ref: 'fix/444-x' } };

    expect(extractSentryIssueId(pr)).toBe('444');
  });

  it('returns nothing for a branch the agent did not create', () => {
    expect(extractSentryIssueId({ head: { ref: 'feature/unrelated' } })).toBeUndefined();
  });

  it('returns nothing when there is neither a title nor a branch', () => {
    expect(extractSentryIssueId({})).toBeUndefined();
  });
});

describe('github feedback webhook', () => {
  it('rejects an unsigned request and takes no action', async () => {
    // Regression: this route used to act on any payload that reached it, so an
    // unauthenticated POST could resolve arbitrary Sentry issues.
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        const res = await h.post(prPayload(), { omitSignature: true });

        expect(res.status).toBe(401);
        expect(h.resolveIssue).not.toHaveBeenCalled();
        expect(h.entries).toEqual([]);
      },
    );
  });

  it('rejects a request signed with the wrong secret', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        const res = await h.post(prPayload(), { signature: sign('{}', 'wrong-secret') });

        expect(res.status).toBe(401);
        expect(h.resolveIssue).not.toHaveBeenCalled();
      },
    );
  });

  it('does not register the route at all when no secret is configured', async () => {
    await withFeedbackServer(makeConfig({ autoResolve: true }), async (h) => {
      const res = await h.post(prPayload());

      expect(res.status).toBe(404);
      expect(h.resolveIssue).not.toHaveBeenCalled();
    });
  });

  it('accepts a correctly signed request', async () => {
    await withFeedbackServer(makeConfig({ githubSecret: GH_SECRET }), async (h) => {
      const res = await h.post(prPayload());

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ processed: true });
    });
  });

  it('ignores events that are not pull requests', async () => {
    await withFeedbackServer(makeConfig({ githubSecret: GH_SECRET }), async (h) => {
      const res = await h.post(prPayload(), { event: 'push' });

      expect(await res.json()).toMatchObject({ processed: false });
      expect(h.entries).toEqual([]);
    });
  });

  it('ignores a PR that the agent did not open', async () => {
    await withFeedbackServer(makeConfig({ githubSecret: GH_SECRET }), async (h) => {
      const res = await h.post(prPayload({ labels: [{ name: 'bug' }] }));

      expect(await res.json()).toMatchObject({ reason: 'not an agent-fix PR' });
      expect(h.entries).toEqual([]);
    });
  });

  it('records a merge without resolving when autoResolveOnMerge is off', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: false }),
      async (h) => {
        await h.post(prPayload());

        expect(h.entries.map((e) => e.action)).toEqual(['pr_merged']);
        expect(h.resolveIssue).not.toHaveBeenCalled();
      },
    );
  });

  it('resolves the Sentry issue when autoResolveOnMerge is on', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        await h.post(prPayload());

        expect(h.resolveIssue).toHaveBeenCalledWith('1234567', expect.stringContaining('pull/7'));
      },
    );
  });

  it('flags a PR closed without merging for manual handling', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        await h.post(prPayload({ merged: false }));

        expect(h.entries.map((e) => e.action)).toEqual(['pr_rejected']);
        expect(h.resolveIssue).not.toHaveBeenCalled();
      },
    );
  });

  it('ignores a PR that carries no issue id at all', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        await h.post(prPayload({ title: 'unrelated', head: { ref: 'feature/unrelated' } }));

        expect(h.entries).toEqual([]);
        expect(h.resolveIssue).not.toHaveBeenCalled();
      },
    );
  });

  it('resolves the issue named in the PR title, hyphens and all', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        await h.post(
          prPayload({
            title: 'fix: boom [sentry-MYPROJ-123]',
            head: { ref: 'fix/MYPROJ-123-boom' },
          }),
        );

        expect(h.resolveIssue).toHaveBeenCalledWith('MYPROJ-123', expect.any(String));
      },
    );
  });

  it('ignores PR actions other than closing', async () => {
    await withFeedbackServer(makeConfig({ githubSecret: GH_SECRET }), async (h) => {
      await h.post({ ...(prPayload() as object), action: 'opened' });

      expect(h.entries).toEqual([]);
    });
  });

  it('still responds 200 when resolving the Sentry issue fails', async () => {
    await withFeedbackServer(
      makeConfig({ githubSecret: GH_SECRET, autoResolve: true }),
      async (h) => {
        const res = await h.post(prPayload());

        expect(res.status).toBe(200);
        expect(h.entries.map((e) => e.action)).toEqual(['pr_merged']);
      },
      { resolveIssue: vi.fn().mockRejectedValue(new Error('sentry 500')) },
    );
  });
});

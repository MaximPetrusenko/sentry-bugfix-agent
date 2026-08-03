/**
 * The MCP tools are registered as callbacks on McpServer, so they are exercised
 * here through a fake McpServer that captures each registration. That keeps the
 * tests on the tool behaviour — path gating, error shapes — rather than on the
 * SDK's transport.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Config } from '../config.js';
import type { SentryClientInterface } from '../context/sentry-client.js';

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

const registry = new Map<string, ToolHandler>();

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    tool(name: string, _description: string, _schema: unknown, handler: ToolHandler): void {
      registry.set(name, handler);
    }
  },
}));

const { createPipelineMcpServer } = await import('./server.js');

function makeConfig(): Config {
  return {
    guardrails: {
      allowedPaths: ['src/**'],
      deniedPaths: ['.github/**', '**/*.lock'],
      maxDiffLines: 200,
      maxAgentRunsPerHour: 5,
      maxAgentRunsPerDay: 20,
    },
  } as Config;
}

function makeSentryClient(overrides: Partial<SentryClientInterface> = {}): SentryClientInterface {
  return {
    getIssue: vi.fn().mockResolvedValue({ id: 'issue-1', title: 'boom' }),
    getEventCount24h: vi.fn().mockResolvedValue(7),
    listIssues: vi.fn(),
    getLatestEvent: vi.fn(),
    resolveIssue: vi.fn(),
    ...overrides,
  };
}

function build(options: { repoRoot?: string; sentryClient?: SentryClientInterface } = {}): {
  readFile: ToolHandler;
  getIssueContext: ToolHandler;
  proposeDiff: ToolHandler;
} {
  registry.clear();
  createPipelineMcpServer({
    config: makeConfig(),
    sentryClient: options.sentryClient ?? makeSentryClient(),
    ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
  });

  const readFile = registry.get('read_repo_file');
  const getIssueContext = registry.get('get_issue_context');
  const proposeDiff = registry.get('propose_diff');
  if (!readFile || !getIssueContext || !proposeDiff) throw new Error('tools not registered');

  return { readFile, getIssueContext, proposeDiff };
}

let repoRoot: string;

beforeEach(() => {
  repoRoot = mkdtempSync(join(tmpdir(), 'mcp-repo-'));
  mkdirSync(join(repoRoot, 'src'));
  writeFileSync(join(repoRoot, 'src/app.ts'), 'const a = 1;\n');
  mkdirSync(join(repoRoot, '.github'), { recursive: true });
  writeFileSync(join(repoRoot, '.github/secrets.yml'), 'token: hunter2\n');

  return (): void => rmSync(repoRoot, { recursive: true, force: true });
});

describe('read_repo_file', () => {
  it('returns the contents of an allowed file', async () => {
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: 'src/app.ts' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('const a = 1;\n');
  });

  it('refuses a path outside the allowlist', async () => {
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: 'secrets/prod.env' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/Error/);
  });

  it('refuses a denied path even when the file exists', async () => {
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: '.github/secrets.yml' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('hunter2');
  });

  it('reports a missing file as an error rather than throwing', async () => {
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: 'src/missing.ts' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/File not found/);
  });

  it('reports an unreadable file as an error', async () => {
    const locked = join(repoRoot, 'src/locked.ts');
    writeFileSync(locked, 'secret\n');
    chmodSync(locked, 0o000);

    const { readFile } = build({ repoRoot });
    const result = await readFile({ file_path: 'src/locked.ts' });

    chmodSync(locked, 0o644);

    // Running as root defeats the permission bit, so only assert the shape when
    // the read actually failed.
    if (result.isError === true) {
      expect(result.content[0]?.text).toMatch(/Error reading file/);
    } else {
      expect(result.content[0]?.text).toBe('secret\n');
    }
  });
});

describe('get_issue_context', () => {
  it('returns the issue and its 24h event count', async () => {
    const { getIssueContext } = build({ repoRoot });

    const result = await getIssueContext({ issue_id: 'issue-1' });
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
      issue: { id: string };
      eventCount24h: number;
    };

    expect(payload.issue.id).toBe('issue-1');
    expect(payload.eventCount24h).toBe(7);
  });

  it('reports a Sentry failure as an error result', async () => {
    const { getIssueContext } = build({
      repoRoot,
      sentryClient: makeSentryClient({
        getIssue: vi.fn().mockRejectedValue(new Error('sentry 503')),
      }),
    });

    const result = await getIssueContext({ issue_id: 'issue-1' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('sentry 503');
  });
});

describe('propose_diff', () => {
  it('counts added and removed lines', async () => {
    const { proposeDiff } = build({ repoRoot });

    const result = await proposeDiff({
      diff: '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n+extra\n',
      explanation: 'why',
    });
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
      addedLines: number;
      removedLines: number;
    };

    expect(payload.addedLines).toBe(2);
    expect(payload.removedLines).toBe(1);
  });

  it('does not count the file headers as changed lines', async () => {
    const { proposeDiff } = build({ repoRoot });

    const result = await proposeDiff({ diff: '--- a/f\n+++ b/f\n', explanation: 'why' });
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
      addedLines: number;
      removedLines: number;
    };

    expect(payload).toMatchObject({ addedLines: 0, removedLines: 0 });
  });

  it('echoes the explanation and says guardrails still have to run', async () => {
    const { proposeDiff } = build({ repoRoot });

    const result = await proposeDiff({ diff: '+a\n', explanation: 'it was null' });
    const payload = JSON.parse(result.content[0]?.text ?? '{}') as {
      explanation: string;
      note: string;
      accepted: boolean;
    };

    expect(payload.explanation).toBe('it was null');
    expect(payload.accepted).toBe(true);
    // Recording a proposal is not approval — the pipeline still validates it.
    expect(payload.note).toMatch(/Guardrail checks will run/);
  });
});

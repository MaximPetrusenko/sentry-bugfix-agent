/**
 * The MCP tools are registered as callbacks on McpServer, so they are exercised
 * here through a fake McpServer that captures each registration. That keeps the
 * tests on the tool behaviour — path gating, error shapes — rather than on the
 * SDK's transport.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { SentryClientInterface } from '../context/sentry-client.js';
import { createLocalRepoSource } from '../context/repo-source.js';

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

const paths = { allowedPaths: ['src/**'], deniedPaths: ['.github/**', '**/*.lock', 'src/.env*'] };

interface LoggedCall {
  issueId: string;
  action: string;
  detail: Record<string, unknown>;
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

function build(options: { repoRoot: string; sentryClient?: SentryClientInterface }): {
  readFile: ToolHandler;
  getIssueContext: ToolHandler;
  logged: LoggedCall[];
} {
  registry.clear();
  const logged: LoggedCall[] = [];
  createPipelineMcpServer({
    paths,
    sentryClient: options.sentryClient ?? makeSentryClient(),
    // The real local source, so the path handling is tested against a real disk.
    repoSource: createLocalRepoSource(options.repoRoot),
    auditLog: {
      append(entry): Promise<void> {
        logged.push(entry);
        return Promise.resolve();
      },
      getPath: (): string => './test-audit.jsonl',
    },
    issueId: 'issue-1',
  });

  const readFile = registry.get('read_repo_file');
  const getIssueContext = registry.get('get_issue_context');
  if (!readFile || !getIssueContext) throw new Error('tools not registered');

  return { readFile, getIssueContext, logged };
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

  it.each([
    ['a `..` that lands on a denied file', 'src/../.github/secrets.yml'],
    ['a `..` that lands on a file outside the allowlist', 'src/../outside.txt'],
    ['a `..` that leaves the repository', 'src/../../above.txt'],
    ['an absolute path', '{root}/.github/secrets.yml'],
    ['a backslash spelling of a denied file', 'src\\..\\.github\\secrets.yml'],
  ])('refuses %s', async (_name, template) => {
    writeFileSync(join(repoRoot, 'outside.txt'), 'hunter2\n');
    writeFileSync(join(repoRoot, '../above.txt'), 'hunter2\n');
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: template.replace('{root}', repoRoot) });
    rmSync(join(repoRoot, '../above.txt'), { force: true });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('hunter2');
  });

  it('judges a path by the file it names, not by how it is spelled', async () => {
    const { readFile } = build({ repoRoot });

    const result = await readFile({ file_path: '/src/lib/../app.ts' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('const a = 1;\n');
  });

  it('cuts a very long file and says so', async () => {
    writeFileSync(join(repoRoot, 'src/big.ts'), 'x'.repeat(150_000));
    const { readFile } = build({ repoRoot });

    const text = (await readFile({ file_path: 'src/big.ts' })).content[0]?.text ?? '';

    expect(text.length).toBeLessThan(101_000);
    expect(text).toContain('150000 characters');
  });

  it('logs every call under the issue, served or refused', async () => {
    const { readFile, logged } = build({ repoRoot });

    await readFile({ file_path: 'src/app.ts' });
    await readFile({ file_path: '.github/secrets.yml' });

    expect(logged).toEqual([
      expect.objectContaining({
        issueId: 'issue-1',
        action: 'tool_call',
        detail: { tool: 'read_repo_file', path: 'src/app.ts', allowed: true },
      }),
      expect.objectContaining({
        detail: { tool: 'read_repo_file', path: '.github/secrets.yml', allowed: false },
      }),
    ]);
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

  it('refuses any issue but the one the run is fixing, and logs the attempt', async () => {
    const getIssue = vi.fn();
    const { getIssueContext, logged } = build({
      repoRoot,
      sentryClient: makeSentryClient({ getIssue }),
    });

    const result = await getIssueContext({ issue_id: 'issue-9' });

    expect(result.isError).toBe(true);
    expect(getIssue).not.toHaveBeenCalled();
    expect(logged[0]?.detail).toEqual({
      tool: 'get_issue_context',
      requestedIssueId: 'issue-9',
      allowed: false,
    });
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

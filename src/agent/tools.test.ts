/**
 * Runs the agent's tools over the real MCP server and the real protocol, in
 * process. Only the model and the repo are fakes. The other tests in this
 * folder fake the tools, and the server's own tests call its handlers
 * directly, so this is where the three are checked together.
 */
import { describe, it, expect, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { createPipelineMcpServer } from '../mcp-server/index.js';
import { createAnthropicAgent } from './anthropic-agent.js';
import { connectAgentTools, type AgentTools } from './tools.js';
import type { RepoSource } from '../context/repo-source.js';
import type { SentryClientInterface } from '../context/sentry-client.js';
import type { AuditLog } from '../guardrails/audit-log.js';
import type { IssueContext } from '../types.js';

const files: Record<string, string> = {
  'src/app.ts': "import { b } from './b.js';",
  'src/b.ts': 'export const b = undefined;',
  '.env': 'TOKEN=hunter2',
};

const repoSource: RepoSource = {
  readFile: (path) => Promise.resolve(files[path] ?? null),
  listCommits: () => Promise.resolve([]),
  describe: () => 'fake',
};

interface Setup {
  tools: AgentTools;
  auditLog: AuditLog;
  audit: Array<{ action: string; detail: unknown }>;
}

async function setup(): Promise<Setup> {
  const audit: Setup['audit'] = [];
  const auditLog: AuditLog = {
    append(entry): Promise<void> {
      audit.push(entry);
      return Promise.resolve();
    },
    getPath: (): string => './test-audit.jsonl',
  };
  const tools = await connectAgentTools(
    createPipelineMcpServer({
      paths: { allowedPaths: ['src/**'], deniedPaths: ['.env*'] },
      sentryClient: {} as SentryClientInterface,
      repoSource,
      auditLog,
      issueId: 'issue-1',
    }),
  );
  return { tools, auditLog, audit };
}

describe('connectAgentTools', () => {
  it("lists the server's tools with the JSON schema of their arguments", async () => {
    const { tools } = await setup();

    expect(tools.definitions.map((d) => d.name)).toEqual(['read_repo_file', 'get_issue_context']);
    expect(tools.definitions[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
    });
    await tools.close();
  });

  it('serves an allowed file and refuses a denied one', async () => {
    const { tools } = await setup();

    expect(await tools.call('read_repo_file', { file_path: 'src/b.ts' })).toEqual({
      text: 'export const b = undefined;',
      isError: false,
    });

    const denied = await tools.call('read_repo_file', { file_path: '.env' });
    expect(denied.isError).toBe(true);
    expect(denied.text).not.toContain('hunter2');
    await tools.close();
  });

  it.each([
    ['an unknown tool', 'delete_repo', {}],
    ['arguments that do not match the schema', 'read_repo_file', { path: 'src/b.ts' }],
    ['no arguments at all', 'read_repo_file', undefined],
  ])('answers %s with an error result instead of throwing', async (_name, tool, input) => {
    const { tools } = await setup();

    const result = await tools.call(tool, input);

    expect(result.isError).toBe(true);
    expect(result.text).not.toBe('');
    await tools.close();
  });
});

describe('an agent run over the MCP server', () => {
  it('reads a file the prompt did not show, logs the read, and ends in a diff', async () => {
    const { tools, auditLog, audit } = await setup();
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'read_repo_file',
            input: { file_path: 'src/b.ts' },
          },
          { type: 'tool_use', id: 'toolu_2', name: 'read_repo_file', input: { file_path: '.env' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: '```diff\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export const b = undefined;\n+export const b = 1;\n```\n**Root cause**: b was undefined.',
          },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const context = {
      triageResult: {
        issueId: 'issue-1',
        severity: 'major',
        event: { stackTrace: [], breadcrumbs: [] },
        issue: { id: 'issue-1' },
      },
      relevantFiles: [],
      gitHistory: [],
      sentryDetails: { eventCount24h: 1 },
    } as unknown as IssueContext;

    const result = await createAnthropicAgent(
      { messages: { create } } as unknown as Anthropic,
      {
        model: 'claude-opus-4-8',
        maxTokensPerTurn: 4096,
        limits: { allowedPaths: ['src/**'], deniedPaths: ['.env*'], maxDiffLines: 200 },
      },
      auditLog,
    ).dispatch(context, tools);
    await tools.close();

    expect(result.success).toBe(true);
    expect(result.diff).toContain('+export const b = 1;');

    const request = (create.mock.calls[1] as [{ messages: Array<{ content: unknown }> }])[0];
    expect(request.messages[2]?.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: 'export const b = undefined;',
        is_error: false,
      },
      expect.objectContaining({ tool_use_id: 'toolu_2', is_error: true }),
    ]);
    expect(JSON.stringify(request.messages)).not.toContain('hunter2');

    expect(audit.filter((e) => e.action === 'tool_call').map((e) => e.detail)).toEqual([
      { tool: 'read_repo_file', path: 'src/b.ts', allowed: true },
      { tool: 'read_repo_file', path: '.env', allowed: false },
    ]);
  });
});

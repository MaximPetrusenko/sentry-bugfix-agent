import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { posix } from 'path';
import { z } from 'zod';
import { createPathChecker, type PathRulesConfig } from '../guardrails/path-rules.js';
import type { AuditLog } from '../guardrails/audit-log.js';
import type { SentryClientInterface } from '../context/sentry-client.js';
import type { RepoSource } from '../context/repo-source.js';

export interface McpServerOptions {
  /** A file is served only when these rules allow its path. */
  paths: PathRulesConfig;
  sentryClient: SentryClientInterface;
  /**
   * Where files are read from: the repo the issue belongs to, the same source
   * the context assembler uses. There is no fallback to the working directory,
   * which would serve this project's own source tree for any path present in
   * both repos.
   */
  repoSource: RepoSource;
  auditLog: AuditLog;
  /** The issue this agent run works on. Every tool call is logged under it. */
  issueId: string;
}

/**
 * A served file longer than this is cut, and the result says so.
 * shortcut: the number of reads in one run is not capped, only the turns are
 * (MAX_AGENT_TURNS); add a per-run budget if the audit log shows runs with dozens of reads.
 */
const MAX_FILE_CHARS = 100_000;

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const failed = (reason: string): ToolResult => ({
  content: [{ type: 'text', text: `Error: ${reason}` }],
  isError: true,
});

/**
 * Our own MCP server that exposes mediated pipeline tools to the agent.
 * All tool calls are logged and path-checked before execution.
 *
 * One server serves one agent run: it is bound to that run's issue and repo,
 * and the pipeline connects to it in process (`agent/tools.ts`).
 */
export function createPipelineMcpServer(options: McpServerOptions): McpServer {
  const { sentryClient, repoSource, auditLog, issueId } = options;

  const pathChecker = createPathChecker(options.paths);

  const logCall = (tool: string, detail: Record<string, unknown>): Promise<void> =>
    auditLog.append({ issueId, phase: 'agent', action: 'tool_call', detail: { tool, ...detail } });

  const server = new McpServer({
    name: 'sentry-bugfix-agent',
    version: '0.1.0',
  });

  server.tool(
    'read_repo_file',
    'Read a file from the repository the error comes from. Use it for any file you need that the request does not already show (a caller, a type, a test) instead of guessing what it contains. Only files inside the allowed paths are served.',
    {
      file_path: z.string().describe('Path to the file relative to the repository root'),
    },
    async ({ file_path }) => {
      // One spelling per file before the rules see it: `src/../.env` is judged
      // as `.env`, and a leading `/` cannot make the path absolute.
      const path = posix.normalize(file_path.replace(/\\/g, '/')).replace(/^\/+/, '');
      const verdict =
        path === '..' || path.startsWith('../')
          ? { allowed: false, reason: `File "${file_path}" is outside the repository` }
          : pathChecker(path);

      await logCall('read_repo_file', { path, allowed: verdict.allowed });
      if (!verdict.allowed) return failed(verdict.reason);

      const content = await repoSource.readFile(path);
      if (content === null) return failed(`File not found: ${path}`);
      if (content.length <= MAX_FILE_CHARS) return ok(content);

      return ok(
        `${content.slice(0, MAX_FILE_CHARS)}\n\n[Cut here: the file has ${content.length} characters and only the first ${MAX_FILE_CHARS} are shown.]`,
      );
    },
  );

  server.tool(
    'get_issue_context',
    'Fetch the current details of the Sentry issue you are fixing, including its 24h event count.',
    {
      issue_id: z.string().describe('The Sentry issue ID given in the request'),
    },
    async ({ issue_id }) => {
      // The error text in the prompt is written by whoever sent the event. It
      // must not be able to talk the model into reading the org's other issues.
      const allowed = issue_id === issueId;
      await logCall('get_issue_context', { requestedIssueId: issue_id, allowed });
      if (!allowed) return failed(`this run may only read issue ${issueId}`);
      try {
        const [issue, eventCount24h] = await Promise.all([
          sentryClient.getIssue(issue_id),
          sentryClient.getEventCount24h(issue_id),
        ]);

        return ok(JSON.stringify({ issue, eventCount24h }, null, 2));
      } catch (err) {
        return failed(`fetching issue: ${String(err)}`);
      }
    },
  );

  return server;
}

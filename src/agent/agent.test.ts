import { describe, it, expect, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { createAnthropicAgent, parseAgentResponse } from './anthropic-agent.js';
import { createOpenAIAgent } from './openai-agent.js';
import { createAgentDispatcher } from './index.js';
import { LAST_TURN_NOTICE, MAX_AGENT_TURNS, type AgentTools } from './tools.js';
import type { AuditLog } from '../guardrails/audit-log.js';
import type { Config } from '../config.js';
import type { IssueContext } from '../types.js';

type Mock = ReturnType<typeof vi.fn>;

interface AuditEntry {
  phase: string;
  action: string;
  detail?: Record<string, unknown>;
}

function makeAuditLog(): AuditLog & { entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return {
    entries,
    append(entry): Promise<void> {
      entries.push(entry);
      return Promise.resolve();
    },
    getPath: (): string => './test-audit.jsonl',
  };
}

const context = {
  triageResult: {
    issueId: 'issue-1',
    severity: 'major',
    event: {
      id: 'evt-1',
      issueId: 'issue-1',
      projectSlug: 'demo',
      environment: 'staging',
      errorType: 'TypeError',
      message: 'boom',
      culprit: 'src/app.ts',
      timestamp: '2026-01-01T00:00:00Z',
      stackTrace: [],
      tags: {},
      breadcrumbs: [],
      release: null,
    },
    issue: {
      id: 'issue-1',
      title: 'boom',
      permalink: 'https://sentry.io/issue-1',
      firstSeen: '2026-01-01',
      lastSeen: '2026-01-02',
    },
  },
  relevantFiles: [{ path: 'src/app.ts', content: 'const a = 1;', language: 'typescript' }],
  gitHistory: [],
  sentryDetails: { eventCount24h: 3 },
} as unknown as IssueContext;

const GOOD_RESPONSE = `Here is the fix.

\`\`\`diff
diff --git a/src/app.ts b/src/app.ts
--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
\`\`\`

**Root cause**: the value was never initialised.

**Fix rationale**: initialising it removes the undefined read.

**Test added**: yes — covers the undefined path.
`;

function anthropicClient(create: Mock): Anthropic {
  return { messages: { create } } as unknown as Anthropic;
}

function anthropicReply(text: string, stopReason = 'end_turn'): unknown {
  return {
    content: [{ type: 'text', text }],
    stop_reason: stopReason,
    usage: { input_tokens: 10, output_tokens: 20 },
  };
}

function openAIClient(create: Mock): OpenAI {
  return { chat: { completions: { create } } } as unknown as OpenAI;
}

function openAIReply(text: string, finishReason = 'stop'): unknown {
  return {
    choices: [{ message: { content: text }, finish_reason: finishReason }],
    usage: { prompt_tokens: 10, completion_tokens: 20 },
  };
}

/** Tools as the pipeline hands them over; `call` answers every read with the same file text. */
function fakeTools(
  call: Mock = vi.fn().mockResolvedValue({ text: 'export const b = 2;', isError: false }),
): AgentTools & { call: Mock } {
  return {
    definitions: [
      {
        name: 'read_repo_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    ],
    call,
    close: vi.fn(),
  };
}

function anthropicToolUse(...paths: string[]): unknown {
  return {
    content: [
      { type: 'text', text: 'Let me look.' },
      ...paths.map((path, i) => ({
        type: 'tool_use',
        id: `toolu_${i}`,
        name: 'read_repo_file',
        input: { file_path: path },
      })),
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 20 },
  };
}

function openAIToolCall(args: string): unknown {
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'read_repo_file', arguments: args },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20 },
  };
}

interface SentRequest {
  tools?: unknown;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
}

/** The request the fake client received on its nth call. `messages` is the live array, so it shows the final history. */
function sent(create: Mock, call: number): SentRequest {
  return (create.mock.calls[call] as [SentRequest])[0];
}

const limits = { allowedPaths: ['src/**'], deniedPaths: ['.env*'], maxDiffLines: 200 };
const anthropicConfig = { model: 'claude-opus-4-8', maxTokensPerTurn: 4096, limits };
const openAIConfig = { model: 'gpt-4o', maxTokensPerTurn: 4096, limits };

describe('parseAgentResponse', () => {
  it('extracts the diff from the fenced block', () => {
    const parsed = parseAgentResponse(GOOD_RESPONSE);
    expect(parsed.success).toBe(true);
    expect(parsed.diff).toContain('+const a = 2;');
    expect(parsed.diff).not.toContain('```');
  });

  it('extracts root cause and fix rationale into the explanation', () => {
    const parsed = parseAgentResponse(GOOD_RESPONSE);
    expect(parsed.explanation).toContain('never initialised');
    expect(parsed.explanation).toContain('removes the undefined read');
  });

  it('reads an affirmative test-added line', () => {
    expect(parseAgentResponse(GOOD_RESPONSE).testAdded).toBe(true);
  });

  it('reads a negative test-added line', () => {
    const parsed = parseAgentResponse(GOOD_RESPONSE.replace('yes — covers', 'no — not feasible'));
    expect(parsed.testAdded).toBe(false);
  });

  it('fails when the response contains no diff', () => {
    const parsed = parseAgentResponse('I could not work out what is wrong.');

    expect(parsed.success).toBe(false);
    expect(parsed.diff).toBe('');
    expect(parsed.error).toBe('No diff found in agent response');
  });

  it('keeps some of the response as explanation when there is no diff', () => {
    expect(parseAgentResponse('I could not work out what is wrong.').explanation).toContain(
      'could not work out',
    );
  });

  it('treats an empty diff block as no fix', () => {
    expect(parseAgentResponse('```diff\n\n```').success).toBe(false);
  });

  it('succeeds on a diff with no explanation sections', () => {
    const parsed = parseAgentResponse('```diff\n-a\n+b\n```');

    expect(parsed.success).toBe(true);
    expect(parsed.explanation).toBe('');
    expect(parsed.testAdded).toBe(false);
  });
});

describe('createAnthropicAgent', () => {
  it('returns the parsed fix and an audit id', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));
    const audit = makeAuditLog();

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      audit,
    ).dispatch(context);

    expect(result.success).toBe(true);
    expect(result.diff).toContain('+const a = 2;');
    expect(result.auditLogId).toBeTruthy();
  });

  it('sends the configured model and token budget', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, makeAuditLog()).dispatch(
      context,
    );

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-opus-4-8', max_tokens: 4096 }),
    );
  });

  it('records the run from start to completion', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));
    const audit = makeAuditLog();

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, audit).dispatch(context);

    expect(audit.entries.map((e) => e.action)).toEqual([
      'agent_started',
      'agent_turn',
      'agent_completed',
    ]);
  });

  it('records token usage per turn', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));
    const audit = makeAuditLog();

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, audit).dispatch(context);

    expect(audit.entries[1]?.detail).toMatchObject({ inputTokens: 10, outputTokens: 20 });
  });

  it('stops looping once the model ends its turn', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, makeAuditLog()).dispatch(
      context,
    );

    expect(create).toHaveBeenCalledTimes(1);
  });

  it('caps the number of turns when the model never ends its turn', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply('thinking...', 'max_tokens'));

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, makeAuditLog()).dispatch(
      context,
    );

    expect(create).toHaveBeenCalledTimes(MAX_AGENT_TURNS);
  });

  it('accumulates text across turns', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(anthropicReply('```diff\n-a\n+b\n```', 'max_tokens'))
      .mockResolvedValueOnce(anthropicReply('\n**Test added**: yes'));

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.testAdded).toBe(true);
  });

  it('returns a failed result rather than throwing when the API errors', async () => {
    const create = vi.fn().mockRejectedValue(new Error('rate limited'));
    const audit = makeAuditLog();

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      audit,
    ).dispatch(context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('rate limited');
    expect(audit.entries.map((e) => e.action)).toContain('agent_failed');
  });

  it('offers the tools to the model and answers all its calls in one message', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(anthropicToolUse('src/b.ts', 'src/c.ts'))
      .mockResolvedValueOnce(anthropicReply(GOOD_RESPONSE));
    const tools = fakeTools();

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      makeAuditLog(),
    ).dispatch(context, tools);

    expect(result.success).toBe(true);
    expect(sent(create, 0).tools).toEqual([
      {
        name: 'read_repo_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    ]);
    expect(tools.call.mock.calls).toEqual([
      ['read_repo_file', { file_path: 'src/b.ts' }],
      ['read_repo_file', { file_path: 'src/c.ts' }],
    ]);

    const history = sent(create, 1).messages;
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(history[2]?.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_0',
        content: 'export const b = 2;',
        is_error: false,
      },
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: 'export const b = 2;',
        is_error: false,
      },
    ]);
  });

  it('passes a refused tool call back to the model as an error result', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(anthropicToolUse('.env'))
      .mockResolvedValueOnce(anthropicReply(GOOD_RESPONSE));
    const tools = fakeTools(vi.fn().mockResolvedValue({ text: 'Error: denied', isError: true }));

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, makeAuditLog()).dispatch(
      context,
      tools,
    );

    expect(sent(create, 1).messages[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_0', content: 'Error: denied', is_error: true },
    ]);
  });

  it('sends no tools when it is given none', async () => {
    const create = vi.fn().mockResolvedValue(anthropicReply(GOOD_RESPONSE));

    await createAnthropicAgent(anthropicClient(create), anthropicConfig, makeAuditLog()).dispatch(
      context,
    );

    expect(sent(create, 0)).not.toHaveProperty('tools');
  });

  it('tells a model that keeps reading when one turn is left, and stops at the cap', async () => {
    const create = vi.fn().mockResolvedValue(anthropicToolUse('src/b.ts'));

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      makeAuditLog(),
    ).dispatch(context, fakeTools());

    expect(create).toHaveBeenCalledTimes(MAX_AGENT_TURNS);
    expect(result.success).toBe(false);

    const notices = sent(create, 0).messages.filter(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((block: { text?: string }) => block.text === LAST_TURN_NOTICE),
    );
    expect(notices).toHaveLength(1);
    // It rides on the results of the second-to-last turn: the last request carries it.
    expect(sent(create, 0).messages.indexOf(notices[0]!)).toBe(2 * (MAX_AGENT_TURNS - 1));
  });

  it.each([
    ['a network failure', true, new Anthropic.APIConnectionError({ message: 'socket closed' })],
    ['a 429', true, Anthropic.APIError.generate(429, undefined, 'slow down', undefined)],
    ['a 529', true, Anthropic.APIError.generate(529, undefined, 'overloaded', undefined)],
    ['a 400', false, Anthropic.APIError.generate(400, undefined, 'prompt is too long', undefined)],
    ['a 401', false, Anthropic.APIError.generate(401, undefined, 'bad key', undefined)],
    ['a bug in this code', false, new TypeError('x is undefined')],
  ])('%s: retryable is %s', async (_name, retryable, error) => {
    const create = vi.fn().mockRejectedValue(error);

    const result = await createAnthropicAgent(
      anthropicClient(create),
      anthropicConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(retryable);
  });
});

describe('createOpenAIAgent', () => {
  it('returns the parsed fix', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply(GOOD_RESPONSE));

    const result = await createOpenAIAgent(
      openAIClient(create),
      openAIConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.success).toBe(true);
    expect(result.diff).toContain('+const a = 2;');
  });

  it('sends the system prompt as its own message', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply(GOOD_RESPONSE));

    await createOpenAIAgent(openAIClient(create), openAIConfig, makeAuditLog()).dispatch(context);

    const messages = (create.mock.calls[0]?.[0] as { messages: Array<{ role: string }> }).messages;
    expect(messages[0]?.role).toBe('system');
    expect(messages[1]?.role).toBe('user');
  });

  it('records the provider in the audit trail', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply(GOOD_RESPONSE));
    const audit = makeAuditLog();

    await createOpenAIAgent(openAIClient(create), openAIConfig, audit).dispatch(context);

    expect(audit.entries[0]?.detail).toMatchObject({ provider: 'openai' });
  });

  it('stops when the model reports it finished', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply(GOOD_RESPONSE));

    await createOpenAIAgent(openAIClient(create), openAIConfig, makeAuditLog()).dispatch(context);

    expect(create).toHaveBeenCalledTimes(1);
  });

  it('caps the number of turns', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply('thinking...', 'length'));

    await createOpenAIAgent(openAIClient(create), openAIConfig, makeAuditLog()).dispatch(context);

    expect(create).toHaveBeenCalledTimes(MAX_AGENT_TURNS);
  });

  it('returns a failed result rather than throwing when the API errors', async () => {
    const create = vi.fn().mockRejectedValue(new Error('quota exceeded'));

    const result = await createOpenAIAgent(
      openAIClient(create),
      openAIConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('quota exceeded');
  });

  it('offers the tools as functions and answers each call with a tool message', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(openAIToolCall('{"file_path":"src/b.ts"}'))
      .mockResolvedValueOnce(openAIReply(GOOD_RESPONSE));
    const tools = fakeTools();

    const result = await createOpenAIAgent(
      openAIClient(create),
      openAIConfig,
      makeAuditLog(),
    ).dispatch(context, tools);

    expect(result.success).toBe(true);
    expect(sent(create, 0).tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'read_repo_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
        },
      },
    ]);
    expect(tools.call).toHaveBeenCalledWith('read_repo_file', { file_path: 'src/b.ts' });

    const history = sent(create, 1).messages;
    expect(history.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(history[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'export const b = 2;',
    });
  });

  it('leaves arguments that are not JSON for the tool to refuse', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(openAIToolCall('{"file_path": '))
      .mockResolvedValueOnce(openAIReply(GOOD_RESPONSE));
    const tools = fakeTools();

    await createOpenAIAgent(openAIClient(create), openAIConfig, makeAuditLog()).dispatch(
      context,
      tools,
    );

    expect(tools.call).toHaveBeenCalledWith('read_repo_file', {});
  });

  it('sends no tools when it is given none', async () => {
    const create = vi.fn().mockResolvedValue(openAIReply(GOOD_RESPONSE));

    await createOpenAIAgent(openAIClient(create), openAIConfig, makeAuditLog()).dispatch(context);

    expect(sent(create, 0)).not.toHaveProperty('tools');
  });

  it.each([
    ['a network failure', true, new OpenAI.APIConnectionError({ message: 'socket closed' })],
    ['a 503', true, OpenAI.APIError.generate(503, undefined, 'unavailable', new Headers())],
    ['a 400', false, OpenAI.APIError.generate(400, undefined, 'context too long', new Headers())],
  ])('%s: retryable is %s', async (_name, retryable, error) => {
    const create = vi.fn().mockRejectedValue(error);

    const result = await createOpenAIAgent(
      openAIClient(create),
      openAIConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.retryable).toBe(retryable);
  });

  it('records zeroed usage when the response omits it', async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: GOOD_RESPONSE }, finish_reason: 'stop' }],
    });
    const audit = makeAuditLog();

    await createOpenAIAgent(openAIClient(create), openAIConfig, audit).dispatch(context);

    expect(audit.entries[1]?.detail).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });

  it('survives a response with no choices', async () => {
    const create = vi.fn().mockResolvedValue({ choices: [], usage: {} });
    const audit = makeAuditLog();

    const result = await createOpenAIAgent(openAIClient(create), openAIConfig, audit).dispatch(
      context,
    );

    expect(result.success).toBe(false);
    expect(audit.entries[1]?.detail).toMatchObject({ stopReason: null });
  });

  it('treats a null message content as empty text', async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: null }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });

    const result = await createOpenAIAgent(
      openAIClient(create),
      openAIConfig,
      makeAuditLog(),
    ).dispatch(context);

    expect(result.success).toBe(false);
  });
});

describe('createAgentDispatcher', () => {
  function config(overrides: Partial<Config>): Config {
    return {
      agentProvider: 'anthropic',
      anthropic: { apiKey: 'sk-test', model: 'claude-opus-4-8', maxTokensPerTurn: 8192 },
      ...overrides,
    } as Config;
  }

  it('builds an Anthropic dispatcher by default', () => {
    expect(createAgentDispatcher(config({}), makeAuditLog())).toHaveProperty('dispatch');
  });

  it('builds an OpenAI dispatcher when selected', () => {
    const dispatcher = createAgentDispatcher(
      config({
        agentProvider: 'openai',
        openai: { apiKey: 'sk-test', model: 'gpt-4o', maxTokensPerTurn: 8192 },
      }),
      makeAuditLog(),
    );

    expect(dispatcher).toHaveProperty('dispatch');
  });

  it('refuses to start when the selected provider has no config', () => {
    expect(() =>
      createAgentDispatcher(config({ agentProvider: 'openai', openai: undefined }), makeAuditLog()),
    ).toThrow(/openai config is required/);
  });

  it('refuses to start when anthropic is selected but unconfigured', () => {
    expect(() => createAgentDispatcher(config({ anthropic: undefined }), makeAuditLog())).toThrow(
      /anthropic config is required/,
    );
  });
});

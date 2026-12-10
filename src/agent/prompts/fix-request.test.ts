import { describe, it, expect } from 'vitest';
import { buildFixRequestPrompt as build } from './fix-request.js';
import type { IssueContext, StackFrame } from '../../types.js';

const limits = { allowedPaths: ['src/**', 'lib/**'], deniedPaths: ['.env*'], maxDiffLines: 150 };
const buildFixRequestPrompt = (context: IssueContext): string => build(context, limits);

function frame(overrides: Partial<StackFrame> = {}): StackFrame {
  return {
    filename: 'src/app.ts',
    function: 'handler',
    lineNo: 12,
    colNo: 3,
    context: [],
    inApp: true,
    module: null,
    ...overrides,
  };
}

function makeContext(overrides: {
  stackTrace?: StackFrame[];
  breadcrumbs?: unknown[];
  relevantFiles?: unknown[];
  gitHistory?: unknown[];
  permalink?: string;
}): IssueContext {
  return {
    triageResult: {
      issueId: 'issue-1',
      severity: 'major',
      event: {
        culprit: 'src/app.ts',
        environment: 'staging',
        errorType: 'TypeError',
        message: 'x is not a function',
        stackTrace: overrides.stackTrace ?? [],
        breadcrumbs: overrides.breadcrumbs ?? [],
      },
      issue: {
        id: 'issue-1',
        title: 'boom',
        permalink: overrides.permalink ?? 'https://sentry.io/issue-1',
        firstSeen: '2026-01-01',
        lastSeen: '2026-01-02',
      },
    },
    relevantFiles: overrides.relevantFiles ?? [],
    gitHistory: overrides.gitHistory ?? [],
    sentryDetails: { eventCount24h: 5 },
  } as unknown as IssueContext;
}

describe('buildFixRequestPrompt', () => {
  it('always includes the issue summary and error details', () => {
    const prompt = buildFixRequestPrompt(makeContext({}));

    expect(prompt).toContain('**Issue ID**: issue-1');
    expect(prompt).toContain('**Error type**: TypeError');
    expect(prompt).toContain('x is not a function');
  });

  it('omits the optional sections when there is nothing to show', () => {
    const prompt = buildFixRequestPrompt(makeContext({}));

    expect(prompt).not.toContain('## Stack Trace');
    expect(prompt).not.toContain('## Recent Breadcrumbs');
    expect(prompt).not.toContain('## Relevant Source Files');
    expect(prompt).not.toContain('## Recent Git History');
  });

  it('notes a missing Sentry link rather than printing an empty one', () => {
    expect(buildFixRequestPrompt(makeContext({ permalink: '' }))).toContain('(not available)');
  });

  it('includes the stack trace when there is one', () => {
    const prompt = buildFixRequestPrompt(makeContext({ stackTrace: [frame()] }));

    expect(prompt).toContain('## Stack Trace');
    expect(prompt).toContain('src/app.ts:12 in handler');
  });

  it('prefers in-app frames over library frames', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        stackTrace: [
          frame({ filename: 'node_modules/express/index.js', inApp: false }),
          frame({ filename: 'src/app.ts', inApp: true }),
        ],
      }),
    );

    expect(prompt).toContain('src/app.ts');
    expect(prompt).not.toContain('node_modules/express');
  });

  it('falls back to library frames when none are in-app', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        stackTrace: [frame({ filename: 'node_modules/express/index.js', inApp: false })],
      }),
    );

    expect(prompt).toContain('node_modules/express');
  });

  it('renders source context lines attached to a frame', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({ stackTrace: [frame({ context: [[12, 'return user.name;']] })] }),
    );

    expect(prompt).toContain('return user.name;');
  });

  it('substitutes placeholders for unknown frame fields', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({ stackTrace: [frame({ filename: null, lineNo: null, function: null })] }),
    );

    expect(prompt).toContain('<unknown>:? in <anonymous>');
  });

  it('includes breadcrumbs when present', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        breadcrumbs: [{ timestamp: 't1', category: 'http', message: 'GET /users' }],
      }),
    );

    expect(prompt).toContain('## Recent Breadcrumbs');
    expect(prompt).toContain('GET /users');
  });

  it('includes source files with their language fence', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        relevantFiles: [{ path: 'src/app.ts', content: 'const a = 1;', language: 'typescript' }],
      }),
    );

    expect(prompt).toContain('### `src/app.ts`');
    expect(prompt).toContain('```typescript');
  });

  it('includes git history with the files each commit touched', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        gitHistory: [
          {
            sha: 'abcdef1234567890',
            author: 'Ada',
            message: 'refactor user lookup',
            filesChanged: ['src/app.ts'],
          },
        ],
      }),
    );

    expect(prompt).toContain('## Recent Git History');
    expect(prompt).toContain('`abcdef12`');
    expect(prompt).toContain('(src/app.ts)');
  });

  it('omits the file list for a commit with none recorded', () => {
    const prompt = buildFixRequestPrompt(
      makeContext({
        gitHistory: [{ sha: 'abcdef1234567890', author: 'Ada', message: 'wip', filesChanged: [] }],
      }),
    );

    expect(prompt).toContain('Ada — wip');
    expect(prompt).not.toContain('wip (');
  });

  it('states the limits the guardrails enforce, so the model does not write a diff they reject', () => {
    const prompt = buildFixRequestPrompt(makeContext({}));

    expect(prompt).toContain('may only change or create files matching: `src/**`, `lib/**`');
    expect(prompt).toContain('may never touch files matching: `.env*`');
    expect(prompt).toContain('at most 150 lines');
  });

  it('says so when a pattern list is empty', () => {
    const prompt = build(makeContext({}), { ...limits, deniedPaths: [] });
    expect(prompt).toContain('may never touch files matching: (none)');
  });
});

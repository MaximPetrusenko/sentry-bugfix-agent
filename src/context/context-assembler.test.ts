import { describe, it, expect, vi } from 'vitest';
import { createContextAssembler } from './index.js';
import type { RepoSource } from './repo-source.js';
import type { SentryClientInterface } from './sentry-client.js';
import type { SentryEvent, SentryIssue, StackFrame, TriageResult } from '../types.js';

function frame(overrides: Partial<StackFrame> = {}): StackFrame {
  return {
    filename: 'src/app.ts',
    function: 'handler',
    lineNo: 1,
    colNo: 1,
    context: [],
    inApp: true,
    module: null,
    ...overrides,
  };
}

const issue = { id: 'issue-1', title: 'boom' } as SentryIssue;

function makeTriageResult(stackTrace: StackFrame[]): TriageResult {
  const event = { issueId: 'issue-1', stackTrace } as SentryEvent;
  return { issueId: 'issue-1', severity: 'major', shouldAutoFix: true, reason: '', event, issue };
}

function makeSentryClient(): SentryClientInterface {
  return {
    getIssue: vi.fn().mockResolvedValue(issue),
    getEventCount24h: vi.fn().mockResolvedValue(42),
    listIssues: vi.fn(),
    getLatestEvent: vi.fn(),
    resolveIssue: vi.fn(),
  };
}

type Mock = ReturnType<typeof vi.fn>;

/**
 * The mocks are returned alongside the source so assertions use them directly
 * rather than reaching through the object and detaching the method.
 */
function makeRepoSource(files: Record<string, string>): {
  source: RepoSource;
  readFile: Mock;
  listCommits: Mock;
} {
  const readFile = vi.fn((path: string) => Promise.resolve(files[path] ?? null));
  const listCommits = vi.fn().mockResolvedValue([]);

  return {
    source: { readFile, listCommits, describe: (): string => 'fake' },
    readFile,
    listCommits,
  };
}

describe('createContextAssembler', () => {
  it('reads stack-trace files through the repo source', async () => {
    const { source } = makeRepoSource({ 'src/app.ts': 'export const x = 1;' });
    const assembler = createContextAssembler(makeSentryClient(), source);

    const context = await assembler.assemble(makeTriageResult([frame()]));

    expect(context.relevantFiles).toEqual([
      { path: 'src/app.ts', content: 'export const x = 1;', language: 'typescript' },
    ]);
  });

  it('never touches the local filesystem for frame paths', async () => {
    // A frame pointing at a path that genuinely exists in *this* repo. Before
    // the repo-source split, this resolved against process.cwd() and returned
    // the agent's own source as context for someone else's bug.
    const { source, readFile } = makeRepoSource({});
    const assembler = createContextAssembler(makeSentryClient(), source);

    const context = await assembler.assemble(
      makeTriageResult([frame({ filename: '/app/src/pipeline.ts' })]),
    );

    expect(readFile).toHaveBeenCalledWith('src/pipeline.ts');
    expect(context.relevantFiles).toEqual([]);
  });

  it('skips paths the repo source does not have', async () => {
    const { source } = makeRepoSource({ 'src/found.ts': 'ok' });
    const assembler = createContextAssembler(makeSentryClient(), source);

    const context = await assembler.assemble(
      makeTriageResult([frame({ filename: 'src/found.ts' }), frame({ filename: 'src/gone.ts' })]),
    );

    expect(context.relevantFiles.map((f) => f.path)).toEqual(['src/found.ts']);
  });

  it('caps how many files a deep stack can pull in', async () => {
    const files: Record<string, string> = {};
    const frames: StackFrame[] = [];
    for (let i = 0; i < 25; i++) {
      files[`src/f${i}.ts`] = `// ${i}`;
      frames.push(frame({ filename: `src/f${i}.ts` }));
    }

    const { source, readFile } = makeRepoSource(files);
    const context = await createContextAssembler(makeSentryClient(), source).assemble(
      makeTriageResult(frames),
    );

    expect(context.relevantFiles).toHaveLength(10);
    expect(readFile).toHaveBeenCalledTimes(10);
  });

  it('asks for history only for files it actually read', async () => {
    const { source, listCommits } = makeRepoSource({ 'src/found.ts': 'ok' });
    await createContextAssembler(makeSentryClient(), source).assemble(
      makeTriageResult([frame({ filename: 'src/found.ts' }), frame({ filename: 'src/gone.ts' })]),
    );

    expect(listCommits).toHaveBeenCalledWith(['src/found.ts'], 10);
  });

  it('carries the Sentry issue details through', async () => {
    const context = await createContextAssembler(
      makeSentryClient(),
      makeRepoSource({}).source,
    ).assemble(makeTriageResult([]));

    expect(context.sentryDetails.issue).toBe(issue);
    expect(context.sentryDetails.eventCount24h).toBe(42);
  });
});

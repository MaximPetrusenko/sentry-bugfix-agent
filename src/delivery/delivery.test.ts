import { describe, it, expect, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { createFixBranch, applyDiffToBranch } from './branch.js';
import { openPullRequest } from './pull-request.js';
import { createDelivery } from './index.js';
import { PatchError } from './patch.js';
import type { AgentResult, IssueContext, SentryIssue, TriageResult } from '../types.js';
import type { GitHubRepoMapping } from '../config.js';

type Mock = ReturnType<typeof vi.fn>;

const ORIGINAL = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
const DIFF = `diff --git a/src/app.ts b/src/app.ts
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 22;
 const c = 3;
`;

interface Fake {
  octokit: Octokit;
  getRef: Mock;
  createRef: Mock;
  getBranch: Mock;
  getContent: Mock;
  createTree: Mock;
  createCommit: Mock;
  updateRef: Mock;
  pullsCreate: Mock;
  getLabel: Mock;
  createLabel: Mock;
  addLabels: Mock;
}

function makeOctokit(overrides: Partial<Record<keyof Fake, Mock>> = {}): Fake {
  const getRef =
    overrides.getRef ?? vi.fn().mockResolvedValue({ data: { object: { sha: 'base1' } } });
  const createRef = overrides.createRef ?? vi.fn().mockResolvedValue({});
  const getBranch =
    overrides.getBranch ??
    vi
      .fn()
      .mockResolvedValue({ data: { commit: { sha: 'parent1', commit: { tree: { sha: 't1' } } } } });
  const getContent =
    overrides.getContent ??
    vi.fn().mockResolvedValue({
      data: { type: 'file', content: Buffer.from(ORIGINAL, 'utf-8').toString('base64') },
    });
  const createTree = overrides.createTree ?? vi.fn().mockResolvedValue({ data: { sha: 'tree1' } });
  const createCommit =
    overrides.createCommit ?? vi.fn().mockResolvedValue({ data: { sha: 'commit1' } });
  const updateRef = overrides.updateRef ?? vi.fn().mockResolvedValue({});
  const pullsCreate =
    overrides.pullsCreate ??
    vi.fn().mockResolvedValue({ data: { html_url: 'https://gh/pr/7', number: 7 } });
  const getLabel = overrides.getLabel ?? vi.fn().mockResolvedValue({});
  const createLabel = overrides.createLabel ?? vi.fn().mockResolvedValue({});
  const addLabels = overrides.addLabels ?? vi.fn().mockResolvedValue({});

  const octokit = {
    git: { getRef, createRef, createTree, createCommit, updateRef },
    repos: { getBranch, getContent },
    pulls: { create: pullsCreate },
    issues: { getLabel, createLabel, addLabels },
  } as unknown as Octokit;

  return {
    octokit,
    getRef,
    createRef,
    getBranch,
    getContent,
    createTree,
    createCommit,
    updateRef,
    pullsCreate,
    getLabel,
    createLabel,
    addLabels,
  };
}

function treeArg(createTree: Mock): Array<{ path: string; content?: string; sha?: null }> {
  const call = createTree.mock.calls[0]?.[0] as
    | { tree: Array<{ path: string; content?: string; sha?: null }> }
    | undefined;
  return call?.tree ?? [];
}

describe('createFixBranch', () => {
  it('branches from the tip of the base branch', async () => {
    const { octokit, getRef, createRef } = makeOctokit();

    await createFixBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      baseBranch: 'main',
      issueId: 'issue-1',
      slug: 'boom',
    });

    expect(getRef).toHaveBeenCalledWith({ owner: 'acme', repo: 'demo', ref: 'heads/main' });
    expect(createRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'refs/heads/fix/issue-1-boom', sha: 'base1' }),
    );
  });

  it('sanitizes the slug into a usable branch name', async () => {
    const { octokit } = makeOctokit();

    const branch = await createFixBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      baseBranch: 'main',
      issueId: 'issue-1',
      slug: "TypeError: can't read 'x' of undefined!!",
    });

    expect(branch).toMatch(/^fix\/issue-1-[a-z0-9-]+$/);
    expect(branch).not.toContain('--');
  });

  it('caps the slug length', async () => {
    const { octokit } = makeOctokit();

    const branch = await createFixBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      baseBranch: 'main',
      issueId: 'i',
      slug: 'x'.repeat(200),
    });

    expect(branch.length).toBeLessThanOrEqual('fix/i-'.length + 40);
  });
});

describe('applyDiffToBranch', () => {
  it('commits the whole file, not just the hunk', async () => {
    const { octokit, createTree } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: DIFF,
      commitMessage: 'fix',
    });

    expect(treeArg(createTree)[0]?.content).toBe('const a = 1;\nconst b = 22;\nconst c = 3;\n');
  });

  it('reads the original file from the fix branch', async () => {
    const { octokit, getContent } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: DIFF,
      commitMessage: 'fix',
    });

    expect(getContent).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'demo',
      path: 'src/app.ts',
      ref: 'fix/1',
    });
  });

  it('commits on top of the branch tip', async () => {
    const { octokit, createCommit, updateRef } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: DIFF,
      commitMessage: 'fix the thing',
    });

    expect(createCommit).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'fix the thing', tree: 'tree1', parents: ['parent1'] }),
    );
    expect(updateRef).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'heads/fix/1', sha: 'commit1' }),
    );
  });

  it('marks a deleted file with a null sha', async () => {
    const { octokit, createTree } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: `diff --git a/src/gone.ts b/src/gone.ts\ndeleted file mode 100644\n--- a/src/gone.ts\n+++ /dev/null\n`,
      commitMessage: 'remove',
    });

    expect(treeArg(createTree)[0]).toMatchObject({ path: 'src/gone.ts', sha: null });
  });

  it('treats a new file as starting from empty, without fetching it', async () => {
    const { octokit, createTree, getContent } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: `diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,1 @@\n+export const a = 1;\n`,
      commitMessage: 'add',
    });

    expect(getContent).not.toHaveBeenCalled();
    expect(treeArg(createTree)[0]?.content).toBe('export const a = 1;\n');
  });

  it('does nothing when the diff changes no files', async () => {
    const { octokit, createTree, createCommit } = makeOctokit();

    await applyDiffToBranch(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      diff: 'not a diff at all',
      commitMessage: 'noop',
    });

    expect(createTree).not.toHaveBeenCalled();
    expect(createCommit).not.toHaveBeenCalled();
  });

  it('aborts rather than committing when the diff does not match the file', async () => {
    const { octokit, createCommit } = makeOctokit({
      getContent: vi.fn().mockResolvedValue({
        data: {
          type: 'file',
          content: Buffer.from('completely different\n', 'utf-8').toString('base64'),
        },
      }),
    });

    await expect(
      applyDiffToBranch(octokit, {
        owner: 'acme',
        repo: 'demo',
        branch: 'fix/1',
        diff: DIFF,
        commitMessage: 'fix',
      }),
    ).rejects.toThrow(PatchError);

    expect(createCommit).not.toHaveBeenCalled();
  });
});

const issue = {
  id: 'issue-1',
  title: 'TypeError: boom',
  permalink: 'https://sentry.io/issue-1',
  firstSeen: '2026-01-01',
  lastSeen: '2026-01-02',
} as SentryIssue;

const triageResult = { severity: 'major', issue } as TriageResult;
const issueContext = { sentryDetails: { eventCount24h: 12 } } as IssueContext;
const agentResult = {
  diff: DIFF,
  explanation: 'it was null',
  testAdded: true,
  auditLogId: 'audit-9',
} as AgentResult;

describe('openPullRequest', () => {
  it('opens the PR from the fix branch against the base branch', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    const pr = await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    expect(pullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ head: 'fix/1', base: 'main', draft: true }),
    );
    expect(pr).toEqual({ url: 'https://gh/pr/7', number: 7 });
  });

  it('opens as a draft by default, which GitHub refuses to merge until marked ready', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    expect(pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ draft: true }));
  });

  it('can open a non-draft PR when drafts are unavailable', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
      draft: false,
    });

    expect(pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ draft: false }));
  });

  it('puts the issue id in the title', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    const title = (pullsCreate.mock.calls[0]?.[0] as { title: string }).title;
    expect(title).toContain('[sentry-issue-1]');
  });

  it('states in the body that a human must review, and carries the audit id', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    const body = (pullsCreate.mock.calls[0]?.[0] as { body: string }).body;
    expect(body).toContain('has not been reviewed by a human');
    expect(body).toContain('audit-9');
    expect(body).toContain('it was null');
  });

  it('labels the PR so agent-authored changes are identifiable', async () => {
    const { octokit, addLabels } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    expect(addLabels).toHaveBeenCalledWith(expect.objectContaining({ labels: ['agent-fix'] }));
  });

  it('creates the label when the repo does not have it yet', async () => {
    const { octokit, createLabel } = makeOctokit({
      getLabel: vi.fn().mockRejectedValue(new Error('404')),
    });

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    expect(createLabel).toHaveBeenCalledWith(expect.objectContaining({ name: 'agent-fix' }));
  });

  async function bodyFor(
    overrides: { triage?: Partial<TriageResult>; agent?: Partial<AgentResult> } = {},
  ): Promise<string> {
    const { octokit, pullsCreate } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult: { ...agentResult, ...overrides.agent },
      triageResult: { ...triageResult, ...overrides.triage },
    });

    return (pullsCreate.mock.calls[0]?.[0] as { body: string }).body;
  }

  it.each([
    ['minor', '🟡'],
    ['major', '🟠'],
    ['critical', '🔴'],
  ])('marks %s severity with %s', async (severity, emoji) => {
    const body = await bodyFor({ triage: { severity } as Partial<TriageResult> });
    expect(body).toContain(`${emoji} ${severity}`);
  });

  it('falls back to a neutral marker for an unrecognized severity', async () => {
    const body = await bodyFor({ triage: { severity: 'security' } });
    expect(body).toContain('⚪ security');
  });

  it('says N/A when the issue has no Sentry link', async () => {
    const body = await bodyFor({
      triage: { issue: { ...issue, permalink: '' } },
    });
    expect(body).toContain('| N/A |');
  });

  it('notes when the agent gave no explanation', async () => {
    const body = await bodyFor({ agent: { explanation: '' } });
    expect(body).toContain('did not provide a detailed explanation');
  });

  it('asks the reviewer to add a test when the agent did not', async () => {
    const body = await bodyFor({ agent: { testAdded: false } });
    expect(body).toContain('the agent did not add one');
  });

  it('does not recreate a label that already exists', async () => {
    const { octokit, createLabel } = makeOctokit();

    await openPullRequest(octokit, {
      owner: 'acme',
      repo: 'demo',
      branch: 'fix/1',
      baseBranch: 'main',
      issueContext,
      agentResult,
      triageResult,
    });

    expect(createLabel).not.toHaveBeenCalled();
  });
});

describe('createDelivery', () => {
  const mapping: GitHubRepoMapping = {
    sentryProject: 'demo',
    owner: 'acme',
    repo: 'demo',
    baseBranch: 'main',
  };

  it('branches, commits and opens a PR, returning all three', async () => {
    const { octokit, createRef, createCommit, pullsCreate } = makeOctokit();

    const result = await createDelivery(octokit, mapping).deliver({
      issueContext,
      agentResult,
      triageResult,
    });

    expect(createRef).toHaveBeenCalled();
    expect(createCommit).toHaveBeenCalled();
    expect(pullsCreate).toHaveBeenCalled();
    expect(result).toEqual({
      url: 'https://gh/pr/7',
      number: 7,
      branch: expect.stringContaining('fix/issue-1-') as string,
    });
  });

  it('passes the draft setting through to the PR', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await createDelivery(octokit, mapping, { draftPullRequests: false }).deliver({
      issueContext,
      agentResult,
      triageResult,
    });

    expect(pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ draft: false }));
  });

  it('drafts by default when the caller says nothing', async () => {
    const { octokit, pullsCreate } = makeOctokit();

    await createDelivery(octokit, mapping).deliver({ issueContext, agentResult, triageResult });

    expect(pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ draft: true }));
  });

  it('targets the repo from the mapping', async () => {
    const { octokit, getRef } = makeOctokit();

    await createDelivery(octokit, { ...mapping, owner: 'other', repo: 'thing' }).deliver({
      issueContext,
      agentResult,
      triageResult,
    });

    expect(getRef).toHaveBeenCalledWith(expect.objectContaining({ owner: 'other', repo: 'thing' }));
  });

  it('does not open a PR when the commit fails', async () => {
    const { octokit, pullsCreate } = makeOctokit({
      createCommit: vi.fn().mockRejectedValue(new Error('github 500')),
    });

    await expect(
      createDelivery(octokit, mapping).deliver({ issueContext, agentResult, triageResult }),
    ).rejects.toThrow('github 500');

    expect(pullsCreate).not.toHaveBeenCalled();
  });
});

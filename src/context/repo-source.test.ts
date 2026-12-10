import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createLocalRepoSource,
  createGitHubRepoSource,
  createRepoSource,
  type GitHubContentClient,
} from './repo-source.js';
import type { GitHubRepoMapping } from '../config.js';

const mapping: GitHubRepoMapping = {
  sentryProject: 'demo-app',
  owner: 'acme',
  repo: 'demo-app',
  baseBranch: 'main',
};

function base64(text: string): string {
  return Buffer.from(text, 'utf-8').toString('base64');
}

type Mock = ReturnType<typeof vi.fn>;

interface FakeClient {
  client: GitHubContentClient;
  getContent: Mock;
  listCommits: Mock;
  getCommit: Mock;
}

/**
 * The mock functions are returned alongside the client so assertions can use
 * them directly rather than reaching through `client.repos`, which would
 * detach the method from its object.
 */
function makeGitHubClient(overrides: Partial<Omit<FakeClient, 'client'>> = {}): FakeClient {
  const getContent = overrides.getContent ?? vi.fn().mockResolvedValue({ data: {} });
  const listCommits = overrides.listCommits ?? vi.fn().mockResolvedValue({ data: [] });
  const getCommit = overrides.getCommit ?? vi.fn().mockResolvedValue({ data: {} });

  return {
    client: { repos: { getContent, listCommits, getCommit } },
    getContent,
    listCommits,
    getCommit,
  };
}

describe('createLocalRepoSource', () => {
  it('reads a file that exists in the checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-source-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src/app.ts'), 'export const x = 1;\n');

      const source = createLocalRepoSource(root);
      expect(await source.readFile('src/app.ts')).toBe('export const x = 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves to null for a path that is not in the checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-source-'));
    try {
      const source = createLocalRepoSource(root);
      expect(await source.readFile('src/missing.ts')).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a path that leaves the checkout, relative or absolute', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'repo-source-'));
    try {
      const root = join(parent, 'checkout');
      mkdirSync(join(root, 'src'), { recursive: true });
      // A sibling whose name starts with the checkout's: a bare prefix check would let it through.
      mkdirSync(join(parent, 'checkout-secrets'));
      writeFileSync(join(parent, 'secret.txt'), 'outside');
      writeFileSync(join(parent, 'checkout-secrets/key'), 'outside');

      const source = createLocalRepoSource(root);
      expect(await source.readFile('../secret.txt')).toBeNull();
      expect(await source.readFile('src/../../secret.txt')).toBeNull();
      expect(await source.readFile('../checkout-secrets/key')).toBeNull();
      expect(await source.readFile(join(parent, 'secret.txt'))).toBeNull();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('still reads a path that uses `..` without leaving the checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-source-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'README.md'), 'hello');

      expect(await createLocalRepoSource(root).readFile('src/../README.md')).toBe('hello');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('describes its origin as the local path', () => {
    expect(createLocalRepoSource('/tmp/checkout').describe()).toBe('local:/tmp/checkout');
  });
});

describe('createGitHubRepoSource', () => {
  it('decodes base64 file content from the API', async () => {
    const { client } = makeGitHubClient({
      getContent: vi
        .fn()
        .mockResolvedValue({ data: { type: 'file', content: base64('const x = 1;') } }),
    });

    const source = createGitHubRepoSource(client, mapping);
    expect(await source.readFile('src/app.ts')).toBe('const x = 1;');
  });

  it('requests the mapping owner, repo and base branch', async () => {
    const { client, getContent } = makeGitHubClient({
      getContent: vi.fn().mockResolvedValue({ data: { type: 'file', content: base64('x') } }),
    });

    await createGitHubRepoSource(client, {
      ...mapping,
      owner: 'other',
      repo: 'thing',
      baseBranch: 'develop',
    }).readFile('src/app.ts');

    expect(getContent).toHaveBeenCalledWith({
      owner: 'other',
      repo: 'thing',
      path: 'src/app.ts',
      ref: 'develop',
    });
  });

  it('resolves to null when the path is missing (API throws 404)', async () => {
    const { client } = makeGitHubClient({
      getContent: vi.fn().mockRejectedValue(new Error('Not Found')),
    });

    expect(await createGitHubRepoSource(client, mapping).readFile('nope.ts')).toBeNull();
  });

  it('resolves to null for a directory, which comes back as an array', async () => {
    const { client } = makeGitHubClient({
      getContent: vi.fn().mockResolvedValue({ data: [{ type: 'file', name: 'a.ts' }] }),
    });

    expect(await createGitHubRepoSource(client, mapping).readFile('src')).toBeNull();
  });

  it('maps commits onto the GitCommit shape', async () => {
    const { client } = makeGitHubClient({
      listCommits: vi.fn().mockResolvedValue({
        data: [
          {
            sha: 'abc123',
            commit: {
              message: 'fix the thing',
              author: { name: 'Ada', date: '2026-01-02T03:04:05Z' },
            },
          },
        ],
      }),
      getCommit: vi.fn().mockResolvedValue({ data: { files: [{ filename: 'src/app.ts' }] } }),
    });

    const commits = await createGitHubRepoSource(client, mapping).listCommits(['src/app.ts'], 10);

    expect(commits).toEqual([
      {
        sha: 'abc123',
        message: 'fix the thing',
        author: 'Ada',
        date: '2026-01-02T03:04:05Z',
        filesChanged: ['src/app.ts'],
      },
    ]);
  });

  it('makes no requests when there are no paths', async () => {
    const { client, listCommits } = makeGitHubClient();
    expect(await createGitHubRepoSource(client, mapping).listCommits([], 10)).toEqual([]);
    expect(listCommits).not.toHaveBeenCalled();
  });

  it('deduplicates a commit that touches several of the files', async () => {
    const { client } = makeGitHubClient({
      listCommits: vi.fn().mockResolvedValue({
        data: [
          { sha: 'same', commit: { message: 'm', author: { name: 'A', date: '2026-01-01' } } },
        ],
      }),
    });

    const commits = await createGitHubRepoSource(client, mapping).listCommits(
      ['src/a.ts', 'src/b.ts'],
      10,
    );

    expect(commits).toHaveLength(1);
  });

  it('keeps a commit whose file list cannot be fetched', async () => {
    const { client } = makeGitHubClient({
      listCommits: vi.fn().mockResolvedValue({
        data: [{ sha: 'abc', commit: { message: 'm', author: { name: 'A', date: '2026-01-01' } } }],
      }),
      getCommit: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const commits = await createGitHubRepoSource(client, mapping).listCommits(['src/a.ts'], 10);

    expect(commits).toHaveLength(1);
    expect(commits[0]?.filesChanged).toEqual([]);
  });

  it('returns commits newest first, capped at maxCommits', async () => {
    const { client } = makeGitHubClient({
      listCommits: vi.fn().mockResolvedValue({
        data: [
          { sha: 'old', commit: { message: 'o', author: { name: 'A', date: '2026-01-01' } } },
          { sha: 'new', commit: { message: 'n', author: { name: 'A', date: '2026-06-01' } } },
        ],
      }),
    });

    const commits = await createGitHubRepoSource(client, mapping).listCommits(['src/a.ts'], 1);

    expect(commits.map((c) => c.sha)).toEqual(['new']);
  });

  it('describes its origin as the remote ref', () => {
    const { client } = makeGitHubClient();
    expect(createGitHubRepoSource(client, mapping).describe()).toBe('github:acme/demo-app@main');
  });
});

describe('createRepoSource', () => {
  it('defaults to GitHub when no local checkout is configured', () => {
    const { client } = makeGitHubClient();
    expect(createRepoSource(client, mapping).describe()).toMatch(/^github:/);
  });

  it('uses the local checkout when one is configured', () => {
    const { client } = makeGitHubClient();
    const source = createRepoSource(client, { ...mapping, repoRoot: '/tmp/checkout' });
    expect(source.describe()).toBe('local:/tmp/checkout');
  });
});

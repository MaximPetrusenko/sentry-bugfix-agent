import { existsSync, readFileSync } from 'fs';
import { resolve, sep } from 'path';
import type { GitCommit } from '../types.js';
import type { GitHubRepoMapping } from '../config.js';
import { getGitHistory } from './git-history.js';

/**
 * Where the context assembler reads the target repo's files and history from.
 *
 * This exists because the two are genuinely different places: a checkout on
 * local disk, or the GitHub API. Resolving stack frames against `process.cwd()`
 * — the previous behaviour — reads the *agent's own* source tree, which happens
 * to succeed for any path that exists in both repos and silently feeds the
 * wrong file contents to the model.
 */
export interface RepoSource {
  /** Resolves to null when the path does not exist in the repo. */
  readFile(path: string): Promise<string | null>;
  listCommits(paths: string[], maxCommits: number): Promise<GitCommit[]>;
  /** Human-readable origin, for logs and the audit trail. */
  describe(): string;
}

/** Reads from a checkout on local disk. */
export function createLocalRepoSource(repoRoot: string): RepoSource {
  const root = resolve(repoRoot);

  return {
    readFile(path: string): Promise<string | null> {
      const absolute = resolve(root, path);
      // The path comes from a Sentry stack frame or an agent tool call, and
      // whoever can send an event chooses the frame's filename. `../..` or a
      // leading `/` must not read a file outside the checkout into the prompt.
      if (!absolute.startsWith(root + sep)) return Promise.resolve(null);
      if (!existsSync(absolute)) return Promise.resolve(null);
      try {
        return Promise.resolve(readFileSync(absolute, 'utf-8'));
      } catch {
        return Promise.resolve(null);
      }
    },

    listCommits(paths: string[], maxCommits: number): Promise<GitCommit[]> {
      return Promise.resolve(getGitHistory({ repoRoot, filePaths: paths, maxCommits }));
    },

    describe: (): string => `local:${repoRoot}`,
  };
}

/**
 * Narrow structural subset of Octokit, so this module can be tested against a
 * fake and does not depend on Octokit's generated types.
 */
export interface GitHubContentClient {
  repos: {
    getContent(params: {
      owner: string;
      repo: string;
      path: string;
      ref: string;
    }): Promise<{ data: unknown }>;
    listCommits(params: {
      owner: string;
      repo: string;
      path: string;
      sha: string;
      per_page: number;
    }): Promise<{ data: unknown }>;
    getCommit(params: { owner: string; repo: string; ref: string }): Promise<{ data: unknown }>;
  };
}

interface RawContent {
  type?: string;
  content?: string;
  encoding?: string;
}

interface RawCommit {
  sha?: string;
  commit?: { message?: string; author?: { name?: string; date?: string } };
}

interface RawCommitDetail {
  files?: Array<{ filename?: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Reads from the GitHub API at the mapping's base branch. */
export function createGitHubRepoSource(
  client: GitHubContentClient,
  mapping: GitHubRepoMapping,
): RepoSource {
  const { owner, repo, baseBranch } = mapping;

  return {
    async readFile(path: string): Promise<string | null> {
      let data: unknown;
      try {
        ({ data } = await client.repos.getContent({ owner, repo, path, ref: baseBranch }));
      } catch {
        // 404 for a path that is not in this repo is the common case here.
        return null;
      }

      // A directory comes back as an array; only a file has content.
      if (!isRecord(data) || Array.isArray(data)) return null;
      const content = data as RawContent;
      if (content.type !== 'file' || typeof content.content !== 'string') return null;

      return Buffer.from(content.content, 'base64').toString('utf-8');
    },

    async listCommits(paths: string[], maxCommits: number): Promise<GitCommit[]> {
      if (paths.length === 0) return [];

      const seen = new Set<string>();
      const commits: GitCommit[] = [];

      // Same bound as the local source: only the first few files are consulted.
      for (const path of paths.slice(0, 5)) {
        let data: unknown;
        try {
          ({ data } = await client.repos.listCommits({
            owner,
            repo,
            path,
            sha: baseBranch,
            per_page: maxCommits,
          }));
        } catch {
          continue;
        }
        if (!Array.isArray(data)) continue;

        for (const entry of data as RawCommit[]) {
          const sha = entry.sha;
          if (!sha || seen.has(sha)) continue;
          seen.add(sha);

          commits.push({
            sha,
            message: entry.commit?.message ?? '',
            author: entry.commit?.author?.name ?? '',
            date: entry.commit?.author?.date ?? '',
            filesChanged: [],
          });
        }
      }

      const ordered = commits
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
        .slice(0, maxCommits);

      // filesChanged needs a request per commit, so it is fetched only for the
      // commits actually returned, and concurrently.
      await Promise.all(
        ordered.map(async (commit) => {
          try {
            const { data } = await client.repos.getCommit({ owner, repo, ref: commit.sha });
            const detail = data as RawCommitDetail;
            commit.filesChanged = (detail.files ?? [])
              .map((f) => f.filename)
              .filter((f): f is string => typeof f === 'string');
          } catch {
            // Leave filesChanged empty rather than dropping the commit.
          }
        }),
      );

      return ordered;
    },

    describe: (): string => `github:${owner}/${repo}@${baseBranch}`,
  };
}

/**
 * Picks the source for a repo mapping: a local checkout when one is configured,
 * otherwise the GitHub API. GitHub is the default because the agent generally
 * does not have the target repo on disk — and reading the wrong disk is worse
 * than a network call.
 */
export function createRepoSource(
  client: GitHubContentClient,
  mapping: GitHubRepoMapping,
): RepoSource {
  return mapping.repoRoot
    ? createLocalRepoSource(mapping.repoRoot)
    : createGitHubRepoSource(client, mapping);
}

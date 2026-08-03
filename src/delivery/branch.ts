import type { Octokit } from '@octokit/rest';
import { parseUnifiedDiff, applyHunks } from './patch.js';

export interface BranchOptions {
  owner: string;
  repo: string;
  baseBranch: string;
  issueId: string;
  slug: string;
}

export async function createFixBranch(octokit: Octokit, options: BranchOptions): Promise<string> {
  const { owner, repo, baseBranch, issueId, slug } = options;

  // Get the SHA of the base branch tip
  const { data: ref } = await octokit.git.getRef({
    owner,
    repo,
    ref: `heads/${baseBranch}`,
  });

  const branchName = `fix/${issueId}-${sanitizeSlug(slug)}`;

  await octokit.git.createRef({
    owner,
    repo,
    ref: `refs/heads/${branchName}`,
    sha: ref.object.sha,
  });

  return branchName;
}

export async function applyDiffToBranch(
  octokit: Octokit,
  options: {
    owner: string;
    repo: string;
    branch: string;
    diff: string;
    commitMessage: string;
  },
): Promise<void> {
  const { owner, repo, branch, diff, commitMessage } = options;

  const changedFiles = parseUnifiedDiff(diff);

  // Get the latest commit on the branch
  const { data: branchData } = await octokit.repos.getBranch({ owner, repo, branch });
  const baseTreeSha = branchData.commit.commit.tree.sha;
  const parentSha = branchData.commit.sha;

  // Build tree entries
  const treeItems: Array<{
    path: string;
    mode: '100644';
    type: 'blob';
    content?: string;
    sha?: null;
  }> = [];

  for (const file of changedFiles) {
    if (file.deleted) {
      treeItems.push({ path: file.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }

    // Hunks describe a window of the file, so they have to be applied to the
    // current content — otherwise everything outside the window is lost.
    const original = file.isNew
      ? ''
      : await readFileAtBranch(octokit, { owner, repo, branch, path: file.path });

    treeItems.push({
      path: file.path,
      mode: '100644',
      type: 'blob',
      content: applyHunks(original, file.hunks),
    });
  }

  if (treeItems.length === 0) return;

  const { data: newTree } = await octokit.git.createTree({
    owner,
    repo,
    base_tree: baseTreeSha,
    tree: treeItems,
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner,
    repo,
    message: commitMessage,
    tree: newTree.sha,
    parents: [parentSha],
  });

  await octokit.git.updateRef({
    owner,
    repo,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}

interface RawContent {
  type?: string;
  content?: string;
}

/** Current content of a file on the branch, or '' when it is not there yet. */
async function readFileAtBranch(
  octokit: Octokit,
  options: { owner: string; repo: string; branch: string; path: string },
): Promise<string> {
  const { owner, repo, branch, path } = options;

  let data: unknown;
  try {
    ({ data } = await octokit.repos.getContent({ owner, repo, path, ref: branch }));
  } catch {
    // A diff against a file that is not in the repo is treated as a new file.
    return '';
  }

  if (typeof data !== 'object' || data === null || Array.isArray(data)) return '';
  const content = data as RawContent;
  if (content.type !== 'file' || typeof content.content !== 'string') return '';

  return Buffer.from(content.content, 'base64').toString('utf-8');
}

function sanitizeSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
}

import { extname } from 'path';
import type { StackFrame } from '../types.js';

const EXTENSION_TO_LANGUAGE: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.rb': 'ruby',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.rs': 'rust',
  '.cs': 'csharp',
  '.php': 'php',
};

/**
 * Repo-relative paths from a stack trace, in the order they should be read:
 * in-app frames first, then the rest, deduplicated.
 *
 * This is deliberately pure — it decides *which* paths are interesting, while
 * reading them belongs to a RepoSource. Keeping the two apart is what stops
 * frame paths from being resolved against whatever happens to be on local disk.
 */
export function selectFramePaths(frames: StackFrame[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];

  const inApp = frames.filter((f) => f.inApp && f.filename);
  const outOfApp = frames.filter((f) => !f.inApp && f.filename);

  for (const frame of [...inApp, ...outOfApp]) {
    if (!frame.filename) continue;

    const normalized = normalizeFilename(frame.filename);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }

  return paths;
}

export function languageForPath(path: string): string {
  return EXTENSION_TO_LANGUAGE[extname(path)] ?? 'text';
}

export function normalizeFilename(filename: string): string {
  // Strip common prefixes added by bundlers/transpilers
  return filename
    .replace(/^\.\//, '')
    .replace(/^\/app\//, '')
    .replace(/^app\//, '')
    .replace(/^\/?src\//, 'src/')
    .replace(/\?.*$/, ''); // Strip query strings from webpack/bundler paths
}

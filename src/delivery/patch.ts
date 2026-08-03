/**
 * Minimal unified-diff parser and applier.
 *
 * This exists because a diff hunk describes a *window* of a file, not the whole
 * file. Reconstructing "the new file" from hunk lines alone silently truncates
 * everything outside the window — so hunks have to be applied against the
 * original content, which is what this does.
 *
 * Context lines are verified rather than assumed. A mismatch throws: refusing to
 * deliver is recoverable, committing a corrupted file is not.
 */

export interface Hunk {
  oldStart: number;
  newStart: number;
  /** Exactly the lines belonging to this hunk, per its header counts. */
  lines: string[];
}

export interface FileDiff {
  path: string;
  deleted: boolean;
  isNew: boolean;
  hunks: Hunk[];
}

export class PatchError extends Error {}

export function parseUnifiedDiff(diff: string): FileDiff[] {
  const sections = diff.split(/^diff --git /m).filter((s) => s.trim());
  const files: FileDiff[] = [];

  for (const section of sections) {
    const headerMatch = /^a\/.+? b\/(.+)\n/.exec(section);
    if (!headerMatch?.[1]) continue;

    const path = headerMatch[1].trim();
    const deleted = /^deleted file mode/m.test(section);
    const isNew = /^new file mode/m.test(section) || /^--- \/dev\/null$/m.test(section);

    files.push({ path, deleted, isNew, hunks: deleted ? [] : parseHunks(section) });
  }

  return files;
}

function parseHunks(section: string): Hunk[] {
  const lines = section.split('\n');
  const hunks: Hunk[] = [];

  let current: Hunk | null = null;
  // Remaining lines this hunk still expects, from its header counts. Without
  // these, the trailing '' that split('\n') leaves behind — and anything after
  // the hunk — would be mistaken for a blank context line.
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      current = { oldStart: Number(header[1]), newStart: Number(header[3]), lines: [] };
      // A missing count means 1, per the unified diff format.
      oldRemaining = header[2] === undefined ? 1 : Number(header[2]);
      newRemaining = header[4] === undefined ? 1 : Number(header[4]);
      hunks.push(current);
      continue;
    }

    if (!current || (oldRemaining <= 0 && newRemaining <= 0)) continue;
    // File headers can appear before the first hunk; ignore them defensively.
    if (line.startsWith('+++') || line.startsWith('---')) continue;

    // "\ No newline at end of file" annotates the previous line, counting for
    // neither side.
    if (line.startsWith('\\')) {
      current.lines.push(line);
      continue;
    }

    const marker = line[0];
    if (marker === '+') {
      newRemaining--;
    } else if (marker === '-') {
      oldRemaining--;
    } else {
      // Context, including a blank line whose single leading space was stripped.
      oldRemaining--;
      newRemaining--;
    }

    current.lines.push(line);
  }

  return hunks;
}

/**
 * Applies hunks to the original file content and returns the new content.
 *
 * @throws {PatchError} when a hunk's context does not match the original.
 */
export function applyHunks(original: string, hunks: Hunk[]): string {
  const endsWithNewline = original.endsWith('\n');
  const originalLines = original === '' ? [] : original.replace(/\n$/, '').split('\n');

  const result: string[] = [];
  let cursor = 0; // 0-based index into originalLines

  for (const hunk of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    const hunkStart = Math.max(0, hunk.oldStart - 1);

    if (hunkStart < cursor) {
      throw new PatchError(`Overlapping hunks at line ${String(hunk.oldStart)}`);
    }

    // Copy the untouched lines between the previous hunk and this one.
    result.push(...originalLines.slice(cursor, hunkStart));
    cursor = hunkStart;

    for (const line of hunk.lines) {
      // "\ No newline at end of file" carries no content.
      if (line.startsWith('\\')) continue;

      const marker = line[0];

      if (marker === '+') {
        result.push(line.slice(1));
        continue;
      }

      // A blank context line often arrives as '' because the single leading
      // space was stripped as trailing whitespace.
      const text = line === '' ? '' : line.slice(1);
      const actual = originalLines[cursor];

      if (actual === undefined) {
        throw new PatchError(`Hunk at line ${String(hunk.oldStart)} runs past the end of the file`);
      }
      if (actual !== text) {
        throw new PatchError(
          `Context mismatch at line ${String(cursor + 1)}: ` +
            `expected ${JSON.stringify(text)}, found ${JSON.stringify(actual)}`,
        );
      }

      cursor++;
      if (marker !== '-') result.push(text);
    }
  }

  result.push(...originalLines.slice(cursor));

  const content = result.join('\n');
  return endsWithNewline || original === '' ? `${content}\n` : content;
}

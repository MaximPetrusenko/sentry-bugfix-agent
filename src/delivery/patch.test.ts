import { describe, it, expect } from 'vitest';
import { parseUnifiedDiff, applyHunks, PatchError } from './patch.js';

const FILE = `import { assert } from './assert.js';

export function divide(a: number, b: number): number {
  if (typeof a !== 'number') {
    throw new TypeError('a must be a number');
  }
  return a / b;
}

export function multiply(a: number, b: number): number {
  return a * b;
}
`;

const DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -4,7 +4,7 @@ export function divide(a: number, b: number): number {
   if (typeof a !== 'number') {
     throw new TypeError('a must be a number');
   }
-  return a / b;
+  return b === 0 ? 0 : a / b;
 }

 export function multiply(a: number, b: number): number {
`;

describe('parseUnifiedDiff', () => {
  it('extracts the changed path', () => {
    expect(parseUnifiedDiff(DIFF).map((f) => f.path)).toEqual(['src/math.ts']);
  });

  it('reads only the lines the hunk header accounts for', () => {
    const [file] = parseUnifiedDiff(DIFF);
    // 7 old lines: 6 context + 1 removed, plus the 1 added line.
    expect(file?.hunks[0]?.lines).toHaveLength(8);
  });

  it('records the hunk start line', () => {
    expect(parseUnifiedDiff(DIFF)[0]?.hunks[0]?.oldStart).toBe(4);
  });

  it('flags a deleted file and skips its hunks', () => {
    const [file] = parseUnifiedDiff(
      `diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null\n`,
    );

    expect(file?.deleted).toBe(true);
    expect(file?.hunks).toEqual([]);
  });

  it('flags a new file', () => {
    const [file] = parseUnifiedDiff(
      `diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;\n`,
    );

    expect(file?.isNew).toBe(true);
  });

  it('handles several files in one diff', () => {
    const paths = parseUnifiedDiff(
      `${DIFF}diff --git a/src/other.ts b/src/other.ts\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n`,
    ).map((f) => f.path);

    expect(paths).toEqual(['src/math.ts', 'src/other.ts']);
  });

  it('treats a hunk header with no count as one line', () => {
    const [file] = parseUnifiedDiff(
      `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n`,
    );

    expect(file?.hunks[0]?.lines).toEqual(['-const x = 1;', '+const x = 2;']);
  });
});

describe('applyHunks', () => {
  it('keeps everything outside the hunk window', () => {
    const result = applyHunks(FILE, parseUnifiedDiff(DIFF)[0]?.hunks ?? []);

    // The bug this replaces truncated the file to just the hunk.
    expect(result).toContain("import { assert } from './assert.js';");
    expect(result).toContain('return a * b;');
  });

  it('applies the change itself', () => {
    const result = applyHunks(FILE, parseUnifiedDiff(DIFF)[0]?.hunks ?? []);

    expect(result).toContain('return b === 0 ? 0 : a / b;');
    expect(result).not.toContain('  return a / b;');
  });

  it('changes nothing else in the file', () => {
    const result = applyHunks(FILE, parseUnifiedDiff(DIFF)[0]?.hunks ?? []);

    expect(result).toBe(FILE.replace('  return a / b;', '  return b === 0 ? 0 : a / b;'));
  });

  it('preserves the trailing newline', () => {
    expect(applyHunks(FILE, parseUnifiedDiff(DIFF)[0]?.hunks ?? []).endsWith('\n')).toBe(true);
  });

  it('builds a new file from an empty original', () => {
    const hunks =
      parseUnifiedDiff(
        `diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;\n`,
      )[0]?.hunks ?? [];

    expect(applyHunks('', hunks)).toBe('export const a = 1;\nexport const b = 2;\n');
  });

  it('applies two hunks in the same file', () => {
    const original = 'a\nb\nc\nd\ne\nf\ng\nh\n';
    const hunks =
      parseUnifiedDiff(
        `diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -7,2 +7,2 @@\n g\n-h\n+H\n`,
      )[0]?.hunks ?? [];

    expect(applyHunks(original, hunks)).toBe('A\nb\nc\nd\ne\nf\ng\nH\n');
  });

  it('returns the original untouched when there are no hunks', () => {
    expect(applyHunks(FILE, [])).toBe(FILE);
  });

  it('refuses to apply a hunk whose context does not match', () => {
    const drifted = FILE.replace('  return a / b;', '  return a / (b as number);');

    expect(() => applyHunks(drifted, parseUnifiedDiff(DIFF)[0]?.hunks ?? [])).toThrow(PatchError);
  });

  it('refuses a hunk that runs past the end of the file', () => {
    const hunks =
      parseUnifiedDiff(
        `diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n b\n-c\n+C\n`,
      )[0]?.hunks ?? [];

    expect(() => applyHunks('a\n', hunks)).toThrow(PatchError);
  });

  it('handles a file with no trailing newline', () => {
    const hunks =
      parseUnifiedDiff(
        `diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+A\n\\ No newline at end of file\n`,
      )[0]?.hunks ?? [];

    expect(applyHunks('a', hunks)).toBe('A');
  });
});

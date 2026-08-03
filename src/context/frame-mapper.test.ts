import { describe, it, expect } from 'vitest';
import { selectFramePaths, languageForPath, normalizeFilename } from './frame-mapper.js';
import type { StackFrame } from '../types.js';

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

describe('normalizeFilename', () => {
  it('strips a leading ./', () => {
    expect(normalizeFilename('./src/app.ts')).toBe('src/app.ts');
  });

  it('strips the container /app/ prefix', () => {
    expect(normalizeFilename('/app/src/app.ts')).toBe('src/app.ts');
  });

  it('strips a bare app/ prefix', () => {
    expect(normalizeFilename('app/src/app.ts')).toBe('src/app.ts');
  });

  it('strips bundler query strings', () => {
    expect(normalizeFilename('src/app.ts?v=123')).toBe('src/app.ts');
  });

  it('leaves an already-relative path alone', () => {
    expect(normalizeFilename('lib/util.ts')).toBe('lib/util.ts');
  });
});

describe('selectFramePaths', () => {
  it('returns nothing for an empty stack', () => {
    expect(selectFramePaths([])).toEqual([]);
  });

  it('ignores frames with no filename', () => {
    expect(selectFramePaths([frame({ filename: null })])).toEqual([]);
  });

  it('puts in-app frames before the rest', () => {
    const paths = selectFramePaths([
      frame({ filename: 'node_modules/express/index.js', inApp: false }),
      frame({ filename: 'src/app.ts', inApp: true }),
    ]);

    expect(paths).toEqual(['node_modules/express/index.js', 'src/app.ts'].reverse());
  });

  it('deduplicates paths that normalize to the same file', () => {
    const paths = selectFramePaths([
      frame({ filename: '/app/src/app.ts' }),
      frame({ filename: './src/app.ts' }),
      frame({ filename: 'src/app.ts?v=9' }),
    ]);

    expect(paths).toEqual(['src/app.ts']);
  });

  it('preserves the order of distinct in-app frames', () => {
    const paths = selectFramePaths([
      frame({ filename: 'src/a.ts' }),
      frame({ filename: 'src/b.ts' }),
      frame({ filename: 'src/c.ts' }),
    ]);

    expect(paths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });
});

describe('languageForPath', () => {
  it.each([
    ['src/app.ts', 'typescript'],
    ['src/app.tsx', 'typescript'],
    ['src/app.js', 'javascript'],
    ['main.py', 'python'],
    ['main.go', 'go'],
    ['Foo.java', 'java'],
  ])('maps %s to %s', (path, expected) => {
    expect(languageForPath(path)).toBe(expected);
  });

  it('falls back to text for unknown extensions', () => {
    expect(languageForPath('README.md')).toBe('text');
  });
});

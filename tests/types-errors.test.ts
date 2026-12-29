import { describe, expect, it } from 'vitest';
import { BINARY, DELETED, historyError, isHistory, REWRITTEN, type Change, type CommitTuple, type History } from '../src/core/types';

function base(): History {
  return {
    version: 1,
    repo: 'repo',
    generatedAt: '2024-01-01T00:00:00.000Z',
    authors: ['Ann', 'Bob'],
    files: ['a.ts', 'b.png'],
    commits: [
      [100, 0, 'init', 'abc123', [[0, 3, 0], [1, -1, -1]]],
      [200, 1, 'mv', 'def456', [[1, 0, 0, 0], [0, 2, 1]]],
    ],
  };
}

describe('historyError exact diagnostics', () => {
  it('describes non-object and top-level shape failures', () => {
    expect(historyError(null)).toBe('not an object');
    expect(historyError(undefined)).toBe('not an object');
    expect(historyError(42)).toBe('not an object');
    expect(historyError('history')).toBe('not an object');
    expect(historyError([])).toBe('unsupported version');
    expect(historyError({ ...base(), version: 1.5 })).toBe('unsupported version');
    expect(historyError({ ...base(), repo: null })).toBe('repo must be a string');
    expect(historyError({ ...base(), authors: ['ok', 7] })).toBe('authors must be an array of strings');
    expect(historyError({ ...base(), files: null })).toBe('files must be an array of strings');
    expect(historyError({ ...base(), commits: 'none' })).toBe('commits must be an array');
  });

  it('reports the exact failing commit index and reason', () => {
    const cases: [string, (h: History) => void, string][] = [
      [
        '6-element commit tuple',
        (h) => ((h.commits[1] as unknown[]).push('extra'), undefined),
        'commit 1: not a 5-element array',
      ],
      [
        'non-array commit',
        (h) => (h.commits[1] = 'bad' as unknown as CommitTuple, undefined),
        'commit 1: not a 5-element array',
      ],
      [
        'infinite timestamp',
        (h) => (h.commits[1][0] = -Infinity, undefined),
        'commit 1: timestamp must be a finite number within Date range',
      ],
      [
        'timestamp one millisecond past Date range',
        (h) => (h.commits[0][0] = 8.64e12 + 1, undefined),
        'commit 0: timestamp must be a finite number within Date range',
      ],
      [
        'negative author index',
        (h) => (h.commits[1][1] = -1, undefined),
        'commit 1: author index -1 out of range',
      ],
      [
        'fractional author index',
        (h) => (h.commits[0][1] = 0.5, undefined),
        'commit 0: author index 0.5 out of range',
      ],
      [
        'author equal to author count',
        (h) => (h.commits[0][1] = 2, undefined),
        'commit 0: author index 2 out of range',
      ],
      [
        'non-string hash',
        (h) => ((h.commits[0] as unknown[])[3] = 99, undefined),
        'commit 0: message and hash must be strings',
      ],
      [
        'non-array changes',
        (h) => ((h.commits[0] as unknown[])[4] = {}, undefined),
        'commit 0: changes must be an array',
      ],
      [
        'null change',
        (h) => (h.commits[0][4][0] = null as unknown as Change, undefined),
        'commit 0: change is not a 3- or 4-element array',
      ],
      [
        '2-element change',
        (h) => (h.commits[0][4][0] = [0, 1] as unknown as Change, undefined),
        'commit 0: change is not a 3- or 4-element array',
      ],
      [
        '5-element change',
        (h) => (h.commits[0][4][0] = [0, 1, 2, 3, 4] as unknown as Change, undefined),
        'commit 0: change is not a 3- or 4-element array',
      ],
      [
        'negative file index',
        (h) => (h.commits[0][4][0][0] = -1, undefined),
        'commit 0: file index -1 out of range',
      ],
      [
        'file index equal to files length',
        (h) => (h.commits[0][4][0][0] = 2, undefined),
        'commit 0: file index 2 out of range',
      ],
      [
        'non-integer added count',
        (h) => (h.commits[0][4][0][1] = 2.25, undefined),
        'commit 0: line counts must be integers',
      ],
      [
        'half-binary added count',
        (h) => (h.commits[0][4][0] = [0, -1, 3], undefined),
        'commit 0: line counts must be >= 0 (or both -1 for binary)',
      ],
      [
        'half-binary deleted count',
        (h) => (h.commits[0][4][0] = [0, 3, -1], undefined),
        'commit 0: line counts must be >= 0 (or both -1 for binary)',
      ],
      [
        'rename source below REWRITTEN',
        (h) => (h.commits[0][4][0] = [0, 1, 0, -3], undefined),
        'commit 0: rename source -3 out of range',
      ],
      [
        'rename source equal to file count',
        (h) => (h.commits[0][4][0] = [0, 1, 0, 2], undefined),
        'commit 0: rename source 2 out of range',
      ],
      [
        'NaN rename source',
        (h) => (h.commits[0][4][0] = [0, 1, 0, Number.NaN], undefined),
        'commit 0: rename source NaN out of range',
      ],
      [
        'binary rewrite combination',
        (h) => (h.commits[0][4][0] = [0, BINARY, BINARY, REWRITTEN], undefined),
        'commit 0: rewritten file must have a line count',
      ],
    ];

    for (const [label, mutate, expected] of cases) {
      const h = base();
      mutate(h);
      expect(historyError(h), label).toBe(expected);
      expect(isHistory(h), label).toBe(false);
    }
  });

  it('accepts special from codes, int32 and Date extremes, and baseline metadata', () => {
    const h = base();
    h.baseline = true;
    h.commits = [
      [-8.64e12, 0, '', '', [[0, 0x7fffffff, 0x7fffffff], [1, BINARY, BINARY, DELETED]]],
      [8.64e12, 1, 'edge', 'ffffffffff', [[0, 0, 0, REWRITTEN], [1, 12, 3, -2], [0, 0, 0, DELETED]]],
    ];
    expect(historyError(h)).toBeNull();
    expect(isHistory(h)).toBe(true);

    const empty = { version: 1 as const, repo: '', generatedAt: '', authors: [], files: [], commits: [] };
    expect(historyError(empty)).toBeNull();
    expect(isHistory(empty)).toBe(true);
  });
});

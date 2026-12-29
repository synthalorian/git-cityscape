import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBrowser } from '../src/cli/serve';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

afterEach(() => {
  spawnMock.mockReset();
});

describe('openBrowser', () => {
  it('spawns the platform opener detached with stdio ignored, unrefs and handles async spawn errors', () => {
    let errorHandler: ((err: unknown) => void) | undefined;
    const child = {
      on: vi.fn((event: string, cb: (err: unknown) => void) => {
        if (event === 'error') errorHandler = cb;
        return child;
      }),
      unref: vi.fn(),
    };
    spawnMock.mockReturnValueOnce(child);

    const url = 'http://localhost:4173/?data=history.json';
    expect(() => openBrowser(url)).not.toThrow();

    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(cmd, args, { stdio: 'ignore', detached: true });
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(errorHandler).toBeTypeOf('function');
    expect(() => errorHandler!(new Error('spawn ENOENT'))).not.toThrow();
  });

  it('swallows synchronous spawn failures so printing the URL still succeeds', () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('sync spawn failure');
    });
    expect(() => openBrowser('http://127.0.0.1:1/')).not.toThrow();
  });
});

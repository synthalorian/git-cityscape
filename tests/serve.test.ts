import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveHistory } from '../src/cli/serve';

const history = { version: 1 as const, repo: 'r', generatedAt: '', authors: [], files: [], commits: [] };

async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('serveHistory', () => {
  let base: string;
  let root: string;
  let close: () => void;
  let origin: string;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'cityscape-serve-'));
    root = join(base, 'web');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<html></html>');
    writeFileSync(join(root, 'assets', 'app.js'), 'ok');
    writeFileSync(join(root, 'docs', 'index.html'), '<html>docs</html>');
    writeFileSync(join(root, 'blob.xyz'), 'xyz');
    writeFileSync(join(base, 'secret.txt'), 'top secret');
    mkdirSync(join(base, 'web-sibling'));
    writeFileSync(join(base, 'web-sibling', 'secret.txt'), 'sibling secret');
    if (process.platform !== 'win32') {
      symlinkSync(join(base, 'secret.txt'), join(root, 'secret'));
      symlinkSync(base, join(root, 'up'));
      symlinkSync(join(root, 'assets', 'app.js'), join(root, 'inside.js'));
    }
    const { server } = await serveHistory(history, { port: 0, webRoot: root });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });

  afterAll(() => {
    close?.();
    rmSync(base, { recursive: true, force: true });
  });

  it('serves files and history', async () => {
    expect(await (await fetch(`${origin}/assets/app.js`)).text()).toBe('ok');
    expect((await (await fetch(`${origin}/history.json`)).json()).repo).toBe('r');
  });

  it.skipIf(process.platform === 'win32')('serves internal symlinks and refuses symlinks outside the web root', async () => {
    expect(await (await fetch(`${origin}/inside.js`)).text()).toBe('ok');
    for (const path of ['/secret', '/up/secret.txt', '/up%2fsecret.txt']) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain('top secret');
    }
    expect((await fetch(`${origin}/missing.js`)).status).toBe(404);
  });

  it('returns a reachable url using the actual bound port when port 0 is requested', async () => {
    const { server, url } = await serveHistory(history, { port: 0, webRoot: root });
    try {
      const u = new URL(url);
      expect(u.protocol).toBe('http:');
      expect(u.hostname).toBe('localhost');
      expect(u.port).not.toBe('0');
      expect(u.searchParams.get('data')).toBe('history.json');
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<html></html>');
      expect((await (await fetch(new URL('/history.json', url))).json()).repo).toBe('r');
    } finally {
      await stop(server);
    }
  });

  it('brackets IPv6 hosts in the returned url', async (ctx) => {
    let listening: Awaited<ReturnType<typeof serveHistory>>;
    try {
      listening = await serveHistory(history, { port: 0, host: '::1', webRoot: root });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL' || code === 'EINVAL') return ctx.skip();
      throw err;
    }
    const { server, url } = listening;
    try {
      expect(url).toMatch(/^http:\/\/\[::1\]:\d+\/\?data=history\.json$/);
      expect(await (await fetch(url)).text()).toBe('<html></html>');
    } finally {
      await stop(server);
    }
  });

  it('negotiates gzip case-insensitively and respects q=0 refusals', async () => {
    for (const enc of ['gzip', 'GZIP', 'br, gzip;q=0.5']) {
      const res = await fetch(`${origin}/history.json`, { headers: { 'accept-encoding': enc } });
      expect(res.headers.get('content-encoding')).toBe('gzip');
      expect((await res.json()).repo).toBe('r');
    }
    for (const enc of ['identity', 'gzip;q=0', 'gzip; q=0.0, deflate', 'xgzip']) {
      const res = await fetch(`${origin}/history.json`, { headers: { 'accept-encoding': enc } });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect((await res.json()).repo).toBe('r');
    }
  });

  it('answers malformed URI escapes with 400 and keeps serving', async () => {
    for (const path of ['/%ZZ', '/%E0%A4%A']) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Bad request');
    }
    expect((await fetch(`${origin}/a%00b`)).status).toBe(404);
    expect(await (await fetch(`${origin}/assets/app.js`)).text()).toBe('ok');
  });

  it('blocks encoded traversal outside root and outside prefix-siblings', async () => {
    for (const path of ['/%2e%2e%2fsecret.txt', '/..%2fweb-sibling%2fsecret.txt']) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).not.toContain('top secret');
      expect(body).not.toContain('sibling secret');
    }
  });

  it('serves directory index files and falls back to octet-stream for unknown extensions', async () => {
    expect(await (await fetch(`${origin}/docs/`)).text()).toBe('<html>docs</html>');
    expect((await fetch(`${origin}/docs`)).status).toBe(404);
    const res = await fetch(`${origin}/blob.xyz`);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(await res.text()).toBe('xyz');
  });

  it('throws before listening when the web root has no index.html', async () => {
    await expect(serveHistory(history, { port: 0, webRoot: base })).rejects.toThrow(/Web app not found/);
  });
});

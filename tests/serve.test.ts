import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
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

  it('serves exact MIME types and preserves binary bytes for static assets', async () => {
    const dir = join(root, 'mime-cases');
    mkdirSync(dir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a]);
    const woffBytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x80, 0xfe]);
    writeFileSync(join(dir, 'page.html'), '<p>hi</p>');
    writeFileSync(join(dir, 'mod.mjs'), 'export default 1;');
    writeFileSync(join(dir, 'style.css'), 'body{}');
    writeFileSync(join(dir, 'data.json'), '{"k":1}');
    writeFileSync(join(dir, 'icon.svg'), '<svg/>');
    writeFileSync(join(dir, 'pic.png'), pngBytes);
    writeFileSync(join(dir, 'fav.ico'), Buffer.from([0, 0, 1, 0]));
    writeFileSync(join(dir, 'font.woff2'), woffBytes);
    writeFileSync(join(dir, 'app.js.map'), '{"version":3}');
    writeFileSync(join(dir, 'script.js'), 'let x=1;');

    const cases: [string, string][] = [
      ['page.html', 'text/html; charset=utf-8'],
      ['mod.mjs', 'text/javascript; charset=utf-8'],
      ['style.css', 'text/css; charset=utf-8'],
      ['data.json', 'application/json; charset=utf-8'],
      ['icon.svg', 'image/svg+xml'],
      ['pic.png', 'image/png'],
      ['fav.ico', 'image/x-icon'],
      ['font.woff2', 'font/woff2'],
      ['app.js.map', 'application/json; charset=utf-8'],
      ['script.js', 'text/javascript; charset=utf-8'],
    ];
    for (const [name, mime] of cases) {
      const res = await fetch(`${origin}/mime-cases/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('content-type'), name).toBe(mime);
    }
    expect(Buffer.from(await (await fetch(`${origin}/mime-cases/pic.png`)).arrayBuffer())).toEqual(pngBytes);
    expect(Buffer.from(await (await fetch(`${origin}/mime-cases/font.woff2`)).arrayBuffer())).toEqual(woffBytes);
  });

  it('ignores query strings, serves in-root dot segments and sets no-store JSON headers', async () => {
    const withQuery = await fetch(`${origin}/assets/app.js?cache=bust&v=2#frag`);
    expect(withQuery.status).toBe(200);
    expect(await withQuery.text()).toBe('ok');

    const hist = await fetch(`${origin}/history.json?download=1`);
    expect(hist.status).toBe(200);
    expect(hist.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(hist.headers.get('cache-control')).toBe('no-store');
    expect((await hist.json()).repo).toBe('r');

    expect(await (await fetch(`${origin}/assets/../index.html`)).text()).toBe('<html></html>');
    expect(await (await fetch(`${origin}/assets%2f..%2findex.html`)).text()).toBe('<html></html>');
    expect((await fetch(`${origin}/assets%2f..%2f..%2fsecret.txt`)).status).toBe(403);
  });

  it('honors additional accept-encoding parameter and case forms', async () => {
    for (const enc of ['deflate, GZip ; Q=1', 'gzip;foo=1;q=0.2', 'gzip;q=0, gzip;q=0.5', 'gzip;q=1e-3']) {
      const res = await fetch(`${origin}/history.json`, { headers: { 'accept-encoding': enc } });
      expect(res.headers.get('content-encoding'), enc).toBe('gzip');
    }
    for (const enc of ['gzip;q=0.000', 'gzip;q=-1', 'gzip;q=abc', 'gzip;foo=1;q=0', 'deflate, *;q=1', '']) {
      const res = await fetch(`${origin}/history.json`, { headers: { 'accept-encoding': enc } });
      expect(res.headers.get('content-encoding'), enc).toBeNull();
      expect((await res.json()).repo).toBe('r');
    }
  });

  it('rejects with EADDRINUSE on a busy port and can bind it once released', async () => {
    const blocker = createTcpServer();
    await new Promise<void>((ok, fail) => {
      blocker.once('error', fail);
      blocker.listen(0, '127.0.0.1', () => ok());
    });
    const busyPort = (blocker.address() as AddressInfo).port;
    try {
      let err: unknown;
      try {
        await serveHistory(history, { port: busyPort, host: '127.0.0.1', webRoot: root });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as NodeJS.ErrnoException).code).toBe('EADDRINUSE');
    } finally {
      await new Promise<void>((ok) => blocker.close(() => ok()));
    }

    const { server, url } = await serveHistory(history, { port: busyPort, host: '127.0.0.1', webRoot: root });
    try {
      expect(new URL(url).port).toBe(String(busyPort));
      expect(await (await fetch(`${url.replace('/?data=history.json', '/history.json')}`)).json()).toEqual(
        expect.objectContaining({ repo: 'r' }),
      );
    } finally {
      await stop(server);
    }
  });

  it('formats wildcard and explicit host names in the advertised url', async () => {
    const wildcard = await serveHistory(history, { port: 0, host: '0.0.0.0', webRoot: root });
    try {
      const u = new URL(wildcard.url);
      expect(u.hostname).toBe('localhost');
      expect(u.port).not.toBe('0');
      expect(u.search).toBe('?data=history.json');
      expect(await (await fetch(wildcard.url)).text()).toBe('<html></html>');
    } finally {
      await stop(wildcard.server);
    }

    const named = await serveHistory(history, { port: 0, host: 'localhost', webRoot: root });
    try {
      expect(named.url.startsWith('http://localhost:')).toBe(true);
      expect(await (await fetch(named.url)).text()).toBe('<html></html>');
    } finally {
      await stop(named.server);
    }
  });
});

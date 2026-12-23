import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT, removeDir, startServer, tempDir } from './helpers/util.mjs';

const read = (f) => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');

test('the page can only run its own script file', async () => {
  const home = tempDir();
  const srv = await startServer(home);
  try {
    for (const [url, type] of [['/', 'text/html'], ['/app.js', 'application/javascript'], ['/app.css', 'text/css']]) {
      const res = await fetch(srv.base + url);
      assert.equal(res.status, 200, url);
      assert.ok(res.headers.get('content-type').startsWith(type));
      const csp = res.headers.get('content-security-policy');
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'self';/);
      assert.doesNotMatch(csp, /unsafe/);
    }
    assert.equal((await fetch(`${srv.base}/..%2fpackage.json`)).status, 404);
  } finally {
    await srv.stop();
    removeDir(home);
  }
});

test('nothing in the page needs inline code, and agent text is never treated as HTML', () => {
  const html = read('index.html');
  const js = read('app.js');
  assert.doesNotMatch(html, /\son[a-z]+=|\sstyle=|<style|<script(?![^>]*\ssrc=)/i);
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of js.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(id), `#${id} is missing from the page`);
});

test('topics and blocked tasks are available to the dashboard', async () => {
  const home = tempDir();
  const srv = await startServer(home);
  try {
    await srv.post('/api/messages', { topic: 'one', body: 'a', sync: false });
    await srv.post('/api/messages', { topic: 'two', body: 'b', sync: false });
    await srv.post('/api/messages', { topic: 'one', body: 'c', sync: false });
    assert.deepEqual((await srv.get('/api/topics')).topics.map((t) => [t.topic, t.count]).sort(), [['one', 2], ['two', 1]]);
    await srv.post('/api/tasks', { title: 'T', status: 'blocked', blockers: ['needs an answer'] });
    const item = (await srv.get('/api/status')).attention[0];
    assert.deepEqual([item.type, item.detail], ['blocked', 'needs an answer']);
  } finally {
    await srv.stop();
    removeDir(home);
  }
});

test('every part of the hub reports the version in package.json', async () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const home = tempDir();
  const srv = await startServer(home);
  try {
    assert.equal((await srv.get('/api/health')).version, version);
    assert.ok(fs.readFileSync(path.join(ROOT, 'src', 'mcp_server.mjs'), 'utf8').includes('version: HUB_VERSION'));
  } finally {
    await srv.stop();
    removeDir(home);
  }
});

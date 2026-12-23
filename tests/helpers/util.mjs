import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function tempDir(prefix = 'agent-hub-t-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(p) {
  try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// A stand-in CLI. The real agents are never called by the tests.
export function makeFakeCli(dir, name, script) {
  const js = path.join(dir, `${name}-fake.mjs`);
  fs.writeFileSync(js, script, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, name);
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return sh;
}

export async function startServer(home, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'http_server.mjs')], {
    env: {
      ...process.env,
      AGENT_HUB_HOME: home,
      AGENT_HUB_DB_PATH: path.join(home, 'hub.db'),
      AGENT_HUB_PORT: String(port),
      AGENT_HUB_DEVICE_ID: 'http-test-dev',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    try { ready = (await fetch(`${base}/api/health`)).ok; } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) { child.kill(); throw new Error(`Server did not start: ${log}`); }
  const post = async (url, body, method = 'POST') => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const get = async (url) => (await fetch(base + url)).json();
  const stop = async () => {
    const gone = new Promise((r) => child.once('exit', r));
    child.kill();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
  };
  return { port, base, child, post, get, stop };
}

// fetch() will not send a forged Host header, so use the raw client.
export function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function waitFor(fn, { timeoutMs = 10000, everyMs = 100, label = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export function runModule(code, args = []) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  const done = new Promise((resolve) => child.once('close', (code2) => resolve({ code: code2, out, err })));
  return { child, done, output: () => out };
}

export const srcUrl = (f) => pathToFileURL(path.join(ROOT, 'src', f)).href;

// Every place where an app keeps its settings, inside a test folder. Leaving one out would let a test change the user's real settings.
export const homeEnv = (home) => ({ USERPROFILE: home, HOME: home, LOCALAPPDATA: path.join(home, 'local'), APPDATA: path.join(home, 'roaming') });

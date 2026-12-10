// 合奏台静态服务器 + 流分析 API（零依赖，node:http）。
//   GET  /                 合奏台页面
//   GET  /src/*            核心模块（浏览器直接 import 同一份引擎）
//   GET  /data/*           样例流、鼓手记录、纸谱、实录与分鼓 WAV
//   POST /api/analyze      请求体为原始流字节；返回引擎归因 JSON
//                          ?compare=1 时与 data/drummer-record.json 逐锤比对
//   GET  /api/health       健康检查

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { join, normalize, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FrameParser } from './src/protocol.mjs';
import { EnsembleEngine } from './src/engine.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..');
const WEB_DIR = join(ROOT, 'web');
const RECORD_PATH = join(ROOT, 'data', 'drummer-record.json');
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';
const MAX_BODY = 128 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.wav': 'audio/wav',
  '.stream': 'application/octet-stream',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function safePath(base, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const filePath = normalize(join(base, decoded));
  if (filePath !== base && !filePath.startsWith(base + (process.platform === 'win32' ? '\\' : '/'))) return null;
  return filePath;
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath.split('?')[0];
  if (rel === '/') rel = '/index.html';
  let base;
  if (rel.startsWith('/src/') || rel.startsWith('/data/')) base = ROOT;
  else base = WEB_DIR;
  const filePath = safePath(base, rel);
  if (!filePath) { res.writeHead(403); res.end('forbidden'); return; }
  if (!existsSync(filePath) || !statIsFile(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found: ' + rel);
    return;
  }
  const data = await readFile(filePath);
  const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'cache-control': rel.startsWith('/data/') ? 'no-cache' : 'no-store' });
  res.end(data);
}

function statIsFile(p) { try { return statSync(p).isFile(); } catch { return false; } }

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function analyzeStreamBytes(bytes, { compare = false } = {}) {
  const parser = new FrameParser();
  const engine = new EnsembleEngine();
  const frames = parser.push(bytes);
  for (const frame of frames) engine.handleFrame(frame);
  const report = engine.report();
  const result = {
    ok: true,
    frameCount: frames.length,
    parserErrors: parser.errors,
    ...report,
  };
  if (compare && existsSync(RECORD_PATH)) {
    const record = JSON.parse(await readFile(RECORD_PATH, 'utf8'));
    const mismatches = [];
    for (const expected of record.hits) {
      const actual = engine.hits[expected.seq - 1];
      if (!actual) { mismatches.push({ seq: expected.seq, problem: 'missing' }); continue; }
      if (actual.drum !== expected.drum || actual.tsMs !== expected.tsMs || actual.note !== expected.note ||
          actual.channel !== expected.channel || actual.epoch !== expected.mappingEpoch) {
        mismatches.push({ seq: expected.seq, expected, actual: {
          drum: actual.drum, tsMs: actual.tsMs, note: actual.note, channel: actual.channel, epoch: actual.epoch } });
      }
    }
    result.comparison = {
      recordHits: record.totalHits,
      engineHits: engine.hits.length,
      matched: record.totalHits - mismatches.length,
      mismatches,
      trap: record.trap,
    };
  }
  return result;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'ensemble-stage', uptime: process.uptime() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/analyze') {
        const body = await readBody(req);
        const result = await analyzeStreamBytes(body, { compare: url.searchParams.get('compare') === '1' });
        sendJson(res, 200, result);
        return;
      }
      if (req.method === 'GET') {
        await serveStatic(req, res, url.pathname);
        return;
      }
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`合奏台已启动: http://localhost:${PORT}/  (绑定 ${HOST}:${PORT})`);
    console.log(`样例纸谱: http://localhost:${PORT}/data/paper-score.svg`);
  });
}

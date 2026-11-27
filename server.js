#!/usr/bin/env node
/* ============================================================
 * UniChat 本地网关（零依赖，Node 18+）
 *   启动：node server.js
 *   打开：http://127.0.0.1:18924
 *
 * 功能：
 *   1) 托管网站静态文件（index.html）
 *   2) /proxy?url=<目标> 跨域转发任意 AI API（支持 SSE 流式输出）
 *
 * 用途：解决「AI 接口不允许浏览器直连（CORS）」的问题。
 * 网站设置里把「跨域网关」填成本服务地址即可，所有请求经本地转发。
 * ============================================================ */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const ROOT = __dirname;
const BASE_PORT = Number(process.env.PORT) || 18924;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  // Chrome 私有网络访问（PNA）：网页（含 https 页面）访问 127.0.0.1 时，
  // 浏览器预检会带 Access-Control-Request-Private-Network: true，
  // 响应必须回这个头，否则预检失败 → 前端报「网关已启用但无法连接」
  'Access-Control-Allow-Private-Network': 'true',
};

// 逐跳头（由 HTTP 层自行处理，不能原样转发）
const HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailers',
]);

function serveStatic(req, res) {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, CORS);
    res.end('not found');
    return;
  }
  const ext = path.extname(file);
  const type =
    ext === '.html' ? 'text/html; charset=utf-8' :
    ext === '.js' ? 'text/javascript; charset=utf-8' :
    ext === '.css' ? 'text/css; charset=utf-8' :
    ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream';
  res.writeHead(200, Object.assign({ 'Content-Type': type }, CORS));
  fs.createReadStream(file).pipe(res);
}

function proxy(req, res, targetStr) {
  let target;
  try { target = new URL(targetStr); } catch (e) {
    res.writeHead(400, CORS);
    res.end(JSON.stringify({ error: { message: '网关参数无效：url 必须是完整 http(s) 地址' } }));
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    res.writeHead(400, CORS);
    res.end(JSON.stringify({ error: { message: '网关仅支持 http/https 目标' } }));
    return;
  }

  // 转发请求头（去掉逐跳头与 host）
  const reqHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP.has(key) || key === 'host') continue;
    reqHeaders[k] = v;
  }

  const mod = target.protocol === 'https:' ? https : http;
  const preq = mod.request(target, { method: req.method, headers: reqHeaders }, pres => {
    const resHeaders = {};
    for (const [k, v] of Object.entries(pres.headers)) {
      const lk = k.toLowerCase();
      if (HOP.has(lk)) continue;
      // CORS 头必须由网关唯一发出：上游若也带 Access-Control-*，
      // 会和网关的合并成两份（如 '*, *'），Chrome 会直接拒收整个响应
      if (lk.startsWith('access-control-')) continue;
      resHeaders[k] = v;
    }
    res.writeHead(pres.statusCode, Object.assign(resHeaders, CORS));
    pres.pipe(res); // 流式透传（SSE 不缓冲）
  });

  preq.on('error', err => {
    if (!res.headersSent) {
      res.writeHead(502, Object.assign({ 'Content-Type': 'application/json' }, CORS));
    }
    res.end(JSON.stringify({ error: { message: '网关转发失败（目标不可达）：' + err.message } }));
  });

  // 浏览器中断（如点停止）时同步断开上游连接
  res.on('close', () => preq.destroy());
  req.pipe(preq);
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    // 预检：回显站点请求的头，确保 Authorization / x-api-key 等都能通过
    const h = Object.assign({}, CORS);
    const requested = req.headers['access-control-request-headers'];
    if (requested) h['Access-Control-Allow-Headers'] = requested;
    res.writeHead(204, h);
    res.end();
    return;
  }

  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/__gateway') {
    // 网关自检：网站用它自动检测「页面正由网关托管」
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, CORS));
    res.end(JSON.stringify({ ok: true, name: 'unicat-gateway' }));
    return;
  }
  if (u.pathname === '/proxy') {
    proxy(req, res, u.searchParams.get('url') || '');
    return;
  }
  serveStatic(req, res);
});

function listen(port, retriesLeft) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && retriesLeft > 0) {
      listen(port + 1, retriesLeft - 1);
    } else {
      console.error('[UniChat] 启动失败：' + err.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('──────────────────────────────────────────');
    console.log('  UniChat 站点 + 跨域网关已启动');
    console.log('  打开网站：http://127.0.0.1:' + port);
    console.log('  网关地址（填入 API 设置）：http://127.0.0.1:' + port);
    console.log('  停止：Ctrl+C');
    console.log('──────────────────────────────────────────');
  });
}
listen(BASE_PORT, 10);

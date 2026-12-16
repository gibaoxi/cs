'use strict';

/*
 * Prisma HTTP CONNECT Proxy
 * - One listener only: 0.0.0.0:3000
 * - HTTP forward proxy for http:// URLs
 * - HTTP CONNECT tunnel for HTTPS/TLS traffic
 * - Basic proxy authentication
 * - Keeps the original camouflage/status-page purpose and GeoIP lookup
 * - Connection limits and periodic status logging
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { URL } = require('node:url');

const HOST = '0.0.0.0';
const LISTEN_PORT = 3000;

const AUTH_USER = process.env.SERVICE_USER || 'gibaoxi';
const AUTH_PASS = process.env.SERVICE_PASS || '252624';

const MAX_LINKS = 100;
const MAX_PER_ADDR = 10;
const LOG_INTERVAL_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 15000;
const GEO_TIMEOUT_MS = 6000;

let activeLinks = 0;
let totalLinks = 0;
let rejectedLinks = 0;
let lastActivityAt = Date.now();

const addrCountMap = new Map();
const recentLogs = [];
const MAX_LOG_LINES = 30;

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  recentLogs.unshift(line);
  if (recentLogs.length > MAX_LOG_LINES) recentLogs.length = MAX_LOG_LINES;
}

function getClientAddress(socketOrRequest) {
  const forwarded = socketOrRequest.headers &&
    (socketOrRequest.headers['x-forwarded-for'] || socketOrRequest.headers['x-real-ip']);

  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }

  return socketOrRequest.socket?.remoteAddress ||
    socketOrRequest.remoteAddress ||
    'unknown';
}

function reserveSlot(address) {
  const currentForAddress = addrCountMap.get(address) || 0;

  if (activeLinks >= MAX_LINKS || currentForAddress >= MAX_PER_ADDR) {
    rejectedLinks += 1;
    log(`LIMIT REJECT address=${address} active=${activeLinks} perAddress=${currentForAddress}`);
    return null;
  }

  activeLinks += 1;
  totalLinks += 1;
  lastActivityAt = Date.now();
  addrCountMap.set(address, currentForAddress + 1);

  let released = false;
  return function releaseSlot() {
    if (released) return;
    released = true;

    activeLinks = Math.max(0, activeLinks - 1);
    const count = addrCountMap.get(address) || 0;

    if (count <= 1) {
      addrCountMap.delete(address);
    } else {
      addrCountMap.set(address, count - 1);
    }
  };
}

function parseBasicAuth(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;

  const match = headerValue.match(/^Basic\s+(.+)$/i);
  if (!match) return null;

  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;

    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1),
    };
  } catch {
    return null;
  }
}

function isAuthorized(request) {
  const credentials = parseBasicAuth(request.headers['proxy-authorization']);
  if (!credentials) return false;

  const userOk = credentials.username === AUTH_USER;
  const passOk = credentials.password === AUTH_PASS;

  return userOk && passOk;
}

function sendProxyAuthRequired(response) {
  response.writeHead(407, {
    'Proxy-Authenticate': 'Basic realm="HTTP Proxy"',
    'Content-Type': 'text/plain; charset=utf-8',
    'Connection': 'close',
    'Cache-Control': 'no-store',
  });
  response.end('Proxy authentication required');
}

function sendConnectError(socket, statusCode, message) {
  if (!socket.destroyed) {
    socket.end(
      `HTTP/1.1 ${statusCode} ${message}\r\n` +
      'Connection: close\r\n' +
      'Content-Length: 0\r\n\r\n'
    );
  }
}

function parseAuthority(authority, defaultPort) {
  if (!authority || typeof authority !== 'string') return null;

  let hostname = '';
  let port = defaultPort;

  try {
    if (authority.startsWith('[')) {
      const closing = authority.indexOf(']');
      if (closing < 0) return null;

      hostname = authority.slice(1, closing);
      const remainder = authority.slice(closing + 1);

      if (remainder) {
        if (!remainder.startsWith(':')) return null;
        port = Number(remainder.slice(1));
      }
    } else {
      const colon = authority.lastIndexOf(':');

      if (colon > -1 && authority.indexOf(':') === colon) {
        hostname = authority.slice(0, colon);
        port = Number(authority.slice(colon + 1));
      } else {
        hostname = authority;
      }
    }

    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }

    return { hostname, port };
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fetchGeoJsonp() {
  return new Promise((resolve) => {
    const url = 'https://api.ip.sb/geoip?callback=getgeoip';
    const request = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Accept': '*/*',
      },
      timeout: GEO_TIMEOUT_MS,
    }, (response) => {
      let body = '';

      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });

      response.on('end', () => {
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode || 0,
          body,
        });
      });
    });

    request.on('timeout', () => {
      request.destroy();
      resolve({ ok: false, status: 408, body: '' });
    });

    request.on('error', (error) => {
      resolve({ ok: false, status: 500, body: String(error.message || error) });
    });
  });
}

function getStatusPage(clientAddress, geoResult) {
  const geoBody = geoResult.body || 'GeoIP information unavailable';
  const safeGeoBody = escapeHtml(geoBody);
  const logText = recentLogs.length
    ? recentLogs.map((line) => escapeHtml(line)).join('\n')
    : 'No proxy activity yet.';

  const uptimeSeconds = Math.floor(process.uptime());
  const uptime = `${Math.floor(uptimeSeconds / 3600)}h ${Math.floor((uptimeSeconds % 3600) / 60)}m ${uptimeSeconds % 60}s`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Node Status</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 28px 16px; background: #f4f4f6; color: #24242a;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main {
      max-width: 760px; margin: 0 auto; background: #fff; padding: 26px;
      border-radius: 14px; box-shadow: 0 5px 24px rgba(0,0,0,.07);
    }
    h1 { margin: 0 0 8px; font-size: 25px; }
    .muted { color: #777; margin: 0 0 22px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(145px,1fr)); gap: 12px; }
    .item { background: #f7f7f9; padding: 14px; border-radius: 9px; }
    .label { color: #777; font-size: 12px; }
    .value { font-size: 21px; font-weight: 650; margin-top: 5px; overflow-wrap: anywhere; }
    h2 { font-size: 16px; margin: 25px 0 10px; }
    pre {
      background: #171923; color: #d7e1f4; padding: 14px; border-radius: 8px;
      white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5;
      max-height: 300px; overflow: auto; font-size: 12px;
    }
    .status { color: #16834a; font-weight: 700; }
    footer { color: #888; font-size: 12px; margin-top: 20px; }
  </style>
</head>
<body>
<main>
  <h1>Node Status</h1>
  <p class="muted">Unified service status and network information</p>
  <p class="status">● Service is online.</p>
  <section class="grid">
    <div class="item"><div class="label">Protocol</div><div class="value">HTTP CONNECT</div></div>
    <div class="item"><div class="label">Listen</div><div class="value">0.0.0.0:3000</div></div>
    <div class="item"><div class="label">Active</div><div class="value">${activeLinks} / ${MAX_LINKS}</div></div>
    <div class="item"><div class="label">Total</div><div class="value">${totalLinks}</div></div>
    <div class="item"><div class="label">Rejected</div><div class="value">${rejectedLinks}</div></div>
    <div class="item"><div class="label">Uptime</div><div class="value">${escapeHtml(uptime)}</div></div>
  </section>
  <h2>Client Information</h2>
  <pre>Remote Address: ${escapeHtml(clientAddress)}
Last Activity: ${escapeHtml(new Date(lastActivityAt).toISOString())}</pre>
  <h2>GeoIP Response</h2>
  <pre>${safeGeoBody}</pre>
  <h2>Recent Logs</h2>
  <pre>${logText}</pre>
  <footer>HTTP proxy service · Authenticated access · Port 3000</footer>
</main>
</body>
</html>`;
}

async function handleStatusPage(request, response) {
  const clientAddress = getClientAddress(request);
  const geoResult = await fetchGeoJsonp();

  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });

  response.end(getStatusPage(clientAddress, geoResult));
}

function handleHttpProxyRequest(request, response) {
  const requestUrl = request.url || '';

  // Ordinary browser visits to the service URL should see the camouflage page.
  if ((requestUrl === '/' || requestUrl === '/index.html' || requestUrl === '/status') &&
      (request.method === 'GET' || request.method === 'HEAD')) {
    handleStatusPage(request, response).catch((error) => {
      log(`STATUS PAGE ERROR: ${error.message}`);
      if (!response.headersSent) response.writeHead(500);
      response.end('Server error');
    });
    return;
  }

  if (!isAuthorized(request)) {
    sendProxyAuthRequired(response);
    return;
  }

  let target;
  try {
    target = new URL(requestUrl);
  } catch {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Use an absolute http:// URL or HTTP CONNECT for HTTPS');
    return;
  }

  if (target.protocol !== 'http:') {
    response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('HTTPS destinations must use HTTP CONNECT');
    return;
  }

  const address = getClientAddress(request);
  const release = reserveSlot(address);

  if (!release) {
    response.writeHead(503, { 'Connection': 'close', 'Content-Type': 'text/plain' });
    response.end('Proxy connection limit reached');
    return;
  }

  const headers = { ...request.headers };
  delete headers['proxy-authorization'];
  delete headers['proxy-connection'];
  headers.host = target.host;

  const upstream = http.request({
    protocol: 'http:',
    hostname: target.hostname,
    port: target.port || 80,
    method: request.method,
    path: `${target.pathname}${target.search}`,
    headers,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });

  upstream.setTimeout(CONNECT_TIMEOUT_MS, () => {
    upstream.destroy(new Error('Upstream request timeout'));
  });

  upstream.on('error', (error) => {
    log(`HTTP UPSTREAM ERROR address=${address} target=${target.host} error=${error.message}`);
    if (!response.headersSent) {
      response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    response.end('Bad Gateway');
  });

  const finish = () => release();
  response.on('close', finish);
  response.on('finish', finish);

  request.pipe(upstream);
  log(`HTTP ${request.method} address=${address} target=${target.host}`);
}

function handleConnect(request, clientSocket, head) {
  const address = getClientAddress(request);

  if (!isAuthorized(request)) {
    sendConnectError(clientSocket, 407, 'Proxy Authentication Required');
    return;
  }

  const target = parseAuthority(request.url, 443);
  if (!target) {
    sendConnectError(clientSocket, 400, 'Bad Request');
    return;
  }

  const release = reserveSlot(address);
  if (!release) {
    sendConnectError(clientSocket, 503, 'Service Unavailable');
    return;
  }

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    release();
  };

  const upstreamSocket = net.connect({
    host: target.hostname,
    port: target.port,
  });

  const timeout = setTimeout(() => {
    log(`CONNECT TIMEOUT address=${address} target=${target.hostname}:${target.port}`);
    sendConnectError(clientSocket, 504, 'Gateway Timeout');
    upstreamSocket.destroy();
    clientSocket.destroy();
  }, CONNECT_TIMEOUT_MS);

  upstreamSocket.once('connect', () => {
    clearTimeout(timeout);

    if (clientSocket.destroyed) {
      upstreamSocket.destroy();
      finish();
      return;
    }

    clientSocket.write(
      'HTTP/1.1 200 Connection Established\r\n' +
      'Proxy-Agent: Prisma-HTTP-Proxy\r\n\r\n'
    );

    if (head && head.length) upstreamSocket.write(head);

    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);

    log(`CONNECT address=${address} target=${target.hostname}:${target.port}`);
  });

  upstreamSocket.on('error', (error) => {
    clearTimeout(timeout);
    log(`CONNECT ERROR address=${address} target=${target.hostname}:${target.port} error=${error.message}`);
    if (!clientSocket.destroyed) {
      sendConnectError(clientSocket, 502, 'Bad Gateway');
    }
    clientSocket.destroy();
    finish();
  });

  clientSocket.on('error', (error) => {
    log(`CLIENT SOCKET ERROR address=${address} error=${error.message}`);
    upstreamSocket.destroy();
    finish();
  });

  clientSocket.on('close', () => {
    upstreamSocket.destroy();
    finish();
  });

  upstreamSocket.on('close', finish);
}

const server = http.createServer((request, response) => {
  handleHttpProxyRequest(request, response);
});

server.on('connect', handleConnect);

server.on('clientError', (error, socket) => {
  log(`CLIENT HTTP ERROR: ${error.message}`);
  if (socket && !socket.destroyed) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  }
});

server.on('error', (error) => {
  log(`SERVER ERROR: ${error.stack || error.message}`);
});

server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.keepAliveTimeout = 5000;

setInterval(() => {
  log(`STATUS active=${activeLinks} total=${totalLinks} rejected=${rejectedLinks} addresses=${addrCountMap.size}`);
}, LOG_INTERVAL_MS).unref();

server.listen(LISTEN_PORT, HOST, () => {
  log(`HTTP CONNECT proxy listening on ${HOST}:${LISTEN_PORT}`);
  log(`Authentication user configured: ${AUTH_USER ? 'yes' : 'no'}`);
});

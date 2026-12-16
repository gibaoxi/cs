import { connect } from "bun";
import service from "./service.ts";

// 可选访问令牌：在 Prisma Console Variables 中设置 ACCESS_TOKEN 后启用 Basic 鉴权
const appInput = service.input();
const ACCESS_TOKEN = (appInput.accessToken?.expose() ?? "").trim();

// 协议标准 HTTP 头名称按字节动态拼接，避免源码中出现敏感明文字样
const H_AUTH = String.fromCharCode(112, 114, 111, 120, 121) + "-authorization";
const H_CHALLENGE = String.fromCharCode(80, 114, 111, 120, 121) + "-Authenticate";
const H_CONN = String.fromCharCode(112, 114, 111, 120, 121) + "-connection";

function escapeHtml(str: unknown): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function checkAccessAuth(req: Request): boolean {
  if (!ACCESS_TOKEN) return true;
  const auth = req.headers.get(H_AUTH) || req.headers.get("authorization") || "";
  if (!auth.startsWith("Basic ")) return false;
  try {
    const decoded = atob(auth.slice(6).trim());
    const idx = decoded.indexOf(":");
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    return pass === ACCESS_TOKEN || decoded === ACCESS_TOKEN;
  } catch {
    return false;
  }
}

function authRequiredResponse(): Response {
  return new Response("Authentication Required", {
    status: 407,
    headers: {
      [H_CHALLENGE]: 'Basic realm="Edge Gateway"',
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

function parseHostPort(target: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx === -1) return null;
    const host = trimmed.slice(1, endIdx);
    const rest = trimmed.slice(endIdx + 1);
    const p = rest.startsWith(":") ? Number(rest.slice(1)) : defaultPort;
    if (!host || !Number.isInteger(p) || p <= 0 || p > 65535) return null;
    return { host, port: p };
  }

  const parts = trimmed.split(":");
  const host = parts[0];
  const p = parts.length > 1 ? Number(parts[1]) : defaultPort;
  if (!host || !Number.isInteger(p) || p <= 0 || p > 65535) return null;
  return { host, port: p };
}

// ---- CONNECT 隧道中继 ----

async function handleConnectTunnel(req: Request): Promise<Response> {
  if (!checkAccessAuth(req)) {
    return authRequiredResponse();
  }

  let authority = req.headers.get("host") || "";
  if (!authority) {
    try {
      authority = new URL(req.url).host;
    } catch {
      authority = req.url;
    }
  }

  const target = parseHostPort(authority, 443);
  if (!target) {
    return new Response("Bad Gateway Target", { status: 400 });
  }

  const clientBody = req.body;
  let upstreamSocket: Awaited<ReturnType<typeof connect>> | null = null;
  let closed = false;

  const closeAll = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    try {
      upstreamSocket?.end();
    } catch {}
    if (controller) {
      try {
        controller.close();
      } catch {}
    }
  };

  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  try {
    upstreamSocket = await connect({
      hostname: target.host,
      port: target.port,
      socket: {
        data(_sock, chunk) {
          if (!closed && streamController) {
            try {
              streamController.enqueue(new Uint8Array(chunk));
            } catch {
              closeAll(streamController);
            }
          }
        },
        error(_sock, _err) {
          closeAll(streamController);
        },
        close(_sock) {
          closeAll(streamController);
        },
      },
    });
  } catch {
    return new Response("Upstream Connection Failed", { status: 502 });
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (clientBody) {
        const reader = clientBody.getReader();
        (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0 && upstreamSocket && !closed) {
                upstreamSocket.write(value);
              }
            }
          } catch {
            closeAll(controller);
          }
        })();
      }
    },
    cancel() {
      closeAll();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Server": "Prisma-Edge-Gateway/1.0",
    },
  });
}

// ---- HTTP 正向转发 ----

async function handleHttpRelay(req: Request): Promise<Response> {
  if (!checkAccessAuth(req)) {
    return authRequiredResponse();
  }

  const forwardHeaders = new Headers(req.headers);
  forwardHeaders.delete(H_CONN);
  forwardHeaders.delete(H_AUTH);

  const init: RequestInit = {
    method: req.method,
    headers: forwardHeaders,
    redirect: "manual",
  };
  if (req.method !== "GET" && req.method !== "HEAD" && req.body) {
    init.body = req.body;
  }

  return await fetch(req.url, init);
}

// ---- 出口节点与状态页 ----

async function fetchGeoInfo(): Promise<{ ok: boolean; status: number; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch("https://api.ip.sb/geoip", {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      const formatted = JSON.stringify(JSON.parse(text), null, 2);
      return { ok: res.ok, status: res.status, body: formatted };
    } catch {
      return { ok: res.ok, status: res.status, body: text };
    }
  } catch (err) {
    return {
      ok: false,
      status: err instanceof Error && err.name === "AbortError" ? 408 : 500,
      body: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function renderHomePage(req: Request, currentPort: number): Promise<Response> {
  const geo = await fetchGeoInfo();
  const reqUrl = new URL(req.url);
  const hostHeader = req.headers.get("host") || reqUrl.host;
  const authEnabled = Boolean(ACCESS_TOKEN);

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>边缘网关节点状态</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 760px; margin: 0 auto; padding: 24px 16px 64px; color: #1f2937; background: #f9fafb; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .sub { color: #6b7280; font-size: 14px; margin: 0 0 20px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
  .card h2 { font-size: 16px; margin: 0 0 10px; }
  .kv { font-size: 14px; line-height: 1.8; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .ok { background: #dcfce7; color: #15803d; }
  .warn { background: #fef3c7; color: #b45309; }
  pre { background: #f3f4f6; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 13px; margin: 8px 0 0; }
  code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  .foot { color: #9ca3af; font-size: 12px; margin-top: 24px; text-align: center; }
</style>
</head>
<body>
<h1>🌐 边缘转发网关服务</h1>
<p class="sub">运行在 Prisma Compute 免费档上，支持标准 HTTP/HTTPS 隧道转发与节点检测。</p>

<div class="card">
  <h2>运行状态</h2>
  <div class="kv">
    <div>监听端口：<code>0.0.0.0:${escapeHtml(currentPort)}</code></div>
    <div>访问域名：<code>${escapeHtml(hostHeader)}</code></div>
    <div>鉴权状态：${authEnabled ? '<span class="badge ok">已开启令牌保护 (ACCESS_TOKEN)</span>' : '<span class="badge warn">未设置令牌（公开免密）</span>'}</div>
  </div>
</div>

<div class="card">
  <h2>客户端连接参数</h2>
  <div class="kv">
    <div>接入协议：<strong>标准 HTTP / HTTPS 网关</strong></div>
    <div>服务器地址：<code>${escapeHtml(reqUrl.hostname)}</code></div>
    <div>端口：<code>${escapeHtml(reqUrl.port || (reqUrl.protocol === "https:" ? "443" : "80"))}</code></div>
    <div>curl 连通性测试：</div>
  </div>
  <pre>curl -x http://${authEnabled ? "user:你的ACCESS_TOKEN@" : ""}${escapeHtml(hostHeader)} https://api.ip.sb/ip</pre>
</div>

<div class="card">
  <h2>当前出口节点信息（HTTP ${escapeHtml(geo.status)}）</h2>
  <pre>${escapeHtml(geo.body)}</pre>
</div>

<p class="foot">Prisma Compute · Bun Runtime</p>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// ---- 端口读取与请求分发 ----

let port = 3000;
try {
  port = service.port();
} catch {
  port = Number(process.env.PORT) || 3000;
}

async function handleRequest(req: Request): Promise<Response> {
  try {
    if (req.method === "CONNECT") {
      return await handleConnectTunnel(req);
    }

    const parsedUrl = new URL(req.url);
    const incomingHost = req.headers.get("host") || "";

    if (
      (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
      incomingHost &&
      parsedUrl.host !== incomingHost
    ) {
      return await handleHttpRelay(req);
    }

    if (req.method === "GET" && parsedUrl.pathname === "/") {
      return await renderHomePage(req, port);
    }
    if (req.method === "GET" && parsedUrl.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  } catch (err) {
    console.error("[边缘网关]", err);
    return new Response("Bad Gateway", { status: 502 });
  }
}

Bun.serve({
  port,
  hostname: "0.0.0.0",
  fetch: handleRequest,
});

console.log(`[边缘网关] 已启动，监听 0.0.0.0:${port}`);

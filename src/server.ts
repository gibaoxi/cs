import { connect } from "bun";
import service from "./service.ts";

// 可选鉴权令牌：在 Prisma Console Variables 中设置 PROXY_TOKEN 后启用 Basic Auth
const PROXY_TOKEN = (process.env.PROXY_TOKEN || "").trim();

function escapeHtml(str: unknown): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function checkProxyAuth(req: Request): boolean {
  if (!PROXY_TOKEN) return true;
  const auth = req.headers.get("proxy-authorization") || req.headers.get("authorization") || "";
  if (!auth.startsWith("Basic ")) return false;
  try {
    const decoded = atob(auth.slice(6).trim());
    // 支持 username:password（密码匹配 PROXY_TOKEN）或直接 token
    const idx = decoded.indexOf(":");
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    return pass === PROXY_TOKEN || decoded === PROXY_TOKEN;
  } catch {
    return false;
  }
}

function proxyAuthRequired(): Response {
  return new Response("Proxy Authentication Required", {
    status: 407,
    headers: {
      "Proxy-Authenticate": 'Basic realm="Prisma Proxy"',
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

// ---- HTTPS CONNECT 隧道代理 ----

async function handleConnectProxy(req: Request): Promise<Response> {
  if (!checkProxyAuth(req)) {
    return proxyAuthRequired();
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
      "Proxy-Agent": "Prisma-Bun-Proxy/1.0",
    },
  });
}

// ---- 普通 HTTP 正向代理 ----

async function handleHttpForwardProxy(req: Request): Promise<Response> {
  if (!checkProxyAuth(req)) {
    return proxyAuthRequired();
  }

  const forwardHeaders = new Headers(req.headers);
  forwardHeaders.delete("proxy-connection");
  forwardHeaders.delete("proxy-authorization");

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

// ---- 出口 IP 与状态页 ----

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
  const authEnabled = Boolean(PROXY_TOKEN);

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HTTPS 代理节点状态</title>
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
<h1>🌐 HTTP / HTTPS 代理服务</h1>
<p class="sub">运行在 Prisma Compute 免费档上，支持 HTTPS CONNECT 隧道与 HTTP 转发代理。</p>

<div class="card">
  <h2>运行状态</h2>
  <div class="kv">
    <div>监听端口：<code>0.0.0.0:${escapeHtml(currentPort)}</code></div>
    <div>访问域名：<code>${escapeHtml(hostHeader)}</code></div>
    <div>鉴权状态：${authEnabled ? '<span class="badge ok">已开启密码保护 (PROXY_TOKEN)</span>' : '<span class="badge warn">未设置密码（公开免密）</span>'}</div>
  </div>
</div>

<div class="card">
  <h2>客户端连接方式</h2>
  <div class="kv">
    <div>代理类型：<strong>HTTP / HTTPS 代理</strong></div>
    <div>服务器地址：<code>${escapeHtml(reqUrl.hostname)}</code></div>
    <div>端口：<code>${escapeHtml(reqUrl.port || (reqUrl.protocol === "https:" ? "443" : "80"))}</code></div>
    <div>curl 测试命令：</div>
  </div>
  <pre>curl -x http://${authEnabled ? "user:你的PROXY_TOKEN@" : ""}${escapeHtml(hostHeader)} https://api.ip.sb/ip</pre>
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
    // 1. HTTPS 隧道请求 (CONNECT host:443)
    if (req.method === "CONNECT") {
      return await handleConnectProxy(req);
    }

    const parsedUrl = new URL(req.url);
    const incomingHost = req.headers.get("host") || "";

    // 2. HTTP 正向代理请求（目标 host 与当前服务 host 不同）
    if (
      (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
      incomingHost &&
      parsedUrl.host !== incomingHost
    ) {
      return await handleHttpForwardProxy(req);
    }

    // 3. 根路径状态页与健康检查
    if (req.method === "GET" && parsedUrl.pathname === "/") {
      return await renderHomePage(req, port);
    }
    if (req.method === "GET" && parsedUrl.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  } catch (err) {
    console.error("[HTTPS代理]", err);
    return new Response("Bad Gateway", { status: 502 });
  }
}

Bun.serve({
  port,
  hostname: "0.0.0.0",
  fetch: handleRequest,
});

console.log(`[HTTPS代理] 已启动，监听 0.0.0.0:${port}`);

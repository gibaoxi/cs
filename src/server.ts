import service from "./service.ts";

const HOST = "0.0.0.0";

let port = 3000;
try {
  port = service.port();
} catch {
  port = Number(process.env.PORT) || 3000;
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function fetchGeoJsonp(): Promise<{ ok: boolean; status: number; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch("https://api.ip.sb/geoip?callback=getgeoip", {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/javascript, */*;q=0.1",
      },
      signal: controller.signal,
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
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

async function handleRequest(_req: Request): Promise<Response> {
  const geo = await fetchGeoJsonp();
  const safePayload = geo.body
    ? geo.body.replace(/<\/script>/gi, "<\\/script>")
    : "";

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Service Status</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem; line-height: 1.5; }
    pre { background: #f4f4f6; padding: 1rem; border-radius: 6px; overflow-x: auto; }
  </style>
</head>
<body>
  <h1>Service Status</h1>
  <p>Listening on ${escapeHtml(HOST)}:${escapeHtml(port)}</p>
  <h2>GeoIP Callback Response (Status: ${escapeHtml(geo.status)})</h2>
  <pre id="raw-output">${escapeHtml(geo.body || "Empty response")}</pre>
  <pre id="parsed-output">Waiting for getgeoip...</pre>
  <script>
    function getgeoip(data) {
      var target = document.getElementById("parsed-output");
      if (target) {
        target.textContent = JSON.stringify(data, null, 2);
      }
    }
  </script>
  ${safePayload ? `<script>${safePayload}</script>` : ""}
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

Bun.serve({
  port,
  hostname: HOST,
  fetch: handleRequest,
});

console.log(`Server running at http://${HOST}:${port}`);

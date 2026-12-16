import service from "./service.ts";
import { Pool } from "pg";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const API_TOKEN = process.env.API_TOKEN || "";
const { database, store } = service.load();

if (!API_TOKEN || API_TOKEN.length < 24) {
  throw new Error("API_TOKEN is missing or too short. Set a random secret of at least 24 characters.");
}

const db = new Pool({ connectionString: database.url, max: 5, idleTimeoutMillis: 30000 });
const s3 = new Bun.S3Client({
  endpoint: store.url,
  bucket: store.bucket,
  accessKeyId: store.accessKeyId,
  secretAccessKey: store.secretAccessKey,
});

await db.query(`
  CREATE TABLE IF NOT EXISTS gist_files (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes BIGINT NOT NULL,
    sha256 TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
    description TEXT NOT NULL DEFAULT '',
    object_key TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`);
await db.query("CREATE INDEX IF NOT EXISTS gist_files_created_at_idx ON gist_files (created_at DESC)");
await db.query("CREATE INDEX IF NOT EXISTS gist_files_filename_idx ON gist_files (filename)");

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
const text = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers });
const safeFilename = (name) => {
  const cleaned = name.replace(/[\\/\r\n\0]/g, "_").replace(/[<>:"|?*]/g, "_").trim().slice(0, 180);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "untitled.txt";
};
const makeId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 20);
const sha256 = async (data) => {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const hasAuth = (req) => {
  const header = req.headers.get("authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : req.headers.get("x-api-key") || "";
  if (supplied.length !== API_TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < supplied.length; i++) diff |= supplied.charCodeAt(i) ^ API_TOKEN.charCodeAt(i);
  return diff === 0;
};
const requireAuth = (req) => hasAuth(req) ? null : json({ error: "unauthorized", message: "Provide a valid Bearer token or X-API-Key." }, 401, { "www-authenticate": "Bearer" });
const publicOrigin = (req) => new URL(req.url).origin;
const fileRow = (r, origin) => ({
  id: r.id,
  filename: r.filename,
  content_type: r.content_type,
  size: Number(r.size_bytes),
  sha256: r.sha256,
  visibility: r.visibility,
  description: r.description,
  created_at: r.created_at,
  updated_at: r.updated_at,
  raw_url: `${origin}/api/v1/files/${r.id}/raw`,
  download_url: `${origin}/d/${r.id}`,
});
const getFile = async (id) => {
  const result = await db.query("SELECT * FROM gist_files WHERE id = $1", [id]);
  return result.rows[0] || null;
};

async function saveFile(req, existingId) {
  let filename = req.headers.get("x-filename") || new URL(req.url).searchParams.get("filename") || "untitled.txt";
  let description = new URL(req.url).searchParams.get("description") || "";
  let visibility = new URL(req.url).searchParams.get("visibility") || "private";
  let contentType = req.headers.get("content-type") || "application/octet-stream";
  let bytes;

  const declaredLength = Number(req.headers.get("content-length") || 0);
  if (declaredLength > MAX_FILE_BYTES + 65536) return json({ error: "file_too_large", max_bytes: MAX_FILE_BYTES }, 413);

  if (contentType.toLowerCase().includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return json({ error: "missing_file", message: "multipart field 'file' is required." }, 400);
    filename = form.get("filename")?.toString() || file.name || filename;
    description = form.get("description")?.toString() || description;
    visibility = form.get("visibility")?.toString() || visibility;
    contentType = file.type || "application/octet-stream";
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = new Uint8Array(await req.arrayBuffer());
  }

  if (visibility !== "private" && visibility !== "public") return json({ error: "invalid_visibility" }, 400);
  if (bytes.byteLength === 0) return json({ error: "empty_file", message: "Empty files are not accepted." }, 400);
  if (bytes.byteLength > MAX_FILE_BYTES) return json({ error: "file_too_large", max_bytes: MAX_FILE_BYTES }, 413);
  filename = safeFilename(filename);
  description = description.slice(0, 1000);
  const id = existingId || makeId();
  const objectKey = `files/${id}`;
  const digest = await sha256(bytes);
  const old = existingId ? await getFile(existingId) : null;
  if (existingId && !old) return json({ error: "not_found" }, 404);

  await s3.write(objectKey, bytes, { type: contentType });
  try {
    let result;
    if (old) {
      result = await db.query(
        `UPDATE gist_files SET filename=$2, content_type=$3, size_bytes=$4, sha256=$5, visibility=$6, description=$7, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, filename, contentType, bytes.byteLength, digest, visibility, description],
      );
    } else {
      result = await db.query(
        `INSERT INTO gist_files (id, filename, content_type, size_bytes, sha256, visibility, description, object_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [id, filename, contentType, bytes.byteLength, digest, visibility, description, objectKey],
      );
    }
    return json({ ok: true, file: fileRow(result.rows[0], publicOrigin(req)) }, old ? 200 : 201);
  } catch (error) {
    if (!old) await s3.delete(objectKey).catch(() => {});
    throw error;
  }
}

const dashboard = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gist Cloud</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;background:#0b1020;color:#e8edf7}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#172746,#0b1020 55%);min-height:100vh}.wrap{max-width:980px;margin:auto;padding:28px 18px 70px}.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:26px}.brand{font-size:23px;font-weight:750;letter-spacing:-.5px}.muted{color:#8e9bb2}.panel{background:#121b2d;border:1px solid #263650;border-radius:16px;padding:18px;margin-bottom:16px;box-shadow:0 12px 35px #0002}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}input,textarea,select{background:#0b1424;border:1px solid #31435e;border-radius:9px;color:#e8edf7;padding:11px;width:100%;font:inherit}input[type=file]{padding:9px}button{border:0;border-radius:9px;padding:11px 15px;background:#5685f5;color:white;font-weight:650;cursor:pointer}button.secondary{background:#263650}button.danger{background:#9e3f50}.field{flex:1;min-width:190px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}.file{border-top:1px solid #263650;padding:14px 0;display:flex;justify-content:space-between;gap:12px;align-items:center}.file:first-child{border-top:0}.filename{font-weight:650;overflow-wrap:anywhere}.meta{font-size:12px;color:#8e9bb2;margin-top:5px}.actions{display:flex;gap:7px;flex-wrap:wrap}.actions button{padding:8px 10px;font-size:12px}.status{font-size:13px;margin-top:10px;white-space:pre-wrap}.hidden{display:none!important}.pill{font-size:11px;border:1px solid #405573;border-radius:30px;padding:3px 8px;color:#aabbd4}.section{font-size:14px;font-weight:700;margin-bottom:12px}@media(max-width:620px){.grid{grid-template-columns:1fr}.file{align-items:flex-start;flex-direction:column}.top{align-items:flex-start;flex-direction:column}}
</style></head><body><main class="wrap"><header class="top"><div><div class="brand">✦ Gist Cloud</div><div class="muted">轻量文件托管 · API 文件库</div></div><span class="pill">Prisma Compute</span></header>
<section class="panel" id="login"><div class="section">管理密钥</div><div class="row"><div class="field"><input id="token" type="password" placeholder="输入 API_TOKEN"></div><button id="connect">连接文件库</button></div><div class="meta">密钥只保存在当前浏览器会话中，不会写入网页文件。</div><div class="status" id="loginMsg"></div></section>
<section class="panel hidden" id="app"><div class="section">上传文件</div><div class="grid"><div><input id="file" type="file"></div><div><input id="filename" placeholder="文件名（可选）"></div><div><input id="description" placeholder="备注（可选）"></div><div><select id="visibility"><option value="private">私有文件</option><option value="public">公开文件</option></select></div></div><div class="row" style="margin-top:12px"><button id="upload">上传文件</button><button class="secondary" id="refresh">刷新列表</button><span class="muted">单文件最大 5 MB</span></div><div class="status" id="uploadMsg"></div></section>
<section class="panel hidden" id="listPanel"><div class="row" style="justify-content:space-between"><div class="section">我的文件</div><input id="search" placeholder="搜索文件名" style="max-width:240px"></div><div id="files"><div class="muted">正在加载...</div></div></section></main>
<script>
let apiToken=sessionStorage.getItem('gist_token')||'';const $=id=>document.getElementById(id);const auth=()=>({'Authorization':'Bearer '+apiToken});const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function showApp(){ $('login').classList.add('hidden');$('app').classList.remove('hidden');$('listPanel').classList.remove('hidden');load(); }
async function connect(){apiToken=$('token').value.trim();const r=await fetch('/api/v1/files?limit=1',{headers:auth()});if(!r.ok){$('loginMsg').textContent='连接失败：API 密钥错误或服务不可用';return;}sessionStorage.setItem('gist_token',apiToken);showApp();}
async function load(){const r=await fetch('/api/v1/files?limit=100',{headers:auth()});if(!r.ok){$('files').textContent='读取失败';return;}const d=await r.json();render(d.files||[]);}
function render(files){const q=$('search').value.toLowerCase();const filtered=files.filter(f=>(f.filename+' '+f.description+' '+f.id).toLowerCase().includes(q));if(!filtered.length){$('files').innerHTML='<div class="muted">暂无文件</div>';return;} $('files').innerHTML=filtered.map(f=>\`<div class="file"><div><div class="filename">\${esc(f.filename)} <span class="pill">\${esc(f.visibility)}</span></div><div class="meta">ID: \${esc(f.id)} · \${Number(f.size).toLocaleString()} B · \${esc(new Date(f.created_at).toLocaleString())}</div><div class="meta">\${esc(f.description||'')}</div></div><div class="actions"><button class="secondary" onclick="copyUrl('\${f.id}')">复制下载链接</button><button class="secondary" onclick="copyRaw('\${f.id}')">复制 Raw 链接</button><button class="danger" onclick="removeFile('\${f.id}')">删除</button></div></div>\`).join('');window.currentFiles=files;}
async function copyUrl(id){const f=window.currentFiles.find(x=>x.id===id);await navigator.clipboard.writeText(location.origin+'/d/'+id);}
async function copyRaw(id){await navigator.clipboard.writeText(location.origin+'/api/v1/files/'+id+'/raw');}
async function removeFile(id){if(!confirm('确定删除这个文件？删除后无法恢复。'))return;const r=await fetch('/api/v1/files/'+id,{method:'DELETE',headers:auth()});if(r.ok)load();else alert('删除失败');}
$('connect').onclick=connect;$('refresh').onclick=load;$('search').oninput=()=>render(window.currentFiles||[]);$('upload').onclick=async()=>{const f=$('file').files[0];if(!f){$('uploadMsg').textContent='请先选择文件';return;}const form=new FormData();form.append('file',f);form.append('filename',$('filename').value||f.name);form.append('description',$('description').value);form.append('visibility',$('visibility').value);$('uploadMsg').textContent='正在上传...';const r=await fetch('/api/v1/files',{method:'POST',headers:auth(),body:form});const d=await r.json().catch(()=>({}));$('uploadMsg').textContent=r.ok?'上传成功：'+d.file.id:('上传失败：'+(d.message||d.error||r.status));if(r.ok){$('file').value='';$('filename').value='';$('description').value='';load();}};
if(apiToken){$('token').value=apiToken;connect();}
</script></body></html>`;

async function handle(req) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (path === "/" && req.method === "GET") return text(dashboard, 200, { "content-type": "text/html; charset=utf-8" });
  if (path === "/api/v1/health" && req.method === "GET") return json({ ok: true, service: "gist-cloud", max_file_bytes: MAX_FILE_BYTES });

  if (path === "/api/v1/files" && req.method === "POST") {
    const denied = requireAuth(req); if (denied) return denied;
    return saveFile(req);
  }
  if (path === "/api/v1/files" && req.method === "GET") {
    const denied = requireAuth(req); if (denied) return denied;
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const q = (url.searchParams.get("q") || "").slice(0, 100);
    const result = q
      ? await db.query("SELECT * FROM gist_files WHERE filename ILIKE $1 OR description ILIKE $1 OR id ILIKE $1 ORDER BY created_at DESC LIMIT $2", [`%${q}%`, limit])
      : await db.query("SELECT * FROM gist_files ORDER BY created_at DESC LIMIT $1", [limit]);
    return json({ files: result.rows.map((r) => fileRow(r, publicOrigin(req))) });
  }

  const fileMatch = path.match(/^\/api\/v1\/files\/([a-f0-9]{20})(?:\/(raw))?$/);
  if (fileMatch) {
    const id = fileMatch[1];
    const isRaw = Boolean(fileMatch[2]);
    const row = await getFile(id);
    if (!row) return json({ error: "not_found" }, 404);
    const authorized = hasAuth(req);
    if (row.visibility !== "public" && !authorized) return json({ error: "not_found" }, 404);

    if (req.method === "GET" && !isRaw) return json({ file: fileRow(row, publicOrigin(req)) });
    if (req.method === "GET" && isRaw) {
      const object = s3.file(row.object_key);
      const data = await object.arrayBuffer();
      return new Response(data, { headers: {
        "content-type": row.content_type,
        "content-length": String(row.size_bytes),
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
        "cache-control": row.visibility === "public" ? "public, max-age=300" : "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      }});
    }
    if (req.method === "PUT" && !isRaw) {
      const denied = requireAuth(req); if (denied) return denied;
      return saveFile(req, id);
    }
    if (req.method === "DELETE" && !isRaw) {
      const denied = requireAuth(req); if (denied) return denied;
      await s3.delete(row.object_key);
      await db.query("DELETE FROM gist_files WHERE id = $1", [id]);
      return json({ ok: true, deleted: id });
    }
    return json({ error: "method_not_allowed" }, 405);
  }

  const downloadMatch = path.match(/^\/d\/([a-f0-9]{20})$/);
  if (downloadMatch && req.method === "GET") {
    const row = await getFile(downloadMatch[1]);
    if (!row || (row.visibility !== "public" && !hasAuth(req))) return text("Not found", 404);
    const data = await s3.file(row.object_key).arrayBuffer();
    return new Response(data, { headers: {
      "content-type": row.content_type,
      "content-length": String(row.size_bytes),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
      "cache-control": row.visibility === "public" ? "public, max-age=300" : "private, no-store",
      "x-content-type-options": "nosniff",
    }});
  }
  return json({ error: "not_found" }, 404);
}

const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "Authorization,Content-Type,X-API-Key,X-Filename",
  "access-control-max-age": "86400",
};

Bun.serve({
  hostname: "0.0.0.0",
  port: service.port(),
  async fetch(req) {
    try {
      const response = await handle(req);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(corsHeaders)) headers.set(key, value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
      console.error("request failed", error);
      return json({ error: "internal_error", message: "The request could not be completed." }, 500, corsHeaders);
    }
  },
});

console.log(`Gist Cloud listening on ${service.port()}`);

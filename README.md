# Gist Cloud — Prisma Compute

一个类似 GitHub Gist 的轻量文件托管服务：网页管理 + API 上传/下载 + 私有/公开文件。文件内容保存在 Prisma Object Store，元数据保存在 Prisma Postgres；**不会把文件写进 Compute 临时磁盘**。

## 功能

- 网页管理台：上传、搜索、查看、删除、复制下载链接。
- API：上传、下载原始内容、查询元数据、列表、覆盖更新、删除。
- 私有/公开：默认私有；公开文件可免密读取，私有文件必须带 API Token。
- 单文件最大 5 MiB；支持任意二进制文件。适合 TXT、JSON、YAML、配置、脚本、小型日志等。
- 只创建一个 HTTP 服务入口，端口由 `service.port()` 读取，符合 Prisma Compute 的端口分配方式。
- Postgres 自动建表；对象内容写入 S3 兼容 Object Store。

## 部署

1. 将仓库推送到 GitHub 并连接 Prisma Compute，或在本地安装 Bun 后执行：

   ```bash
   bun install
   bun run build
   npx prisma deploy
   ```

2. 生成至少 32 字节的随机 `API_TOKEN`，例如：

   ```bash
   openssl rand -hex 32
   ```

   然后在项目根目录执行下面的命令（或在 Prisma Console 的服务环境变量中设置同名变量）：

   ```bash
   npx prisma project env add API_TOKEN=<上一步生成的随机值> --role production
   ```

   设置后重新部署。

3. `module.ts` 会声明并 provision 一个 Prisma Postgres 数据库和一个 Object Store bucket。部署时 Composer 自动把连接信息注入服务，无需手工创建桶或配置 S3 凭据。

## API

所有管理接口都需要以下任一认证头：

```http
Authorization: Bearer YOUR_API_TOKEN
```

或 `X-API-Key: YOUR_API_TOKEN`。

### 上传文件（multipart）

```bash
curl -X POST 'https://YOUR-DOMAIN/api/v1/files' \
  -H 'Authorization: Bearer YOUR_API_TOKEN' \
  -F 'file=@config.json' \
  -F 'visibility=private' \
  -F 'description=我的配置'
```

### 上传文件（原始二进制）

```bash
curl -X POST 'https://YOUR-DOMAIN/api/v1/files?filename=config.json&visibility=public' \
  -H 'Authorization: Bearer YOUR_API_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'X-Filename: config.json' \
  --data-binary @config.json
```

### 列出文件 / 搜索

```bash
curl 'https://YOUR-DOMAIN/api/v1/files?limit=50&q=config' \
  -H 'Authorization: Bearer YOUR_API_TOKEN'
```

### 获取文件信息

```bash
curl 'https://YOUR-DOMAIN/api/v1/files/FILE_ID' \
  -H 'Authorization: Bearer YOUR_API_TOKEN'
```

公开文件的元数据可免密读取；私有文件必须认证。

### 下载原始内容

```bash
curl -L 'https://YOUR-DOMAIN/api/v1/files/FILE_ID/raw' \
  -H 'Authorization: Bearer YOUR_API_TOKEN' -o config.json
```

公开文件也可以直接下载：

```bash
curl -L 'https://YOUR-DOMAIN/d/FILE_ID' -o config.json
```

私有文件使用 `/d/FILE_ID` 时也必须带认证头。

### 覆盖文件

```bash
curl -X PUT 'https://YOUR-DOMAIN/api/v1/files/FILE_ID?filename=config.json' \
  -H 'Authorization: Bearer YOUR_API_TOKEN' \
  -H 'Content-Type: application/json' \
  --data-binary @new-config.json
```

### 删除文件

```bash
curl -X DELETE 'https://YOUR-DOMAIN/api/v1/files/FILE_ID' \
  -H 'Authorization: Bearer YOUR_API_TOKEN'
```

### 健康检查

```bash
curl 'https://YOUR-DOMAIN/api/v1/health'
```

## API 返回格式

上传成功示例：

```json
{
  "ok": true,
  "file": {
    "id": "0123456789abcdefabcd",
    "filename": "config.json",
    "content_type": "application/json",
    "size": 1234,
    "sha256": "...",
    "visibility": "private",
    "raw_url": "https://YOUR-DOMAIN/api/v1/files/FILE_ID/raw",
    "download_url": "https://YOUR-DOMAIN/d/FILE_ID"
  }
}
```

## 限制和安全

- 单文件硬限制 5 MiB；这是小文件托管，不是大文件网盘。
- API Token 是全局管理密钥，必须保密；不要放在公开网页或客户端代码中。
- 默认私有；只有明确设置 `visibility=public` 才能免密读取。
- 公开文件链接可被任何拿到链接的人访问，不要上传密码、私钥或个人敏感信息。
- 公开下载当前由服务读取对象后返回，适合小文件；后续可改成短时预签名 URL 以减少应用流量。
- 删除操作会同时删除对象和元数据，不可恢复。
- Prisma Object Store 的价格/容量规则请以控制台当前显示为准。

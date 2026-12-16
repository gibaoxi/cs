# Prisma Compute HTTP / HTTPS 代理

基于 Prisma Compute 免费档部署的轻量 HTTP / HTTPS 隧道代理，自带出口节点 GeoIP 状态检测页。

## 目录结构

- `prisma.config.ts`：Prisma Composer 部署配置（`us-east-1`）
- `module.ts`：编排声明（纯计算服务，不依赖数据库）
- `src/service.ts`：计算节点入口定义
- `src/server.ts`：HTTP/HTTPS 代理与状态页实现

## 部署命令

```bash
bun install
bun run build
npx prisma deploy
```

## 可选环境变量

- `PROXY_TOKEN`：设置后开启 HTTP Basic Auth 鉴权（防止陌生人盗用流量），留空则无需密码。

# Prisma HTTP Proxy（试运行移植版）

此项目按用户提供的 Prisma Composer 示例结构打包。原始 `index.js` 已原样保留为 `proxy.cjs`，由 `src/server.ts` 加载；没有重写或删掉原代理代码。

## 部署

```bash
bun install
bun run build
npx prisma deploy
```

也可以推送到 GitHub，由 `.github/workflows/prisma-deploy.yml` 自动部署。

## 环境变量

在 Prisma Compute 服务环境中设置：

- `SERVICE_USER`：代理用户名
- `SERVICE_PASS`：代理密码
- 监听端口：固定为 `3000`，程序只创建一个对外监听入口；不读取 `PORT` 或 `LINK_PORT` 环境变量。

原始代码的默认认证值不适合公开使用，部署前请设置自己的用户名和强密码。

部署打包时会将整个 `dist` 目录交给 Prisma Composer，确保 `server.mjs` 和 `proxy.cjs` 一起发布。

## 重要说明

这是按现有代码和示例工程做的打包移植尝试，不代表 Prisma 的 HTTP ingress 一定会转发 HTTP `CONNECT` 隧道或允许底层 `net` socket。能否作为 NekoBox 的 HTTP CONNECT 节点，必须部署后实测；如果平台入口不支持 CONNECT/双向隧道，网页健康检查可能正常，但 HTTPS 代理仍可能失败。

# Prisma 流式通道 转发版（保留原有工程与部署流程）

本项目保留原有 Prisma Composer / TypeScript / Bun 工程结构与 `.github/workflows/prisma-deploy.yml` 部署流程，将 `proxy.cjs` 的代理转发逻辑替换为 流式通道 升级与 TCP 转发（保留状态伪装页与 `/health` 健康检查）。

## 部署与构建流程

保持原有标准流程不变：

```bash
bun install
bun run build
npx prisma deploy
```

推送到 GitHub 后也会按 `.github/workflows/prisma-deploy.yml` 自动执行 `bun run build` 并部署 `module.ts`。

## 环境变量与端口

- 监听地址与端口：固定绑定 `0.0.0.0:3000`（默认 `3000`）。
- `APP_KEY_HEX`：16 字节认证标识（默认 `0f6fd7d3-482d-5a84-8bed-bb285c1b1899`）。
- `ROUTE_SLOT`：流式通道 握手路径（默认 `/29b8e4a40221777f1dac`）。

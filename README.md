# 部署说明 (Orkestr.eu)

## 压缩包内文件说明
- `index.js`: 主服务脚本
- `package.json`: Node.js 项目配置与启动入口 (`npm start`)
- `config.json`: 服务端口与显示 IP 配置（默认监听 `3000` 端口）
- `Dockerfile`: 容器镜像构建文件（如平台选择 Docker 构建方式可直接使用）

## 部署步骤
1. 将解压后的所有文件上传至 GitHub / GitLab 仓库根目录（或直接上传源码包）。
2. 在 **orkestr.eu** 创建项目并关联该仓库。
3. 设置环境变量（可选，不填则使用代码内默认值）：
   - `SERVICE_USER`: 自定义认证用户名
   - `SERVICE_PASS`: 自定义认证密码
4. 确保平台暴露端口（Port）配置为 `3000`（与 `config.json` 中的 `port` 保持一致）。
5. 启动部署即可。

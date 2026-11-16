# SuperAgent

## 安装与运行

```bash
bun install
bun run index.ts
```

## 在手机上阅读源码

项目内置 VitePress 阅读站，会为 `src/` 下的每个文件生成页面，并保留代码注释。

本地预览：

```sh
bun run docs:dev
```

生成静态网站：

```sh
bun run docs:build
```

推送到 GitHub 默认分支后，Actions 会自动构建并部署 Pages。首次使用时，在仓库设置的 **Pages → Build and deployment → Source** 中选择 **GitHub Actions**。

Pages 是公开网站，会展示 `src/` 下的源代码和注释。工作流只上传 `website/.vitepress/dist`，不会发布 `.env`、会话或数据库文件。

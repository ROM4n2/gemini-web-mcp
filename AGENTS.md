# AGENTS.md — gemini-web-mcp

单仓库规则（与全局 ~/.agents/AGENTS.md 互补，冲突时以本文件为准）。

## 红线

- 不在 `main` 上直接提交实现；使用 `<type>/<slug>` 分支。
- 纯 LF 换行；本地 `core.autocrlf=false`、`merge.ff=only`。
- 依赖只装项目级：本仓库唯一例外是 `npm install` 均以 `--save-exact` 锁版本；**禁止** `-g` 全局安装。
- 不提交任何密钥；`GH_TOKEN`、`OAUTH_SIGNING_SECRET` 等只存在于运行时 env。
- 工具面固定为 7 个（见 `docs/adr/0001-tool-surface.md`）；新增工具必须先改 ADR 再改代码。

## 工程约束

- Node >= 22.23.4，ESM，TypeScript strict。
- 测试驱动：先写红测试，再实现；禁止删测试或弱化断言。
- 单文件 <= 400 行；单函数 <= 60 行。

## 验证命令

- `npm run typecheck` — tsc --noEmit
- `npm test` — vitest run

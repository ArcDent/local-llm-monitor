# local-llm-monitor 项目规则

## 会话恢复与交接（最高优先级）

- **任何新会话启动、或上下文压缩后继续工作时，第一步必须先读根目录的 `HANDOFF.md`、`TODOLIST.md` 和 `CONTEXT.md`**，确认当前进度、已做/未做事项、进行中的外部任务和接口契约后再继续操作，禁止凭记忆猜测或重复劳动。
- 每完成一个阶段节点（派发执行、验收通过、审查与返工、收尾归档），必须及时更新 `HANDOFF.md`。
- `CLAUDE.md` 应始终是指向本文件 `AGENTS.md` 的软链接，不要单独维护两份。

## 领域术语与架构约定

- 所有界面文案、日志、文档和代码讨论严格遵守 `CONTEXT.md` 中的领域术语（如「本机」「生产实例」「接管」「切换」「框架版本」「框架目录」「远程访问」等），避免使用 `_Avoid_` 列表中的混淆词。
- 架构与安全决定以 `docs/adr/` 为准：
  - `ADR 0007`（2026-12-14 修订）：WebUI 取消全部「仅限本机」业务操作限制，远程已登录会话与本机 WebUI 权限一致；但必须始终保留令牌登录、Host/Origin 校验、一次性 CSRF、按源隔离会话凭证、Tailscale/TLS 强加密约束、本机 CLI 一次性 login code 仅限回环兑换、密钥 600 权限且绝不网页回显、受保护基础字段（`protected`）专用表单、以及框架下载域名白名单 + 官方 SHA-256 严格校验 + `os.Root` 解压防穿越。
  - 后端保持 Go 单二进制、无 CGO；前端保持 Preact + TypeScript + CSS，不引入额外第三方动效或图表库，所有动效须尊重 `prefers-reduced-motion: reduce`。

## 验证与安全红线

- 常用本地验证命令：
  - Go 全量竞态测试：`go test -race ./...`
  - Linux 集成测试交叉编译检查：`for p in ./internal/systemd ./internal/unitgen ./internal/instance ./internal/takeover ./internal/telemetry ./cmd/local-llm-monitor; do GOOS=linux go test -tags linux_integration -c -o /dev/null "$p" || exit 1; done`
  - 前端类型检查、单测与构建：`npm --prefix web run typecheck && npm --prefix web test && npm --prefix web run build`
- 禁止自动 `git commit` / `git push`，禁止写入明文凭证。
- 生产机 `home-linux` 的部署、重启和实机操作：
  - 用户开口要求时才做，升级按 `llm-monitor-upgrade` skill。
  - 用户没要求时，归入清单「待你执行」。

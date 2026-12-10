# bliss-agent

一个从零写的 agent harness（Stage 0）。目标不是"再做一 Claude Code"，而是把
harness 里真正难的那几件事自己实现一遍：**循环、上下文、权限、会话**。

- 一个循环：`model → tool_calls → tool_results → model`（`src/agent/loop.ts`）
- 五个工具：`read` `write` `edit` `bash` `grep`（`src/tools/`）
- **一个策略接缝**：`beforeToolCall`，写、删、执行类操作在这里被拦下并问人（`src/policy/`）
- 决策账本：每次放行/拒绝都留一条记录，只存参数哈希不存原文（`src/policy/ledger.ts`）
- 会话落盘：`.runs/<id>/events.jsonl`，可 `--resume` 续跑（`src/agent/session.ts`）
- 上下文预算：超预算先改旧工具输出为占位、再按 user 边界整段丢弃（`src/agent/context.ts`）

安全需求、设计、任务清单在 [`docs/security/agent-harness.md`](docs/security/agent-harness.md)，
交付凭证在 [`.ai-security/attestations/main.json`](.ai-security/attestations/main.json)。

## 快速开始

不需要模型，先用脚本化的假 provider 跑通整条链路（会真的改文件、真的执行命令）：

```bash
pnpm install
pnpm run demo      # read → edit → bash，4 轮跑完，exit 0
pnpm test          # 18 个用例
pnpm run typecheck
```

## 接真模型（DeepSeek）

复制 `.env.example` 为 `.env`（`.env` 已被 gitignore），只填一行：

```ini
BLISS_PROVIDER=deepseek
BLISS_API_KEY=<你的 key>
```

端点与模型名有默认值（`https://api.deepseek.com`、`deepseek-v4-pro`），要换模型再写
`BLISS_MODEL`。然后：

```bash
node src/cli.ts --task "把 README 的标题改大一号"
```

其它 OpenAI 兼容端点用 `BLISS_PROVIDER=openai` + 显式 `BLISS_BASE_URL` / `BLISS_MODEL`。

**key 只从环境变量读**：不接受 `--api-key` 参数（那会进 shell history 和进程列表），
不打印、不落盘、不进提示词；报错信息里的端点响应会先过一遍脱敏。

## 安全模型（Stage 0 的三条硬规则）

1. **fail-closed**：参数校验失败、工具名未知、策略钩子抛异常、钩子返回非法结构——四条路一律拒绝并记账，不是"默认放行"。
2. **审批在接缝，不在工具里**：工具只声明 `readOnly`，能不能执行由策略决定，模型输出绕不过去。放行后参数对象深度冻结，防"批准 A、执行 B"。
3. **没有界面就没有批准**：`hasUI=false`（管道/批量跑）时只放行 `read`/`grep`，其余拒绝且不挂起。

Stage 0 不做的：容器隔离、插件系统、多 provider 抽象、TUI。硬边界靠隔离而不是审批——
这是 Stage 4 的事，现在只用工作区越界检查（`src/policy/workspace.ts`）守着。

## 目录

```
src/
  cli.ts             参数解析、单次执行
  agent/loop.ts      唯一的循环 + 无进展检测 + 上下文压缩
  agent/context.ts   预算、压缩、pinned
  agent/session.ts   JSONL 落盘、resume
  agent/execute.ts   一次工具调用：校验 → 策略接缝 → 执行 → 记账
  policy/            hook（接缝类型）、default-policy、approval、ledger、workspace、redact
  provider/          openai 兼容 SSE、mock（离线剧本）
  tools/             read write edit bash grep + registry
demo/                自造的"跑绿"小任务（greeting.txt → world）
test/                policy 与 loop 的用例
```

## 阶段

- **Stage 0（已完成）**：单进程 CLI、一个 provider、五个工具、策略接缝、会话落盘。
- Stage 1：token 超限中止、真正的 REPL、`--resume` 的 fork。
- Stage 2：固定评测集 + 一键跑分，与 Claude Code 同题对照（分水岭）。
- Stage 3：子 agent、并行工具、MCP client。
- Stage 4：TUI、diff 审查、分发、插件。

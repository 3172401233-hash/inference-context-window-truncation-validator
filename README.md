# inference-context-window-truncation-validator

验证上下文窗口截断、工具调用链完整性与多轮重试恢复策略。

> **不调用真实模型**：本项目是纯本地模拟器，只根据输入的消息角色、token 数、系统提示、
> 工具调用链、窗口容量与截断策略做确定性计算，不发起任何网络请求或模型推理。
> token 数可直接在消息上指定，未指定时按 `ceil(字符数 / 4)` 粗略估算。

## 环境

- Node.js >= 24.16.0（使用内置 `node:test`，无第三方依赖）

## 快速开始

```bash
npm test                              # 等价于 node --test
node bin/validate.js examples/scenario.json
```

## 输入模型

单次请求（见 `examples/scenario.json`）：

| 字段 | 说明 |
| --- | --- |
| `messages` | 消息数组：`role`(`user`/`assistant`/`tool`/`system`)、`tokens`、`toolCalls`(含 `id`)、`toolCallId` |
| `systemPrompt` | `{ tokens }`，受保护不参与截断 |
| `windowCapacity` | 上下文窗口总容量（tokens） |
| `reserveForOutput` | 为生成输出预留的 tokens |
| `strategy.protectRecent` | 最近 N 条消息保护，不被截断 |
| `strategy.pairRepair` | `none` / `drop-orphans` / `restore-pairs` |
| `maxRetries` | 高风险时的最大重试次数 |

也支持多轮会话：传入 `turns: [{ messages: [...] }, ...]`，逐轮累积历史并验证。

## 计算逻辑

1. 预算 = `windowCapacity - reserveForOutput - 系统提示`；从最新到最旧填充，只截断最旧消息。
2. 工具配对校验：调用保留但结果被截断（`dangling-tool-call`）或结果保留但调用被截断
   （`orphan-tool-result`）都记为不完整调用。
3. 配对修复：`drop-orphans` 移除孤儿消息；`restore-pairs` 在预算内回补配对消息，
   不足时驱逐可牺牲的非配对、非保护消息。
4. 风险分级：`broken-tool-chain`、保护集/系统提示溢出为 HIGH；`context-loss`、
   `tool-output-loss` 为 WARNING。
5. 重试阶梯：restore-pairs → drop-orphans → 摘要压缩被丢弃内容重新注入 → 缩减保护集，
   直到无 HIGH 风险或重试耗尽。

## 输出

每次请求输出：保留/丢弃的消息 id、被修复移除或回补的消息、不完整工具调用清单、
token 使用明细、风险列表及恢复策略建议（`repair-tool-pairs`、`reissue-tool-calls`、
`summarize-dropped`、`pin-critical-facts`、`shrink-protected-set`）。

## 测试覆盖

- `test/truncator.test.js`：超长对话截断、最近消息保护、系统提示溢出、悬空调用/孤儿结果检测、
  两种配对修复模式、工具结果截断风险、输入校验。
- `test/retry.test.js`：高风险后重试恢复、重试预算耗尽、无风险一次通过、摘要压缩、
  多轮会话逐轮累积与截断。

## 目录结构

```
src/messages.js   消息归一化与 token 估算
src/truncator.js  截断引擎、配对校验与修复、风险与恢复建议
src/retry.js      多轮重试与摘要压缩
src/session.js    多轮会话模拟
bin/validate.js   CLI 入口
examples/         示例场景
```

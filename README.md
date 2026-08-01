# pi-deck-advisor

[English](#english) | 中文

一个 pi / PiDeck 扩展：日常任务由主模型执行，仅在**高价值节点**调用一个更强（也更贵）的顾问模型——开工蓝图、连续失败破局、重要写入定向验收。优化目标是**减少昂贵模型的调用次数**。

设计借鉴 [dae-monkey](https://gitee.com/vaan21th/dae-monkey) 的顾问协同模式：工程层强制介入（不靠主模型自觉叫顾问）、降级纪律（顾问失败绝不阻断任务）、干净上下文（顾问每次独立调用，只基于收集到的证据判断）。

## 三个触发点

| 触发点 | 时机 | 说明 |
| --- | --- | --- |
| 🗺 开工蓝图 | 手动「顾问模式：任务」`/advisor blueprint`，或开启后命中重要设计/决策/高风险任务 | 顾问先输出五段式施工蓝图（范围/顺序/禁区/验证/风险），作为隐藏上下文交给主模型执行 |
| 🧯 连续失败破局 | 同一任务内两次工具错误 | 干净上下文请求破局建议，通过 steer 注入正在运行的主模型；每任务最多一次 |
| ✅ 重要写入定向验收 | `agent_end` 时命中高风险/危险 shell 写/≥3 文件/重要路径 | 定向 git diff 交给顾问，必须返回 `VERDICT: PASS\|FAIL`；首次 FAIL 自动修复并复验一次，不循环烧钱 |

## 安装

将 `pi-deck-advisor.ts` 复制到 pi 的扩展目录：

```bash
cp pi-deck-advisor.ts ~/.pi/agent/extensions/
```

重启 pi / PiDeck 后生效。类型检查（可选）：`tsc -p tsconfig.check.json`。

## 使用

首次使用先配置顾问模型（列出已配置认证的模型，主模型不会被切换）：

```text
/advisor setup
```

之后可以：

```text
顾问模式：重构登录模块        # 或「打开/开启/进入顾问模式」、「打开」
/advisor blueprint <任务>     # 等价入口
退出顾问模式                  # 关闭本轮顾问（仅当前会话）
```

完整命令：

```text
/advisor              # 菜单
/advisor setup        # 配置默认顾问模型
/advisor model <provider/model-id>
/advisor on | off     # 会话级开关（每次启动默认关）
/advisor review on|off
/advisor status | test | reset
```

## 工作方式

- **会话级开关**：每次 agent 启动默认关闭；本会话「打开顾问模式」后保持开启，会话结束自动复位。`director`（默认顾问模型）、`autoBlueprint`、`reviewImportantWrites` 等配置跨会话持久化到 `~/.pi/agent/pi-deck-advisor.json`（可用 `PI_DECK_ADVISOR_CONFIG` 覆盖路径）。
- **跨 Provider**：顾问模型经 pi 模型注册表解析自己的 API Key / OAuth / Base URL 后直接调用，主模型可以是 DeepSeek、顾问可以是 OpenRouter/Anthropic/OpenAI，会话不切换模型。
- **降级纪律**：顾问未配置、与主模型相同、认证失败或超时时，静默降级为主模型直接执行，绝不阻断任务。
- **Plan 模式**：PiDeck Plan 模式激活时跳过蓝图（Plan 已要求只读规划），破局与验收仍可触发。
- **状态显示**：terminal 状态条与 PiDeck 底部 widget 显示 `🕶 顾问:开 · 模型 · 介入 N 次` / `顾问:关`。

## 安全与限制

- 顾问模型没有文件写工具，只基于扩展收集的有限证据做一次普通模型调用。
- 重要 diff 会发送到你配置的顾问 Provider；代码不能离开本机时请选本地模型或关闭验收。
- 非 Git 项目可蓝图、可破局，但跳过验收（没有可靠 diff，不为无证据审查付费）。
- 详细设计文档见 [按需顾问模式.md](./按需顾问模式.md)。

---

<a id="english"></a>

# pi-deck-advisor (English)

A pi / PiDeck extension: your everyday model executes tasks, and a stronger (more expensive) **advisor model** is called only at high-value moments — blueprints before work, unblocking after repeated failures, and targeted review of important writes. The goal is to **minimize expensive model calls**.

Inspired by [dae-monkey](https://gitee.com/vaan21th/dae-monkey): enforced intervention at the engineering layer (no relying on the main model to ask for help), strict degradation discipline (advisor failure never blocks the task), and clean context (each advisor call is independent, judging only collected evidence).

## Three triggers

| Trigger | When | What happens |
| --- | --- | --- |
| 🗺 Blueprint | Manual "advisor mode: task" / `/advisor blueprint`, or automatically for important design/decision/high-risk tasks while enabled | Advisor emits a five-section build blueprint (scope/order/boundaries/verification/risks), injected as hidden context for the main model |
| 🧯 Unblocking | Two tool errors within one task | Clean-context suggestion steered into the running main model; at most once per task |
| ✅ Targeted review | At `agent_end` when the task was high-risk, risky shell writes were used, ≥3 files changed, or important paths touched | Scoped git diff goes to the advisor, which must reply `VERDICT: PASS\|FAIL`; first FAIL triggers one fix-and-re-review round, never a loop |

## Installation

Copy `pi-deck-advisor.ts` into pi's extension directory:

```bash
cp pi-deck-advisor.ts ~/.pi/agent/extensions/
```

Restart pi / PiDeck. Optional type check: `tsc -p tsconfig.check.json`.

## Usage

Configure the advisor model first (lists authenticated models; your main model is never switched):

```text
/advisor setup
```

Then:

```text
顾问模式：重构登录模块        # advisor mode with a task (Chinese trigger words)
/advisor blueprint <task>     # equivalent entry
退出顾问模式                  # exit advisor mode (current session only)
```

All commands:

```text
/advisor              # menu
/advisor setup        # configure default advisor model
/advisor model <provider/model-id>
/advisor on | off     # session-level toggle (off by default at startup)
/advisor review on|off
/advisor status | test | reset
```

## How it works

- **Session-level toggle**: off at every agent start; stays on for the session once activated; resets when the session ends. `director`, `autoBlueprint`, `reviewImportantWrites` persist across sessions in `~/.pi/agent/pi-deck-advisor.json` (override with `PI_DECK_ADVISOR_CONFIG`).
- **Cross-provider**: the advisor is resolved through pi's model registry with its own API key / OAuth / base URL and called directly — e.g. DeepSeek as main with an OpenRouter/Anthropic/OpenAI advisor, no session model switching.
- **Degradation discipline**: missing config, advisor identical to main model, auth failure, or timeout all degrade silently to normal execution — never blocking.
- **Plan mode**: blueprints are skipped while PiDeck Plan mode is active (Plan already enforces read-only planning); unblocking and review still apply.
- **Status display**: terminal status bar and PiDeck widget show `🕶 顾问:开 · model · N calls` / `顾问:关`.

## Safety & limits

- The advisor has no file-write tools; it makes one plain model call based on limited evidence collected by the extension.
- Important diffs are sent to your configured advisor provider; use a local model or disable review if code must not leave the machine.
- Non-git projects get blueprints and unblocking, but review is skipped (no reliable diff — no paying for evidence-free review).
- Full design notes (Chinese): [按需顾问模式.md](./按需顾问模式.md).

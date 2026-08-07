# pi-deck-advisor

[English](#english) | 中文

一个 pi / PiDeck 扩展：日常任务由主模型执行，仅在**高价值节点**调用一个更强（也更贵）的顾问模型——开工蓝图、连续失败破局、重要写入定向验收。优化目标是**减少昂贵模型的调用次数**。

设计借鉴 [dae-monkey](https://gitee.com/vaan21th/dae-monkey) 的顾问协同模式：工程层强制介入（不靠主模型自觉叫顾问）、降级纪律（顾问失败绝不阻断任务）、干净上下文（顾问每次独立调用，只基于收集到的证据判断）。

## 三个触发点

| 触发点 | 时机 | 说明 |
| --- | --- | --- |
| 🗺 开工蓝图 | 手动「顾问模式：任务」`/advisor blueprint`，或开启后命中重要设计/决策/高风险任务 | 顾问先输出五段式施工蓝图（范围/顺序/禁区/验证/风险），蓝图对用户可见并注入主模型执行。手动模式选完模型即后台生成（等待大幅缩短）；自动蓝图不阻塞 agent 启动，完成后注入正在运行的 agent |
| 🧯 连续失败破局 | 同类错误连续 2 次，或异类累计 3 次 | 误差滤波（信号 vs 噪声）：仅 2 次异类失败视为瞬时噪声不动作。干净上下文请求破局建议，通过 steer 注入正在运行的主模型；每任务最多一次 |
| ✅ 重要写入定向验收 | `agent_end` 时命中高风险/危险 shell 写/≥3 文件/重要路径 | 定向 git diff 交给顾问，必须返回 `VERDICT: PASS\|FAIL`；首次 FAIL 自动修复并复验一次，不循环烧钱。验收异步后台执行，不阻塞任务结束 |

## 安装

将 `pi-deck-advisor.ts` 复制到 pi 的扩展目录：

```bash
cp pi-deck-advisor.ts ~/.pi/agent/extensions/
```

重启 pi / PiDeck 后生效。类型检查（可选）：`tsc -p tsconfig.check.json`。行为自测（可选）：`node selfcheck.mjs`（65 项断言，判定常量直接从源码提取，无复制漂移）。

集成验证（可选）：`test-integration.mjs` 用 mock pi 驱动真实扩展的事件流（误差滤波 / 任务变更重规划 / FAIL 局部再规划），首次运行前需在项目根创建软链 `node_modules/@earendil-works/pi-coding-agent → 全局 pi 安装目录`，然后 `node --experimental-strip-types test-integration.mjs`（Node ≥ 22.6）。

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

进入顾问模式时会弹出**思考强度选择**（low / medium / high / xhigh），选定后应用到当前会话；退出顾问模式或会话结束时自动恢复进入前的强度，取消选择则不会进入顾问模式。

完整命令：

```text
/advisor              # 菜单（状态化扁平设计：每项显示当前值，点按即改）
/advisor setup        # 配置默认顾问模型
/advisor model <provider/model-id>
/advisor on | off     # 会话级开关（每次启动默认关）
/advisor review on|off
/advisor status | test | reset
```

菜单交互：有默认顾问模型时进入顾问模式**不再弹模型选择**（菜单里可换）；思考强度**首次询问并记忆**，之后进入零弹窗。

## 工作方式

- **顾问调用轻思考**：蓝图/破局/验收均为固定格式产出，顾问请求通过 `streamSimple` 压到最低思考档（anthropic 系完全关闭，其余 provider 压到最低档），大幅缩短出蓝图等待时间。
- **临时换顾问模型**：设置 `PI_ADVISOR_MODEL=provider/modelId`（如 `PI_ADVISOR_MODEL=openrouter/anthropic/claude-haiku-4.5`）可在不落盘的情况下覆盖默认顾问，适合临时换更快的小模型；优先级高于配置文件，重启后失效。
- **进入/退出零思考**：选完模型与思考强度后的确认消息、退出确认消息会被拦截为「UI 状态确认」轮次——主模型只回一个 `OK`（无思考、无工具），PiDeck 轮次照常流转但几乎无感知；退出时思考强度在确认轮次结束后才恢复，不会再用高强度思考一遍。

- **会话级开关**：每次 agent 启动默认关闭；本会话「打开顾问模式」后保持开启，会话结束自动复位。`director`（默认顾问模型）、`autoBlueprint`、`reviewImportantWrites` 等配置跨会话持久化到 `~/.pi/agent/pi-deck-advisor.json`（可用 `PI_DECK_ADVISOR_CONFIG` 覆盖路径）。
- **顾问过程可见**：生成期间状态栏显示 `顾问模式 模型 · 蓝图生成中…`（固定短提示）；蓝图**一生成完，状态栏立即切到 `介入 N 次`**（不等轮次消费），全文作为可见消息显示在输出区；验收与破局结果同样对用户可见。
- **不阻塞执行**：自动蓝图与定向验收均在后台执行——自动蓝图生成完注入正在运行的 agent（agent 已结束时仅展示）；验收结果回来后直接发消息。手动模式的蓝图也在选完模型后提前启动（选模型/状态机流转时间被重叠利用）。
- **蓝图闭环**：定向验收时会携带施工蓝图，顾问对照 Scope/Verification/Boundaries 核查执行符合度，不再只评 diff 本身。
- **跨 Provider**：顾问模型经 pi 模型注册表解析自己的 API Key / OAuth / Base URL 后直接调用，主模型可以是 DeepSeek、顾问可以是 OpenRouter/Anthropic/OpenAI，会话不切换模型。
- **降级纪律**：顾问未配置、与主模型相同、认证失败或超时时，静默降级为主模型直接执行，绝不阻断任务。
- **Plan 模式**：PiDeck Plan 模式激活时跳过蓝图（Plan 已要求只读规划），破局与验收仍可触发。
- **状态显示**：terminal 状态条与 PiDeck 底部 widget 显示 `🕶 顾问模式 模型 · 介入 N 次`（蓝图生成中显示 `蓝图生成中…`，挂起等待任务显示 `等待任务`）；**不常驻**——进入顾问模式才显示，退出/会话结束自动消失。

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
| 🗺 Blueprint | Manual "advisor mode: task" / `/advisor blueprint`, or automatically for important design/decision/high-risk tasks while enabled | Advisor emits a five-section build blueprint (scope/order/boundaries/verification/risks), visible to the user and injected for the main model. Auto blueprints run in the background and never block agent startup |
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
- **Advisor output visible**: while generating, the status bar shows `顾问模式 模型 · 蓝图生成中…`; the moment the blueprint is done the status switches to `介入 N 次` immediately (no waiting for turn consumption), and the full blueprint appears in the output area as an injected visible message. Review and unblock results are visible too.
- **Status display**: terminal status bar and PiDeck widget show `🕶 顾问模式 模型 · 介入 N 次` (`蓝图生成中…` while generating, `等待任务` while awaiting a task); **not persistent** — shown only while advisor mode is active, cleared on exit.

## Safety & limits

- The advisor has no file-write tools; it makes one plain model call based on limited evidence collected by the extension.
- Important diffs are sent to your configured advisor provider; use a local model or disable review if code must not leave the machine.
- Non-git projects get blueprints and unblocking, but review is skipped (no reliable diff — no paying for evidence-free review).

## Is it actually better?

Not automatically. The value of advisor mode = (fewer rework cycles × task complexity) − advisor overhead. It only wins when blueprint/unblock/review cost less than the main model's rework it prevents; criteria and the A/B method are in [按需顾问模式.md](按需顾问模式.md#顾问模式-vs-单主模型判定标准), with a ready-to-run comparison protocol (groups, blank table, verdict thresholds) in [按需顾问模式.md](按需顾问模式.md#对比验证操作手册).

Minimal per-task record (full table in the Chinese doc):

| Task | Group (A/B) | Total tokens | Quality (1-5) |
|---|---|---|---|
| T01 | A |  |  |

Full design notes (Chinese): [按需顾问模式.md](./按需顾问模式.md).

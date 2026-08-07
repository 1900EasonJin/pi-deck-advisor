/**
 * pi-deck-advisor 集成验证（真实扩展 + mock pi 事件驱动）
 *
 * 加载真实 pi-deck-advisor.ts，mock pi/ctx 接口，驱动真实事件流，验证
 * 工程控制论蒸馏的三项改动：
 *   A. 误差滤波：同类×2 / 异类×3 才破局；异类×2 不动作
 *   B. 任务变更重规划：参考输入突变 → 旧蓝图作废 + 提示；短指令「继续」不误杀
 *   C. FAIL 局部再规划：验收 prompt 要求局部施工段，followUp 携带修复指引
 *
 * 运行：node --experimental-strip-types test-integration.mjs
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const WORK = "/tmp/pi-advisor-itest/work";
const CFG = "/tmp/pi-advisor-itest/advisor.json";

// ── 测试环境：临时 git 仓库 + 顾问配置 ──
rmSync("/tmp/pi-advisor-itest", { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(join(WORK, "a.ts"), "export const a = 1;\n");
writeFileSync(CFG, JSON.stringify({
	version: 1,
	enabled: false,
	director: { provider: "mock", modelId: "advisor-1" },
	reviewImportantWrites: true,
	autoBlueprint: true,
	maxDiffChars: 36000,
}));
await execFileP("git", ["init", "-q"], { cwd: WORK });
await execFileP("git", ["config", "user.email", "t@t"], { cwd: WORK });
await execFileP("git", ["config", "user.name", "t"], { cwd: WORK });
await execFileP("git", ["add", "-A"], { cwd: WORK });
await execFileP("git", ["commit", "-q", "-m", "init"], { cwd: WORK });
process.env.PI_DECK_ADVISOR_CONFIG = CFG;
process.env.PI_CODING_AGENT_DIR = "/tmp/pi-advisor-itest/agentdir";
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

// ── mock pi / ctx ──
const advisorReplies = [];
const calls = { sendMessage: [], sendUserMessage: [], advisorPrompts: [], select: [], notify: [] };
const handlers = {};

const pi = {
	on(ev, h) { (handlers[ev] ??= []).push(h); },
	async emit(ev, event, ctx) {
		let out;
		for (const h of handlers[ev] ?? []) out = await h(event, ctx);
		return out;
	},
	sendMessage(msg, opts) { calls.sendMessage.push({ msg, opts }); },
	sendUserMessage(text, opts) { calls.sendUserMessage.push({ text, opts }); },
	registerCommand() {},
	getThinkingLevel() { return "high"; },
	setThinkingLevel() {},
	async exec(cmd, args, opts) {
		try {
			const { stdout } = await execFileP(cmd, args, { cwd: opts?.cwd });
			return { code: 0, stdout };
		} catch (e) {
			return { code: 1, stdout: "", stderr: String(e.stderr ?? "") };
		}
	},
};
const ctx = {
	cwd: WORK,
	model: { provider: "main", id: "main-1" },
	signal: new AbortController().signal,
	sessionManager: { getEntries: () => [], getBranch: () => "main" },
	hasPendingMessages: () => false,
	ui: {
		select: async (q) => { calls.select.push(q); return "low"; },
		notify: (m, l) => calls.notify.push({ m, l }),
		status: () => {},
		setStatus: () => {},
		setWidget: () => {},
		input: async () => null,
	},
	modelRegistry: {
		find: () => ({ provider: "mock", id: "advisor-1", api: "mock-api" }),
		getProvider: () => ({
			streamSimple: (_model, req) => { // 真实 pi 同步返回 EventStream（含 result()），扩展不 await
				const userPrompt = req.messages.map((m) => m.content?.[0]?.text ?? "").join("\n");
				calls.advisorPrompts.push(userPrompt);
				return {
					result: async () => ({
						content: [{ type: "text", text: advisorReplies.shift() ?? "advisor reply" }],
					}),
				};
			},
		}),
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {}, env: {} }),
		getProviderAuth: async () => null,
	},
};

const { default: piDeckAdvisorExtension } = await import("./pi-deck-advisor.ts");
piDeckAdvisorExtension(pi);

let passed = 0;
let failed = 0;
const assert = (name, cond, extra = "") => {
	if (cond) { passed++; console.log(`  ✓ ${name}`); }
	else { failed++; console.log(`  ✗ ${name}${extra ? `\n    → ${extra}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toolErr = (toolName, errText) => ({ toolName, input: {}, isError: true, content: [{ type: "text", text: errText }] });

await pi.emit("session_start", {}, ctx);
console.log("== 场景 B：任务变更重规划 ==");

// B1：手动进入顾问模式 + 生成蓝图
advisorReplies.push("【施工蓝图】\n施工范围（Scope）：重构登录模块\n执行顺序（Order）：1. 拆分 2. 测试\n禁区（Boundaries：不要做什么）：不动数据库\n验证（Verification：如何验证完成）：lint+测试通过\n风险（Risks）：低");
const r1 = await pi.emit("input", { source: "user", text: "顾问模式：重构登录模块" }, ctx);
assert("B1 触发词剥离放行任务文本", r1?.text === "重构登录模块");
const r2 = await pi.emit("before_agent_start", { prompt: "重构登录模块" }, ctx);
assert("B1 蓝图注入主模型（手动分支）", r2?.message?.customType === "pi-deck-advisor-blueprint", JSON.stringify(r2?.message?.customType));

// B2：短延续指令「继续」→ 不作废旧蓝图
await pi.emit("input", { source: "user", text: "继续" }, ctx);
const r3 = await pi.emit("before_agent_start", { prompt: "继续" }, ctx);
assert(
	"B2 「继续」不触发任务变更提示",
	!calls.sendMessage.some((c) => c.msg.customType === "pi-deck-advisor-blueprint-stale"),
	JSON.stringify(calls.sendMessage.map((c) => c.msg.customType)),
);
assert("B2 不生成新蓝图（普通延续）", r3 === undefined);

// B3：参考输入突变 → 作废旧蓝图 + 提示
await pi.emit("input", { source: "user", text: "把支付流程改为分页加载" }, ctx);
await pi.emit("before_agent_start", { prompt: "把支付流程改为分页加载" }, ctx);
const stale = calls.sendMessage.find((c) => c.msg.customType === "pi-deck-advisor-blueprint-stale");
assert("B3 任务变更提示已注入", !!stale, JSON.stringify(calls.sendMessage.map((c) => c.msg.customType)));
assert("B3 提示文案含「作废」", stale?.msg?.content?.includes("作废"));

// B4：变更后破局 prompt 不再携带旧蓝图（lastBlueprint 已作废）
await pi.emit("agent_start", {}, ctx);
advisorReplies.push("破局建议：先检查依赖版本");
await pi.emit("turn_start", { turnIndex: 0 }, ctx);
await pi.emit("tool_result", toolErr("bash", "Error: ENOENT: no such file or directory"), ctx);
await pi.emit("turn_start", { turnIndex: 1 }, ctx);
await pi.emit("tool_result", toolErr("bash", "Error: ENOENT: no such file or directory"), ctx);
const bailPromptB = calls.advisorPrompts[calls.advisorPrompts.length - 1];
assert("B4 破局 prompt 不含旧蓝图", !bailPromptB.includes("已有施工蓝图"), bailPromptB.slice(0, 100));
assert("B4 破局已触发（steer 注入）", calls.sendUserMessage.some((c) => c.opts?.deliverAs === "steer"));

console.log("== 场景 A：误差滤波 ==");

// A-异：2 次异类失败 → 不破局（噪声观察）
await pi.emit("agent_start", {}, ctx);
await pi.emit("turn_start", { turnIndex: 0 }, ctx);
await pi.emit("tool_result", toolErr("bash", "Error: ENOENT: no such file or directory"), ctx);
await pi.emit("turn_start", { turnIndex: 1 }, ctx);
await pi.emit("tool_result", toolErr("read", "Error: EACCES: permission denied"), ctx);
const steerBefore = calls.sendUserMessage.filter((c) => c.opts?.deliverAs === "steer").length;
assert("A-异 2 次异类失败不触发破局", steerBefore === 1, `steer 次数=${steerBefore}`);

// A-异3：第 3 个异类 → 结构性卡死，触发破局
advisorReplies.push("破局建议：环境问题，检查权限");
await pi.emit("turn_start", { turnIndex: 2 }, ctx);
await pi.emit("tool_result", toolErr("bash", "Command failed: npm install"), ctx);
const steerAfter = calls.sendUserMessage.filter((c) => c.opts?.deliverAs === "steer").length;
assert("A-异3 累计 3 次异类触发破局", steerAfter === 2, `steer 次数=${steerAfter}`);
const bailPromptA3 = calls.advisorPrompts[calls.advisorPrompts.length - 1];
assert("A-异3 破局 prompt 标注非同类（无同类标记）", !bailPromptA3.includes("疑似同一根因反复触发"));

// A-同：同类错误连续 2 次 → 立即破局 + 同类标注
await pi.emit("agent_start", {}, ctx);
advisorReplies.push("破局建议：同类错误，检查路径拼接");
await pi.emit("turn_start", { turnIndex: 0 }, ctx);
await pi.emit("tool_result", toolErr("edit", "Error: ENOENT: no such file or directory"), ctx);
await pi.emit("turn_start", { turnIndex: 1 }, ctx);
await pi.emit("tool_result", toolErr("edit", "Error: ENOENT: no such file or directory"), ctx);
const steerSame = calls.sendUserMessage.filter((c) => c.opts?.deliverAs === "steer").length;
assert("A-同 2 次同类失败触发破局", steerSame === 3, `steer 次数=${steerSame}`);
const bailPromptSame = calls.advisorPrompts[calls.advisorPrompts.length - 1];
assert("A-同 破局 prompt 标注「疑似同一根因反复触发」", bailPromptSame.includes("疑似同一根因反复触发"));

console.log("== 场景 C：验收 FAIL 局部再规划 ==");

// C1：3 个文件写入 → agent_end 触发定向验收，prompt 要求局部施工段
await pi.emit("agent_start", {}, ctx);
writeFileSync(join(WORK, "a.ts"), "export const a = 2;\n");
writeFileSync(join(WORK, "b.ts"), "export const b = 2;\n");
writeFileSync(join(WORK, "c.ts"), "export const c = 2;\n");
for (const [tool, f] of [["edit", "a.ts"], ["write", "b.ts"], ["edit", "c.ts"]]) {
	await pi.emit("tool_execution_start", { toolName: tool, args: { path: f } }, ctx);
}
advisorReplies.push("VERDICT: FAIL\n问题：缺少空值校验。\n修正后局部施工段：在入口补空值校验，跑 lint 自验。");
await pi.emit("agent_end", { messages: [] }, ctx);
await sleep(300); // runReview 异步后台执行
const reviewPrompt = calls.advisorPrompts.find((p) => p.includes("定向验收"));
assert("C1 验收 prompt 存在", !!reviewPrompt);
assert("C1 验收 prompt 要求「修正后局部施工段」", reviewPrompt.includes("修正后局部施工段"));
const failMsg = calls.sendMessage.find((c) => c.msg.customType === "pi-deck-advisor-review-fail");
assert("C1 FAIL → followUp 修复消息", !!failMsg);
assert("C1 followUp 携带局部施工段指引", failMsg?.msg?.content?.includes("修正后局部施工段修复"), failMsg?.msg?.content?.slice(0, 80));

// 验证工作区确有改动（a.ts 已跟踪 diff；b/c.ts 未跟踪，由 collectUntracked 收集进验收证据）
const { stdout: statusOut } = await execFileP("git", ["status", "--short"], { cwd: WORK });
assert(
	"C1 工作区改动齐全（验收证据有效）",
	statusOut.includes("a.ts") && statusOut.includes("b.ts") && statusOut.includes("c.ts"),
	statusOut,
);

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);

/**
 * PiDeck 按需顾问模式 Extension
 *
 * 主模型负责日常执行，仅在以下高价值节点调用一个能力更强、价格更高的顾问模型，
 * 优化目标是减少昂贵模型调用次数：
 *
 * 1. 手动顾问模式（可自己触发）：用户输入「顾问模式：任务」或
 *    `/advisor blueprint 任务` → 弹出 ask 选择顾问模型 → 顾问先生成施工蓝图
 *    （施工范围/顺序/禁区/验证/风险）→ 作为隐藏上下文交给主模型执行。
 * 2. 连续失败破局（自动）：两次有意义的工具错误后，用干净上下文请求顾问建议，
 *    通过 steer 注入正在运行的主模型；每任务最多一次。
 * 3. 重要写入定向验收（自动）：agent_end 时对高风险/多文件/重要路径的改动
 *    收集定向 git diff 交给顾问，必须返回 VERDICT: PASS|FAIL；首次 FAIL 合并为
 *    一条 followUp 复验一次；PASS/二次 FAIL 延迟到 agent_settled 展示。
 *
 * 顾问模型没有文件写工具，只做一次普通模型调用；主模型与会话均不被切换。
 * 顾问配置不可用、与主模型相同或调用失败时，降级为主模型直接执行，不阻断任务。
 *
 * 配置持久化到 getAgentDir()/pi-deck-advisor.json（可用 PI_DECK_ADVISOR_CONFIG
 * 环境变量覆盖路径），采用临时文件替换方式原子保存，director 不被字段白名单丢弃。
 */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { watch } from "node:fs";
import { access, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

interface ModelRef {
	provider: string;
	modelId: string;
}

interface AdvisorConfig {
	version: 1;
	enabled: boolean;
	/** 默认顾问模型（手动模式每次仍可重新选择） */
	director: ModelRef | null;
	/**
	 * 蓝图阈值 1~10。当前版本蓝图仅手动触发（「顾问模式：任务」/ `/advisor blueprint`），
	 * 自动评分触发未启用；保留此字段仅为兼容旧配置文件，不参与任何判断。
	 */
	blueprintThreshold: number;
	/** 重要写入定向验收开关 */
	reviewImportantWrites: boolean;
	/** 自动蓝图：重要设计/决策/高风险任务自动请顾问出施工蓝图（会话内开启后生效） */
	autoBlueprint: boolean;
	/** 发送给顾问的 diff 最大字符数 */
	maxDiffChars: number;
}

const DEFAULT_CONFIG: AdvisorConfig = {
	version: 1,
	enabled: false, // 按需开启：默认关闭，仅用户显式进入时开启；enabled 不持久化生效，每次启动强制关
	director: null,
	blueprintThreshold: 4,
	reviewImportantWrites: true,
	autoBlueprint: true,
	maxDiffChars: 36000,
};

function configPath(): string {
	return process.env.PI_DECK_ADVISOR_CONFIG || join(getAgentDir(), "pi-deck-advisor.json");
}

async function loadConfig(): Promise<AdvisorConfig> {
	try {
		const raw = await readFile(configPath(), "utf8");
		const parsed = JSON.parse(raw) as Partial<AdvisorConfig>;
		return { ...DEFAULT_CONFIG, ...parsed };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

async function saveConfig(cfg: AdvisorConfig): Promise<void> {
	try {
		const path = configPath();
		await mkdir(dirname(path), { recursive: true });
		// 临时文件替换方式保存完整配置，避免部分字段被白名单静默丢弃
		const tmp = `${path}.tmp`;
		await writeFile(tmp, JSON.stringify(cfg, null, 2), "utf8");
		await rename(tmp, path);
	} catch (error) {
		// 保存失败不阻断任务：进程内配置仍生效，下次启动回退默认/旧配置
		console.error(`[pi-deck-advisor] 配置保存失败: ${error instanceof Error ? error.message : String(error)}`);
	}
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/** 会话消息的宽松形状（事件/注入消息类型未完全收窄时的公共投影） */
interface SessionMessageLike {
	role?: string;
	customType?: string;
	content?: unknown;
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
	return (
		!!block &&
		typeof block === "object" &&
		(block as { type?: unknown }).type === "text" &&
		typeof (block as { text?: unknown }).text === "string"
	);
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n…[截断 ${text.length - maxChars} 字符]`;
}

/** 安全序列化工具参数（BigInt/循环引用时降级，不抛异常中断破局） */
function safeStringify(value: unknown): string {
	try {
		return JSON.stringify(value ?? {});
	} catch {
		return "(无法序列化)";
	}
}

// ---------------------------------------------------------------------------
// 任务账本（轻量版 · pi 特点适配）
// ---------------------------------------------------------------------------
// pi 的 agent 一轮 = 一个任务：账本在 agent_start 重置，只服务任务中途的破局。
// 记「已验证 ✓（别推翻）/ 已排除 ✗（别再走）」，破局时注入顾问，避免重复建议死路。
// 扩展只能机械记账（无 LLM 语义判断）：verified 只记写工具成功，跳过只读噪声。

interface LedgerEntry {
	kind: "verified" | "ruledout";
	text: string;
}

const LEDGER_CAP_PER_KIND = 6; // 每类上限：防破局 prompt 膨胀

function addLedger(ledger: LedgerEntry[], kind: LedgerEntry["kind"], text: string): void {
	if (ledger.some((e) => e.kind === kind && e.text === text)) return; // 去重
	ledger.push({ kind, text });
	const overflow = ledger.filter((e) => e.kind === kind).length - LEDGER_CAP_PER_KIND;
	if (overflow > 0) {
		const idx = ledger.findIndex((e) => e.kind === kind);
		ledger.splice(idx, 1); // 删最早一条
	}
}

/** 工具参数摘要：优先提取路径/命令，避免整段参数入账 */
function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const record = args as Record<string, unknown>;
	if (typeof record.patch === "string") return `patch(${record.patch.length} 字符)`;
	const p = record.path ?? record.file;
	if (typeof p === "string" && p.length > 0) return `文件 ${p}`;
	if (typeof record.command === "string" && record.command.length > 0) {
		return `命令 ${truncate(record.command, 80)}`;
	}
	return truncate(safeStringify(args), 80);
}

function extractText(message: { content?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(isTextBlock)
		.map((block) => block.text)
		.join("\n")
		.trim();
}

/** 从消息 content 中提取工具错误输出 */
function extractErrorText(content: unknown): string {
	return truncate(extractText({ content }), 3000);
}

/** 单文件读取上限：超过视为超大文件直接跳过（防御：lockfile/构建产物可达数百 MB） */
const MAX_SAFE_READ_BYTES = 1_000_000;

async function safeReadFile(path: string, maxLines: number): Promise<string | null> {
	try {
		const info = await stat(path);
		if (info.size > MAX_SAFE_READ_BYTES) return null;
		const raw = await readFile(path, "utf8");
		const lines = raw.split("\n").slice(0, maxLines).join("\n");
		return lines;
	} catch {
		return null;
	}
}

function parseModelRef(raw: string): ModelRef | null {
	const idx = raw.indexOf("/");
	if (idx <= 0 || idx === raw.length - 1) return null;
	return { provider: raw.slice(0, idx), modelId: raw.slice(idx + 1) };
}

function modelKey(ref: ModelRef): string {
	return `${ref.provider}/${ref.modelId}`;
}

// 写工具集合：从 tool_execution_start 开始记录涉及的文件
const WRITE_TOOLS = new Set(["edit", "write"]);

function isWriteTool(name: string): boolean {
	return WRITE_TOOLS.has(name) || name === "apply_patch" || name === "patch";
}

function extractFilePath(args: unknown): string | null {
	if (!args || typeof args !== "object") return null;
	const record = args as Record<string, unknown>;
	const p = record.path ?? record.file ?? record.filePath;
	return typeof p === "string" && p.length > 0 ? p : null;
}

// apply_patch/patch 的参数是 patch 文本而非路径字段：从 `+++ b/xxx` 行提取涉及文件
function extractPatchPaths(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const patch = (args as Record<string, unknown>).patch;
	if (typeof patch !== "string" || patch.length === 0) return [];
	const paths = [...patch.matchAll(/^\+\+\+\s+(?:b\/)?(\S+?)(?:\s|$)/gm)]
		.map((match) => match[1])
		.filter((p) => p.length > 0 && p !== "/dev/null");
	return [...new Set(paths)];
}

// 风险较高的 shell 写操作（用于验收触发条件）
const RISKY_SHELL_PATTERNS = [
	/\brm\b/, /\bmv\b/, /\btee\b/, /\btruncate\b/, /\bchmod\b/, /\bchown\b/, /\bdd\b/,
	// 输出重定向到真实文件才算危险写；排除 > /dev/null 与 2>&1 等常见无害用法
	/(^|[^<])>(?!>)(?!\s*\/dev\/null\b)(?!&)/, />>(?!\s*\/dev\/null\b)/, /\bsudo\b/, /\bgit\s+push\b/, /\bnpm\s+publish\b/,
	/\bkill\b/, /\bshutdown\b/, /\bmkfs/,
];

// 重要路径：lockfile / 工作流 / 迁移 / 鉴权安全 / 主进程 / 共享类型
const IMPORTANT_PATH_PATTERNS = [
	/package\.json$/, /package-lock\.json$/, /pnpm-lock\.yaml$/, /yarn\.lock$/, /bun\.lockb$/,
	/Cargo\.lock$/, /go\.sum$/, /go\.mod$/, /requirements.*\.txt$/, /pyproject\.toml$/, /Pipfile$/,
	/\.github\/workflows\//, /\.gitlab-ci\.yml$/, /workflow/i,
	/migration/i, /\.sql$/,
	/auth/i, /security/i, /\.env/, /credential/i, /secret/i,
	/src\/main/, /main\.(ts|js|py|go)$/, /index\.(ts|js|py)$/, /app\.(ts|js|py)$/, /server\.(ts|js|py)$/,
	/(^|\/)(types|shared|common|lib)\//,
];

function isImportantPath(p: string): boolean {
	return IMPORTANT_PATH_PATTERNS.some((pattern) => pattern.test(p));
}

// 高风险任务关键词：安全/权限/生产/部署/数据库迁移/破坏性操作不受阈值影响
const HIGH_RISK_PATTERNS = [
	/安全|权限|生产|部署|迁移|数据库|破坏|上线|回滚|密钥|密码|鉴权|认证|删除|清空/i,
	/\bsecurity\b/i, /\bpermission/i, /\bprod(uction)?\b/i, /\bdeploy/i, /\bmigration/i,
	/\brm\s+-rf\b/, /\bsudo\b/i, /\bDROP\s+TABLE\b/i, /\bDELETE\s+FROM\b/i,
	/\bdatabase\b/i, /\bauth/i, /\bcredential/i, /\bsecret/i,
];

function isHighRiskTask(text: string): boolean {
	return HIGH_RISK_PATTERNS.some((pattern) => pattern.test(text));
}

// 设计/决策类任务关键词：命中即视为「重要设计思考」，自动请顾问出蓝图
const DESIGN_PATTERNS = [
	/设计|架构|方案|选型|权衡|重构|决策|规划|技术栈|接口设计|数据库设计|目录结构|模块划分|怎么实现|如何实现|怎么改|如何改|评审|评估|对比|调研/i,
	/\bdesign\b|\barchitecture\b|\bdecision\b|\brefactor\b|\bproposal\b/i,
];

function isDesignTask(text: string): boolean {
	return DESIGN_PATTERNS.some((pattern) => pattern.test(text));
}

/** 判断当前是否处于 PiDeck Plan 模式（规划中）或执行阶段（已有计划） */
// 软耦合：依赖 pi-deck-plan-mode 扩展注入消息的 customType（当前与
// ~/.pi/agent/extensions/pi-deck-plan-mode.ts 一致）。若该扩展改名，此判定
// 静默失效——后果仅为 Plan 模式下也调一次顾问，不阻断任务。
function isPlanModeActive(ctx: ExtensionContext): boolean {
	const entries = ctx.sessionManager.getEntries();
	// 从最新往旧扫：先碰到 Plan 注入消息 → 模式激活；先碰到普通用户消息 → 已退出
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const message = entry.message as SessionMessageLike;
		if (
			message.customType === "pi-deck-plan-mode-context" ||
			message.customType === "pi-deck-plan-execution-context"
		) {
			return true;
		}
		if (message.role === "user" && Array.isArray(message.content)) {
			return false;
		}
	}
	return false;
}

// ---------------------------------------------------------------------------
// Git 辅助
// ---------------------------------------------------------------------------

async function runGit(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string> {
	try {
		const result = await pi.exec("git", args, { cwd, timeout: 10000 });
		return result.code === 0 ? (result.stdout ?? "") : "";
	} catch {
		return "";
	}
}

async function isGitRepo(pi: ExtensionAPI, cwd: string): Promise<boolean> {
	try {
		const result = await pi.exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 5000 });
		return result.code === 0 && (result.stdout ?? "").trim() === "true";
	} catch {
		return false;
	}
}

/** 收集未跟踪新文件的有限内容 */
async function collectUntracked(cwd: string, status: string): Promise<string> {
	const paths = status
		.split("\n")
		.filter((line) => line.startsWith("?? "))
		.map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
		.filter(Boolean);
	const parts: string[] = [];
	let total = 0;
	for (const p of paths.slice(0, 5)) {
		const content = await safeReadFile(join(cwd, p), 40);
		if (content === null) continue;
		const piece = `### ${p}（未跟踪新文件）\n${truncate(content, 1000)}`;
		parts.push(piece);
		total += piece.length;
		if (total > 4000) break;
	}
	return parts.join("\n\n");
}

interface DiffInfo {
	status: string;
	diff: string;
	untracked: string;
}

async function collectDiff(pi: ExtensionAPI, ctx: ExtensionContext, maxChars: number): Promise<DiffInfo | null> {
	const cwd = ctx.cwd;
	if (!(await isGitRepo(pi, cwd))) return null; // 非 Git 项目跳过验收，避免为无证据审查付费
	const [status, work, cached] = await Promise.all([
		runGit(pi, cwd, ["status", "--short"]),
		runGit(pi, cwd, ["diff"]),
		runGit(pi, cwd, ["diff", "--cached"]),
	]);
	const untracked = await collectUntracked(cwd, status);
	return {
		status: truncate(status, 3000),
		diff: truncate(`${work}\n${cached}`.trim(), maxChars),
		untracked,
	};
}

// ---------------------------------------------------------------------------
// 顾问调用（跨 Provider，不切换当前会话模型）
// ---------------------------------------------------------------------------

const CALL_TIMEOUT_MS = 120_000;

/**
 * 通过 modelRegistry 解析顾问模型及其 Provider，直接发起一次普通模型调用。
 * 返回输出文本；任何失败（模型缺失/认证缺失/超时/与主模型相同）返回 null，
 * 由调用方降级处理，不阻断用户任务。
 */
async function callAdvisor(
	ctx: ExtensionContext,
	ref: ModelRef,
	systemPrompt: string,
	userPrompt: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const advisor = ctx.modelRegistry.find(ref.provider, ref.modelId);
	if (!advisor) return null;

	// 当前主模型与顾问模型完全相同时跳过：重复调用没有模型分层收益
	const current = ctx.model;
	if (current && current.provider === advisor.provider && current.id === advisor.id) return null;

	const provider = ctx.modelRegistry.getProvider(advisor.provider);
	if (!provider) return null;

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(advisor);
	if (!auth.ok || !auth.apiKey) return null;

	// 动态 Base URL（OAuth / 自定义 provider）需要覆盖到模型上
	const providerAuth = await ctx.modelRegistry.getProviderAuth(advisor.provider);
	const effectiveAdvisor = providerAuth?.auth?.baseUrl
		? { ...advisor, baseUrl: providerAuth.auth.baseUrl }
		: advisor;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
	// 外部 signal（如 ctx.signal）与内部超时都接到同一 controller：避免传入外部 signal 时超时保护失效
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const stream = provider.stream(
			effectiveAdvisor,
			{
				systemPrompt,
				messages: [
					{
						role: "user" as const,
						content: [{ type: "text" as const, text: userPrompt }],
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: auth.apiKey,
				headers: auth.headers,
				env: auth.env,
				signal: controller.signal,
			},
		);
		const result = await stream.result();
		const text = result.content
			.filter(isTextBlock)
			.map((block) => block.text)
			.join("\n")
			.trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

// ---------------------------------------------------------------------------
// 蓝图输入收集
// ---------------------------------------------------------------------------

async function buildProjectOverview(cwd: string): Promise<string> {
	const lines: string[] = [];
	try {
		const entries = await readdir(cwd, { withFileTypes: true });
		const dirs = entries
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
			.map((entry) => entry.name);
		const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).slice(0, 30);
		lines.push(`目录: ${dirs.slice(0, 30).join(", ") || "(无)"}`);
		lines.push(`文件(前30): ${files.join(", ") || "(无)"}`);
	} catch {
		lines.push("(无法读取目录)");
	}
	const stackFiles = [
		"AGENTS.md", "package.json", "pyproject.toml", "Cargo.toml", "go.mod",
		"tsconfig.json", "requirements.txt", "pom.xml", "build.gradle",
	];
	const found: string[] = [];
	for (const file of stackFiles) {
		try {
			await access(join(cwd, file));
			found.push(file);
		} catch {
			// 不存在，跳过
		}
	}
	if (found.length > 0) lines.push(`技术栈入口: ${found.join(", ")}`);
	if (found.includes("AGENTS.md")) {
		const content = await safeReadFile(join(cwd, "AGENTS.md"), 30);
		if (content !== null) lines.push(`AGENTS.md（前30行）:\n${truncate(content, 1500)}`);
	}
	return lines.join("\n");
}

function buildRecentContext(ctx: ExtensionContext): string {
	const parts: string[] = [];
	// getBranch() 为 root→leaf（旧→新），须倒序遍历才能取到「最近」的消息
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0 && parts.length < 6; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const message = entry.message as SessionMessageLike;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (message.customType) continue; // 跳过扩展注入的隐藏消息
		const text = extractText(message);
		if (!text) continue;
		parts.push(`${message.role === "user" ? "用户" : "助手"}: ${truncate(text, 400)}`);
	}
	return parts.join("\n") || "(无)";
}

/** 从任务文本中提取用户 @ 提及的文件 */
function extractReferencedFiles(task: string): string[] {
	const result: string[] = [];
	for (const match of task.matchAll(/@([^\s，。；、,;]+)/g)) {
		const path = match[1] ?? "";
		if (path && !path.startsWith("http") && path.length < 200) result.push(path);
	}
	return [...new Set(result)];
}

async function buildBlueprintInput(pi: ExtensionAPI, ctx: ExtensionContext, task: string): Promise<string> {
	const cwd = ctx.cwd;
	const sections: string[] = [];
	sections.push(`## 用户目标\n${task}`);
	sections.push("## 触发原因\n用户手动进入顾问模式（本次任务）");
	if (await isGitRepo(pi, cwd)) {
		const status = await runGit(pi, cwd, ["status", "--short"]);
		const diffStat = await runGit(pi, cwd, ["diff", "--stat"]);
		sections.push(`## Git status\n${truncate(status, 2000) || "(clean)"}`);
		sections.push(`## Diff stat\n${truncate(diffStat, 2000) || "(无改动)"}`);
	}
	sections.push(`## 项目结构\n${await buildProjectOverview(cwd)}`);
	const refs = extractReferencedFiles(task);
	if (refs.length > 0) {
		const parts: string[] = [];
		for (const p of refs.slice(0, 4)) {
			const content = await safeReadFile(resolve(cwd, p), 60);
			if (content !== null) parts.push(`### ${p}\n${truncate(content, 2000)}`);
		}
		if (parts.length > 0) sections.push(`## 用户提及的文件\n${parts.join("\n\n")}`);
	}
	sections.push(`## 最近会话（精简）\n${buildRecentContext(ctx)}`);
	return sections.join("\n\n");
}

// ---------------------------------------------------------------------------
// 破局输入
// ---------------------------------------------------------------------------

interface FailedTool {
	toolName: string;
	args: unknown;
	error: string;
}

/** 渲染任务账本给顾问看（✓ 别推翻 · ✗ 别再走） */
function renderLedger(ledger: LedgerEntry[]): string {
	if (ledger.length === 0) return "";
	const lines = ledger.map((e) => `  ${e.kind === "verified" ? "✓" : "✗"}: ${e.text}`);
	return [
		"## 任务进展账本",
		lines.join("\n"),
		"【怎么用】✓ 已验证的别推翻 · ✗ 已排除的别再建议（或换思路绕开）· 新路径避开 ✗ 列表。",
	].join("\n");
}

function buildBailoutPrompt(
	failures: FailedTool[],
	task: string,
	blueprint: string | null,
	ledger: LedgerEntry[],
): string {
	const lines: string[] = [];
	failures.forEach((failure, index) => {
		lines.push(
			[
				`失败 ${index + 1}：工具 ${failure.toolName}`,
				`参数: ${truncate(safeStringify(failure.args), 800)}`,
				`错误输出: ${failure.error}`,
			].join("\n"),
		);
	});
	return [
		renderLedger(ledger),
		`## 原始任务目标\n${truncate(task || "(未知)", 1500)}`,
		blueprint ? `## 已有施工蓝图\n${truncate(blueprint, 3000)}` : "",
		`## 连续工具失败\n${lines.join("\n\n")}`,
	].filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------------------
// 验收 prompt
// ---------------------------------------------------------------------------

function buildReviewPrompt(info: DiffInfo): string {
	return [
		"请以资深工程师视角审查以下代码变更（定向验收，不是全仓库 Review）。",
		"第一行必须严格是：VERDICT: PASS 或 VERDICT: FAIL",
		"若 FAIL：随后列出最小修复要求（简洁、可直接执行的要点）与理由。",
		"若 PASS：随后用一句话说明通过理由即可。",
		"",
		`<git status>\n${info.status}</git status>`,
		`<diff>\n${info.diff}</diff>`,
		info.untracked ? `<untracked new files>\n${info.untracked}</untracked>` : "",
	].filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------------------
// 系统提示词
// ---------------------------------------------------------------------------

/** 五段式蓝图段落标题（单一来源；若有下游解析依赖，勿逐字改动） */
const BLUEPRINT_SECTIONS = [
	"施工范围（Scope）",
	"执行顺序（Order）",
	"禁区（Boundaries：不要做什么）",
	"验证（Verification：如何验证完成）",
	"风险（Risks）",
] as const;

const BLUEPRINT_SYSTEM = [
	"You are the advisor (director) model for a coding task. The main model will execute the work.",
	"Output ONLY a concise executable blueprint with exactly these sections:",
	...BLUEPRINT_SECTIONS.map((section) => `- ${section}`),
	"Quality bar:",
	"- Order (执行顺序): list concrete file paths with rough locations; give key code snippets directly, never vague suggestions.",
	"- Verification (验证): name runnable commands or observable criteria (e.g. tsc, tests); never 'make sure it works'.",
	"- Risks (风险): only your top 1~3 concerns, each with a one-line fallback.",
	"No preamble, no fluff.",
].join("\n");

const BAILOUT_SYSTEM = [
	"You are an expert debugging advisor. The main model is stuck with repeated tool failures.",
	"Given the failure context below, output a concise unblocking suggestion:",
	"likely root cause, the single next command or action to try, and what to avoid.",
	"Keep it under 300 words, in the same language as the failure context.",
].join("\n");

const REVIEW_SYSTEM = [
	"You are a senior engineer performing targeted review of a code change.",
	"The main agent will execute fixes if you return FAIL.",
	"Be strict, not a pushover: every judgment must cite evidence from the diff. Do not invent problems; do not rubber-stamp.",
	"Judge correctness, safety, and whether the change matches its purpose.",
	"Do not request full-repo refactors.",
].join("\n");

// ---------------------------------------------------------------------------
// 主扩展
// ---------------------------------------------------------------------------

export default function piDeckAdvisorExtension(pi: ExtensionAPI): void {
	// ---- 状态 ----
	let config: AdvisorConfig = { ...DEFAULT_CONFIG };
	/** 配置文件监听（热加载：外部改动立即重读并刷新状态） */
	let configWatcher: ReturnType<typeof watch> | null = null;
	let configReloadTimer: ReturnType<typeof setTimeout> | null = null;
	/** 手动顾问模式：待生成蓝图的任务 */
	let pendingAdvisorTask: { task: string; model: ModelRef } | null = null;
	/** 当前任务原始目标（before_agent_start 记录，用于高风险判断） */
	let currentTaskPrompt = "";
	/** 最近一份蓝图（破局时复用） */
	let lastBlueprint: string | null = null;
	/** 本轮写过的文件（agent_start 重置） */
	const wroteFiles = new Set<string>();
	/** 本轮是否用过风险较高的 shell 写操作 */
	let riskyShellUsed = false;
	/** 连续失败计数（turn 去重） */
	let errorCount = 0;
	/** 记录错误的 turn，避免并行工具一次报错算多次 */
	let errorTurn = -2; // 与 currentTurnIndex 初始值错开，避免首个错误被「同 turn 去重」吞掉
	let currentTurnIndex = -1;
	/** 每任务只破局一次 */
	let bailoutDone = false;
	/** 最近两次失败信息 */
	let failures: FailedTool[] = [];
	/** 任务账本（agent_start 重置）：已验证 ✓ / 已排除 ✗，破局时注入顾问 */
	const ledger: LedgerEntry[] = [];
	/** 验收 FAIL 后等待复验（下一轮 agent_end 消费） */
	let pendingReReview = false;
	/** 延迟到 agent_settled 展示的验收结果 */
	let settledDisplay: string | null = null;
	/** 本轮是否已提示过「顾问不可用」（避免每次失败都弹通知） */
	let advisorFailNotified = false;
	/** 顾问成功介入次数（会话内累计：蓝图/破局/验收各计一次） */
	let advisorCallCount = 0;

	// ---- 状态显示（terminal footer + PiDeck 底部 widget，与记忆插件同机制） ----

	function refreshAdvisorStatus(ctx: ExtensionContext): void {
		// 显示规则（与文档一致）：未配置顾问模型时视为未开启，一律显示「顾问:关」；
		// 仅已开启且配好模型（或挂起中）才显示「开 · 模型 · 介入次数」。
		const active = Boolean(pendingAdvisorTask) || (config.enabled && Boolean(config.director));
		const label = pendingAdvisorTask
			? pendingAdvisorTask.task
				? "顾问模式·蓝图生成中"
				: "顾问模式·等待任务"
			: config.enabled && config.director
				? `顾问:开 · ${modelKey(config.director)}`
				: "顾问:关";
		const statusText = active ? `${label} · 介入 ${advisorCallCount} 次` : label;
		const widgetText = active ? `${label} · 顾问介入 ${advisorCallCount} 次` : label;
		ctx.ui.setStatus("pi-deck-advisor", statusText);
		ctx.ui.setWidget("pi-deck-advisor", [`🕶 ${widgetText}`]);
	}

	// ---- 模型选择 ----

	/** 从已认证模型中选一个（director 可前置 / 排除主模型）；手动输入校验同一套流程 */
	async function chooseModel(
		ctx: ExtensionContext,
		title: string,
		opts: { excludeMain: boolean; prefill: string; prepend?: ModelRef[] },
	): Promise<ModelRef | null> {
		const refs: ModelRef[] = [];
		const seen = new Set<string>();
		const labels: string[] = [];
		for (const ref of opts.prepend ?? []) {
			const key = modelKey(ref);
			if (seen.has(key)) continue;
			seen.add(key);
			refs.push(ref);
			labels.push(key);
		}
		for (const model of ctx.modelRegistry.getAvailable()) {
			if (!ctx.modelRegistry.hasConfiguredAuth(model)) continue;
			const ref = { provider: model.provider, modelId: model.id };
			const key = modelKey(ref);
			if (seen.has(key)) continue;
			const current = ctx.model;
			const isMain = current && current.provider === ref.provider && current.id === ref.modelId;
			if (opts.excludeMain && isMain) continue;
			seen.add(key);
			refs.push(ref);
			labels.push(isMain ? `${key}（当前主模型，不建议）` : key);
		}
		if (refs.length === 0) {
			ctx.ui.notify("没有可用的顾问模型（请先在 pi 中配置模型 API Key，或用 /advisor setup 配置）", "warning");
			return null;
		}
		const selected = await ctx.ui.select(title, [...labels, "✎ 手动输入 provider/modelId"]);
		if (!selected) return null;
		if (selected.startsWith("✎")) {
			const raw = await ctx.ui.input("输入模型引用（格式 provider/modelId）", opts.prefill);
			if (!raw?.trim()) return null;
			const ref = parseModelRef(raw.trim());
			if (!ref) {
				ctx.ui.notify("格式无效，应为 provider/modelId（如 openrouter/anthropic/claude-opus-4.1）", "warning");
				return null;
			}
			return ref;
		}
		const index = labels.indexOf(selected);
		return index >= 0 ? refs[index] : null;
	}

	/** 本次任务选顾问模型：默认顾问前置、排除主模型 */
	async function pickAdvisorModel(ctx: ExtensionContext): Promise<ModelRef | null> {
		return chooseModel(ctx, "选择顾问模型（本次任务）", {
			excludeMain: true,
			prefill: config.director ? modelKey(config.director) : "",
			prepend: config.director ? [config.director] : [],
		});
	}

	/** 统一开关：设置 enabled → 落盘 → 提示 → 刷新状态显示 */
	async function setAdvisorEnabled(ctx: ExtensionContext, enabled: boolean, notice: string): Promise<void> {
		config.enabled = enabled;
		await saveConfig(config);
		ctx.ui.notify(notice, "info");
		refreshAdvisorStatus(ctx);
	}

	/** 会话级挂起状态重置（session_start / session_shutdown 共用） */
	function resetSessionState(): void {
		pendingAdvisorTask = null;
		pendingReReview = false;
		settledDisplay = null;
	}

	/** 重置配置为默认（菜单与 /advisor reset 共用） */
	async function resetConfig(ctx: ExtensionContext): Promise<void> {
		config = { ...DEFAULT_CONFIG };
		await saveConfig(config);
		ctx.ui.notify("顾问配置已重置为默认", "info");
		refreshAdvisorStatus(ctx);
	}

	/** 进入手动顾问模式：选模型；任务可随触发词一并传入，也可稍后在输入框输入 */
	async function startAdvisorTask(ctx: ExtensionContext, task: string): Promise<void> {
		const model = await pickAdvisorModel(ctx);
		if (!model) return; // 用户取消 → 不开启（不落盘、无残留状态）
		const finalTask = task.trim();
		pendingAdvisorTask = { task: finalTask, model };
		// 无内置默认：用户显式选择的模型持久化为默认顾问（director），
		// 覆盖配置文件中的历史残留（如 kimi/k3），后续自动介入沿用本次选择
		config.enabled = true;
		config.director = model;
		await saveConfig(config);
		refreshAdvisorStatus(ctx);
		ctx.ui.notify(
			finalTask
				? `顾问模式已启用：${modelKey(model)}，正在生成施工蓝图…`
				: `顾问模式已启用：${modelKey(model)}，请在输入框直接输入任务`,
			"info",
		);
	}

	// ---- 命令 ----

	async function advisorMenu(ctx: ExtensionContext): Promise<void> {
		const director = config.director ? modelKey(config.director) : "未配置";
		const choice = await ctx.ui.select("PiDeck 按需顾问模式", [
			"🎯 进入顾问模式（本次任务）",
			"⚙️ 配置默认顾问模型",
			`📊 查看状态（${director}）`,
			"🧪 测试顾问调用",
			config.enabled ? "⏸ 关闭顾问" : "▶️ 开启顾问",
			`🈯 自动蓝图:${config.autoBlueprint ? "开" : "关"}（重要任务自动介入）`,
			"🔄 重置配置",
		]);
		if (!choice) return;
		if (choice.startsWith("🎯")) return startAdvisorTask(ctx, "");
		if (choice.startsWith("⚙️")) return setupDirector(ctx);
		if (choice.startsWith("📊")) return advisorStatus(ctx);
		if (choice.startsWith("🧪")) return testAdvisor(ctx);
		if (choice.startsWith("🈯")) {
			config.autoBlueprint = !config.autoBlueprint;
			await saveConfig(config);
			ctx.ui.notify(`自动蓝图已${config.autoBlueprint ? "开启" : "关闭"}（重要设计/决策/高风险任务自动介入）`, "info");
			return;
		}
		if (choice.startsWith("⏸")) return setAdvisorEnabled(ctx, false, "顾问已关闭（蓝图/破局/验收均不再调用）");
		if (choice.startsWith("▶️")) return setAdvisorEnabled(ctx, true, "顾问已开启");
		if (choice.startsWith("🔄")) return resetConfig(ctx);
	}

	async function setupDirector(ctx: ExtensionContext): Promise<void> {
		const ref = await chooseModel(ctx, "选择默认顾问模型（之后可 /advisor model 修改）", {
			excludeMain: false,
			prefill: "",
		});
		if (!ref) return;
		config.director = ref;
		await saveConfig(config);
		ctx.ui.notify(`默认顾问模型已设为：${modelKey(ref)}`, "info");
	}

	function advisorStatus(ctx: ExtensionContext): void {
		const director = config.director ? modelKey(config.director) : "（未配置）";
		const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "（无）";
		ctx.ui.notify(
			[
				`顾问模型: ${director}`,
				`启用: ${config.enabled ? "开" : "关"}`,
				...(config.enabled && !config.director
					? ["⚠ 未配置顾问模型：破局/验收/自动蓝图已停用，用 /advisor setup 配置"]
					: []),
				`定向验收: ${config.reviewImportantWrites ? "开" : "关"}`,
				`自动蓝图: ${config.autoBlueprint ? "开" : "关"}（重要设计/决策/高风险任务自动介入）`,
				`当前主模型: ${current}`,
				`待处理顾问任务: ${pendingAdvisorTask ? truncate(pendingAdvisorTask.task, 40) : "无"}`,
				`配置位置: ${configPath()}`,
			].join("\n"),
			"info",
		);
	}

	async function testAdvisor(ctx: ExtensionContext): Promise<void> {
		if (!config.director) {
			ctx.ui.notify("未配置顾问模型，请先 /advisor setup", "warning");
			return;
		}
		ctx.ui.notify("正在测试顾问调用…", "info");
		const text = await callAdvisor(ctx, config.director, "You are a test target.", "Reply with exactly: ADVISOR_OK");
		if (text) {
			ctx.ui.notify(`顾问调用成功 ✓\n${truncate(text, 300)}`, "info");
		} else {
			ctx.ui.notify("顾问调用失败（模型不可用/认证缺失/超时/与主模型相同），已降级为普通执行", "error");
		}
	}

	pi.registerCommand("advisor", {
		description: "PiDeck 按需顾问模式：进入顾问模式 / 配置 / 状态 / 测试",
		handler: async (args, ctx) => {
			const parts = String(args ?? "").trim().split(/\s+/);
			const sub = parts[0] ?? "";
			const rest = parts.slice(1);

			switch (sub) {
				case "":
					return advisorMenu(ctx);
				case "blueprint":
					return startAdvisorTask(ctx, rest.join(" "));
				case "setup":
					return setupDirector(ctx);
				case "model": {
					const raw = rest.join(" ");
					const ref = parseModelRef(raw);
					if (!ref) {
						ctx.ui.notify("用法：/advisor model provider/model-id", "warning");
						return;
					}
					config.director = ref;
					await saveConfig(config);
					ctx.ui.notify(`默认顾问模型已设为：${modelKey(ref)}`, "info");
					return;
				}
				case "on":
					return setAdvisorEnabled(ctx, true, "顾问已开启");
				case "off":
					return setAdvisorEnabled(ctx, false, "顾问已关闭");
				case "review":
					if (rest[0] === "off") {
						config.reviewImportantWrites = false;
						await saveConfig(config);
						ctx.ui.notify("定向验收已关闭", "info");
					} else {
						config.reviewImportantWrites = true;
						await saveConfig(config);
						ctx.ui.notify("定向验收已开启", "info");
					}
					return;
				case "status":
					return advisorStatus(ctx);
				case "test":
					return testAdvisor(ctx);
				case "reset":
					return resetConfig(ctx);
				default:
					ctx.ui.notify(`未知子命令：${sub}（可用：setup / model / on / off / review / status / test / reset / blueprint）`, "warning");
			}
		},
	});

	// ---- 事件 ----

	pi.on("session_start", async (_event, ctx) => {
		config = await loadConfig();
		// 按需顾问模式：每次 agent 启动/新会话默认关闭，不恢复文件里的历史开关值；
		// 用户显式进入（「顾问模式」/ /advisor blueprint / /advisor on）后才开启
		config.enabled = false;
		resetSessionState();
		lastBlueprint = null;
		advisorCallCount = 0;
		refreshAdvisorStatus(ctx);
		// 热加载：配置文件被外部修改（或 /advisor 命令保存）时立即重读并刷新状态显示
		if (configWatcher) configWatcher.close();
		if (configReloadTimer) clearTimeout(configReloadTimer);
		try {
			configWatcher = watch(dirname(configPath()), (_event, filename) => {
				if (!configWatcher) return; // 会话已关闭（shutdown 已关 watcher）：忽略排队事件
				if (filename !== basename(configPath())) return;
				clearTimeout(configReloadTimer!);
				configReloadTimer = setTimeout(async () => {
					if (!configWatcher) return; // 会话已关闭：timer 竞态防御
					const wasEnabled = config.enabled; // 外部改文件不干扰会话内开关状态
					config = await loadConfig();
					config.enabled = wasEnabled;
					refreshAdvisorStatus(ctx);
				}, 300);
			});
		} catch {
			// 配置目录不可监听（如 PI_DECK_ADVISOR_CONFIG 指向不存在目录）：热加载停用，手动 /advisor 仍可用
			configWatcher = null;
		}
	});

	pi.on("session_shutdown", async () => {
		if (configReloadTimer) clearTimeout(configReloadTimer);
		if (configWatcher) {
			configWatcher.close();
			configWatcher = null;
		}
		// agent 关闭/会话结束：强制退出顾问模式，清空挂起状态，不泄漏到下一个会话
		config.enabled = false;
		resetSessionState();
	});

	// 手动顾问模式入口：input 事件识别「打开/进入顾问模式」→ 选模型（任务可后续输入）；「退出顾问模式」→ 直接退出
	// 注意：PiDeck 的状态机靠 agent 事件驱动，input 事件 handled（无 agent run）会让它永远停在「处理中」。
	// 因此所有原本 handled 的分支改为 transform 一条轻量确认消息，触发一次极短 agent run，让轮次正常流转。
	// 重要：transform 的消息会作为普通用户消息落盘，重启 PiDeck 重放历史时会原样显示，因此确认文案
	// 必须用自然口语短句（像用户自己说的话），不能用「[系统]…请仅回复：…」这种指令口吻——
	// 否则历史里会留下疑似内部 prompt 泄露的气泡，干扰阅读。
	// QUIET_ACK 文本刻意避开「顾问/设计/方案/架构」等词，防止被自动蓝图判定误命中。
	const QUIET_ACK = "请直接输入任务";
	// ENTER_ACK 仅用于「进入顾问模式后挂起」的确认：此时 pendingAdvisorTask 非空，before_agent_start
	// 走手动蓝图分支，不会执行关键词判定，含「顾问模式」不会误触发自动蓝图。
	const ENTER_ACK = "已进入顾问模式🕶";
	// EXIT_ACK 用于「退出顾问模式」的确认：退出时 setAdvisorEnabled(false) 已将 config.enabled 置 false，
	// before_agent_start 的自动蓝图判定（config.enabled && …）随之停用，含「顾问模式」不会误触发。
	const EXIT_ACK = "已退出顾问模式🕶";
	// CANCEL_ACK 用于「取消模型选择弹窗」的确认：取消后 config.enabled 保持原值（可能仍为 true），
	// 文案必须避开「顾问/设计/方案/架构」等自动蓝图触发词，任何 enabled 状态下都不会误触发。
	const CANCEL_ACK = "已取消模型选择";

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return; // 扩展注入的消息不触发
		pendingReReview = false; // 用户新输入 → 放弃旧任务的复验

		const text = event.text.trim();
		// 退出：清除挂起并关闭顾问，轻量确认后结束轮次
		const isExit = /^(?:退出|关闭|关掉)顾问模式$/.test(text);
		if (isExit) {
			pendingAdvisorTask = null;
			await setAdvisorEnabled(ctx, false, "已退出顾问模式（蓝图/破局/验收均已关闭）");
			return { action: "transform" as const, text: EXIT_ACK };
		}

		// 进入顾问模式：仅整句为「触发词」或「触发词:任务」形态，
		// 避免「顾问模式是干什么的」这类普通提问误触发弹窗
		// 「打开/开启/进入」可单独使用，也可带「顾问模式」与任务
		const enterMatch = /^(?:(?:打开|开启|进入)(?:顾问模式)?|顾问模式)(?:[:：]\s*(.*))?$/.exec(text);
		if (enterMatch) {
			const taskText = (enterMatch?.[1] ?? "").trim();
			// 已在顾问模式挂起中：补充任务文本，不再重复弹模型选择
			if (pendingAdvisorTask && !pendingAdvisorTask.task) {
				if (!taskText) return { action: "transform" as const, text: QUIET_ACK };
				pendingAdvisorTask.task = taskText;
				ctx.ui.notify(`已接收顾问任务（${modelKey(pendingAdvisorTask.model)}），正在生成施工蓝图…`, "info");
				return { action: "transform" as const, text: taskText };
			}
			await startAdvisorTask(ctx, taskText);
			if (!pendingAdvisorTask) {
				// 用户取消选择 → 轻量确认，避免「顾问模式」字样进入 LLM
				return { action: "transform" as const, text: CANCEL_ACK };
			}
			// 有任务：剥离触发词放行；无任务：等待下一条输入，本条轻量确认（回复「已进入顾问模式🕶」）
			if (!pendingAdvisorTask.task) return { action: "transform" as const, text: ENTER_ACK };
			return { action: "transform" as const, text: pendingAdvisorTask.task };
		}

		// 顾问模式挂起中（已选模型、未给任务）：把本条输入作为任务放行
		if (pendingAdvisorTask && !pendingAdvisorTask.task && text && !text.startsWith("/")) {
			pendingAdvisorTask.task = text;
			ctx.ui.notify(`已接收顾问任务（${modelKey(pendingAdvisorTask.model)}），正在生成施工蓝图…`, "info");
		}
	});

	/** 生成施工蓝图（手动/自动共用）：返回蓝图文本，失败返回 null（降级不阻断） */
	async function runBlueprint(ctx: ExtensionContext, task: string, model: ModelRef): Promise<string | null> {
		if (!task.trim()) return null; // 防御：无任务文本不生成蓝图
		if (isPlanModeActive(ctx)) {
			ctx.ui.notify("当前处于 PiDeck Plan 模式，跳过顾问蓝图（Plan 模式已要求只读规划）", "info");
			return null;
		}
		const input = await buildBlueprintInput(pi, ctx, task);
		const text = await callAdvisor(ctx, model, BLUEPRINT_SYSTEM, input);
		if (!text) {
			ctx.ui.notify("顾问未介入（与主模型相同/模型缺失/认证失败/超时），本次按普通任务执行", "warning");
			return null;
		}
		advisorCallCount += 1;
		refreshAdvisorStatus(ctx);
		lastBlueprint = text;
		ctx.ui.notify(`顾问蓝图已生成（${modelKey(model)}），主模型将按蓝图执行`, "info");
		return text;
	}

	// 开工蓝图：顾问先规划，主模型执行（手动「打开」+ 自动「重要设计/决策/高风险」双入口）
	pi.on("before_agent_start", async (event, ctx) => {
		currentTaskPrompt = event.prompt;

		let blueprint: string | null = null;
		if (pendingAdvisorTask) {
			// 手动蓝图：用户「打开」后挂起的任务，用当时选的模型
			const { task, model } = pendingAdvisorTask;
			pendingAdvisorTask = null;
			refreshAdvisorStatus(ctx); // 退出顾问模式显示
			blueprint = await runBlueprint(ctx, task, model);
		} else {
			// 常驻 buff 自动介入：工程层判定「重要设计思考」→ 顾问直接出蓝图，不依赖 LLM 自觉
			const prompt = event.prompt.trim();
			const director = config.director;
			const important =
				prompt.length > 0 &&
				(isHighRiskTask(prompt) || isDesignTask(prompt) || /顾问|advisor/i.test(prompt));
			if (config.enabled && config.autoBlueprint && important) {
				if (director) {
					ctx.ui.notify("检测到重要设计/决策/高风险任务，顾问自动生成施工蓝图…", "info");
					blueprint = await runBlueprint(ctx, prompt, director);
				} else if (!advisorFailNotified) {
					// 命中重要任务但未配顾问模型 → 每任务提示一次，让用户知道为什么没介入
					advisorFailNotified = true;
					ctx.ui.notify(
						"检测到重要设计/决策任务，但未配置顾问模型，自动蓝图跳过（/advisor setup 配置后自动介入）",
						"warning",
					);
				}
			}
		}

		if (!blueprint) return;
		return {
			message: {
				customType: "pi-deck-advisor-blueprint",
				content: `[顾问施工蓝图]\n${blueprint}\n\n【执行要求】严格按蓝图施工：禁区不碰 · 完工对照验收标准自检 · 蓝图与用户原话冲突时以用户原话为准并说明分歧。`,
				display: false,
			},
		};
	});

	pi.on("agent_start", async () => {
		wroteFiles.clear();
		riskyShellUsed = false;
		errorCount = 0;
		bailoutDone = false;
		failures = [];
		ledger.length = 0;
		errorTurn = -2;
		advisorFailNotified = false;
	});

	pi.on("turn_start", async (event) => {
		currentTurnIndex = event.turnIndex;
	});

	// 记录写工具涉及的文件 + 危险 shell 写操作
	pi.on("tool_execution_start", async (event) => {
		if (event.toolName === "bash") {
			const command = String((event.args as { command?: unknown })?.command ?? "");
			if (RISKY_SHELL_PATTERNS.some((pattern) => pattern.test(command))) {
				riskyShellUsed = true;
			}
			return;
		}
		if (!isWriteTool(event.toolName)) return;
		if (event.toolName === "apply_patch" || event.toolName === "patch") {
			for (const path of extractPatchPaths(event.args)) wroteFiles.add(path);
		} else {
			const path = extractFilePath(event.args);
			if (path) wroteFiles.add(path);
		}
	});

	// 连续失败破局：两次有意义的工具错误 → 干净上下文顾问建议 → steer 注入
	pi.on("tool_result", async (event, ctx) => {
		if (!config.enabled) return; // 顾问未开启：不记账也不破局
		if (event.isError) {
			if (!config.director || bailoutDone) return;
			if (errorTurn === currentTurnIndex) return; // 同一 turn 的并行失败算一次
			errorTurn = currentTurnIndex;
			errorCount += 1;
			failures.push({
				toolName: event.toolName,
				args: event.input,
				error: extractErrorText(event.content),
			});
			// 账本：已排除路径（带错误首行，让顾问知道死因）
			const firstLine = extractErrorText(event.content).split("\n")[0] ?? "";
			addLedger(
				ledger,
				"ruledout",
				`${event.toolName} ${summarizeArgs(event.input)}${firstLine ? `：${truncate(firstLine, 120)}` : ""}`,
			);
			console.log(`[pi-deck-advisor] 工具失败 #${errorCount}: ${event.toolName}（director=${config.director ? "已配置" : "未配置"}）`);
			if (errorCount < 2) return;

			bailoutDone = true; // 每个任务默认只自动破局一次
			const prompt = buildBailoutPrompt(failures, currentTaskPrompt, lastBlueprint, ledger);
			const text = await callAdvisor(ctx, config.director, BAILOUT_SYSTEM, prompt, ctx.signal);
			if (!text) {
				if (!advisorFailNotified) {
					advisorFailNotified = true;
					ctx.ui.notify("顾问未介入（未配置模型/与主模型相同/认证失败/超时），破局建议本次跳过", "warning");
				}
				return; // 顾问不可用 → 降级，不阻断
			}
			advisorCallCount += 1;
			refreshAdvisorStatus(ctx);
			pi.sendUserMessage(`[顾问破局建议]（工具连续失败，来自顾问模型）\n\n${text}`, {
				deliverAs: "steer",
			});
		} else {
			// 已验证：只记写工具成功（编辑类），跳过 read/grep/bash 等只读噪声
			if (isWriteTool(event.toolName)) {
				addLedger(ledger, "verified", `${event.toolName} ${summarizeArgs(event.input)}`);
			}
		}
	});

	// 重要写入定向验收
	pi.on("agent_end", async (event, ctx) => {
		if (!config.enabled || !config.reviewImportantWrites || !config.director) return;

		// 排除：已有排队消息（continuation / steer 未消费）、中止或错误重试
		if (ctx.hasPendingMessages()) return;
		const messages = event.messages;
		const last = messages[messages.length - 1];
		if (last && last.role === "toolResult" && (last as { isError?: boolean }).isError) return;

		// 复验：上次 FAIL 的 followUp 触发的本轮（只复验一次）
		if (pendingReReview) {
			pendingReReview = false;
			await runReview(ctx, 2);
			return;
		}

		// 首次验收触发条件
		const files = [...wroteFiles];
		const highRisk = currentTaskPrompt ? isHighRiskTask(currentTaskPrompt) : false;
		const risky = riskyShellUsed;
		const important = files.some(isImportantPath);
		console.log(
			`[pi-deck-advisor] agent_end 验收判定: highRisk=${highRisk} risky=${risky} files=${files.length} important=${important} → ${
				highRisk || risky || files.length >= 3 || important ? "触发" : "不触发"
			}`,
		);
		if (!(highRisk || risky || files.length >= 3 || important)) return;

		await runReview(ctx, 1);
	});

	async function runReview(ctx: ExtensionContext, attempt: 1 | 2): Promise<void> {
		if (!config.director) return; // 类型收窄 + 防御（调用方已检查，双保险）
		const info = await collectDiff(pi, ctx, config.maxDiffChars);
		if (!info) return; // 非 Git 项目或 diff 不可用 → 跳过验收，不为无证据审查付费

		const result = await callAdvisor(ctx, config.director, REVIEW_SYSTEM, buildReviewPrompt(info), ctx.signal);
		if (!result) return; // 顾问不可用 → 降级
		advisorCallCount += 1;
		refreshAdvisorStatus(ctx);

		const verdict = /VERDICT:\s*(PASS|FAIL)/i.exec(result)?.[1]?.toUpperCase() === "PASS" ? "PASS" : "FAIL";
		const summary = truncate(result, 4000);

		if (verdict === "PASS") {
			// 展示延迟到 agent_settled，不触发额外模型轮次
			settledDisplay = `**顾问验收通过 ✓**\n\n${summary}`;
			return;
		}
		if (attempt === 1) {
			// 首次 FAIL：合并为唯一一条 followUp（可见验收结果 + 最小修复要求），最多再复验一次
			pendingReReview = true;
			pi.sendMessage(
				{
					customType: "pi-deck-advisor-review-fail",
					content: `**顾问验收未通过**（第 1 次）\n\n${summary}\n\n请按上述最小修复要求修复后重试。`,
					display: true,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			return;
		}
		// 复验仍 FAIL：展示到 agent_settled，不再循环调用昂贵模型
		settledDisplay = `**顾问验收未通过 ✗**（复验后）\n\n${summary}`;
	}

	// 稳定点展示验收结果
	pi.on("agent_settled", async () => {
		if (settledDisplay) {
			pi.sendMessage(
				{ customType: "pi-deck-advisor-review", content: settledDisplay, display: true },
				{ triggerTurn: false },
			);
			settledDisplay = null;
		}
	});
}

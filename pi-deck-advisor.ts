/**
 * PiDeck 按需顾问模式 Extension
 *
 * 主模型负责日常执行，仅在三个高价值节点调用一个更强的顾问模型：
 *
 * 1. 开工蓝图：手动「顾问模式：任务」/ `/advisor blueprint 任务`，或开启后命中
 *    重要设计/决策/高风险任务 → 顾问输出五段式施工蓝图（范围/顺序/禁区/验证/风险），
 *    可见并注入主模型执行。手动模式选完模型即后台生成（before_agent_start 只消费结果）；
 *    自动蓝图不阻塞 agent 启动，完成后 steer 注入运行中的 agent。
 * 2. 连续失败破局：同类错误连续 2 次（或异类累计 3 次）→ 干净上下文顾问建议，steer 注入；每任务最多一次。
 * 3. 重要写入定向验收：agent_end 后后台执行（不阻塞任务结束），VERDICT: PASS|FAIL；
 *    首次 FAIL 触发修复轮并复验一次；验收对照施工蓝图核查执行符合度。
 *
 * 顾问调用不阻塞主流程；生成期间状态栏显示「蓝图生成中…」，蓝图一生成完状态立即切到
 * 「介入 N 次」（成功/失败/取消均立即刷新），全文随后作为可见消息显示在输出区。
 * 顾问模型只做一次普通模型调用（无文件写工具），主模型与会话不切换；
 * 配置不可用/与主模型相同/调用失败时静默降级，绝不阻断任务。
 *
 * 配置持久化到 getAgentDir()/pi-deck-advisor.json（PI_DECK_ADVISOR_CONFIG 可覆盖路径），
 * 临时文件替换方式原子保存。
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
	/** 保留字段：仅兼容旧配置文件，当前版本不参与任何判断（自动蓝图用关键词判定） */
	blueprintThreshold: number;
	/** 重要写入定向验收开关 */
	reviewImportantWrites: boolean;
	/** 自动蓝图：重要设计/决策/高风险任务自动请顾问出施工蓝图 */
	autoBlueprint: boolean;
	/** 发送给顾问的 diff 最大字符数 */
	maxDiffChars: number;
	/** 顾问模式思考强度（首次进入时询问并记忆；之后进入不再询问，/advisor 菜单可改） */
	thinkingLevel: "low" | "medium" | "high" | "xhigh" | null;
}

const DEFAULT_CONFIG: AdvisorConfig = {
	version: 1,
	enabled: false, // 按需开启：不持久化生效，每次启动强制关；用户显式进入后才开
	director: null,
	blueprintThreshold: 4,
	reviewImportantWrites: true,
	autoBlueprint: true,
	maxDiffChars: 36000,
	thinkingLevel: null,
};

function configPath(): string {
	return process.env.PI_DECK_ADVISOR_CONFIG || join(getAgentDir(), "pi-deck-advisor.json");
}

async function loadConfig(): Promise<AdvisorConfig> {
	try {
		const raw = await readFile(configPath(), "utf8");
		return { ...DEFAULT_CONFIG, ...(JSON.parse(raw) as Partial<AdvisorConfig>) };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

async function saveConfig(cfg: AdvisorConfig): Promise<void> {
	try {
		const path = configPath();
		await mkdir(dirname(path), { recursive: true });
		// 临时文件替换：避免写入中途崩溃留下半个 JSON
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

/** 从消息 content 中提取工具错误输出（截断防 prompt 膨胀） */
/** 错误指纹：工具名 + 错误首行归一化。同类错误连续出现视为同一根因反复触发（信号），
 *  异类偶发失败视为瞬时噪声——破局前先滤波，避免噪声误触发昂贵顾问调用。 */
function errorFingerprint(toolName: string, errText: string): string {
	const firstLine = (errText.split("\n")[0] ?? "").trim().slice(0, 120);
	return `${toolName}|${firstLine}`;
}

/** 任务文本相似度（字符级 Jaccard，包含关系按长度加权），用于参考输入突变检测 */
function taskSimilarity(a: string, b: string): number {
	const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
	const x = norm(a);
	const y = norm(b);
	if (!x || !y) return 0;
	if (x === y) return 1;
	if (x.length <= 4 || y.length <= 4) return 1; // 极短指令（继续/接着做）视为延续，不作废蓝图
	if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
	const sx = new Set(x);
	const sy = new Set(y);
	let inter = 0;
	for (const c of sx) if (sy.has(c)) inter += 1;
	return inter / (sx.size + sy.size - inter);
}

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
		return raw.split("\n").slice(0, maxLines).join("\n");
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

// ---------------------------------------------------------------------------
// 判定（正则单一来源：selfcheck.mjs 直接提取这些常量做断言，勿随意改格式）
// ---------------------------------------------------------------------------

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

// 高风险任务关键词：安全/权限/生产/部署/数据库迁移/破坏性操作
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
	/设计|架构|方案|选型|权衡|重构|决策|规划|技术栈|接口设计|数据库设计|目录结构|模块划分|评审|评估|对比|调研/i,
	/\bdesign\b|\barchitecture\b|\bdecision\b|\brefactor\b|\bproposal\b/i,
];

function isDesignTask(text: string): boolean {
	return DESIGN_PATTERNS.some((pattern) => pattern.test(text));
}

/** 任务变更相似度阈值：任务文本与最近蓝图任务相似度低于此值 → 参考输入突变，作废旧蓝图 */
const TASK_CHANGE_SIMILARITY = 0.35;

// 软耦合：依赖 pi-deck-plan-mode 扩展注入消息的 customType。若该扩展改名，判定静默
// 失效——后果仅为 Plan 模式下也调一次顾问，不阻断任务。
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

/** 收集未跟踪新文件的有限内容（最多 5 个并行读，总量 4000 字封顶） */
async function collectUntracked(cwd: string, status: string): Promise<string> {
	const paths = status
		.split("\n")
		.filter((line) => line.startsWith("?? "))
		.map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
		.filter(Boolean);
	const pieces = await Promise.all(
		paths.slice(0, 5).map(async (p) => {
			const content = await safeReadFile(join(cwd, p), 40);
			return content === null ? "" : `### ${p}（未跟踪新文件）\n${truncate(content, 1000)}`;
		}),
	);
	const parts: string[] = [];
	let total = 0;
	for (const piece of pieces) {
		if (!piece) continue;
		total += piece.length;
		if (total > 4000) break;
		parts.push(piece);
	}
	return parts.join("\n\n");
}

interface DiffInfo {
	status: string;
	diff: string;
	untracked: string;
}

async function collectDiff(pi: ExtensionAPI, cwd: string, maxChars: number): Promise<DiffInfo | null> {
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

interface AdvisorCallOptions {
	signal?: AbortSignal;
	/** 输出 token 上限：蓝图/验收等结构化输出用，防过长输出拖慢整体耗时 */
	maxTokens?: number;
}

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
	options: AdvisorCallOptions = {},
): Promise<string | null> {
	const { signal, maxTokens } = options;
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
	// 外部 signal（如 ctx.signal）与内部超时接到同一 controller：避免传入外部 signal 时超时保护失效
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		// 顾问任务（蓝图/破局/验收）不需要深度思考：压低/关闭思考档，缩短首响应与总耗时。
		// - forceAdaptiveThinking 模型（如 kimi k3）思考关不掉，必须显式压到最低可用档 low；
		// - 其余 anthropic 系不传 reasoning 时 pi-ai 自动完全关闭思考；
		// - 非 anthropic provider 压到最低档 minimal。
		const streamOptions: NonNullable<Parameters<typeof provider.streamSimple>[2]> = {
			apiKey: auth.apiKey,
			headers: auth.headers,
			env: auth.env,
			signal: controller.signal,
		};
		if (maxTokens) streamOptions.maxTokens = maxTokens;
		if (effectiveAdvisor.api === "anthropic-messages") {
			// Model<Api> 的 api 是宽类型，compat 联合无法收窄；此处只读 forceAdaptiveThinking 一个字段
			const compat = (effectiveAdvisor as { compat?: { forceAdaptiveThinking?: boolean } }).compat;
			if (compat?.forceAdaptiveThinking) streamOptions.reasoning = "low";
		} else {
			streamOptions.reasoning = "minimal";
		}
		const t0 = Date.now();
		const stream = provider.streamSimple(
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
			streamOptions,
		);
		// 只取最终结果：EventStream 的队列与最终结果 promise 相互独立，无需消费流事件
		const result = await stream.result();
		console.log(
			`[pi-deck-advisor] 顾问调用 ${ref.provider}/${ref.modelId} reasoning=${JSON.stringify(streamOptions.reasoning)} prompt=${userPrompt.length}chars elapsed=${Date.now() - t0}ms`,
		);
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
		ledger.splice(
			ledger.findIndex((e) => e.kind === kind),
			1,
		); // 删最早一条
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

// ---------------------------------------------------------------------------
// Prompt 构建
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
	// 并行探测技术栈入口文件
	const hits = await Promise.all(
		stackFiles.map(async (file) => {
			try {
				await access(join(cwd, file));
				return file;
			} catch {
				return null;
			}
		}),
	);
	const found = hits.filter((f): f is string => f !== null);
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
		if (message.customType) continue; // 跳过扩展注入的消息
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
	if (await isGitRepo(pi, cwd)) {
		const [status, diffStat] = await Promise.all([
			runGit(pi, cwd, ["status", "--short"]),
			runGit(pi, cwd, ["diff", "--stat"]),
		]);
		sections.push(`## Git status\n${truncate(status, 2000) || "(clean)"}`);
		sections.push(`## Diff stat\n${truncate(diffStat, 2000) || "(无改动)"}`);
	}
	sections.push(`## 项目结构\n${await buildProjectOverview(cwd)}`);
	const refs = extractReferencedFiles(task);
	if (refs.length > 0) {
		const parts = await Promise.all(
			refs.slice(0, 4).map(async (p) => {
				const content = await safeReadFile(resolve(cwd, p), 60);
				return content === null ? "" : `### ${p}\n${truncate(content, 2000)}`;
			}),
		);
		const blocks = parts.filter(Boolean);
		if (blocks.length > 0) sections.push(`## 用户提及的文件\n${blocks.join("\n\n")}`);
	}
	sections.push(`## 最近会话（精简）\n${buildRecentContext(ctx)}`);
	return sections.join("\n\n");
}

interface FailedTool {
	toolName: string;
	args: unknown;
	error: string;
	/** 错误指纹（toolName + 错误首行），同类聚合判定用 */
	errKey: string;
	/** 与上一条失败是否同类（同一根因反复触发） */
	sameAsPrev: boolean;
}

function buildBailoutPrompt(
	failures: FailedTool[],
	task: string,
	blueprint: string | null,
	ledger: LedgerEntry[],
): string {
	const lines = failures.map((failure, index) =>
		[
			`失败 ${index + 1}：工具 ${failure.toolName}${failure.sameAsPrev ? "（与上一条同类，疑似同一根因反复触发）" : ""}`,
			`参数: ${truncate(safeStringify(failure.args), 800)}`,
			`错误输出: ${failure.error}`,
		].join("\n"),
	);
	return [
		renderLedger(ledger),
		`## 原始任务目标\n${truncate(task || "(未知)", 1500)}`,
		blueprint ? `## 已有施工蓝图\n${truncate(blueprint, 3000)}` : "",
		`## 连续工具失败\n${lines.join("\n\n")}`,
	].filter(Boolean).join("\n\n");
}

function buildReviewPrompt(info: DiffInfo, blueprint: string | null): string {
	return [
		"请以资深工程师视角审查以下代码变更（定向验收，不是全仓库 Review）。",
		"第一行必须严格是：VERDICT: PASS 或 VERDICT: FAIL",
		"若 FAIL：随后列出最小修复要求（简洁、可直接执行的要点）与理由，并给出「修正后局部施工段」：下一步改什么（Scope）与如何自验（Verification），供主模型立即执行。",
		"若 PASS：随后用一句话说明通过理由即可。",
		"",
		// 验收对照蓝图：核查执行范围/验证标准/禁区是否落实，蓝图未覆盖部分按 diff 判断
		...(blueprint
			? [
					`<blueprint>\n${truncate(blueprint, 3000)}</blueprint>`,
					"若存在施工蓝图：请对照蓝图核查执行范围（Scope）是否完整落实、验证标准（Verification）是否满足、禁区（Boundaries）是否被触碰；",
					"蓝图未覆盖的部分按 diff 本身判断即可。",
					"",
				]
			: []),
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
	// ── 会话级 ──
	let config: AdvisorConfig = { ...DEFAULT_CONFIG };
	/** 配置文件监听（热加载：外部改动防抖 300ms 后重读） */
	let configWatcher: ReturnType<typeof watch> | null = null;
	let configReloadTimer: ReturnType<typeof setTimeout> | null = null;
	/** 最近一次事件 ctx（session_start 捕获，供 fire-and-forget 后台任务使用） */
	let sessionCtx: ExtensionContext | null = null;

	// ── 蓝图 ──
	/** 手动顾问模式：待生成蓝图的任务（task 可后补） */
	let pendingAdvisorTask: { task: string; model: ModelRef } | null = null;
	/** 当前任务原始目标（before_agent_start 记录，用于高风险判断与蓝图归属） */
	let currentTaskPrompt = "";
	/** 最近一份蓝图（破局/验收时复用） */
	let lastBlueprint: string | null = null;
	/** 最近蓝图对应的任务文本：参考输入突变（任务变更）时据此作废旧蓝图，防主模型惯性沿用 */
	let lastBlueprintTask = "";
	/** 蓝图后台生成中（task 用于任务切换时丢弃旧蓝图；done 标记生成已完成，状态栏立即从「生成中」切走）：
	 *  manual=true → before_agent_start 消费注入（手动模式，选完模型即提前启动）；
	 *  manual=false → 完成后自动 steer 注入/展示（自动模式）。 */
	let pendingBlueprint: { task: string; promise: Promise<string | null>; manual: boolean; done: boolean } | null = null;

	// ── 破局 ──
	/** 连续失败计数（turn 去重：并行工具一次报错算一次） */
	let errorCount = 0;
	let errorTurn = -2; // 与 currentTurnIndex 初始值错开，避免首个错误被去重吞掉
	let currentTurnIndex = -1;
	/** 每任务只自动破局一次 */
	let bailoutDone = false;
	let failures: FailedTool[] = [];
	/** 任务账本（agent_start 重置）：已验证 ✓ / 已排除 ✗，破局时注入顾问 */
	const ledger: LedgerEntry[] = [];

	// ── 验收 ──
	/** 本轮写过的文件（agent_start 重置） */
	const wroteFiles = new Set<string>();
	/** 本轮是否用过风险较高的 shell 写操作 */
	let riskyShellUsed = false;
	/** 验收 FAIL 后等待复验（下一轮 agent_end 消费） */
	let pendingReReview = false;

	// ── UI / 模式 ──
	/** 当前是否处于 agent 运行中（agent_start ~ agent_end）：自动蓝图完成后据此选注入方式 */
	let agentStreaming = false;
	/** 本轮是否已提示过「顾问不可用」（避免每次失败都弹通知） */
	let advisorFailNotified = false;
	/** 顾问成功介入次数（会话内累计：蓝图/破局/验收各计一次） */
	let advisorCallCount = 0;
	/** 进入顾问模式前的思考强度（进入时记录，退出/会话结束时恢复；null = 未生效） */
	let prevThinkingLevel: ReturnType<typeof pi.getThinkingLevel> | null = null;
	/** 退出确认轮次（EXIT_ACK）结束后再恢复思考强度：让确认轮次在 low 强度下跑完 */
	let deferThinkingRestore = false;

	// =========================================================================
	// 状态显示与基础操作
	// =========================================================================

	/** PI_ADVISOR_MODEL 环境变量（provider/modelId）覆盖默认顾问：只读侧动态解析，
	 *  绝不写入 config.director（不落盘，重启后失效）。 */
	function effectiveDirector(): ModelRef | null {
		const ref = process.env.PI_ADVISOR_MODEL ? parseModelRef(process.env.PI_ADVISOR_MODEL) : null;
		return ref ?? config.director;
	}

	/** 状态显示（terminal footer + PiDeck 底部 widget）：已配置顾问模型时常驻一条状态，
	 *  未开启显示「未开启」；开启/挂起/生成中时显示当前运行状态。 */
	function refreshAdvisorStatus(ctx: ExtensionContext): void {
		const director = effectiveDirector();
		const clear = () => {
			ctx.ui.setStatus("pi-deck-advisor", undefined);
			ctx.ui.setWidget("pi-deck-advisor", undefined);
		};
		if (!director) {
			clear();
			return;
		}
		const model = modelKey(director);
		let label: string;
		if (!config.enabled && !pendingAdvisorTask) {
			label = `顾问模式 ${model} · 未开启`;
		} else if (pendingAdvisorTask && !pendingAdvisorTask.task) {
			label = `顾问模式 ${model} · 等待任务`;
		} else if (pendingBlueprint && !pendingBlueprint.done) {
			label = `顾问模式 ${model} · 蓝图生成中…`;
		} else {
			label = `顾问模式 ${model} · 介入 ${advisorCallCount} 次`;
		}
		ctx.ui.setStatus("pi-deck-advisor", label);
		ctx.ui.setWidget("pi-deck-advisor", [`🕶 ${label}`]);
	}

	/** 配置文件热加载：外部改动防抖 300ms 后重读并刷新状态（不干扰会话内开关状态） */
	function watchConfig(ctx: ExtensionContext): void {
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
			configWatcher = null; // 目录不可监听：热加载停用，手动 /advisor 仍可用
		}
	}

	/** 会话级挂起状态重置（session_start / session_shutdown 共用） */
	function resetSessionState(): void {
		pendingAdvisorTask = null;
		pendingReReview = false;
		prevThinkingLevel = null; // 新会话不恢复旧会话的思考强度
		deferThinkingRestore = false;
	}

	// =========================================================================
	// 模型选择 / 思考强度
	// =========================================================================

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
		const current = ctx.model;
		for (const model of ctx.modelRegistry.getAvailable()) {
			if (!ctx.modelRegistry.hasConfiguredAuth(model)) continue;
			const ref = { provider: model.provider, modelId: model.id };
			const key = modelKey(ref);
			if (seen.has(key)) continue;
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
		const director = effectiveDirector();
		return chooseModel(ctx, "选择顾问模型（本次任务）", {
			excludeMain: true,
			prefill: director ? modelKey(director) : "",
			prepend: director ? [director] : [],
		});
	}

	/** 可选的顾问模式思考强度（不含 minimal/max：顾问模式下的主模型需要实际执行能力） */
	const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
	type AdvisorThinkingLevel = (typeof THINKING_LEVELS)[number];

	/** 配置文件中的强度值校验（防手改配置写入非法值） */
	function asThinkingLevel(value: unknown): AdvisorThinkingLevel | null {
		return THINKING_LEVELS.includes(value as AdvisorThinkingLevel) ? (value as AdvisorThinkingLevel) : null;
	}

	/** 进入顾问模式时应用思考强度：已生效直接过 → 已记忆直接用 → 首次询问并记忆 */
	async function promptThinkingLevel(ctx: ExtensionContext): Promise<boolean> {
		if (prevThinkingLevel !== null) return true; // 强度已生效（顾问模式开启中）：不重复处理
		const remembered = asThinkingLevel(config.thinkingLevel);
		if (remembered) {
			prevThinkingLevel = pi.getThinkingLevel();
			pi.setThinkingLevel(remembered);
			return true;
		}
		const selected = await ctx.ui.select("选择顾问模式思考强度（仅首次询问，之后 /advisor 菜单可改）", [
			...THINKING_LEVELS,
		]);
		const level = asThinkingLevel(selected);
		if (!level) return false;
		config.thinkingLevel = level;
		await saveConfig(config);
		prevThinkingLevel = pi.getThinkingLevel();
		pi.setThinkingLevel(level);
		ctx.ui.notify(`顾问模式思考强度已设为：${level}（/advisor 菜单可随时改）`, "info");
		return true;
	}

	/** 退出顾问模式/会话结束：恢复进入前的思考强度 */
	function restoreThinkingLevel(): void {
		if (prevThinkingLevel === null) return;
		try {
			pi.setThinkingLevel(prevThinkingLevel);
		} catch {
			// 会话关闭中 API 可能已不可用：静默忽略，新会话自然从配置默认强度开始
		}
		prevThinkingLevel = null;
	}

	/** 统一开关：设置 enabled → 落盘 → 提示 → 刷新状态显示；deferRestore：退出确认轮次结束后再恢复思考强度 */
	async function setAdvisorEnabled(
		ctx: ExtensionContext,
		enabled: boolean,
		notice: string,
		deferRestore = false,
	): Promise<void> {
		if (enabled) {
			if (!(await promptThinkingLevel(ctx))) {
				ctx.ui.notify("已取消：未进入顾问模式", "info");
				return;
			}
		} else if (!deferRestore) {
			restoreThinkingLevel();
		}
		config.enabled = enabled;
		await saveConfig(config);
		ctx.ui.notify(notice, "info");
		refreshAdvisorStatus(ctx);
	}

	// =========================================================================
	// 核心流程（事件处理器只做触发判定，工作都在这里）
	// =========================================================================

	/** 蓝图消息正文（手动/自动注入共用）：注入主模型且对用户可见 */
	function blueprintMessage(blueprint: string): string {
		return `[顾问施工蓝图]\n${blueprint}\n\n【执行要求】严格按蓝图施工：禁区不碰 · 完工对照验收标准自检 · 蓝图与用户原话冲突时以用户原话为准并说明分歧。`;
	}

	/** 启动手动蓝图：后台立即生成（选模型弹窗/状态机流转时间被重叠利用），before_agent_start 消费 */
	function launchManualBlueprint(ctx: ExtensionContext, task: string, model: ModelRef): void {
		pendingBlueprint = { task, promise: runBlueprint(ctx, task, model), manual: true, done: false };
	}

	/** 生成施工蓝图（手动/自动共用）：返回蓝图文本，失败返回 null（降级不阻断）。
	 *  无论成功/失败，结束时立即标记 done 并刷新状态栏——蓝图一生成完，状态马上从
	 *  「蓝图生成中…」变为「介入 N 次」，不等 before_agent_start 消费。 */
	async function runBlueprint(ctx: ExtensionContext, task: string, model: ModelRef): Promise<string | null> {
		try {
			if (!task.trim()) return null; // 防御：无任务文本不生成蓝图
			if (isPlanModeActive(ctx)) {
				ctx.ui.notify("当前处于 PiDeck Plan 模式，跳过顾问蓝图（Plan 模式已要求只读规划）", "info");
				return null;
			}
			const input = await buildBlueprintInput(pi, ctx, task);
			const text = await callAdvisor(ctx, model, BLUEPRINT_SYSTEM, input, {
				// 蓝图是五段式结构化输出：限 token 防过长拖慢整体耗时
				maxTokens: 4000,
			});
			if (!text) {
				ctx.ui.notify("顾问未介入（与主模型相同/模型缺失/认证失败/超时），本次按普通任务执行", "warning");
				return null;
			}
			advisorCallCount += 1;
			// 蓝图归属当前任务才记录（任务已切换的后台旧蓝图不污染破局/验收引用）
			if (currentTaskPrompt === task) {
				lastBlueprint = text;
				lastBlueprintTask = task;
			}
			ctx.ui.notify(`顾问蓝图已生成（${modelKey(model)}），主模型将按蓝图执行`, "info");
			return text;
		} finally {
			if (pendingBlueprint) pendingBlueprint.done = true;
			refreshAdvisorStatus(ctx); // 立即从「蓝图生成中…」切到完成态
		}
	}

	/** 自动蓝图完成后的投递：agent 在跑 → steer 注入当前轮次；已结束 → 仅展示不触发 */
	function deliverAutoBlueprint(blueprint: string): void {
		const message = { customType: "pi-deck-advisor-blueprint", content: blueprintMessage(blueprint), display: true };
		if (agentStreaming) {
			pi.sendMessage(message, { deliverAs: "steer" });
		} else {
			pi.sendMessage(message, { triggerTurn: false });
		}
	}

	/** 连续失败破局：干净上下文顾问建议，steer 注入主模型（每任务最多一次） */
	async function runBailout(ctx: ExtensionContext): Promise<void> {
		const director = effectiveDirector();
		if (!director || bailoutDone) return;
		bailoutDone = true;
		// 自动蓝图可能仍在后台生成：同一任务时等待它，破局建议复用蓝图上下文
		let blueprint = lastBlueprint;
		if (pendingBlueprint && pendingBlueprint.task === currentTaskPrompt) {
			blueprint = (await pendingBlueprint.promise) ?? lastBlueprint;
		}
		const text = await callAdvisor(ctx, director, BAILOUT_SYSTEM, buildBailoutPrompt(failures, currentTaskPrompt, blueprint, ledger), {
			signal: ctx.signal,
		});
		if (!text) {
			if (!advisorFailNotified) {
				advisorFailNotified = true;
				ctx.ui.notify("顾问未介入（未配置模型/与主模型相同/认证失败/超时），破局建议本次跳过", "warning");
			}
			return; // 顾问不可用 → 降级，不阻断
		}
		advisorCallCount += 1;
		refreshAdvisorStatus(ctx);
		// 采纳引导：不可行时必须说明理由并给替代方案，避免建议被静默忽略后空转
		pi.sendUserMessage(
			`[顾问破局建议]（工具连续失败，来自顾问模型）\n\n${text}\n\n请优先尝试上述建议；若判断不可行，说明理由并给出你的替代方案。`,
			{ deliverAs: "steer" },
		);
	}

	/** 定向验收（异步后台执行，不阻塞任何 agent 流程；结果直接发消息） */
	async function runReview(cwd: string, attempt: 1 | 2, blueprint: string | null): Promise<void> {
		const director = effectiveDirector();
		if (!director || !sessionCtx) return; // 防御：会话未就绪（理论上不会发生）
		const ctx = sessionCtx;
		const info = await collectDiff(pi, cwd, config.maxDiffChars);
		if (!info) return; // 非 Git 项目或 diff 不可用 → 跳过验收，不为无证据审查付费

		const result = await callAdvisor(ctx, director, REVIEW_SYSTEM, buildReviewPrompt(info, blueprint), {
			maxTokens: 4000,
		});
		if (!result) return; // 顾问不可用 → 降级
		advisorCallCount += 1;
		refreshAdvisorStatus(ctx);

		const verdict = /VERDICT:\s*(PASS|FAIL)/i.exec(result)?.[1]?.toUpperCase() === "PASS" ? "PASS" : "FAIL";
		const summary = truncate(result, 4000);

		if (verdict === "PASS") {
			// 只展示不触发新轮次（agent 若仍在跑，验收通过消息进入上下文也是正面信息）
			pi.sendMessage(
				{ customType: "pi-deck-advisor-review", content: `**顾问验收通过 ✓**\n\n${summary}`, display: true },
				{ triggerTurn: false },
			);
			return;
		}
		if (attempt === 1) {
			// 首次 FAIL：合并为唯一一条 followUp（可见验收结果 + 最小修复要求），最多再复验一次。
			// agent 已结束（idle）时 triggerTurn 会立即拉起修复轮；还在跑则排队投递。
			pendingReReview = true;
			pi.sendMessage(
				{
					customType: "pi-deck-advisor-review-fail",
					content: `**顾问验收未通过**（第 1 次）\n\n${summary}\n\n请按上述最小修复要求与修正后局部施工段修复，自验通过后重试。`,
					display: true,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			return;
		}
		// 复验仍 FAIL：只展示，不再循环调用昂贵模型
		pi.sendMessage(
			{ customType: "pi-deck-advisor-review", content: `**顾问验收未通过 ✗**（复验后）\n\n${summary}`, display: true },
			{ triggerTurn: false },
		);
	}

	/** 进入手动顾问模式：已配置默认顾问则直接使用（菜单里随时可换），未配置才弹模型选择；任务可随触发词一并传入，也可稍后输入 */
	async function startAdvisorTask(ctx: ExtensionContext, task: string): Promise<void> {
		let model = effectiveDirector();
		if (!model) {
			model = await pickAdvisorModel(ctx);
			if (!model) return; // 用户取消 → 不开启（不落盘、无残留状态）
		}
		if (!(await promptThinkingLevel(ctx))) return; // 用户取消强度选择 → 不进入
		const finalTask = task.trim();
		pendingAdvisorTask = { task: finalTask, model };
		if (finalTask) launchManualBlueprint(ctx, finalTask, model);
		// 用户显式选择的模型持久化为默认顾问（director），后续自动介入沿用本次选择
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

	// =========================================================================
	// 命令
	// =========================================================================

	/** 菜单：状态化扁平设计——每项显示当前值，点按即改，零套层。
	 *  低频操作（测试/重置）不进菜单，保留在 /advisor 子命令。 */
	async function advisorMenu(ctx: ExtensionContext): Promise<void> {
		const d = effectiveDirector();
		const level = asThinkingLevel(config.thinkingLevel);
		const options: string[] = [
			"🎯 进入顾问模式（本次任务）",
			config.enabled ? "🛡 常驻守卫：开（自动破局+验收）" : "🛡 常驻守卫：关",
		];
		// 守卫开启时才显示其子开关（菜单随状态瘦身）
		if (config.enabled) {
			options.push(`🈯 自动蓝图：${config.autoBlueprint ? "开" : "关"}（重要任务自动出蓝图）`);
		}
		options.push(
			`🕶 顾问模型：${d ? modelKey(d) : "未配置（点按选择）"}`,
			`🧠 思考强度：${level ?? "首次使用时询问"}`,
			"📊 状态详情",
		);
		const choice = await ctx.ui.select("PiDeck 顾问", options);
		if (!choice) return;
		if (choice.startsWith("🎯")) return startAdvisorTask(ctx, "");
		if (choice.startsWith("🛡")) {
			return config.enabled
				? setAdvisorEnabled(ctx, false, "常驻守卫已关闭（自动蓝图/破局/验收均停用）")
				: setAdvisorEnabled(ctx, true, "常驻守卫已开启（任务中自动破局+验收）");
		}
		if (choice.startsWith("🈯")) {
			config.autoBlueprint = !config.autoBlueprint;
			await saveConfig(config);
			ctx.ui.notify(`自动蓝图已${config.autoBlueprint ? "开启" : "关闭"}（重要设计/决策/高风险任务自动介入）`, "info");
			return;
		}
		if (choice.startsWith("🕶")) return setupDirector(ctx);
		if (choice.startsWith("🧠")) return pickThinkingLevel(ctx);
		if (choice.startsWith("📊")) return advisorStatus(ctx);
	}

	/** 菜单改顾问模式思考强度：持久化记忆；顾问模式生效中立即应用 */
	async function pickThinkingLevel(ctx: ExtensionContext): Promise<void> {
		const selected = await ctx.ui.select("顾问模式思考强度（进入顾问模式时生效）", [...THINKING_LEVELS]);
		const level = asThinkingLevel(selected);
		if (!level) return;
		config.thinkingLevel = level;
		await saveConfig(config);
		if (prevThinkingLevel !== null) pi.setThinkingLevel(level); // 当前顾问模式生效中：立即切换
		ctx.ui.notify(`顾问模式思考强度已设为：${level}`, "info");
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
		const d = effectiveDirector();
		const director = d ? modelKey(d) : "（未配置）";
		const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "（无）";
		ctx.ui.notify(
			[
				`顾问模型: ${director}`,
				`启用: ${config.enabled ? "开" : "关"}`,
				...(config.enabled && !effectiveDirector()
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
		const director = effectiveDirector();
		if (!director) {
			ctx.ui.notify("未配置顾问模型，请先 /advisor setup", "warning");
			return;
		}
		ctx.ui.notify("正在测试顾问调用…", "info");
		const text = await callAdvisor(ctx, director, "You are a test target.", "Reply with exactly: ADVISOR_OK");
		if (text) {
			ctx.ui.notify(`顾问调用成功 ✓\n${truncate(text, 300)}`, "info");
		} else {
			ctx.ui.notify("顾问调用失败（模型不可用/认证缺失/超时/与主模型相同），已降级为普通执行", "error");
		}
	}

	/** 重置配置为默认（菜单与 /advisor reset 共用） */
	async function resetConfig(ctx: ExtensionContext): Promise<void> {
		config = { ...DEFAULT_CONFIG };
		await saveConfig(config);
		ctx.ui.notify("顾问配置已重置为默认", "info");
		refreshAdvisorStatus(ctx);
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
					const ref = parseModelRef(rest.join(" "));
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
					config.reviewImportantWrites = rest[0] !== "off";
					await saveConfig(config);
					ctx.ui.notify(`定向验收已${config.reviewImportantWrites ? "开启" : "关闭"}`, "info");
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

	// =========================================================================
	// 事件
	// =========================================================================

	pi.on("session_start", async (_event, ctx) => {
		sessionCtx = ctx;
		config = await loadConfig();
		config.enabled = false; // 按需开启：不恢复历史开关，用户显式进入后才开启
		resetSessionState();
		lastBlueprint = null;
		lastBlueprintTask = "";
		advisorCallCount = 0;
		refreshAdvisorStatus(ctx);
		watchConfig(ctx);
	});

	pi.on("session_shutdown", async () => {
		sessionCtx = null;
		restoreThinkingLevel();
		if (configReloadTimer) clearTimeout(configReloadTimer);
		if (configWatcher) {
			configWatcher.close();
			configWatcher = null;
		}
		// 会话结束：强制退出顾问模式，清空挂起状态，不泄漏到下一个会话
		config.enabled = false;
		resetSessionState();
	});

	// ── 手动顾问模式入口 ──
	// PiDeck 状态机靠 agent 事件驱动：input 事件 handled（无 agent run）会让它永远停在
	// 「处理中」。因此所有分支都 transform 一条轻量确认消息，触发一次极短 agent run（ACK 轮次）。
	// transform 的消息会作为普通用户消息落盘，重放历史时原样显示——确认文案必须是自然
	// 口语短句（像用户自己说的话），不能用指令口吻（否则像内部 prompt 泄露）。
	// QUIET_ACK / CANCEL_ACK 刻意避开「顾问/设计/方案/架构」等词，防止被自动蓝图判定误命中。
	const QUIET_ACK = "请直接输入任务";
	const ENTER_ACK = "已进入顾问模式🕶"; // 挂起确认：before_agent_start 走手动分支，不执行关键词判定，含「顾问模式」安全
	const EXIT_ACK = "已退出顾问模式🕶"; // 退出确认：config.enabled 已置 false，自动蓝图停用，含「顾问模式」安全
	const CANCEL_ACK = "已取消模型选择";
	// ACK 轮次集合：before_agent_start 会对这些轮次注入单 token 回复，把主模型压成无思考的「OK」
	const ACK_TEXTS = new Set([QUIET_ACK, ENTER_ACK, EXIT_ACK, CANCEL_ACK]);

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return; // 扩展注入的消息不触发
		pendingReReview = false; // 用户新输入 → 放弃旧任务的复验
		// 丢弃未完成的旧自动蓝图（任务已切换）；手动蓝图由 before_agent_start 消费，不受影响
		if (!pendingBlueprint?.manual) pendingBlueprint = null;

		const text = event.text.trim();

		// 退出：清挂起 + 关顾问 + 轻量确认；思考强度延到 EXIT_ACK 轮次结束后恢复
		if (/^(?:退出|关闭|关掉)顾问模式$/.test(text)) {
			pendingAdvisorTask = null;
			pendingBlueprint = null; // 丢弃未完成的蓝图（含提前启动的手动蓝图）
			await setAdvisorEnabled(ctx, false, "已退出顾问模式（蓝图/破局/验收均已关闭）", true);
			deferThinkingRestore = true;
			return { action: "transform" as const, text: EXIT_ACK };
		}

		// 进入：仅整句「触发词」或「触发词:任务」形态，防「顾问模式是干什么的」误触发
		const enterMatch = /^(?:(?:打开|开启|进入)(?:顾问模式)?|顾问模式)(?:[:：]\s*(.*))?$/.exec(text);
		if (enterMatch) {
			const taskText = (enterMatch?.[1] ?? "").trim();
			// 挂起中（已选模型未给任务）：本条作为任务，立即启动蓝图
			if (pendingAdvisorTask && !pendingAdvisorTask.task) {
				if (!taskText) return { action: "transform" as const, text: QUIET_ACK };
				pendingAdvisorTask.task = taskText;
				launchManualBlueprint(ctx, taskText, pendingAdvisorTask.model);
				ctx.ui.notify(`已接收顾问任务（${modelKey(pendingAdvisorTask.model)}），正在生成施工蓝图…`, "info");
				return { action: "transform" as const, text: taskText };
			}
			await startAdvisorTask(ctx, taskText);
			if (!pendingAdvisorTask) return { action: "transform" as const, text: CANCEL_ACK }; // 用户取消选择
			if (!pendingAdvisorTask.task) return { action: "transform" as const, text: ENTER_ACK }; // 无任务：等待下一条输入
			return { action: "transform" as const, text: pendingAdvisorTask.task }; // 有任务：剥离触发词放行
		}

		// 挂起中的普通输入：作为任务放行 + 立即启动蓝图
		if (pendingAdvisorTask && !pendingAdvisorTask.task && text && !text.startsWith("/")) {
			pendingAdvisorTask.task = text;
			launchManualBlueprint(ctx, text, pendingAdvisorTask.model);
			ctx.ui.notify(`已接收顾问任务（${modelKey(pendingAdvisorTask.model)}），正在生成施工蓝图…`, "info");
		}
	});

	// ── 开工蓝图：顾问先规划，主模型执行（手动「打开」+ 自动「重要设计/决策/高风险」双入口） ──
	pi.on("before_agent_start", async (event, ctx) => {
		currentTaskPrompt = event.prompt;

		// ACK 确认轮次：UI 状态确认不是真实任务，注入单 token 回复把主模型压成无思考的「OK」
		if (ACK_TEXTS.has(event.prompt.trim())) {
			return {
				systemPrompt:
					"You are a UI state relay. The user message is an interface acknowledgment, not a task. Reply with exactly: OK",
			};
		}

		// 参考输入突变（工程控制论）：任务文本与最近蓝图任务差异大 → 旧蓝图作废并提示，
		// 避免主模型按旧蓝图惯性施工；新任务若命中重要设计/高风险，下方自动蓝图分支会重新规划。
		if (lastBlueprintTask && taskSimilarity(event.prompt, lastBlueprintTask) < TASK_CHANGE_SIMILARITY) {
			lastBlueprint = null;
			lastBlueprintTask = "";
			pi.sendMessage(
				{
					customType: "pi-deck-advisor-blueprint-stale",
					content:
						"🗺 检测到任务已变更：上一任务的施工蓝图已作废。请按当前任务目标执行；若当前任务属重要设计/决策/高风险，顾问将自动生成新蓝图。",
					display: true,
				},
				{ triggerTurn: false },
			);
		}

		// 手动蓝图：蓝图已在选完模型时提前启动，此处只消费结果（蓝图先行是手动模式语义）
		if (pendingAdvisorTask) {
			const { task, model } = pendingAdvisorTask;
			pendingAdvisorTask = null;
			refreshAdvisorStatus(ctx); // 退出顾问模式显示
			let blueprint: string | null = null;
			if (pendingBlueprint?.manual && pendingBlueprint.task === task) {
				try {
					blueprint = await pendingBlueprint.promise;
				} catch {
					blueprint = null; // 后台生成异常：降级普通执行
				}
				pendingBlueprint = null;
			} else {
				blueprint = await runBlueprint(ctx, task, model);
			}
			if (!blueprint) return;
			// 手动模式下 runBlueprint 可能在 agent 启动前提前完成（currentTaskPrompt 尚未更新），此处补记归属
			lastBlueprint = blueprint;
			lastBlueprintTask = task;
			return {
				message: {
					customType: "pi-deck-advisor-blueprint",
					content: blueprintMessage(blueprint),
					display: true,
				},
			};
		}

		// 自动蓝图：不阻塞 agent 启动，后台生成完成后 steer 注入运行中的 agent（或仅展示）
		const prompt = event.prompt.trim();
		const director = effectiveDirector();
		const important =
			prompt.length > 0 && (isHighRiskTask(prompt) || isDesignTask(prompt) || /顾问|advisor/i.test(prompt));
		if (!config.enabled || !config.autoBlueprint || !important) return;
		if (!director) {
			if (!advisorFailNotified) {
				advisorFailNotified = true;
				ctx.ui.notify(
					"检测到重要设计/决策任务，但未配置顾问模型，自动蓝图跳过（/advisor setup 配置后自动介入）",
					"warning",
				);
			}
			return;
		}
		ctx.ui.notify("检测到重要设计/决策/高风险任务：顾问后台生成施工蓝图（不阻塞执行），完成后自动注入…", "info");
		const promise = runBlueprint(ctx, prompt, director);
		pendingBlueprint = { task: prompt, promise, manual: false, done: false };
		refreshAdvisorStatus(ctx); // 状态栏切到「蓝图生成中…」
		promise.then(
			(text) => {
				if (pendingBlueprint?.manual) return; // 手动模式蓝图由 before_agent_start 消费，这里不处理
				if (pendingBlueprint?.promise === promise) pendingBlueprint = null;
				if (text && currentTaskPrompt === prompt) deliverAutoBlueprint(text); // 任务已切换的旧蓝图丢弃
			},
			() => {
				if (pendingBlueprint && !pendingBlueprint.manual && pendingBlueprint.promise === promise) {
					pendingBlueprint = null;
				}
			},
		);
	});

	pi.on("agent_start", async () => {
		agentStreaming = true;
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

	// 连续失败破局：两次工具错误（turn 去重）→ 账本记录 → 触发破局
	pi.on("tool_result", async (event, ctx) => {
		if (!config.enabled) return;
		if (!event.isError) {
			// 已验证：只记写工具成功，跳过 read/grep/bash 等只读噪声
			if (isWriteTool(event.toolName)) {
				addLedger(ledger, "verified", `${event.toolName} ${summarizeArgs(event.input)}`);
			}
			return;
		}
		if (errorTurn === currentTurnIndex) return; // 同一 turn 的并行失败算一次
		errorTurn = currentTurnIndex;
		errorCount += 1;
		const errText = extractErrorText(event.content);
		const errKey = errorFingerprint(event.toolName, errText);
		const sameAsPrev = failures.length > 0 && failures[failures.length - 1].errKey === errKey;
		failures.push({ toolName: event.toolName, args: event.input, error: errText, errKey, sameAsPrev });
		// 账本：已排除路径（带错误首行，让顾问知道死因）
		const firstLine = errText.split("\n")[0] ?? "";
		addLedger(
			ledger,
			"ruledout",
			`${event.toolName} ${summarizeArgs(event.input)}${firstLine ? `：${truncate(firstLine, 120)}` : ""}`,
		);
		console.log(`[pi-deck-advisor] 工具失败 #${errorCount}: ${event.toolName}（director=${effectiveDirector() ? "已配置" : "未配置"}）`);
		// 误差滤波（工程控制论：信号 vs 噪声）：同类错误连续 2 次 = 同一根因反复触发（信号），立即破局；
		// 异类错误累计 3 次 = 结构性卡死（信号）；仅 2 次异类失败视为瞬时噪声，再观察一次不动作。
		if (failures.length < 2) return;
		const sameClass = failures[failures.length - 1].errKey === failures[failures.length - 2].errKey;
		if (failures.length === 2 && !sameClass) return;
		await runBailout(ctx);
	});

	// 重要写入定向验收：agent_end 只做触发判定，验收 fire-and-forget 后台执行，
	// 任务结束立即进入 settled，结果回来后直接发消息（PASS 展示 / FAIL 触发修复轮）
	pi.on("agent_end", async (event, ctx) => {
		// 退出确认轮次结束：恢复进入顾问模式前的思考强度（退出时延后到此刻，避免确认轮次高强度思考）
		if (deferThinkingRestore) {
			restoreThinkingLevel();
			deferThinkingRestore = false;
		}
		agentStreaming = false;
		if (!config.enabled || !config.reviewImportantWrites || !effectiveDirector()) return;

		// 排除：已有排队消息（continuation / steer 未消费）、中止或错误重试
		if (ctx.hasPendingMessages()) return;
		const messages = event.messages;
		const last = messages[messages.length - 1];
		if (last && last.role === "toolResult" && (last as { isError?: boolean }).isError) return;

		// 复验：上次 FAIL 的 followUp 触发的本轮（只复验一次）
		if (pendingReReview) {
			pendingReReview = false;
			void runReview(ctx.cwd, 2, lastBlueprint);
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

		void runReview(ctx.cwd, 1, lastBlueprint);
	});
}

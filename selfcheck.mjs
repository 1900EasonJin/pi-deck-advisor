/**
 * pi-deck-advisor 行为自测（回归快照）
 *
 * 判定用正则/数组常量直接从 pi-deck-advisor.ts 源码提取（vm 执行真实定义，
 * 零复制漂移）；仅内联单行正则与一行判定壳在测试内复写（与源码一致）。
 *
 * 运行：node selfcheck.mjs
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("./pi-deck-advisor.ts", import.meta.url), "utf8");

/** 从源码提取数组常量（真实定义） */
function extractConst(name) {
	const re = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\](?: as const)?;`);
	const m = SRC.match(re);
	if (m) return vm.runInNewContext(`[${m[1]}]`);
	// 兼容 new Set([...]) 形式
	const setRe = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`);
	const sm = SRC.match(setRe);
	if (sm) return vm.runInNewContext(`new Set([${sm[1]}])`);
	throw new Error(`未找到常量 ${name}`);
}

const DESIGN_PATTERNS = extractConst("DESIGN_PATTERNS");
const HIGH_RISK_PATTERNS = extractConst("HIGH_RISK_PATTERNS");
const IMPORTANT_PATH_PATTERNS = extractConst("IMPORTANT_PATH_PATTERNS");
const RISKY_SHELL_PATTERNS = extractConst("RISKY_SHELL_PATTERNS");
const BLUEPRINT_SECTIONS = extractConst("BLUEPRINT_SECTIONS");
const WRITE_TOOLS = extractConst("WRITE_TOOLS");

// ---- 内联单行正则（与源码一致）----
const ENTER_RE = /^(?:(?:打开|开启|进入)(?:顾问模式)?|顾问模式)(?:[:：]\s*(.*))?$/;
const EXIT_RE = /^(?:退出|关闭|关掉)顾问模式$/;
const VERDICT_RE = /VERDICT:\s*(PASS|FAIL)/i;
const PATCH_PATH_RE = /^\+\+\+\s+(?:b\/)?(\S+?)(?:\s|$)/gm;

// ---- 一行判定壳（与源码 isDesignTask 等一致）----
const isDesign = (t) => DESIGN_PATTERNS.some((p) => p.test(t));
const isHighRisk = (t) => HIGH_RISK_PATTERNS.some((p) => p.test(t));
const isImportantPath = (p) => IMPORTANT_PATH_PATTERNS.some((r) => r.test(p));
const isRiskyShell = (c) => RISKY_SHELL_PATTERNS.some((r) => r.test(c));
const isWriteTool = (n) => WRITE_TOOLS.has(n) || n === "apply_patch" || n === "patch";

let passed = 0;
let failed = 0;
const assert = (name, cond) => {
	if (cond) {
		passed++;
		console.log(`  ✓ ${name}`);
	} else {
		failed++;
		console.error(`  ✗ ${name}`);
	}
};

console.log("== 自动蓝图触发判定（DESIGN_PATTERNS，已收紧）==");
assert("「帮我设计一个缓存」→ 触发", isDesign("帮我设计一个缓存"));
assert("「重构这个模块」→ 触发", isDesign("重构这个模块"));
assert("「评审一下方案」→ 触发", isDesign("评审一下方案"));
assert("「接口设计怎么做」→ 触发", isDesign("接口设计怎么做"));
assert("「这个怎么实现」→ 不触发（收紧）", !isDesign("这个怎么实现"));
assert("「这个 bug 怎么改」→ 不触发（收紧）", !isDesign("这个 bug 怎么改"));
assert("「如何实现缓存」→ 不触发（收紧）", !isDesign("如何实现缓存"));
assert("「帮我看下这段代码」→ 不触发", !isDesign("帮我看下这段代码"));
assert("英文 design 触发", isDesign("propose a design for this"));
assert("英文 refactor 触发", isDesign("refactor the auth module"));

console.log("== 高风险任务判定（HIGH_RISK_PATTERNS）==");
assert("「删除生产数据库」→ 高风险", isHighRisk("删除生产数据库"));
assert("「部署到线上」→ 高风险", isHighRisk("部署到线上"));
assert("「迁移数据库」→ 高风险", isHighRisk("迁移数据库"));
assert("「帮我重构 X」→ 非高风险", !isHighRisk("帮我重构 X"));
assert("「写个排序算法」→ 非高风险", !isHighRisk("写个排序算法"));

console.log("== 重要路径判定（IMPORTANT_PATH_PATTERNS）==");
assert("package.json → 重要", isImportantPath("package.json"));
assert("package-lock.json → 重要", isImportantPath("package-lock.json"));
assert("src/main.ts → 重要", isImportantPath("src/main.ts"));
assert("src/lib/util.ts → 重要", isImportantPath("src/lib/util.ts"));
assert(".github/workflows/ci.yml → 重要", isImportantPath(".github/workflows/ci.yml"));
assert(".env → 重要", isImportantPath(".env"));
assert("README.md → 非重要", !isImportantPath("README.md"));
assert("src/views/Home.tsx → 非重要", !isImportantPath("src/views/Home.tsx"));
assert("test/foo.test.ts → 非重要", !isImportantPath("test/foo.test.ts"));

console.log("== 危险 shell 判定（RISKY_SHELL_PATTERNS）==");
assert("rm -rf dist → 危险", isRiskyShell("rm -rf dist"));
assert("git push origin main → 危险", isRiskyShell("git push origin main"));
assert("echo hi > /dev/null → 无害", !isRiskyShell("echo hi > /dev/null"));
assert("ls 2>&1 | grep x → 无害", !isRiskyShell("ls 2>&1 | grep x"));
assert("tee file.txt → 危险", isRiskyShell("tee file.txt"));
assert("echo x >> log.txt → 危险", isRiskyShell("echo x >> log.txt"));

console.log("== 写工具判定 ==");
assert("edit/write/apply_patch/patch → 写工具", ["edit", "write", "apply_patch", "patch"].every(isWriteTool));
assert("bash/read/grep → 非写工具", !["bash", "read", "grep"].some(isWriteTool));

console.log("== 触发词解析（input 事件正则）==");
assert("「顾问模式：帮我重构 X」→ 提取任务", ENTER_RE.exec("顾问模式：帮我重构 X")?.[1] === "帮我重构 X");
assert("「顾问模式:帮我重构 X」(半角冒号) → 提取任务", ENTER_RE.exec("顾问模式:帮我重构 X")?.[1] === "帮我重构 X");
assert("「打开顾问模式」→ 匹配无任务", ENTER_RE.test("打开顾问模式"));
assert("「进入顾问模式」→ 匹配无任务", ENTER_RE.test("进入顾问模式"));
assert("「顾问模式」单独 → 匹配", ENTER_RE.test("顾问模式"));
assert("「顾问模式是干什么的」→ 不匹配（防误触发）", !ENTER_RE.test("顾问模式是干什么的"));
assert("「进入顾问模式帮我看看」→ 不匹配（非整句形态）", !ENTER_RE.test("进入顾问模式帮我看看"));
assert("「退出顾问模式」→ 退出", EXIT_RE.test("退出顾问模式"));
assert("「关闭顾问模式」→ 退出", EXIT_RE.test("关闭顾问模式"));
assert("「关掉顾问模式」→ 退出", EXIT_RE.test("关掉顾问模式"));
assert("「退出顾问」→ 不匹配", !EXIT_RE.test("退出顾问"));

console.log("== 蓝图五段结构 ==");
const EXPECTED_SECTIONS = ["施工范围（Scope）", "执行顺序（Order）", "禁区（Boundaries：不要做什么）", "验证（Verification：如何验证完成）", "风险（Risks）"];
assert("BLUEPRINT_SECTIONS 五段齐全且有序", JSON.stringify(BLUEPRINT_SECTIONS) === JSON.stringify(EXPECTED_SECTIONS));

console.log("== VERDICT 解析 ==");
assert("VERDICT: PASS → PASS", VERDICT_RE.exec("VERDICT: PASS")?.[1].toUpperCase() === "PASS");
assert("verdict: fail → FAIL", VERDICT_RE.exec("verdict: fail")?.[1].toUpperCase() === "FAIL");
assert("无 VERDICT → 视为 FAIL", !VERDICT_RE.exec("随便一段文字"));

console.log("== patch 路径提取 ==");
const patch = "--- a/x.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n--- a/old.ts\n+++ src/b.ts\n";
assert("提取 +++ 行路径（去 b/ 前缀）", JSON.stringify([...patch.matchAll(PATCH_PATH_RE)].map((m) => m[1])) === JSON.stringify(["src/a.ts", "src/b.ts"]));

console.log("== 状态显示（合并单条 + 关闭态可见）==");
assert("生成中状态含「蓝图生成中…」", SRC.includes("蓝图生成中…"));
assert("等待任务状态含「等待任务」", SRC.includes("等待任务"));
assert("文案含模型 + 介入次数（顾问模式 模型 · 介入 N 次）", SRC.includes("介入 ${advisorCallCount} 次"));
assert("关闭态显示「未开启」", SRC.includes("· 未开启"));
assert("仅未配置顾问模型时清除 widget", SRC.includes("if (!director)"));
assert("关闭态不会直接清除 widget", !SRC.includes("if (!director || (!config.enabled && !pendingAdvisorTask))"));

console.log("== 输出区/进度机制 ==");
assert("蓝图完成后立即刷新状态（done 标记，不等 before_agent_start）", SRC.includes("pendingBlueprint.done = true"));
assert("状态栏生成中判定含 done（完成即切走）", SRC.includes("pendingBlueprint && !pendingBlueprint.done"));
assert("无流式输出块（outputWidget 已移除）", !SRC.includes("outputWidget"));
assert("删除独立进度 widget（不再蹦字）", !SRC.includes("pi-deck-advisor-progress"));
assert("不消费 thinking_delta / text_delta 做状态栏展示", !SRC.includes("thinking_delta") && !SRC.includes("text_delta"));
assert("手动蓝图提前启动（manual 标志）", SRC.includes("manual: true"));
assert("验收对照蓝图", SRC.includes("buildReviewPrompt(info, blueprint)"));
assert("蓝图注入可见（display: true）", SRC.includes("display: true"));
assert("验收异步化（void runReview）", SRC.includes("void runReview"));
assert("破局采纳引导", SRC.includes("请优先尝试上述建议"));
assert("自动蓝图不阻塞（promise.then）", SRC.includes("promise.then("));
assert("思考强度记忆（thinkingLevel 配置）", SRC.includes("thinkingLevel"));
assert("默认顾问跳过模型选择（effectiveDirector 直接用）", SRC.includes("let model = effectiveDirector()"));
assert("菜单扁平化（无测试/重置项）", !SRC.includes("🧪 测试顾问调用") && !SRC.includes("🔄 重置配置"));

console.log("== 工程控制论蒸馏：误差滤波 + 任务变更重规划 ==");
// 以下判定壳与源码逐字一致（errorFingerprint / taskSimilarity / 滤波触发）
const fingerprint = (tool, err) => `${tool}|${(err.split("\n")[0] ?? "").trim().slice(0, 120)}`;
assert("同类错误指纹一致（同工具同首行）", fingerprint("bash", "Error: ENOENT: no such file") === fingerprint("bash", "Error: ENOENT: no such file"));
assert("异工具同类错误指纹不同", fingerprint("bash", "Error: ENOENT") !== fingerprint("read", "Error: ENOENT"));
assert("同工具异因错误指纹不同", fingerprint("bash", "Command failed: npm i") !== fingerprint("bash", "Error: ENOENT: no such file"));
// 滤波触发壳（与源码一致）：n>=2 且（同类 或 n>=3）
const shouldBail = (n, sameClass) => n >= 2 && (sameClass || n >= 3);
assert("2 次同类失败 → 破局（根因重复）", shouldBail(2, true));
assert("2 次异类失败 → 不破局（瞬时噪声，再观察）", !shouldBail(2, false));
assert("3 次异类失败 → 破局（结构性卡死）", shouldBail(3, false));
// 任务相似度壳（与源码一致）
const norm2 = (s) => s.trim().toLowerCase().replace(/\s+/g, " ");
const sim = (a, b) => {
	const x = norm2(a);
	const y = norm2(b);
	if (!x || !y) return 0;
	if (x === y) return 1;
	if (x.length <= 4 || y.length <= 4) return 1;
	if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
	const sx = new Set(x);
	const sy = new Set(y);
	let inter = 0;
	for (const c of sx) if (sy.has(c)) inter += 1;
	return inter / (sx.size + sy.size - inter);
};
assert("相同任务文本 → 1（延续）", sim("重构登录模块", "重构登录模块") === 1);
assert("短延续指令「继续」→ 1（不误杀）", sim("重构登录模块", "继续") === 1);
assert("倒装同义句 → 高相似（不误杀）", sim("修复登录 bug", "登录 bug 修复") > 0.35);
assert("完全不同任务 → 低相似（触发作废）", sim("重构登录模块", "把支付流程改为分页加载") < 0.35);
assert("任务变更时作废旧蓝图（源码含检测）", SRC.includes("taskSimilarity(event.prompt, lastBlueprintTask) < TASK_CHANGE_SIMILARITY"));
assert("旧蓝图不污染新任务（源码含归属守卫）", SRC.includes("currentTaskPrompt === task"));

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) process.exit(1);

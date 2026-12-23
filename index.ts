import * as CodingAgent from "@mariozechner/pi-coding-agent";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

type ProviderApi = "openai-completions" | "anthropic-messages";
type ProviderStyle = "openai" | "anthropic" | "ollama";
type ApiKeyMode = "env" | "literal" | "shell" | "none";
// pi's reasoning ceilings. "off" means no reasoning; the rest are the levels a
// model is allowed to use. See pi-ai getSupportedThinkingLevels.
type ReasoningCeiling = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
const REASONING_LEVELS: ReasoningCeiling[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

// Per-model knobs the wizard can write. apiKey lives at provider scope, not here.
type ModelOptions = {
	reasoning: ReasoningCeiling;
	vision: boolean;
	contextWindow?: number;
};

type ModelsConfig = {
	providers?: Record<string, any>;
};

type ProbeItem = {
	value: string;
	label: string;
	description?: string;
};

type SelectItem = {
	value: string;
	label: string;
	suffix?: string;
	description?: string;
	searchText?: string;
	icon?: string;
};

type CommandContext = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

const BACK = Symbol("wizard-back");
type BackSignal = typeof BACK;
const BACK_VALUE = "__wizard_back__";
function isBack(value: unknown): value is BackSignal {
	return value === BACK;
}

const AGENT_DIR = CodingAgent.getAgentDir();
const IS_OMP = "logger" in CodingAgent;
// OMP prefers YAML and still accepts legacy JSON; normal Pi uses JSON only.
const MODELS_JSON_PATH = (IS_OMP ? ["models.yml", "models.yaml", "models.json"] : ["models.json"])
	.map((name) => join(AGENT_DIR, name))
	.find(existsSync) ?? join(AGENT_DIR, IS_OMP ? "models.yml" : "models.json");
const IS_YAML_CONFIG = /\.ya?ml$/i.test(MODELS_JSON_PATH);

const BUILTIN_PROVIDER_IDS = new Set([
	"anthropic",
	"openai",
	"azure-openai",
	"google",
	"vertex",
	"bedrock",
	"mistral",
	"groq",
	"cerebras",
	"xai",
	"openrouter",
	"vercel-ai-gateway",
	"zai",
	"huggingface",
	"kimi-for-coding",
	"minimax",
	"ollama",
]);

function ensureConfigDir() {
	mkdirSync(dirname(MODELS_JSON_PATH), { recursive: true });
}

function loadModelsConfig(): ModelsConfig {
	ensureConfigDir();
	if (!existsSync(MODELS_JSON_PATH)) {
		return { providers: {} };
	}

	const raw = readFileSync(MODELS_JSON_PATH, "utf8").trim();
	if (!raw) return { providers: {} };

	const parsed = (IS_YAML_CONFIG ? parseYaml(raw) : JSON.parse(raw)) as ModelsConfig;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("models config must be an object");
	}
	if (!parsed.providers || typeof parsed.providers !== "object") {
		parsed.providers = {};
	}
	return parsed;
}

function saveModelsConfig(config: ModelsConfig) {
	ensureConfigDir();
	const content = IS_YAML_CONFIG ? stringifyYaml(config, { lineWidth: 0 }) : JSON.stringify(config, null, 2);
	writeFileSync(MODELS_JSON_PATH, `${content.trimEnd()}\n`, "utf8");
}

function hasExplicitScheme(input: string): boolean {
	return /^[a-z]+:\/\//i.test(input.trim());
}

function addDefaultScheme(input: string): string {
	if (hasExplicitScheme(input)) return input;
	const lower = input.toLowerCase();
	const isLocal =
		lower.startsWith("localhost") ||
		lower.startsWith("127.") ||
		lower.startsWith("0.0.0.0") ||
		lower.startsWith("10.") ||
		lower.startsWith("192.168.") ||
		lower.startsWith("172.16.") ||
		lower.startsWith("172.17.") ||
		lower.startsWith("172.18.") ||
		lower.startsWith("172.19.") ||
		lower.startsWith("172.20.") ||
		lower.startsWith("172.21.") ||
		lower.startsWith("172.22.") ||
		lower.startsWith("172.23.") ||
		lower.startsWith("172.24.") ||
		lower.startsWith("172.25.") ||
		lower.startsWith("172.26.") ||
		lower.startsWith("172.27.") ||
		lower.startsWith("172.28.") ||
		lower.startsWith("172.29.") ||
		lower.startsWith("172.30.") ||
		lower.startsWith("172.31.") ||
		lower.startsWith("[");
	return `${isLocal ? "http" : "https"}://${input}`;
}

function stripSuffix(pathname: string, suffix: string): string {
	return pathname.endsWith(suffix) ? pathname.slice(0, -suffix.length) || "/" : pathname;
}

function normalizeEndpoint(input: string, api: ProviderApi): string {
	const url = new URL(addDefaultScheme(input.trim()));
	let pathname = url.pathname.replace(/\/+$/, "") || "/";

	if (api === "openai-completions") {
		pathname = stripSuffix(pathname, "/chat/completions");
		pathname = stripSuffix(pathname, "/responses");
		pathname = stripSuffix(pathname, "/completions");
		pathname = stripSuffix(pathname, "/models");
	} else {
		pathname = stripSuffix(pathname, "/messages");
	}

	pathname = pathname === "/" ? "" : pathname;
	const port = url.port ? `:${url.port}` : "";
	return `${url.protocol}//${url.hostname}${port}${pathname}`;
}

function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/--+/g, "-");
}

function suggestProviderId(endpoint: string): string {
	const url = new URL(addDefaultScheme(endpoint));
	const host = url.hostname.replace(/^www\./, "").replace(/^api\./, "");
	const hostSlug = slugify(`${host}${url.port ? `-${url.port}` : ""}`) || "provider";
	return `custom-${hostSlug}`;
}

function dedupe(values: string[]): string[] {
	return Array.from(new Set(values));
}

function buildProbeUrl(baseUrl: string): string {
	const withSlash = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
	return new URL("models", withSlash).toString();
}

function resolveApiKeyForProbe(mode: ApiKeyMode, storedValue?: string): string | undefined {
	if (!storedValue || mode === "none") return undefined;
	if (mode === "literal") return storedValue;
	if (mode === "env") return process.env[storedValue]?.trim() || undefined;
	if (mode === "shell") {
		try {
			return execSync(storedValue, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function serializeApiKey(mode: ApiKeyMode, value?: string, style?: ProviderStyle): string | undefined {
	if (mode === "none") return style === "ollama" ? "ollama" : "dummy";
	if (!value) return undefined;
	// pi resolves an apiKey by prefix: "!cmd" runs a shell command, "$VAR" reads an
	// env var, anything else is a literal. See pi-ai resolve-config-value.
	if (mode === "shell") return value.startsWith("!") ? value : `!${value}`;
	if (mode === "env") return value.startsWith("$") ? value : `$${value}`;
	return value;
}

async function probeOpenAIModels(baseUrl: string, apiKeyMode: ApiKeyMode, apiKeyValue?: string): Promise<ProbeItem[]> {
	const headers: Record<string, string> = {
		accept: "application/json",
		"accept-encoding": "identity",
	};
	const resolvedKey = resolveApiKeyForProbe(apiKeyMode, apiKeyValue);
	if (resolvedKey) {
		headers.authorization = `Bearer ${resolvedKey}`;
	}

	const response = await fetch(buildProbeUrl(baseUrl), { headers });
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`探测失败（${response.status} ${response.statusText}）${body ? `：${body.slice(0, 200)}` : ""}`);
	}

	const json = (await response.json()) as any;
	const rawModels = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
	const ids = dedupe(
		rawModels
			.map((item: any) => (typeof item?.id === "string" ? item.id.trim() : ""))
			.filter(Boolean),
	).sort((a, b) => a.localeCompare(b));

	return ids.map((id) => ({ value: id, label: id }));
}

function normalizeSelectItems(items: Array<string | SelectItem>): SelectItem[] {
	return items.map((item) => (typeof item === "string" ? { value: item, label: item } : item));
}

function selectItemDescription(item: SelectItem): string | undefined {
  const parts = [item.suffix?.replace(/^ • /, ""), item.description].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function uniqueOptionLabel(label: string, used: Set<string>): string {
  if (!used.has(label)) return label;
  let index = 2;
  while (used.has(`${label} (${index})`)) index++;
  return `${label} (${index})`;
}

async function selectOne(
	ctx: CommandContext,
	title: string,
	items: Array<string | SelectItem>,
	options?: { initialIndex?: number; helpText?: string },
): Promise<string | null> {
	const normalizedItems = normalizeSelectItems(items);
	if (normalizedItems.length === 0) return null;

	// Tern draws these natively: a searchable picker with icons, descriptions
	// and the session's own theme. No hand-drawn rows, so it also fits narrow
	// terminals and mobile clients without clipping.
	const valueByLabel = new Map<string, string>();
	const usedLabels = new Set<string>();
	const nativeOptions = normalizedItems.map((item) => {
		const label = uniqueOptionLabel(item.label, usedLabels);
		usedLabels.add(label);
		valueByLabel.set(label, item.value);
		return {
			label,
			...(selectItemDescription(item) ? { description: selectItemDescription(item) } : {}),
			...(item.icon ? { icon: item.icon } : {}),
		};
	});

	const picked = await ctx.ui.select(title, nativeOptions, {
		initialIndex: options?.initialIndex,
		...(options?.helpText ? { helpText: options.helpText } : {}),
	});
	if (!picked) return null;
	return valueByLabel.get(picked) ?? null;
}

// A selector with an explicit "back" action. Esc resolves to BACK as well, so
// every step has the same one-step-back behavior without leaving the wizard.
async function selectWithBack(
	ctx: CommandContext,
	title: string,
	items: Array<string | SelectItem>,
	options?: {
		initialIndex?: number;
		backLabel?: string;
		backDescription?: string;
	},
): Promise<string | BackSignal> {
	const picked = await selectOne(
		ctx,
		title,
		[
			...items,
			{
				value: BACK_VALUE,
				label: options?.backLabel ?? "← 返回上一步",
				description: options?.backDescription ?? "回到上一步；Esc 同样返回",
				icon: "back",
			},
		],
		{
			initialIndex: options?.initialIndex,
			helpText: "↑↓ 选择 · 回车确认 · Esc 返回上一步",
		},
	);
	if (!picked || picked === BACK_VALUE) return BACK;
	return picked;
}

async function inputWithBack(
	ctx: CommandContext,
	title: string,
	placeholder: string,
	options?: { secret?: boolean },
): Promise<string | BackSignal> {
	const value = await ctx.ui.input(title, placeholder, options);
	return value === undefined ? BACK : value;
}

async function pickMany(
	ctx: CommandContext,
	title: string,
	items: ProbeItem[],
	options?: { initialSelected?: string[] },
): Promise<string[] | null> {
	if (items.length === 0) return [];

	const valueByLabel = new Map<string, string>();
	const usedLabels = new Set<string>();
	const dialogOptions = items.map((item) => {
		const label = uniqueOptionLabel(item.label, usedLabels);
		usedLabels.add(label);
		valueByLabel.set(label, item.value);
		return {
			label,
			...(item.description ? { description: item.description } : {}),
		};
	});

	const initialSelected = new Set(options?.initialSelected ?? []);
	// Tern's ask dialog is the native multi-select: checkboxes, search,
	// descriptions and the session theme. When we need to restore a prior
	// selection, use the checkbox select below because askDialog has no
	// preselected option state.
	if (ctx.ui.askDialog && initialSelected.size === 0) {
		const askBackLabel = "← 返回上一步";
		const result = await ctx.ui.askDialog(
			[
				{
					id: "models",
					header: "选择模型",
					question: title,
					options: [
						...dialogOptions,
						{ label: askBackLabel, description: "不选择模型，回到模型列表" },
					],
					multi: true,
				},
			],
			{ helpText: "空格勾选 · 回车确认 · Esc 返回上一步" },
		);
		if (!result || result.kind !== "submit") return null;
		const selected = result.results[0]?.selectedOptions ?? [];
		if (selected.includes(askBackLabel)) return null;
		const values = selected
			.map((label) => valueByLabel.get(label))
			.filter((value): value is string => Boolean(value));
		return values.length > 0 ? values : null;
	}

	const selected = new Set(initialSelected);
	while (true) {
		const options = dialogOptions.map((option) => ({ ...option }));
		options.push({
			label: "✔ 完成选择",
			description: selected.size > 0 ? `已选 ${selected.size} 个` : "至少选择一个模型",
		});
		options.push({
			label: "← 返回上一步",
			description: "回到模型列表选择",
		});
		const picked = await ctx.ui.select(title, options, {
			selectionMarker: "checkbox",
			checkedIndices: items.map((item, index) => (selected.has(item.value) ? index : -1)).filter((index) => index >= 0),
			markableCount: items.length,
			helpText: "空格勾选 · 回车确认 · Esc 返回上一步",
		});
		if (!picked) return null;
		if (picked === "← 返回上一步") return null;
		if (picked === "✔ 完成选择") {
			if (selected.size === 0) {
				ctx.ui.notify("请至少选择一个模型。", "warning");
				continue;
			}
			return items.filter((item) => selected.has(item.value)).map((item) => item.value);
		}
		const value = valueByLabel.get(picked);
		if (!value) continue;
		if (selected.has(value)) selected.delete(value);
		else selected.add(value);
	}
}

async function promptApiKeyMode(
	ctx: CommandContext,
	current?: ApiKeyMode,
): Promise<ApiKeyMode | BackSignal> {
	const modes: ApiKeyMode[] = ["literal", "env", "shell", "none"];
	const picked = await selectWithBack(
		ctx,
		"API Key 来源",
		[
			{
				value: "literal",
				label: "直接保存 Key",
				description: "写入 models.yml，明文保存；适合本机测试",
				icon: "key",
			},
			{
				value: "env",
				label: "环境变量",
				description: "只写入 $变量名，运行时从环境读取，不落明文",
				icon: "terminal",
			},
			{
				value: "shell",
				label: "命令读取",
				description: "写入 !命令，运行时执行并用 stdout 作为 Key",
				icon: "terminal",
			},
			{
				value: "none",
				label: "无密钥",
				description: "本地或免鉴权端点；写入占位符以便 provider 正常加载",
				icon: "x-circle",
			},
		],
		{ initialIndex: current ? Math.max(0, modes.indexOf(current)) : 0 },
	);
	if (isBack(picked)) return BACK;
	return picked as ApiKeyMode;
}

async function promptApiKeyValue(
	ctx: CommandContext,
	mode: Exclude<ApiKeyMode, "none">,
	current?: string,
): Promise<string | BackSignal> {
	const title =
		mode === "env"
			? "环境变量名"
			: mode === "shell"
				? "获取 Key 的命令"
				: "API Key";
	const placeholder =
		mode === "env"
			? current
				? `当前：${current}；留空保持不变`
				: "例如 OPENAI_API_KEY 或 RELAY_KEY"
			: mode === "shell"
				? current
					? `当前：${current}；留空保持不变`
					: "例如 op read op://dev/relay/api-key"
				: current
					? "已设置；留空保持不变"
					: "粘贴 Key；仅保存在本机 models.yml";

	while (true) {
		const value = await inputWithBack(ctx, title, placeholder, mode === "literal" ? { secret: true } : undefined);
		if (isBack(value)) return BACK;
		let trimmed = value.trim();
		if (!trimmed && current) return current;
		if (mode === "env") trimmed = trimmed.replace(/^\$/, "");
		if (mode === "shell") trimmed = trimmed.replace(/^!/, "");
		if (!trimmed) {
			ctx.ui.notify("该值不能为空；按 Esc 返回上一步。", "warning");
			continue;
		}
		return trimmed;
	}
}

function reasoningLabel(level: ReasoningCeiling): string {
	if (level === "off") return "关闭推理";
	if (level === "xhigh") return "xhigh · 最高（仅模型支持时）";
	return `${level} · 最高到 ${level}`;
}

// Prompts for a reasoning ceiling. Returns null if cancelled.
async function promptReasoning(ctx: CommandContext, current?: ReasoningCeiling): Promise<ReasoningCeiling | null> {
	const items: SelectItem[] = REASONING_LEVELS.map((level) => ({
		value: level,
		label: reasoningLabel(level),
		icon: level === "off" ? "x-circle" : "sparkle",
	}));
	const initialIndex = current ? REASONING_LEVELS.indexOf(current) : 0;
	const choice = await selectOne(ctx, "思考强度", items, { initialIndex: Math.max(0, initialIndex) });
	return (choice as ReasoningCeiling | null) ?? null;
}

// When a model is capped at xhigh, some providers name that level differently
// (e.g. "max"). Offer an optional override for the provider-facing string.
async function promptXhighProviderString(ctx: CommandContext, current?: string): Promise<string | undefined> {
	const value = await ctx.ui.input(
		"xhigh 在请求里的取值（留空 = xhigh）",
		current && current !== "xhigh" ? `当前：${current}` : '例如 max；留空则发送 "xhigh"',
	);
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed || undefined;
}

async function promptVision(ctx: CommandContext, current?: boolean): Promise<boolean | null> {
	const choice = await selectOne(
		ctx,
		"图片输入（视觉）",
		[
			{ value: "yes", label: "开启 · 文本 + 图片", description: "写入 input: [text, image]", icon: "eye" },
			{ value: "no", label: "关闭 · 仅文本", description: "写入 input: [text]", icon: "eye-off" },
		],
		{ initialIndex: current === false ? 1 : 0 },
	);
	if (!choice) return null;
	return choice === "yes";
}

// Prompts for a context window size in tokens. Returns:
//   number  -> set/replace contextWindow
//   0       -> clear contextWindow (user typed 0)
//   null    -> cancelled, leave unchanged
async function promptContextWindow(ctx: CommandContext, current?: number): Promise<number | null> {
	const value = await ctx.ui.input(
		"上下文窗口（tokens）",
		current ? `当前 ${current}；留空 = 不变，0 = 清除` : "例如 128000；留空 = 不设置",
	);
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const parsed = Number.parseInt(trimmed.replace(/[_,]/g, ""), 10);
	if (!Number.isFinite(parsed) || parsed < 0) {
		ctx.ui.notify("请输入整数 token 数（0 表示清除）。", "warning");
		return null;
	}
	return parsed;
}

// Prompts for max output tokens. Same return contract as promptContextWindow:
// number to set, 0 to clear, null to leave unchanged.
async function promptMaxTokens(ctx: CommandContext, current?: number): Promise<number | null> {
	const value = await ctx.ui.input(
		"最大输出 tokens",
		current ? `当前 ${current}；留空 = 不变，0 = 清除` : "例如 8192；留空 = 不设置",
	);
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const parsed = Number.parseInt(trimmed.replace(/[_,]/g, ""), 10);
	if (!Number.isFinite(parsed) || parsed < 0) {
		ctx.ui.notify("请输入整数 token 数（0 表示清除）。", "warning");
		return null;
	}
	return parsed;
}

// Read the reasoning ceiling + vision flags already stored on a model entry,
// mirroring pi's getSupportedThinkingLevels so edit defaults match reality.
function readModelOptions(model: any): ModelOptions {
	const vision = Array.isArray(model?.input) ? model.input.includes("image") : true;
	const contextWindow = typeof model?.contextWindow === "number" ? model.contextWindow : undefined;
	if (!model || model.reasoning !== true) return { reasoning: "off", vision, contextWindow };

	const map = model.thinkingLevelMap;
	let ceiling: ReasoningCeiling = "high";
	if (map && typeof map === "object") {
		if (map.xhigh !== undefined && map.xhigh !== null) {
			ceiling = "xhigh";
		} else {
			for (let i = REASONING_LEVELS.length - 1; i >= 1; i--) {
				const level = REASONING_LEVELS[i];
				if (level === "xhigh") continue;
				if (map[level] === null) continue;
				ceiling = level;
				break;
			}
		}
	}
	return { reasoning: ceiling, vision, contextWindow };
}

function readXhighProviderString(model: any): string | undefined {
	const v = model?.thinkingLevelMap?.xhigh;
	return typeof v === "string" ? v : undefined;
}

async function promptModelIdsOneByOne(
	ctx: CommandContext,
	style: ProviderStyle,
	options?: { allowBack?: boolean; initial?: string[] },
): Promise<string[] | BackSignal | null> {
	const modelIds = [...(options?.initial ?? [])];
	const allowBack = options?.allowBack === true;
	const firstPlaceholder =
		style === "anthropic"
			? "例如 claude-sonnet-4-5；留空结束"
			: style === "ollama"
				? "例如 llama3.1:8b 或 qwen2.5-coder:7b；留空结束"
				: "例如 gpt-4o-mini 或 qwen/qwen3-coder；留空结束";
	const nextPlaceholder =
		style === "anthropic"
			? "继续输入 Anthropic 风格模型 ID；留空结束"
			: style === "ollama"
				? "继续输入 Ollama 模型 ID；留空结束"
				: "继续输入 OpenAI 风格模型 ID；留空结束";
	const backHint = allowBack ? "；Esc 回退" : "";

	while (true) {
		const value = await ctx.ui.input(
			modelIds.length === 0 ? `模型 ID${backHint}` : `继续添加模型 ID${backHint}`,
			modelIds.length === 0 ? `${firstPlaceholder}${backHint}` : `${nextPlaceholder}${backHint}`,
		);
		if (value === undefined) {
			if (!allowBack) return null;
			if (modelIds.length > 0) {
				const removed = modelIds.pop();
				ctx.ui.notify(`已移除上一个模型：${removed}；再按 Esc 返回上一步。`, "info");
				continue;
			}
			return BACK;
		}
		const trimmed = value.trim();
		if (!trimmed) {
			if (modelIds.length === 0) {
				ctx.ui.notify(
					allowBack ? "至少添加一个模型；按 Esc 返回上一步。" : "至少添加一个模型。",
					"warning",
				);
				continue;
			}
			return modelIds;
		}
		if (modelIds.includes(trimmed)) {
			ctx.ui.notify(`模型已添加：${trimmed}`, "warning");
			continue;
		}
		modelIds.push(trimmed);
	}
}

// Apply a reasoning ceiling to an entry in place, preserving other fields.
// Mirrors pi's getSupportedThinkingLevels: off/minimal/low/medium/high are on
// by default when reasoning is true; xhigh is available ONLY if explicitly
// mapped; any level set to null is removed. So we only need a map to (a) unlock
// xhigh, or (b) cap below high by nulling the higher levels.
function applyReasoning(entry: any, ceiling: ReasoningCeiling, providerStringOverride?: string) {
	if (ceiling === "off") {
		delete entry.reasoning;
		delete entry.thinkingLevelMap;
		return;
	}
	entry.reasoning = true;
	const ceilingIndex = REASONING_LEVELS.indexOf(ceiling);
	const map: Record<string, string | null> = {};
	for (const level of REASONING_LEVELS) {
		if (level === "off") continue;
		const index = REASONING_LEVELS.indexOf(level);
		if (level === "xhigh") {
			if (ceilingIndex >= index) map.xhigh = providerStringOverride?.trim() || "xhigh";
		} else if (index > ceilingIndex) {
			map[level] = null;
		}
	}
	if (Object.keys(map).length > 0) entry.thinkingLevelMap = map;
	else delete entry.thinkingLevelMap;
}

function buildModelEntry(id: string, opts: ModelOptions, providerStringOverride?: string): any {
	const entry: any = {
		id,
		// Default to text+image so pi forwards images upstream. Without this,
		// custom models default to text-only and images are silently dropped.
		input: opts.vision ? ["text", "image"] : ["text"],
	};

	if (typeof opts.contextWindow === "number" && opts.contextWindow > 0) {
		entry.contextWindow = opts.contextWindow;
	}

	applyReasoning(entry, opts.reasoning, providerStringOverride);
	return entry;
}

function buildProviderConfig(
	style: ProviderStyle,
	api: ProviderApi,
	baseUrl: string,
	apiKey: { mode: ApiKeyMode; value?: string },
	modelIds: string[],
	opts: ModelOptions,
	providerStringOverride?: string,
) {
	const serializedApiKey = serializeApiKey(apiKey.mode, apiKey.value, style);
	const config: any = {
		baseUrl,
		api,
		...(serializedApiKey ? { apiKey: serializedApiKey } : {}),
		models: modelIds.map((id) => buildModelEntry(id, opts, providerStringOverride)),
	};

	if (style === "ollama") {
		if (!config.apiKey) config.apiKey = "ollama";
		config.compat = {
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
		};
	}

	return config;
}

function describeProvider(providerId: string, provider: any): string {
	const modelCount = Array.isArray(provider?.models) ? provider.models.length : 0;
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl : "（未设置 baseUrl）";
	const api = typeof provider?.api === "string" ? provider.api : "（未设置 api）";
	return `${providerId}\n协议：${api}\n模型：${modelCount} 个\n地址：${endpoint}`;
}

function describeProviderInline(providerId: string, provider: any): { label: string; suffix: string; searchText: string } {
	const modelCount = Array.isArray(provider?.models) ? provider.models.length : 0;
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl : "（未设置 baseUrl）";
	const api = typeof provider?.api === "string" ? provider.api : "（未设置 api）";
	const suffix = `${api} · ${modelCount} 个模型 · ${endpoint}`;
	return {
		label: providerId,
		suffix,
		searchText: `${providerId} ${api} ${endpoint} ${modelCount}`,
	};
}

function providerModelItems(provider: any): SelectItem[] {
	const models = Array.isArray(provider?.models) ? provider.models : [];
	return models
		.map((model: any) => {
			const id = typeof model === "string" ? model.trim() : typeof model?.id === "string" ? model.id.trim() : "";
			if (!id) return null;

			const details: string[] = [];
			if (model && typeof model === "object") {
				if (model.reasoning === true) {
					const opts = readModelOptions(model);
					details.push(`思考:${opts.reasoning}`);
				}
				if (Array.isArray(model.input) && model.input.includes("image")) details.push("视觉");
				if (typeof model.contextWindow === "number") details.push(`上下文 ${model.contextWindow}`);
				if (typeof model.maxTokens === "number") details.push(`输出 ${model.maxTokens}`);
			}

			return {
				value: id,
				label: id,
				icon: "sparkle",
				suffix: details.length > 0 ? ` • ${details.join(" • ")}` : "",
				searchText: `${id} ${details.join(" ")}`,
			};
		})
		.filter((item): item is SelectItem => item !== null);
}

function normalizeStoredEndpoint(provider: any): string {
	const endpoint = typeof provider?.baseUrl === "string" ? provider.baseUrl.trim() : "";
	if (!endpoint) return "";
	const api: ProviderApi = provider?.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
	try {
		return normalizeEndpoint(endpoint, api);
	} catch {
		return endpoint.replace(/\/+$/, "");
	}
}

function findProvidersByEndpoint(config: ModelsConfig, endpoint: string): string[] {
	return Object.entries(config.providers ?? {})
		.filter(([, provider]) => normalizeStoredEndpoint(provider) === endpoint)
		.map(([providerId]) => providerId)
		.sort((a, b) => a.localeCompare(b));
}

async function editProviderFlow(ctx: CommandContext) {
	let cursor = 0;

	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		config.providers ||= {};
		const providerIds = Object.keys(config.providers).sort((a, b) => a.localeCompare(b));
		if (providerIds.length === 0) {
			ctx.ui.notify(`${MODELS_JSON_PATH} 中还没有任何渠道。`, "warning");
			return;
		}

		const editItems: SelectItem[] = providerIds.map((providerId) => {
			const inline = describeProviderInline(providerId, config.providers?.[providerId]);
			return {
				value: providerId,
				label: inline.label,
				icon: "server",
				suffix: inline.suffix,
				searchText: inline.searchText,
			};
		});
		editItems.push({
			value: BACK_VALUE,
			label: "← 返回主菜单",
			description: "回到主菜单；Esc 同样返回",
			icon: "back",
		});
		const choice = await selectOne(ctx, "选择要编辑的渠道", editItems, {
			initialIndex: Math.min(cursor, providerIds.length - 1),
			helpText: "↑↓ 选择 · 回车确认 · Esc 返回主菜单",
		});
		if (!choice || choice === BACK_VALUE) return;

		cursor = providerIds.indexOf(choice);
		await editSingleProvider(ctx, choice);
	}
}

// Per-provider action menu. Returns when the user backs out to the provider list.
async function editSingleProvider(ctx: CommandContext, providerId: string) {
	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		const provider = config.providers?.[providerId];
		if (!provider) {
			ctx.ui.notify(`渠道「${providerId}」已不存在。`, "warning");
			return;
		}

		const modelCount = Array.isArray(provider.models) ? provider.models.length : 0;
		const action = await selectOne(ctx, `编辑渠道：${providerId}`, [
			{
				value: "probe",
				label: "重新探测新模型",
				description: "再次请求 /models，只添加尚未配置的模型",
				icon: "repeat",
			},
			{
				value: "context",
				label: "批量设置上下文窗口",
				description: `给全部 ${modelCount} 个模型写入同一个 contextWindow`,
				icon: "layers",
			},
			{
				value: "models",
				label: "逐个编辑模型",
				description: `${modelCount} 个模型：思考强度、视觉、上下文、输出上限、请求头、删除`,
				icon: "list",
			},
			{
				value: "add",
				label: "手动添加模型",
				description: "逐个输入要添加的模型 ID",
				icon: "plus",
			},
			{
				value: "rename",
				label: "重命名渠道",
				description: "修改 models.yml 中的 provider 名称",
				icon: "pen",
			},
			{ value: "back", label: "← 返回渠道列表", description: "回到渠道列表", icon: "back" },
		]);
		if (!action || action === "back") return;

		if (action === "models") {
			await editProviderModels(ctx, providerId);
		} else if (action === "probe") {
			await reprobeProvider(ctx, providerId);
		} else if (action === "context") {
			await setProviderContextWindow(ctx, providerId);
		} else if (action === "add") {
			await addModelsToProvider(ctx, providerId);
		} else if (action === "rename") {
			// Reassign so the menu keeps editing the same provider under its new name.
			const renamed = await renameProvider(ctx, providerId);
			if (renamed) providerId = renamed;
		}
	}
}

// Rename a provider's key in the models config, preserving its config and original
// position in the file. Returns the new id on success, or null if cancelled,
// unchanged, or rejected. Only touches the models config — a currently-selected model
// pinned to the old provider id must be reselected via /model afterwards.
async function renameProvider(ctx: CommandContext, providerId: string): Promise<string | null> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}
	config.providers ||= {};
	if (!config.providers[providerId]) {
		ctx.ui.notify(`渠道「${providerId}」已不存在。`, "warning");
		return null;
	}

	const input = await ctx.ui.input("重命名渠道", `当前：${providerId}`);
	if (input === undefined) return null;
	// Slugify so names stay consistent with the Add flow.
	const newId = slugify(input.trim());
	if (!newId || newId === providerId) return null;

	if (config.providers[newId]) {
		ctx.ui.notify(`渠道「${newId}」已存在，请换一个名字。`, "warning");
		return null;
	}

	if (BUILTIN_PROVIDER_IDS.has(newId)) {
		const ok = await ctx.ui.confirm(
			"覆盖内置渠道？",
			`「${newId}」与内置 provider ID 同名。保存后会覆盖当前 models.yml 中的该渠道。继续？`,
		);
		if (!ok) return null;
	}

	// Rebuild key-by-key so the renamed entry keeps its position rather than
	// jumping to the bottom (a naive delete + reassign would reorder it).
	const rebuilt: Record<string, any> = {};
	for (const [key, value] of Object.entries(config.providers)) {
		rebuilt[key === providerId ? newId : key] = value;
	}
	config.providers = rebuilt;

	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`写入 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return null;
	}

	ctx.ui.notify(`已重命名：${providerId} → ${newId}`, "info");
	return newId;
}

// Apply a single contextWindow value to every model in the provider, preserving
// each model's reasoning/vision config. A value of 0 clears it from all models.
async function setProviderContextWindow(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const models = Array.isArray(provider?.models) ? provider.models : [];
	if (models.length === 0) {
		ctx.ui.notify(`渠道「${providerId}」还没有模型。`, "warning");
		return;
	}

	// Prefill with the shared value if every model already agrees, else blank.
	const windows = models.map((m: any) => (typeof m?.contextWindow === "number" ? m.contextWindow : undefined));
	const shared = windows.every((w: number | undefined) => w === windows[0]) ? windows[0] : undefined;

	const result = await promptContextWindow(ctx, shared);
	if (result === null) return;

	const saved = await mutateProvider(ctx, providerId, (p) => {
		const list = Array.isArray(p.models) ? p.models : [];
		for (const m of list) {
			const opts = readModelOptions(m);
			opts.contextWindow = result === 0 ? undefined : result;
			const rebuilt = buildModelEntry(modelIdOf(m), opts, readXhighProviderString(m));
			Object.assign(m, rebuilt);
			if (result === 0) delete m.contextWindow;
		}
		return true;
	});
	if (saved) {
		ctx.ui.notify(
			result === 0
				? `已清除全部 ${models.length} 个模型的上下文窗口。`
				: `已把全部 ${models.length} 个模型的上下文窗口设为 ${result}。`,
			"info",
		);
	}
}

// Load config, hand the provider to a mutator, and save if it returns true.
async function mutateProvider(
	ctx: CommandContext,
	providerId: string,
	mutate: (provider: any) => boolean | Promise<boolean>,
): Promise<boolean> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	const provider = config.providers?.[providerId];
	if (!provider) {
		ctx.ui.notify(`渠道「${providerId}」已不存在。`, "warning");
		return false;
	}

	const changed = await mutate(provider);
	if (!changed) return false;

	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`写入 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	return true;
}

// Pick a model, then a field to edit. Each edit mutates one field in place so
// other fields (headers, overrides, cost) are preserved.
async function editProviderModels(ctx: CommandContext, providerId: string) {
	let cursor = 0;
	while (true) {
		let provider: any;
		try {
			provider = loadModelsConfig().providers?.[providerId];
		} catch (error) {
			ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		const modelItems = providerModelItems(provider);
		if (modelItems.length === 0) {
			ctx.ui.notify(`渠道「${providerId}」还没有模型。`, "warning");
			return;
		}

		const selectableModels = modelItems.length;
		modelItems.push({
			value: BACK_VALUE,
			label: "← 返回渠道菜单",
			description: "回到渠道操作菜单；Esc 同样返回",
			icon: "back",
		});
		const choice = await selectOne(ctx, `选择模型 · ${providerId}`, modelItems, {
			initialIndex: Math.min(cursor, selectableModels - 1),
			helpText: "↑↓ 选择 · 回车确认 · Esc 返回渠道菜单",
		});
		if (!choice || choice === BACK_VALUE) return;
		cursor = modelItems.findIndex((item) => item.value === choice);
		if (cursor < 0) return;

		const deleted = await editSingleModel(ctx, providerId, choice);
		if (deleted) cursor = Math.max(0, cursor - 1);
	}
}

// Field-picker for one model. Returns true if the model was deleted (so the
// caller can adjust its cursor).
async function editSingleModel(ctx: CommandContext, providerId: string, modelId: string): Promise<boolean> {
	while (true) {
		let model: any;
		try {
			model = findModel(loadModelsConfig().providers?.[providerId], modelId);
		} catch (error) {
			ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
		if (!model) {
			ctx.ui.notify(`模型「${modelId}」已不存在。`, "warning");
			return false;
		}

		const opts = readModelOptions(model);
		const ctxWin = typeof model.contextWindow === "number" ? model.contextWindow : "未设置";
		const maxTok = typeof model.maxTokens === "number" ? model.maxTokens : "未设置";
		const hasHeaders = model.headers && Object.keys(model.headers).length > 0;
		const override = model.baseUrl || model.api ? "已设置" : "未设置";

		const field = await selectOne(ctx, `编辑模型：${modelId}`, [
			{
				value: "reasoning",
				label: "思考强度",
				suffix: ` • ${opts.reasoning}`,
				description: "设置推理上限（off → xhigh）",
				icon: "sparkle",
			},
			{
				value: "vision",
				label: "视觉输入",
				suffix: ` • ${opts.vision ? "开" : "关"}`,
				description: "文本 + 图片，或仅文本",
				icon: "eye",
			},
			{
				value: "context",
				label: "上下文窗口",
				suffix: ` • ${ctxWin}`,
				description: "该模型可接收的最大 token 数",
				icon: "layers",
			},
			{
				value: "maxtokens",
				label: "最大输出 tokens",
				suffix: ` • ${maxTok}`,
				description: "该模型单次最多生成多少 token",
				icon: "hash",
			},
			{
				value: "override",
				label: "请求头 / 端点覆盖",
				suffix: ` • ${hasHeaders ? "有请求头" : override}`,
				description: "单模型的 HTTP headers、api 与 baseUrl 覆盖",
				icon: "code",
			},
			{ value: "delete", label: "删除此模型", description: "从渠道中移除该模型", icon: "trash" },
			{ value: "back", label: "← 返回模型列表", description: "回到模型列表", icon: "back" },
		]);
		if (!field || field === "back") return false;

		if (field === "reasoning") {
			const reasoning = await promptReasoning(ctx, opts.reasoning);
			if (reasoning === null) continue;
			let xhigh: string | undefined;
			if (reasoning === "xhigh") xhigh = await promptXhighProviderString(ctx, readXhighProviderString(model));
			await mutateModel(ctx, providerId, modelId, (m) => applyReasoning(m, reasoning, xhigh));
		} else if (field === "vision") {
			const vision = await promptVision(ctx, opts.vision);
			if (vision === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { m.input = vision ? ["text", "image"] : ["text"]; });
		} else if (field === "context") {
			const result = await promptContextWindow(ctx, typeof model.contextWindow === "number" ? model.contextWindow : undefined);
			if (result === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { if (result === 0) delete m.contextWindow; else m.contextWindow = result; });
		} else if (field === "maxtokens") {
			const result = await promptMaxTokens(ctx, typeof model.maxTokens === "number" ? model.maxTokens : undefined);
			if (result === null) continue;
			await mutateModel(ctx, providerId, modelId, (m) => { if (result === 0) delete m.maxTokens; else m.maxTokens = result; });
		} else if (field === "override") {
			await editModelOverride(ctx, providerId, modelId);
		} else if (field === "delete") {
			const ok = await ctx.ui.confirm("删除模型？", `从渠道「${providerId}」中移除「${modelId}」？`);
			if (!ok) continue;
			const saved = await mutateProvider(ctx, providerId, (p) => {
				const models = Array.isArray(p.models) ? p.models : [];
				const index = models.findIndex((m: any) => modelIdOf(m) === modelId);
				if (index === -1) return false;
				models.splice(index, 1);
				return true;
			});
			if (saved) ctx.ui.notify(`已删除模型「${modelId}」。`, "info");
			return true;
		}
	}
}

// Mutate a single model entry in place and save.
async function mutateModel(ctx: CommandContext, providerId: string, modelId: string, mutate: (model: any) => void): Promise<boolean> {
	return mutateProvider(ctx, providerId, (p) => {
		const models = Array.isArray(p.models) ? p.models : [];
		const index = models.findIndex((m: any) => modelIdOf(m) === modelId);
		if (index === -1) return false;
		// Strings become objects so per-field knobs have somewhere to live.
		if (typeof models[index] === "string") models[index] = { id: modelId, input: ["text", "image"] };
		mutate(models[index]);
		return true;
	}).then((saved) => {
		if (saved) ctx.ui.notify(`已更新模型「${modelId}」。`, "info");
		return saved;
	});
}

// Edit per-model HTTP headers and api/baseUrl endpoint override.
async function editModelOverride(ctx: CommandContext, providerId: string, modelId: string) {
	let model: any;
	try {
		model = findModel(loadModelsConfig().providers?.[providerId], modelId);
	} catch {
		model = undefined;
	}
	const currentBase = typeof model?.baseUrl === "string" ? model.baseUrl : "";
	const currentHeaders = model?.headers && typeof model.headers === "object" ? JSON.stringify(model.headers) : "";

	let base = currentBase;
	while (true) {
		const baseInput = await inputWithBack(
			ctx,
			"baseUrl 覆盖（留空 = 保持不变，输入 - 清除；Esc 返回上一步）",
			base || "例如 https://api.example.com/v1",
		);
		if (isBack(baseInput)) return;
		if (baseInput.trim()) base = baseInput.trim();

		while (true) {
			const headersInput = await inputWithBack(
				ctx,
				"请求头 JSON（留空 = 保持不变，输入 - 清除；Esc 返回上一步）",
				currentHeaders || '例如 {"x-api-version":"2024-01"}',
			);
			if (isBack(headersInput)) break;

			let parsedHeaders: Record<string, string> | null | undefined;
			const trimmedHeaders = headersInput.trim();
			if (trimmedHeaders === "-") parsedHeaders = null;
			else if (trimmedHeaders) {
				try {
					const obj = JSON.parse(trimmedHeaders);
					if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("not an object");
					parsedHeaders = obj;
				} catch (error) {
					ctx.ui.notify(`请求头 JSON 无效：${error instanceof Error ? error.message : String(error)}`, "error");
					continue;
				}
			}

			await mutateModel(ctx, providerId, modelId, (m) => {
				const trimmedBase = base.trim();
				if (trimmedBase === "-") delete m.baseUrl;
				else if (trimmedBase) m.baseUrl = trimmedBase;
				if (parsedHeaders === null) delete m.headers;
				else if (parsedHeaders) m.headers = parsedHeaders;
			});
			return;
		}
	}
}

function modelIdOf(model: any): string {
	return typeof model === "string" ? model.trim() : typeof model?.id === "string" ? model.id.trim() : "";
}

function findModel(provider: any, id: string): any {
	const models = Array.isArray(provider?.models) ? provider.models : [];
	return models.find((m: any) => modelIdOf(m) === id);
}

// Resolve a stored provider's apiKey reference back into mode+value so we can
// reuse it for probing. Anything other than $VAR or !cmd is treated as literal.
function apiKeyFromProvider(provider: any): { mode: ApiKeyMode; value?: string } {
	const raw = typeof provider?.apiKey === "string" ? provider.apiKey : "";
	if (!raw || raw === "dummy" || raw === "ollama") return { mode: "none" };
	if (raw.startsWith("!")) return { mode: "shell", value: raw.slice(1) };
	if (raw.startsWith("$")) return { mode: "env", value: raw.slice(1) };
	return { mode: "literal", value: raw };
}

async function addModelEntriesToProvider(ctx: CommandContext, providerId: string, ids: string[]) {
	const existing = new Set<string>();
	try {
		const provider = loadModelsConfig().providers?.[providerId];
		for (const m of Array.isArray(provider?.models) ? provider.models : []) existing.add(modelIdOf(m));
	} catch {
		// fall through; mutateProvider re-reads and reports errors
	}
	const fresh = dedupe(ids).filter((id) => id && !existing.has(id));
	if (fresh.length === 0) {
		ctx.ui.notify("没有可添加的模型：选中的模型都已存在。", "info");
		return;
	}

	// Added models default to reasoning on (xhigh ceiling) + text+image. Tune per
	// model later via Edit provider → Edit a model.
	const saved = await mutateProvider(ctx, providerId, (p) => {
		const models = Array.isArray(p.models) ? p.models : [];
		for (const id of fresh) models.push(buildModelEntry(id, { reasoning: "xhigh", vision: true }));
		p.models = models;
		return true;
	});
	if (saved) ctx.ui.notify(`已向「${providerId}」添加 ${fresh.length} 个模型。`, "info");
}

async function reprobeProvider(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	if (provider?.api === "anthropic-messages") {
		ctx.ui.notify("Anthropic 风格端点不提供 /models，请用「手动添加模型」。", "warning");
		return;
	}
	const baseUrl = typeof provider?.baseUrl === "string" ? provider.baseUrl : "";
	if (!baseUrl) {
		ctx.ui.notify(`渠道「${providerId}」没有 baseUrl，无法探测。`, "error");
		return;
	}

	const apiKey = apiKeyFromProvider(provider);
	let probed: ProbeItem[];
	try {
		ctx.ui.notify(`正在探测 ${buildProbeUrl(baseUrl)} …`, "info");
		probed = await probeOpenAIModels(baseUrl, apiKey.mode, apiKey.value);
	} catch (error) {
		ctx.ui.notify(`探测失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}

	const existing = new Set((Array.isArray(provider.models) ? provider.models : []).map(modelIdOf));
	const novel = probed.filter((item) => !existing.has(item.value));
	if (novel.length === 0) {
		ctx.ui.notify("没有新模型：端点返回的模型都已配置。", "info");
		return;
	}

	const picked = await pickMany(ctx, `选择要添加的模型 · ${providerId}`, novel);
	if (!picked || picked.length === 0) return;
	await addModelEntriesToProvider(ctx, providerId, picked);
}

async function addModelsToProvider(ctx: CommandContext, providerId: string) {
	let provider: any;
	try {
		provider = loadModelsConfig().providers?.[providerId];
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const style: ProviderStyle =
		provider?.api === "anthropic-messages" ? "anthropic" : provider?.compat ? "ollama" : "openai";
	const ids = await promptModelIdsOneByOne(ctx, style, { allowBack: true });
	if (!ids || isBack(ids) || ids.length === 0) return;
	await addModelEntriesToProvider(ctx, providerId, ids);
}

async function deleteProviderFlow(ctx: CommandContext) {
	let cursor = 0;
	let deletedAny = false;

	while (true) {
		let config: ModelsConfig;
		try {
			config = loadModelsConfig();
		} catch (error) {
			ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		config.providers ||= {};
		const providerIds = Object.keys(config.providers).sort((a, b) => a.localeCompare(b));
		if (providerIds.length === 0) {
			ctx.ui.notify(
				deletedAny ? `${MODELS_JSON_PATH} 中已没有渠道。` : `${MODELS_JSON_PATH} 中还没有任何渠道。`,
				deletedAny ? "info" : "warning",
			);
			return;
		}

		const deleteItems: SelectItem[] = providerIds.map((providerId) => {
			const inline = describeProviderInline(providerId, config.providers?.[providerId]);
			return {
				value: providerId,
				label: inline.label,
				icon: "server",
				suffix: inline.suffix,
				searchText: inline.searchText,
			};
		});
		deleteItems.push({
			value: BACK_VALUE,
			label: "← 返回主菜单",
			description: "回到主菜单；Esc 同样返回",
			icon: "back",
		});
		const choice = await selectOne(ctx, "选择要删除的渠道", deleteItems, {
			initialIndex: Math.min(cursor, providerIds.length - 1),
			helpText: "↑↓ 选择 · 回车确认 · Esc 返回主菜单",
		});
		if (!choice || choice === BACK_VALUE) return;

		const provider = config.providers[choice];
		const confirmed = await ctx.ui.confirm(
			"删除渠道？",
			`${describeProvider(choice, provider)}\n\n取消/按 Esc 返回渠道列表。`,
		);
		const selectedIndex = providerIds.indexOf(choice);
		cursor = selectedIndex;
		if (!confirmed) continue;

		cursor = selectedIndex + 1;
		delete config.providers[choice];

		try {
			saveModelsConfig(config);
		} catch (error) {
			ctx.ui.notify(`写入 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}

		deletedAny = true;
		ctx.ui.notify(`已从 ${MODELS_JSON_PATH} 删除渠道「${choice}」。`, "info");
	}
}

async function promptProviderStyle(
	ctx: CommandContext,
): Promise<{ style: ProviderStyle; api: ProviderApi } | BackSignal> {
	const providerStyleLabel = await selectWithBack(
		ctx,
		"渠道协议",
		[
			{
				value: "openai",
				label: "OpenAI 兼容",
				description: "Chat Completions：/v1/chat/completions；最常见的中转协议",
				icon: "provider-openai",
			},
			{
				value: "anthropic",
				label: "Anthropic 兼容",
				description: "Messages：/v1/messages；Claude 系中转",
				icon: "provider-anthropic",
			},
			{
				value: "ollama",
				label: "Ollama 兼容",
				description: "本地 Ollama 或同类服务，通常无需鉴权",
				icon: "provider-ollama",
			},
		],
		{
			backLabel: "← 返回主菜单",
			backDescription: "退出添加渠道，回到主菜单",
		},
	);
	if (isBack(providerStyleLabel)) return BACK;

	const style: ProviderStyle =
		providerStyleLabel === "anthropic"
			? "anthropic"
			: providerStyleLabel === "ollama"
				? "ollama"
				: "openai";
	const api: ProviderApi = style === "anthropic" ? "anthropic-messages" : "openai-completions";
	return { style, api };
}

async function promptEndpoint(
	ctx: CommandContext,
	style: ProviderStyle,
	api: ProviderApi,
	currentRaw?: string,
): Promise<{ normalized: string; raw: string } | BackSignal> {
	const placeholderBase =
		style === "anthropic"
			? "例如 https://api.anthropic-proxy.com/v1"
			: style === "ollama"
				? "例如 http://localhost:11434/v1"
				: "例如 https://api.example.com/v1 或 http://localhost:11434/v1";
	const placeholder = currentRaw
		? `当前：${currentRaw}；留空保持不变`
		: `${placeholderBase}；Esc 返回上一步`;

	while (true) {
		const endpointInput = await inputWithBack(ctx, "接口地址（base URL）", placeholder);
		if (isBack(endpointInput)) return BACK;
		const raw = endpointInput.trim() || currentRaw?.trim() || "";
		if (!raw) {
			ctx.ui.notify("必须填写接口地址；按 Esc 返回上一步。", "error");
			continue;
		}

		try {
			return { normalized: normalizeEndpoint(raw, api), raw };
		} catch (error) {
			ctx.ui.notify(`接口地址无效：${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}
}

async function confirmEndpointReuse(
	ctx: CommandContext,
	normalizedEndpoint: string,
): Promise<boolean | BackSignal> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return BACK;
	}

	const providersWithSameEndpoint = findProvidersByEndpoint(config, normalizedEndpoint);
	if (providersWithSameEndpoint.length === 0) return true;

	const ok = await ctx.ui.confirm(
		"该接口地址已存在",
		`以下渠道已经使用这个地址：\n${providersWithSameEndpoint.map((id) => `- ${id}`).join("\n")}\n\n仍要再添加一个同地址的渠道吗？\n\n取消/按 Esc 返回上一步。`,
	);
	return ok ? true : BACK;
}

async function promptProviderId(
	ctx: CommandContext,
	normalizedEndpoint: string,
	currentId?: string,
): Promise<string | BackSignal> {
	let existingIds = new Set<string>();
	try {
		existingIds = new Set(Object.keys(loadModelsConfig().providers ?? {}));
	} catch {
		// If config can't be read, persistProvider surfaces the error later.
	}

	const providerIdSuggestion = suggestProviderId(normalizedEndpoint);
	const suggestionTaken = existingIds.has(providerIdSuggestion);
	const title = currentId
		? "渠道 ID（留空保持不变）"
		: suggestionTaken
			? "渠道 ID（必须唯一）"
			: `渠道 ID（留空 = ${providerIdSuggestion}）`;
	const placeholder = currentId
		? `当前：${currentId}；Esc 返回上一步`
		: "例如 custom-example-com；Esc 返回上一步";

	while (true) {
		const providerNameInput = await inputWithBack(ctx, title, placeholder);
		if (isBack(providerNameInput)) return BACK;
		const providerId = slugify(providerNameInput.trim() || currentId || providerIdSuggestion);
		if (!providerId) {
			ctx.ui.notify("必须填写渠道 ID；按 Esc 返回上一步。", "error");
			continue;
		}

		// Provider names must be unique — never silently overwrite an existing one.
		if (existingIds.has(providerId)) {
			ctx.ui.notify(`渠道「${providerId}」已存在，请换一个 ID。`, "warning");
			continue;
		}

		if (BUILTIN_PROVIDER_IDS.has(providerId)) {
			const ok = await ctx.ui.confirm(
				"覆盖内置渠道？",
				`「${providerId}」与内置 provider ID 同名。保存后会覆盖当前 models.yml 中的该渠道。继续？\n\n取消/按 Esc 返回输入渠道 ID。`,
			);
			if (!ok) continue;
		}
		return providerId;
	}
}

async function persistProvider(ctx: CommandContext, providerId: string, providerConfig: any): Promise<boolean> {
	let config: ModelsConfig;
	try {
		config = loadModelsConfig();
	} catch (error) {
		ctx.ui.notify(`读取 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}

	config.providers ||= {};
	if (config.providers[providerId]) {
		// Names are validated unique at prompt time; this only triggers if the
		// config changed underneath us. Refuse rather than overwrite.
		ctx.ui.notify(`渠道「${providerId}」已存在，未执行覆盖。`, "error");
		return false;
	}

	config.providers[providerId] = providerConfig;
	try {
		saveModelsConfig(config);
	} catch (error) {
		ctx.ui.notify(`写入 ${MODELS_JSON_PATH} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
		return false;
	}
	return true;
}

type AddFlowState = {
	style?: ProviderStyle;
	api?: ProviderApi;
	endpoint?: { normalized: string; raw: string };
	providerId?: string;
	apiKeyMode?: ApiKeyMode;
	apiKeyValue?: string;
	modelMode?: "probe" | "manual";
	models?: string[];
};

type AddFlowStep =
	| "style"
	| "endpoint"
	| "providerId"
	| "keyMode"
	| "keyValue"
	| "modelMode"
	| "models"
	| "confirm";

async function promptModelMode(
	ctx: CommandContext,
	current?: "probe" | "manual",
): Promise<"probe" | "manual" | BackSignal> {
	const picked = await selectWithBack(
		ctx,
		"模型列表",
		[
			{ value: "probe", label: "自动探测 /models", description: "请求端点并列出可用模型", icon: "search" },
			{ value: "manual", label: "手动输入", description: "逐个输入模型 ID", icon: "pen" },
		],
		{ initialIndex: current === "manual" ? 1 : 0 },
	);
	if (isBack(picked)) return BACK;
	return picked as "probe" | "manual";
}

async function collectManualModelsForAdd(
	ctx: CommandContext,
	state: AddFlowState,
): Promise<string[] | BackSignal> {
	const ids = await promptModelIdsOneByOne(ctx, state.style!, {
		allowBack: true,
		initial: state.models,
	});
	return ids === null ? BACK : ids;
}

async function collectModelsForAdd(
	ctx: CommandContext,
	state: AddFlowState,
): Promise<string[] | BackSignal> {
	if (state.api !== "openai-completions" || state.modelMode === "manual") {
		return collectManualModelsForAdd(ctx, state);
	}

	try {
		ctx.ui.notify(`正在探测 ${buildProbeUrl(state.endpoint!.normalized)} …`, "info");
		const probedModels = await probeOpenAIModels(
			state.endpoint!.normalized,
			state.apiKeyMode ?? "none",
			state.apiKeyValue,
		);
		if (probedModels.length === 0) {
			ctx.ui.notify("探测成功，但端点没有返回模型；改为手动输入。", "warning");
			return collectManualModelsForAdd(ctx, state);
		}
		const picked = await pickMany(ctx, "选择模型", probedModels, {
			initialSelected: state.models,
		});
		return picked ?? BACK;
	} catch (error) {
		const schemeHint = hasExplicitScheme(state.endpoint!.raw) ? "" : "\n\n未提供 http:// 或 https://。";
		ctx.ui.notify(
			`自动探测失败：${error instanceof Error ? error.message : String(error)}。${schemeHint}\n\n改为手动输入。`,
			"warning",
		);
		return collectManualModelsForAdd(ctx, state);
	}
}

async function addProviderFlow(ctx: CommandContext): Promise<"done" | "back"> {
	ctx.ui.notify("向导支持回退：按 Esc 返回上一步；选择菜单底部也有「← 返回上一步」。", "info");
	const state: AddFlowState = {};
	let step: AddFlowStep = "style";

	while (true) {
		if (step === "style") {
			const styleChoice = await promptProviderStyle(ctx);
			if (isBack(styleChoice)) return "back";
			if (state.style && state.style !== styleChoice.style) {
				state.endpoint = undefined;
				state.providerId = undefined;
				state.apiKeyMode = undefined;
				state.apiKeyValue = undefined;
				state.modelMode = undefined;
				state.models = undefined;
			}
			state.style = styleChoice.style;
			state.api = styleChoice.api;
			step = "endpoint";
			continue;
		}

		if (step === "endpoint") {
			const endpoint = await promptEndpoint(ctx, state.style!, state.api!, state.endpoint?.raw);
			if (isBack(endpoint)) {
				step = "style";
				continue;
			}
			state.endpoint = endpoint;
			const reuse = await confirmEndpointReuse(ctx, endpoint.normalized);
			if (isBack(reuse)) {
				step = "endpoint";
				continue;
			}
			step = "providerId";
			continue;
		}

		if (step === "providerId") {
			const providerId = await promptProviderId(ctx, state.endpoint!.normalized, state.providerId);
			if (isBack(providerId)) {
				step = "endpoint";
				continue;
			}
			state.providerId = providerId;
			step = "keyMode";
			continue;
		}

		if (step === "keyMode") {
			const mode = await promptApiKeyMode(ctx, state.apiKeyMode);
			if (isBack(mode)) {
				step = "providerId";
				continue;
			}
			if (mode !== state.apiKeyMode) state.apiKeyValue = undefined;
			state.apiKeyMode = mode;
			if (mode === "none") {
				state.apiKeyValue = undefined;
				ctx.ui.notify(
					state.style === "ollama"
						? '未选择密钥：会在 models.yml 中自动写入 "ollama"。'
						: '未选择密钥：会在 models.yml 中自动写入占位符 "dummy"。',
					"info",
				);
				step = "modelMode";
			} else {
				step = "keyValue";
			}
			continue;
		}

		if (step === "keyValue") {
			const mode = state.apiKeyMode;
			if (!mode || mode === "none") {
				step = "keyMode";
				continue;
			}
			const value = await promptApiKeyValue(ctx, mode, state.apiKeyValue);
			if (isBack(value)) {
				step = "keyMode";
				continue;
			}
			state.apiKeyValue = value;
			step = "modelMode";
			continue;
		}

		if (step === "modelMode") {
			if (state.api !== "openai-completions") {
				state.modelMode = "manual";
				step = "models";
				continue;
			}
			const mode = await promptModelMode(ctx, state.modelMode);
			if (isBack(mode)) {
				step = state.apiKeyMode && state.apiKeyMode !== "none" ? "keyValue" : "keyMode";
				continue;
			}
			if (mode !== state.modelMode) state.models = undefined;
			state.modelMode = mode;
			step = "models";
			continue;
		}

		if (step === "models") {
			const models = await collectModelsForAdd(ctx, state);
			if (isBack(models)) {
				step =
					state.api === "openai-completions"
						? "modelMode"
						: state.apiKeyMode && state.apiKeyMode !== "none"
							? "keyValue"
							: "keyMode";
				continue;
			}
			if (models.length === 0) {
				step = state.api === "openai-completions" ? "modelMode" : "keyMode";
				continue;
			}
			state.models = models;
			step = "confirm";
			continue;
		}

		// confirm
		const apiKey = { mode: state.apiKeyMode ?? "none", value: state.apiKeyValue };
		const providerConfig = buildProviderConfig(
			state.style!,
			state.api!,
			state.endpoint!.normalized,
			apiKey,
			dedupe(state.models ?? []),
			// New providers default to text+image, reasoning on (xhigh ceiling). Tune
			// per model later via Edit provider → Edit a model.
			{ reasoning: "xhigh", vision: true },
		);

		const styleLabel =
			state.style === "anthropic" ? "Anthropic 兼容" : state.style === "ollama" ? "Ollama 兼容" : "OpenAI 兼容";
		const keyLabel =
			apiKey.mode === "none"
				? "无密钥（自动占位）"
				: apiKey.mode === "env"
					? `环境变量 $${apiKey.value ?? ""}`
					: apiKey.mode === "shell"
						? "命令读取"
						: "直接保存在 models.yml";
		const uniqueModels = dedupe(state.models ?? []);
		const summary = [
			`渠道 ID：${state.providerId}`,
			`协议：${styleLabel}`,
			`地址：${state.endpoint!.normalized}`,
			`Key：${keyLabel}`,
			`模型：${uniqueModels.length} 个`,
			"",
			`写入：${MODELS_JSON_PATH}`,
			"注意：保存会重写该 YAML 文件，注释可能丢失。",
			"",
			"取消/按 Esc 返回上一步。",
		].join("\n");
		const confirmed = await ctx.ui.confirm("确认保存渠道？", summary);
		if (!confirmed) {
			step = "models";
			continue;
		}
		if (!(await persistProvider(ctx, state.providerId!, providerConfig))) return "done";

		ctx.ui.notify(`已把渠道「${state.providerId}」保存到 ${MODELS_JSON_PATH}。`, "info");
		ctx.ui.notify("打开 /model 即可选择新渠道的模型。", "info");
		return "done";
	}
}

async function mainMenu(ctx: CommandContext) {
	while (true) {
		const action = await selectOne(
			ctx,
			"自定义模型渠道",
			[
				{
					value: "add",
					label: "添加渠道",
					description: "填写 baseUrl、Key，自动探测模型并写入 models.yml",
					icon: "plus",
				},
				{
					value: "edit",
					label: "编辑渠道",
					description: "改模型、思考强度、视觉、上下文、请求头，或重命名",
					icon: "pen",
				},
				{
					value: "delete",
					label: "删除渠道",
					description: "从 models.yml 中移除渠道",
					icon: "trash",
				},
			],
			{ helpText: "↑↓ 选择 · 回车确认 · Esc 退出" },
		);
		if (!action) return;
		if (action === "edit") {
			await editProviderFlow(ctx);
			continue;
		}
		if (action === "delete") {
			await deleteProviderFlow(ctx);
			continue;
		}
		const result = await addProviderFlow(ctx);
		if (result === "back") continue;
		return;
	}
}

export default async function betterCustomWizard(pi: ExtensionAPI) {
	pi.registerCommand("better-custom", {
		description: "中文交互式添加/编辑/删除自定义模型渠道（baseUrl + Key）",
		handler: async (_args, ctx) => {
			await mainMenu(ctx);
		},
	});
}

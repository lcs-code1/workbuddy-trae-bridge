import { a as APP_VERSION, c as parseUpstreamErrorDetail, d as isRouterModelId, f as ensureDeviceSalt, i as WorkBuddyCredentialStore, l as perturbChannelFingerprints, n as createTuringSdk, o as WorkBuddyUpstreamClient, r as readDeviceSettings, s as forceSystemHead, t as drainSse, u as prepareChatBody } from "./chat-drain-DLu4J0RR.js";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
// src/oauth.ts
/**
* OAuth QR sign-in: add a WorkBuddy account by scanning a code, without the
* desktop app.
*
* 参考：WorkBuddy OAuth 采集的通行实现（对照官网 cockpit 的
*   `oauth_start` / `oauth_poll`）：
*   向 `{billing_base}{API_PREFIX}/auth/state?platform={platform}` 申请一个
*   state，用户在浏览器打开授权页完成登录，客户端轮询
*   `{billing_base}{API_PREFIX}/auth/token?state={state}` 换取凭据，再以
*   Bearer 调 `{API_PREFIX}/account` 拉取账号资料（旧实现用的是
*   `{API_PREFIX}/login/account`，但上游已让该端点对任何凭据都回
*   `12151:not choose login account`、data 为空，见 issue #267/#268/#269；
*   现在先试 `/account`，再为仍服务旧端点的主机保留回退）。三步的 URL 形态、
*   响应字段双拼写（camelCase/snake_case）容错、以及「区域必须绑定会话」的
*   约定均沿用该实现。
* 改动：端点按本插件 `upstream.ts` 的区域约定路由 —— CN 为
*   `https://www.codebuddy.cn`；国际版按凭据域分家（`workbuddy.ai` 与
*   `codebuddy.ai` 两把钥匙各自签发，混用会被网关拒绝），插件发起登录时
*   还没有凭据，因此由用户显式传基址，缺省 `https://www.workbuddy.ai`。
*   登录结果不落独立账号库，而是交给宿主写入统一凭据库（`src/auth.ts` 的
*   vault），与桌面端扫描到的账号共用一套发现/选择/刷新机制。
*
* 会话状态只在进程内（`LoginSession`）：PKCE 类 state 与登录进度不落盘，
* 拿到凭据即终结。刷新凭据仍走 `refreshToken`（上游 refresh 端点），此处
* 只负责首次取凭据。
*
* @module dsh-connect-workbuddy/oauth
*/
/** The CN billing base; matches `upstream.ts`'s CN_BILLING_BASE. */
const CN_BILLING_BASE = "https://www.codebuddy.cn";
/** Default international base; the desktop app's gateway. */
const GLOBAL_BILLING_BASE = "https://www.workbuddy.ai";
/** Upstream plugin API prefix shared by both regions. */
const API_PREFIX = "/v2/plugin";
/** In-process session map. Deliberately not persisted: a restart cancels. */
const sessions = /* @__PURE__ */ new Map();
/**
* The billing base a login for `region` should start from.
*
* CN is single-homed. The international product signs in through either of
* two brand domains (see `upstream.ts` `globalBase`); the caller may pin
* one with `explicitBase` — a token issued at one domain is refused by the
* other, so the choice must be made BEFORE the state is issued, not after.
*/
function oauthBillingBase(region, explicitBase) {
	if (region === "cn") return CN_BILLING_BASE;
	const trimmed = explicitBase?.trim();
	if (trimmed !== void 0 && trimmed !== "") return normalizeBase(trimmed);
	return GLOBAL_BILLING_BASE;
}
/** trim + strip one trailing slash; no scheme invented (see upstream.ts). */
function normalizeBase(base) {
	return base.trim().replace(/\/+$/, "");
}
/**
* Start one login: ask the upstream for a state and return the URL the user
* opens to scan/confirm. The session is bound to `region` AND `base`;
* both are checked on every poll.
*
* Never throws for an upstream refusal — the error becomes the returned
* `error` — because the card renders the reason inline rather than through
* an exception path.
*/
async function oauthStart(region, options) {
	const base = normalizeBase(oauthBillingBase(region, options?.base));
	const doFetch = options?.fetchImpl ?? fetch;
	let response;
	try {
		response = await doFetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Accept": "application/json"
			},
			body: "{}",
			signal: AbortSignal.timeout(3e4)
		});
	} catch (error) {
		return { error: `could not reach ${base} to start the sign-in (${messageOf(error)})` };
	}
	const document = await readJson(response);
	if (document === void 0) return { error: `the sign-in service answered with a non-JSON body (http ${response.status})` };
	const data = envelopeData(document);
	const state = firstString(data, ["state", "State"]);
	if (state === "") return { error: `the sign-in service did not issue a state (http ${response.status})` };
	const authUrl = firstString(data, [
		"authUrl",
		"auth_url",
		"url",
		"Url"
	]) || `${base}/login?state=${encodeURIComponent(state)}`;
	const loginId = `wbo_${randomUUID().replaceAll("-", "")}`;
	sessions.set(loginId, {
		region,
		base,
		state,
		expiresAtMs: Date.now() + 6e5,
		done: false
	});
	return {
		loginId,
		verificationUri: authUrl,
		expiresIn: 600
	};
}
/**
* Poll once for a login's outcome.
*
* Ordering matters and mirrors the reference implementation: the session's
* region/base binding is checked BEFORE any I/O, so a poll that names the
* wrong tab never reaches the network, and an unknown id fails without a
* request too.
*/
async function oauthPoll(loginId, region, options) {
	const session = sessions.get(loginId);
	if (session === void 0) return {
		done: true,
		error: "sign-in session not found; start a new one"
	};
	if (session.region !== region) return {
		done: true,
		error: "sign-in session belongs to another region tab"
	};
	if (session.done) return terminalOf(session);
	if (Date.now() > session.expiresAtMs) {
		session.done = true;
		session.error = "the sign-in timed out; start again";
		sessions.delete(loginId);
		return {
			done: true,
			error: session.error
		};
	}
	const doFetch = options?.fetchImpl ?? fetch;
	let response;
	try {
		response = await doFetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
			method: "GET",
			headers: { "Accept": "application/json" },
			signal: AbortSignal.timeout(3e4)
		});
	} catch {
		return { done: false };
	}
	const document = await readJson(response);
	if (document === void 0) return { done: false };
	const code = typeof document["code"] === "number" ? document["code"] : -1;
	if (code !== 0 && code !== 200) return { done: false };
	const data = envelopeData(document);
	const accessToken = firstString(data, [
		"accessToken",
		"access_token",
		"AccessToken"
	]);
	if (accessToken === "") return { done: false };
	session.done = true;
	try {
		const account = await collectAccount(session, accessToken, data, doFetch);
		sessions.delete(loginId);
		return {
			done: true,
			account
		};
	} catch (error) {
		session.error = messageOf(error);
		sessions.delete(loginId);
		return {
			done: true,
			error: session.error
		};
	}
}
/** Terminal view of a session, for a poll that arrives after completion. */
function terminalOf(session) {
	if (session.result !== void 0) return {
		done: true,
		account: session.result
	};
	return {
		done: true,
		error: session.error ?? "the sign-in ended without a result"
	};
}
/**
* Decode an access token's unsigned JWT payload, purely to recover identity
* when the profile endpoints answer empty (issue #267/#268/#269). This is NOT
* authentication — the token was already accepted by `/auth/token` and every
* byte here is attacker-controlled; only non-empty strings are ever used, as
* display metadata and as a stable account-id seed, never as a permission.
* A malformed/unsupported token simply yields no claims.
*/
function jwtIdentityOf(token) {
	const empty = {
		sub: "",
		nickname: "",
		uin: "",
		preferredUsername: ""
	};
	if (typeof token !== "string") return empty;
	const parts = token.split(".");
	if (parts.length < 2) return empty;
	let decoded;
	try {
		decoded = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
	} catch {
		return empty;
	}
	let parsed;
	try {
		parsed = JSON.parse(decoded);
	} catch {
		return empty;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return empty;
	const payload = parsed;
	return {
		sub: firstString(payload, ["sub", "Sub"]),
		nickname: firstString(payload, ["nickname", "NickName"]),
		uin: firstString(payload, ["uin", "Uin"]),
		preferredUsername: firstString(payload, [
			"preferred_username",
			"preferredUsername",
			"PreferredUsername"
		])
	};
}
/** Whether a profile carries the one field every real identity must have. */
function hasIdentity(profile) {
	return firstString(profile, [
		"uid",
		"Uid",
		"userId",
		"UserID"
	]) !== "";
}
/**
* Fetch the account profile and assemble the success value.
*
* The upstream's `/login/account` endpoint answers `code 12151` ("not choose
* login account") with an empty `data` envelope for EVERY credential. Taking
* that empty profile at face value made every OAuth account hash to the same
* vault id and display as 未命名账号 (#267/#268/#269). So try `/account` first
* on the same host with the same headers, keep the legacy endpoint only as a
* fallback, accept neither when its data has no uid, and as a last resort read
* the identity claims from the token itself.
*/
async function collectAccount(session, accessToken, tokenData, doFetch) {
	const headers = {
		"Authorization": `Bearer ${accessToken}`,
		"Accept": "application/json"
	};
	const domain = firstString(tokenData, ["domain", "Domain"]);
	if (domain !== "") headers["X-Domain"] = domain;
	let profile = {};
	for (const profilePath of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) try {
		const document = await readJson(await doFetch(`${session.base}${profilePath}`, {
			method: "GET",
			headers,
			signal: AbortSignal.timeout(3e4)
		}));
		if (document === void 0) continue;
		const candidate = envelopeData(document);
		if (!hasIdentity(candidate)) continue;
		profile = candidate;
		break;
	} catch {}
	const jwt = jwtIdentityOf(accessToken);
	const uid = firstString(profile, [
		"uid",
		"Uid",
		"userId",
		"UserID"
	]) || jwt.sub;
	if (uid === "") throw new Error("无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。这通常是上游资料接口临时异常，请稍后重新登录；如果一直这样，说明这种登录方式不再提供身份信息。");
	const nickname = optionalString(profile, [
		"nickname",
		"NickName",
		"ScreenName"
	]) ?? optionalString(jwt, ["nickname"]) ?? optionalString(jwt, ["preferredUsername"]);
	const uin = optionalString(profile, ["uin", "Uin"]) ?? optionalString(jwt, ["uin"]);
	const enterpriseId = optionalString(profile, ["enterpriseId", "EnterpriseId"]);
	const expiresAtMs = expiryMs(tokenData, ["expiresAt", "expires_at"], ["expiresIn", "expires_in"]) ?? 0;
	const refreshExpiresAtMs = expiryMs(tokenData, ["refreshExpiresAt", "refresh_expires_at"], ["refreshExpiresIn", "refresh_expires_in"]);
	return {
		accessToken,
		refreshToken: firstString(tokenData, [
			"refreshToken",
			"refresh_token",
			"RefreshToken"
		]),
		expiresAtMs,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: domain !== "" ? domain : firstString(profile, ["domain", "Domain"]),
		uid,
		...nickname === void 0 ? {} : { nickname },
		...uin === void 0 ? {} : { uin },
		...enterpriseId === void 0 ? {} : { enterpriseId }
	};
}
/** Parse a JSON body; undefined for non-JSON (the caller decides severity). */
async function readJson(response) {
	try {
		const text = await response.text();
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
	} catch {}
}
/** The envelope's `data` object; a non-object data is an empty one. */
function envelopeData(document) {
	const data = document["data"];
	return typeof data === "object" && data !== null && !Array.isArray(data) ? data : {};
}
/** First non-empty string among `keys`, else ''. */
function firstString(source, keys) {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
	return "";
}
/** First non-empty string among `keys`, else undefined. */
function optionalString(source, keys) {
	const value = firstString(source, keys);
	return value === "" ? void 0 : value;
}
/**
* An expiry field that may arrive as an absolute timestamp (s or ms) or as a
* relative TTL in seconds — the same tolerance `auth.ts` `expiryToMs` and
* the reference implementation's `norm_ts` apply.
*/
function expiryMs(source, absoluteKeys, ttlKeys) {
	for (const key of absoluteKeys) {
		const value = source[key];
		if (typeof value === "number" && value > 0) return value > 0xe8d4a51000 ? value : value * 1e3;
		if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
			const parsed = Number(value);
			return parsed > 0xe8d4a51000 ? parsed : parsed * 1e3;
		}
	}
	for (const key of ttlKeys) {
		const value = source[key];
		if (typeof value === "number" && value > 0) return Date.now() + value * 1e3;
	}
}
/** Human message from a thrown error, for the card's inline display. */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
// src/bridge-core.ts
/**
* WorkBuddy Trae Bridge — 共享核心。
*
* 从 mcp-server.ts 抽出的基础设施与工具实现，供两个入口复用：
*   - mcp-server.ts   纯 stdio MCP 服务器
*   - proxy-server.ts stdio MCP + OpenAI 兼容 HTTP 代理
*
* 核心协议模块来自 dsh-connect-workbuddy（MIT, Copyright (c) 2026 LaoDing）。
* 不打印任何 token / 密钥；诊断信息只写 stderr。
*/
function log(message) {
	process.stderr.write(`[workbuddy-bridge] ${message}\n`);
}
const deviceTier = (await readDeviceSettings()).mode;
const turing = createTuringSdk({
	productVersion: APP_VERSION,
	dirSource: async () => (await readDeviceSettings()).sdkDir
});
async function wireIdentity() {
	if (deviceTier === "real") {
		const token = await turing.tokens.current();
		return token === void 0 ? { deviceTier: "real" } : {
			deviceTier: "real",
			deviceReal: token
		};
	}
	try {
		const salt = await ensureDeviceSalt();
		if (salt.state === "ok") return { deviceSalt: salt.salt };
		log(`device salt unavailable: ${salt.reason ?? "unknown"}`);
	} catch (error) {
		log(`device salt failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return {};
}
const identity = await wireIdentity();
const client = new WorkBuddyUpstreamClient((message) => log(message), identity, { realDevice: turing.tokens });
const store = new WorkBuddyCredentialStore({ refresh: (credential) => client.refreshToken(credential) });
async function resolveCredential() {
	return await store.resolve();
}
function describeModel(model) {
	return [
		model.id,
		model.name === "" ? "" : `「${model.name}」`,
		model.contextWindow > 0 ? `上下文 ${(model.contextWindow / 1e3).toFixed(0)}k` : "",
		model.creditMultiplier !== void 0 ? `积分倍率 x${model.creditMultiplier}` : "",
		model.reasoning !== void 0 ? "推理" : "",
		model.supportsImages === true ? "图片输入" : "",
		model.busyLevel !== void 0 ? `负载 ${model.busyLevel}` : ""
	].filter((part) => part !== "").join(" | ");
}
async function toolModels() {
	const credential = await resolveCredential();
	const catalog = await client.fetchModels(credential);
	if (catalog.models.length === 0) return "上游没有返回任何模型。";
	const lines = catalog.models.map((model) => describeModel(model));
	const head = `WorkBuddy 可用模型 ${catalog.models.length} 个：`;
	const tail = catalog.degraded !== void 0 ? `\n（注意：目录读取发生过降级：${catalog.degraded.reason ?? "unknown"}）` : "";
	return [head, ...lines].join("\n") + tail;
}
async function toolCredits() {
	const credential = await resolveCredential();
	const credits = await client.fetchCredits(credential);
	const lines = [`剩余积分总计：${credits.total}`];
	for (const pack of credits.packages) {
		const when = pack.refreshAtMs !== void 0 ? `，${new Date(pack.refreshAtMs).toISOString().slice(0, 10)} 周期刷新` : pack.expiresAtMs !== void 0 ? `，${new Date(pack.expiresAtMs).toISOString().slice(0, 10)} 过期` : "";
		lines.push(`  - ${pack.packageName}: ${pack.remain}/${pack.size}${pack.monthly ? "（月度）" : ""}${when}`);
	}
	if (credits.expiringSoon > 0) lines.push(`即将过期（3 天内）：${credits.expiringSoon}`);
	return lines.join("\n");
}
function describeChatFailure(result) {
	const detail = result.detail ?? parseUpstreamErrorDetail(result.message);
	const parts = [`上游请求失败（kind=${result.kind}, status=${result.status}）`];
	if (detail?.displayMsg !== void 0) parts.push(`上游消息：${detail.displayMsg}`);
	if (detail?.tips !== void 0) parts.push(`建议：${detail.tips}`);
	if (detail?.rawMsg !== void 0 && detail.rawMsg !== detail.displayMsg) parts.push(`原始消息：${detail.rawMsg}`);
	if (detail === void 0) parts.push(result.message.slice(0, 300));
	return parts.join("\n");
}
/** 从目录里挑模型：显式指定优先，否则取第一个非路由模型。 */
function pickModel(catalog, requested) {
	const trimmed = requested?.trim();
	if (trimmed !== void 0 && trimmed !== "") return trimmed;
	return catalog.models.filter((model) => !isRouterModelId(model.id))[0]?.id ?? catalog.models[0]?.id;
}
/**
* 发起一次上游对话请求，带 11128 渠道门的简化处置梯
* （对应 shim.ts 的完整阶梯）：中性 system 头 → 稀疏不可见扰动 → 密集扰动。
* 只负责拿到一个 ok 的流式响应；消费（聚合/转发）由调用方决定。
*/
async function chatWithLadder(credential, modelId, messages) {
	const bodyJson = JSON.stringify({
		model: modelId,
		messages,
		stream: true
	});
	const prepared = prepareChatBody(bodyJson);
	let result = await client.chatStream(credential, prepared);
	if (!result.ok && result.kind === "channel_reject") {
		const forced = forceSystemHead(prepared);
		if (forced !== void 0) result = await client.chatStream(credential, forced);
		if (!result.ok && result.kind === "channel_reject") {
			const rescued = perturbChannelFingerprints(forced ?? prepared);
			if (rescued !== void 0) result = await client.chatStream(credential, rescued);
			if (!result.ok && result.kind === "channel_reject") {
				const dense = perturbChannelFingerprints(forced ?? prepared, true);
				if (dense !== void 0) result = await client.chatStream(credential, dense);
			}
		}
	}
	return result;
}
async function toolChat(args) {
	const prompt = args.prompt.trim();
	if (prompt === "") throw new Error("prompt 不能为空");
	const credential = await resolveCredential();
	const modelId = pickModel(await client.fetchModels(credential), args.model);
	if (modelId === void 0) throw new Error("没有可用模型；先调用 wb_models 检查目录");
	const messages = [];
	if (args.system !== void 0 && args.system.trim() !== "") messages.push({
		role: "system",
		content: args.system.trim()
	});
	messages.push({
		role: "user",
		content: prompt
	});
	const result = await chatWithLadder(credential, modelId, messages);
	if (!result.ok) throw new Error(describeChatFailure(result));
	const timeoutMs = args.timeout_ms ?? 3e5;
	const answer = await Promise.race([drainSse(result.response), new Promise((_, reject) => {
		const timer = setTimeout(() => reject(/* @__PURE__ */ new Error(`回答超过 ${timeoutMs}ms 未完成`)), timeoutMs);
		try {
			timer.unref?.();
		} catch {}
	})]);
	let text = answer.content;
	if (text === "" && answer.reasoning !== "") text = `（模型只输出了思考过程）\n${answer.reasoning}`;
	if (text === "") throw new Error("上游返回了空回答");
	const maxChars = args.max_chars;
	if (typeof maxChars === "number" && maxChars > 0 && text.length > maxChars) text = `${text.slice(0, maxChars)}…（已截断，全文 ${text.length} 字符）`;
	return text;
}
function parseRegion(value) {
	return value === "global" ? "global" : "cn";
}
/** 把 OAuth 登录结果写入统一凭据库（与桌面端扫描共用一套发现/刷新机制）。 */
async function persistOAuthAccount(account) {
	return await store.addOAuthAccount({
		accessToken: account.accessToken,
		refreshToken: account.refreshToken,
		expiresAtMs: account.expiresAtMs,
		...account.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: account.refreshExpiresAtMs },
		domain: account.domain,
		uid: account.uid,
		...account.nickname === void 0 ? {} : { nickname: account.nickname },
		...account.uin === void 0 ? {} : { uin: account.uin },
		...account.enterpriseId === void 0 ? {} : { enterpriseId: account.enterpriseId }
	});
}
async function toolLoginStart(args) {
	const region = parseRegion(args.region);
	const started = await oauthStart(region, typeof args.base === "string" ? { base: args.base } : void 0);
	if ("error" in started) throw new Error(started.error);
	return [
		`登录会话已创建（loginId: ${started.loginId}，${started.expiresIn} 秒内有效）。`,
		`请在浏览器打开以下链接完成登录：`,
		started.verificationUri,
		`完成后调用 wb_login_poll（login_id 填 ${started.loginId}，region 填 ${region}）查询结果。`
	].join("\n");
}
async function toolLoginPoll(args) {
	const loginId = args.login_id?.trim() ?? "";
	if (loginId === "") throw new Error("login_id 不能为空");
	const result = await oauthPoll(loginId, parseRegion(args.region));
	if (!result.done) return "尚未完成登录：请在浏览器里继续完成授权，稍后再次调用 wb_login_poll。";
	if ("error" in result && result.error !== void 0) throw new Error(`登录失败：${result.error}`);
	if (!("account" in result)) throw new Error("登录会话已结束且没有结果，请重新 wb_login");
	const account = result.account;
	const accountId = await persistOAuthAccount(account);
	return [`登录成功，账号「${account.nickname ?? account.uin ?? account.uid}」已写入凭据库（accountId: ${accountId}）。`, `wb_models / wb_chat / wb_credits 现在可以直接使用了。`].join("\n");
}
const TOOLS = [
	{
		name: "wb_models",
		description: "列出本机 WorkBuddy 账号可用的模型目录：模型 id、名称、上下文窗口、积分倍率、能力标记。不发对话，不消耗积分。",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false
		}
	},
	{
		name: "wb_chat",
		description: "用 WorkBuddy 账号发一条单轮对话（消耗积分，倍率见 wb_models）。返回模型回答全文。",
		inputSchema: {
			type: "object",
			properties: {
				prompt: {
					type: "string",
					description: "发给模型的问题或指令（必填）"
				},
				model: {
					type: "string",
					description: "模型 id（可选，默认取目录第一个非路由模型）"
				},
				system: {
					type: "string",
					description: "system 提示词（可选）"
				},
				max_chars: {
					type: "number",
					description: "回答最大字符数，超出截断（可选）"
				},
				timeout_ms: {
					type: "number",
					description: "回答超时毫秒数，默认 300000"
				}
			},
			required: ["prompt"],
			additionalProperties: false
		}
	},
	{
		name: "wb_credits",
		description: "查询 WorkBuddy 账号当前剩余积分、各套餐明细与过期提示。只读，不消耗积分。",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false
		}
	},
	{
		name: "wb_login",
		description: "发起 WorkBuddy 扫码登录（无需桌面端）：返回一个授权链接，用户在浏览器打开完成登录，然后用 wb_login_poll 轮询结果。适用于本机没有任何可用凭据时。",
		inputSchema: {
			type: "object",
			properties: {
				region: {
					type: "string",
					enum: ["cn", "global"],
					description: "区域，默认 cn（腾讯 CodeBuddy/WorkBuddy 国内版）"
				},
				base: {
					type: "string",
					description: "国际版可显式指定签发基址（如 https://www.workbuddy.ai），国内版忽略"
				}
			},
			additionalProperties: false
		}
	},
	{
		name: "wb_login_poll",
		description: "查询一次扫码登录的结果：未完成返回等待提示；完成则把凭据写入统一凭据库并返回账号信息。login_id 来自 wb_login 的返回。",
		inputSchema: {
			type: "object",
			properties: {
				login_id: {
					type: "string",
					description: "wb_login 返回的 loginId（必填）"
				},
				region: {
					type: "string",
					enum: ["cn", "global"],
					description: "区域，需与 wb_login 时一致，默认 cn"
				}
			},
			required: ["login_id"],
			additionalProperties: false
		}
	}
];
function reply(id, result) {
	process.stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id,
		result
	})}\n`);
}
function replyError(id, code, message) {
	process.stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id,
		error: {
			code,
			message
		}
	})}\n`);
}
async function handle(message) {
	const { id, method, params } = message;
	if (id === void 0 || id === null) return;
	switch (method) {
		case "initialize":
			reply(id, {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: {
					name: "workbuddy-trae-bridge",
					version: "1.0.0"
				}
			});
			return;
		case "ping":
			reply(id, {});
			return;
		case "tools/list":
			reply(id, { tools: TOOLS });
			return;
		case "tools/call": {
			const name = typeof params?.["name"] === "string" ? params["name"] : "";
			const args = typeof params?.["arguments"] === "object" && params?.["arguments"] !== null ? params["arguments"] : {};
			try {
				let text;
				if (name === "wb_models") text = await toolModels();
				else if (name === "wb_credits") text = await toolCredits();
				else if (name === "wb_login") text = await toolLoginStart({
					...typeof args["region"] === "string" ? { region: args["region"] } : {},
					...typeof args["base"] === "string" ? { base: args["base"] } : {}
				});
				else if (name === "wb_login_poll") text = await toolLoginPoll({
					login_id: String(args["login_id"] ?? ""),
					...typeof args["region"] === "string" ? { region: args["region"] } : {}
				});
				else if (name === "wb_chat") text = await toolChat({
					prompt: String(args["prompt"] ?? ""),
					...typeof args["model"] === "string" ? { model: args["model"] } : {},
					...typeof args["system"] === "string" ? { system: args["system"] } : {},
					...typeof args["max_chars"] === "number" ? { max_chars: args["max_chars"] } : {},
					...typeof args["timeout_ms"] === "number" ? { timeout_ms: args["timeout_ms"] } : {}
				});
				else throw new Error(`未知工具：${name}`);
				reply(id, { content: [{
					type: "text",
					text
				}] });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log(`tool ${name} failed: ${message}`);
				reply(id, {
					content: [{
						type: "text",
						text: message
					}],
					isError: true
				});
			}
			return;
		}
		default: replyError(id, -32601, `method not found: ${String(method)}`);
	}
}
/** 启动 stdio MCP 循环（阻塞至 stdin 关闭）。 */
function startStdio() {
	createInterface({ input: process.stdin }).on("line", (line) => {
		const trimmed = line.trim();
		if (trimmed === "") return;
		let message;
		try {
			message = JSON.parse(trimmed);
		} catch {
			return;
		}
		handle(message).catch((error) => log(`handler crashed: ${error instanceof Error ? error.stack : String(error)}`));
	});
}
log(`ready (node ${process.version}, device tier ${deviceTier}, identity keys ${Object.keys(identity).join(",") || "none"})`);
export { pickModel as a, log as i, client as n, resolveCredential as o, describeChatFailure as r, startStdio as s, chatWithLadder as t };

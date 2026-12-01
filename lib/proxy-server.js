#!/usr/bin/env node
import { a as pickModel, i as log, n as client, o as resolveCredential, r as describeChatFailure, s as startStdio, t as chatWithLadder } from "./bridge-core-Gt_7e4EB.js";
import { t as drainSse } from "./chat-drain-DLu4J0RR.js";
import { createServer } from "node:http";
// src/tool-bridge.ts
/**
* 文本 → 工具调用适配器（Text-to-ToolCall Adapter）。
*
* 上游（WorkBuddy chat）没有 OpenAI 的 tools / tool_calls 结构。本模块在桥内
* 完成双向转换，让 Trae 的智能体回路可以在这个模型上执行文件操作等工具：
*
*   请求侧（OpenAI → 上游文本）
*     - 把 Trae 请求里的 tools 定义折进一条 system 提示，约定严格的
*       `<tool_call>{"name":...,"arguments":{...}}</tool_call>` 文本协议；
*     - 历史里的 assistant.tool_calls 序列化为协议块（模型能看到自己上轮
*       发起过什么调用），tool 角色的结果折叠成 `[TOOL_RESULT tool=<名>]`。
*
*   响应侧（上游文本 → OpenAI）
*     - 流式扫描 `<tool_call>...</tool_call>` 块：块外文本照常作为 content
*       流出，块内 JSON 转成 OpenAI `delta.tool_calls`；
*     - 出现过至少一个工具调用时 finish_reason 为 `tool_calls`，Trae 便会
*       执行工具并回传结果，形成完整智能体循环。
*/
const OPEN = "<tool_call>";
const CLOSE = "</tool_call>";
function isRecord(value) {
	return typeof value === "object" && value !== null;
}
function extractOpenAiTools(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const raw of value) {
		if (!isRecord(raw)) continue;
		const fn = isRecord(raw["function"]) ? raw["function"] : {};
		const name = typeof fn["name"] === "string" ? fn["name"] : "";
		if (name === "") continue;
		out.push({
			type: typeof raw["type"] === "string" ? raw["type"] : "function",
			function: {
				name,
				...typeof fn["description"] === "string" ? { description: fn["description"] } : {},
				...fn["parameters"] !== void 0 ? { parameters: fn["parameters"] } : {}
			}
		});
	}
	return out;
}
function buildToolSystemPrompt(tools) {
	return [
		"你运行在一个 IDE 智能体环境中，可以调用下列工具来读写文件、执行命令等，从而完成用户任务。",
		"可用工具清单：",
		"<tools>",
		...tools.map((tool) => {
			const fn = tool.function;
			const params = fn.parameters ?? {};
			const desc = fn.description ?? "";
			return `- ${fn.name}: ${desc}\n  parameters: ${JSON.stringify(params)}`;
		}),
		"</tools>",
		"",
		`需要调用工具时，必须严格输出如下格式（可一次输出多个，每个独占一段）：`,
		`${OPEN}{"name":"工具名","arguments":{参数对象}}${CLOSE}`,
		"调用规则：",
		"1. 需要调用工具时，回复只包含 tool_call 标签，不要附加任何其他文字；",
		"2. arguments 必须是合法 JSON，且严格符合对应工具的 parameters 定义；",
		"3. 不需要工具时正常回答，绝不要输出 tool_call 标签；",
		"4. 收到 [TOOL_RESULT ...] 后基于结果继续任务；不要重复发起完全相同的调用。"
	].join("\n");
}
function serializeAssistantCalls(calls) {
	const parts = [];
	if (!Array.isArray(calls)) return "";
	for (const raw of calls) {
		if (!isRecord(raw)) continue;
		const fn = isRecord(raw["function"]) ? raw["function"] : {};
		const name = typeof fn["name"] === "string" ? fn["name"] : "";
		if (name === "") continue;
		const args = typeof fn["arguments"] === "string" ? fn["arguments"] : "{}";
		let body;
		try {
			body = JSON.stringify({
				name,
				arguments: JSON.parse(args)
			});
		} catch {
			body = `{"name":${JSON.stringify(name)},"arguments":${JSON.stringify(args)}}`;
		}
		parts.push(`${OPEN}${body}${CLOSE}`);
	}
	return parts.join("\n");
}
/**
* 带 tools 的消息转换：system 协议置顶，历史 tool_calls / tool 结果文本化。
*/
function toWorkBuddyMessagesWithTools(openaiMessages, tools) {
	const out = [{
		role: "system",
		content: buildToolSystemPrompt(tools)
	}];
	const callNames = /* @__PURE__ */ new Map();
	for (const raw of Array.isArray(openaiMessages) ? openaiMessages : []) {
		if (!isRecord(raw)) continue;
		const role = typeof raw["role"] === "string" ? raw["role"] : "user";
		let content = textOfContent$1(raw["content"]);
		if (role === "assistant") {
			const callsText = serializeAssistantCalls(raw["tool_calls"]);
			if (Array.isArray(raw["tool_calls"])) for (const call of raw["tool_calls"]) {
				if (!isRecord(call)) continue;
				const id = typeof call["id"] === "string" ? call["id"] : "";
				const fn = isRecord(call["function"]) ? call["function"] : {};
				if (id !== "" && typeof fn["name"] === "string") callNames.set(id, fn["name"]);
			}
			if (callsText !== "") content = content === "" ? callsText : `${content}\n${callsText}`;
		}
		if (role === "tool") {
			const id = typeof raw["tool_call_id"] === "string" ? raw["tool_call_id"] : "";
			content = `[TOOL_RESULT tool=${callNames.get(id) ?? (id !== "" ? id : "unknown")}] ${content}`;
		}
		if (content.trim() === "" && role !== "assistant") continue;
		if (content.trim() === "") continue;
		out.push({
			role: role === "tool" ? "user" : role,
			content
		});
	}
	return out;
}
function textOfContent$1(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part) => isRecord(part) && typeof part["text"] === "string" ? part["text"] : "").join("");
	return "";
}
/** 流结束后仍留在缓冲里的 OPEN 前缀长度上限（防止标签被逐字流出）。 */
function partialOpenSuffix(text) {
	for (let len = Math.min(10, text.length); len > 0; len--) if (OPEN.startsWith(text.slice(text.length - len))) return text.slice(text.length - len);
	return "";
}
/**
* 解析一个 `<tool_call>` 载荷，失败时尽力修复而不是直接丢弃。
*
* 实测上游最常见的失败模式（issue：Trae 里工具不触发，回复出现
* `[未解析的工具调用]`）：模型在 JSON 字符串值里写了**原始换行符**——
* 多行编辑内容几乎必然触发，而 `JSON.parse` 对字符串内的裸控制字符
* 直接抛 `SyntaxError`。修复通道按字符扫描、只在字符串字面量内部把
* 裸控制字符转义成 `\n` / `\r` / `\t` / `\uXXXX` 后重试；顺带剥掉
* 模型偶尔裹上的 markdown 围栏。两路都失败才返回 undefined。
*/
function parseToolCallPayload(payload) {
	let text = payload.trim();
	const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
	if (fence !== null) text = fence[1].trim();
	for (const attempt of [text, escapeRawControlsInStrings(text)]) try {
		const parsed = JSON.parse(attempt);
		if (!isRecord(parsed) || typeof parsed["name"] !== "string") continue;
		const rawArgs = parsed["arguments"];
		let args;
		if (typeof rawArgs === "string") try {
			const inner = JSON.parse(rawArgs);
			args = isRecord(inner) || Array.isArray(inner) ? JSON.stringify(inner) : rawArgs;
		} catch {
			args = rawArgs;
		}
		else if (isRecord(rawArgs) || Array.isArray(rawArgs)) args = JSON.stringify(rawArgs);
		else args = "{}";
		return {
			name: parsed["name"],
			arguments: args
		};
	} catch {}
}
/** 只在 JSON 字符串字面量内部，把裸控制字符转义；字符串外的原样保留。 */
function escapeRawControlsInStrings(text) {
	let out = "";
	let inString = false;
	for (let index = 0; index < text.length; index += 1) {
		const ch = text[index];
		if (inString) {
			if (ch === "\\" && index + 1 < text.length) {
				out += ch + text[index + 1];
				index += 1;
				continue;
			}
			if (ch === "\"") {
				inString = false;
				out += ch;
				continue;
			}
			const code = ch.charCodeAt(0);
			if (code === 10) {
				out += "\\n";
				continue;
			}
			if (code === 13) {
				out += "\\r";
				continue;
			}
			if (code === 9) {
				out += "\\t";
				continue;
			}
			if (code < 32) {
				out += `\\u${code.toString(16).padStart(4, "0")}`;
				continue;
			}
			out += ch;
			continue;
		}
		if (ch === "\"") {
			inString = true;
			out += ch;
			continue;
		}
		out += ch;
	}
	return out;
}
function createToolCallStream() {
	let buffer = "";
	let inside = false;
	let seq = 0;
	let count = 0;
	function emitToolCall(payload) {
		const parsed = parseToolCallPayload(payload);
		if (parsed === void 0) return { content: `[未解析的工具调用] ${payload}` };
		const { name, arguments: args } = parsed;
		seq += 1;
		count += 1;
		return { toolCall: {
			id: `call_wb_${seq}`,
			name,
			arguments: args
		} };
	}
	return {
		push(text) {
			if (text === "") return [];
			buffer += text;
			const events = [];
			while (true) {
				if (!inside) {
					const idx = buffer.indexOf(OPEN);
					if (idx === -1) {
						const hold = partialOpenSuffix(buffer);
						const emitText = hold === "" ? buffer : buffer.slice(0, buffer.length - hold.length);
						if (emitText !== "") events.push({ content: emitText });
						buffer = hold;
						break;
					}
					if (idx > 0) events.push({ content: buffer.slice(0, idx) });
					buffer = buffer.slice(idx + 11);
					inside = true;
					continue;
				}
				const idx = buffer.indexOf(CLOSE);
				if (idx === -1) break;
				const event = emitToolCall(buffer.slice(0, idx).trim());
				if (event !== null) events.push(event);
				buffer = buffer.slice(idx + 12);
				inside = false;
			}
			return events;
		},
		flush() {
			const events = [];
			if (inside) {
				const event = emitToolCall(buffer.trim());
				if (event !== null) events.push(event);
				buffer = "";
				inside = false;
				return events;
			}
			if (buffer !== "") events.push({ content: buffer });
			buffer = "";
			return events;
		},
		toolCallCount() {
			return count;
		}
	};
}
// src/proxy-server.ts
/**
* WorkBuddy Trae Bridge — 本地代理入口。
*
* 同一个进程承载两个角色（注册为 Trae 的 MCP 服务器后随 Trae 自动拉起）：
*   1. stdio MCP 服务器（wb_models / wb_chat / wb_credits，与 mcp-server 完全一致）
*   2. OpenAI 兼容 HTTP 服务（127.0.0.1，默认 :8787）：
*        GET  /v1/models              → WorkBuddy 模型目录
*        POST /v1/chat/completions    → 对话（支持 stream SSE / 非流式）
*        GET  /healthz                → 健康检查
*
* Trae 的「自定义模型」把 http://127.0.0.1:<port>/v1 当作 OpenAI 端点添加即可。
* 端口被占用（例如开了多个 Trae 窗口）时自动退化为纯 MCP 模式，不影响启动。
*
* 安全：只绑定回环地址；可选 WORKBUDDY_PROXY_TOKEN 要求 Bearer 认证。
*/
const PORT = Number(process.env["WORKBUDDY_PROXY_PORT"] ?? 8787);
const HOST = "127.0.0.1";
const TOKEN = process.env["WORKBUDDY_PROXY_TOKEN"] ?? "";
const CHAT_TIMEOUT_MS = 3e5;
function textOfContent(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part) => typeof part === "object" && part !== null && typeof part["text"] === "string" ? part["text"] : "").join("");
	return "";
}
/**
* 把 OpenAI messages 转成上游 messages 数组（无 tools 时的朴素路径）。
* 已知边界：上游没有 tool 角色和 tool_calls 结构，agent 的工具结果按 user
* 前缀降级拼入，assistant 的 tool_calls 丢弃——对话/问答不受影响。
* 带 tools 的请求走 tool-bridge 的协议注入路径（见 toWorkBuddyMessagesWithTools）。
*/
function toWorkBuddyMessages(openaiMessages) {
	const out = [];
	for (const raw of Array.isArray(openaiMessages) ? openaiMessages : []) {
		if (typeof raw !== "object" || raw === null) continue;
		const record = raw;
		const role = typeof record["role"] === "string" ? record["role"] : "user";
		let content = textOfContent(record["content"]);
		if (role === "tool") content = `[工具结果] ${content}`;
		if (content.trim() === "") continue;
		out.push({
			role: role === "tool" ? "user" : role,
			content
		});
	}
	return out;
}
function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(payload);
}
function sendOpenAiError(res, status, message) {
	sendJson(res, status, { error: {
		message,
		type: "workbuddy_bridge_error"
	} });
}
function authorized(req) {
	if (TOKEN === "") return true;
	return req.headers["authorization"] === `Bearer ${TOKEN}`;
}
function completionId() {
	return `chatcmpl-wb-${Date.now().toString(36)}`;
}
async function handleModels(res) {
	const credential = await resolveCredential();
	sendJson(res, 200, {
		object: "list",
		data: (await client.fetchModels(credential)).models.map((model) => ({
			id: model.id,
			object: "model",
			created: 0,
			owned_by: "workbuddy"
		}))
	});
}
async function* parseUpstreamFrames(response) {
	const decoder = new TextDecoder("utf-8");
	let carry = "";
	if (response.body === null) throw new Error("上游返回了空响应体");
	for await (const chunk of response.body) {
		carry += decoder.decode(chunk, { stream: true });
		let index = carry.indexOf("\n");
		while (index >= 0) {
			const line = carry.slice(0, index).trim();
			carry = carry.slice(index + 1);
			index = carry.indexOf("\n");
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (payload === "" || payload === "[DONE]") continue;
			let parsed;
			try {
				parsed = JSON.parse(payload);
			} catch {
				continue;
			}
			if (typeof parsed !== "object" || parsed === null) continue;
			const frame = parsed;
			const choice = (Array.isArray(frame["choices"]) ? frame["choices"] : [])[0];
			const delta = typeof choice?.["delta"] === "object" && choice?.["delta"] !== null ? choice["delta"] : void 0;
			const frameOut = {};
			if (typeof delta?.["content"] === "string") frameOut.content = delta["content"];
			if (typeof delta?.["reasoning_content"] === "string") frameOut.reasoning = delta["reasoning_content"];
			const errorField = typeof frame["error"] === "object" && frame["error"] !== null ? frame["error"] : void 0;
			const code = frame["code"];
			if (errorField !== void 0 || typeof code === "number" && code !== 0 && choice === void 0) {
				const msg = typeof errorField?.["message"] === "string" ? errorField["message"] : typeof frame["msg"] === "string" ? frame["msg"] : payload.slice(0, 200);
				frameOut.failure = `上游错误 code=${String(code)}: ${msg}`;
			}
			yield frameOut;
		}
	}
}
function openAiChunk(id, model, delta, finishReason) {
	return JSON.stringify({
		id,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1e3),
		model,
		choices: [{
			index: 0,
			delta,
			finish_reason: finishReason
		}]
	});
}
function openAiToolCallDelta(call, index) {
	return { tool_calls: [{
		index,
		id: call.id,
		type: "function",
		function: {
			name: call.name,
			arguments: call.arguments
		}
	}] };
}
function openAiToolCallMessage(call) {
	return {
		id: call.id,
		type: "function",
		function: {
			name: call.name,
			arguments: call.arguments
		}
	};
}
async function handleChat(req, res, body) {
	let request;
	try {
		request = JSON.parse(body);
	} catch {
		sendOpenAiError(res, 400, "请求体不是合法 JSON");
		return;
	}
	const wantStream = request["stream"] === true;
	const tools = extractOpenAiTools(request["tools"]);
	const messages = tools.length > 0 ? toWorkBuddyMessagesWithTools(request["messages"], tools) : toWorkBuddyMessages(request["messages"]);
	if (messages.length === 0) {
		sendOpenAiError(res, 400, "messages 为空或没有可用文本内容");
		return;
	}
	const credential = await resolveCredential();
	const catalog = await client.fetchModels(credential);
	const modelId = pickModel(catalog, typeof request["model"] === "string" ? request["model"] : void 0);
	if (modelId === void 0) {
		sendOpenAiError(res, 502, "没有可用模型；上游目录为空");
		return;
	}
	const result = await chatWithLadder(credential, modelId, messages);
	if (!result.ok) {
		sendOpenAiError(res, 502, describeChatFailure(result));
		return;
	}
	const id = completionId();
	if (!wantStream) {
		const answer = await Promise.race([drainSse(result.response), new Promise((_, reject) => {
			const timer = setTimeout(() => reject(/* @__PURE__ */ new Error(`回答超过 ${CHAT_TIMEOUT_MS}ms 未完成`)), CHAT_TIMEOUT_MS);
			try {
				timer.unref?.();
			} catch {}
		})]);
		let text = answer.content;
		if (text === "" && answer.reasoning !== "") text = answer.reasoning;
		if (text === "") {
			sendOpenAiError(res, 502, "上游返回了空回答");
			return;
		}
		const adapter = createToolCallStream();
		const calls = [];
		let contentText = "";
		for (const event of [...adapter.push(text), ...adapter.flush()]) {
			if (event.content !== void 0) contentText += event.content;
			if (event.toolCall !== void 0) calls.push(event.toolCall);
		}
		if (contentText === "" && calls.length === 0) {
			sendOpenAiError(res, 502, "上游返回了空回答");
			return;
		}
		sendJson(res, 200, {
			id,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1e3),
			model: modelId,
			choices: [{
				index: 0,
				message: {
					role: "assistant",
					content: contentText === "" ? null : contentText,
					...calls.length > 0 ? { tool_calls: calls.map(openAiToolCallMessage) } : {}
				},
				finish_reason: calls.length > 0 ? "tool_calls" : "stop"
			}],
			usage: {
				prompt_tokens: 0,
				completion_tokens: 0,
				total_tokens: 0
			}
		});
		return;
	}
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache",
		Connection: "keep-alive"
	});
	res.write(`data: ${openAiChunk(id, modelId, {
		role: "assistant",
		content: ""
	}, null)}\n\n`);
	const adapter = createToolCallStream();
	let emitted = false;
	const emitEvents = (events) => {
		for (const event of events) {
			if (event.content !== void 0 && event.content !== "") {
				emitted = true;
				res.write(`data: ${openAiChunk(id, modelId, { content: event.content }, null)}\n\n`);
			}
			if (event.toolCall !== void 0) {
				emitted = true;
				res.write(`data: ${openAiChunk(id, modelId, openAiToolCallDelta(event.toolCall, adapter.toolCallCount() - 1), null)}\n\n`);
			}
		}
	};
	try {
		for await (const frame of parseUpstreamFrames(result.response)) {
			if (frame.failure !== void 0 && !emitted) {
				res.write(`data: ${JSON.stringify({ error: { message: frame.failure } })}\n\n`);
				break;
			}
			if (frame.reasoning !== void 0) {
				emitted = true;
				res.write(`data: ${openAiChunk(id, modelId, { reasoning_content: frame.reasoning }, null)}\n\n`);
			}
			if (frame.content !== void 0) emitEvents(adapter.push(frame.content));
			if (frame.failure !== void 0) {
				emitEvents(adapter.flush());
				res.write(`data: ${openAiChunk(id, modelId, { content: `\n[中断] ${frame.failure}` }, "stop")}\n\n`);
				break;
			}
		}
		emitEvents(adapter.flush());
		if (!emitted) res.write(`data: ${JSON.stringify({ error: { message: "上游返回了空回答" } })}\n\n`);
		else {
			const finish = adapter.toolCallCount() > 0 ? "tool_calls" : "stop";
			res.write(`data: ${openAiChunk(id, modelId, {}, finish)}\n\n`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`chat stream failed: ${message}`);
		if (emitted) res.write(`data: ${openAiChunk(id, modelId, { content: `\n[中断] ${message}` }, "stop")}\n\n`);
		else res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
	}
	res.write("data: [DONE]\n\n");
	res.end();
}
async function route(req, res) {
	const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
	if (path === "/healthz") {
		sendJson(res, 200, { ok: true });
		return;
	}
	if (!authorized(req)) {
		sendOpenAiError(res, 401, "无效的 Bearer token");
		return;
	}
	if (req.method === "GET" && path === "/v1/models") {
		await handleModels(res);
		return;
	}
	if (req.method === "POST" && path === "/v1/chat/completions") {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		await handleChat(req, res, Buffer.concat(chunks).toString("utf-8"));
		return;
	}
	sendOpenAiError(res, 404, `未知路径：${req.method} ${path}`);
}
const server = createServer((req, res) => {
	route(req, res).catch((error) => {
		const message = error instanceof Error ? error.message : String(error);
		log(`http handler crashed: ${message}`);
		if (!res.headersSent) sendOpenAiError(res, 500, message);
		else res.end();
	});
});
server.on("error", (error) => {
	if (error.code === "EADDRINUSE") {
		log(`port ${PORT} already in use; another proxy instance owns the HTTP endpoint, continuing as MCP-only`);
		return;
	}
	log(`http server error: ${error instanceof Error ? error.message : String(error)}`);
});
server.listen(PORT, HOST, () => {
	log(`openai-compatible endpoint: http://${HOST}:${PORT}/v1 (models & chat/completions)`);
});
startStdio();
export {};

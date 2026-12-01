# WorkBuddy Trae Bridge — 换机部署指南

把本机登录的 WorkBuddy（腾讯 CodeBuddy）账号接入 Trae：既提供 MCP 工具
（`wb_models` / `wb_chat` / `wb_credits` / `wb_login` / `wb_login_poll`），
又在 `127.0.0.1:8787` 暴露 OpenAI 兼容接口，供 Trae 自定义模型直接使用，
主对话消耗 WorkBuddy 积分。

## 前置条件（新电脑）

1. **Node.js >= 22.19**（`node -v` 确认）

凭据获取二选一：

2. **方式 A（推荐）：OAuth 扫码登录，无需桌面端。**
   部署完成后在 Trae 对话里调用 `wb_login` 工具，按返回的链接在浏览器
   完成授权，再用 `wb_login_poll` 确认。凭据以明文 JSON 存入
   `~\.dsh\workbuddy-vault\`，与桌面端扫描的凭据同一套发现/刷新机制。
3. **方式 B：WorkBuddy 桌面端已安装并登录。**
   凭据解密依赖本机
   `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`
   （5.7.x 写 `workbuddy-desktop-ai.info`，已兼容），
   首次解密会短暂无窗口拉起 WorkBuddy.exe（无需常驻，运行中即可）。
   注意：VS Code 里的 CodeBuddy 插件**不能**提供凭据
   （`UseNativeAuth` 已禁用，token 存 VS Code SecretStorage，桥读不到）。

> ⚠️ 不要拷贝旧机器的 `C:\Users\<用户>\.dsh\workbuddy-vault\`，
> 它绑定本机，新机器首次运行会自动重建。

## 部署步骤

### 1. 解压到任意路径

例如 `D:\tools\workbuddy-trae-bridge`。本包 `lib\` 已是自包含构建产物
（无外部 npm 依赖），直接可用；如需改动源码，`npm install && npm run build`。

### 2. 注册 MCP（Trae 界面）

Trae → 设置 → MCP → 添加服务器，命令示例：

```
node D:\tools\workbuddy-trae-bridge\lib\proxy-server.js
```

> 入口必须是 `proxy-server.js`（不是 `mcp-server.js`）。
> 它是「单进程双角色」：stdio 说 MCP 协议 + 监听 HTTP 8787。

### 3. 首次登录（方式 A：扫码）

注册 MCP 并重启 Trae 后，在对话里说「用 wb_login 登录 WorkBuddy」，或直接
调用工具：

1. `wb_login`（region 填 `cn`）→ 返回授权链接（600 秒内有效）
2. 浏览器打开链接，登录腾讯 CodeBuddy / WorkBuddy 账号并授权
3. `wb_login_poll`（login_id 用上一步返回值）→ 「登录成功」即凭据入库
4. 之后 `wb_models` / `wb_chat` / `wb_credits` 直接可用；再调 `wb_login`
   可添加更多账号（多账号共存于凭据库）

### 4. 添加自定义模型（Trae 界面）

- 类型：OpenAI 兼容
- API 地址：`http://127.0.0.1:8787/v1`
- API Key：随意填（如 `workbuddy`）
- 模型 id：如 `glm-5.3-flash`（完整列表见 `/v1/models`）

### 5. 验证

```powershell
powershell -ExecutionPolicy Bypass -File .\verify-proxy.ps1
```

四项 PASS（端口 / healthz / models / chat）后，在 Trae 主对话选中
WorkBuddy 模型发一条消息，到 WorkBuddy 平台确认积分消耗即成功。

## 架构总览

```
Trae 主对话（智能体/Builder 模式）
        │  OpenAI 兼容 HTTP (127.0.0.1:8787)
        ▼
proxy-server.js（单进程双角色）
  ├─ HTTP 端点：/v1/models、/v1/chat/completions、/healthz
  │    └─ tool-bridge：tools 注入 ⇄ <tool_call> 文本协议 ⇄ tool_calls
  └─ stdio：MCP 协议（wb_models / wb_chat / wb_credits / wb_login / wb_login_poll）
        │  上游协议（SSE）
        ▼
WorkBuddy / CodeBuddy 网关（cn 或 global 区域，消耗平台积分）
```

- **入口必须用 `proxy-server.js`**：`mcp-server.js` 只有 stdio 一半，起不来模型端点
- 端口固定 8787（可用环境变量 `WORKBUDDY_PROXY_PORT` 覆盖，仅限测试）
- 凭据库：`~\.dsh\workbuddy-vault\`，文件锁保护，多实例/多窗口安全

## 目录结构

```
workbuddy-trae-bridge\
├─ lib\               # 自包含构建产物（部署只用它，无 npm 依赖）
│  └─ proxy-server.js # 唯一入口
├─ src\               # TypeScript 源码（改动后 npm run build）
│  ├─ proxy-server.ts # HTTP + OpenAI 兼容层 + 工具适配接入
│  ├─ tool-bridge.ts  # 文本⇄工具调用双向适配器 + JSON 修复通道
│  ├─ bridge-core.ts  # MCP 工具与凭据/会话核心
│  ├─ oauth.ts        # OAuth 扫码登录流程
│  └─ auth.ts         # 桌面端凭据扫描/解密（方式 B）
├─ verify-proxy.ps1   # 四项验证脚本（UTF-8 with BOM）
├─ DEPLOY.md          # 本文档
└─ package.json
```

## 多账号管理

- 每调一次 `wb_login` 可添加一个账号，多个账号**共存**于凭据库，互不覆盖
- `wb_models` / `wb_chat` / `wb_credits` 自动在可用账号间选择；某账号积分耗尽
  或限频时会切换
- 查询当前账号：`wb_credits` 返回账号名与剩余积分

## 升级与迁移

- **升级本桥**：停掉 Trae 里的 MCP 开关 → 覆盖 `lib\`（必要时连带 `src\`）→
  重新开启 MCP。凭据库独立于程序目录，覆盖不丢登录
- **换新机器**：不要拷贝旧凭据库（绑定本机密钥），按本文档步骤 3 重新扫码
- **Trae 端配置**（MCP 注册 + 自定义模型）跟随本机 Trae 存储，换机需重新配置

## 安全注意事项

- 端点只绑定 `127.0.0.1`，局域网内其他机器访问不到；但**本机其他进程**可以
  调用 8787（API Key 仅作占位校验，不设强鉴权）——公共/共享电脑慎用
- 凭据库为明文 JSON（`~\.dsh\workbuddy-vault\`），与桌面端同等安全边界；
  不要把它提交进 git 或同步盘
- 上游请求统计诊断默认关闭；如开启 `WORKBUDDY_BODY_REPORT`，报告只记条数
  与字节数，不含消息文本与凭据

## 排障

| 现象 | 处理 |
|---|---|
| 8787 无监听 | 检查 MCP 入口路径是否正确；看 Trae MCP 日志 |
| 8787 被残留实例占用 | `Get-NetTCPConnection -LocalPort 8787` 查 PID 后结束进程 |
| 没有任何凭据可用 | 走方式 A：调 `wb_login` 扫码；或走方式 B：登录 WorkBuddy 桌面端 |
| `wb_login` 返回的链接过期 | 会话 600 秒有效，重新调 `wb_login` 换新链接 |
| `wb_login_poll` 一直未完成 | 确认浏览器里已完成授权；确认 login_id 与 region 和 `wb_login` 一致 |
| 凭据解密失败（方式 B） | 确认本机 WorkBuddy 已登录；重启 Trae 让 MCP 重新拉起 |
| 上游 429 | 模型限频，等重置或换模型（如 glm-5.3-flash） |
| 公司沙盒拦截联网 | 本方案 node.exe 由 Trae 拉起，按进程树放行；若被拦需 IT 放行 Trae 子进程 |
| verify-proxy.ps1 中文乱码/解析报错 | 本包已带 BOM；若自行改动请保存为 UTF-8 with BOM（PowerShell 5 要求） |

## 行为说明

- 代理只监听 `127.0.0.1`，不触发防火墙弹窗
- 端口被占时自动退化为纯 MCP（MCP 工具仍可用，自定义模型不可用）
- 错误响应统一 `{"error":{"type":"workbuddy_bridge_error",...}}`，上游 429 等原样透传
- 凭据跨进程安全：`~/.dsh/workbuddy-vault/` 文件锁保护，多实例（Trae 多窗口）不冲突
- **工具调用适配**（`src/tool-bridge.ts`）：请求带 `tools` 时自动启用——tools 定义
  折进 system 提示约定 `<tool_call>` 文本协议，回复中的协议块被流式转成 OpenAI
  `tool_calls`（finish_reason=tool_calls）。Trae 智能体/Builder 模式可在该模型上
  执行文件读写等工具；纯对话请求不带 tools，不受影响。上游模型对复杂工具链的
  配合度仍有限，重度 agent 任务建议用 Trae 内置模型，本模型适合轻量工具+问答。

## 本次修改（2026-12-01）

- **新增 OAuth 扫码登录**：`wb_login` / `wb_login_poll` 两个 MCP 工具接入
  `src/bridge-core.ts`（复用 `src/oauth.ts`），凭据经 `addOAuthAccount`
  写入统一凭据库。部署不再依赖 WorkBuddy 桌面端。
- `verify-proxy.ps1` 改存为 UTF-8 with BOM，修复 PowerShell 5 下中文
  无 BOM 被按 ANSI 解析导致的脚本报错。
- **新增工具调用适配**（`src/tool-bridge.ts` + `src/proxy-server.ts`）：Trae 带
  `tools` 的请求自动启用文本协议桥，模型回复中的 `<tool_call>` 块流式转换为
  OpenAI `tool_calls`（finish_reason=tool_calls），智能体/Builder 模式可在该
  模型上执行文件读写等工具；纯对话不带 tools 时行为不变。
- **工具调用 JSON 修复通道**（`parseToolCallPayload`）：上游模型在协议块里输出
  含裸换行/裸制表符的 JSON（多行编辑内容必然触发，症状是 Trae 只显示
  `[未解析的工具调用]` 文本而不执行工具）时，按字符扫描仅在字符串字面量内
  转义控制字符后重试；顺带剥离 markdown 围栏、还原被整体字符串化的 arguments。
  彻底损坏的载荷仍降级为文本兜底。
- `lib\` 为本次修改后的重新构建产物（已在真实上游验证工具调用回环与多行
  参数修复）。

---
核心协议模块取自 dsh-connect-workbuddy（MIT, Copyright (c) 2026 LaoDing）。

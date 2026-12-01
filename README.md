# WorkBuddy Trae Bridge

把本机登录的 **WorkBuddy（腾讯 CodeBuddy）** 账号接入 **Trae**，直接使用 WorkBuddy 积分。

原理：Trae 无法自定义 LLM 端点，但支持 MCP。本项目是一个本地 stdio MCP 服务器，
复用 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)
（MIT，Copyright (c) 2026 LaoDing）的核心协议模块，读取桌面端登录凭据并调用上游接口，
把以下工具暴露给 Trae 的 agent：

| 工具 | 作用 | 消耗积分 |
| --- | --- | --- |
| `wb_models` | 模型目录（id / 上下文 / 积分倍率 / 能力） | 否 |
| `wb_chat` | 单轮对话，返回回答全文 | 是（倍率见 wb_models） |
| `wb_credits` | 剩余积分、套餐明细、过期提示 | 否 |

## 前置条件

- 已安装并登录 WorkBuddy 桌面端（凭据在
  `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`）。
- Node.js >= 22.19。
- 首次构建：`npm install && npm run build`。

## 冒烟测试（不经 MCP，直接验证全链路）

```
npm run smoke
```

会依次输出：登录态 → 模型目录 → 一条真实对话回答 → 剩余积分。
（`wb_chat` 那一步会花极少量积分。）

## 注册到 Trae

工作区级（只在本工作区可用）：在项目根目录建 `.trae/mcp.json`：

```json
{
  "mcpServers": {
    "workbuddy": {
      "command": "node",
      "args": ["E:\\Traeproject\\workbuddy-trae-bridge\\lib\\mcp-server.js"]
    }
  }
}
```

全局级（所有工作区可用）：把同样的 `workbuddy` 条目加进
`C:\Users\80676\.trae-cn\mcps` 对应的全局 MCP 配置里。

保存后重启 Trae / 重载 MCP，即可在 agent 对话里调用 `wb_models` / `wb_chat` / `wb_credits`。

## 环境变量（可选）

- `WORKBUDDY_AUTH_FILE`：桌面端凭据文件路径（默认自动发现）。
- `WORKBUDDY_APP_EXECUTABLE`：WorkBuddy.exe 路径（解密加密凭据需要；默认从注册表自动发现）。
- `WORKBUDDY_CN_BASE`：CN 网关覆盖。

## 风险与限制

- **非官方客户端**：以 WorkBuddy 的协议头直接调用上游接口，接口变更或风控升级可能随时失效；
  请求带 11128 渠道门检测，内置了与原插件相同的改写/扰动处置梯，但不保证永远有效。
- **账号风险自担**：腾讯可能检测并限制此类非官方调用，请自行评估。
- `wb_chat` 为**单轮**对话：每次调用独立，不带历史上下文；需要多轮时由 agent 自行拼接。
- 只实现了模型目录 / 对话 / 积分三个只读+对话工具；图片生成、视频生成、签到等未接入。

## 许可

核心协议模块来自 dsh-connect-workbuddy（MIT）。本项目同样以 MIT 发布，见 LICENSE。

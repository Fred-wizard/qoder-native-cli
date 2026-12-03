# Qoder Native CLI for Magpie

面向 Magpie 的国际版 `qoder` 供应商预览。模型生成使用官方 Qoder Agent SDK 和 Qoder CLI。登录、模型目录和额度等供应商功能沿用 Magpie 社区插件。

## 会话和工具

- 同一会话复用一个 Qoder SDK 查询。调用端执行工具，桥将工具结果按调用 ID 交回正在等待的原生会话。
- 首次发送提示词之前，核对 Magpie 和 CLI 的账号 UID，并检查原生模型是否可用。
- 思考和正文分别输出。流式请求通过 SSE 注释接收官方 `queued` 和 `ready` 事件，失败保留 SDK 的错误码和错误说明。
- 会话保存在当前进程中。插件重载或会话空闲五分钟后，未完成的工具回传需要从调用端重新发起一轮。

## 本地安装

需要 Node.js 22 或更新版本、Magpie，以及用同一个国际版 Qoder 账号登录 CLI 和 Magpie。安装依赖、运行测试，再将本地目录加入 Magpie。

```powershell
npm ci
npm test
magpie plugin add (Get-Location).Path
magpie plugin use (Get-Location).Path qoder
```

社区插件同时提供 Qoder CN 和 QwenWork。需要这些供应商时，保留社区插件并只把 `qoder` 指向本预览。

## 验证状态

自动化测试覆盖工具定义、工具结果归属、原会话续轮、账号校验和官方排队事件。已用官方 CLI 完成本地 MCP 工具发现、调用和结果返回。`qmodel_latest` 实测仍处于上游 `p4` 排队，真实模型发起的两轮工具往返待放行后验证。

当前桥接支持 Chat Completions 和 Messages 的文本、常规工具和思考输出。强制工具选择、结构化输出和显式禁用并行工具调用的请求会返回兼容性错误。

## 来源

- [Qoder Agent SDK](https://docs.qoder.com/zh/cli/sdk/references-typescript)
- [Qoder Agent SDK MCP 集成](https://docs.qoder.com/zh/cli/sdk/mcp)
- [Magpie 社区 Qoder 供应商](https://github.com/magpie-community/plugins/tree/main/packages/qoder)
- [会话回传所参考的 WorkBuddy Native](https://github.com/Fred-wizard/workbuddy-ai-native)

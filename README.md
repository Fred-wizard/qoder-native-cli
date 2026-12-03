# Qoder Native CLI for Magpie

面向 Magpie 的国际版 `qoder` 供应商预览。模型生成使用官方 Qoder Agent SDK 和 Qoder CLI。登录、模型目录和额度等供应商功能沿用 Magpie 社区插件。

## 会话和工具

- 同一会话复用一个 Qoder SDK 查询。调用端执行工具，桥将工具结果按调用 ID 交回正在等待的原生会话，并保留随附的工作目录等上下文。
- 有客户端会话标识、历史一致且其他会话参数相同时，下一条用户消息可在原会话内切换模型。已开始的工具轮继续使用发起该轮的模型。
- 首次发送提示词之前，核对 Magpie 和 CLI 的账号 UID，并检查原生模型是否可用。
- 思考和正文分别输出。流式请求通过 SSE 注释接收官方 `queued` 和 `ready` 事件，失败保留 SDK 的错误码和错误说明。
- 有客户端会话标识的对话开启官方 CLI 本机持久化。插件重载或进程关闭后，会核对已完成轮次的历史指纹和 CLI 会话记录，再按原生 ID 恢复，只提交新增消息。
- 桥接索引只写到 `$XDG_STATE_HOME/magpie/qoder-native-cli`（默认 `~/.local/state/magpie/qoder-native-cli`），内容为会话 ID、历史指纹和完成标记。对话由 Qoder CLI 自己保存在本机。中断工具轮的现场调用由原进程持有，完成结果可按调用端提供的历史恢复上下文。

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

自动化测试覆盖工具回传、同会话切模、重启后增量续聊、账号校验和官方排队事件。已用真实 CLI 验证原生会话落盘、按同一 ID 恢复、恢复后切模，以及本地 MCP 工具调用和结果返回。`qmodel_latest` 实测仍处于上游 `p4`，真实模型发起的两轮工具往返待放行后验证。

当前桥接支持 Chat Completions 和 Messages 的文本、常规工具和思考输出。强制工具选择、结构化输出和显式禁用并行工具调用的请求会返回兼容性错误。

## 来源

- [Qoder Agent SDK](https://docs.qoder.com/zh/cli/sdk/references-typescript)
- [Qoder Agent SDK MCP 集成](https://docs.qoder.com/zh/cli/sdk/mcp)
- [Magpie 社区 Qoder 供应商](https://github.com/magpie-community/plugins/tree/main/packages/qoder)
- [会话回传所参考的 WorkBuddy Native](https://github.com/Fred-wizard/workbuddy-ai-native)

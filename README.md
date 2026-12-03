# Qoder Native CLI for Magpie

面向 Magpie 的国际版 `qoder` 供应商预览。模型生成使用官方 Qoder Agent SDK 和 Qoder CLI。登录、模型目录和额度等供应商功能沿用 Magpie 社区插件。

## 会话和工具

- 同一会话复用一个 Qoder SDK 查询。调用端执行工具，桥将工具结果按调用 ID 交回正在等待的原生会话，并保留随附的工作目录等上下文。
- 活动工具轮按原账号、客户端会话和完整的待处理调用 ID 集合接收结果。调用端裁剪历史或更新上下文时，结果仍交回发起工具的原生会话与模型。
- 有客户端会话标识、历史一致且其他会话参数相同时，下一条用户消息可在原会话内切换模型。已开始的工具轮继续使用发起该轮的模型。
- 首次发送提示词之前，核对 Magpie 和 CLI 的账号 UID，并检查原生模型是否可用。
- 思考和正文分别输出。流式请求通过 SSE 注释接收官方 `queued` 和 `ready` 事件，失败保留 SDK 的错误码和错误说明。
- 有客户端会话标识的对话开启官方 CLI 本机持久化。插件重载或进程关闭后，会核对已完成轮次的历史指纹和 CLI 会话记录，再按原生 ID 恢复，只提交新增消息。
- 桥接索引分别保存最后完成轮和进行中轮。索引写入 `$XDG_STATE_HOME/magpie/qoder-native-cli`，默认位置为 `~/.local/state/magpie/qoder-native-cli`。索引包含原生会话 ID、历史指纹、轮次阶段和工具调用 ID。Qoder CLI 在本机保存对话正文。
- 旧版索引中的完成记录仍可恢复。旧版进行中记录缺少轮次、配置或工具证据时，升级后保留待核对状态，不把缺字段当作没有执行。

## 断线恢复与重传

DSH 可以通过 [会话请求头插件](integrations/dsh-magpie-session.mjs) 向本机 Magpie 发送稳定会话 ID。将插件的绝对文件 URL 加到 DSH profile 的 `cordis.patch.yml` 插入项。该插件使用 `llm-pi-ai/request-headers`，只处理本机 3425 端口，普通对话和工具回传携带原始 DSH 会话 ID；压缩请求使用独立的 `dsh-compaction:` 前缀，避免与主会话的活动工具轮冲突。新聊天使用自己的 ID，续聊保留同一 ID。

```yaml
- insert:
    - id: magpie-session-identity
      name: file:///your-checkout/integrations/dsh-magpie-session.mjs
```

- 使用具名会话。对同一轮的传输重试使用相同的 `Idempotency-Key` 和请求体。每个具名账号与聊天保留最近 32 个操作回执；相同操作键必须携带相同请求，运行配置不再改变逻辑聊天归属。已完成的重传返回 `qoder_turn_already_completed`，已失败的重传返回 `qoder_turn_already_failed` 和原错误码。调用端主动发起新操作时使用新键。
- 如果返回 `qoder_turn_outcome_unknown`，用同一账号、会话和参数发送原请求，并加 `x-qoder-recovery: inspect`。响应提供最后完成位置、进行中轮、待核对的原工具调用 ID 和 SDK 查到的记录状态。检查请求不调用模型。
- 如果断线发生在工具结果提交前，原调用 ID 和历史都匹配的结果可以继续作为历史。原进程还在时，工具结果直接交给原生查询。如果结果的提交状态仍不明，先查调用端和 Qoder 的记录。CLI 已保存的终止回复与调用端历史相符时，可以恢复原生会话再发下一轮。
- 确认需要从最后完成轮另起原生查询时，发送一条新的用户消息，带 `x-qoder-recovery: restart`、检查结果中的 `x-qoder-recovery-message-id` 和 `x-qoder-recovery-generation`。有未核对工具的轮次不能直接 restart。请求历史要匹配最后完成轮，使用新的幂等键。桥接不会代替客户端重复执行待核对的工具动作。
- 设置 `MAGPIE_QODER_TRACE=1` 可记录 SDK 提交、附带历史消息数量、恢复、重复抑制和待核对事件。事件包含状态、计数及原生标识，正文和凭证不写入追踪。

完整状态表、独立回执账本、配置快照、只读 inspect、条件恢复及受控升级规则见 [会话生命周期](docs/session-lifecycle.md)。历史图片保持原生图片块。结果摘要冲突、代次变化和不同旧索引中的未结算操作会在生成前被拒绝，保留原始证据。

运行 `npm run test:reliability` 可回放固定种子、历史图像帧及跨进程故障。运行 `node scripts/measure-reliability.mjs` 可输出离线 SDK 合同的提交、恢复和工具次数。该计数不是官方 CLI 的完整 HTTP 请求数。

## 本地安装

需要 Node.js 22 或更新版本、Magpie，以及用同一个国际版 Qoder 账号登录 CLI 和 Magpie。安装依赖、运行测试，再将本地目录加入 Magpie。

```powershell
npm install
npm test
magpie plugin add (Get-Location).Path
magpie plugin use (Get-Location).Path qoder
```

社区插件同时提供 Qoder CN 和 QwenWork。需要这些供应商时，保留社区插件并只把 `qoder` 指向本预览。

## 验证状态

自动化测试覆盖工具回传、同会话切模、重启后增量续聊、账号校验和官方排队事件。已用真实 CLI 验证原生会话落盘、按同一 ID 恢复、恢复后切模，以及本地 MCP 工具调用和结果返回。之前的 `qmodel_latest` 探针曾返回上游 `p4`。这属于历史探针结果，不能代表当前模型或账号状态；新架构的真实上游验收以发布产物附带的探针报告为准。

`npm test` 还包含 Codex 和 DSH 对应的桥接协议用例，以及发送前、工具执行后回传前和完成记录写入前三类断线用例。设置 `QODER_BASELINE_ENTRY` 指向旧版 `src/native.mjs`，运行 `node --test --test-name-pattern 'closed-session retry' test/contract.test.mjs`，可比较同一脚本发送给 SDK 的消息、重复提交和带旧历史的次数。

当前桥接支持 Chat Completions 和 Messages 的文本、常规工具和思考输出。强制工具选择、结构化输出和显式禁用并行工具调用的请求会返回兼容性错误。

## 来源

- [Qoder Agent SDK](https://docs.qoder.com/zh/cli/sdk/references-typescript)
- [Qoder Agent SDK MCP 集成](https://docs.qoder.com/zh/cli/sdk/mcp)
- [Magpie 社区 Qoder 供应商](https://github.com/magpie-community/plugins/tree/main/packages/qoder)
- [会话回传所参考的 WorkBuddy Native](https://github.com/Fred-wizard/workbuddy-ai-native)

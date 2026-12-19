# dsh-subagent-budget

给 DeepSeek Harness 的本地子代理加上「预算 + 自动交接接力」。

一个子代理累计消耗触到上限后，插件让它在当前停顿点收尾，并留下一份交接摘要；
子代理结束这次运行后，插件自动启动一个继任子代理，把原始任务和交接摘要交给它继续。
适用于长时间运行的 worker、动态队列 worker、批量校对/审计等会越跑越大的子代理任务。

适配版本：DSH 0.3.0-rc.4（桌面端 44.11.5）。无第三方依赖。

GitHub 仓库：<https://github.com/shihouyu/dsh-subagent-budget>（MIT License）。
包名 `@local/dsh-subagent-budget` 是本机 `Add plugin` 时使用的本地名；通过 GitHub 获取时直接使用仓库目录即可。

## 安装

在 DSH 的 **Plugins** 页面选择 **Add plugin**，把本目录
（`dsh-subagent-budget`，含 `package.json` 的目录）作为本地插件加入即可。
生效范围是整个 desktop profile，新会话与现有会话在插件热加载后都生效。

## 默认配置

默认值写在 `cordis.patch.yml` 的 `config` 里：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 完全关闭 |
| `maxDurationMinutes` | `60` | 每代子代理的**活跃**时长上限；只累计 running 时间，空闲等待不计。`0` 关闭 |
| `maxTotalTokens` | `0` | 累计计费 token 上限：每次 `assistant/message.usage` 的 `totalTokens`（没有时用 input+output+cacheRead+cacheWrite）。`0` 关闭 |
| `maxSteps` | `0` | 累计模型回复步数上限（`assistant/message` 事件数）。`0` 关闭 |
| `graceSeconds` | `120` | 发出收尾指令后等待多久仍没结束就强制 `interrupt`（最小 5） |
| `maxRotations` | `5` | 一条接力链最多启动几个继任者；`0` 表示不接力 |
| `tickSeconds` | `15` | 定时检查时长预算的间隔 |
| `maxHandoffChars` | `8000` | 交接摘要最多保留的字符数 |
| `logFile` | `$DSH_HOME/plugins-data/dsh-subagent-budget/events.log` | 事件日志；`""` 关闭文件日志 |

## 操作界面

安装后在 **设置 → 子代理预算（Subagent budget）** 打开：

- 开关与 7 个阈值输入框（活跃时长、Token、步数、宽限、最多接力、检查间隔、交接摘要上限）；
  **保存** 会通过 `configEditor` 写回 profile 配置层，插件随即热重载，无需重启 DSH；
  **恢复默认值** 只改表单，仍需点保存。保存后如果值未在几秒内变回来，页面会提示失败原因。
- **监控中的子代理**：每 2 秒刷新，显示名字、代数、状态（进行中/收尾中）、
  token / 步数 / 活跃时长，以及相对上限的进度条（超过 80% 变黄、到线变红）。
- **最近事件**：最近 12 条插件日志（触线、交接、强制中断、失败等）。
- 页面底部显示事件日志路径。

配置不通过界面时也可以直接改插件行 `config`；`enabled: false` 时界面的状态与保存接口仍可用
（可以在设置页重新打开开关）。

## 交接怎么工作

1. 任一预算触线 → 以子代理树根（通常是 `lead`）身份向子代理发送收尾指令。
2. 子代理应在回复里输出 `HANDOFF` 摘要；若回复中出现 `TASK_COMPLETE`，则结束整条链，不启动继任者。
3. 子代理这次运行结束（`subagent/end`）→ 插件取它的最后一条助手回复作为交接摘要，
   启动继任者：相同 `provider`、`label`、`cwd`、`agentPreset`、模型路由，名字为
   `<原基础名>-r<代数>`，初始 prompt = 交接摘要 + 原始任务 + 接力要求。
4. 继任者是全新的上下文与全新的预算；最多 `maxRotations` 次。
5. `graceSeconds` 内没收尾 → `ctx.subagents.interrupt(childId, {kind:'user'})`，
   之后仍会用其最后一条助手消息（或占位说明）尝试接力。

## 细节与限制

- 只监控本地可续跑子代理（`subagent/start` 中 `info.local === true`）。
  Codex / Claude Code / ACP / SDK 等外部子代理不在范围内。
- `workflow` 的 `agent()` 子代理会被排除（它们的调用方需要原始子代理结果，
  自动替换成继任者会破坏调用方的等待关系）。
- 继任者需要直属父代理（`parentSessionId`）在线；父代理已不在了就不启动，只写日志。
- 交接摘要完全依赖子代理最后一条助手文本；如果它没按要求写摘要，摘要会变成普通输出或占位说明，
  继任者会被要求先核对工作区。`TASK_COMPLETE` 只是约定标记，模型不写就一定接力，一直不写就一直轮到上限。
- 续跑/重启：token 与步数在启动时会从子代理会话日志重算（仅统计该子代理自有事件，
  不含 fork 继承来的父历史），之后随 `session/event` 实时累加；活跃时长、代数在插件重载或 DSH
  重启后从 0 重新计。
- 没有 UI 或模型可见的状态工具；运行记录看日志文件。

## 自测

```powershell
node --test test/rotate.test.mjs
```

`test/ui.test.mjs` 覆盖 HTTP 状态/保存路由与配置校验，`test/client.test.mjs` 覆盖客户端模块与设置页插槽注册。
当前共 15 个用例全部通过。

## 界面验证状态

设置页面的客户端注册与宿主 HTTP 路由已用测试验证；页面在真实 DSH 窗口中的首次渲染
尚未由自动化验证（需要刷新一次页面让新的 Client bundle 生效）。

## License

[MIT](LICENSE)

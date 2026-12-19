# 子代理预算与自动接力

一个 Host 级 DSH 插件：给本地子代理设置累计预算；预算到达时让它在当前停顿点收尾，
留下一份交接摘要，然后自动启动一个继承原始任务和摘要的继任子代理。

## 适用场景

- 长时间运行的 worker：读代码、批量审计、批量校对、反复调用工具的子代理。
- 动态队列 worker：原流程要求「用满一段就停、下一个 worker 接着 claim」。
- 不想让某个子代理把上下文越滚越大、token 越用越多，又不想人工盯着轮换。

## 预算口径

| 字段 | 默认 | 口径 |
|---|---|---|
| `maxDurationMinutes` | `60` | 活跃时长：只累计子代理 `running` 的墙钟时间，空闲等父消息不计 |
| `maxTotalTokens` | `0`（关） | 每次 `assistant/message` 的 `usage.totalTokens`，缺失时取 input+output+cacheRead+cacheWrite |
| `maxSteps` | `0`（关） | `assistant/message` 事件数（模型回复步数，不是工具调用次数） |
| `graceSeconds` | `120` | 收尾指令发出后的宽限；超时仍 running 就 `interrupt` |
| `maxRotations` | `5` | 最多自动启动几个继任者 |
| `tickSeconds` | `15` | 时长预算的定时检查间隔 |
| `maxHandoffChars` | `8000` | 交接摘要最大字符数，超出截断 |
| `enabled` | `true` | 改为 `false` 关闭本插件 |
| `logFile` | 见下 | 事件日志路径；空字符串关闭 |

配置来自插件行 `config`（`cordis.patch.yml` 里的默认值），重载插件后生效。
事件日志默认写到 `$DSH_HOME/plugins-data/dsh-subagent-budget/events.log`
（`DSH_HOME` 未设置时是 `~/.dsh/plugins-data/dsh-subagent-budget/events.log`）。

## 工作流程

1. 每次本地子代理 `subagent/start` 时开始监控它；token 与步数通过子代理会话的
   `session/event` 实时累加，时长按 `agent/status` 与 `subagent/start|end` 累计。
2. 任一预算触线（且在 running）→ 由子代理树根（通常是 `lead`）向它发送一条收尾消息：
   完成手头小步、不要开始新任务、按 `HANDOFF` 格式输出交接摘要并结束；
   若确认任务全部完成则只回复一行 `TASK_COMPLETE`。
3. 子代理结束本次运行（`subagent/end`）：
   - 最后一条助手回复含 `TASK_COMPLETE` → 不接力，链结束。
   - 否则取最后一条助手回复作为交接摘要，用相同 `provider`、`label`、`cwd`、
     `agentPreset`、模型路由（`agentOptions`）启动继任者，名字 `<基础名>-r<代数>`；
     继任者 prompt 含「交接摘要 + 原始任务 + 接力要求」，上下文与预算都是全新的。
   - 启动失败会重试名字（最多 3 次）；仍失败则写日志并结束。
4. 达到 `maxRotations` 后不再启动继任者。

宽限（`graceSeconds`）到期子代理仍 running → 以用户权限调用
`ctx.subagents.interrupt(childId, { kind: 'user' })`；结束之后仍尝试用其最后一条助手消息接力。

## 操作界面

在 **设置 → 子代理预算** 打开设置页：

- 修改开关与 7 个数值阈值；点 **保存** 后宿主通过 `configEditor.edit` 写回 profile
  配置层并热重载插件（页面在几秒内确认新值已生效；失败会显示原因）。**恢复默认值**
  只改表单。
- **监控中的子代理** 列表每 2 秒刷新：名字、代数、状态（进行中/收尾中）、
  token、步数、活跃时长与相对上限的进度条（≥80% 黄色，到线红色）。
- **最近事件** 列出最近 12 条宿主日志（触线、交接、强制中断、失败等）。
- 宿主提供两个要求已认证 peer 的同源路由：
  `GET /__dsh-subagent-budget/status`（当前配置、监控列表、最近事件、是否可编辑）与
  `POST /__dsh-subagent-budget/config`（校验并保存配置）。`enabled: false` 时路由仍注册，
  因此可以在页面重新打开。

## 限制

- 只监控本地可续跑子代理（`subagent/start` 的 `info.local === true`）。
  Codex / Claude Code / ACP / SDK 等外部执行不在范围内。
- `workflow` 的 `agent()` 子代理被排除，避免把调用方等待的原始结果替换成继任者。
- 继任者需要直属父代理在线，且需要原 `provider` 仍注册；否则只写日志不接力。
- 交接摘要是「最后一条助手回复」。如果模型没有按提示写摘要，继任者拿到的就是普通回复或占位说明。
  `TASK_COMPLETE` 是约定标记，模型不写就会继续接力，直到 `maxRotations` 用尽。
- token 与步数在建立监控时从该子代理会话日志重算（只算它自己的事件，不含 fork 继承的历史），
  之后实时累加。活跃时长与代数在插件重载 / DSH 重启后从 0 重计。
- 没有模型可见的状态工具。界面只在设置页，不提供独立侧边栏面板或聊天内控件。
- 每次收尾会多发一条模型请求（收尾回复）并消耗该次 token；接力后的继任者从新上下文重新热身。

## 验证

逻辑用 `node --test test/rotate.test.mjs` 的 8 个用例覆盖（mock 的 Cordis ctx 与服务）：
token / 步数 / 时长触发、收尾消息、继任者参数与 prompt、TASK_COMPLETE 终止、
预算未到不动作、workflow 排除、父代理缺失不接力、旧 runId 的迟到 end 不提前接力。

`test/ui.test.mjs`（6 个）覆盖状态/保存路由、配置校验、关闭状态仍可访问；
`test/client.test.mjs` 覆盖客户端模块注册 `settings.section` 插槽与中英文元数据。

2026-12-19 真实桌面 profile 实测（临时 `maxTotalTokens=1`、`maxRotations=2`、`graceSeconds=30`）：
`budget-test` 在第 1 步后触线并输出 HANDOFF → 自动启动 `budget-test-r1` → 再次触线并输出
HANDOFF → 自动启动 `budget-test-r2` → 达到代数上限后不再接力。日志确认了触线、收尾、
交接摘要传递与上限停止；测试后已恢复默认配置并清理测试文件。

设置页已在本机 profile 重载：宿主日志出现两个 HTTP 路由注册记录；客户端模块与页面渲染
在真实浏览器/桌面窗口中的视觉验证尚未完成（需刷新页面并由用户或授权后的界面检查）。

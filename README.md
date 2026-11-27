# dsh-fleet

把一条长任务拆成三级作业，让最贵的模型只做它该做的事：说话、决策、汇报。

## 为什么需要它

真实场景（跑 RTL debug、盯仿真）里，如果主会话自己跑仿真、自己改 RTL，会发生三件事：

1. 最贵的模型在干最便宜的活
2. 前台被占住，你没法插话问进度，它也没空回答
3. 仿真日志、波形、几十轮 diff 全部堆在最该保持干净的上下文里

第 3 点是根本问题，不是附带的。上下文工程里有个说法：**隔离优于压缩** —— 让子代理把中间过程全吃在自己的上下文里，只回几百 token 的结论，比事后压缩强，因为压缩是有损补救，而隔离从一开始就没让噪音进来。

## 三层

| 层 | 是谁 | 干什么 | 看得见的工具 |
|---|---|---|---|
| **L0** | 主会话 | 和你对话、拆工作流、汇报全线进度 | `fleet_plan` `fleet_dispatch` `fleet_status` |
| **L1** | 每个工作流一个子代理 | 做修复计划、派 L2 干活、收 L2 汇报后**改计划** | `work_plan` `task_dispatch` `pair_review` `work_status` |
| **L2** | 执行子代理 / 审核子代理 | 真的改代码、跑仿真 / 独立审核 | 无 |

工具靠 session header 的 `delegationDepth` **按层级自动出现**：L0 看不到 L1 的工具，L2 看不到任何插件工具。没有「主会话顺手把活干了」的路径。

## 一条完整流水线

```
你：给个目标
 └─ L0  fleet_plan        拆成 workstream（按能并行、不碰同一批文件来拆）
     └─ L0  fleet_dispatch   启动 L1（异步，立刻返回）
         └─ L1  work_plan      登记修复计划，每步带两个审核角度
             └─ L1  task_dispatch  派 L2 执行（异步）
                 └─ L2  干活，回来交报告
             └─ L1  pair_review    双审：同一目标、两个角度、两个模型、并行
                 ├─ pass    → 这一步完成
                 ├─ fail    → L1 改计划、重新派
                 └─ disputed → L1 裁决
你：进度？
 └─ L0  fleet_status    台账 + 子代理活跃状态，不花模型调用
```

## 关键设计

**L1→L2 是异步的（Assign，不是 Handoff）**
仿真跑 40 分钟不占 L1 的回合。`task_dispatch` 立刻返回，L2 的报告之后以消息形式唤醒 L1。开源实现里 [CLI Agent Orchestrator](https://github.com/awslabs/cli-agent-orchestrator) 把这种区分叫 Handoff / Assign，这里统一用 Assign。

**进度汇报不花模型钱**
`fleet_status` 直接从插件台账 + `subagents.listDescendants` 的活动状态聚合。你问「跑到哪了」，L0 调一次就答，不需要挨个去问子代理。

**每层只回有界结论**
L2 的完整上下文留在 L2，L1 只拿摘要；L1 的完整计划留在 L1，L0 只拿计数和结论。这是 Anthropic 多代理研究系统给的经验：子代理只回压缩后的结论，中间过程不回流（[来源](https://www.anthropic.com/research/multi-agent-research-system)）。

**双审是 L1 的事，不是 L0 的事**
每个 L2 步骤完成后过两个审核子代理：同一目标、两个不同角度、不同模型。`conflicts` 单独标出「一个报了问题、另一个在同一个文件上什么都没报」的位置 —— 这是合并策略看不见的一类失败。

`conflicts` 旁边永远带一个 `conflictCheck`：只有 `complete` 才表示两个审核都真的交付了，此时空列表才等价于「没有分歧」。审核没起来时它是 `incomplete`，空列表**不**代表干净。`fleet_status` 每行也带这个字段。

执行者的报告写进 `step.summary`，上限 8000 字符；被截断时 `summaryTruncated` 为 true，此时要完整结论得去子会话日志里看。

**判定依据是结构化的，不是口号**
模型倾向于用固有印象代替核对。这里做了两处结构：

1. `work_plan` 的每一步登记 `sources`（文件:行号 / 手册章节 / 原理图页）。执行子代理的报告必须逐条带出处，审核子代理被要求**打开每个出处核对**，对不上就是 finding，没出处就是 finding。
2. 审核结果带 `grounded: verified | partial | unverified`。**给 `pass` 但承认 `unverified` 的，在 `normalizeVerdict` 里被确定性降级为 `uncertain`** —— 于是「没核对」产生的是争议，不是通过。这条没有任何措辞能绕回去。

**拆分规模由 L0 在计划时决定**
简单修复就该是一个工作流、几步；只有真正能并行、上下文会互相污染时才拆多个。不做「为了用满框架而拆」。

## 控制与观测

| 工具 | 作用 |
|---|---|
| `fleet_status` | 进度表。台账 + 子代理活跃状态聚合，不花模型调用 |
| `fleet_stop` | 停掉一个工作流：中断它的负责人并置为 blocked，之后不会再往它下面派活 |
| `fleet_usage` | 按**模型**和**角色**统计 token 用量，含已结束的会话 |
| `fleet_check_models` | 真探针检测每个授权模型能不能跑（404 / 额度 / 授权都会现形），然后弹三个选择框让你给 lead / executor / reviewer 分配模型。选择只对本 fleet 内存生效，重启即恢复静态配置 |

`fleet_usage` 回答的是这套设计的核心问题：钱到底花在哪。它按 provider/model 和 root/lead/executor/reviewer 两个维度汇总，所以你能直接看出贵模型是不是真的只在规划和说话。数据来自 `sessionQuery.readSession()`，因此**已结束的子代理会话也算得进去**，不受存活状态限制；读不出的会话会被跳过并记在 `note` 里。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `subagentProvider` | `spawn` | 子代理后端 |
| `leadRoutes` | `[]` | L1 用模型，按工作流顺序轮转；空则继承 L0 |
| `reviewRoutes` | `[]` | 两个审校的模型，按角度顺序分配；空则继承 L1 |
| `executorRoutes` | `[]` | **L2 执行者**用模型，按步骤顺序轮转；空则继承 L1。最底层跑小模型就配这里 |
| `requireDistinctReviewers` | `false` | 为 `true` 且两位审校是同一模型时，把该步判定降为 fail；`false` 则同一模型仍跑两个角度 |
| `policy` | `unanimous` | 两票全过 / 只拦 blocker |
| `maxConcurrentWorkstreams` | `4` | 同时跑的工作流上限 |
| `maxConcurrentReviewers` | `6` | 审校并发上限；`cordis.patch.yml` 示例下调到 4，与 workstream 之和 ≤ 8 |
| `reviewTimeoutMs` | `900000` | 单个审校超时（ms） |
| `toolTimeoutMs` | `1200000` | 单个 L1/L2 工具调用超时（ms） |
| `executionTimeoutMs` | `1800000` | 单个执行步骤总时限（ms） |
| `maxFindings` | `6` | 每个审校回传的 finding 上限 |
| `maxStepAttempts` | `3` | 同一步骤最多派发几次；超了自动标 blocked 并拒绝再派 |
| `startRetryAttempts` | `3` | 启动子代理失败后的重试次数（1..8），由 `startRetryDelayMs` 控制退避 |
| `startRetryDelayMs` | `1000` | 启动重试的基准退避（ms），每次 ×(attempt+1)；钳制 100..30000 |
| `requirePlanApproval` | `false` | 开工前先把工作流清单给你确认 |
| `usageMaxSessions` | `40` | `fleet_usage` 最多回放多少个会话日志 |
| `probeTimeoutMs` | `60000` | `fleet_check_models` 单模型探针超时 |

并发预算：`maxConcurrentWorkstreams + maxConcurrentReviewers ≤ @deepseek-ai/dsh-subagent 的 maxActiveSubagents`（默认 8）。超限是同步 reject，插件会退避重试 4 次。

## 已知限制

- **台账落盘但不做迁移**：快照写到 `<工作目录>/.dsh/fleet/<根会话>.json`，Host 重启后自动恢复。但如果会话的工作目录被改过，快照会留在旧目录里。
- **软约束**：没有任何机制能阻止 L0 不调用 `fleet_plan` 就自己动手。这是工具路线的固有弱点；要硬拦得改成确定性钩子。
- **层级判定依赖 `delegationDepth`**：如果某个会话没有这个字段，插件会退到「树根 = L0，派发记录 = L1」，都不匹配则不给任何工具（宁可不给，也不给错）。
- **L2 的模型**：由 `executorRoutes` 指定，空则继承 L1。
- **尝试上限可以被换 brief 绕过**：改了 brief 就重置计数，因为那算另一个方案。这是判断权交给 L1 的地方。

## 和另外两个包的关系

- `dsh-session-keeper`：负责会话命名，独立，可选
- `dsh-pair-review`：**已被本包取代**，两个包都提供 `pair_review`，同时安装会工具重名冲突。只装 `dsh-fleet`

## 安装

仓库地址：`https://github.com/lakabuji-arch/dsh-fleet`

从源码安装（推荐，其他机器通用）：

```
git clone https://github.com/lakabuji-arch/dsh-fleet
plugin_manager install_bundle  →  target: <clone 出来的 dsh-fleet 目录>
```

本机（正在 dsh-fleet 目录里开发）也可以直接：

```
plugin_manager install_bundle  →  target: D:\prj\dsh\dsh-fleet
```

装完必须验证的第一件事：在 L0 里 `cordis_inspect_query` 看工具列表，确认 `fleet_*` 在、`work_*` 不在；派一个 L1 后再看那个子代理会话，确认反过来。

## 测试

```
node --test tests/
```

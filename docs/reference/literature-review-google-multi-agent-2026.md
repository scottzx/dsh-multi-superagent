---
title: "文献综述：Google 2025–2026 多智能体编排架构演进、实证规律与对 dsh-superagent 的启示"
author: "dsh-superagent PM"
published: "2026-12-03"
archived_at: "2026-12-03"
capture_mode: "synthesis_from_archived_primary_sources"
---

# 文献综述：Google 2025–2026 多智能体编排架构演进、实证规律与对 `dsh-superagent` 的启示

## 摘要

本综述系统梳理了 [docs/reference/](./README.md) 归档的 **14 篇一手技术文献**（2025 年 12 月至 2026 年 12 月，覆盖 Google Developers Blog、Google Research、Google Blog、Google DeepMind Model Card、Google Antigravity 官方博客与原始技术文档、`@googlecloud` X Article 及作者同日 Substack、官方 X 发布线程与 Datawhale 深度拆解），并穿透索引了其中引用的 **11 篇实证学术研究**。

核心结论可浓缩为一句话：**多智能体工程已经从“堆砌 Agent 数量的启发式试错”，演进为“模型分级 × 原生 Harness × 拓扑对齐 × 独立验证门禁”的定量系统科学。** 同一模型权重（Gemini 4 Neon）仅切换原生运行框架（Provider harness）即可让 `SWE-sweep` 得分从 `12.8%` 跃升至 `39.0%`（**3.05×**），而盲目在不适合并行的顺序任务或重叠代码区引入多智能体，则会使成功率暴跌 **30%–70%**、并将错误放大至 **17.2×**。

---

## 一、演进脉络：从编排图元到“模型 + Harness”一体化（2025.12–2026.11）

把归档文献按时间轴拼接，可以看到 Google 在过去一年内围绕多智能体完成了一条非常清晰的四段式演进：

```mermaid
flowchart LR
  S1["2025-12 ADK 8 模式<br/>多智能体微服务化图元"] --> S2["2026-01 Scaling 科学规律<br/>180 组实验破除越多越好"]
  S2 --> S3["2026-11 两周三连发<br/>Carbon+/swarm → Hydrogen+Orchestrator → Neon"]
  S3 --> S4["2026-11-19 5 模式实证汇总<br/>11 篇论文界定何时用多智能体"]
```

| 阶段 | 时间 | 代表文献 | 核心突破 |
| --- | --- | --- | --- |
| **1. 编排图元标准化** | 2025-12-16 | [ADK 多智能体模式指南](./google-developers-blog-multi-agent-patterns-adk.md) | 借鉴微服务思想，提出 `Sequential` / `Coordinator` / `Parallel Fan-Out` / `Hierarchical` / `Generator-Critic` / `Iterative Refinement` / `HITL` / `Composite` 8 类基础模式，强调 `session.state` 白板与子 Agent 精确描述 |
| **2. 定量扩展规律** | 2026-01-28 | [Towards a Science of Scaling Agent Systems](./google-research-scaling-agent-systems.md)（`arXiv:2512.08296` / *Nature Machine Intelligence*） | 在 3 大模型族、4 个 Agentic 基准、5 种拓扑上做 **180 组受控实验**，首次量化“顺序惩罚”“工具协调税”与“错误放大”，并给出 87% 准确率的拓扑预测模型 |
| **3. 模型 × 框架三连发** | 2026-11-10 ~ 11-18 | [Carbon & `/swarm`](./google-antigravity-blog-gemini-4-carbon-swarm.md)、[Hydrogen & `Orchestrator`](./google-antigravity-blog-gemini-4-hydrogen-orchestrator.md)、[Neon](./google-antigravity-blog-gemini-4-neon.md) 及 [官方文档](./google-antigravity-docs-swarm.md) | 10 天内补齐三档模型（旗舰 `Carbon` / 甜点 `Neon` / 高速执行 `Hydrogen`）与两类原生调度器（单会话双模型 `Orchestrator` + 集群 `/swarm`）；`/swarm` 上线两天开发者即启动数万集群 |
| **4. 编码实践实证收口** | 2026-11-19 | [`@googlecloud` X Article](./google-cloud-x-5-agent-orchestration-patterns.md) | YK Sugi (`@ykdojo`) 汇总 11 篇实证论文，把多智能体编码落地收束为 **5 种可组合模式 + 可直接复用 Prompt**，彻底反击“vibe orchestration” |

---

## 二、实证理论基石：多智能体何时增效、何时反噬？

所有归档文献反复指向同一个底线：**多智能体不是单智能体的无条件上位替代，收益严格取决于任务可分解性、写区隔离度、工具密度与外部确定性校验。**

### 2.1 多智能体扩展规律（Google Research & MIT）

Google Research 与 MIT 在 [google-research-scaling-agent-systems.md](./google-research-scaling-agent-systems.md)（预印本 `arXiv:2512.08296`，正式刊发 `doi:10.1038/s42256-026-01268-y`）中，首先明确了真正的 *agentic* 评测需同时具备三项特征：**持续多步环境交互**、**部分可观测下的迭代信息收集**、**基于环境反馈的自适应策略修正**。研究在 `Finance-Agent`、`BrowseComp-Plus`、`PlanCraft`、`Workbench` 四个基准上对比了五种规范拓扑（单智能体 `SAS` + `Independent` / `Centralized` / `Decentralized` / `Hybrid`），得出四条定量规律：

1. **对齐原则（可并行任务大幅增效）**：在子任务天然独立的 `Finance-Agent` 上，中心化协调（`Centralized`）相比单智能体提升 **+80.9%**（博客配图/摘要亦写作 `+81%` / `+80.8%`）。
2. **顺序惩罚（强依赖任务大幅退化）**：在每一步依赖前一步状态的 `PlanCraft` 规划基准上，**所有**多智能体变体均低于单智能体，跌幅达 **-39% 至 -70%**——通信开销切碎了推理上下文，挤占了真正解题的认知预算。
3. **工具-协调权衡（Tool-Coordination Trade-off）**：当任务可用工具数量上升（例如编码智能体挂载 `16+` 工具）时，多智能体之间的协调税呈非线性抬升。
4. **架构即安全防线（错误放大 Containment）**：完全独立的并行多智能体（无交叉检查）会将单点错误放大 **17.2×**；而引入中心编排器充当“校验瓶颈（validation bottleneck）”后，错误放大被压制在 **4.4×**。研究拟合出的预测模型（$R^2 = 0.513$）可基于任务可分解性与工具密度，为 **87%** 的未见任务配置准确选中最优拓扑。

### 2.2 编码协作的“协调诅咒”与独立验证的实证地图

`@googlecloud` 2026-11-19 X Article 及作者同日 Substack（[google-cloud-x-5-agent-orchestration-patterns.md](./google-cloud-x-5-agent-orchestration-patterns.md)）进一步把学术证据精确映射到软件工程的五大痛点，共串起 **11 篇实证文献**：

| 工程痛点 | 核心实证结论 | 原始文献 |
| --- | --- | --- |
| **同上下文自查失效** | 无外部反馈时模型极难纠正自身先前推理错误；且模型在评估时存在显著自偏，倾向偏爱自己生成的输出 | `arXiv:2310.01798`（Google DeepMind）<br>`arXiv:2404.13076` |
| **重叠代码编辑冲突** | 覆盖 12 个主流开源库、652 个真实协作编码任务的 `CooperBench` 证明：两个智能体修改重叠代码区域时，成功率比单个智能体顺序完成两项任务低约 **30%** | `arXiv:2601.13295`（Stanford + SAP Labs） |
| **并行与顺序的剪刀差** | 独立财务推理最高 **+80.8%**；强顺序规划 **-39% 至 -70%**；另一项研究进一步指出，**小 bug 修复**中并行子智能体没有带来收益 | `doi:10.1038/s42256-026-01268-y`（`arXiv:2512.08296`）<br>`arXiv:2610.10263` |
| **有/无自动校验的采样上限** | DeepMind AlphaCode 开创生成+运行过滤范式；2024 年 *Large Language Monkeys* 显示，在**具备自动校验**的真实 GitHub 问题上，解决率可从单次 `15.9%` 持续攀升至 250 次的 `56%`；但若**缺少自动校验**，仅靠多数投票或打分模型会在约 100 次尝试附近见顶 | `arXiv:2203.07814`<br>`arXiv:2407.21787` |
| **主观任务的异构共识** | 综合多个不同模型输出优于单一前沿模型；异构多模型裁判团比单个大模型裁判更贴合人类判断 | `arXiv:2406.04692`<br>`arXiv:2404.18796` |
| **专职视角评审优于通用清单** | 1995 年经典人类评审实验表明，每人专注不同缺陷类型的团队比全员使用同一通用清单多发现约 **35%** 缺陷；LLM 裁判团研究验证了同一规律——分角色优于单裁判，全员同角色反而变差 | `doi:10.1109/32.391380`<br>`arXiv:2308.07201` |

### 2.3 五种实证编码模式 vs ADK 八模式统一对照

| YK Sugi 编码模式（2026-11） | 对应 ADK 图元（2025-12） | 核心机制 | 明确禁区 / 不适用条件 |
| --- | --- | --- | --- |
| **1. Separate Builder + Verifier** | `Generator & Critic` | 一人写码，另一**全新上下文只读**验证员审 diff/跑测试 | 极小改动或单测本身已覆盖全部验证时可自查 |
| **2. Split Work into Lanes** | `Parallel Fan-Out / Gather` | 按目录/模块/文件所有权分道并行，写边界互不重叠，完成后集成联调 | 强耦合、文件重叠、小 bug 修复（必须退回单线程） |
| **3. Best of N** | `Parallel` + 确定性评估门禁 | 同任务在 $N$ 个隔离 worktree 并行尝试，由自动化测试/eval 择优 | 缺少客观自动校验、需要人眼逐一判定的任务 |
| **4. Council of Models** | `Parallel` + 盲审综合器 | 多异构模型独立提案 → 隐藏模型名盲审打分 → 综合最优解 | 已有明确单测可裁决的确定性工程任务 |
| **5. Team of Reviewers** | `Parallel`（专项透镜）+ `Loop` | 多名只读评审员并行，每人单一视角（UX/简洁度/边界/安全），修完换新上下文复审 | 简单小改动（避免配额与延迟浪费） |
| *(单会话高频默认)* | `Sequential` / `Coordinator` / `HITL` | 单会话直接执行或双模型 `Orchestrator`；高危动作由人类审批门禁拦截 | 跨数十文件且可干净切分的大型改造 |

---

## 三、系统工程架构拆解：Google 的三层协同设计

如果说研究论文回答了“**为什么**”，那么 Google 2026 年 11 月在 Antigravity 和 Gemini 4 上线的产品体系回答了“**工程上怎么做**”。它不是单一功能，而是由 **模型分层、单会话双向交接、四档多智能体阶梯、`/swarm` 五层运行时** 构成的完整架构栈。

### 3.1 模型分层与四档推理预算（Thinking Levels）

Google 在 11 月 10–18 日将 Gemini 4 编码与 Agentic 矩阵彻底分层，且为 `Neon` 与 `Hydrogen` 补齐了 `Low / Medium / High / Extra (xhigh)` 四档推理预算（见 [Choose a model](./google-antigravity-docs-models-orchestrator.md)、[Neon Model Card](./google-deepmind-gemini-4-neon-model-card.md)、[Carbon Blog](./google-blog-gemini-4-carbon.md)、[Hydrogen Blog](./google-blog-introducing-gemini-4-hydrogen.md)、[Neon Blog](./google-blog-introducing-gemini-4-neon.md)）：

| 模型 | 角色定位 | 关键能力与经济性指标（均出自归档原文） | 典型分工 |
| --- | --- | --- | --- |
| **Gemini 4 Carbon** | 旗舰长时程深度推理 | CursorBench 4.0 #1、WANDR #1、AutomationBench #1；定价与 Argon 持平（`$2` 输入 / `$10` 输出 per M tokens）；MKA 排名 #2 且单任务成本低于榜首 6× 以上 | Coordinator、架构重构、高风险安全审计、对抗式验收 |
| **Gemini 4 Neon** | 日常复杂工程甜点（adapted from Carbon） | AA Intelligence Index `61`（`xhigh`，#3）、AA Coding Agent Index `58.6`（#1）、AutomationBench `56.3%`（#1）、GraphWalks 256k–1M BFS F1 `95.2%`；默认 `high` 单任务成本比 Carbon 低 **32%**；Terminal-Bench 4.0 作弊率 `0.0%`、编码捷径率 `2.45%`、Agent 越界/误行为 `0.09%`、诚实度通过率 `99.2%`、Gray Swan IPI 攻击成功率 `0.0%` | `Orchestrator` 默认规划模型；高频多文件重构、安全修复（SEC-bench Pro `90.5%`、CWE-bench v2 `70.7%`） |
| **Gemini 4 Hydrogen** | 高速轻量执行引擎 | AA Index `51`（`high`，超过 Argon 的 `50`；`xhigh` 达 `54`）；Terminal-Bench 4.1 `57%`（超过 3.8 Flash `18.2%` 三倍以上）；速度较 3.8 Flash 快 **2.5×**；捏造声明降低 **5× 以上** | `Orchestrator` 默认执行模型；大批量文件编辑、依赖升级、单测脚手架、高速并行 worker |

### 3.2 单会话双模型双向交接：`Orchestrator` 为何取代静态路由？

Antigravity 博客（[google-antigravity-blog-gemini-4-hydrogen-orchestrator.md](./google-antigravity-blog-gemini-4-hydrogen-orchestrator.md)）明确批评了业界常见的**静态前置模型路由器（static model router）**——它试图仅凭用户第一句提示词猜任务难度并把整轮任务静态路由给单一模型，但长时程 Agent 任务的真实复杂度往往是在执行中途才暴露的。

`Orchestrator`（[docs/models#orchestrator](./google-antigravity-docs-models-orchestrator.md)）的做法是在**同一会话、同一轮回复内**实现规划模型（默认 Neon，可选 Carbon / Claude Opus 5.5）与执行模型（默认 Hydrogen，可选 Neon / Claude Sonnet 5.5；甚至支持**同模型双档位**如 Neon `High` + Neon `Low`）的**双向状态交接**：

1. **只读规划**：规划模型先只读探查代码、消除歧义，写出具体实施计划，并**显式约定触发重规划的条件**；若只是问答或解释，规划模型直接作答不触发交接。
2. **高速执行**：执行模型接管检索、改文件、构建与跑测试。
3. **遇阻自动回交**：一旦触发预设摩擦条件——**同一验证步骤连续失败两次**、接口实际行为与预期不符、遇到计划未覆盖的设计取舍，或用户在执行中途发送新消息——控制权自动交回规划模型检查状态、修补计划后再交回执行模型。
4. **量化收益**：在 `Terminal-Bench 4.0 / 4.1` 上，Carbon + Hydrogen 组合取得接近单跑 Carbon 的任务成功率，同时平均**配额消耗降低 24%**、**完成速度提升 19%**。

### 3.3 四档多智能体编排阶梯（避免一刀切）

Antigravity 官方文档（[google-antigravity-docs-swarm.md](./google-antigravity-docs-swarm.md)）明确把多智能体使用场景切分为四档，核心维度是**“问题深（hard）还是广（broad）”**以及**时间跨度**：

| 编排模式 | 适用问题形态 | 典型时长 | 协作拓扑与工作区 | 验收机制 |
| --- | --- | --- | --- | --- |
| **Subagents** | 聚焦的旁路子任务（代码调研、浏览器检查、单测执行） | 秒级–分钟级 | 后台子会话汇报给主会话；默认共享工作区（可按需隔离） | 主会话自检回复 |
| **`/boost`** | **深且耦合的难题**（根因排查、竞态条件、算法优化、强耦合重构） | 秒级–小时级 | 迭代管道：实现 → 挑战/击破 → 修复 → 重验；多隔离上下文共享工作区 | 改进者主动试图击破前序解并跑真实测试 |
| **`/swarm`** | **广且可切分的任务**（多文件/多包改动、并行排查、多模块补测） | 分钟级–小时级 | Coordinator + 语义命名 workers + 共享追加式看板；默认共享或每工人独立 worktree | 专职只读 `@verifier`（可跨模型）审 diff 跑测试 |
| **`/teamwork`** | **长时程多里程碑工程**（全仓迁移、仿真、深度研究） | 小时级–天级 | `Sentinel` + `Project Orchestrator` + 独立项目目录 + 前置范围访谈 | `Critic` / `Challenger` / `Auditor` / `Success Auditor` 里程碑门禁 |

### 3.4 `/swarm` 五层工程架构细节

综合 Antigravity 官方文档（[google-antigravity-docs-swarm.md](./google-antigravity-docs-swarm.md)）与 Datawhale 对桌面端 `2.35.2` / CLI `agy 1.5.6` 的静态分析（[datawhale-google-antigravity-swarm-architecture.md](./datawhale-google-antigravity-swarm-architecture.md)），`/swarm` 把“上下文不污染、写区不打架、评审不自欺、异步不卡死”四个工程难题分解进了五层结构：

1. **指挥层（Coordinator）**：当前用户会话转任协调器，仅调用管理/看板工具（`swarm` / `post_message` / `read_board` / `swarm_wait`），**严禁直接写业务代码**，从而保持主会话上下文轻量、随时可响应用户问询或需求变更。
2. **通信层（Shared Append-Only Board + 零 Token 等待）**：
   - 所有沟通经由统一的只追加 `board.jsonl`（递增 `seq`），禁止成员私下点对点沟通，保证完整因果序与可审计性。
   - `board_cache.mjs` 通过校验 `inode` 与首尾字节，仅将 `since: lastSeq` 后的增量消息注入成员上下文，避免百条消息反复塞爆窗口；支持 `#parser` 等子频道与 `@#channel` 唤醒，并刻意拦截 `@#main` 防止误广播。
   - 空闲成员调用 `swarm_wait` 进入 `waiting` 态，**等待期间消耗 0 Token**，直到被 `@` 提及才唤醒；前端 App 与 CLI（`/swarm board` / `Alt+S`）同步提供 Board / Members / Graph 有向图时间线回放。
3. **执行层（命名语义 + 公开 Brief + 三种工作区 + 配额韧性）**：
   - 禁止 `worker-1` 等无语义泛称，强制按职责命名（`@parser`、`@api-tests`；同类分片用 `@fix-1..4`）。
   - 公开 Brief 写清三要素：**负责文件/目录、不得触碰的禁区、完成定义**；全员可见，从源头杜绝重叠写入。
   - 底层 Go 运行时提供三档隔离：`inherit`（只读/审计共享目录）、`share`（类 `git worktree` 共享 Git 对象、独立工作副本并行编辑构建）、`branch`（完整克隆，供高风险/依赖隔离任务）。移除（`kill`）工人会连带删除其工作副本，因此必须先合入再清理。
   - **配额耗尽治理**：成员触达配额后静默暂停而不死循环重试，协调器可通过 `model` 动作热切换该成员至其他模型并**保留其完整对话历史继续执行**。
4. **验收层（独立只读跨模型 `@verifier`）**：
   - 每 2–4 个执行工人配 1 名只读 `@verifier`，在全新上下文启动，无业务写权限，负责逐行审 diff、核验报告路径与行号、重跑测试/竞态检测（如 `go test -race ./...`），并可直接绑定与执行者**不同的模型族**做交叉审查；打回直接 `@` 对应工人修复，全部通过后向协调器签收。
5. **保障层（`@monitor` 防僵死 + `@narrator` 视图浓缩）**：
   - **`@monitor`**：每 3 分钟（`*/3 * * * *`）巡检；仅当任务未 `[done]` 且包括协调器在内的全员均陷入 `waiting`/`stopped` 时介入，识别五类停滞（提交忘 `@`、协调器未读新帖、被 `@` 未复、互等死锁、未派下一步）并精准唤醒唯一能破局的成员；同一停滞约 10 分钟（3 周期）仅提醒一次，连续 3 次无响应或看板 15 分钟（5 周期）无新帖则自动休眠，杜绝无限空烧配额。
   - **`@narrator`**：只读 `board.jsonl`、绝不发帖，将当前阶段、并行 workstreams、已完成目标与待人决策事项持续浓缩进 **`≤ 64 KB` 的 `view.json`** 驱动 UI 概览。

---

## 四、核心量化证据总表与方法论审视

### 4.1 跨文献量化指标汇总

| 评测 / 案例 | 对比维度 | 量化结果 | 来源 |
| --- | --- | --- | --- |
| **SWE-sweep**（跨仓多文件工程） | 极简 `Mini-SWE harness` vs 原生 `Provider harness` | **Gemini 4 Neon**: `12.8% → 39.0%` (**3.05×**)<br>**Claude Opus 5.5**: `3.6% → 10.1%` (**2.81×**)<br>**GPT-6.2 Sol**: `11.6% → 8.3%` (**0.72×，反而下降**) | [Neon Model Card](./google-deepmind-gemini-4-neon-model-card.md) |
| **Terminal-Bench 4.0 / 4.1** | `Orchestrator`（Carbon+Hydrogen）vs 单跑 Carbon；Hydrogen vs 3.8 Flash | 接近 Carbon 成功率同时 **配额 `-24%`、速度 `+19%`**；Hydrogen 单跑 4.1 达 `57%`（3.8 Flash 为 `18.2%`，>3×）；Neon 单跑 4.1 cheating-adjusted `65.2%` | [Hydrogen Blog](./google-antigravity-blog-gemini-4-hydrogen-orchestrator.md)、[Neon Model Card](./google-deepmind-gemini-4-neon-model-card.md) |
| **Scaling Agent Systems**（180 组实验） | 多智能体拓扑 vs 单智能体（SAS） | `Finance-Agent`（独立并行）`+80.9%`；`PlanCraft`（强顺序）`-39% ~ -70%`；错误放大 `Independent 17.2×` vs `Centralized 4.4×`；预测模型选型准确率 `87%` | [Google Research Blog](./google-research-scaling-agent-systems.md) |
| **CooperBench**（652 个真实任务） | 双智能体修改重叠代码 vs 单智能体顺序完成 | 整体成功率下降约 **-30%** | [`@googlecloud` X Article](./google-cloud-x-5-agent-orchestration-patterns.md) |
| **Large Language Monkeys** | Best-of-N 采样次数扩展（真实 GitHub 问题） | 有自动校验：`1` 次 `15.9%` → `250` 次 `56%`；无自动校验：约 `100` 次见顶 | [`@googlecloud` X Article](./google-cloud-x-5-agent-orchestration-patterns.md) |
| **视角分工代码评审** | 专职透镜团队 vs 通用清单团队 | 多发现约 **+35%** 缺陷 | [`@googlecloud` X Article](./google-cloud-x-5-agent-orchestration-patterns.md) |
| **真实项目：Theo `ts-rust`**（视频评测转述） | Gemini 4 Neon + `/swarm`（<10h）vs 基准 `v0.8.0` | 二进制 `47.44→7.97 MB`、npm 包 `19.19→5.03 MB`、热缓存增量构建 `46.2 ms`（1/21）、单测耗时 `-48.6%`；但**无工具核对的 72 条架构问答仍有 10 条出错**，有验证的代码审查 21 个主问题零误报 | [Datawhale 拆解](./datawhale-google-antigravity-swarm-architecture.md)、[X 线程合集](./google-x-nov-2026-swarm-orchestrator-threads.md) |
| **真实项目：Flavio 网站巡检** | 5 成员 `/swarm`（3 审 + `@verifier` + `@monitor`） | 耗时 `9m42s`、14 条看板消息，`@verifier` 拦下 2 处统计错误；**配额消耗约为单智能体的 4–5×** | [Datawhale 拆解](./datawhale-google-antigravity-swarm-architecture.md) |

### 4.2 批判性审视与尚未解决的开放问题

在吸收上述成果的同时，有四点边界必须保持清醒：

1. **Harness 不是免费的午餐，协同不当反而减分**：DeepMind Model Card 的 `SWE-sweep` 表中最值得玩味的数据并非只有 Neon 的 `3.05×`，还有 **GPT-6.2 Sol 在其 Provider harness 下从 `11.6%` 跌到 `8.3%`**——证明只有与模型推理特征、上下文压缩、工具路由及验证循环协同设计的 Harness 才能释放增益，盲目套壳可能适得其反。此外 `SWE-sweep` 属 Google 自测基准，各家 harness 版本与工具集并非严格等预算对照。
2. **经济性门槛真实存在**：Antigravity 官方文档两次显式警示配额消耗，Flavio 的只读 5 成员案例实测消耗 **4–5×** 单会话配额。在没有并行加速刚需或高质量门禁收益的场景，开集群是负 ROI。
3. **无验证工具时的幻觉底线未消失**：即便强如 Gemini 4 Neon，在 Theo 的无工具架构问答中 72 条仍有 10 条出错（~13.9% 错误率），而在带实测验证的审查中零误报。**“工具执行 + 独立验证”依然是不可替代的可靠性锚点。**
4. **Google 公开栈尚未覆盖“跨会话长期职责层协作”**：`/swarm` 解决的是**单次任务窗口内（分钟到小时级）的临时编组**，任务结束后 worker 被 `kill`、看板归档；它尚未系统回答企业/多项目研发中**跨周跨月的常驻职责角色（如 PM / 架构师 / 运维）、跨仓库异步依赖工单、以及长期工作记忆如何沉淀且不污染每次上下文**的问题——而这恰恰是 `dsh-superagent` 的差异化主战场。

---

## 五、对 `dsh-superagent` 的架构对照与演进建议

对照本仓核心设计文档 [000-philosophy.md](../000-philosophy.md)、[009-multi-superagent.md](../009-multi-superagent.md) 以及最新主线交付（PR 17 原生 DSH subagent 血缘、`vendor/dsh-tdai-memory` 上下文确定性去重、1ACP 独立只读 CR 门禁），可以将 Google 体系与 `dsh-superagent` 的关系清晰划为三类：

### 5.1 已经同构或具备差异化优势的底座（保持定力）

| 维度 | `dsh-superagent` 现状 | 对照结论 |
| --- | --- | --- |
| **人类注意力经济学** | [000-philosophy.md](../000-philosophy.md) 以“最少占人注意力、最大化价值”为第一原则：按影响停顿、不制造噪音、只呈示待人决策项 | 比 `/swarm` 偏重“过程透明旁观”更适合常驻团队协作场景 |
| **常驻职责层 + 准入隔离** | [009-multi-superagent.md](../009-multi-superagent.md) 已落地 `Lead`（单一准入权）+ `Specialist`（常驻角色、独立目录、`persona`/`capabilities`）+ `Worker`（有界 Ticket）+ `TeamTask.after`（含环路检测） | 天然覆盖了 `/swarm` 缺失的“长期常驻职责与跨会话归属”维度 |
| **独立验收与血缘治理** | `1acp` A2A 网关已跑通独立只读 CR 门禁 + 异模型族路由约束 + worktree 隔离；PR 17 已打通本地 worker 的原生 DSH `origin:'subagent'` 血缘与 `subagent/catalog` | 已与 Builder+Verifier、Split into Lanes 的核心实证规律完全对齐 |
| **长期软记忆与上下文防膨胀** | `vendor/dsh-tdai-memory` 已实现 `tdai:profile` 与 `runtime-context` 解耦、确定性排序与零差值去重 | 补齐了长时程常驻角色在 Google 文档中尚未展开的记忆治理环节 |

### 5.2 高性价比、可直接吸收的 5 项设计

1. **派单 Brief 强制“写边界 + 禁区 + 验收定义”三段式**
   - 直接对照 `CooperBench`（重叠编辑 `-30%`）与 `/swarm` 公开 Brief 规范：在 `superagent_delegate` / A2A 派单模板中，将「允许修改目录/文件」「严禁触碰范围」「确定性验收命令」固化为标准结构字段，并在同团队并行派单前做写区冲突提示。
2. **引入轻量“防僵死巡检 + 有界状态视图”机制（借鉴 `@monitor` + `@narrator`）**
   - 面向跨职责异步 `TeamTask` / 未来 `DependencyTicket`：避免靠人工催促或轮询，增加事件驱动/限频退避的停滞检测（识别“任务完成未回传 / `after` 长期阻塞 / 互等”并在连续告警无响应后自动休眠），同时在面板与主会话注入侧用**有字节上限的状态摘要快照**（类似 `view.json ≤ 64 KB`）替代原始长对话回灌。
3. **增量游标读取 + 空闲零消耗唤醒**
   - 借鉴 `board.jsonl` 的 `since: lastSeq` 增量消费与 `waiting` 零 Token 休眠，在 `TeamMessage` 向各 `Specialist` 投递与恢复会话时，严格只递送增量未读消息，并确保等待 `after` 或等待审批的成员不产生任何空转轮次。
4. **把独立 CR 门禁扩展支持“多视角专职评审团（Team of Reviewers）”**
   - 对照 `doi:10.1109/32.391380`（`+35%` 缺陷检出）与 `arXiv:2308.07201`：对高风险或跨模块大型 PR，允许按预设一键并行拉起 2–3 个只读窄视角审阅者（如「契约/并发与边界」「安全/权限/越界」「测试真实性与文档一致」），替代单审阅者扛一份超长通用清单。
5. **在编排决策层显性固化“拓扑选型纪律”**
   - 把 `Scaling Agent Systems` 与 YK Sugi 路由启发式写入 Lead / PM 的编排指引：
     - 小改动 / 强顺序耦合 / 文件重叠 → **单线程**（或单会话双模型规划-执行交接，待宿主支持时启用）；
     - 非平凡改动 → 默认 **Builder + 独立只读 Verifier**；
     - 目录与契约可干净切分 → **分道并行（worktree 隔离）+ 集成验收**；
     - 仅有确定性自动化 eval 的疑难优化 → 才考虑 **Best of N**。

### 5.3 审慎不照搬的边界

- **不把多智能体集群设为默认入口**：遵循 [000-philosophy.md](../000-philosophy.md) 与 `arXiv:2512.08296` 的成本/退化证据，避免为小任务支付 `4–5×` 配额与协调税。
- **不在无确定性门禁时盲目堆采样次数**：没有可靠测试/评测脚本支撑的 Best-of-N 会在 ~100 次前饱和，反而制造大量需要人眼甄别的噪音。
- **不以“配额耗尽自动重试”掩盖故障**：借鉴 `/swarm` 的静默暂停 + 模型热切换保上下文，而非死循环重试拖垮预算。

---

## 六、参考文献索引

### A. 本地归档一手技术资料（`docs/reference/`）

1. Datawhale (2026-12-02). *Google悄悄大改了多智能体架构！（深度：谷歌 Swarm 集群拆解）*. [datawhale-google-antigravity-swarm-architecture.md](./datawhale-google-antigravity-swarm-architecture.md)
2. Google Antigravity Team (2026-11-10). *Gemini 4 Carbon and /swarm*. [google-antigravity-blog-gemini-4-carbon-swarm.md](./google-antigravity-blog-gemini-4-carbon-swarm.md)
3. Google Antigravity Team (2026-11-12). *Gemini 4 Hydrogen and Orchestrator*. [google-antigravity-blog-gemini-4-hydrogen-orchestrator.md](./google-antigravity-blog-gemini-4-hydrogen-orchestrator.md)
4. Google Antigravity Team (2026-11-18). *Gemini 4 Neon in Google Antigravity*. [google-antigravity-blog-gemini-4-neon.md](./google-antigravity-blog-gemini-4-neon.md)
5. Google Antigravity Docs (2026-11). *Swarm (`/swarm`)*. [google-antigravity-docs-swarm.md](./google-antigravity-docs-swarm.md)
6. Google Antigravity Docs (2026-11). *Choose a model (`Orchestrator` & Gemini 4 Models)*. [google-antigravity-docs-models-orchestrator.md](./google-antigravity-docs-models-orchestrator.md)
7. Google Blog (2026-11-10). *Gemini 4 Carbon is now available*. [google-blog-gemini-4-carbon.md](./google-blog-gemini-4-carbon.md)
8. Google Blog (2026-11-12). *Introducing Gemini 4 Hydrogen for Agentic Workflows*. [google-blog-introducing-gemini-4-hydrogen.md](./google-blog-introducing-gemini-4-hydrogen.md)
9. Google Blog (2026-11-18). *Introducing Gemini 4 Neon*. [google-blog-introducing-gemini-4-neon.md](./google-blog-introducing-gemini-4-neon.md)
10. Google DeepMind (2026-11-18). *Gemini 4 Neon — Model Card*. [google-deepmind-gemini-4-neon-model-card.md](./google-deepmind-gemini-4-neon-model-card.md)
11. Yubin Kim & Xin Liu, Google Research & MIT (2026-01-28). *Towards a science of scaling agent systems: When and why agent systems work*. [google-research-scaling-agent-systems.md](./google-research-scaling-agent-systems.md)
12. Shubham Saboo, Google Developers Blog (2025-12-16). *Developer’s guide to multi-agent patterns in ADK*. [google-developers-blog-multi-agent-patterns-adk.md](./google-developers-blog-multi-agent-patterns-adk.md)
13. YK Sugi (`@ykdojo` / `@googlecloud`) (2026-11-19). *5 Research-Backed Patterns for Running Agent Teams*（X Article 原文 + Substack 论文链接版）. [google-cloud-x-5-agent-orchestration-patterns.md](./google-cloud-x-5-agent-orchestration-patterns.md)
14. `@antigravity`, `@Google`, `@GoogleDeepMind`, `@theo` (2026-11-10 ~ 11-20). *Google Nov 2026 Multi-Agent Launch Threads on X*. [google-x-nov-2026-swarm-orchestrator-threads.md](./google-x-nov-2026-swarm-orchestrator-threads.md)

### B. 文中引用的 11 篇核心实证研究论文

1. `arXiv:2512.08296` / `doi:10.1038/s42256-026-01268-y` — Google Research, Google DeepMind & MIT: *Towards a Science of Scaling Agent Systems*
2. `arXiv:2601.13295` — Stanford University & SAP Labs (2026): *CooperBench*（652 个真实协作编码任务）
3. `arXiv:2610.10263` — 小 bug 修复场景下并行子智能体收益研究（2026）
4. `arXiv:2310.01798` — Google DeepMind: *Large Language Models Cannot Self-Correct Reasoning Yet*
5. `arXiv:2404.13076` — *LLM Evaluators Recognize and Favor Their Own Generations*（自评偏差）
6. `arXiv:2203.07814` — DeepMind: *Competition-Level Code Generation with AlphaCode*
7. `arXiv:2407.21787` — *Large Language Monkeys: Scaling Inference Compute with Repeated Sampling*
8. `arXiv:2406.04692` — *Mixture-of-Agents Enhances Large Language Model Capabilities*
9. `arXiv:2404.18796` — *Replacing Judges with Juries: Evaluating LLM Generations with a Panel of Diverse Models*
10. `doi:10.1109/32.391380` — 经典视角分工软件评审实验（1995，多检出 ~35% 缺陷）
11. `arXiv:2308.07201` — *ChatEval: Towards Better LLM-based Evaluators through Multi-Agent Debate*

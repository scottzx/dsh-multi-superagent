# Multi-Agent Architecture Reference Library

本目录归档了与 `dsh-superagent` 多智能体编排、职责分工、双模型协作与验证架构演进直接相关的外部一手技术资料（2026 年 11–12 月 Google Antigravity `/swarm`、Gemini 4 `Orchestrator` 系列官方文章、DeepMind Model Card、Google Research 论文解读及 Datawhale 深度拆解）。

> **综合文献综述**：[literature-review-google-multi-agent-2026.md](./literature-review-google-multi-agent-2026.md) —— 串联合并本目录全部 14 篇一手资料与 11 篇实证论文，系统梳理演进脉络、量化扩展规律、三层架构栈、方法论审视及对 `dsh-superagent` 的对照与演进建议。
> **体系架构共识与备选蓝图（已拍板极简共识）**：[joint-architecture-1acp-superagent-2026.md](./joint-architecture-1acp-superagent-2026.md) —— 含 2026-12-03 用户拍板的「极简共识（异步隐形组织 · 单项目一负责人 + 跨项目一席群聊）」与 135 单全量土壤实证，以及此前双边对齐的重型 P0–P2 备选存档蓝图。
> **`:3082` 前端结构树与工单视图调研**：[panel-3082-frontend-tree-audit-2026-12-03.md](./panel-3082-frontend-tree-audit-2026-12-03.md) —— 只读审计 `:3082` 全部 6 个 UI Slot 结构树、数据流映射、9 处工单入口与 6 项 P0–P2 源码级卡点。（2026-12-03 快照：文中记录的 `sidebar.right.tab.guide` 接管方式现已废弃，检查器改为并列右栏 tab `dsh-superagent-inspector`，原生指南页恢复。）

## 目录索引

| 文档 | 来源 / 作者 | 发布日期 | 采集方式 | 核心内容 |
| --- | --- | --- | --- | --- |
| [datawhale-google-antigravity-swarm-architecture.md](./datawhale-google-antigravity-swarm-architecture.md) | Datawhale（微信公众号） | 2026-12-02 | 原文 HTML 提取 | 《Google悄悄大改了多智能体架构！》全文：11 月两周三连发复盘、Swarm 五层架构（指挥/通信/执行/验收/保障）拆解、官方跑分与真实项目案例 |
| [google-antigravity-blog-gemini-4-carbon-swarm.md](./google-antigravity-blog-gemini-4-carbon-swarm.md) | Google Antigravity Blog | 2026-11-10 | 官方原文提取 | *Gemini 4 Carbon and /swarm*：首次发布 `/swarm` 原生集群命令、角色分工、隔离工作树与实时消息看板 |
| [google-antigravity-blog-gemini-4-hydrogen-orchestrator.md](./google-antigravity-blog-gemini-4-hydrogen-orchestrator.md) | Google Antigravity Blog | 2026-11-12 | 官方原文提取 | *Gemini 4 Hydrogen and Orchestrator*：单会话双模型双向交接机制、`/swarm` 上线两天启动数万集群数据、Terminal-Bench 配额/速度对比 |
| [google-antigravity-blog-gemini-4-neon.md](./google-antigravity-blog-gemini-4-neon.md) | Google Antigravity Blog | 2026-11-18 | 官方原文提取 | *Gemini 4 Neon in Google Antigravity*：Neon 成为 `Orchestrator` 默认规划模型与跨模块工程定位 |
| [google-antigravity-docs-swarm.md](./google-antigravity-docs-swarm.md) | Google Antigravity Docs | 2026-11 | 官方原始 `.md` | *Swarm (`/swarm`)* 完整官方文档：共享追加式看板、零 Token 等待、`inherit`/`share`/`branch` 工作区隔离、`@verifier`/`@monitor`/`@narrator` 机制 |
| [google-antigravity-docs-models-orchestrator.md](./google-antigravity-docs-models-orchestrator.md) | Google Antigravity Docs | 2026-11 | 官方原始 `.md` | *Choose a model* 完整官方文档：`Orchestrator` 双模型规划-执行交接与重规划触发条件、Gemini 4 系列模型对比 |
| [google-blog-gemini-4-carbon.md](./google-blog-gemini-4-carbon.md) | Google Blog (`blog.google`) | 2026-11-10 | 官方原文提取 | *Gemini 4 Carbon is now available*：长时程软件工程与深度推理旗舰模型发布 |
| [google-blog-introducing-gemini-4-hydrogen.md](./google-blog-introducing-gemini-4-hydrogen.md) | Google Blog (`blog.google`) | 2026-11-12 | 官方原文提取 | *Introducing Gemini 4 Hydrogen for Agentic Workflows*：轻量高速执行模型、Thinking Levels、定价与 `Orchestrator` 基准测试 |
| [google-blog-introducing-gemini-4-neon.md](./google-blog-introducing-gemini-4-neon.md) | Google Blog (`blog.google`) | 2026-11-18 | 官方原文提取 | *Introducing Gemini 4 Neon*：面向复杂多步骤软件工程的默认规划模型发布 |
| [google-deepmind-gemini-4-neon-model-card.md](./google-deepmind-gemini-4-neon-model-card.md) | Google DeepMind | 2026-11-18 | 官方原文提取 | *Gemini 4 Neon — Model Card*：含 `SWE-sweep` 极简框架（`12.8%`）vs Antigravity 原生框架（`39.0%`）3× 提升对比表 |
| [google-research-scaling-agent-systems.md](./google-research-scaling-agent-systems.md) | Google Research Blog | 2026-01-28 | 官方原文提取 | *Towards a science of scaling agent systems*（`arXiv:2512.08296` 官方解读）：180 组受控实验、能力饱和效应、错误放大与拓扑选择规律 |
| [google-developers-blog-multi-agent-patterns-adk.md](./google-developers-blog-multi-agent-patterns-adk.md) | Google Developers Blog | 2025-12-16 | 官方原文提取 | *Developer's guide to multi-agent patterns in ADK*：Google 官方多智能体编排基础模式（Sequential、Coordinator、Fan-Out/Gather、Iterative Refinement 等） |
| [google-cloud-x-5-agent-orchestration-patterns.md](./google-cloud-x-5-agent-orchestration-patterns.md) | `@googlecloud` / YK Sugi (`@ykdojo`) | 2026-11-19 | ACP Grok X 原文提取 | `@googlecloud` X Article 逐字原文（含 5 个可直接复用的 Prompt 模板）+ 作者同日 Substack 全部 11 篇原始研究论文 / DOI 精确链接 |
| [google-x-nov-2026-swarm-orchestrator-threads.md](./google-x-nov-2026-swarm-orchestrator-threads.md) | `@antigravity` / `@Google` / `@GoogleDeepMind` / `@theo` | 2026-11-10 ~ 11-20 | ACP Grok X 原文提取 | Google 2026 年 11 月 `/swarm`、Gemini 4 Hydrogen / `Orchestrator`、Gemini 4 Neon 全部官方 X 线程原文与 `@theo` 评测帖链接 |

## 与 `dsh-superagent` 架构演进的关键对照

1. **Harness 决定 3× 工程上限**：Gemini 4 Neon 同一权重在极简单智能体框架（12.8%）与原生多智能体框架（39.0%）间的差距，印证了我们投入在 `dsh-superagent` 编排层、上下文裁剪与 `1acp` 独立评审门禁上的核心价值。
2. **写区隔离 + 只读独立验收**：Swarm 的 `share`（worktree）隔离、`@verifier` 跨模型只读独立审阅，与我们已落地的 worktree 派单 + 独立只读 CR 高度同构；进一步可借鉴其 **公开 Brief 写清文件禁区** 与 **多视角专职评审（Team of Reviewers）**。
3. **等待零 Token + 追加式增量读看板**：`board.jsonl` 增量 `since: lastSeq` 读取 + `waiting` 零消耗唤醒，可直接对应 `dsh-superagent` 下一阶段跨职责异步协作与 `DependencyTicket` 唤醒机制。
4. **防卡死保障层（`@monitor` + `@narrator`）**：用低成本后台巡检识别“忘 `@` 交接 / 互等死锁”并限制告警频次，与把原始日志浓缩成有上限的全局状态视图（`view.json ≤ 64 KB`），对我们治理长时程任务防僵死和主会话防上下文膨胀极具参考意义。
5. **适用边界纪律**：不要把多智能体集群当成所有任务的默认项——强顺序、共享状态的小任务优先单会话或双模型 `Orchestrator`，仅在边界可切分且有自动化/只读验收门禁时才展开并行执行。

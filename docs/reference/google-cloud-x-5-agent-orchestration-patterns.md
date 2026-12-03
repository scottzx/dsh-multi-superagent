---
title: "5 Research-Backed Patterns for Running Agent Teams (@googlecloud X Article + Substack)"
author: "YK Sugi (@ykdojo), Senior Developer Relations Engineer, Google Cloud"
published: "2026-11-19"
source_url: "https://x.com/googlecloud/status/2123428849262248255"
article_url: "https://x.com/i/article/2123426521989672960"
substack_url: "https://agenticcoding.substack.com/p/5-agent-orchestration-patterns-backed"
archived_at: "2026-12-03"
capture_mode: "verbatim_acp_grok_x_extract"
---

# 5 Research-Backed Patterns for Running Agent Teams

- **X 官方发帖**：Google Cloud (`@googlecloud`) — https://x.com/googlecloud/status/2123428849262248255 （发布时间：2026-11-19 14:51:03 GMT）
- **X Article URL**：https://x.com/i/article/2123426521989672960
- **作者本人确认帖**：YK Sugi (`@ykdojo`) — https://x.com/ykdojo/status/2123460596536655964 （`My first official @googlecloud blog post 😁`，2026-11-19 16:57:12 GMT）
- **作者同日 Substack 转载（带全部论文超链接）**：https://agenticcoding.substack.com/p/5-agent-orchestration-patterns-backed （作者回复帖：https://x.com/ykdojo/status/2123494441222898051 ）

---

## 一、`@googlecloud` X Article 原文（逐字归档）

> 说明：通过 ACP Grok (`oneagents-acp-grok-build`) 从 X 原帖 `2123428849262248255` 展开抓取。文内嵌入流程图与船标图片中的文字及 X 端内嵌超链接未由 X 文本接口返回；完整论文链接见第二节作者同日 Substack 转载。

A lot of developers run teams of agents and agent orchestration by vibe, but is it actually effective?

In this article, I'll introduce five research-backed patterns for running agent teams in Antigravity, Claude Code, or any other coding agent. Whether you're creating new applications, maintaining legacy codebases, or running research, you'll learn when each pattern beats a single agent and get ready-to-use prompts to try it yourself.
By: YK Sugi, Senior Developer Relations Engineer, Google Cloud

### 1. Separate the builder and the verifier.

Instead of having a single agent handle everything, we can separate the building and verification into two separate threads. One agent builds. A second agent in a fresh thread checks whether the result does what you asked for. A model reviewing its own work in the same thread risks being biased by its own previous output.

In fact, studies show models are poor judges of their own work. They struggle to fix their own reasoning without outside feedback and favor their own output over others.

Use this pattern for changes that matter. Self-review can still be fine for small changes, or when tests give feedback.

> **Prompt:** Start one fresh subagent as a read-only verifier. Have it check whether this diff does what I asked for.

### 2. Split work into lanes.

When a task divides cleanly, give each part its own owner, such as one subagent each for frontend, backend, and docs. Have them work in parallel without editing the same files.

In a 2026 study of 652 coding tasks, two agents working on overlapping code succeeded about 30% less often than one agent doing both tasks.

In a Google and MIT study, agent teams scored up to 80.8% higher than one agent on a finance benchmark with independent parts, and 39% to 70% lower on a planning benchmark where each step depends on the last.

For work that is hard to split into clean parts like frontend and backend, one thread often performs better. The same goes for small bug fixes, where parallel subagents did not help in another study.

> **Prompt:** Start three subagents in parallel: one for the frontend in web/, one for the backend in api/, and one for docs in docs/. Each one edits only files in its own folder. When all three finish, check that the parts work together.

### 3. Best of N.

Run the same task several times in parallel and let a test suite or eval pick the winner. AlphaCode, a coding system from DeepMind, worked this way. It generated many candidate programs and filtered them by running them. This method performed competitively in programming contests.

In a 2024 study of this Best of N approach, pass rates kept climbing across thousands of attempts on tasks with automatic checks. On real GitHub issues, one model went from 15.9% solved on one attempt to 56% at 250 attempts. Without an automatic check, picking a winner by majority vote or a scoring model leveled off around 100 attempts.

> **Prompt:** Run five subagents in parallel on Gemini 4 Hydrogen, each trying to optimize this in its own worktree. Score each attempt on the evals, pick the best one, and tell me the result.

### 4. Council of models.

Ask several models for independent proposals, have judges vote with the model names hidden, then merge the strongest ideas. Use it when there is no clear test or automatic check, such as architecture or visual design.

In one study, combining answers from several models scored higher than a single frontier model. In another, a panel of different models matched human judgment better than a single large judge.

For example, I designed this ship logo with a council of models. Two rounds took it from a plain first try to the final icon.

> **Prompt:** Ask Gemini 4 Carbon, Gemini 4 Neon, and Claude Opus 5.5 each for one independent design. Have three fresh agents on Gemini 4 Carbon, Gemini 4 Neon, and Claude Opus 5.5 score the designs with model names hidden. Merge the best ideas into the winner.

### 5. Team of reviewers.

Run several read-only reviewers in parallel, each with one job, such as UX or security.

In a classic 1995 study with human reviewers, teams whose members each looked for a different type of mistake found roughly 35% more mistakes than teams where everyone used the same general checklist of common mistakes.

Turns out, a similar pattern holds for AI reviewers. In a study of LLM judges, a team with different roles matched human judgment better than a single judge, and did worse when all shared one role.

> **Prompt:** Start four read-only reviewers in parallel for UX, code simplicity, edge cases, and security. Fix what they report, then repeat with fresh reviewers until all four approve.

These patterns are more of building blocks than strict rules. You can mix and match them in any way that works for you, but here is a simple flowchart to guide you on which one to use when: *(flowchart image in original X Article)*

---

## 二、作者同日 Substack 转载版（含全部 11 篇原始研究超链接）

- 来源：https://agenticcoding.substack.com/p/5-agent-orchestration-patterns-backed （Nov 19, 2026，标注 `Originally posted on: https://x.com/googlecloud/status/2123428849262248255`）
- 与 X 原文的可见差异：产品名顺序为 `Claude Code, Antigravity`（X 原文为 `Antigravity, Claude Code`），且完整保留了所有锚文本指向的论文 URL。

| 模式 | 原文引用句 | 原始论文 / DOI 链接 |
| --- | --- | --- |
| 1. Separate builder & verifier | struggle to fix their own reasoning without outside feedback | https://arxiv.org/abs/2310.01798 |
| 1. Separate builder & verifier | favor their own output over others | https://arxiv.org/abs/2404.13076 |
| 2. Split work into lanes | 2026 study of 652 coding tasks (~30% lower on overlapping code) | https://arxiv.org/abs/2601.13295 |
| 2. Split work into lanes | Google and MIT study (+80.8% finance / -39% to -70% planning) | https://doi.org/10.1038/s42256-026-01268-y （Google Research 官方博客解读见 [google-research-scaling-agent-systems.md](./google-research-scaling-agent-systems.md)） |
| 2. Split work into lanes | small bug fixes, where parallel subagents did not help | https://arxiv.org/abs/2610.10263 |
| 3. Best of N | AlphaCode, a coding system from DeepMind | https://arxiv.org/abs/2203.07814 |
| 3. Best of N | 2024 study of Best of N (15.9% → 56% at 250 attempts) | https://arxiv.org/abs/2407.21787 |
| 4. Council of models | combining answers from several models scored higher | https://arxiv.org/abs/2406.04692 |
| 4. Council of models | panel of different models matched human judgment better | https://arxiv.org/abs/2404.18796 |
| 5. Team of reviewers | classic 1995 study with human reviewers (+35% more mistakes) | https://doi.org/10.1109/32.391380 |
| 5. Team of reviewers | study of LLM judges with different roles | https://arxiv.org/abs/2308.07201 |

---

## 三、`@ykdojo` 同日补充推文

- **2026-11-19 16:57:12 GMT** — https://x.com/ykdojo/status/2123460596536655964 （引用 `@googlecloud` 原帖）:
  > My first official @googlecloud blog post 😁
- **2026-11-19 19:11:42 GMT** — https://x.com/ykdojo/status/2123494441222898051 （回复读者跨平台请求）:
  > Here you go: https://agenticcoding.substack.com/p/5-agent-orchestration-patterns-backed
- **2026-11-19 19:12:29 GMT** — https://x.com/ykdojo/status/2123494640745841074:
  > Been doing a lot of experimentation for this. Hoping we can share something about it soon (ish)

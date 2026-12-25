# 全栈安装攻略：DSH → dsh-superagent → 1ACP → 底层依赖

> 说明：「EACP」按 **1ACP**（`@1agents/acp-service`）理解。事实来源：`SETUP.md`、`docs/006-deployment.md`、`package.json`、1acp 仓库 `README.md` 与 `docs/local-reproducible-deployment.md`。标「未核实」的是我没在文档里找到明确依据的地方。

## 0. 依赖全景（自底向上）

```
L0 系统工具   node 22.19+/24+ · pnpm · git 2.32+ · tmux · python3.8+ · gh 2.48+ · (git-lfs) · (lark-cli，仅飞书)
L1 宿主       DSH  @deepseek-ai/dsh@0.3.0-rc.2   （+ 已配置的模型 provider）
L2 网络层     @1agents/dreammate-network ^0.10（随 dsh-superagent 依赖自动装）
              @1agents/acp-service（1ACP，当前 profile 用 1.1.35；DSH 插件 + CLI + A2A 网关）
              DreamMate node（可选，默认上报 :36908，可 --no-report）
L3 网关       A2A Gateway  :36814（任务账本、审批、Session 绑定、能力声明）
L4 应用       dsh-superagent（本仓库，DSH bundle，面板 :3082）
              └ 可选：vendor/dsh-tdai-memory（各业务线记忆）、dsh-superagent-feishu
```

依赖方向：superagent 通过 `DSH_A2A_GATEWAY_URL`（默认 `http://127.0.0.1:36814`）+ `ONEAGENTS_SUPERAGENT_TOKEN` 调 1ACP 网关；1ACP 的 DSH 插件和 superagent 同在 `superagent` profile 里加载。

## 1. 系统工具

```sh
node -v; pnpm -v; git --version; tmux -V; python3 --version; gh --version | head -1
```
缺啥补啥（macOS：`brew install node pnpm git tmux python gh`）。需要 Git LFS 的仓库再装 `git-lfs`。

## 2. 安装 DSH 宿主并配模型

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.2
dsh --version
```
版本必须在 `package.json` 的 `engines.dsh`（`^0.3.0-rc.2`）范围内。并为 DSH 配好模型 provider（运维手动步骤，密钥不要贴聊天）。

## 3. 账号准备（人工步骤）

- **专用 agent GitHub 账号**（不要用自己的）：单独的 `gh` 包装器登录该账号，并给目标仓库写权限。详见 `docs/006-deployment.md` 的 Accounts。
- **飞书（可选）**：建 bot，用仅 bot 身份的 `lark-cli` 配置。

## 4. 装 1ACP（`@1agents/acp-service`）

两条路，二选一：

**A. 一般用户（npm，推荐）**
```sh
npm install -g @1agents/acp-service@^1.0.0     # 提供 acp-service CLI
acp-service --help
```
同一个包同时是 DSH 插件，装进 superagent profile（见第 6 步）。

**B. 本机冻结发布（开发/内部）**：在 1ACP 仓库 `pnpm build && pnpm test:integration`，再用 `node scripts/local-deployment.mjs capture / stage / activate`（`--mode copy`）切到 profile 的 `node_modules/@1agents/acp-service`；网关用 `deploy --env test`，并由 LaunchAgent `com.1agents.a2a-gateway` 托管。详见 1ACP 仓库 `docs/local-reproducible-deployment.md`。

## 5. 起 A2A 网关并取得 token

1. 写网关配置 `~/.config/1agents/a2a-gateway.json`（字段以 1ACP 仓库文档为准；token 变量名默认 `ONEAGENTS_SUPERAGENT_TOKEN`，由 `superagentCapabilityTokenEnv` 指定）。
2. 启动：`acp-service a2a gateway --config ~/.config/1agents/a2a-gateway.json`（长期运行用 LaunchAgent / tmux，未核实具体 plist 模板）。
3. 验证：`curl -s 127.0.0.1:36814/health` 应返回 `"status":"ok","service":"a2a-gateway"`。
4. 生成一个随机 SuperAgent token，网关与 superagent 进程**必须是同一个值**。

> 缺 token 时 superagent 对 `session_capability_declare` fail-closed：Session 仍能创建，但只有警告、没有 Layer B（派单/审批）能力。

## 6. 装 dsh-superagent（新机器、尚无 `superagent` profile）

```sh
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null   # 仅首次！已有 profile 会被覆盖
dsh plugin --profile superagent add "link:$PWD"
dsh plugin --profile superagent add @1agents/acp-service              # 1ACP 作为 profile 的 bundle（命令形式未核实，可参考现有 profile 的 package.json）
```
> 从 npm 安装（不用 clone）：`dsh plugin --profile superagent add @1agents/dsh-superagent@next`（rc 版本在 `next` 标签）。

> 已有 profile 时**不要**跑第三行，会删除 `cordis.patch.yml`。升级走 `docs/006-deployment.md` 的 Upgrade。

参考现有 `~/.dsh/profiles/superagent/package.json`：bundles 含 `dsh-superagent`、`dsh-tdai-memory`、`@1agents/acp-service`，其中 tdai-memory 来自 `link:.../vendor/dsh-tdai-memory`。

## 7. 机器配置

```sh
cp examples/profile.cordis.patch.yml ~/.dsh/profiles/superagent/cordis.patch.yml
```
替换占位符：
```yaml
- id: webserver
  config: { host: 127.0.0.1, port: 3082 }
- id: dsh-superagent
  config:
    stateDir: /Users/<you>/.dsh/state/superagent   # 绝对路径，升级前备份
# 飞书可选：
# - id: dsh-superagent-feishu
#   disabled: false
```
注意：不要禁用或删除 `dsh-superagent-worker` / `dsh-superagent-router` 两个 preset 行。

## 8. 环境变量（启动 superagent 的进程环境）

```sh
export ONEAGENTS_SUPERAGENT_TOKEN=<与网关一致的 token>
export DSH_A2A_GATEWAY_URL=http://127.0.0.1:36814   # 默认值，可省略
export DSH_A2A_SESSION_HOST=dsh-superagent          # 默认值，可省略
```
模型网关等其他 key（如自定义 provider 的 `apiKeyEnv`）也需在同一环境里。

## 9. 启动与验证

```sh
scripts/dsh-superagent start      # tmux 会话 dsh-superagent，最多等 1 分钟
scripts/dsh-superagent status     # 退出码 0 正常；1 未运行；2 某部件报错；3 等待配置
```
浏览器开 `http://127.0.0.1:3082`，侧栏选 **Superagent**，在面板里配 Sources（仓库、账号）、Policy（白名单）、Execution。
联调检查：
- `curl 127.0.0.1:36814/health` → ok
- `status` 退出码 0
- 白名单账号在仓库 issue 评论 `@<agent login> <请求>`，约 1 分钟内概览出现 Ticket。
- 日志无 `session_capability_declare` 缺 token 警告。

## 10. 升级与排错

- 升级：等 Executor 空闲 → 备份 `<stateDir>/orchestrator.sqlite` → `git pull && pnpm install && pnpm build` → `scripts/dsh-superagent restart`。升级 DSH 本体后必须重启实例。
- 1ACP 网关升级前确认空闲（`/health` 里 `taskSlot.used` 与 `sessions.busy` 为 0）。
- 排错表见 `docs/006-deployment.md` 的 Troubleshooting；插件与 dsh 版本不兼容时装回 `engines.dsh` 范围内的 DSH。
- 隔离提醒：worker 以 `danger-full-access` 用操作者的 OS 用户运行，需要隔离请用专用 OS 账号。

## 11. 建议的安装顺序（一句话版）

系统工具 → DSH + 模型 → agent GitHub 账号 → 1ACP（acp-service）→ 网关 + token → 建 `superagent` profile 并装插件 → 写 `cordis.patch.yml` → 导出环境变量 → `start`/`status` → 面板配置 → issue 评论联调。

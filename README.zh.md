# dsh-host-selfresume

<img src="https://raw.githubusercontent.com/m8f1m8f1/dsh-host-selfresume/main/assets/brand/logo.svg" alt="dsh-host-selfresume" width="88" />

![release](https://img.shields.io/github/v/release/m8f1m8f1/dsh-host-selfresume)
![npm](https://img.shields.io/npm/v/dsh-host-selfresume)
![build](https://img.shields.io/github/actions/workflow/status/m8f1m8f1/dsh-host-selfresume/ci.yml?branch=main)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.1.7--0-blue)
![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)
![license](https://img.shields.io/npm/l/dsh-host-selfresume)
![downloads](https://img.shields.io/npm/dw/dsh-host-selfresume)

宿主重启后的**还魂插件**——《九转还魂丹》宿主自杀式重启系统的会话续命组件。

宿主（DeepSeek Harness）被杀重启后，本插件消费 `~/.dsh/state/continue-contract.json` 续命契约，把还魂提示词注入目标会话，让重启前在途的会话「还魂」继续工作。

## 三件套架构

| 件 | 位置 | 职责 |
|---|---|---|
| 丹（杀+拉+报） | 独立 Rust 二进制（jiuzhuan-pill-rust，不在本包内） | 从 launchd 出生（PPID=1，coalition 免疫）→ 杀宿主 → 验死 → 宽限 → 拉起新宿主 |
| 出生 agent | 你自己注册的 LaunchAgent（如 `~/Library/LaunchAgents/com.yourname.jiuzhuan-pill.plist`） | launchd 常驻休眠，只等 kickstart |
| **还魂插件（本包）** | Cordis host plugin | 消费契约 → 注入还魂消息 → 记账 |

本插件**零依赖**，只用宿主核心服务（`agents` / `timer`）与 cordis 事件总线；不依赖 dsh-session-bridge 或任何第三方包。

## 工作机制

1. **契约**：`~/.dsh/state/continue-contract.json`（字段见下）由发起方在杀宿主前写入
2. **双通道消费**：
   - timer 通道：每 5s 扫描一次，窗口覆盖契约 maxAge（以 boot+60min 硬上限为界）——1.0.9 起替代旧「4 次即停」固定预算（旧版在会话恢复慢于 20s 或恢复后重键时产生孤儿契约）
   - 事件通道：监听 `agent/created`（GUI 自动恢复会话时即时命中，通常启动后 1s 内）
3. **安全闸**：
   - 只消费「本次宿主启动时或之前」写入的契约（`createdAt <= bootTime`）——运行时新写的契约顺延给下一次重启
   - 超龄（`maxAgeSec`，默认 600s）→ journal 出 ORPHAN 告警（含目标/age/活会话候选）+ 契约改名 `.expired-<日期>`（改靶：改回原名并同步把 createdAt 刷新为当前 UTC，或调大 maxAgeSec——age 只增）；字段非法 → fail-closed，改名 `.failed`，零重试
   - token 重放：生死簿 `selfresume-consumed-tokens.log` 命中即跳过（原件不动）
4. **窗口关闭**：窗口结束（maxAge 到期或 boot+60min 硬上限）时契约仍未消费 → journal 出 ORPHAN 告警附活会话候选；未超龄件原件保留供人工改靶，超龄件改名 `.expired-<日期>`
5. **write-ahead**：先记生死簿，后注入；注入成功 → 契约改名 `.done`
6. **全程落盘**：`~/.dsh/state/host-relaunch-journal.log`

## 契约格式

```json
{
  "sessionId": "目标会话 id——全形 session-<uuid>；裸 UUID 亦受理（1.0.9+）",
  "message": "还魂后注入的提示词",
  "token": "唯一 token，格式 t<号>-<标>-<epoch毫秒>，账本拒重放",
  "createdAt": "ISO 8601 UTC 带毫秒",
  "maxAgeSec": 600,
  "reason": "为什么重启"
}
```

字段要求：

- **必填**：`sessionId`、`message`、`token`、`createdAt`——缺失、类型错误或空白值，契约 fail-closed（改名 `.failed`）。标识符字段（`sessionId`、`token`）不得含换行，均不得有首尾空白。
- **sessionId 形态**：宿主 agent 注册表键为全形 `session-<uuid>`；裸 UUID 亦受理——1.0.9 起按 原样 → 加 `session-` 前缀（裸 id 时）→ 去前缀（带前缀时）顺序解析，后两者互斥、恒只试一个变体（此前裸 id 契约会静默永不匹配，2026-12-29 实弹事故教训）。
- **可选**：`maxAgeSec`（默认 600）。非有限值（如 `Infinity`）、非正数、非数字类型（字符串/布尔/对象）一律回落默认 600 秒并在 journal 记录，绝不原样接受。
- **可选**：`reason`——仅供人读，插件不读取。

## 状态文件（`~/.dsh/state/`）

| 文件 | 用途 |
|---|---|
| `continue-contract.json` | 契约原件（注入后 `.done`；坏契约 `.failed`；超龄未消费 `.expired-<日期>`；同日重复序号化 `.done-2`、`.failed-2`…取证件不互覆盖） |
| `selfresume-consumed-tokens.log` | 生死簿（已消费 token） |
| `host-relaunch-journal.log` | 插件消费链日志 |

> 部署卫生：宿主环境勿设 `DSH_SELFRESUME_STATE_DIR`——它会静默改变状态目录（测试隔离钩子，默认关闭）。

## 安装

**插件市场一键安装（收录中）**

在 DeepSeek Harness 中打开插件市场（dsh-market），搜索
`dsh-host-selfresume`——目录收录合并后（投稿审核中，通常一两天内）一键安装，不用敲命令。收录前请用下方的命令行或对话框路径（今天就能用）。

**命令行（npm）**

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add dsh-host-selfresume
```

标准 `web` profile 用户可直接复制粘贴。如果你用的是其他 profile，
把 `web` 换成你自己的 profile 名（`ls ~/.dsh/profiles/` 可查）。
命令会自动安装包并注册进 profile 的 bundle 列表。

`desktop` 保留 profile：须使用 DeepSeek Harness 自带的 CLI 载体
（homebrew 单独安装的 `dsh` 会拒绝 desktop profile）；先打开一次
Desktop 初始化 profile，再完全退出后执行命令。

**命令行（GitHub 源码）**

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:m8f1m8f1/dsh-host-selfresume
```

（pnpm git 依赖语法，原样转发。）

**原生「添加插件」对话框（零命令行）**

插件 → 添加插件 → 对话框中粘贴以下任一地址：

- `github:m8f1m8f1/dsh-host-selfresume`（GitHub 源）
- `dsh-host-selfresume`（npm 源；安装源下拉框另有中国大陆镜像）

然后点「安装」→ 启用。真实用户已验证（2026-12-17：经此对话框安装并启用 1.0.3）。

本地开发克隆：同一对话框选择克隆目录；或让 agent 执行 `plugin_manager` `install_bundle`（target 为 `dsh-host-selfresume`）。

**该选哪个安装源？（更新体验）**

- **npm 源**——原生完整更新体验：插件页会查注册表（刷新按钮／Versions 节）、列出可用版本、原位更新且失败自动回滚旧版。
- **GitHub 源**——源码自管（设计如此）：git 源副本的插件页刻意不提供更新检查、版本列表与更新按钮。更新方式＝重跑同一条安装命令（拉取仓库默认分支）。

想要界面内更新就选 npm 源；偏好仓库直连源，则更新为手动设计。

## 验证方式

安装后在插件面板确认 `dsh-host-selfresume` 显示为已启用。
本包经过多轮独立只读审计验证（隔离 HOME 的行为实测、打包/安装/加载测试、凭据与隐私扫描）。

## 兼容性

- `engines.dsh`: `>=0.1.7-0`（纯下限，向后兼容）
- `engines.node`: `>=20`
- 零运行时依赖
- 纯 JavaScript、零平台特定代码——DSH 跑在哪它就跑在哪

### 已测试平台

| 平台 | DSH / Node | 验证范围 |
|---|---|---|
| macOS（Apple Silicon） | DSH 0.3.0-rc.3 / Node 26 | **全流程闭环**：安装 → 契约 → 杀宿主重启 → 还魂注入（4 次实弹，token t180–t184） |
| Linux（Mint 22.3，x86_64） | DSH 0.2.2-rc.5 / Node 24 | **全流程闭环**：远程安装（npm 与 GitHub 双源）→ 加载 → 契约 → 宿主重启 → 会话恢复 → 注入（INJECT_OK via agent/created，启动后 0.3 秒，模型对注入提示词作出回应） |
| Windows | — | 尚未测试——欢迎通过 [Issues](https://github.com/m8f1m8f1/dsh-host-selfresume/issues) 反馈 |

### 故障排查

- **刚发布的新版本装不上？** pnpm 11+ 供应链保护（`minimumReleaseAge`，默认 1440 分钟）可能静默回退旧版或阻断解析。解法：在 profile 的 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 下加 `- dsh-host-selfresume`（包名级排除覆盖所有版本）。pnpm 12.x 实测不受影响。

## 发布与 npm 同步

发布已自动化：推送 `v*` tag 触发 `release` workflow——先对 tag 内容做冒烟核验，再发布到 npm（`--provenance`，dist-tag 分流：预发布版绝不落 `latest`）。

**发布流程（维护者）：**

1. 升版本：`package.json` + `dsh.plugin.json` + `CHANGELOG.md` 条目（三处必须一致）。
2. 变更走 PR（代码变更一律经 PR 落地）。
3. 打 tag 并推送：`git tag -a v<version> -m "..." && git push origin v<version>`。
4. workflow 自动发布；用 `npm view dsh-host-selfresume version dist-tags.latest` 亲验。

**一次性仓库配置（仓库所有者）：** publish job 需要 `NPM_TOKEN` secret——GitHub 仓库 → Settings → Secrets and variables → Actions → New repository secret，值 = npm **granular token**（对本包有 publish 权限的最小授权令牌；开 2FA 的账号用可 Bypass-2FA 的令牌或处理 OTP）。未配置时 job 会带明确报错快速失败。

**workflow 内置防呆闸：** tag 版本必须等于 `package.json` 版本（`v<version>` 精确对照，不一致直接 fail）；`NPM_TOKEN` 缺失带指引报错；预发布后缀自动分流到独立 dist-tag。

**未来升级（推荐）：** npm [trusted publishing](https://docs.npmjs.com/trusted-publishers/)（OIDC，2025-07 起 GA）可彻底去掉长期令牌——需 npm CLI ≥ 11.5.1 / Node ≥ 22.14，且在 npmjs.com 包设置侧一次性配置。

## License

MIT

# Changelog

## 1.0.10 (2026-12-30)

### Changed
- CI/release: bump actions/checkout v4 to v7 and actions/setup-node v4 to v7 in ci.yml and release.yml. GitHub-maintained actions; v5+ run on Node 24 (runner >= v2.327.1, satisfied by GitHub-hosted runners); no impact on this zero-dependency package install/publish flow.
- No changes to package code: lib/ untouched. This release also serves as the first end-to-end validation of the CI publish path (tag -> version gate -> smoke-check -> npm publish --provenance -> dist-tag latest); 1.0.9 was published manually from a local machine.

## 1.0.9 (2026-12-29)

### Fixed
- 孤儿契约：timer 通道不再「4 次即停」（20s 窗口）。窗口改为覆盖契约 maxAge、boot+60min 硬上限兜底。2026-12-29 实弹重启中会话恢复慢于 20s，契约静默孤儿——本修复闭合该窗口。
- 契约目标解析支持 session- 前缀归一（原样 → 加前缀（裸 id 时）→ 去前缀（带前缀时），后两者互斥恒只试一个变体）：裸 UUID sessionId（运维常见笔误）不再静默永不匹配宿主注册表键 session-<uuid>。
- 超龄契约改标 .expired-<日期>（原 .failed），并出 ORPHAN journal 告警（附目标/age/活会话候选）——人工改靶从取证级降为秒级。
- 审计第一轮修复（LOW/INFO，2026-12-29）：package.json description 同步持续扫描口径；ORPHAN 告警改靶指引改为真实可用口径（本 boot 双通道已终止，改靶后于下次宿主重启/插件重载生效；超龄件需先改回原名）；窗口关闭 ORPHAN 路径补 defer 闸（boot 后契约不误报，未来时间戳同覆盖）；maxAgeSec 严格校验两路共用（strictMaxAge）；liveCandidateIds 缩进归位。

### Added
- selftest.mjs：35 用例状态机自测（fake ctx + 假时钟 + 隔离状态目录），CI 接入。
- 已知取舍（审计 INFO-2，R11）：消毒闸（sanitizeForLog/sanitizeCandidateId）仅剥 \r\n，其余控制字符（ESC/ANSI 等）可透传 journal——消毒闸的既定目的（防伪造日志行）已达成（行结构由 journal 模板固定，不构成伪造），纯视觉层残留；控制字符白名单过滤的收益低于在已经受 19 变异全捕捉验证的消毒路径引入新逻辑的风险，故记录不修。
- 审计第十一轮处置（INFO×2，2026-12-29，PASS 轮 0 P0-P3 / 0 LOW）：R9 引入的「关窗缝隙坏契约」表述失实修正（探针实证：缝隙诞生件 created > bootTime 被关窗 defer 闸静默拦截，不出 ORPHAN/.expired）；控制字符透传记录为已知取舍。纯文档修正，零代码改动。
- 审计第九轮处置（INFO×2，2026-12-29，PASS 轮零行为缺陷、0 LOW、审计员判可驳斥）：已知取舍条目表述精确化——「下次 boot 重新处置」口径（非一律 .failed）；显式覆盖关窗缝隙坏契约（空 token / 错型 sessionId）形态。纯文档修正，零代码改动，selftest 35/35 不变。
- 审计第八轮处置（INFO×3，2026-12-29，PASS 轮零行为缺陷）：头注补「未超龄件保留原件、超龄件改名 .expired」限定；ORPHAN 措辞 never live → never consumed within validity window（告警时点活性未知）；关窗路非法 maxAgeSec 日志移至 defer 闸后（与扫描路对称，用例 35 钉死）。
- 审计第七轮修复（LOW/INFO，2026-12-29）：新增用例 34（关窗路非法 maxAgeSec 落日志哨兵，M17 应红）；CHANGELOG 已知取舍表述修正（.expired 件下次 boot 不再处置，自愈仅限坏 JSON/NaN/未超龄子态）；代码头注精度（窗口覆盖以硬上限为界、createdAt <= 边界）；ORPHAN 告警指引补「候选可能裸形，双向归一均可照抄」。
- 审计第六轮修复（LOW/INFO，2026-12-29）：README 部署卫生注删行尾游离「|」；关窗路 JSON 合法但 createdAt 不可解析的子态补 journal 留痕（与坏契约留痕对称，用例 33）；README 边界措辞修正（createdAt <= bootTime）；节流注释精度（按计数非按时刻）。
- 已知取舍（审计 INFO-1(b)，R6；R7 INFO-1 修正表述）：关窗路对 sessionId 类型非法（如数字）且超龄的件会标 .expired 而非 .failed——纯外观（证据保留、无注入风险、.expired 本身即终态）；注意该件下次 boot 不再被处置（已改名 .expired-<日期>，扫描路看不到）——下次 boot 的处置是「重新处置」而非一律 .failed：坏 JSON / NaN createdAt 件以 .failed 落账；未超龄件若目标会话已活则注入（.done）、始终未消费则走 ORPHAN/超龄路（审计 INFO-1，R9 修正）；关窗路复用完整字段闸的收益低于在已充分测试路径引入新逻辑的风险，故记录不修。同根因形态（审计 INFO-2，R9；审计 INFO-1，R11 修正口径）：关窗缝隙（≤5s）内诞生的坏契约（如空 token、错型 sessionId）必然 created > bootTime，被关窗路 defer 闸拦截——关窗时不出 ORPHAN、不标 .expired、亦无 defer 留痕行，原件静默保留，下次 boot 扫描路字段闸 .failed 重新处置——无注入风险；上文 ORPHAN/.expired 口径仅适用 created <= bootTime 且逃过扫描路的坏契约（rename 失败等异常路径）。
- 审计第五轮修复（LOW/INFO，2026-12-29）：关窗缝隙坏契约不静默（catch 内 existsSync 判别后留一行 journal）；四处 .failed 路改 markContract 返回值门控（与 .done/.expired 对称）；新增用例 30（关窗生死簿）/31（重放闸先于超龄闸）/32（关窗坏契约留痕）；README 补终态序号化说明与 DSH_SELFRESUME_STATE_DIR 部署卫生注。
- 审计第四轮修复（LOW/INFO，2026-12-29）：关窗路径补生死簿查询（已记账件再现不误报 ORPHAN）；超龄路 journal 改为 markContract 成功后记（与 .done 路返回值门对称，两路一致）；README en/zh 字段要求补 sessionId 首尾空白闸；用例 13 哨兵阈值提至 ≥10 次 get 调用（M1 4 扫描=8 必红）；新增用例 28（候选 id 含换行消毒）/29（markContract 序号化）。
- 审计第三轮修复（LOW/INFO，2026-12-29）：ORPHAN 候选清单改全形输出（原 short() 64 截断致改靶照抄不中，候选专用 128 上限消毒）；markContract 目标存在时追加序号（同日 .expired/.done 不互吃取证件）；not-live/记账失败日志节流（首次+每 12 次，持续窗口噪声收紧）；重放闸前移至超龄闸之前（超龄+已记账件走 replay-skip 不出假 ORPHAN）；sessionId 首尾空白闸（与 token 对称）；窗口关闭路径非法 maxAgeSec 落日志（与 tryConsume 对称）；用例 13 哨兵改数 get 调用、用例 18 改钉字段闸、新增 23-27（defer 序/候选全形/候选上限与无 id 兜底/关窗超龄分支/空白闸）。
- 审计第二轮修复（LOW/INFO，2026-12-29）：ORPHAN 改靶指引补 createdAt 刷新充分条件（超龄件 age 只增，不刷新必再超龄）；defer 闸前移至 maxAge 校验之前 + defer 日志每 boot 一次（持续窗口不再放大顺延契约的 journal 噪声）；硬上限路径对称处置超龄件（扫描缺口漏过的不留滞留态）；liveCandidateIds 无 id 兜底改安全标签；README 硬上限措辞收紧。
- DSH_SELFRESUME_STATE_DIR 环境变量：测试隔离用（默认行为不变）。

## 1.0.8 (2026-12-17)

### Changed
- README (en/zh): plugin-market route reworded to "being indexed" — the built-in market serves the awesome-dsh-plugin catalog whose listing PR is still under review; interim paths (CLI / dialog) stated as working today

## 1.0.7 (2026-12-17)

### Added
- README (en/zh): install-source note — npm source gets the native update experience (registry check, version list, in-place update with rollback); GitHub source is source-managed by design (no update UI; update = re-run the install command)

## 1.0.6 (2026-12-17)

### Changed
- README (en/zh): status badges are plain images without hrefs — removes the only external-link targets a UI flow could auto-open; also clears dead #compatibility anchors and the relative LICENSE link

## 1.0.5 (2026-12-17)

### Added
- Brand: repository logo (`assets/brand/logo.svg` + `logo.png`) — reusable across future open-source projects
- README (en/zh): header logo + status badge row (release / npm / build / DSH / node / license / downloads)
- CI: minimal smoke workflow (syntax / pack / import) powering the build badge

## 1.0.4 (2026-12-17)

### Changed
- Install: added the native Add-plugin dialog route with copy-paste-ready addresses (`github:m8f1m8f1/dsh-host-selfresume` / `dsh-host-selfresume`, mirror dropdown noted); real-user verified install+enable

## 1.0.3 (2026-12-17)

### Changed
- Compatibility: Linux row upgraded to **full-loop verified** — session resume → injection (INJECT_OK via agent/created, model replied to injected prompt), tested on Mint 22.3 / DSH 0.2.2-rc.5 / Node 24 via SSH sandbox with local-model inference

## 1.0.2 (2026-12-17)

### Added
- Compatibility: tested-platforms matrix (macOS full-loop / Linux install+load+contract-verified / Windows untested)
- Troubleshooting: pnpm minimumReleaseAge workaround for fresh releases

## 1.0.1 (2026-12-17)

### Changed

- README（英/中）安装节重写：插件市场一键安装置顶（零命令）；CLI 命令改为可直接复制粘贴的具体示例（`npx -p @deepseek-ai/dsh dsh plugin --profile web add …`），取消裸 `<your-profile>` 占位符，附 profile 名查法 / README (en/zh) install sections rewritten: plugin-market one-click route first (zero commands); CLI commands are now concrete copy-paste examples, bare `<your-profile>` placeholders removed, with profile-name discovery note
- 提交社区插件目录 awesome-dsh-plugin，进入 dsh-market 一键安装体系 / Submitted to the community catalog awesome-dsh-plugin for one-click market installation

无代码改动——lib/index.js 与 1.0.0 逐字节一致 / No code changes — lib/index.js byte-identical to 1.0.0.

## 1.0.0 (2026-12-17)

- 首个开源版本 / First open-source release
- 双通道契约消费：timer（5s × 4）+ `agent/created` 事件
- 安全闸：bootTime 归属判定、maxAgeSec 超龄 fail-closed、token 生死簿防重放、write-ahead 记账
- 零依赖：仅用宿主核心服务 `agents` / `timer` 与 cordis 事件总线
- 双通道实弹验证（timer 通道与事件通道各中一发）
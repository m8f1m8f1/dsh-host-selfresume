# AGENTS.md · dsh-host-selfresume 发布与变更规范

> 立规背景：v1.0.9 发布时漏打 tag/release（GitHub 页面停在 v1.0.8），检查流漏掉「版本三处一致」项。2026-12-29 监工任务书补账并立此规范。

## 一、版本三处一致（铁律）

发版时以下三处必须同步一致，缺一不可：

1. **package.json** version（含 **dsh.plugin.json** version——manifest 同步）
2. **CHANGELOG.md** 对应版本条目
3. **Git annotated tag** `v<version>` + **GitHub Release** `v<version>`（release notes 按 CHANGELOG 整理，面向外部用户）

## 二、push 前对照检查（必做）

任何 push 之前运行对照：

```bash
git tag -l | tail -1          # 最新 tag
grep -m1 '"version"' package.json
gh release list --limit 1     # 最新 release（gh API 通道）
```

若 package.json 版本已升而 tag/release 未跟上 → 本次 push 必须同步补打 tag + release，禁止只 push 代码。

## 三、变更一律走 PR

代码变更一律走 PR（自己开自己合也走 PR，保留审阅痕迹与 CI 记录）；禁止直接 push main。文档补账类一次性提交如需直推，须有监工/老大明示批准，并在提交信息中注明依据。

## 四、发布操作纪律

- 不重写已有历史（禁 force push）；不动既有版本 tag；不改本次发布之外的版本号
- tag 打完先 `git push origin v<version>` 验证远端可见，再创建 release，最后逐项核对 B1-B6（tag 指向 main 最新 commit / release 可见 / 三处版本一致 / 树净无未推送 / CHANGELOG 与实际变更相符 / manifest 同步）

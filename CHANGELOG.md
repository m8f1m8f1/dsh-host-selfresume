# Changelog

## 1.0.0 (2026-12-17)

- 首个开源版本 / First open-source release
- 双通道契约消费：timer（5s × 4）+ `agent/created` 事件
- 安全闸：bootTime 归属判定、maxAgeSec 超龄 fail-closed、token 生死簿防重放、write-ahead 记账
- 零依赖：仅用宿主核心服务 `agents` / `timer` 与 cordis 事件总线
- 双通道实弹验证（timer 通道与事件通道各中一发）

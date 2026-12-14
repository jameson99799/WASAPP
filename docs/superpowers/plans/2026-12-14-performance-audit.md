# 启动、聊天、媒体和翻译性能修复计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development. 按独立链路复现、修复、验证。

**Goal:** 消除本地代码造成的首屏阻塞、媒体串行等待和翻译排队，保留已有功能。
**Architecture:** 在现有 React/Fastify/SQLite 架构中修复已证实的热点，不新增运行时依赖；本地 fixture 验证，不操作客户数据。
**Tech Stack:** Node 24、TypeScript、React、node:test、Puppeteer、Capacitor Android。
**Spec:** 用户本轮要求及 `docs/TROUBLESHOOTING.md` 中既有功能契约。

## Global Constraints

- 按账号隔离；员工权限服务端强制；归档数据保留。
- 保留消息竞态保护、文件类型识别、逐条翻译可见性、后台通知两条链路。
- 遵守网关 429 冷却，不靠提高并发绕过限流。
- 提交 server/dist、web/dist 与递增版本的 APK；服务器继续 git pull + systemd restart。

## Review Focus

- 慢设置/话术不阻塞会话；首次无保存账号也能正常选定账号。
- 切换账号/退出登录期间旧请求不能覆盖新工作区。
- 媒体重复请求、过期链接及错误 MIME 不拖住其他媒体。
- 翻译批任务不饿死手动请求；强制重译不得复用旧结果。
- 未绑定员工不能读取其他账号数据或实时事件。

## Tasks

- [x] 启动/聊天：在 `scripts/ui-regression.test.mjs` 先添加慢设置与探测请求放大的失败用例；修改 `web/src/App.tsx` 的刷新依赖；重跑现有竞态及浏览器回归。
- [x] 媒体：检查 service/provider/本地恢复与 OpenWA 实现；独立回归复现等待链、缓存和加密问题；仅修改媒体相关代码。
- [x] 翻译：检查批任务/自动翻译/草稿/ASR 共用队列，先验证饥饿与并发上限，再修复调度和重复请求。
- [x] 整体审计：检查其余源码、Android、部署及历史踩坑；有确定 bug 才增加针对性修复与回归。
- [x] 发布：全量服务端/浏览器/HTTP 冒烟，构建 0.9.63 / Android code 112，核对签名与包内资源，更新踩坑及审计记录，提交推送 origin/main 并给出部署命令。

## Verification

`npm run typecheck --prefix server`、`npm run build --prefix server`、`npm run build --prefix web`；`node --test scripts/*regression.test.mjs`（浏览器需设置 PUPPETEER_MODULE）；`node scripts/chat-recovery-smoke.mjs`；Gradle assembleDebug 与 apksigner。记录真实通过数、fixture 耗时及真机/线上未验证边界。

## 2026-12-14 收尾记录

- 本地验证：server typecheck/build、web build 通过；最终 13 组非 UI 回归 207/207，完整浏览器回归 87/87，共 294 项；最后两处服务端翻译校验后重跑全部非 UI 回归和 HTTP/浏览器冒烟，`scripts/chat-recovery-smoke.mjs` 返回 `ok: true`；`cap sync android` 完成。
- Android 构建：GitHub 历史确认使用 `cap sync android` → `assembleDebug` → 复制 `wa-crm-debug.apk` → 提交 main。Wrapper 8.7 下载曾超时；最终用本机缓存 Gradle 8.14.3、原用户 `GRADLE_USER_HOME=C:\Users\x9981\.gradle` 和 `--refresh-dependencies` 在线成功，未变更工程 wrapper/AGP/仓库配置。纠正前次判断：AGP 8.2.1 文件实际已缓存，离线元数据未被所用 Gradle/仓库组合解析，不能据此断言插件不存在。
- 产物核验：0.9.63 / code 112；v1/v2 签名通过、证书与前版一致；包内 12 个网页文件与 `web/dist` SHA-256 全部一致；根 APK 与 Gradle 输出一致，SHA-256 `D63172D2D06D38FEC99CDBC850609439BE5BC811E6C6A032E12E31DD20696EA9`。
- 最终审查发现两项翻译问题：普通回退会加入卡住的流式任务，编辑后的批量译文会被旧交互/强制请求挡住。先用新增回归复现失败，再按模式区分在途合并、按消息类型/原文/目标语言区分写入权限。第一次复核发现旧批量快照会抢占编辑后强制翻译的保存权限；九条消息排队用例先复现译文为 null，再增加工作项执行前的原文/类型校验。第二次复核发现目标语言切换竞态：排队或执行中的旧语言批量结果会写入并被计入成功数；两个用例先复现失败，再增加执行前目标语言校验与落库原子校验，过时快照/结果不再抢占或计入成功数。翻译专项最终 31/31 通过。依赖在线刷新后再次同步并离线执行 `assembleDebug` 成功，签名、版本和包内 12 个文件重新核验通过，APK 哈希不变。
- Ruling: wrapper 8.7 下载失败后，用已安装 Gradle 8.14.3 执行同一工程和 `assembleDebug`，AGP 保持 8.2.1 — 同项目构建、版本、签名与全部资源均可直接核验，免去依赖发行包下载 — 若判断有误，代价是未测出的 Gradle 版本差异需在安装验证时发现；Android 真机仍未接入。
- 未验证边界：未连接生产环境或 Android 真机；本地 fixture 不证明真实网关性能。0.9.63 已以提交 `2d89e5cf3790fcef483fe1b16d3a70f0494d8c0c` 推送 `origin/main`，线上与真机行为待部署后验证。

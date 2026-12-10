# 会话恢复、重译、附件与群资料修复计划

> 执行方式：本会话直接执行（executing-plans），遵守用户不派代理的要求。

**Goal:** 解决偶发空白、重译反馈不清、附件信息丢失和群资料阻塞，并交付网页、服务端和同签名 APK。

**Architecture:** 保留现有 React/SQLite/OpenWA 分层。修正响应应用时序、统一消息解析，在群详情中先返回已知成员资料并在后台补齐网关资料。所有身份匹配限定账号和完整类型化 JID。

**Tech Stack:** TypeScript、React、Node SQLite、Fastify、本地 HTTP/WS fixture、Edge、Capacitor Android。

**Spec:** 用户本轮四项故障反馈及 `docs/TROUBLESHOOTING.md` 第 28–30、44–47、55–57 条。

## Global Constraints

- 不派代理；不向真实客户发送测试消息。
- 不增加服务器运行依赖；不改网关运维及同机其他服务。
- 不按同名、尾号或同数字 LID 关联身份。
- 保留逐条译文默认隐藏、切换会话隐藏及语音原文/译文分开操作。
- 网页与服务端 dist 随 main 提交；APK 使用原签名。

## Review Focus

- 较新刷新失败时，较早成功响应应仍能显示消息。
- 转写失败或重译失败应能重试，不能把占位文本送给模型。
- 空正文、fileName 和嵌套文档也应生成可打开的文件卡；重同步能补回旧行信息。
- 未解析 LID 与同数字手机号、号码尾号相同和同名的成员应分开匹配。
- 群成员的可用资料不应等待逐个网络补查，临时失败保留已有资料。

### Task 1: 消息加载与恢复

Files: `web/src/App.tsx`, `web/src/components/Chat.tsx`, `web/src/api.ts`, `scripts/ui-regression.test.mjs`。

- [x] 先在浏览器复现：首个消息请求挂起、较新请求失败、首个成功返回；断言 History A 可见。
- [x] 成功响应按应用序号过滤；保留 WS 修改、删除和其他会话隔离；提供加载、错误和重试状态。
- [x] 验证自动恢复、手动重试、切换会话及已有竞态回归。

### Task 2: 文字和语音重译

Files: `server/src/translation.ts`, `server/src/service.ts`, `web/src/components/Chat.tsx`, `web/src/components/MessageList.tsx`, 新的本地消息链路回归脚本。

- [x] 本地 AI 服务记录实际请求，验证 noCache；复现改模型/提示词后缓存不失效和语音翻译读错字段。
- [x] 翻译缓存包含有效配置；语音翻译读 transcript、写 transcript_translation，强制重译只重译已转写原文。
- [x] 转写与翻译分开，按钮提供等待、成功/相同结果及失败反馈；验证占位文本被拒绝。

### Task 3: 附件解析和旧行补齐

Files: `server/src/providers/openwa.ts`, `server/src/service.ts`, 消息链路回归脚本。

- [x] 复现 file/document 别名、fileName、嵌套 documentMessage、空正文历史、重复导入补元数据。
- [x] 共用规范化解析贯穿三种历史同步和 webhook；DTO 兼容已存的 file 类型；保留文件名优先于假 audio/ogg。
- [x] 浏览器验证 photo.zip 文件卡可打开、返回会话后不变为音频。

### Task 4: 群资料和身份

Files: `server/src/service.ts`, `web/src/contact.ts`, `web/src/components/Chat.tsx`, `web/src/components/MessageList.tsx`, 消息链路及浏览器回归脚本。

- [x] 用非空成员及慢补查复现首屏阻塞、null 批头像漏补和错误身份匹配。
- [x] 群详情先返回已知资料，按会话去重后台刷新并通知页面；头像保留单端点补拉；保留类型化 JID。
- [x] 验证跨账号、同数字 LID、相同尾号和名字不混用，网络失败保留缓存。
- [x] 移除会话路径对网关全局 LID 映射的依赖；覆盖读取期间删除会话/账号的 8 项竞态回归。

### Task 5: 发布验证

- [x] 构建服务端与网页，运行全部现有及新增回归、本地真实 HTTP 与桌面/手机交互检查。
- [x] 更新 README 和踩坑记录至 0.9.39 / Android code 88。
- [x] 同步最终网页构建 APK，验证版本、v1/v2 签名、证书及包内网页哈希。
- [x] 提交推送 main，核对远程 SHA 和干净工作区；列明真机验证限制（以本计划所在发布提交与远程 main 一致为最终凭据）。

## 验收证据

- 服务端 98/98、浏览器 51/51；默认网关读取间隔 750ms 的独立 HTTP 冒烟通过。
- 已检查桌面聊天、ZIP 查看器、390px 手机聊天和群资料截图；文件返回会话后仍为文件，译文重新进入会话默认隐藏。
- 直接审查源码与测试差异，不派代理；未新增运行依赖，`App.tsx` 既有 NUL 保持 1 个。
- APK 0.9.39 / code 88，v1/v2 签名通过、证书与前版一致；包内 12 个网页文件哈希匹配。
- 根 APK SHA-256：`AE2380E52E9704DF8C2D7063C6A516871BF08E29DC1550ACE9F150369ADA0DA6`。
- 无 Android 真机连接；覆盖安装、原生通知直达和后台行为尚未实机验证。没有向真实客户发送测试消息。

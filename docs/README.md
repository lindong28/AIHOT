# 文档入口

本仓以 AIHOT 开源框架为基础，已接入 AI Radar 信源，并于 2026-10-02 切换公网运行。当前功能以本仓源码为准，已验证范围和未完成项见[迁移状态](migration.md)。这里按阅读任务提供入口。

| 要做什么 | 从哪里开始 |
|---|---|
| 了解项目、安装并运行 | [根 README](../README.md) → [首次运行本仓](deploy.md#首次运行本仓) |
| 选择或维护亮色、暗色、Feedly、GitHub 外观 | [网页外观维护](development.md#网页外观维护) |
| 排查公众号正文缺失、恢复历史正文 | [公众号正文排障](operations/wechat2rss.md#正文展示与缺口排查) |
| 配置站点品牌、行业和分类 | [行业定制](customize.md) |
| 调整主题大事记与公司人工历史 | [大事记配置](customize.md#主题大事记)；[设计与验收](references/20261007-topic-chronicle.md) |
| 添加信源、试抓、调整参与方式 | [信源](sources.md) |
| 查询官方近期新闻来源、对比接入缺口 | [来源缺口审计脚本](operations/source-gap-audit.md) |
| 运行服务、迁移 Wechat2RSS | [服务运维](operations/services.md) |
| 更新腾讯云部署、起停、检查状态或回滚公网 | [生产运维](operations/production.md)；公网已切到新站 |
| 清理腾讯云旧部署与历史版本 | [生产清理入口](operations/production.md#旧部署与历史版本清理)；[2026-10-17 记录](references/20261017-release-cleanup.md) |
| 分析磁盘增长、数据保留与冷热存储 | [存储治理 spec](operations/storage.md)；[存储审计](references/20261017-storage-audit.md) |
| 准备历史原文、执行回填并查看进度 | [历史回填](operations/backfill.md) |
| 核对历史回填模板与线路变化 | [长期目标与跟进事项](long-term-goals.md) |
| 私有查询、搜索与读取已保留原文 | [资料 API](private-research-api.md)；须部署并配置专用令牌后启用 |
| 批量恢复异常付费回执、幂等续跑并自动结案 | [回执恢复](operations/receipt-recovery.md) |
| 配置 Gateway 每次超时、退避与应用 JSON 重试 | [Gateway 接入](deploy.md#使用个人-llm-gateway) |
| 理解精选门槛、准备样本并校准 | [精选与校准](selection.md) |
| 配置模型排行榜与 Codex 重置监控 | [模型榜与监控](leaderboard.md) |
| 理解当前模块、处理阶段与数据流 | [架构](architecture.md) |
| 比较 AIHOT 与旧 ai-radar 的数据源、架构、算法 | [两项目对比](references/ai-radar-comparison.md) |
| 基于 AIHOT 继续开发 AI Radar | [融合开发指南](development.md) |

比较和开发资料区分“已实现”“源码快照观察”和“候选方向”；部署、信源与校准指南仍说明当前代码的操作方式。查询[未解决问题与归档](issues/README.md)，或从[维护索引](CLAUDE.md)查阅各项操作说明和历史材料。

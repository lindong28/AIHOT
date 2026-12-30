# 文档索引

本文件供维护文档的 Agent 定位内容；人类阅读入口是 [README.md](README.md)。修改文档时，当前实现说明、两仓比较快照与未来开发方向分别放在下列对应文件中。

| 文件 | 读者与用途 |
|---|---|
| [issues/README.md](issues/README.md) | 未解决的项目问题、Harness 记录和归档 |
| [references/20261026-runs-recovery.md](references/20261026-runs-recovery.md) | 运行失败后的人工恢复记录 |
| [references/20261026-wechat-year-backfill.md](references/20261026-wechat-year-backfill.md) | 两个公众号的历史资料回填 |
| [references/20261025-receipt-continuation.md](references/20261025-receipt-continuation.md) | 剩余付费回执的续跑依据 |
| [references/20261017-old-radar-retirement.md](references/20261017-old-radar-retirement.md) | 旧 Radar 实例和数据退役 |
| [references/20261004-wechat-sources.md](references/20261004-wechat-sources.md) | 按账号接入公众号的历史记录 |
| [references/20261003-backfill-deepseek.md](references/20261003-backfill-deepseek.md) | 历史回填评分与理解的模型变更 |
| [references/20261031-wechat-reading-links.md](references/20261031-wechat-reading-links.md) | 维护者：微信采集身份、验证阅读链接、私有 v2 兼容与证据导入 |
| [references/20261012-wechat-fulltext.md](references/20261012-wechat-fulltext.md) | 维护者：公众号本站全文、历史正文修复与未恢复条目 |
| [references/feedly-reader.md](references/feedly-reader.md) | 开发者：公开站点 Feedly 浅色有效设计、例外与核验入口 |
| [references/github-primer.md](references/github-primer.md) | 开发者：GitHub 风格（第四个可选外观）的有效设计、页面与组件盘点、例外与核验入口 |
| [README.md](README.md) | 所有读者：按任务选择阅读入口 |
| [CLAUDE.md](CLAUDE.md) | Agent：本文档索引 |
| [deploy.md](deploy.md) | 站点运营者：环境配置、本机和 Docker 部署 |
| [migration.md](migration.md) | 维护者：当前迁移状态、阶段记录与剩余缺口 |
| [customize.md](customize.md) | 站点定制者：调整行业、品牌、主题与模块 |
| [references/20261007-topic-chronicle.md](references/20261007-topic-chronicle.md) | 开发者：主题大事记的事实身份、日期、月度选材、人工历史及本地验收 |
| [sources.md](sources.md) | 站点运营者：信源配置、参与方式、抓取和外部推送 |
| [references/20261006-video-sources.md](references/20261006-video-sources.md) | 维护者：官方 AI 视频来源补充、配置覆盖范围和待接入公众号 |
| [references/20261005-source-labels.md](references/20261005-source-labels.md) | 开发者：文章级公开来源、历史聚合归属和批量修复验收 |
| [references/20261006-source-directory.md](references/20261006-source-directory.md) | 开发者：两级公开来源目录、历史账号归属、网页与部署验收 |
| [references/20261006-report-images.md](references/20261006-report-images.md) | 开发者：刊物配图资格、来源开关和无图布局 |
| [operations/services.md](operations/services.md) | 维护者：生产、本机、旧站与 Wechat2RSS 服务入口 |
| [operations/production.md](operations/production.md) | 部署维护者：腾讯云发布、服务与隧道起停、公网切换及回滚 |
| [references/20261017-storage-audit.md](references/20261017-storage-audit.md) | 维护者：生产写入、保留执行、占用与存储优化候选（未实施） |
| [operations/storage.md](operations/storage.md) | 维护者：数据族、增长与保留边界、证据时点、重测入口及持续维护 |
| [references/20261017-storage-optimization.md](references/20261017-storage-optimization.md) | 开发者：去重、研究投影、清理修复与 improve-skill 实跑 |
| [references/20261017-release-cleanup.md](references/20261017-release-cleanup.md) | 维护者：腾讯云 AIHOT 历史 release 回收、源码保全及消费者核验 |
| [references/20261001-production-cutover.md](references/20261001-production-cutover.md) | 开发者：生产拓扑决定、停止旧链路与准备阶段记录 |
| [references/20261002-socialdata-recovery.md](references/20261002-socialdata-recovery.md) | 开发者：SocialData 增量分页、预算恢复及验证记录 |
| [operations/wechat2rss.md](operations/wechat2rss.md) | 维护者：Wechat2RSS 数据迁移、部署与原生 RSS 接入 |
| [operations/source-gap-audit.md](operations/source-gap-audit.md) | 维护者与 Agent：查询官方近期全部公开动态、对比生产来源并复用离线快照 |
| [references/20261006-source-gap-audit.md](references/20261006-source-gap-audit.md) | 维护者与 Agent：48 小时来源缺口、完整来源表和同域不同项目的复核 |
| [references/20261006-source-gap-fill.md](references/20261006-source-gap-fill.md) | 维护者：45 个来源接入、JSON 栏目过滤与生产验收 |
| [references/20261004-wechat-colocate.md](references/20261004-wechat-colocate.md) | 开发者：Wechat2RSS 与 X ingest 同机、统一启停与迁移验收 |
| [references/20261004-wechat-portable.md](references/20261004-wechat-portable.md) | 开发者：双仓恢复所需配置、数据库边界与外部专用探针验收 |
| [operations/backfill.md](operations/backfill.md) | 维护者：原文审核、模型接入、有界执行与逐日进度 |
| [long-term-goals.md](long-term-goals.md) | 维护者查看长期目标与回填前要复核的线路 |
| [operations/content-retention.md](operations/content-retention.md) | 维护者：微信保留、其它过滤内容清除与历史候选识别 |
| [references/20261004-content-retention.md](references/20261004-content-retention.md) | 开发者：终态清除、去重占位、热度等待与回执边界决定 |
| [operations/receipt-recovery.md](operations/receipt-recovery.md) | 维护者与 Agent：新请求暂态自动恢复、旧异常授权重放、固定批次续跑与核账边界 |
| [references/20261026-receipt-recovery-web.md](references/20261026-receipt-recovery-web.md) | 开发者：网页旧回执授权、后台批次推进、未消费续跑与验证边界 |
| [references/20261025-receipt-resolution.md](references/20261025-receipt-resolution.md) | 开发者：回执分类、核账与重放分离、原账保留、全量分页与综述输出恢复 |
| [references/20261007-transient-recovery.md](references/20261007-transient-recovery.md) | 开发者：Gateway recovery v1、同 UUID 发送与共享生成上限、旧回执保护和验证边界 |
| [references/20261004-receipt-resolution.md](references/20261004-receipt-resolution.md) | 开发者：新版结案证据、安全错误详情与审核拒绝不重放 |
| [references/model-configuration.md](references/model-configuration.md) | 维护者：在线/回填模型、上游参数基线与实际配置查看入口 |
| [issues/general.md](issues/general.md) | 维护者：上游未显式参数的后续配置化与 embedding 缺省分支差异 |
| [references/20261003-backfill-prefilter.md](references/20261003-backfill-prefilter.md) | 开发者：全量原文前初筛、冻结输入、回执恢复与准备计数边界 |
| [references/20261001-backfill-design.md](references/20261001-backfill-design.md) | 开发者：个人 Gateway 回填隔离与边界决定 |
| [references/20261002-backfill-launch.md](references/20261002-backfill-launch.md) | 开发者：GLM 订阅候选、限定路由、持续回填决定与待验收边界 |
| [references/20261002-receipt-recovery.md](references/20261002-receipt-recovery.md) | 开发者：Gateway 未派发判据、核账恢复边界与验证记录 |
| [selection.md](selection.md) | 站点运营者：精选逻辑、样本准备与校准 |
| [leaderboard.md](leaderboard.md) | 站点运营者：模型排行榜与 Codex 重置监控 |
| [architecture.md](architecture.md) | 开发者：当前服务、数据流、算法阶段与代码入口 |
| [private-research-api.md](private-research-api.md) | 维护者与 Agent：私有资料接口、权限、正文完整性、游标与索引构建 |
| [development.md](development.md) | 开发者：基于 AIHOT 迭代 AI Radar 的能力迁移地图与待定边界 |
| [references/ai-radar-comparison.md](references/ai-radar-comparison.md) | 开发者：标注版本的两仓数据源、架构、算法及评测资产对比 |
| [references/20261001-history-backfill-audit.md](references/20261001-history-backfill-audit.md) | 开发者：原始历史候选、连续性、清洗边界和 AIHOT 回填 token/费用情景 |
| [assets/](assets/) | 根 README 引用的上游产品截图与展示图片 |

根目录 [README.md](../README.md) 负责项目定位和运行入口；[AGENTS.md](../AGENTS.md) 负责项目级开发约束。这里不另立或复制开发政策。

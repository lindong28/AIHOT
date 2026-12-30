# 把它改成你的行业

本仓包含 AI Radar 的信源和站点配置。另建行业站时，从 [industry/](../industry/) 选定需要替换的分类、来源和文案。首次启动前先检查[运行环境与采集开关](deploy.md#首次运行本仓)。

如果你用 Claude Code、Codex 这类 Agent，可以把下面这段直接发给它，然后回答它的问题：

```text
请读 AGENTS.md 和 docs/customize.md，把这个站改成「XX 行业」的热点站。
我关心的是：……（写你想盯的信源、你觉得什么消息重要、什么不重要，越具体越好）。
改完帮我跑 npm run typecheck、npm test 和 node scripts/smoke.ts，并告诉我还需要我自己决定哪些事。
```

下面是它（或者你）要做的事，按顺序。

## 1. 站名和文案：`industry/site.ts`

- `name`：站名。导航、标题、分享图、RSS、MCP、后台都用它。
- `subject`：行业词。页面上“AI 日报”“全部 AI 动态”会变成“法律日报”“全部法律动态”。
- `homeTitle`、`description`、`tagline`：首页标题、一句话介绍、侧边栏小字。
- `mcpPrefix`：MCP 工具名前缀，比如 `lawhot` 会得到 `lawhot_get_latest`。有人接入以后不要再改。
- `crawlerName`：抓取信源时报的名字，别用别人的站名。
- `ABOUT`：关于页的大标题、四个环节的说明、作者块（可选）、版权说明。
- `icp`：中国大陆网站的备案号，填了就显示在页脚。

站点地址不写在这里，部署时用环境变量 `SITE_URL` 设置。

## 2. 分类、标签和主题：`industry/taxonomy.ts`、`industry/topics.json`

- `CATEGORIES`：首页和“全部动态”的筛选类别。`key` 会出现在网址和接口里（`/all?category=`、`/feed/category/<key>.xml`），上线后不要改；`label` 是显示名；`section` 是日报里的分节；`guide` 告诉模型怎么归类。
- `CATEGORY_TAGS`、`TOPIC_TAGS`、`ENTITY_TAGS`：模型打标签时只能从这里选。第一个标签必须是“分类标签”。
- `ENTITIES`：行业里的主要公司或机构，用于“公司”类主题页。`IDENTITY_LEXICON`、`PUBLISHER_DOMAINS` 用来防止模型在标题摘要里写进原文没提到的公司，别的行业没有这个需要可以清空。
- `ITEM_TYPES`：内容类型，和评分提示词里的权重表对应，改了要一起改提示词。
- `topics.json`：主题目录（`/topics`）。分三组：`company`（公司与机构）、`field`（方向）、`genre`（内容形态）。每个主题用 `tags` 或 `entityId` 决定收哪些内容。`slug` 上线后不要改。

改完主题后运行 `node --env-file=.env scripts/seed.ts`（Docker 里会在启动时自动运行），主题会更新进数据库。

### 主题大事记

主题首页在最新文章之前展示大事记：公司是横向时间轴，方向与内容形态是可展开的月份列表。自动部分始终来自近 12 个自然月的公开精选，切换“全部”只改变下方新闻列表。没有符合条件的节点时不显示模块。

`industry/chronicle.ts` 定义节点类型、门槛、每月名额和形态主题允许的类型。当前数字沿用上游初始值，尚未用本站样本校准。方向主题直接按主题标签匹配，不要求标题再次出现“视频”等关键词。算法与已知边界见[设计与验收记录](references/20261007-topic-chronicle.md)。

公司可另外提供 `industry/chronicles/<slug>.json`（目录不存在时自行创建），例如：

```json
{
  "topic": "openai",
  "through": "2020-12",
  "events": [
    { "date": "2020", "kind": "company", "title": "在这里填写经核实的历史节点", "major": true }
  ]
}
```

这只是格式示例，不是历史事实。`date` 支持年、年月、年月日，按给定精度展示；`kind` 必须来自行业规则。可加 `summary`，以及 `story`（故事 UUID）、`item`（文章 ID）、`url`（HTTPS）中的至多一个，也可无链接。内部文章和故事必须仍有公开、已释放且 eligible 的内容；撤回后相关人工条目不会展示。外链与无链接记录由维护者核实。`through` 表示已整理至哪一个月，自动节点只接续其后月份；人工记录可早于自动窗口。日期、类型或格式错误会使该公司的读取报错，修改后应在本地打开对应主题页验证，不要填入未经核实的史实。

## 3. 信源：`industry/sources.json`

[信源清单](../industry/sources.json)供初始化和补充新来源使用。已有 ID 的配置不会被重复导入覆盖。上线后在后台“信源”页新建、试抓、调整频率或查看失败原因。

每个信源的关键字段：

| 字段 | 含义 |
|---|---|
| `kind` | `rss`、`web_list`（网页列表，配选择器）、`json_list`（JSON 接口）、`x_search`（X 账号，需要 SocialData）、`mp_account`（[公众号接入方式](sources.md#mp_account)）、`external`（外部推送） |
| `config` | 每种信源的配置，见 [信源](sources.md) |
| `tier` | 信源分级：`T1` 官方一手、`T1_5` 官方账号与准官方、`T2` 媒体与个人、`EXCLUDE_MP` 不参与精选。不同分级的入选门槛不同 |
| `participation_mode` | `editorial` 进精选和全部动态；`hot_signal` 只作热度证据；`isolated` 不进任何公开页面 |
| `first_party` | 是不是当事方自己发的（官网、官方账号） |
| `site_fulltext` | 是否在站内展示全文。导入时省略此项，公众号默认开启，其余来源默认关闭。请按授权逐项核对，全文 RSS 另由 `syndicate_fulltext` 控制 |

公众号先选[接入方式](sources.md#mp_account)。使用 Wechat2RSS 时核对已有订阅和后端认证。采用 Dajiala 时需要相应的 key，并检查请求预算。

## 4. 精选标准：`industry/prompts/`

这是最值得花时间的一步：你的行业 KnowHow 就写在这里。

| 文件 | 作用 |
|---|---|
| `prefilter.md` | 预筛：这条资料是不是这个行业的事。宽召回，只拦明显无关的 |
| `selection-score.md` | **评分标准**：给 0–100 分。里面有内容类型、五个维度、各类型的权重、必须正常评价的价值、必须压住的噪声 |
| `content-understanding.md` | 入选内容的写法：中文标题、答案先行的摘要、推荐理由、标签 |
| `rules-domain.md` | 行业术语的翻译与保留规则（示例是 AI 术语：LLM 译作大语言模型、Token 保留英文……） |
| `summarize-*.md` | 其他内容的标题摘要写法 |
| `structure.md` | 分类、标签、主体公司、事实的结构化抽取 |
| `group-*.md` | 事件归组：两篇报道是不是同一件事 |
| `story-digest.md`、`report-*.md` | 事件综述、日报导语、周报月报 |
| `translate-*.md` | 全文翻译 |

提示词里用 `{{siteName}}` 指代站名，`{{> 文件名}}` 引用另一份提示词。改提示词不用改代码。

**建议的做法**：先保留结构（五个维度加权、噪声压制规则、安全边界），只把“什么算重要”“什么算噪声”的例子换成你的行业。比如法律行业，“新法规正式公布、重要判决、监管处罚”应该正常评价，“律所营销软文、课程广告”要压住。

## 5. 门槛与校准：`industry/selection.ts`

两次评分之和 ≥ 2 × 门槛才入选。默认门槛（T1 60、T1_5 65、T2 76）是 AIHOT 在 AI 领域校准出来的，换了行业和提示词，需要重新校准：

1. 从你的信源里挑 100–200 条资料，自己标“该选 / 不该选”，存成 `.data/gold.jsonl`（格式见 [精选与校准](selection.md)，`industry/gold.example.jsonl` 有两条示例）。
2. 运行 `node --env-file=.env scripts/eval-selection.ts --gold .data/gold.jsonl`，看准确率、查准率、查全率，和不同门槛下的结果。
3. 在后台 SelectBench 里逐条看判错的资料，回去改评分提示词或门槛，再跑一遍。

这一步决定了你的站“选得准不准”。

## 6. 只对 AI 有意义的两个模块：`industry/features.ts`

- `leaderboard`：模型榜（`/leaderboard`）。
- `codexResetMonitor`：Codex 重置监控（`/codex-reset`）。

别的行业把两项都设为 `false`：导航入口、定时任务、接口和站点地图都会跟着关掉。想彻底删掉代码，删这些目录并处理掉编译错误即可：`packages/backend/src/leaderboard/`、`packages/backend/src/monitor/`、`apps/web/app/features/leaderboard/`、`apps/web/app/features/monitor/`、`apps/web/app/routes/leaderboard*.tsx`、`apps/web/app/routes/codex-reset.tsx`、`apps/api/src/routes/leaderboard.ts`。

## 7. 品牌：`industry/brand/`

- `logo.svg`、`icon.png`（512）、`icon-192.png`、`apple-icon.png`（180）、`favicon.ico`：站点图标。
- `nameplates/`：日报、周报、月报页顶部的报头字（比如“AI日报”）。换了行业词以后重新生成：
  ```bash
  npm pack @fontsource/noto-sans-sc@5.3.0 && tar xzf fontsource-noto-sans-sc-5.3.0.tgz
  node scripts/nameplates.ts package
  ```
- 关于页的二维码：在后台“设置”里上传，或者把图片放进 `industry/brand/contact/`。
- 网页左上角的站名标志在 `apps/web/app/components/Logo.tsx`，默认用站名文字；有自己的 Logo 可以换成图片。

请不要使用 AIHOT 的名字和 Logo。

## 8. 页面文案：`industry/pages/`、`industry/changelog.json`

- `pages/terms.md`、`pages/privacy.md`：使用规则和隐私说明。**现在是模板**，上线前按你的实际情况改写，必要时请专业人士看一下。
- `changelog.json`：更新日志。新条目写在最前面，把 `latestVersion` 改成它的日期和时间。

## 9. 模型和部署

- 使用[个人 Gateway](deploy.md#使用个人-llm-gateway)时按部署手册配置。直接接入兼容模型的配置项见 [`.env.example`](../.env.example) 中的 `LLM_BASE_URL`、`LLM_API_KEY` 和 `LLM_MODEL`。
- 部署：见 [部署](deploy.md)。

## 改完以后检查

```bash
npm run typecheck
DATABASE_URL=postgres://…/myhot_test npm test     # 库名必须以 _test 或 _ci 结尾
node scripts/smoke.ts --base http://localhost:3000   # 站点跑起来以后
```

`tests/` 里有些测试用的是示例行业的分类、标签和公司（比如 `ai-models`、“模型发布”、Anthropic）。改了 `industry/taxonomy.ts` 以后这些测试会失败，把例子换成你行业里的对应项即可，测的规则本身不用改。

然后打开网站看一眼首页、全部动态、日报和关于页，再去后台“信源”页看信源是不是都抓成功了。

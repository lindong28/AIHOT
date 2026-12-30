# 部署

## 首次运行本仓

以下步骤从已检出的 AI Radar 仓库根目录开始，适用于独立的本机实例。已有公网实例的更新和回滚见[生产运维](operations/production.md)。先确认数据库、存储卷和端口与现有实例分开。[Compose 配置](../docker-compose.yml)默认项目名为 `aihot`，同机有其他实例时要使用独立的 Compose 项目和空闲端口。

1. 先查看[信源清单](../industry/sources.json)。运行 [seed](../scripts/seed.ts) 时，每个新 ID 会写入数据库，省略 `enabled` 时默认启用。同 ID 的既有来源保持原配置。本机有 Node.js 时，可用下列命令只读核对清单中的不同 ID 数量。

```sh
node -e "console.log(new Set(require('./industry/sources.json').sources.map(s => s.id)).size)"
```

2. 仅首次创建配置时，用 Node.js 24.11 或以上运行 `node scripts/init-env.ts`。它从 [环境模板](../.env.example) 生成 `.env`，在终端显示管理员密码。请在私有终端运行并妥善保存。已有 `.env` 时沿用并核对。没有 Node.js 的 Docker 主机可手动复制模板，设置 `ADMIN_PASSWORD`（至少 12 位）、`SESSION_SECRET`、`IMG_PROXY_SIGN_SECRET`、`POSTGRES_PASSWORD`，各自使用独立随机值。
3. **启动前核对 `.env`。** 模板里的 `COLLECT_ENABLED` 和 `MODEL_CALLS_ENABLED` 默认均为 `true`。只做开发或测试时，按[开发约定](../AGENTS.md)关闭以下开关。若使用 Docker 仅在本机浏览，设置 `PORT=127.0.0.1:3000`。

```dotenv
COLLECT_ENABLED=false
MODEL_CALLS_ENABLED=false
FEISHU_CONTENT_PUSH_ENABLED=false
FEISHU_INTERNAL_ENABLED=false
INDEXNOW_SUBMIT_ENABLED=false
```

需要真实采集时，先在后台核对已启用来源、[来源所需授权](sources.md#六种信源)和预算，再按目标环境配置模型或[个人 Gateway](#使用个人-llm-gateway)。更改配置后按相应启动方式更新进程。启用后可能产生采集与模型费用。

## 用 Docker（推荐）

主机需安装 Docker 和 Compose。完成上面的准备后运行以下命令。首次启动会迁移数据库并写入种子数据。

```bash
docker compose up -d --build
docker compose ps -a
```

检查 `setup` 是否成功退出，确认 `db`、`api`、`worker` 和 `web` 的状态。按默认端口打开 <http://localhost:3000>，从 `/admin` 登录并核对信源。关闭采集和模型调用时，空库不会自动生成新闻。已有信源记录也不能证明采集或模型处理成功。

### Google 管理员登录（可选）

在 [Google Auth Platform](https://console.cloud.google.com/auth/clients) 创建 Web application 客户端，将授权回调精确登记为 `https://你的域名/api/auth/google/callback`，与 `SITE_URL` 一致。本机开发可登记对应的 localhost 回调。后端授权码模式不需要 JavaScript origins。只请求 `openid email profile`，不需要 Gmail、Drive 或离线访问权限。

在后端 `.env` 设置 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_ADMIN_EMAILS`（逗号分隔完整邮箱）；按原迁移入口运行 `node scripts/migrate.ts`，再按原部署方式重建 Web、重启 API 和 Web。密码与飞书配置继续兼容。三个 Google 配置缺一时不显示 Google 按钮；没有任何登录方式时，生产 API 拒绝启动。采用分组凭据目录时，client ID/secret 放 `auth.env`，邮箱名单仍是进程环境配置。

只有已验证且在名单内的 Gmail / Google Workspace 邮箱可以进入后台；普通 Google 账号认证成功不授予管理权限。身份以 Google `sub` 绑定，不能用相同邮箱覆盖另一个已绑定主体。会话复用现有 30 天期限和 CSRF 保护，Google token 不落库。更改名单须重启 API，配置生效后既有 Google 会话也会重新检查名单；密码和飞书会话不受影响。

反向代理不要记录 `/api/auth/google/callback` 的查询串（含授权码和 state），也不要把它放进错误日志。生产 Nginx 模板为此回调关闭访问日志和会包含完整请求 URL 的错误日志，应用仍记录请求 ID、状态、耗时和脱敏失败阶段/代码；后端不记录 SDK 原始异常对象。回调响应不缓存且使用 `Referrer-Policy: no-referrer`。

登录事务有效期 10 分钟，绑定发起浏览器，回调原子消费。过期行由下一次登录发起时清理；每个 API 进程沿现有限流窗口限制新建事务，不声称跨重启或多实例的全局配额。取消、超时或验证失败后重新点击登录即可，不自动重放授权码。凭据发现入口见根目录 `credentials.manifest.json`；该清单只覆盖 Google 登录，不是全项目凭据盘点。

验收从 `/admin/login` 点击 Google，完成回调后进入原后台页面，确认刷新仍有会话、注销后不能访问；同时核对非名单账号拒绝。离线 `tests/google-auth.test.ts` 覆盖签名、issuer/audience/nonce、过期、重放、名单、CSRF 和旧密码登录，不能代替真实 Google 登录验收。

回滚到不认识 Google 会话的旧代码前，先在同一生产数据库执行 `DELETE FROM admin_sessions WHERE auth_provider = 'google';`，再切回旧 release；否则旧代码会继续接受未过期的 Google 会话且不检查 Google 名单。新增表和列保持兼容，不删除业务数据，也不回退数据库 schema。关闭 Google 登录并撤销现有会话时，清空名单后重启 API。

### 在中国大陆的服务器上

- 构建时 npm 走国内镜像：`docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`，然后 `docker compose up -d`。
- 拉取 Docker 镜像慢，先给 Docker 配置镜像加速。
- 海外信源抓不到时，在 `.env` 里设置 `EGRESS_PROXY_URL`：抓信源、图片和模型榜数据时走这个代理，调用模型接口不走。
- 对外提供网站服务需要先完成 ICP 备案，备案号填在 `industry/site.ts` 的 `icp`。

### 配域名和 HTTPS

先把域名解析到服务器，然后在 `.env` 里设置：

```bash
SITE_URL=https://example.com
SITE_DOMAIN=example.com
PORT=127.0.0.1:3000        # 3000 端口只给本机的 Caddy 用，不直接对外
TRUST_PROXY=true           # 访客地址从 Caddy 转来的请求头里读
```

再用带 HTTPS 的方式启动，Caddy 会自动申请和续期证书：

```bash
docker compose --profile https up -d --build
```

已经有 Nginx 的话，不用 Caddy，把站点反向代理到 `http://127.0.0.1:3000`，带上 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`，并在 `.env` 里设 `TRUST_PROXY=true`。`SITE_URL` 一定要写成读者实际访问的地址：生成的链接、RSS、分享图和 MCP 都用它。

### 更新

```bash
git pull
docker compose up -d --build
```

数据库迁移只做向后兼容的增量，更新时自动执行。

### 备份

在 `.env` 里配置 `DB_BACKUP_STORE_*`（任何 S3 兼容的对象存储），每天 04:10 自动备份到那里。也可以手动导出：

```bash
docker compose exec -T db pg_dump -U aihot aihot | gzip > myhot-$(date +%F).sql.gz
```

数据都在三个 Docker 卷里：`db`（数据库）、`data`（上传的图片、图片缓存、本地备份）、`caddy`（证书）。`docker compose down` 不会删除它们；`docker compose down -v` 会。

### 看日志

```bash
docker compose logs -f --tail 100 api worker web
```

后台的“运行”页能看到每个定时任务最近的结果，“信源”页能看到每个信源的抓取状况。

## 花多少钱

### 使用个人 llm-gateway

在 Gateway 中登记本站的稳定项目身份及个人资源范围，确认精确模型可用后，配置 `LLM_GATEWAY_URL`、`LLM_GATEWAY_PROJECT`、`LLM_MODEL`。`LLM_GATEWAY_MODE` 可用 `stream`（默认）或 `batch`；它表示 Gateway 路由偏好，本站仍接收完整 JSON 响应，不表示一定使用某个服务层级。`LLM_EXTRA_JSON` 等参数仍需与选定模型匹配。上游密钥只保存在 Gateway，本站不需要 `LLM_API_KEY`。

设置 Gateway 后，文本与向量都经它转发，不会退回直接调用供应商。向量可用 `EMBEDDINGS_ENABLED=false` 关闭；启用时必须显式指定 `EMBEDDING_MODEL`，维数可用 `EMBEDDING_DIMS` 指定。容器内的 `127.0.0.1` 指向容器自身，应填写 worker 实际能访问的 Gateway 地址。当前本机部署进度与尚待裁决的资源见 [切换清单](migration.md)。

本站使用 Gateway 仓维护的 `@lindong/llm-gateway-client`。启用新版消费者前，先升级 Gateway 并确认 `/api/capabilities` 宣告 retry policy v1，再执行数据库迁移（含 `0043_receipt_output_validation.sql`）与应用更新。旧服务端不支持时，客户端在模型派发前失败；不得以此退回直连供应商。

实例参数来自 `LLM_GATEWAY_MAX_ATTEMPTS=3`、`LLM_GATEWAY_ATTEMPT_TIMEOUT_MS=30000`、`LLM_GATEWAY_INITIAL_BACKOFF_MS=3000`，分别表示包含首次的 provider 次数、每次独立的时间上限与第一次退避。Gateway 执行退避和 provider 切换，本站不额外重发 fetch。`LLM_JSON_MAX_ATTEMPTS=3` 控制应用 JSON/schema 校验生成次数，失败后立即重新生成。配置由客户端实例读取；同一实例内不按每次请求修改，修改生产环境变量后需要重启 worker 才生效。

本站在每次生成前把新的 UUID 写入 `receipts.request_id` 与 `receipt_attempts.request_id`，再发送 `X-LLM-Request-ID` 并核对响应 identity（压缩响应使用 identity headers）。每次响应与 usage 先保存到 attempt，再校验 JSON；不合格记录 `output_validation_error`，同一业务回执内有界重试。预算在数据库认领事务中核对，worker 重启不会获得全新三次。成功保存业务结果后主回执变为 `completed`，旧失败 attempt 和未知费用继续保留。默认最坏为三次生成、每次三个 provider attempts，共九次，均可能收费；本站预算按生成回执计数，provider 明细在 Gateway ledger。

无法确认已收到结果的超时、连接中断、HTTP 错误，以及身份不匹配，仍保持 `unknown`，不自动重发。例外是能证明零 provider 派发的拒绝，以及已收到且 identity 匹配的指定输出校验失败；普通 502 不等于 JSON 失败。`fetch failed` 保留安全原因码，原因不明为 `UNKNOWN`，不记录可能含凭据的底层消息。Gateway 的 `ledger_unavailable` 503 不证明上游没有执行。按 UUID 核账后再使用[受控恢复入口](operations/receipt-recovery.md)，不能因等待已久就解除 unknown。

```sql
SELECT id, status, request_id, usage, error
FROM receipts WHERE id = '<后台显示的回执 ID>';
SELECT attempt, status, request_id, usage, error, output_validation_error
FROM receipt_attempts WHERE receipt_id = '<后台显示的回执 ID>'
ORDER BY attempt;
```

未取得金额时费用保持未知，不把 token 数当作实际账单。默认一次 Gateway HTTP 等待窗口为 160 秒，含三次 30 秒执行、两次候选等待与传输余量；窗口到期仍须查账。配置所得总窗口须低于本站回执过期阈值，具体参数校验以客户端为准。未配置 Gateway 时，原有供应商直连保留其网络行为，应用输出校验仍使用配置的生成次数上限。

- 上游示例中，首批 152 条资料约产生 930 次模型调用。本仓用量随启用的来源、更新频率、筛选和生成步骤变化。通过后台“模型与评测”查看各步骤的调用次数和输入输出 token。
- X、Dajiala 与 Jina 按各自的接入与计费方式使用。公众号也可走 Wechat2RSS。详见[信源类型](sources.md#六种信源)。
- 启用前在后台“设置 → 预算”核对各项服务的调用上限。实际费用还取决于响应规模和供应商的计费方式。

## 不用 Docker

先完成[首次运行准备](#首次运行本仓)，再用 Node.js 24.11 或以上和 PostgreSQL 16 或 17 创建独立本机实例。下面的 `createdb` 只在数据库尚不存在时执行。

```bash
npm ci
createdb myhot
```

在 `.env` 里加上：

```bash
DATABASE_URL=postgres://你的用户名@127.0.0.1:5432/myhot
API_BASE_URL=http://127.0.0.1:3001
```

核对 `DATABASE_URL` 指向独立数据库后，先执行迁移、写入种子和构建网页。随后在各自的终端启动 API、worker 和 Web。

```bash
node --env-file=.env scripts/migrate.ts
node --env-file=.env scripts/seed.ts
npm run build -w @aihot/web

node --env-file=.env apps/api/src/main.ts          # 接口，3001 端口
node --env-file=.env apps/worker/src/main.ts       # 后台任务
cd apps/web && NODE_ENV=production node --env-file=../../.env server.ts   # 网页，3000 端口
```

三个进程要一直运行，生产环境用 systemd 或 pm2 守护。

开发时用带热更新的方式：`npm run dev:api`、`npm run dev:worker`、`npm run dev:web`。开发时想免登录进后台，在 `.env` 里设 `DEV_AUTH_ROLE=admin`（生产环境会拒绝启动）。

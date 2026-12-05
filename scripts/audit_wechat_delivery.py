"""Read-only article-level checks for the wechat command of audit-source-gaps.py."""
import argparse
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import shlex
import subprocess
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen


def instant(value):
    # PostgreSQL emits variable fractions and Wechat2RSS stores nanoseconds; Python 3.9
    # accepts only 3 or 6 fractional digits in fromisoformat.
    value = re.sub(r'(\d\d:\d\d:\d\d)\.(\d+)', lambda m: m[1] + '.' + m[2][:6].ljust(6,'0'), value)
    timestamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if timestamp.tzinfo is None:
        raise ValueError('时间需要带时区')
    return timestamp


def article_key(url):
    parts = urlsplit(url)
    if parts.scheme != 'https' or parts.netloc.lower() != 'mp.weixin.qq.com':
        return None
    short = re.fullmatch(r'/s/([A-Za-z0-9_-]+)', parts.path)
    if short:
        return ('short', short[1])
    query = parse_qs(parts.query)
    if parts.path == '/s' and all(len(query.get(k, [])) == 1 for k in ('__biz', 'mid', 'idx', 'sn')):
        try:
            encoded = query['__biz'][0]
            biz = base64.b64decode(encoded + '=' * (-len(encoded) % 4), validate=True).decode('ascii')
        except (ValueError, UnicodeError):
            return None
        mid, idx = query['mid'][0], query['idx'][0]
        sn = query['sn'][0]
        if (re.fullmatch(r'[0-9]+', biz) and re.fullmatch(r'[1-9][0-9]*', mid)
                and re.fullmatch(r'[1-9][0-9]*', idx) and re.fullmatch(r'[0-9a-fA-F]{32}', sn)):
            return (biz, mid, idx, sn)
    return None


def evidence_keys(item):
    keys = {article_key(item['url'])}
    if item.get('canonicalUrl'):
        verified = article_key(item['canonicalUrl'])
        if verified is None or verified[0] == 'short' or any(k and k[0] != 'short' and k != verified for k in keys):
            raise ValueError('原文与核实的规范身份不一致')
        keys.add(verified)
    if None in keys or not item.get('evidence', '').strip():
        raise ValueError('每篇需要有效的微信文章 URL、发表时间及独立观察依据')
    instant(item['publishedAt'])
    return keys


def verified_accounts(items):
    identities = {}
    for item in items:
        keys = evidence_keys(item)
        short = next((k for k in keys if k[0] == 'short'), None)
        canonical = next((k for k in keys if k[0] != 'short'), None)
        if short and canonical and identities.setdefault(short, canonical) != canonical:
            raise ValueError('一个短链接对应不同文章')
    return {short: key[0] for short, key in identities.items()}


# Run beside the existing production database. Send only requested identities and return
# matching timestamps and URLs; the database also holds private login data.
UPSTREAM = """
import json, sqlite3, sys
from urllib.parse import urlsplit, parse_qs
q = json.load(sys.stdin)
db = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, timeout=5)
db.execute('pragma query_only=on')
db.execute('begin')
marks = lambda values: ','.join('?' for _ in values) or 'NULL'
biz, shorts = q['accounts'], q['shorts']
articles = []
for account, short, url, received in db.execute(
    'select biz_id,o_id,url,created_at from articles where biz_id in (' + marks(biz) +
    ') or o_id in (' + marks(shorts) + ')', [*biz, *shorts]):
    args = parse_qs(urlsplit(url).query)
    if short in shorts or (args.get('mid', [''])[0] in q['mids'] and str(account) in biz):
        articles.append({'short':short, 'url':url, 'receivedAt':received})
        if str(account) not in biz: biz.append(str(account))
accounts = {str(a):{'checkedAt':c, 'nextCheckAt':n, 'paused':bool(p)}
            for a,c,n,p in db.execute('select biz_id,check_time,next_check_time,paused from rsses where biz_id in (' + marks(biz) + ')', biz)}
print(json.dumps({'accounts':accounts,'articles':articles}))
"""


def remote(host, command, data):
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '--', host, shlex.join(command)],
                            input=data, capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise RuntimeError('生产只读查询未完成，请检查 SSH 和数据库读取权限')
    return json.loads(result.stdout)


def postgres(host, keys, since, until):
    params = {'mids': sorted({k[1] for k in keys if k[0] != 'short'}),
              'shorts': sorted({'https://mp.weixin.qq.com/s/' + k[1] for k in keys if k[0] == 'short'}),
              'since': since.isoformat(), 'until': until.isoformat()}
    # Only the base64 alphabet can enter this literal; dates and URLs remain data.
    encoded = base64.b64encode(json.dumps(params).encode()).decode()
    sql = f"""
BEGIN READ ONLY;
SET LOCAL statement_timeout='45s';
WITH args AS (SELECT convert_from(decode('{encoded}', 'base64'), 'UTF8')::jsonb j),
scope AS (
  SELECT a.id,a.url,a.title,a.revision,a.discovered_at,a.processing_state,a.processing_retry_at,
         w.reading_url,substring(w.canonical_identity from 5) AS canonical_url,
         (strpos(a.identity_key,'#')=0) AS whole_article,
         flags.recent
  FROM args, articles a JOIN sources s ON s.id=a.source_id
  LEFT JOIN wechat_reading_links w ON w.identity_key=a.identity_key
  CROSS JOIN LATERAL (SELECT a.discovered_at BETWEEN (j->>'since')::timestamptz AND (j->>'until')::timestamptz AND
                     (s.kind='mp_account' OR EXISTS (SELECT 1 FROM article_discoveries d JOIN sources ds ON ds.id=d.source_id
                                                  WHERE d.article_id=a.id AND ds.kind='mp_account')) AS recent) flags
  WHERE flags.recent OR (strpos(a.identity_key, '#')=0 AND (
    j->'mids' ? substring(a.url from '[?&]mid=([0-9]+)(&|$)') OR
    j->'mids' ? substring(w.canonical_identity from '[?&]mid=([0-9]+)(&|$)') OR
    j->'shorts' ? split_part(split_part(a.url,'?',1),'#',1) OR j->'shorts' ? w.reading_url))
)
SELECT coalesce(json_agg(row_to_json(x)), '[]') FROM (
  SELECT a.*,n.relevance,p.visibility,p.eligible,p.selected,p.visible_after,issue.stage AS body_issue,
         (published.input_revision=a.revision) AS current_publication
  FROM scope a LEFT JOIN publications p ON p.article_id=a.id
  LEFT JOIN analyses published ON published.id=p.analysis_id AND published.article_id=a.id
  LEFT JOIN wechat_body_issues issue ON issue.article_id=a.id AND issue.resolved_at IS NULL
  LEFT JOIN LATERAL (SELECT relevance FROM analyses WHERE article_id=a.id AND input_revision=a.revision
                     ORDER BY created_at DESC,id DESC LIMIT 1) n ON true
  ORDER BY a.discovered_at,a.id
) x;
COMMIT;
"""
    return remote(host, ['sudo', '-n', '-u', 'postgres', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-d', 'aihot'], sql)


def publication(row, now):
    if row.get('current_publication'):
        if row['visibility'] == 'withdrawn':
            return '已撤下'
        if row['eligible'] and row['visibility'] == 'public':
            if not row['selected']:
                return '进入全部动态'
            if row['visible_after'] and instant(row['visible_after']) <= now:
                return '进入精选'
            return '等待精选放行'
    return None


def outcome(row, now):
    if row['processing_state'] == 'failed':
        return '处理失败'
    public = publication(row, now)
    if public:
        return public
    if row['relevance'] == 'block':
        return '编辑筛除'
    if row.get('body_issue'):
        return '待修复正文'
    return '未取得本版公开结果'


class Canonical(HTMLParser):
    target = None

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == 'link' and 'canonical' in values.get('rel', '').split():
            self.target = values.get('href')


def detail(base, article_id):
    target = base.rstrip('/') + '/items/' + article_id
    try:
        with urlopen(Request(target, headers={'Accept': 'text/html'}), timeout=12) as response:
            parser = Canonical()
            parser.feed(response.read(160000).decode('utf-8', 'replace'))
            status = '已打开对应详情' if parser.target == target else '响应未确认文章身份'
            return {'url': target, 'status': status, 'http': response.status}
    except HTTPError as error:
        return {'url': target, 'status': '详情返回 ' + str(error.code), 'http': error.code}
    except (URLError, TimeoutError, OSError):
        return {'url': target, 'status': '读者入口未核实'}


def match(item, upstream, rows, now):
    keys = evidence_keys(item)
    up = []
    for article in upstream['articles']:
        candidates = {article_key(article['url']), ('short', article['short'])}
        if keys & candidates:
            up.append(article)
    for article in up:
        keys.update(k for k in (article_key(article['url']), ('short', article['short'])) if k)
    matches = [r for r in rows if r['whole_article'] and
               keys & {article_key(r[k]) for k in ('url', 'reading_url', 'canonical_url') if r.get(k)}]
    for row in matches:
        for field in ('url', 'canonical_url'):
            key = article_key(row[field]) if row.get(field) else None
            if key:
                keys.add(key)
    canonical = {k for k in keys if k[0] != 'short'}
    account = upstream['accounts'].get(next(iter(canonical))[0]) if len(canonical) == 1 else None
    result = {'input': item, 'upstream': up, 'account': account, 'articleIds': [r['id'] for r in matches]}
    if len(matches) > 1 or len(up) > 1 or len(canonical) > 1:
        state = '身份冲突待核实'
    elif matches:
        row = matches[0]
        state = outcome(row, now)
        result.update(articleId=row['id'], revision=row['revision'], arrivedAt=row['discovered_at'],
                      processingState=row['processing_state'], bodyIssue=row.get('body_issue'), publicPool=publication(row, now),
                      selectedVisibleAfter=row.get('visible_after') if row.get('selected') and
                      row.get('current_publication') else None)
    elif up:
        state = '上游已收，站内未找到'
    elif not account or account['paused'] or not account['checkedAt']:
        state = '缺少有效查号记录'
    elif instant(account['checkedAt']) >= instant(item['publishedAt']):
        state = '查号后两库仍未找到'
    else:
        state = '尚待发表后的查号'
    result['status'] = state
    return result


def main(argv):
    p = argparse.ArgumentParser(description='核对独立已知公众号原文及近期入库文章的交付情况')
    p.add_argument('--expected', required=True, type=Path, help='独立观察的文章 JSON 数组')
    p.add_argument('--ssh', required=True, help='拥有生产 PostgreSQL 与 Wechat2RSS 只读权限的 SSH 别名')
    p.add_argument('--wechat-db', default='/home/ubuntu/aihot/shared/wechat2rss/data/res.db')
    p.add_argument('--public-base', required=True, help='读者使用的站点 origin')
    p.add_argument('--hours', type=float, default=24, help='按站内入库时间盘点的最近小时数')
    p.add_argument('--out', type=Path, required=True, help='保存 JSON 和 Markdown 的新目录')
    args = p.parse_args(argv)
    if not 0 < args.hours <= 168 or args.out.exists():
        p.error('hours 应在 (0,168] 内，输出目录须为新目录')
    items = json.loads(args.expected.read_text())
    if not isinstance(items, list):
        p.error('expected 需要 JSON 数组')
    verified_accounts(items)
    keysets = [evidence_keys(i) for i in items]
    keys = set().union(*keysets)
    now = datetime.now(timezone.utc)
    since = now - timedelta(hours=args.hours)
    requested = {'accounts': sorted({k[0] for k in keys if k[0] != 'short'}),
                 'mids': sorted({k[1] for k in keys if k[0] != 'short'}),
                 'shorts': sorted({k[1] for k in keys if k[0] == 'short'})}
    upstream = remote(args.ssh, ['python3', '-c', UPSTREAM, args.wechat_db], json.dumps(requested))
    for a in upstream['articles']:
        if article_key(a['url']):
            keys.add(article_key(a['url']))
        keys.add(('short', a['short']))
    rows = postgres(args.ssh, keys, since, now)
    expected = [match(i, upstream, rows, now) for i in items]
    # Probe only the expressly supplied examples. An absent row has no public ID to request.
    ids = list(dict.fromkeys(m['articleId'] for m in expected if m.get('articleId')))
    with ThreadPoolExecutor(max_workers=4) as workers:
        pages = dict(zip(ids, workers.map(lambda i: detail(args.public_base, i), ids)))
    for m in expected:
        m['detail'] = pages.get(m.get('articleId'))
    recent = [{'id':r['id'], 'title':r['title'], 'revision':r['revision'], 'status':outcome(r, now),
               'processingState':r['processing_state'], 'bodyIssue':r['body_issue'], 'publicPool':publication(r, now),
               'arrivedAt':r['discovered_at'], 'retryAt':r['processing_retry_at']} for r in rows if r['recent']]
    counts = Counter(r['status'] for r in recent)
    body_issues = sum(bool(r['bodyIssue']) for r in recent)
    checked_at = datetime.now(timezone.utc).isoformat()
    report = {'since':since.isoformat(), 'until':now.isoformat(), 'checkedAt': checked_at, 'expected':expected, 'recent':recent}
    lines = ['# 公众号文章交付核查', '', f'核查 {len(expected)} 条独立观察。按站内入库时间另查 {len(recent)} 篇（{since.isoformat()} 至 {now.isoformat()}）。',
             '', '近期入库结果按当前版本统计。' + '，'.join(f'{k} {v} 篇' for k,v in counts.items()) + '。', '',
             '## 独立观察的原文', '']
    for m in expected:
        i = m['input']
        timing = [f"发表 {i['publishedAt']}"]
        if m['upstream']: timing.append(f"上游收录 {m['upstream'][0]['receivedAt']}")
        if m.get('arrivedAt'):
            hours = (instant(m['arrivedAt']) - instant(i['publishedAt'])).total_seconds() / 3600
            timing.append(f"站内入库 {m['arrivedAt']}（距发表 {hours:.1f} 小时）")
        if m.get('selectedVisibleAfter'):
            timing.append(f"精选放行时间 {m['selectedVisibleAfter']}")
        if m['account']: timing.append(f"上次查号 {m['account']['checkedAt']}，下次计划 {m['account']['nextCheckAt']}")
        reader = m['detail']
        entry = f"；[详情]({reader['url']}) {reader['status']}" if reader else ''
        extra = [v for v in (m.get('publicPool'), '正文故障尚未解决' if m.get('bodyIssue') else None) if v and v != m['status']]
        state = '，'.join([m['status'], *extra])
        lines.append(f"- [{i.get('title') or '原文'}]({i['url']})　{state}{entry}。{'；'.join(timing)}。依据：{i['evidence']}")
    lines += ['', '## 入库后需要排查', '']
    for r in recent:
        if r['processingState'] == 'failed' or r['bodyIssue']:
            label = '，'.join(s for s in (r['status'], '正文故障尚未解决' if r['bodyIssue'] else None) if s)
            lines.append(f"- {label}：{r['title']}（{r['id']}，版本 {r['revision']}），" +
                         (f"已安排重试 {r['retryAt']}" if r['retryAt'] else '未安排重试'))
    if not counts['处理失败'] and not body_issues: lines.append('该入库窗口内没有处于上述状态的文章。')
    lines += ['', f'独立清单只覆盖实际观察到的原文。公开池取当前投影，详情页实访截至 {checked_at}，检查限于所列样本的页面身份。查号时间不能证明公众号群发过这篇文章。']
    args.out.mkdir(parents=True, exist_ok=False)
    (args.out/'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    (args.out/'report.md').write_text('\n'.join(lines) + '\n')
    print(f"已核查 {len(expected)} 条独立观察、近期入库 {len(recent)} 篇，当前处理失败 {counts['处理失败']} 篇、正文故障未解决 {body_issues} 篇。报告 {args.out/'report.md'}")

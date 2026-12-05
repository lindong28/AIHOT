import importlib.util
import gzip
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import audit_wechat_delivery as wechat

spec = importlib.util.spec_from_file_location('audit', Path(__file__).with_name('audit-source-gaps.py'))
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


def item(id='one', url='https://x.com/Alice/status/123', name='X Alice'):
    return {'id': id, 'source': {'name': name}, 'links': {'original': url, 'aihot': 'https://aihot.news/items/' + id}, 'discoveredAt': '2026-10-06T01:00:00Z'}


def page(items, cursor=None):
    return {'schemaVersion': 1, 'query': {'mode': 'all', 'window': '7d', 'by': 'timeline'}, 'items': items, 'page': {'count': len(items), 'hasMore': cursor is not None, 'nextCursor': cursor}}


class SourceAuditTest(unittest.TestCase):
    def test_live_request_accepts_and_decodes_required_gzip(self):
        expected = page([item()])
        response = io.BytesIO(gzip.compress(json.dumps(expected).encode()))
        response.headers = {'Content-Encoding': 'gzip'}
        with patch.object(audit, 'urlopen', return_value=response) as open_request:
            self.assertEqual(audit.fetch_page('https://example.org', None), expected)
        self.assertEqual(open_request.call_args.args[0].get_header('Accept-encoding'), 'gzip')

    def test_identities(self):
        self.assertEqual(audit.identity(item()), 'x:alice')
        self.assertEqual(audit.identity(item(url='https://twitter.com/ALICE/status/5')), 'x:alice')
        self.assertEqual(audit.identity(item(url='https://mp.weixin.qq.com/s?__biz=MzU5NTkwNDU2OA%3D%3D')), 'wechat:3595904568')
        self.assertTrue(audit.identity(item(url='https://mp.weixin.qq.com/s/opaque')).startswith('unknown:'))
        self.assertTrue(audit.identity(item(url='https://x.com/i/status/123')).startswith('unknown:'))

    def test_match_states_and_scope(self):
        sources = [{'id': 'alice', 'kind': 'x_search', 'name': 'Alice', 'enabled': True, 'config': {'query': 'from:ALICE -filter:replies'}},
                   {'id': 'bob', 'kind': 'x_search', 'name': 'Bob', 'enabled': False, 'config': {'query': 'from:bob'}},
                   {'id': 'blog', 'kind': 'rss', 'name': 'Example blog', 'enabled': True, 'config': {'feedUrl': 'https://www.example.com/blog/rss'}}]
        items = [item(), item('b', 'https://x.com/bob/status/2'), item('c', 'https://x.com/carol/status/3'),
                 item('d', 'https://example.com/other/1', 'Example newsroom'), item('e', 'https://mp.weixin.qq.com/s/opaque')]
        result = {g['identity']: g for g in audit.compare(items, sources)}
        self.assertEqual(result['x:alice']['status'], 'configured')
        self.assertEqual(result['x:bob']['status'], 'disabled')
        self.assertEqual(result['x:carol']['status'], 'missing')
        self.assertEqual(result['web:Example newsroom']['status'], 'site_match_review')
        self.assertEqual(result['unknown:X Alice']['status'], 'unresolved')

    def test_aggregate_channel_keeps_publishers_together(self):
        items = [item('a', 'https://a.example/1', 'HN'), item('b', 'https://b.example/2', 'HN')]
        sources = [{'id': 'hn', 'name': 'HN feed', 'kind': 'rss', 'enabled': True, 'config': {'feedUrl': 'https://hn.example/feed'}}]
        result = audit.compare(items, sources, {'HN': ['hn']})
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['originalHosts'], ['a.example', 'b.example'])
        self.assertEqual(result[0]['status'], 'channel_configured')
        self.assertEqual(audit.compare(items, sources)[0]['status'], 'missing')

    def test_pagination_dedup_and_full_scan(self):
        pages = [page([item()], 'c1'), page([item(), item('two')])]
        seen = []
        def fetch(cursor):
            seen.append(cursor)
            return pages[len(seen)-1]
        result, items = audit.crawl(fetch)
        self.assertEqual(seen, [None, 'c1'])
        self.assertEqual(len(result), 2)
        self.assertEqual(len(items), 2)

    def test_incomplete_fails(self):
        with self.assertRaises(ValueError):
            audit.crawl(lambda _: page([item()], 'loop'))
        with self.assertRaises(ValueError):
            audit.crawl(lambda _: page([item()], 'next'), max_pages=1)
        bad = page([item()]); bad['query']['mode'] = 'selected'
        with self.assertRaises(ValueError):
            audit.validate_page(bad)
        bad = page([item()]); bad['items'][0]['links']['original'] = ''
        with self.assertRaises(ValueError):
            audit.validate_page(bad)
        with self.assertRaises(ValueError):
            audit.validate_inventory({'sources': []})

    def test_seed_default_and_timezone(self):
        s = audit.validate_inventory({'sources': [{'id': 'a', 'config': {}}]})
        self.assertTrue(s[0]['enabled'])
        with self.assertRaises(ValueError):
            audit.date('2026-10-06T00:00:00')

    def test_excluded_x_author_is_not_configured(self):
        s = {'kind': 'x_search', 'config': {'query': 'AI -from:alice from:bob'}}
        self.assertEqual(audit.source_keys(s), {'x:bob'})


class WechatArticleTest(unittest.TestCase):
    url = 'https://mp.weixin.qq.com/s?__biz=MTIz&mid=12345&idx=2&sn=abcdef1234567890abcdef1234567890'
    short = 'https://mp.weixin.qq.com/s/opaque'
    now = wechat.instant('2026-12-05T12:03:12.123456789+08:00')
    known = {'url': short, 'canonicalUrl': url, 'publishedAt': '2026-12-03T12:00:00+08:00',
             'evidence': '客户端原卡与原文'}
    feed = {'accounts': {'123': {'checkedAt': '2026-12-04T12:03:12.12345+08:00', 'paused': False}},
            'articles': []}

    def test_short_links_require_evidence_and_conflicting_aliases_fail(self):
        aliases = wechat.verified_accounts([self.known])
        result = audit.compare([item(url=self.short)], [], wechat_accounts=aliases)
        self.assertEqual(result[0]['identity'], 'wechat:123')
        source = {'id':'migrated','name':'M','kind':'mp_account','enabled':True,'config':{'bizId':'456','previousBizIds':['123']}}
        self.assertEqual(audit.compare([item(url=self.short)], [source], wechat_accounts=aliases)[0]['status'], 'configured')
        self.assertIsNone(wechat.article_key(self.url.replace('MTIz', '!MTIz')))
        with self.assertRaises(ValueError):
            wechat.verified_accounts([self.known, {**self.known,'canonicalUrl':self.url.replace('idx=2','idx=1')}])
        short_only = {k:v for k,v in self.known.items() if k!='canonicalUrl'}
        self.assertEqual(wechat.match(short_only, self.feed, [], self.now)['status'], '缺少有效查号记录')

    def test_absent_before_after_account_check_and_sibling(self):
        self.assertEqual(wechat.match(self.known, self.feed, [], self.now)['status'], '查号后两库仍未找到')
        later = {**self.known, 'publishedAt':'2026-12-05T12:00:00+08:00'}
        self.assertEqual(wechat.match(later, self.feed, [], self.now)['status'], '尚待发表后的查号')
        other = {'id':'sibling', 'url':self.url.replace('idx=2','idx=1'), 'whole_article':True}
        self.assertEqual(wechat.match(self.known, self.feed, [other], self.now)['articleIds'], [])
        wrong_sn = {'id':'wrong', 'url':self.url.replace('abcdef1','fbcdef1'), 'whole_article':True}
        self.assertEqual(wechat.match(self.known, self.feed, [wrong_sn], self.now)['articleIds'], [])

    def test_upstream_short_alias_and_different_editorial_outcomes(self):
        upstream = {**self.feed,'articles':[{'short':'opaque', 'url':self.url, 'receivedAt':'2026-12-04T01:00:00Z'}]}
        item = {k:v for k,v in self.known.items() if k!='canonicalUrl'}
        self.assertEqual(wechat.match(item,upstream,[],self.now)['status'], '上游已收，站内未找到')
        row = {'id':'source', 'url':self.url,'discovered_at':'2026-12-04T01:01:00Z','processing_state':'analyzed','whole_article':True,
               'revision':2,'current_publication':True,'relevance':'pass','visibility':'public','eligible':True,
               'selected':True,'visible_after':'2026-12-05T00:00:00Z'}
        self.assertEqual(wechat.match(item,upstream,[row],self.now)['status'], '进入精选')
        for changes, expected in [
            ({'current_publication':False},'未取得本版公开结果'),
            ({'processing_state':'failed','current_publication':False},'处理失败'),
            ({'processing_state':'new','current_publication':False,'body_issue':'feed'},'待修复正文'),
            ({'body_issue':'fetch_body'},'进入精选'),
            ({'current_publication':False,'processing_state':'blocked','relevance':'block'},'编辑筛除'),
            ({'visible_after':None},'等待精选放行'), ({'selected':False},'进入全部动态')]:
            self.assertEqual(wechat.outcome({**row,**changes},self.now),expected)
        conflict = {**row,'url':self.short,'canonical_url':self.url.replace('idx=2','idx=3')}
        self.assertEqual(wechat.match(self.known,upstream,[conflict],self.now)['status'], '身份冲突待核实')

    def test_html_requires_corresponding_canonical_page(self):
        target = 'https://example.org/items/one'
        for content, status in [(f'<link rel="canonical" href="{target}">','已打开对应详情'),
                                ('<title>Sign in</title>', '响应未确认文章身份')]:
            response = io.BytesIO(content.encode())
            response.status = 200
            with patch.object(wechat,'urlopen',return_value=response):
                self.assertEqual(wechat.detail('https://example.org','one')['status'],status)


if __name__ == '__main__':
    unittest.main()

import argparse
import gzip
import http.server
import importlib.machinery
import importlib.util
import json
import os
import random
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
PRADAR_PATH = ROOT_DIR / "bin" / "pradar"


def load_pradar_module(home_dir: Path):
    os.environ["PRADAR_HOME"] = str(home_dir)
    loader = importlib.machinery.SourceFileLoader("pradar_mod", str(PRADAR_PATH))
    spec = importlib.util.spec_from_loader("pradar_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class MockGatewayState:
    def __init__(self):
        self.tb_price = 299.0
        self.deal_price = 269.0
        self.pdd_status = 503
        self.deals_override = None


def start_mock_server(state: MockGatewayState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            if self.path.startswith("/v1/health"):
                self._send_json(200, {"ok": True, "version": "1.0", "providers": {"taobao": True, "jd": True, "pdd": False, "douyin": False}})
                return
            if self.path.startswith("/v1/price"):
                if "platform=pdd" in self.path:
                    self._send_json(state.pdd_status, {"code": state.pdd_status, "exact": False, "error": "platform_upstream_unconfigured:pdd"})
                    return
                self._send_json(
                    200,
                    {
                        "code": 0,
                        "data": {
                            "item_key": "taobao:99887766",
                            "resolved_query": "eQpA98APIDtdJwZkpqrFq5iGU0-99887766AABB",
                            "platform": "taobao",
                            "track_mode": "title_matched",
                            "actual_price": state.tb_price,
                            "origin_price": 329.0,
                            "currency": "CNY",
                            "stock": "unknown",
                            "supports_stock": False,
                            "title": "索尼 WH-1000XM5 降噪耳机",
                            "shop": "索尼影音旗舰店",
                            "link": "https://item.taobao.com/item.htm?id=99887766",
                            "caveats": ["需领券"],
                            "warnings": ["淘宝数字链接已通过标题与规格核验匹配到【索尼影音旗舰店】"],
                        },
                    },
                )
                return
            if self.path.startswith("/v1/search"):
                self._send_json(
                    200,
                    {
                        "code": 0,
                        "keyword": "灰色连帽卫衣 薄款",
                        "cached": False,
                        "platforms": {
                            "taobao": [{"platform": "taobao", "cat": "卫衣/绒衫", "title": "灰色连帽卫衣春秋薄款超长SEO堆砌测试标题用来验证完整标题无损透传逻辑是否正常生效 尾部规格12支/盒", "brand": "森马", "shop": "森马官方旗舰店", "price": 99.0, "origin_price": 129.0, "currency": "CNY", "caveats": ["需领券"], "flags": ["疑似配件"], "sales": "3200", "comments": 0, "good_rate": "", "rating": "4.9", "tags": ["天猫"], "link": "https://uland.taobao.com/item/edetail?id=AAA-1", "resolved_query": "AAA-1"}],
                            "jd": [{"platform": "jd", "cat": "男装/男士卫衣", "title": "灰色连帽卫衣薄款宽松", "brand": "ICH MODE", "shop": "ICH MODE京东自营专区", "price": 136.8, "origin_price": 159.0, "currency": "CNY", "caveats": [], "sales": "30天销36", "comments": 1000, "good_rate": "98%", "rating": "4.9", "tags": ["京东自营"], "link": "https://jingfen.jd.com/detail/TEST_1.html", "resolved_query": "AAAABBBBCCCCDDDD_TEST1111"}],
                            "pdd": [{"platform": "pdd", "cat": "男装", "title": "春秋薄款灰色连帽卫衣", "brand": "斑氏", "shop": "斑氏男装店", "price": 29.9, "origin_price": 42.0, "currency": "CNY", "caveats": ["拼团价"], "sales": "1.5万+", "comments": 0, "good_rate": "", "rating": "描述高/服务高", "tags": ["百亿补贴"], "link": "https://mobile.yangkeduo.com/goods.html?goods_id=75048887378", "resolved_query": "E9_TEST_SIGN_11111111"}],
                            "smzdm": [],
                        },
                        "diag": {
                            "taobao": {"raw": 12, "kept": 1},
                            "jd": {"raw": 20, "kept": 1},
                            "pdd": {"raw": 12, "kept": 1},
                            "smzdm": {"raw": 0, "kept": 0},
                        },
                        "errors": {},
                    },
                )
                return
            if self.path.startswith("/v1/deals"):
                deals = state.deals_override if state.deals_override is not None else [
                    {
                        "title": f"索尼 WH-1000XM5 头戴式降噪耳机 {state.deal_price}元",
                        "price": state.deal_price,
                        "mall": "京东",
                        "link": "https://www.smzdm.com/p/999/",
                        "worthy": 30,
                        "unworthy": 1,
                        "comments": 12,
                    }
                ]
                self._send_json(200, {"code": 0, "count": len(deals), "data": deals})
                return
            self._send_json(404, {"error": "not found"})

        def _send_json(self, code, obj):
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server, f"http://127.0.0.1:{port}"


class PradarUnitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.mod = load_pradar_module(self.home)

    def tearDown(self):
        self.tmp.cleanup()

    def test_evaluate_rule_blocks_price_rebound_false_alerts(self):
        # <=250: 300 -> 240 triggers
        hit, _ = self.mod.evaluate_rule("<=250", 24000, 30000, 30000, None, "unknown", "unknown", "")
        self.assertTrue(hit)
        # <=250: 240 -> 245 is a price increase while already below target -> MUST NOT trigger
        hit, _ = self.mod.evaluate_rule("<=250", 24500, 24000, 30000, None, "unknown", "unknown", "")
        self.assertFalse(hit)
        # <=250: 245 -> 220 drops further -> triggers
        hit, _ = self.mod.evaluate_rule("<=250", 22000, 24500, 30000, None, "unknown", "unknown", "")
        self.assertTrue(hit)

        # drop>=10% against baseline 300: 200 -> 220 rebound -> MUST NOT trigger
        hit, _ = self.mod.evaluate_rule("drop>=10%", 22000, 20000, 30000, None, "unknown", "unknown", "")
        self.assertFalse(hit)

        # new_low cold start with ref_low_cents=20000
        hit_no, _ = self.mod.evaluate_rule("new_low", 20500, 22000, 22000, None, "unknown", "unknown", "", ref_low_cents=20000)
        self.assertFalse(hit_no)
        hit_yes, _ = self.mod.evaluate_rule("new_low", 19500, 20500, 22000, None, "unknown", "unknown", "", ref_low_cents=20000)
        self.assertTrue(hit_yes)

    def test_format_alert_never_produces_double_minus(self):
        ch = {"platform": "taobao", "last_price_cents": 20000}
        up_msg = self.mod._format_price_alert(ch, 22000, "达到目标价 >=210", None, "（单件直购）", "", "unknown")
        self.assertNotIn("--", up_msg)
        self.assertIn("涨", up_msg)
        down_msg = self.mod._format_price_alert(ch, 18000, "达到目标价 <=190", None, "（需领券）", "", "unknown")
        self.assertIn("降 ¥20", down_msg)
        self.assertIn("-10.0%", down_msg)

    def test_chinese_adjacent_spec_and_deal_filtering(self):
        specs = self.mod._extract_spec_tokens("华为Mate60Pro 256G")
        self.assertIn("pro", specs)
        self.assertIn("256g", specs)
        self.assertTrue(self.mod._matches_specs("华为Mate60Pro 256GB 雅川青", specs))
        self.assertFalse(self.mod._matches_specs("华为Mate60 256GB 标准版", specs))

        deals = [
            {"title": "华为Mate60Pro 256GB 保护壳 19元", "cents": 1900, "worthy": 20, "unworthy": 0, "link": "https://a"},
            {"title": "华为Mate60Pro 256GB 拍2件 4200元", "cents": 420000, "worthy": 10, "unworthy": 0, "link": "https://b"},
            {"title": "华为Mate60Pro 256GB 坑单 3999元", "cents": 399900, "worthy": 1, "unworthy": 12, "link": "https://c"},
            {"title": "华为Mate60Pro 256GB 国行 4599元", "cents": 459900, "worthy": 25, "unworthy": 2, "link": "https://d"},
        ]
        best = self.mod._select_best_deal(deals, "华为Mate60Pro 256G", ["华为", "Mate60Pro"], [], "256G", single_only=True)
        self.assertIsNotNone(best)
        self.assertEqual(best["cents"], 459900)

    def test_ood_edge_cases_suffix_boundary_generic_category_consumables_and_upgrade_hijack(self):
        # 1. Single-letter suffix boundary: TiPlus7100 must NOT match TiPlus7100s; iPhone 16 must NOT match 16e
        ssd_deals = [
            {"title": "致态 TiPlus7100s 2TB 固态硬盘 1959元", "cents": 195900, "worthy": 5, "unworthy": 0, "link": "https://a"},
        ]
        self.assertIsNone(self.mod._select_best_deal(ssd_deals, "致态 TiPlus7100 2TB", ["致态", "7100"], [], "2TB", False))
        self.assertIsNone(self.mod._select_best_deal(ssd_deals, "致态 TiPlus7100 2TB", ["致态", "TiPlus7100"], [], "2TB", False))
        self.assertIsNone(self.mod._select_best_deal(ssd_deals, "致态 TiPlus7100 2TB 固态硬盘", [], [], "", False))
        iphone_deals = [
            {"title": "苹果 iPhone 16e 128GB 黑色 3999元", "cents": 399900, "worthy": 5, "unworthy": 0, "link": "https://a"},
            {"title": "苹果 iPhone16Pro 256GB 白色 6999元", "cents": 699900, "worthy": 5, "unworthy": 0, "link": "https://b"},
        ]
        self.assertIsNone(self.mod._select_best_deal(iphone_deals, "iPhone 16 128G", ["iPhone", "16"], [], "128G", False))
        # Concatenated multi-letter variant iPhone16Pro must STILL match iPhone 16 Pro
        hit_pro = self.mod._select_best_deal(iphone_deals, "iPhone 16 Pro 256G", ["iPhone", "16", "Pro"], [], "256G", False)
        self.assertIsNotNone(hit_pro)
        self.assertEqual(hit_pro["cents"], 699900)

        # 2. Pure generic Chinese brand+category allows PRO/mini models, while rejecting standalone consumables
        vac_deals = [
            {"title": "科沃斯 原装集尘袋 6只装 39元", "cents": 3900, "worthy": 5, "unworthy": 0, "link": "https://a"},
            {"title": "科沃斯 原装边刷滚刷拖布套装 49元", "cents": 4900, "worthy": 5, "unworthy": 0, "link": "https://b"},
            {"title": "科沃斯 T50 PRO 扫地机器人 自动洗拖布 2114元", "cents": 211400, "worthy": 5, "unworthy": 0, "link": "https://c"},
            {"title": "科沃斯 X12 扫地机器人 2459元", "cents": 245900, "worthy": 5, "unworthy": 0, "link": "https://d"},
        ]
        best_vac = self.mod._select_best_deal(vac_deals, "科沃斯扫地机器人", [], [], "", False)
        self.assertIsNotNone(best_vac)
        self.assertEqual(best_vac["cents"], 211400)

        # 3. Context-sensitive rice cooker inner pot: reject standalone 内胆, keep 有钛内胆 电饭煲
        cooker_deals = [
            {"title": "苏泊尔 原装球釜内胆 4L 89元", "cents": 8900, "worthy": 5, "unworthy": 0, "link": "https://a"},
            {"title": "苏泊尔 F40 有钛内胆 4L 电饭煲 161元", "cents": 16100, "worthy": 5, "unworthy": 0, "link": "https://b"},
        ]
        best_cooker = self.mod._select_best_deal(cooker_deals, "苏泊尔电饭煲 4L", [], [], "4L", False)
        self.assertIsNotNone(best_cooker)
        self.assertEqual(best_cooker["cents"], 16100)

        # 4. Upgrade-hijack & open-box blocking: reject Master3s升级版 and 外设拆包, keep 全新未拆封
        mouse_deals = [
            {"title": "罗技 大师系列MX Master4高性能无线鼠标Master3s升级版 593元", "cents": 59300, "worthy": 5, "unworthy": 0, "link": "https://a"},
            {"title": "罗技 MX Master 3S 无线蓝牙鼠标外设拆包 259元", "cents": 25900, "worthy": 5, "unworthy": 0, "link": "https://b"},
        ]
        self.assertIsNone(self.mod._select_best_deal(mouse_deals, "罗技 MX Master 3S 鼠标", ["罗技", "Master", "3S"], [], "", False))
        sealed_deals = [
            {"title": "罗技 MX Master 3S 无线蓝牙鼠标 全新未拆封 459元", "cents": 45900, "worthy": 5, "unworthy": 0, "link": "https://c"},
        ]
        sealed_hit = self.mod._select_best_deal(sealed_deals, "罗技 MX Master 3S 鼠标", ["罗技", "Master", "3S"], [], "", False)
        self.assertIsNotNone(sealed_hit)
        self.assertEqual(sealed_hit["cents"], 45900)

    def test_v2_schema_migration_allows_rewatching_bought_product(self):
        db_path = self.home / "data" / "radar.db"
        db_path.parent.mkdir(parents=True, exist_ok=True)
        legacy = sqlite3.connect(db_path)
        legacy.executescript(
            """
            CREATE TABLE products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                brand TEXT DEFAULT '',
                sku_code TEXT DEFAULT '',
                rule TEXT DEFAULT 'drop>=5%',
                interval_min INTEGER DEFAULT 60,
                cooldown_min INTEGER DEFAULT 180,
                cooldown_until INTEGER DEFAULT 0,
                expires_at INTEGER NOT NULL,
                status TEXT DEFAULT 'active',
                created_at INTEGER NOT NULL
            );
            CREATE TABLE channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id INTEGER NOT NULL,
                platform TEXT NOT NULL,
                adapter TEXT NOT NULL,
                target TEXT NOT NULL,
                extractor TEXT DEFAULT '',
                etag TEXT DEFAULT '',
                last_modified TEXT DEFAULT '',
                baseline_cents INTEGER DEFAULT 0,
                last_price_cents INTEGER DEFAULT 0,
                last_stock TEXT DEFAULT '有货',
                last_text TEXT DEFAULT '',
                fail_count INTEGER DEFAULT 0,
                next_run_at INTEGER DEFAULT 0,
                enabled INTEGER DEFAULT 1
            );
            CREATE TABLE price_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_id INTEGER NOT NULL,
                price_cents INTEGER NOT NULL,
                stock_status TEXT DEFAULT '有货',
                fetched_at INTEGER NOT NULL
            );
            CREATE TABLE events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id INTEGER NOT NULL,
                channel_id INTEGER DEFAULT 0,
                event_type TEXT NOT NULL,
                summary TEXT NOT NULL,
                url TEXT DEFAULT '',
                created_at INTEGER NOT NULL,
                dispatched INTEGER DEFAULT 0
            );
            INSERT INTO products (name, rule, expires_at, status, created_at)
            VALUES ('索尼XM5', '<=2000', 1900000000, 'bought', 1700000000);
            """
        )
        legacy.commit()
        legacy.close()

        conn = self.mod.get_db()
        # Inserting active product with same name as 'bought' product must succeed
        conn.execute(
            "INSERT INTO products (name, rule, expires_at, status, created_at) VALUES ('索尼XM5', '<=1900', 1900000000, 'active', 1700000100)"
        )
        conn.commit()
        # Inserting a SECOND active product with same name must still fail
        with self.assertRaises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO products (name, rule, expires_at, status, created_at) VALUES ('索尼XM5', '<=1800', 1900000000, 'active', 1700000200)"
            )
        conn.close()

    def test_modern_taobao_share_text_extracts_title_and_tk(self):
        raw = "【淘宝】https://e.tb.cn/h.jITlOjA?tk=JsSx6RnNI3o CZ005 新品日本PILOT百乐限量BanG Dream It's MyGo按动中性学生书写0.5"
        info = self.mod.parse_share_text(raw, resolve_short=False)
        self.assertEqual(info["platform"], "taobao")
        self.assertEqual(info["token"], "JsSx6RnNI3o")
        self.assertEqual(info["title"], "新品日本PILOT百乐限量BanG Dream It's MyGo按动中性学生书写0.5")

    def test_cross_platform_sqlite_lease_lock(self):
        conn = self.mod.get_db()
        t1 = self.mod.acquire_tick_lock(conn, lease_sec=60)
        self.assertTrue(bool(t1))
        t2 = self.mod.acquire_tick_lock(conn, lease_sec=60)
        self.assertEqual(t2, "")
        self.mod.release_tick_lock(conn, t1)
        t3 = self.mod.acquire_tick_lock(conn, lease_sec=60)
        self.assertTrue(bool(t3))
        self.mod.release_tick_lock(conn, t3)
        conn.close()


class PradarEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.state = MockGatewayState()
        self.server, self.base_url = start_mock_server(self.state)
        self.env = os.environ.copy()
        self.env["PRADAR_HOME"] = str(self.home)
        self.env["PRADAR_GATEWAY_BASE"] = self.base_url

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(PRADAR_PATH), *args],
            env=self.env,
            capture_output=True,
            text=True,
        )

    def test_check_is_read_only_and_pdd_auto_degrades_honestly(self):
        r = self.run_cli("check", "https://item.taobao.com/item.htm?id=99887766", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads(r.stdout)
        self.assertTrue(data["ok"])
        self.assertEqual(len(data["results"]), 2)

        # check must NOT persist any product
        ls = self.run_cli("list", "--json")
        self.assertEqual(json.loads(ls.stdout), [])

        # PDD link returns 503 from gateway -> auto-degrades to keyword_deal with warning
        r_pdd = self.run_cli(
            "quick",
            "【索尼 WH-1000XM5】 https://mobile.yangkeduo.com/goods.html?goods_id=12345",
            "250",
            "--must", "索尼,WH-1000XM5",
            "--json",
        )
        self.assertEqual(r_pdd.returncode, 0, r_pdd.stderr)
        out = json.loads(r_pdd.stdout)
        self.assertEqual(out["channels"][0]["track_mode"], "keyword_deal")
        self.assertTrue(any("拼多多" in w for w in out["warnings"]))

    def test_same_tick_cooldown_dedupes_dual_track_and_re_watch_after_bought(self):
        # Create dual-track Taobao + 全网好价 product (tb=299, deal=269)
        r = self.run_cli("quick", "https://item.taobao.com/item.htm?id=99887766", "250", "--must", "索尼,WH-1000XM5", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        created = json.loads(r.stdout)
        self.assertEqual(len(created["channels"]), 2)

        # Both channels drop below 250 simultaneously
        self.state.tb_price = 230.0
        self.state.deal_price = 220.0
        t1 = self.run_cli("tick", "--drain", "--json")
        self.assertEqual(t1.returncode, 0, t1.stderr)
        events = json.loads(t1.stdout)
        # Same-tick cooldown prevents sending 2 alerts for the same product
        self.assertEqual(len(events), 1)
        self.assertIn("降", events[0]["summary"])

        # Subsequent tick with price rebound (230 -> 240, still <=250) produces no alert
        self.state.tb_price = 240.0
        t2 = self.run_cli("tick", "--drain", "--json")
        self.assertEqual(json.loads(t2.stdout), [])

        # Close as bought, then re-watch the exact same product name -> succeeds
        cl = self.run_cli("close", created["name"], "--reason", "bought")
        self.assertEqual(cl.returncode, 0, cl.stderr)
        r2 = self.run_cli("quick", "https://item.taobao.com/item.htm?id=99887766", "210", "--name", created["name"], "--json")
        self.assertEqual(r2.returncode, 0, r2.stderr)

        # Doctor health check passes against mock gateway
        doc = self.run_cli("doctor", "--json")
        self.assertEqual(doc.returncode, 0, doc.stderr)
        doc_data = json.loads(doc.stdout)
        self.assertTrue(doc_data["gateway"]["ok"])
        self.assertEqual(doc_data["active_products"], 1)

    def test_check_has_zero_disk_side_effects_and_provenance_keeps_original_url(self):
        # 1. check on fresh PRADAR_HOME must create ZERO files on disk
        r = self.run_cli("check", "https://item.taobao.com/item.htm?id=99887766", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(list(self.home.iterdir()), [], "check must not create data/ or radar.db")

        # 2. Provenance: quick stores encrypted ID in resolved_query, NEVER overwrites original clickable target URL!
        q = self.run_cli("quick", "https://item.taobao.com/item.htm?id=99887766", "250", "--no-dual", "--json")
        self.assertEqual(q.returncode, 0, q.stderr)
        q_out = json.loads(q.stdout)
        self.assertEqual(q_out["channels"][0]["track_mode"], "title_matched")
        self.assertTrue(any("索尼影音旗舰店" in w for w in q_out["warnings"]))
        cmp_r = self.run_cli("compare", str(q_out["product_id"]), "--json")
        self.assertEqual(cmp_r.returncode, 0, cmp_r.stderr)
        cmp_out = json.loads(cmp_r.stdout)
        self.assertEqual(cmp_out["channels"][0]["url"], "https://item.taobao.com/item.htm?id=99887766")

        # 3. stage minimal JSON (no channels array) + watch --candidate succeeds
        st = self.run_cli("stage", '[{"name": "索尼 WH-1000XM5", "must_keywords": ["索尼", "WH-1000XM5"]}]', "--json")
        self.assertEqual(st.returncode, 0, st.stderr)
        w = self.run_cli("watch", "--candidate", "1", "--rule", "250", "--dry-run", "--json")
        self.assertEqual(w.returncode, 0, w.stderr)
        w_data = json.loads(w.stdout)
        self.assertTrue(w_data["dry_run"])
        self.assertEqual(len(w_data["channels"]), 1)

    def test_state_machine_invariants_and_streaming_gzip_and_auth_isolation(self):
        mod = load_pradar_module(self.home)
        conn = mod.get_db()
        now = int(time.time())

        # A. Cooldown + new_low must NEVER swallow the alert after cooldown expires
        conn.execute(
            "INSERT INTO products (name, rule, interval_min, cooldown_min, cooldown_until, expires_at, status, created_at) "
            "VALUES ('新低状态机测试', 'new_low', 60, 180, ?, ?, 'active', ?)",
            (now + 3600, now + 86400, now - 7200),
        )
        pid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO channels (product_id, platform, adapter, target, baseline_cents, last_price_cents, next_run_at, enabled) "
            "VALUES (?, 'taobao', 'commerce', 'https://item.taobao.com/item.htm?id=111', 30000, 30000, 0, 1)",
            (pid,),
        )
        cid = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.execute(
            "INSERT INTO price_history (channel_id, price_cents, stock_status, fetched_at) VALUES (?, 30000, 'unknown', ?)",
            (cid, now - 7200),
        )
        conn.commit()
        conn.close()

        mod.fetch_channel_data = lambda ch, allow_fallback=False, read_only=False: {
            "ok": True, "status": 200, "price_cents": 25000, "currency": "CNY",
            "stock": "unknown", "supports_stock": False, "text": "索尼测试", "link": "https://a",
            "etag": "", "last_mod": "", "caveats": [],
        }
        mod.cmd_tick(argparse.Namespace(due=False, product="", drain=False, limit=10, workers=1, json=True))
        conn = mod.get_db()
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM events WHERE product_id = ?", (pid,)).fetchone()[0], 0)
        # Expire cooldown and tick again with the same new-low price -> MUST alert!
        conn.execute("UPDATE products SET cooldown_until = 0 WHERE id = ?", (pid,))
        conn.commit()
        conn.close()
        mod.cmd_tick(argparse.Namespace(due=False, product="", drain=False, limit=10, workers=1, json=True))
        conn = mod.get_db()
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM events WHERE product_id = ?", (pid,)).fetchone()[0], 1)

        # B. new_c == 0 with changed text must NEVER overwrite last_price_cents with 0
        mod.fetch_channel_data = lambda ch, allow_fallback=False, read_only=False: {
            "ok": True, "status": 200, "price_cents": 0, "currency": "CNY",
            "stock": "unknown", "supports_stock": False, "text": "文本微变无价", "link": "https://a",
            "etag": "", "last_mod": "", "caveats": [],
        }
        conn.close()
        mod.cmd_tick(argparse.Namespace(due=False, product="", drain=False, limit=10, workers=1, json=True))
        conn = mod.get_db()
        self.assertEqual(conn.execute("SELECT last_price_cents FROM channels WHERE id = ?", (cid,)).fetchone()[0], 25000)

        # C. contains: is strictly edge-triggered
        hit1, _ = mod.evaluate_rule("contains:现货", 0, 0, 0, None, "unknown", "unknown", "索尼 现货", old_text="索尼 预售")
        hit2, _ = mod.evaluate_rule("contains:现货", 0, 0, 0, None, "unknown", "unknown", "索尼 现货 黑色", old_text="索尼 现货")
        self.assertTrue(hit1)
        self.assertFalse(hit2)

        # D. calibrate resets baseline, last_price_cents, and cooldown_until
        conn.execute("UPDATE products SET cooldown_until = ? WHERE id = ?", (now + 9999, pid))
        conn.commit()
        conn.close()
        mod.cmd_calibrate(argparse.Namespace(product=str(pid), price=229.0, rule="降10%", json=True))
        conn = mod.get_db()
        ch_after = conn.execute("SELECT baseline_cents, last_price_cents FROM channels WHERE id = ?", (cid,)).fetchone()
        p_after = conn.execute("SELECT rule, cooldown_until FROM products WHERE id = ?", (pid,)).fetchone()
        self.assertEqual(ch_after["baseline_cents"], 22900)
        self.assertEqual(ch_after["last_price_cents"], 22900)
        self.assertEqual(p_after["rule"], "drop>=10%")
        self.assertEqual(p_after["cooldown_until"], 0)
        conn.close()

        # E. expand_short_url streaming decompression handles >45KB gzip redirect cleanly
        rng = random.Random(42)
        big_body = "".join(rng.choices("abcdefghijklmnopqrstuvwxyz0123456789 ", k=70000))
        gz_payload = gzip.compress(f"<html><head><title>索尼WH-1000XM5 - 京东</title></head><body>{big_body}</body></html>".encode("utf-8"))
        seen_third_party_auth = []

        class LocalFaultHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): return
            def do_GET(self):
                if self.path == "/short":
                    self.send_response(302)
                    self.send_header("Location", "/product/100012043978.html")
                    self.end_headers()
                elif self.path.startswith("/product/"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(gz_payload)))
                    self.end_headers()
                    self.wfile.write(gz_payload)
                elif self.path == "/usd-page":
                    html_doc = '<html><head><title>Stardew Valley</title><meta itemprop="priceCurrency" content="USD"><meta itemprop="price" content="14.99"></head><body>$14.99</body></html>'.encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(html_doc)))
                    self.end_headers()
                    self.wfile.write(html_doc)
                elif self.path == "/thirdparty-feed":
                    seen_third_party_auth.append(self.headers.get("Authorization"))
                    raw_rss = b'<rss><channel><item><title>\xe7\xb4\xa2\xe5\xb0\xbc WH-1000XM5 1299\xe5\x85\x83</title><link>https://x.com/1</link></item></channel></rss>'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/xml")
                    self.send_header("Content-Length", str(len(raw_rss)))
                    self.end_headers()
                    self.wfile.write(raw_rss)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), LocalFaultHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            mod2 = load_pradar_module(self.home)
            mod2.SHORT_URL_HOSTS = mod2.SHORT_URL_HOSTS + ("127.0.0.1",)
            exp_u, exp_t = mod2.expand_short_url(f"http://127.0.0.1:{port}/short")
            self.assertIn("/product/100012043978.html", exp_u)
            self.assertEqual(exp_t, "索尼WH-1000XM5")

            # F. Foreign currency web page preserves USD and does not attach CNY feed
            r_usd = self.run_cli("check", f"http://127.0.0.1:{port}/usd-page", "--json")
            self.assertEqual(r_usd.returncode, 0, r_usd.stderr)
            usd_out = json.loads(r_usd.stdout)
            self.assertEqual(len(usd_out["results"]), 1)
            self.assertEqual(usd_out["results"][0]["currency"], "USD")
            self.assertEqual(usd_out["results"][0]["price"], "14.99")

            # G. Authorization header is NEVER sent to non-gateway third-party feed host
            mod2.save_config({**mod2.load_config(), "gateway_base": "https://radar.example.com", "commerce_key": "topsecret"})
            mod2.fetch_channel_data({
                "platform": "全网好价", "adapter": "feed",
                "target": f"http://127.0.0.1:{port}/thirdparty-feed",
                "fallback_keyword": "索尼 WH-1000XM5", "must_keywords": ["索尼", "WH-1000XM5"],
            }, read_only=True)
            self.assertEqual(seen_third_party_auth, [None])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_search_is_read_only_grouped_by_platform_and_zero_disk_writes(self):
        ro_home = self.home / "ro_search_home"
        ro_home.mkdir()
        env = os.environ.copy()
        env["PRADAR_HOME"] = str(ro_home)
        env["PRADAR_GATEWAY_BASE"] = self.base_url
        r_json = subprocess.run(
            [sys.executable, "-B", str(PRADAR_PATH), "search", "灰色连帽卫衣 薄款", "--json"],
            capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(r_json.returncode, 0, r_json.stderr)
        data = json.loads(r_json.stdout)
        self.assertTrue(data["ok"])
        self.assertEqual(len(data["platforms"]["taobao"]), 1)
        self.assertEqual(data["platforms"]["taobao"][0]["cat"], "卫衣/绒衫")
        self.assertEqual(data["platforms"]["taobao"][0]["flags"], ["疑似配件"])
        self.assertNotIn("…", data["platforms"]["taobao"][0]["title"])
        self.assertIn("完整标题无损透传", data["platforms"]["taobao"][0]["title"])
        self.assertIn("12支/盒", data["platforms"]["taobao"][0]["title"])
        self.assertEqual(data["diag"]["smzdm"], {"raw": 0, "kept": 0})
        self.assertEqual(len(data["platforms"]["jd"]), 1)
        self.assertEqual(len(data["platforms"]["pdd"]), 1)

        # --page 2 echoes page cleanly in JSON output
        r_p2 = subprocess.run(
            [sys.executable, "-B", str(PRADAR_PATH), "search", "灰色连帽卫衣 薄款", "--page", "2", "--json"],
            capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(r_p2.returncode, 0, r_p2.stderr)
        self.assertEqual(json.loads(r_p2.stdout)["page"], 2)

        # Strict --must filtering surfaces cli_drop in diag so agent knows gateway had hits
        r_drop = subprocess.run(
            [sys.executable, "-B", str(PRADAR_PATH), "search", "灰色连帽卫衣 薄款", "--must", "不存在品牌", "--json"],
            capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(r_drop.returncode, 1)
        drop_data = json.loads(r_drop.stdout)
        self.assertEqual(drop_data["diag"]["taobao"]["cli_drop"], 1)
        self.assertEqual(drop_data["diag"]["taobao"]["kept"], 0)
        r_txt = subprocess.run(
            [sys.executable, "-B", str(PRADAR_PATH), "search", "灰色连帽卫衣 薄款"],
            capture_output=True, text=True, env=env, check=False,
        )
        self.assertEqual(r_txt.returncode, 0, r_txt.stderr)
        self.assertIn("### 淘宝 / 天猫", r_txt.stdout)
        self.assertIn("### 京东", r_txt.stdout)
        self.assertIn("### 拼多多", r_txt.stdout)
        self.assertEqual(list(ro_home.iterdir()), [], "search MUST NOT create any files on disk")

        # commerce_key must NOT crash _fetch_gateway_search (regression for _same_origin NameError)
        env_key = {**env, "PRADAR_COMMERCE_KEY": "demo_token"}
        r_key = subprocess.run(
            [sys.executable, "-B", str(PRADAR_PATH), "search", "灰色连帽卫衣 薄款", "--spec", "L码", "--json"],
            capture_output=True, text=True, env=env_key, check=False,
        )
        self.assertEqual(r_key.returncode, 0, r_key.stderr)
        self.assertEqual(len(json.loads(r_key.stdout)["platforms"]["taobao"]), 1)

    def test_search_filter_uland_url_preservation_and_staged_resolved_query(self):
        mod = load_pradar_module(self.home)
        # 1. uland.taobao.com encrypted open_iid URL must NEVER be corrupted to random digits
        uland = "https://uland.taobao.com/item/edetail?id=7gamRaVc4t53O8o3nJfQ6sgUV-YRGY39sjKKZjb3dTRB"
        self.assertEqual(mod.normalize_url(uland), uland)
        self.assertEqual(
            mod.normalize_url("https://item.taobao.com/item.htm?id=745612345678&spm=a"),
            "https://item.taobao.com/item.htm?id=745612345678",
        )

        # 2. Thin client filter honors explicit --single-only / --must / --exclude / --spec and enriches caveats,
        #    while NEVER mis-killing phone cases (保护套/支架) or Switch consoles (Joy-Con手柄) passed by the gateway!
        items = [
            {"title": "拍2件 趴款奶蛙抱枕", "price": 19.9, "caveats": ["需多件"]},
            {"title": "趴款奶蛙抱枕 毛绒公仔", "price": 23.77, "caveats": []},
        ]
        got = mod._filter_search_items(items, "奶蛙抱枕60cm", [], [], "", single_only=True)
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["price"], 23.77)

        cases = mod._filter_search_items(
            [
                {"title": "弘卓适用iPhone16Pro手机壳苹果16pro磁吸手机壳透明保护套带支架防摔", "price": 48.0, "caveats": []},
                {"title": "品胜适用苹果18Promax手机壳iphone17防摔16Pro磁吸外壳", "price": 28.48, "caveats": []},
            ],
            "iPhone 16 Pro 磁吸手机壳", [], [], "", False,
        )
        self.assertEqual(len(cases), 2)

        sw = mod._filter_search_items(
            [{"title": "Nintendo Switch OLED 游戏机港版彩色Joy-Con手柄任天堂掌机", "price": 2450.0, "caveats": []}],
            "任天堂 Switch OLED", [], [], "", False,
        )
        self.assertEqual(len(sw), 1)

        # Caveat enrichment (临期 / 微瑕) and unit equivalence remain intact
        cav_items = mod._filter_search_items(
            [
                {"title": "木林森防晒衣女薄款UPF50+", "price": 99.0, "shop": "临期清仓专区", "caveats": []},
                {"title": "茅台飞天53度500ml【B类瑕疵喝品】", "price": 1666.0, "shop": "微瑕名酒自营", "caveats": []},
            ],
            "防晒衣", [], [], "", False,
        )
        self.assertIn("临期", cav_items[0]["caveats"])
        self.assertIn("微瑕", cav_items[1]["caveats"])
        self.assertTrue(mod._token_in_text("20000毫安", "Anker安克充电宝20000mAh"))
        self.assertTrue(mod._token_in_text("20000毫安", "Anker安克充电宝2万毫安"))

        # Apparel height/weight (170cm 55kg / 170/55 / S/M) never kills clothing search even when passed in --spec
        down = mod._filter_search_items(
            [{"title": "森马长款轻薄90白鸭绒羽绒服女冬", "price": 219.0, "caveats": []}],
            "长款轻薄羽绒服 170cm 55kg", [], [], "170cm 55kg S/M", False,
        )
        self.assertEqual(len(down), 1)

        # Official powerbank ("适用苹果") & AirPods ("适用iPhone") pass interactive search filter
        anker = mod._filter_search_items(
            [{"title": "Anker安克自带线充电宝20000毫安45W快充适用苹果华为", "shop": "Anker安克官方旗舰店", "price": 133.44, "caveats": []}],
            "安克 充电宝 20000毫安", ["安克"], [], "", False,
        )
        self.assertEqual([x["price"] for x in anker], [133.44])
        airpods = mod._filter_search_items(
            [{"title": "Apple/苹果 AirPods 5（支持主动降噪）蓝牙耳机 适用iPhone", "shop": "Apple产品京东自营旗舰店", "price": 999.0, "caveats": []}],
            "苹果 蓝牙耳机", [], [], "", False,
        )
        self.assertEqual([x["price"] for x in airpods], [999.0])

        # 2e. Natural Chinese rules & structured JSON error (never raw Traceback) & compact feed keyword
        self.assertEqual(mod._strip_search_noise_params("6000 内存条", False), "6000 内存条")
        self.assertEqual(mod.validate_rule("低于100"), "<=100")
        self.assertEqual(mod.validate_rule("140元以下"), "<=140")
        self.assertEqual(mod.validate_rule("≤199.5"), "<=199.5")
        self.assertEqual(mod.validate_rule("跌10%"), "drop>=10%")
        self.assertEqual(mod._compact_feed_keyword("苏泊尔（SUPOR）星星石不粘炒锅酷石系", ["苏泊尔", "不粘锅"], "32cm"), "苏泊尔 不粘锅 32cm")
        r_bad_rule = self.run_cli("quick", "索尼 WH-1000XM5", "随便乱写规则", "--dry-run", "--json")
        self.assertEqual(r_bad_rule.returncode, 1)
        self.assertNotIn("Traceback", r_bad_rule.stderr)
        bad_json = json.loads(r_bad_rule.stdout)
        self.assertEqual(bad_json["ok"], False)
        self.assertIn("不支持的规则", bad_json["error"])

        # 3. stage + watch --candidate with raw resolved_query preserves commerce adapter
        st = self.run_cli(
            "stage",
            json.dumps([{"name": "索尼 WH-1000XM5", "url": "7gamRaVc4t53O8o3nJfQ6sgUV-YRGY39sjKKZjb3dTRB"}]),
            "--json",
        )
        self.assertEqual(st.returncode, 0, st.stderr)
        w = self.run_cli("watch", "--candidate", "1", "--rule", "250", "--dry-run", "--json")
        self.assertEqual(w.returncode, 0, w.stderr)
        w_out = json.loads(w.stdout)
        self.assertEqual(w_out["channels"][0]["adapter"], "commerce")
        self.assertEqual(w_out["channels"][0]["platform"], "taobao")

    def test_golden_real_traffic_fixtures_hit_zero_fp_and_full_parity(self):
        eval_mod_path = ROOT_DIR / "tests" / "eval_fixtures.py"
        loader = importlib.machinery.SourceFileLoader("eval_fixtures_mod", str(eval_mod_path))
        spec = importlib.util.spec_from_loader("eval_fixtures_mod", loader)
        ev = importlib.util.module_from_spec(spec)
        loader.exec_module(ev)
        summary = ev.run_eval()
        self.assertEqual(summary["failures"]["price"], [])
        self.assertEqual(summary["failures"]["caveats"], [])
        self.assertEqual(summary["failures"]["smzdm_ingestion"], [])
        self.assertEqual(summary["failures"]["share_texts"], [])
        self.assertEqual(summary["failures"]["smzdm_30_groups"], [])
        self.assertEqual(summary["failures"]["taobao_8_groups"], [])
        self.assertEqual(summary["failures"]["steam_html"], [])


if __name__ == "__main__":
    unittest.main()

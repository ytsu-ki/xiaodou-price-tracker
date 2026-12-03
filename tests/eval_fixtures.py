#!/usr/bin/env python3
"""
Pure-stdlib offline evaluation harness for Price Radar (bin/pradar + gateway/server.mjs).
Evaluates:
  1. Shared price / caveat / SMZDM ingestion accuracy & JS <-> Python parity
  2. Dirty share-text parsing accuracy
  3. 30 real captured SMZDM groups (FPR, Recall, Precision)
  4. 8 Taobao title-search groups (6 real + 2 adversarial cross-model)
  5. Steam HTML currency + price extraction
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures"
PRADAR_PATH = ROOT / "bin" / "pradar"


def load_pradar(tmp_home: Path):
    os.environ["PRADAR_HOME"] = str(tmp_home)
    loader = importlib.machinery.SourceFileLoader("pradar_eval_mod", str(PRADAR_PATH))
    spec = importlib.util.spec_from_loader("pradar_eval_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def eval_node_shared(shared_data: dict) -> dict:
    """Invoke gateway/server.mjs via Node to evaluate the exact same shared fixtures."""
    js_script = r"""
import fs from "node:fs";
import * as gwMod from "./gateway/server.mjs";

const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const gw = gwMod.createGateway({ RATE_LIMIT_PER_MIN: "0" }, async () => ({ ok: true, status: 200, async json() { return {}; } }));

// Evaluate SMZDM price parsing via gateway /v1/deals with a single-row mock
async function evalSmzdmRow(row) {
  const g = gwMod.createGateway({ RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    if (url.includes("api.smzdm.com")) {
      return { ok: true, status: 200, async json() { return { error_code: "0", data: { rows: [row] } }; } };
    }
    return { ok: false, status: 503, async text() { return ""; } };
  });
  const res = await g.handle({ url: "/v1/deals?keyword=probe" });
  const body = JSON.parse(res.body);
  return body.data || [];
}

const out = { price_cases: [], smzdm_ingestion: [], taobao_title: [] };

for (const c of data.price_cases) {
  // Feed as SMZDM article_price to observe gateway's actual price extraction
  const rows = await evalSmzdmRow({
    article_channel_type: "faxian",
    article_title: "测试商品",
    article_price: c.text,
    article_url: "https://www.smzdm.com/p/1/",
    article_mall: "京东",
    publish_date_lt: "1796190000",
  });
  const got = rows.length ? Math.round((Number(rows[0].price) || 0) * 100) : 0;
  const cur = rows.length ? (rows[0].currency || "") : "";
  out.price_cases.push({ id: c.id, got_cents: got, got_currency: cur });
}

for (const s of data.smzdm_ingestion_cases) {
  const rows = await evalSmzdmRow(s.row);
  out.smzdm_ingestion.push({
    id: s.id,
    accepted: rows.length > 0,
    got_cents: rows.length ? Math.round((Number(rows[0].price) || 0) * 100) : 0,
    got_published_at: rows.length ? (rows[0].published_at || 0) : 0,
    got_currency: rows.length ? (rows[0].currency || "") : "",
  });
}

// Evaluate Taobao title-search groups via /v1/price
const gt = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const tbReal = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const tbMap = Object.fromEntries(tbReal.map((x) => [x.id, x]));

for (const tg of gt.taobao_title_groups) {
  const src = tg.synthetic ? tg : tbMap[tg.id];
  const g = gwMod.createGateway({ ZTK_APPKEY: "k", ZTK_SID: "1", ZTK_PID: "mm_1_2_3", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    if (url.includes("api_all.ashx")) {
      return { ok: true, status: 200, async json() { return { status: 200, content: src.items }; } };
    }
    if (url.includes("open_gaoyongzhuanlian.ashx")) {
      const mId = new URL(url).searchParams.get("num_iid");
      const found = src.items.find((x) => x.tao_id === mId) || src.items[0];
      return { ok: true, status: 200, async json() { return { status: 200, content: [found] }; } };
    }
    return { ok: true, status: 200, async json() { return { status: 301, content: "no" }; } };
  });
  const res = await g.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=999999999999")}&title=${encodeURIComponent(src.user_title)}`,
  });
  const body = JSON.parse(res.body);
  out.taobao_title.push({
    id: tg.id,
    matched: res.status === 200,
    status: res.status,
    track_mode: body?.data?.track_mode || "",
    title: body?.data?.title || "",
    shop: body?.data?.shop || "",
    price: body?.data?.actual_price || 0,
  });
}

console.log(JSON.stringify(out));
"""
    p = subprocess.run(
        [
            "node", "--input-type=module", "-e", js_script,
            str(FIX / "shared_price_caveats.json"),
            str(FIX / "ground_truth.json"),
            str(FIX / "zhetaoke_tb_search.json"),
        ],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )
    if p.returncode != 0:
        raise RuntimeError(f"Node eval failed:\n{p.stderr}\n{p.stdout}")
    return json.loads(p.stdout)


def run_eval() -> dict:
    shared = json.loads((FIX / "shared_price_caveats.json").read_text(encoding="utf-8"))
    share_texts = json.loads((FIX / "share_texts.json").read_text(encoding="utf-8"))
    gt = json.loads((FIX / "ground_truth.json").read_text(encoding="utf-8"))
    smzdm_batch = json.loads((FIX / "smzdm_raw_batch.json").read_text(encoding="utf-8"))

    node_res = eval_node_shared(shared)

    with tempfile.TemporaryDirectory() as td:
        m = load_pradar(Path(td))

        # 1. Price parsing (Python vs Node + Parity)
        py_price_ok = 0
        js_price_ok = 0
        parity_ok = 0
        price_fails = []
        node_price_map = {x["id"]: x for x in node_res["price_cases"]}
        for c in shared["price_cases"]:
            py_got = m.parse_price_cents(c["text"])
            js_got = node_price_map[c["id"]]["got_cents"]
            exp = c["expected_cents"]
            if py_got == exp:
                py_price_ok += 1
            if js_got == exp:
                js_price_ok += 1
            if py_got == js_got:
                parity_ok += 1
            if py_got != exp or js_got != exp or py_got != js_got:
                price_fails.append({"id": c["id"], "text": c["text"], "exp": exp, "py": py_got, "js": js_got})

        # 2. Caveats (Python)
        cav_ok = 0
        cav_fails = []
        for c in shared["caveat_cases"]:
            got = m.extract_caveats(c["text"])
            inc_ok = all(x in got for x in c.get("expected_include", []))
            exc_ok = all(x not in got for x in c.get("expected_exclude", []))
            if inc_ok and exc_ok:
                cav_ok += 1
            else:
                cav_fails.append({"id": c["id"], "text": c["text"], "got": got, "exp_inc": c.get("expected_include", []), "exp_exc": c.get("expected_exclude", [])})

        # 3. SMZDM Ingestion (Python direct & Node gateway)
        ing_py_ok = 0
        ing_js_ok = 0
        ing_fails = []
        node_ing_map = {x["id"]: x for x in node_res["smzdm_ingestion"]}
        for s in shared["smzdm_ingestion_cases"]:
            payload = json.dumps({"error_code": "0", "data": {"rows": [s["row"]]}}, ensure_ascii=False)
            deals, _ = m._parse_deals_payload(payload)
            py_acc = len(deals) > 0
            py_c = deals[0]["cents"] if py_acc else 0
            py_pub = deals[0].get("published_at", 0) if py_acc else 0
            js_r = node_ing_map[s["id"]]

            def _ok(acc, cents, pub):
                if acc != s["expected_accepted"]:
                    return False
                if acc:
                    if cents != s["expected_cents"]:
                        return False
                    if pub != s["expected_published_at"]:
                        return False
                return True

            if _ok(py_acc, py_c, py_pub):
                ing_py_ok += 1
            if _ok(js_r["accepted"], js_r["got_cents"], js_r["got_published_at"]):
                ing_js_ok += 1
            if not _ok(py_acc, py_c, py_pub) or not _ok(js_r["accepted"], js_r["got_cents"], js_r["got_published_at"]):
                ing_fails.append({
                    "id": s["id"],
                    "exp_acc": s["expected_accepted"],
                    "py": {"acc": py_acc, "cents": py_c, "pub": py_pub},
                    "js": js_r,
                })

        # 4. Share text parsing
        sh_ok = 0
        sh_fails = []
        for c in share_texts:
            info = m.parse_share_text(c["raw"], resolve_short=False)
            ok = True
            if c.get("expected_platform") and info["platform"] != c["expected_platform"]:
                ok = False
            if c.get("expected_token") and info["token"] != c["expected_token"]:
                ok = False
            if c.get("expected_token_contains") and c["expected_token_contains"] not in info["token"]:
                ok = False
            if c.get("expected_url") and info["url"] != c["expected_url"]:
                ok = False
            if c.get("expected_title_contains") and c["expected_title_contains"] not in info["title"]:
                ok = False
            if c.get("expected_title_not_equals") and info["title"] == c["expected_title_not_equals"]:
                ok = False
            for bad in c.get("expected_title_not_contains", []):
                if bad in info["title"]:
                    ok = False
            if ok:
                sh_ok += 1
            else:
                sh_fails.append({"id": c["id"], "got": info})

        # 5. 30 Real SMZDM Groups (end-to-end with deterministic captured_at clock & 14d freshness)
        tp = fp = tn = fn = 0
        stale_ok = stale_total = 0
        smzdm_fails = []
        for g in smzdm_batch:
            gid = g["id"]
            spec_gt = gt["smzdm_groups"][gid]
            raw_str = json.dumps(g["raw"], ensure_ascii=False)
            deals, _ = m._parse_deals_payload(raw_str)
            best, best_stale = m._select_best_deal(
                deals, g["query"], g["must"], [], g["spec"], g["single_only"],
                now_ts=g["captured_at"], return_stale=True,
            )
            matched = best is not None and (best.get("cents", 0) > 0)
            if spec_gt.get("expect_stale_ref"):
                stale_total += 1
                if (
                    best_stale is not None
                    and spec_gt["stale_min_cents"] <= best_stale["cents"] <= spec_gt["stale_max_cents"]
                    and not any(w in (best_stale["title"] + " " + best_stale.get("link", "")) for w in spec_gt.get("forbidden_substrings", []))
                ):
                    stale_ok += 1
                else:
                    smzdm_fails.append({"id": gid, "type": "STALE_REF_MISS", "got_stale": best_stale})
            if spec_gt["expect_match"]:
                if not matched:
                    fn += 1
                    smzdm_fails.append({"id": gid, "type": "FN", "query": g["query"], "got": None})
                else:
                    bad_sub = [w for w in spec_gt.get("forbidden_substrings", []) if w in (best["title"] + " " + best.get("link", ""))]
                    in_range = spec_gt["min_valid_cents"] <= best["cents"] <= spec_gt["max_valid_cents"]
                    if bad_sub or not in_range:
                        fp += 1
                        smzdm_fails.append({
                            "id": gid, "type": "FP_WRONG_ITEM", "query": g["query"],
                            "got_cents": best["cents"], "got_title": best["title"][:70],
                            "bad_sub": bad_sub, "range": [spec_gt["min_valid_cents"], spec_gt["max_valid_cents"]],
                        })
                    else:
                        tp += 1
            else:
                if matched:
                    fp += 1
                    smzdm_fails.append({
                        "id": gid, "type": "FP_SHOULD_REJECT", "query": g["query"],
                        "got_cents": best["cents"], "got_title": best["title"][:70],
                    })
                else:
                    tn += 1

        # 6. Taobao title-search groups (gateway)
        tb_tp = tb_fp = tb_tn = tb_fn = 0
        tb_fails = []
        node_tb_map = {x["id"]: x for x in node_res["taobao_title"]}
        for tg in gt["taobao_title_groups"]:
            r = node_tb_map[tg["id"]]
            if tg["expect_match"]:
                if not r["matched"]:
                    tb_fn += 1
                    tb_fails.append({"id": tg["id"], "type": "FN", "got": r})
                else:
                    bad_sub = [w for w in tg.get("forbidden_substrings", []) if w in r["title"]]
                    need_sub = tg.get("expected_title_contains", "")
                    if bad_sub or (need_sub and need_sub.lower() not in r["title"].lower()):
                        tb_fp += 1
                        tb_fails.append({"id": tg["id"], "type": "FP_WRONG_ITEM", "got": r})
                    else:
                        tb_tp += 1
            else:
                if r["matched"]:
                    tb_fp += 1
                    tb_fails.append({"id": tg["id"], "type": "FP_SHOULD_REJECT", "got": r})
                else:
                    tb_tn += 1

        # 7. Steam HTML currency & price
        steam_ok = 0
        steam_fails = []
        for sc in gt["steam_html"]:
            raw_html = (FIX / sc["file"]).read_text(encoding="utf-8")
            meta_res = m.extract_meta_prices(raw_html)
            # handle 3-tuple (current) or 4-tuple (with currency)
            cents = meta_res[0]
            cur = meta_res[3] if len(meta_res) > 3 else ""
            if cents == sc["expected_cents"] and cur == sc["expected_currency"]:
                steam_ok += 1
            else:
                steam_fails.append({"file": sc["file"], "exp": [sc["expected_cents"], sc["expected_currency"]], "got": [cents, cur]})

    total_p = len(shared["price_cases"])
    total_c = len(shared["caveat_cases"])
    total_i = len(shared["smzdm_ingestion_cases"])
    total_sh = len(share_texts)
    smzdm_prec = tp / (tp + fp) if (tp + fp) else 1.0
    smzdm_rec = tp / (tp + fn) if (tp + fn) else 1.0
    smzdm_fpr = fp / (fp + tn + tp) if (fp + tn + tp) else 0.0
    tb_prec = tb_tp / (tb_tp + tb_fp) if (tb_tp + tb_fp) else 1.0
    tb_rec = tb_tp / (tb_tp + tb_fn) if (tb_tp + tb_fn) else 1.0

    summary = {
        "price_accuracy_py": f"{py_price_ok}/{total_p} ({py_price_ok/total_p*100:.1f}%)",
        "price_accuracy_js": f"{js_price_ok}/{total_p} ({js_price_ok/total_p*100:.1f}%)",
        "price_js_py_parity": f"{parity_ok}/{total_p} ({parity_ok/total_p*100:.1f}%)",
        "caveat_recall": f"{cav_ok}/{total_c} ({cav_ok/total_c*100:.1f}%)",
        "smzdm_ingestion_py": f"{ing_py_ok}/{total_i}",
        "smzdm_ingestion_js": f"{ing_js_ok}/{total_i}",
        "share_text_accuracy": f"{sh_ok}/{total_sh} ({sh_ok/total_sh*100:.1f}%)",
        "smzdm_30_groups": {
            "TP": tp, "FP": fp, "TN": tn, "FN": fn,
            "precision": f"{smzdm_prec*100:.1f}%",
            "recall": f"{smzdm_rec*100:.1f}%",
            "fp_rate_over_all": f"{smzdm_fpr*100:.1f}%",
            "stale_reference_accuracy": f"{stale_ok}/{stale_total}",
        },
        "taobao_8_groups": {
            "TP": tb_tp, "FP": tb_fp, "TN": tb_tn, "FN": tb_fn,
            "precision": f"{tb_prec*100:.1f}%",
            "recall": f"{tb_rec*100:.1f}%",
        },
        "steam_html_currency": f"{steam_ok}/{len(gt['steam_html'])}",
        "failures": {
            "price": price_fails,
            "caveats": cav_fails,
            "smzdm_ingestion": ing_fails,
            "share_texts": sh_fails,
            "smzdm_30_groups": smzdm_fails,
            "taobao_8_groups": tb_fails,
            "steam_html": steam_fails,
        },
    }
    return summary


if __name__ == "__main__":
    res = run_eval()
    print(json.dumps(res, ensure_ascii=False, indent=2))

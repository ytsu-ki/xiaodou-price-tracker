import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createGateway, isAllowedHost, extractItemKey, extractJdSkuId, parsePriceInfo, extractCaveats, signPddParams, buildRelaxedSearchQueries } from "../gateway/server.mjs";

function mockResponse(body, { status = 200, url = "" } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

test("SSRF host allowlist blocks spoofed subdomains and query strings", () => {
  assert.equal(isAllowedHost("https://u.jd.com/abc", ["3.cn", "u.jd.com", "jd.com"]), true);
  assert.equal(isAllowedHost("https://item.jd.com/100012.html", ["3.cn", "u.jd.com", "jd.com"]), true);
  assert.equal(isAllowedHost("https://evil.com/?q=jd.com", ["3.cn", "u.jd.com", "jd.com"]), false);
  assert.equal(isAllowedHost("https://fakejd.com/100012.html", ["3.cn", "u.jd.com", "jd.com"]), false);
  assert.equal(isAllowedHost("file:///etc/passwd", ["3.cn", "u.jd.com", "jd.com"]), false);
});

test("extractItemKey normalizes platform IDs across links", () => {
  assert.equal(extractItemKey("jd", "https://item.jd.com/100012043978.html?utm=1"), "jd:100012043978");
  assert.equal(extractItemKey("taobao", "https://detail.tmall.com/item.htm?id=745612345678&spm=a"), "taobao:745612345678");
  assert.equal(extractItemKey("pdd", "https://mobile.yangkeduo.com/goods.html?goods_id=987654321"), "pdd:987654321");
  assert.equal(extractItemKey("douyin", "https://haohuo.jinritemai.com/views/product/item2?id=3650123456789012"), "douyin:3650123456789012");
});

test("JD short link expansion shares normalized SKU cache and refuses non-SKU SSRF", async () => {
  let ztkCalls = 0;
  let redirectCalls = 0;
  const mockFetch = async (url) => {
    if (url.startsWith("https://u.jd.com/")) {
      redirectCalls += 1;
      return mockResponse("", { url: "https://item.jd.com/100012043978.html" });
    }
    if (url.includes("open_jing_union_open_goods_query.ashx")) {
      ztkCalls += 1;
      return mockResponse({
        jd_union_open_goods_query_responce: {
          queryResult: JSON.stringify({
            data: [
              {
                skuId: "100012043978",
                skuName: "索尼 WH-1000XM5 头戴式降噪耳机",
                materialUrl: "item.jd.com/100012043978.html",
                priceInfo: { price: 2499, lowestPrice: 2199 },
                couponInfo: { couponList: [{ quota: 2000, discount: 200 }] },
              },
            ],
          }),
        },
      });
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  };

  const gw = createGateway({ ZTK_APPKEY: "test_key", RATE_LIMIT_PER_MIN: "0" }, mockFetch);

  // 1. Short link resolves SKU and applies coupon (2499 - 200 = 2299 > 2199 so keeps 2199)
  const r1 = await gw.handle({ url: "/v1/price?platform=jd&query=" + encodeURIComponent("https://u.jd.com/xyz") });
  assert.equal(r1.status, 200);
  const d1 = JSON.parse(r1.body).data;
  assert.equal(d1.item_key, "jd:100012043978");
  assert.equal(d1.actual_price, 2199);
  assert.equal(d1.stock, "unknown");
  assert.equal(d1.supports_stock, false);
  assert.equal(ztkCalls, 1);
  assert.equal(redirectCalls, 1);

  // 2. Full URL with same SKU hits shared normalized cache without another Zhetaoke call
  const r2 = await gw.handle({ url: "/v1/price?platform=jd&query=" + encodeURIComponent("https://item.jd.com/100012043978.html?track=foo") });
  assert.equal(r2.status, 200);
  assert.equal(JSON.parse(r2.body).data.cached, true);
  assert.equal(ztkCalls, 1);

  // 3. Spoofed host must NOT trigger outbound fetch and must return 422 exact:false
  const r3 = await gw.handle({ url: "/v1/price?platform=jd&query=" + encodeURIComponent("https://evil.com/?q=jd.com") });
  assert.equal(r3.status, 422);
  assert.equal(JSON.parse(r3.body).exact, false);
});

test("Taobao Zhetaoke supports POST and returns honest stock & coupon caveat", async () => {
  const mockFetch = async () =>
    mockResponse({
      content: [
        {
          tao_id: "7788990011",
          tao_title: "优衣库 灰色连帽卫衣",
          size: "199.00",
          quanhou_jiage: "149.00",
          coupon_info_money: "50",
          shorturl: "https://s.click.taobao.com/demo",
        },
      ],
    });
  const gw = createGateway({ ZTK_APPKEY: "k", ZTK_SID: "123", ZTK_PID: "mm_1_2_3", RATE_LIMIT_PER_MIN: "0" }, mockFetch);
  const r = await gw.handle({
    method: "POST",
    url: "/v1/price",
    bodyText: JSON.stringify({ platform: "taobao", query: "￥AbCdEf1234￥" }),
  });
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body).data;
  assert.equal(d.item_key, "taobao:7788990011");
  assert.equal(d.actual_price, 149);
  assert.equal(d.origin_price, 199);
  assert.equal(d.stock, "unknown");
  assert.equal(d.supports_stock, false);
  assert.deepEqual(d.caveats, ["需领券"]);
});

test("Generic upstream never treats pagination 'size' field as price; unconfigured PDD returns 503", async () => {
  const mockFetch = async () => mockResponse({ page: 1, size: 10, data: { title: "测试", price: 0 } });
  const gw = createGateway({ UPSTREAM_URL_DOUYIN: "https://up.example.com?q={query}", RATE_LIMIT_PER_MIN: "0" }, mockFetch);

  const rDy = await gw.handle({ url: "/v1/price?platform=douyin&query=test" });
  assert.equal(rDy.status, 422);

  const rPdd = await gw.handle({ url: "/v1/price?platform=pdd&query=https://mobile.yangkeduo.com/goods.html?goods_id=123456" });
  assert.equal(rPdd.status, 503);
  assert.equal(JSON.parse(rPdd.body).exact, false);
});

test("/v1/deals fetches SMZDM JSON and falls back to RSS XML when SMZDM fails", async () => {
  let smzdmFail = false;
  const mockFetch = async (url) => {
    if (url.includes("api.smzdm.com")) {
      if (smzdmFail) return mockResponse("error", { status: 503 });
      return mockResponse({
        data: {
          rows: [
            {
              article_title: "索尼 WH-1000XM5 降噪耳机",
              article_price: "1899元",
              article_mall: "京东",
              article_url: "https://www.smzdm.com/p/123/",
              article_worthy: 42,
              article_unworthy: 1,
              article_comment: 15,
            },
          ],
        },
      });
    }
    return mockResponse(
      `<rss><channel><item><title>备源 RSS 索尼 WH-1000XM5 1920元</title><link>https://example.com/deal</link></item></channel></rss>`
    );
  };

  const gw = createGateway({ RATE_LIMIT_PER_MIN: "0" }, mockFetch);
  const r1 = await gw.handle({ url: "/v1/deals?keyword=WH-1000XM5" });
  assert.equal(r1.status, 200);
  const b1 = JSON.parse(r1.body);
  assert.equal(b1.count, 1);
  assert.equal(b1.data[0].mall, "京东");
  assert.equal(b1.data[0].worthy, 42);
  assert.equal(b1.data[0].price, 1899);

  // RSS fallback on new keyword when SMZDM is down
  smzdmFail = true;
  const r2 = await gw.handle({ url: "/v1/deals?keyword=XM5-fallback" });
  assert.equal(r2.status, 200);
  const b2 = JSON.parse(r2.body);
  assert.equal(b2.data[0].source, "rss");
  assert.equal(b2.data[0].price, 1920);
});

test("Taobao modern share link (numeric ID rejected) resolves encrypted open_iid via title search and caches by stable suffix", async () => {
  let idCalls = 0;
  let searchCalls = 0;
  const mockFetch = async (url) => {
    if (url.includes("open_gaoyongzhuanlian_tkl.ashx")) {
      return mockResponse({ status: 301, content: "很抱歉！商品ID解析错误！！！" });
    }
    if (url.includes("api_all.ashx")) {
      searchCalls += 1;
      return mockResponse({
        status: 200,
        content: [
          {
            tao_id: "XqeN65A0fGtXaQn22pdSQafAUg-B7v2W4FZWwre9J5UDG",
            tao_title: "新品日本PILOT百乐限量BanG Dream It&apos;s MyGo按动中性学生书写0.5",
            quanhou_jiage: "4.9",
            size: "4.9",
          },
        ],
      });
    }
    if (url.includes("open_gaoyongzhuanlian.ashx")) {
      idCalls += 1;
      return mockResponse({
        status: 200,
        content: [
          {
            tao_id: "eQpA98APIDtdJwZkpqrFq5iGU0-B7v2W4FZWwre9J5UDG",
            tao_title: "新品日本PILOT百乐限量BanG Dream It&apos;s MyGo按动中性学生书写0.5",
            shop_title: "渝北888",
            size: "4.9",
            quanhou_jiage: "4.9",
            shorturl: "https://s.tb.cn/h.demo",
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const gw = createGateway({ ZTK_APPKEY: "k", ZTK_SID: "123", ZTK_PID: "mm_1_2_3", RATE_LIMIT_PER_MIN: "0" }, mockFetch);
  const title = "新品日本PILOT百乐限量BanG Dream It's MyGo按动中性学生书写0.5";
  const r1 = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=949534192023")}&title=${encodeURIComponent(title)}`,
  });
  assert.equal(r1.status, 200);
  const d1 = JSON.parse(r1.body).data;
  assert.equal(d1.actual_price, 4.9);
  assert.equal(d1.title, title);
  assert.equal(d1.shop, "渝北888");
  assert.equal(d1.track_mode, "title_matched");
  assert.ok(d1.warnings.length > 0);
  assert.equal(d1.item_key, "taobao:B7v2W4FZWwre9J5UDG");
  assert.equal(d1.resolved_query, "eQpA98APIDtdJwZkpqrFq5iGU0-B7v2W4FZWwre9J5UDG");
  assert.equal(searchCalls, 1);
  assert.equal(idCalls, 1);

  // Subsequent lookup using a different dynamic prefix with the SAME stable suffix hits cache!
  const r2 = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("OtherPrefix123456-B7v2W4FZWwre9J5UDG")}`,
  });
  assert.equal(r2.status, 200);
  assert.equal(JSON.parse(r2.body).data.cached, true);
  assert.equal(idCalls, 1);
});

test("Auth token and dual IP/Client rate limits enforce 401 and 429; spoofed X-Real-IP blocked by default", async () => {
  const gw = createGateway(
    { GATEWAY_TOKEN: "secret123", RATE_LIMIT_PER_MIN: "2", CLIENT_RATE_LIMIT_PER_MIN: "10" },
    async () => mockResponse({ data: { rows: [{ article_title: "测试 99元", article_price: "99元" }] } })
  );

  const unauth = await gw.handle({ url: "/v1/deals?keyword=a" });
  assert.equal(unauth.status, 401);

  // Default TRUST_PROXY=false: changing X-Real-IP from same remoteIp MUST NOT bypass IP rate limit
  assert.equal((await gw.handle({ url: "/v1/deals?keyword=a", remoteIp: "1.2.3.4", headers: { Authorization: "Bearer secret123", "X-Real-IP": "9.9.9.1" } })).status, 200);
  assert.equal((await gw.handle({ url: "/v1/deals?keyword=a", remoteIp: "1.2.3.4", headers: { Authorization: "Bearer secret123", "X-Real-IP": "9.9.9.2" } })).status, 200);
  const limitedIp = await gw.handle({ url: "/v1/deals?keyword=a", remoteIp: "1.2.3.4", headers: { Authorization: "Bearer secret123", "X-Real-IP": "9.9.9.3" } });
  assert.equal(limitedIp.status, 429);
});

test("Shared price/caveat/SMZDM fixtures pass 100% with Parse-Don't-Validate ingestion", async () => {
  const shared = JSON.parse(fs.readFileSync(new URL("./fixtures/shared_price_caveats.json", import.meta.url), "utf8"));
  for (const c of shared.price_cases) {
    const info = parsePriceInfo(c.text);
    assert.equal(Math.round(info.price * 100), c.expected_cents, `price mismatch on ${c.id}: ${c.text}`);
    if (c.expected_currency) assert.equal(info.currency, c.expected_currency);
  }
  for (const c of shared.caveat_cases) {
    const got = extractCaveats(c.text);
    for (const req of c.expected_include || []) assert.ok(got.includes(req), `missing caveat ${req} on ${c.id}`);
    for (const exc of c.expected_exclude || []) assert.ok(!got.includes(exc), `unexpected caveat ${exc} on ${c.id}`);
  }
  for (const s of shared.smzdm_ingestion_cases) {
    const gw = createGateway({ RATE_LIMIT_PER_MIN: "0" }, async () =>
      mockResponse({ error_code: "0", data: { rows: [s.row] } })
    );
    const res = JSON.parse((await gw.handle({ url: "/v1/deals?keyword=test" })).body);
    assert.equal(res.data.length > 0, s.expected_accepted, `ingestion mismatch on ${s.id}`);
    if (s.expected_accepted) {
      assert.equal(Math.round(res.data[0].price * 100), s.expected_cents);
      assert.equal(res.data[0].published_at, s.expected_published_at);
    }
  }
});

test("Taobao title search rejects cross-model (256G vs 128G, XM5 vs XM4, TiPlus7100 vs 7100s, upgrade hijack) and refurbished/box noise", async () => {
  const gw = createGateway({ ZTK_APPKEY: "k", ZTK_SID: "1", ZTK_PID: "mm_1_2_3", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    if (url.includes("api_all.ashx")) {
      const q = new URL(url).searchParams.get("q") || "";
      if (q.includes("TiPlus7100")) {
        return mockResponse({
          content: [
            { tao_id: "AAAABBBBCCCCDDDD-WRONG7100S001", tao_title: "致态 TiPlus7100s 2TB NVMe M.2固态硬盘", quanhou_jiage: "1959" },
          ],
        });
      }
      if (q.includes("Master")) {
        return mockResponse({
          content: [
            { tao_id: "AAAABBBBCCCCDDDD-WRONGM4000001", tao_title: "罗技 MX Master4 无线蓝牙鼠标 Master3s升级版", quanhou_jiage: "593" },
            { tao_id: "AAAABBBBCCCCDDDD-OPENBOX000001", tao_title: "罗技 MX Master 3s 无线蓝牙鼠标外设拆包", quanhou_jiage: "259" },
          ],
        });
      }
      return mockResponse({
        content: [
          { tao_id: "AAAABBBBCCCCDDDD-WRONG128G0001", tao_title: "苹果 iPhone 16 Pro 128G 白色钛金属 国行正品", quanhou_jiage: "6999" },
          { tao_id: "AAAABBBBCCCCDDDD-WRONGMAX00001", tao_title: "【资源机】苹果 iPhone 16 Pro Max 256G 白色钛金属", quanhou_jiage: "6199" },
        ],
      });
    }
    return mockResponse({ status: 301 });
  });
  const r = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=999999999")}&title=${encodeURIComponent("苹果 iPhone 16 Pro 256G 白色钛金属 国行正品")}`,
  });
  assert.equal(r.status, 422);

  const rSsd = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=999999998")}&title=${encodeURIComponent("致态 TiPlus7100 2TB 固态硬盘")}`,
  });
  assert.equal(rSsd.status, 422);

  const rMouse = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=999999997")}&title=${encodeURIComponent("罗技 MX Master3s 无线鼠标")}`,
  });
  assert.equal(rMouse.status, 422);
});

test("JD handles unionId readiness error, ignores expired coupons, supports JS/wareId/yiyaojd, and blocks SSRF open redirect", async () => {
  // 1. SKU extraction variants
  assert.equal(extractJdSkuId("https://item.m.jd.com/ware/view.action?wareId=100012043978"), "100012043978");
  assert.equal(extractJdSkuId("https://item.yiyaojd.com/100012043978.html"), "100012043978");
  assert.equal(extractJdSkuId("https://npcitem.jd.hk/100012043978.html"), "100012043978");
  assert.equal(extractJdSkuId("https://plogin.m.jd.com/login/login?returnurl=https%3A%2F%2Fitem.m.jd.com%2Fproduct%2F100012043978.html"), "100012043978");

  // 2. Open-redirect SSRF check: u.jd.com -> 302 Location: http://127.0.0.1/secret MUST NOT fetch 127.0.0.1
  let internalHit = false;
  const gwSsrf = createGateway({ ZTK_APPKEY: "k", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    if (url.includes("127.0.0.1")) {
      internalHit = true;
      return mockResponse("secret");
    }
    return {
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === "location" ? "http://127.0.0.1:9999/secret" : "") },
      body: { async cancel() {} },
      async text() { return ""; },
    };
  });
  const rSsrf = await gwSsrf.handle({ url: "/v1/price?platform=jd&query=" + encodeURIComponent("https://u.jd.com/evil") });
  assert.equal(rSsrf.status, 422);
  assert.equal(internalHit, false);

  // 3. unionId error surfaced honestly as 503 + reflected in /v1/health readiness
  const gwNoUnion = createGateway({ ZTK_APPKEY: "k", RATE_LIMIT_PER_MIN: "0" }, async () =>
    mockResponse({ status: 301, content: "很抱歉！unionId不能为空！" })
  );
  const rErr = await gwNoUnion.handle({ url: "/v1/price?platform=jd&query=100012043978" });
  assert.equal(rErr.status, 503);
  assert.match(JSON.parse(rErr.body).error, /unionId/);
  const h = JSON.parse((await gwNoUnion.handle({ url: "/v1/health" })).body);
  assert.equal(h.readiness.jd.ok, false);
  assert.match(h.readiness.jd.error, /unionId/);

  // 4. Expired coupon NOT subtracted; unionId forwarded in query string
  let seenUnionId = "";
  const gwCoupon = createGateway({ ZTK_APPKEY: "k", ZTK_JD_UNION_ID: "20012345", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    seenUnionId = new URL(url).searchParams.get("unionId") || "";
    return mockResponse({
      jd_union_open_goods_query_responce: {
        queryResult: JSON.stringify({
          data: [{
            skuId: "100012043978",
            skuName: "测试手机",
            priceInfo: { price: 3000, lowestPrice: 2999 },
            couponInfo: { couponList: [{ quota: 2000, discount: 500, useEndTime: 1600000000000 }] },
          }],
        }),
      },
    });
  });
  const rJd = JSON.parse((await gwCoupon.handle({ url: "/v1/price?platform=jd&query=100012043978" })).body);
  assert.equal(seenUnionId, "20012345");
  assert.equal(rJd.data.actual_price, 2999);

  // 5. JD 2024.12+ numeric SKU deprecation (code 411) falls back to verified title search -> dynamic itemId + exact follow-up
  const seenParams = [];
  const gwDyn = createGateway({ ZTK_APPKEY: "k", ZTK_JD_UNION_ID: "20012345", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    const sp = new URL(url).searchParams;
    seenParams.push(Object.fromEntries(sp.entries()));
    if (sp.get("skuIds")) {
      return mockResponse({
        jd_union_open_goods_query_response: {
          code: "0",
          result: JSON.stringify({ code: 411, message: "未传入sceneId，不支持入参京东SKUID" }),
        },
      });
    }
    if (sp.get("keyword")) {
      return mockResponse({
        jd_union_open_goods_query_response: {
          code: "0",
          result: JSON.stringify({
            code: 200,
            data: [
              {
                itemId: "AAAABBBBCCCCDDDD_USEDBAND99",
                skuName: "【95成新】小米手环9 银色 NFC版",
                priceInfo: { price: 149, lowestPrice: 149 },
                materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_USEDBAND99.html",
                shopInfo: { shopName: "拍拍二手自营专区" },
                owner: "g",
              },
              {
                itemId: "AAAABBBBCCCCDDDD_WRONGSTUFF",
                skuName: "小米手环9 128G 256G 512G 智能运动手环 128GB",
                priceInfo: { price: 159, lowestPrice: 159 },
                materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_WRONGSTUFF.html",
                shopInfo: { shopName: "多规格混标店" },
                owner: "p",
              },
              {
                itemId: "AAAABBBBCCCCDDDD_REALBAND99",
                skuName: "小米手环9 智能运动手环 NFC版 黑色",
                priceInfo: { price: 249, lowestPrice: 239, lowestCouponPrice: 229 },
                materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_REALBAND99.html",
                shopInfo: { shopName: "小米京东自营旗舰店" },
                owner: "g",
                inOrderCount30Days: 5000,
              },
            ],
          }),
        },
      });
    }
    if (sp.get("itemIds") === "AAAABBBBCCCCDDDD_REALBAND99" && sp.get("sceneId") === "1") {
      return mockResponse({
        jd_union_open_goods_query_response: {
          code: "0",
          result: JSON.stringify({
            code: 200,
            data: [
              {
                itemId: "AAAABBBBCCCCDDDD_REALBAND99",
                skuName: "小米手环9 智能运动手环 NFC版 黑色",
                priceInfo: { price: 249, lowestPrice: 229, lowestCouponPrice: 219 },
                materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_REALBAND99.html",
                shopInfo: { shopName: "小米京东自营旗舰店" },
                owner: "g",
              },
            ],
          }),
        },
      });
    }
    return mockResponse({ status: 301, content: "unexpected" });
  });

  const rFallback = await gwDyn.handle({
    url: `/v1/price?platform=jd&query=${encodeURIComponent("https://item.jd.com/100012043978.html")}&title=${encodeURIComponent("小米手环9 NFC版")}`,
  });
  assert.equal(rFallback.status, 200);
  const dFallback = JSON.parse(rFallback.body).data;
  assert.equal(dFallback.track_mode, "title_matched");
  assert.equal(dFallback.actual_price, 229);
  assert.equal(dFallback.resolved_query, "AAAABBBBCCCCDDDD_REALBAND99");
  assert.equal(dFallback.item_key, "jd:REALBAND99");
  assert.equal(dFallback.shop, "小米京东自营旗舰店");
  assert.equal(dFallback.warnings.length, 1);

  // Follow-up tick using saved resolved_query (dynamic itemId) queries itemIds + sceneId=1 directly
  const gwDyn2 = createGateway({ ZTK_APPKEY: "k", ZTK_JD_UNION_ID: "20012345", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    const sp = new URL(url).searchParams;
    assert.equal(sp.get("itemIds"), "AAAABBBBCCCCDDDD_REALBAND99");
    assert.equal(sp.get("sceneId"), "1");
    return mockResponse({
      jd_union_open_goods_query_response: {
        code: "0",
        result: JSON.stringify({
          code: 200,
          data: [{
            itemId: "AAAABBBBCCCCDDDD_REALBAND99",
            skuName: "小米手环9 智能运动手环 NFC版 黑色",
            priceInfo: { price: 249, lowestPrice: 219 },
            materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_REALBAND99.html",
            shopInfo: { shopName: "小米京东自营旗舰店" },
            owner: "g",
          }],
        }),
      },
    });
  });
  const rExact = await gwDyn2.handle({ url: "/v1/price?platform=jd&query=AAAABBBBCCCCDDDD_REALBAND99" });
  assert.equal(rExact.status, 200);
  const dExact = JSON.parse(rExact.body).data;
  assert.equal(dExact.track_mode, "exact_item");
  assert.equal(dExact.actual_price, 219);
  assert.equal(dExact.item_key, "jd:REALBAND99");

  // 6. Multi-capacity title stuffing ("1T 2T 4TB ... 1TB") rejected for 2TB query
  const gwStuff = createGateway({ ZTK_APPKEY: "k", ZTK_JD_UNION_ID: "20012345", RATE_LIMIT_PER_MIN: "0" }, async (url) => {
    const sp = new URL(url).searchParams;
    if (sp.get("skuIds")) {
      return mockResponse({ jd_union_open_goods_query_response: { code: "0", result: JSON.stringify({ code: 411, message: "不支持入参京东SKUID" }) } });
    }
    return mockResponse({
      jd_union_open_goods_query_response: {
        code: "0",
        result: JSON.stringify({
          code: 200,
          data: [{
            itemId: "AAAABBBBCCCCDDDD_STUFF1TB9",
            skuName: "致态 TiPlus5000/7100 1T 2T 4TB 固态硬盘 致态TIPLUS7100 1T 1TB",
            priceInfo: { price: 1384, lowestPrice: 1384 },
            shopInfo: { shopName: "混标数码店" },
          }],
        }),
      },
    });
  });
  const rStuff = await gwStuff.handle({
    url: `/v1/price?platform=jd&query=${encodeURIComponent("https://item.jd.com/100088888888.html")}&title=${encodeURIComponent("致态 TiPlus7100 2TB 固态硬盘")}`,
  });
  assert.equal(rStuff.status, 422);
});

test("Circuit breaker skips dead RSS fallback mirror on subsequent requests", async () => {
  let rssHits = 0;
  const gw = createGateway({ RATE_LIMIT_PER_MIN: "0", CB_COOLDOWN_MS: "60000" }, async (url) => {
    if (url.includes("api.smzdm.com")) return mockResponse("down", { status: 503 });
    rssHits += 1;
    return mockResponse("forbidden", { status: 403 });
  });
  const r1 = await gw.handle({ url: "/v1/deals?keyword=cb_test_1" });
  assert.equal(r1.status, 502);
  assert.equal(rssHits, 1);

  const r2 = await gw.handle({ url: "/v1/deals?keyword=cb_test_2" });
  assert.equal(r2.status, 502);
  // Breaker is open -> dead RSS mirror is skipped immediately (0 additional outbound calls)
  assert.equal(rssHits, 1);
});

test("PDD official API signs MD5, resolves URL via zs.unit.url.gen -> goods.detail (exact_item), filters expired coupons, supports verified title_matched, and reports auth readiness", async () => {
  // 1. Deterministic MD5 signature check (secret + sorted kv + secret -> uppercase hex)
  const sig = signPddParams({ b: "2", a: "1", sign: "ignored" }, "sec");
  assert.match(sig, /^[0-9A-F]{32}$/);
  assert.equal(sig, signPddParams({ a: "1", b: "2" }, "sec"));

  // 2. Plain mobile.yangkeduo.com URL -> zs.unit.url.gen -> goods.detail (exact_item) with expired coupon ignored
  const seenTypes = [];
  const gw = createGateway(
    { PDD_CLIENT_ID: "cid_test", PDD_CLIENT_SECRET: "csec_test", PDD_PID: "123_456", RATE_LIMIT_PER_MIN: "0" },
    async (_url, opts) => {
      const sp = new URLSearchParams(opts.body);
      const t = sp.get("type");
      seenTypes.push(t);
      assert.equal(sp.get("sign"), signPddParams(Object.fromEntries(sp.entries()), "csec_test"));
      if (t === "pdd.ddk.goods.zs.unit.url.gen") {
        if (sp.get("source_url")?.includes("goods_id=999999999")) {
          return mockResponse({ error_response: { sub_code: "40009", sub_msg: "无佣金商品" } });
        }
        return mockResponse({
          goods_zs_unit_generate_response: {
            short_url: "https://p.pinduoduo.com/shortOk",
            multi_group_url: "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=125468105041&goods_sign=E9f2v1w1p8VteCBxwfDBeQ4P_JQqO2FBsvD",
          },
        });
      }
      if (t === "pdd.ddk.goods.detail") {
        return mockResponse({
          goods_detail_response: {
            goods_details: [{
              goods_sign: "E9f2v1w1p8VteCBxwfDBeQ4P_JQqO2FBsvD",
              goods_id: 125468105041,
              goods_name: "Sony/索尼 WH-1000XM5 头戴式无线降噪耳机",
              mall_name: "索尼官方旗舰店",
              min_group_price: 124900,
              min_normal_price: 219900,
              has_coupon: true,
              coupon_discount: 20000,
              coupon_min_order_amount: 100000,
              coupon_end_time: 1600000000, // expired -> must NOT subtract!
              unified_tags: ["百亿补贴·热销榜"],
            }],
          },
        });
      }
      if (t === "pdd.ddk.goods.search") {
        return mockResponse({
          goods_search_response: {
            goods_list: [
              {
                goods_sign: "E9_WRONG_XM4_GOODS_SIGN_AABBCC",
                goods_name: "Sony/索尼 WH-1000XM4 降噪耳机",
                mall_name: "数码店",
                min_group_price: 89900,
                min_normal_price: 129900,
              },
              {
                goods_sign: "E9_REAL_XM5_GOODS_SIGN_AABBCC",
                goods_name: "Sony/索尼 WH-1000XM5 头戴式无线蓝牙降噪耳机",
                mall_name: "索尼百亿补贴店",
                min_group_price: 129900,
                min_normal_price: 199900,
                has_coupon: true,
                coupon_discount: 5000,
                coupon_min_order_amount: 100000,
                coupon_end_time: Math.floor(Date.now() / 1000) + 86400,
                unified_tags: ["百亿补贴"],
                merchant_type: 3,
              },
            ],
          },
        });
      }
      if (t === "pdd.ddk.goods.promotion.url.generate") {
        return mockResponse({
          goods_promotion_url_generate_response: {
            goods_promotion_url_list: [{ short_url: "https://p.pinduoduo.com/xm5Short" }],
          },
        });
      }
      return mockResponse({});
    }
  );

  const rExact = await gw.handle({
    url: `/v1/price?platform=pdd&query=${encodeURIComponent("https://mobile.yangkeduo.com/goods.html?goods_id=125468105041")}`,
  });
  assert.equal(rExact.status, 200);
  const dExact = JSON.parse(rExact.body).data;
  assert.equal(dExact.track_mode, "exact_item");
  assert.equal(dExact.actual_price, 1249); // expired coupon ignored
  assert.equal(dExact.resolved_query, "E9f2v1w1p8VteCBxwfDBeQ4P_JQqO2FBsvD");
  assert.equal(dExact.link, "https://p.pinduoduo.com/shortOk");
  assert.ok(dExact.caveats.includes("百亿补贴"));
  assert.deepEqual(seenTypes, ["pdd.ddk.goods.zs.unit.url.gen", "pdd.ddk.goods.detail"]);

  // 3. No-commission URL with titleHint falls back to verified title_matched (rejects XM4, applies active coupon on XM5)
  const rFallback = await gw.handle({
    url: `/v1/price?platform=pdd&query=${encodeURIComponent("https://mobile.yangkeduo.com/goods.html?goods_id=999999999")}&title=${encodeURIComponent("索尼 WH-1000XM5 头戴式降噪耳机")}`,
  });
  assert.equal(rFallback.status, 200);
  const dFallback = JSON.parse(rFallback.body).data;
  assert.equal(dFallback.track_mode, "title_matched");
  assert.equal(dFallback.actual_price, 1249); // 1299 - 50 active coupon
  assert.ok(dFallback.caveats.includes("需领券"));
  assert.ok(dFallback.caveats.includes("百亿补贴"));
  assert.equal(dFallback.link, "https://p.pinduoduo.com/xm5Short");
  assert.equal(dFallback.warnings.length, 1);

  // 4. zs.unit derived goods_sign returning 40009 on detail seamlessly resolves exact_item via search(short_url)
  const gwZsSearch = createGateway(
    { PDD_CLIENT_ID: "cid", PDD_CLIENT_SECRET: "sec", PDD_PID: "1_2", RATE_LIMIT_PER_MIN: "0" },
    async (_url, opts) => {
      const sp = new URLSearchParams(opts.body);
      const t = sp.get("type");
      if (t === "pdd.ddk.goods.zs.unit.url.gen") {
        return mockResponse({
          goods_zs_unit_generate_response: {
            short_url: "https://p.pinduoduo.com/zsShort1",
            multi_group_url: "https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=125468105041&goods_sign=E932v1w1p8VteCBxweHBeTitvpBy_JQqO2FBsvD",
          },
        });
      }
      if (t === "pdd.ddk.goods.detail") {
        return mockResponse({ error_response: { sub_code: "40009", sub_msg: "该查询不是来自终端用户的原始链接" } });
      }
      if (t === "pdd.ddk.goods.search" && sp.get("keyword") === "https://p.pinduoduo.com/zsShort1") {
        return mockResponse({
          goods_search_response: {
            goods_list: [{
              goods_sign: "E932v1w1p8VteCBxweHBeTitvpBy_JQqO2FBsvD",
              goods_id: 125468105041,
              goods_name: "心相印抽纸整箱",
              min_group_price: 940,
              min_normal_price: 1880,
              unified_tags: ["百亿补贴"],
            }],
          },
        });
      }
      return mockResponse({});
    }
  );
  const rZs = await gwZsSearch.handle({
    url: `/v1/price?platform=pdd&query=${encodeURIComponent("https://mobile.yangkeduo.com/goods.html?goods_id=125468105041")}`,
  });
  assert.equal(rZs.status, 200);
  const dZs = JSON.parse(rZs.body).data;
  assert.equal(dZs.track_mode, "exact_item");
  assert.equal(dZs.actual_price, 9.4);
  assert.equal(dZs.resolved_query, "https://p.pinduoduo.com/zsShort1");

  // 5. Auth/binding error (sub_code 60001) surfaces honestly as 503 and reflects in /v1/health readiness.pdd
  const gwErr = createGateway(
    { PDD_CLIENT_ID: "cid", PDD_CLIENT_SECRET: "sec", PDD_PID: "1_2", RATE_LIMIT_PER_MIN: "0" },
    async () => mockResponse({ error_response: { sub_code: "60001", sub_msg: "未传入已经授权备案过的相关参数" } })
  );
  const rErr = await gwErr.handle({ url: "/v1/price?platform=pdd&query=" + encodeURIComponent("https://p.pinduoduo.com/abc") });
  assert.equal(rErr.status, 503);
  const hErr = JSON.parse((await gwErr.handle({ url: "/v1/health" })).body);
  assert.equal(hErr.providers.pdd, false);
  assert.equal(hErr.readiness.pdd.ok, false);
  assert.match(hErr.readiness.pdd.error, /备案/);
});

test("/v1/search fans out across Taobao, JD, PDD, and SMZDM, filters refurbished/cross-model noise, and returns image-free platform-grouped items", async () => {
  const gw = createGateway(
    {
      ZTK_APPKEY: "k",
      ZTK_SID: "1",
      ZTK_PID: "mm_1_2_3",
      ZTK_JD_UNION_ID: "20012345",
      PDD_CLIENT_ID: "cid",
      PDD_CLIENT_SECRET: "sec",
      PDD_PID: "1_2",
      RATE_LIMIT_PER_MIN: "0",
    },
    async (url, opts) => {
      if (url.includes("api_all.ashx")) {
        return mockResponse({
          content: [
            { tao_id: "AAA-11111111", tao_title: "二手95新灰色连帽卫衣", quanhou_jiage: "39", shop_title: "闲置店", volume: "99" },
            { tao_id: "AAA-22222222", tao_title: "灰色连帽卫衣春秋薄款宽松男", quanhou_jiage: "89.9", size: "109.9", shop_title: "优衣风格旗舰店", pinpai_name: "优衣风格", volume: "5200", user_type: "1", shop_dsr: "4.9", item_url: "https://uland.taobao.com/item/edetail?id=AAA-22222222" },
          ],
        });
      }
      if (url.includes("open_jing_union_open_goods_query.ashx")) {
        const sp = new URL(url).searchParams;
        assert.equal(sp.get("sortName"), "inOrderCount30Days");
        assert.equal(sp.get("sort"), "desc");
        return mockResponse({
          jd_union_open_goods_query_response: {
            code: "0",
            result: JSON.stringify({
              code: 200,
              data: [
                { itemId: "AAAABBBBCCCCDDDD_USEDJD99", skuName: "【95成新】灰色连帽卫衣薄款", categoryInfo: { cid1Name: "二手商品" }, priceInfo: { price: 59, lowestPrice: 59 }, shopInfo: { shopName: "拍拍二手自营专区" }, owner: "g" },
                { spuid: 88801, itemId: "AAAABBBBCCCCDDDD_GOODJD99", skuName: "美式灰色连帽卫衣春秋薄款男 灰色L", brandName: "ICH MODE", priceInfo: { price: 159, lowestPrice: 139, lowestCouponPrice: 129 }, shopInfo: { shopName: "ICH MODE京东自营专区", shopLevel: 4.9 }, comments: 1200, goodCommentsShare: 98.5, inOrderCount30Days: 80, owner: "g", materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_GOODJD99.html" },
                { spuid: 88801, itemId: "AAAABBBBCCCCDDDD_GOODJD98", skuName: "美式灰色连帽卫衣春秋薄款男 灰色XL", brandName: "ICH MODE", priceInfo: { price: 159, lowestPrice: 139, lowestCouponPrice: 129 }, shopInfo: { shopName: "ICH MODE京东自营专区", shopLevel: 4.9 }, comments: 1200, goodCommentsShare: 98.5, inOrderCount30Days: 80, owner: "g", materialUrl: "jingfen.jd.com/detail/AAAABBBBCCCCDDDD_GOODJD98.html" },
              ],
            }),
          },
        });
      }
      if (url.includes("pinduoduo.com")) {
        const sp = new URLSearchParams(opts.body);
        assert.equal(sp.get("type"), "pdd.ddk.goods.search");
        return mockResponse({
          goods_search_response: {
            goods_list: [
              { goods_sign: "E9_GOOD_HOODIE_SIGN_AABBCC", goods_id: 75048887378, goods_name: "春季薄款灰色连帽卫衣宽松", brand_name: "斑氏", mall_name: "斑氏男装店", min_group_price: 4990, min_normal_price: 6990, sales_tip: "1.5万+", desc_txt: "高", serv_txt: "高", unified_tags: ["百亿补贴", "七天退换"], merchant_type: 3 },
            ],
          },
        });
      }
      if (url.includes("api.smzdm.com")) {
        return mockResponse({
          error_code: "0",
          data: {
            rows: [
              { article_title: "美特斯邦威 灰色连帽卫衣春秋薄款", article_price: "69元", article_mall: "京东", article_url: "https://www.smzdm.com/p/12345/", article_worthy: "18", article_unworthy: "1", article_comment: "12", article_channel_name: "faxian", publish_date_lt: Math.floor(Date.now() / 1000) - 3600 },
            ],
          },
        });
      }
      return mockResponse({}, { status: 404 });
    }
  );

  const r = await gw.handle({ url: `/v1/search?keyword=${encodeURIComponent("灰色连帽卫衣 薄款")}&limit=2` });
  assert.equal(r.status, 200);
  const body = JSON.parse(r.body);
  assert.equal(body.code, 0);
  assert.equal(body.platforms.taobao.length, 1);
  assert.equal(body.platforms.taobao[0].price, 89.9);
  assert.equal(body.platforms.taobao[0].shop, "优衣风格旗舰店");
  assert.equal(body.platforms.jd.length, 1);
  assert.equal(body.platforms.jd[0].price, 129);
  assert.equal(body.platforms.jd[0].comments, 1200);
  assert.equal(body.platforms.jd[0].good_rate, "98.5%");
  assert.equal(body.platforms.pdd.length, 1);
  assert.equal(body.platforms.pdd[0].price, 49.9);
  assert.equal(body.platforms.pdd[0].sales, "1.5万+");
  assert.equal(body.platforms.smzdm.length, 1);
  // Zero image URLs in payload
  assert.equal("image" in body.platforms.taobao[0], false);
  assert.equal("pict_url" in body.platforms.taobao[0], false);

  // Relaxed search query generation: drops soft modifiers like 60cm/趴姿/L码/budgets while ALWAYS preserving brands, hard models, and core nouns
  assert.deepEqual(buildRelaxedSearchQueries("趴姿 60cm 奶蛙抱枕"), ["趴姿 60cm 奶蛙抱枕", "奶蛙抱枕"]);
  assert.deepEqual(buildRelaxedSearchQueries("奶蛙抱枕60cm"), ["奶蛙抱枕60cm", "奶蛙抱枕"]);
  assert.deepEqual(buildRelaxedSearchQueries("灰色连帽卫衣 薄款 L码"), ["灰色连帽卫衣 薄款 L码", "灰色连帽卫衣"]);
  assert.deepEqual(buildRelaxedSearchQueries("1000以内 降噪耳机"), ["1000以内 降噪耳机", "降噪耳机"]);
  assert.deepEqual(buildRelaxedSearchQueries("大疆 Pocket 3 全能套装"), ["大疆 Pocket 3 全能套装", "大疆 Pocket 3"]);
  assert.deepEqual(buildRelaxedSearchQueries("苹果 蓝牙耳机"), ["苹果 蓝牙耳机"]);
  assert.deepEqual(buildRelaxedSearchQueries("优衣库 灰色 卫衣"), ["优衣库 灰色 卫衣", "优衣库 卫衣"]);
  assert.deepEqual(buildRelaxedSearchQueries("显示器27寸"), ["显示器27寸", "显示器 27寸"]);
  assert.deepEqual(buildRelaxedSearchQueries("安克 充电宝 20000毫安"), ["安克 充电宝 20000毫安", "安克 充电宝 20000mAh"]);
  assert.deepEqual(buildRelaxedSearchQueries("长款轻薄羽绒服 170cm 55kg"), ["长款轻薄羽绒服 170cm 55kg", "长款轻薄羽绒服"]);
  assert.deepEqual(buildRelaxedSearchQueries("长款轻薄羽绒服 170/55"), ["长款轻薄羽绒服 170/55", "长款轻薄羽绒服"]);
  assert.deepEqual(buildRelaxedSearchQueries("长款轻薄羽绒服 S/M"), ["长款轻薄羽绒服 S/M", "长款轻薄羽绒服"]);
  const ssdQ = buildRelaxedSearchQueries("致态 TiPlus7100 2TB 固态硬盘");
  assert.ok(ssdQ.every((q) => q.includes("TiPlus7100") && q.includes("2TB")));
});

test("/v1/search guards brand/noun/spaced-model/inner-pot, relaxes after filtering noise, sets no-store on error, and uland link resolves exact_item without 422 readiness poison", async () => {
  let tbQueries = [];
  const gw = createGateway(
    {
      ZTK_APPKEY: "k",
      ZTK_SID: "1",
      ZTK_PID: "mm_1_2_3",
      ZTK_JD_UNION_ID: "20012345",
      PDD_CLIENT_ID: "cid",
      PDD_CLIENT_SECRET: "sec",
      PDD_PID: "1_2",
      RATE_LIMIT_PER_MIN: "0",
    },
    async (url, opts) => {
      if (url.includes("open_gaoyongzhuanlian.ashx")) {
        const sp = new URL(url).searchParams;
        if (sp.get("num_iid") === "7gamRaVc4t53O8o3nJfQ6sgUV-YRGY39sjKKZjb3dTRB") {
          return mockResponse({
            status: 200,
            content: [{ tao_id: "7gamRaVc4t53O8o3nJfQ6sgUV-YRGY39sjKKZjb3dTRB", tao_title: "趴款奶蛙抱枕", quanhou_jiage: "23.77", size: "25.00" }],
          });
        }
        return mockResponse({ status: 301, content: "no commission" });
      }
      if (url.includes("api_all.ashx")) {
        const q = new URL(url).searchParams.get("q") || "";
        tbQueries.push(q);
        if (q === "大疆 Pocket 3 全能套装") {
          // Only accessory returned on query 0 -> Taobao MUST relax to query 1 ("大疆 Pocket 3")!
          return mockResponse({
            status: 200,
            content: [{ tao_id: "AAA-ACC11111", tao_title: "大疆 Pocket 3 兔笼拓展框配件", quanhou_jiage: "49" }],
          });
        }
        if (q === "大疆 Pocket 3") {
          return mockResponse({
            status: 200,
            content: [{ tao_id: "AAA-PK311111", tao_title: "大疆 Osmo Pocket 3 一英寸口袋云台相机", quanhou_jiage: "2039.15", pinpai_name: "大疆" }],
          });
        }
        if (q.includes("电饭煲")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-POT11111", tao_title: "超莲适用于先科三角牌电饭煲4L/5L升内胆不粘锅", quanhou_jiage: "36.8" },
              { tao_id: "AAA-CKR11111", tao_title: "九阳智能预约电饭煲4升家用电饭锅", quanhou_jiage: "159" },
            ],
          });
        }
        if (q.includes("罗技")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-M4000001", tao_title: "罗技 MX Master4 无线鼠标 Master3s升级版", quanhou_jiage: "593" },
              { tao_id: "AAA-M0000001", tao_title: "罗技 静音 无线蓝牙鼠标 石墨黑", quanhou_jiage: "499" },
              { tao_id: "AAA-M3S00001", tao_title: "罗技大师系列MX Master3S无线蓝牙鼠标", quanhou_jiage: "440.64" },
            ],
          });
        }
        if (q.includes("灰色连帽卫衣")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-BSB00001", tao_title: "日本直邮Rawlings棒球服针织 L码", quanhou_jiage: "964" },
              { tao_id: "AAA-SM000001", tao_title: "灰色连帽卫衣春秋薄款 S码", quanhou_jiage: "69" },
              { tao_id: "AAA-OK000001", tao_title: "班尼路灰色连帽卫衣春秋薄款", quanhou_jiage: "79.9" },
            ],
          });
        }
        if (q.includes("苹果")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-OPP00001", tao_title: "OPPO Enco Free4 真无线蓝牙耳机 兼容苹果华为手机", shop_title: "OPPO官方旗舰店", pinpai_name: "OPPO", quanhou_jiage: "399" },
              { tao_id: "AAA-KTC00001", tao_title: "天语真无线蓝牙耳机 苹果华为通用", shop_title: "京喜自营官方店", pinpai_name: "天语（K-Touch）", quanhou_jiage: "13.6" },
            ],
          });
        }
        if (q.includes("防晒衣")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-KID00001", tao_title: "UPF50+嘟嘟家儿童防晒衣宝宝外套薄款女童夏装", shop_title: "嘟嘟家官方旗舰店", quanhou_jiage: "39.9" },
              { tao_id: "AAA-ADU00001", tao_title: "冰丝防晒衣女夏季薄款UPF50+透气外套", shop_title: "木林森旗舰店", quanhou_jiage: "99" },
            ],
          });
        }
        if (q === "安克 充电宝 20000mAh") {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-ANK00001", tao_title: "Anker安克充电宝65W快充20000mAh自带线", shop_title: "安克官方旗舰店", pinpai_name: "Anker", quanhou_jiage: "239" },
            ],
          });
        }
        if (q.includes("瑞幸")) {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-LCK00001", tao_title: "瑞幸咖啡冻干咖啡粉18颗", shop_title: "临期清仓专区", quanhou_jiage: "42.9" },
            ],
          });
        }
        if (q === "长款轻薄羽绒服") {
          return mockResponse({
            status: 200,
            content: [
              { tao_id: "AAA-DWN00001", tao_title: "森马长款轻薄90白鸭绒羽绒服女冬", shop_title: "森马官方旗舰店", quanhou_jiage: "219" },
            ],
          });
        }
        return mockResponse({ status: 200, content: [] });
      }
      if (url.includes("open_jing_union_open_goods_query.ashx")) {
        return mockResponse({ status: 502 }, { status: 502 });
      }
      return mockResponse({});
    }
  );

  // 1. Taobao relaxes after query 0 returns only rejected accessory
  const rPkt = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("大疆 Pocket 3 全能套装")}` })).body);
  assert.equal(rPkt.platforms.taobao.length, 1);
  assert.equal(rPkt.platforms.taobao[0].price, 2039.15);
  assert.deepEqual(tbQueries.slice(0, 2), ["大疆 Pocket 3 全能套装", "大疆 Pocket 3"]);

  // 2. Inner-pot accessory with 适用于...电饭煲...内胆 rejected; 4升 matches 4L
  const rCook = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("电饭煲4L")}` })).body);
  assert.equal(rCook.platforms.taobao.length, 1);
  assert.equal(rCook.platforms.taobao[0].price, 159);

  // 3. Spaced model "罗技 MX Master 3S" blocks Master4 upgrade-hijack & generic mouse, accepts Master3S
  const rMouse = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("罗技 MX Master 3S")}` })).body);
  assert.equal(rMouse.platforms.taobao.length, 1);
  assert.equal(rMouse.platforms.taobao[0].price, 440.64);

  // 4. Core noun guard blocks 棒球服 & conflicting S码, allows multi-size hoodie without L码 in title
  const rHood = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("灰色连帽卫衣 薄款 L码")}` })).body);
  assert.equal(rHood.platforms.taobao.length, 1);
  assert.equal(rHood.platforms.taobao[0].price, 79.9);

  // 5. Brand guard blocks OPPO when user searches 苹果 蓝牙耳机
  const rApple = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("苹果 蓝牙耳机")}` })).body);
  assert.equal(rApple.platforms.taobao.length, 0);

  // 5b. Adult apparel blocks kids wear; 20000毫安 relaxes to 20000mAh; 临期 shop emits 临期 caveat
  const rSun = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("防晒衣 女 薄款 UPF50+")}` })).body);
  assert.equal(rSun.platforms.taobao.length, 1);
  assert.equal(rSun.platforms.taobao[0].price, 99);

  const rAnker = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("安克 充电宝 20000毫安")}` })).body);
  assert.equal(rAnker.platforms.taobao.length, 1);
  assert.equal(rAnker.platforms.taobao[0].price, 239);

  const rLuckin = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("瑞幸 冻干咖啡 18颗")}` })).body);
  assert.ok(rLuckin.platforms.taobao[0].caveats.includes("临期"));

  const rDown = JSON.parse((await gw.handle({ url: `/v1/search?platforms=taobao&keyword=${encodeURIComponent("长款轻薄羽绒服 170cm 55kg")}` })).body);
  assert.equal(rDown.platforms.taobao.length, 1);
  assert.equal(rDown.platforms.taobao[0].price, 219);

  // 6. Partial error sets Cache-Control: no-store
  const rErrSearch = await gw.handle({ url: `/v1/search?platforms=jd&keyword=${encodeURIComponent("测试")}` });
  assert.equal(rErrSearch.headers["Cache-Control"], "no-store");

  // 7. uland.taobao.com/item/edetail?id=<encrypted> resolves exact_item directly; 422 does not poison readiness.taobao
  const rUland = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://uland.taobao.com/item/edetail?id=7gamRaVc4t53O8o3nJfQ6sgUV-YRGY39sjKKZjb3dTRB")}`,
  });
  assert.equal(rUland.status, 200);
  assert.equal(JSON.parse(rUland.body).data.track_mode, "exact_item");
  assert.equal(JSON.parse(rUland.body).data.actual_price, 23.77);

  const r422 = await gw.handle({
    url: `/v1/price?platform=taobao&query=${encodeURIComponent("https://item.taobao.com/item.htm?id=111222333")}`,
  });
  assert.equal(r422.status, 422);
  const h = JSON.parse((await gw.handle({ url: "/v1/health" })).body);
  assert.equal(h.readiness.taobao.ok, true);
});

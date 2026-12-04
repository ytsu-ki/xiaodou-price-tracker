#!/usr/bin/env node
/**
 * 小豆 · 电商追踪者 (Xiaodou Price Tracker v1.0) 国内公共查价与好价聚合网关（零外部依赖，Node.js 18+）
 * 适用于阿里云 FC / 腾讯云 SCF / 火山 veFaaS / Docker / 任意国内轻量服务器。
 *
 * 路由：
 *   GET  /health, /v1/health
 *   GET|POST /v1/price, /price?query=<链接/口令>&platform=<taobao|jd|pdd|douyin>
 *   GET  /v1/search?keyword=<商品名>&limit=3 -> 跨平台分栏搜品（淘宝/京东/拼多多/全网好价，无图纯结构化）
 *   GET  /v1/deals?keyword=<商品名>   -> 标准化 JSON 好价列表（直连什么值得买 + 折淘客/RSS 容灾）
 *   GET  /feed?keyword=<商品名>       -> 兼容旧版 XML 或 ?format=json
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VERSION = "1.0";
const DEFAULT_PRICE_TTL_SEC = 1800;
const DEFAULT_DEALS_TTL_SEC = 900;
const DEFAULT_CACHE_MAX = 5000;
const DEFAULT_IP_RATE_LIMIT = 60;
const DEFAULT_CLIENT_RATE_LIMIT = 30;
const UPSTREAM_TIMEOUT_MS = 12000;
const SHORT_URL_TIMEOUT_MS = 6000;

const DEFAULT_ZTK_TB_URLS = [
  "https://api.zhetaoke.com:10001/api/open_gaoyongzhuanlian_tkl.ashx",
];
const DEFAULT_ZTK_TB_ID_URL = "https://api.zhetaoke.com:10001/api/open_gaoyongzhuanlian.ashx";
const DEFAULT_ZTK_JD_URL = "https://api.zhetaoke.com:10001/api/open_jing_union_open_goods_query.ashx";
const DEFAULT_PDD_API_URL = "https://gw-api.pinduoduo.com/api/router";
const DEFAULT_ZTK_DEALS_URL = "https://api.zhetaoke.com:10001/api/api_all.ashx";
const DEFAULT_SMZDM_API =
  "https://api.smzdm.com/v1/list?keyword={keyword}&type=good_price&category_id=&brand_id=&mall_id=&order=time&limit=20&offset=0";
// 仅保留 1 个受熔断器保护的兜底 RSS 镜像，可通过 FEED_UPSTREAMS 覆盖或置空关闭
const DEFAULT_FEED_UPSTREAMS = [
  "https://rsshub.app/smzdm/keyword/{keyword}",
];
const JD_ALLOWED_HOSTS = ["3.cn", "u.jd.com", "jd.com", "jd.hk", "yiyaojd.com", "jkcsjd.com"];
const PDD_ALLOWED_HOSTS = ["yangkeduo.com", "pinduoduo.com"];
const ALLOWED_SMZDM_CHANNELS = new Set(["faxian", "youhui", "haitao", ""]);
const DEFAULT_CB_COOLDOWN_MS = 300000;
const MAX_REDIRECT_HOPS = 4;
const MAX_KEYWORD_LEN = 128;
const MAX_QUERY_LEN = 512;
const MAX_TITLE_LEN = 256;

export class CircuitBreaker {
  constructor(cooldownMs = DEFAULT_CB_COOLDOWN_MS, threshold = 1) {
    this.cooldownMs = Math.max(1000, Number(cooldownMs) || DEFAULT_CB_COOLDOWN_MS);
    this.threshold = Math.max(1, Number(threshold) || 1);
    this.state = new Map();
  }

  isOpen(key, now = Date.now()) {
    const st = this.state.get(key);
    if (!st) return false;
    if (st.openUntil > now) return true;
    return false;
  }

  recordSuccess(key, now = Date.now()) {
    this.state.set(key, { fails: 0, openUntil: 0, lastError: "", lastOkAt: now });
  }

  recordFailure(key, errorMsg = "", now = Date.now()) {
    const prev = this.state.get(key) || { fails: 0, openUntil: 0, lastError: "", lastOkAt: 0 };
    const fails = prev.fails + 1;
    const openUntil = fails >= this.threshold ? now + this.cooldownMs : prev.openUntil;
    this.state.set(key, { fails, openUntil, lastError: String(errorMsg || "").slice(0, 120), lastOkAt: prev.lastOkAt });
  }

  snapshot(now = Date.now()) {
    const out = {};
    for (const [k, st] of this.state) {
      out[k] = {
        open: st.openUntil > now,
        fails: st.fails,
        last_error: st.lastError,
        last_ok_at: st.lastOkAt,
      };
    }
    return out;
  }
}

// shortcut: 单实例内存 LRU 缓存与限流；多副本水平扩展时替换为 Redis
export class MemoryCache {
  constructor(maxEntries = DEFAULT_CACHE_MAX) {
    this.maxEntries = Math.max(100, Number(maxEntries) || DEFAULT_CACHE_MAX);
    this.map = new Map();
  }

  get(key, now = Date.now()) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlSec, now = Date.now()) {
    const ttl = Number(ttlSec);
    if (!Number.isFinite(ttl) || ttl <= 0) return;
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: now + ttl * 1000 });
  }

  get size() {
    return this.map.size;
  }
}

export class RateLimiter {
  constructor(maxKeys = 10000) {
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }

  allow(key, limitPerMin, now = Date.now()) {
    const limit = Number(limitPerMin);
    if (!Number.isFinite(limit) || limit <= 0) return true;
    const minute = Math.floor(now / 60000);
    const cur = this.buckets.get(key);
    if (cur && cur.minute === minute) {
      if (cur.count >= limit) return false;
      cur.count += 1;
      return true;
    }
    if (this.buckets.size >= this.maxKeys) {
      for (const [k, v] of this.buckets) {
        if (v.minute < minute) this.buckets.delete(k);
      }
      if (this.buckets.size >= this.maxKeys) {
        this.buckets.delete(this.buckets.keys().next().value);
      }
    }
    this.buckets.set(key, { minute, count: 1 });
    return true;
  }
}

function toPosNum(val) {
  if (val === undefined || val === null || val === "") return 0;
  const cleaned = String(val).replace(/[,，¥￥\s]/g, "");
  const m = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
  if (!m) return 0;
  const num = Number(m[1]);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

const PRICE_NOISE_PATTERNS = [
  /满\s*\d+(?:\.\d+)?\s*(?:减|-|—)\s*\d+(?:\.\d+)?/gi,
  /(?:立减|直降|再减|优惠|省|返现?|可抵|抵扣|立省|补贴立减|满减)\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?(?:起)?/gi,
  /返\s*\d+(?:\.\d+)?\s*元?\s*(?:猫超卡|超市卡|e卡|京豆|红包|礼品卡|购物金|赠金)/gi,
  /定金\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?/gi,
  /(?:运费|邮费|运费险)\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?/gi,
  /(?:领|满\d+享)?\s*\d+(?:\.\d+)?\s*元?\s*(?:优惠|神|消费|惊喜|品类|店铺|满减)?券(?!后)/gi,
  /满\s*\d+(?:\.\d+)?\s*元?\s*包邮/gi,
  /(?:拍|买|任选|需买)\s*(?:\d+|[两二三四五六七八九十])\s*件/gi,
  /88\s*vip/gi,
];

const CAVEAT_RULES = [
  [/(?:需买|拍|买|任选)\s*(?:[2-9]|1\d|[两二三四五六七八九十])\s*件|多件(?:装|折|立减)?/i, "需多件"],
  [/88\s*vip/i, "需88VIP"],
  [/plus\s*会员|京东\s*plus/i, "需PLUS"],
  [/国补|国家补贴|政府补贴/i, "含国补"],
  [/以旧换新/i, "需以旧换新"],
  [/凑单|跨店满减|满\s*\d+\s*(?:减|-)\s*\d+/i, "需凑单满减"],
  [/消费券|神券|惊喜券|领券|需用券|用券|券后/i, "需领券"],
  [/淘金币/i, "需淘金币"],
  [/返\s*\d+(?:\.\d+)?\s*元?\s*(?:猫超卡|超市卡|e卡|京豆|红包|礼品卡|购物金)/i, "含返卡/红包"],
  [/首购礼金|新人(?:专享|价|礼金)/i, "需新人价"],
  [/直播间/i, "需直播间"],
  [/教育优惠|学生价/i, "需教育优惠"],
  [/拼单|万人团/i, "需拼单"],
  [/百亿补贴/i, "百亿补贴"],
];

export function extractCaveats(text) {
  const s = String(text || "");
  const out = [];
  for (const [re, label] of CAVEAT_RULES) {
    if (re.test(s) && !out.includes(label)) out.push(label);
  }
  return out;
}

export function parsePriceInfo(text) {
  const raw = String(text || "");
  let cleaned = raw.replace(/[,，]/g, "");
  for (const noise of PRICE_NOISE_PATTERNS) {
    cleaned = cleaned.replace(noise, " ");
  }
  const mLead = cleaned.match(
    /(?:券后价?|到手价?|实付价?|百亿补贴价?|补贴后|预估到手|折合|折后价?|秒杀价?|单件价?|低至|仅需?|特价|售价)\s*[:：]?\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)(?!\d)\s*(?:元)?(?![a-zA-Z]|克|斤|两|升|寸|码|包|卷|瓶|盒|箱|件|袋|片|支|颗|粒|抽|层|个|装)/i
  );
  if (mLead && Number(mLead[1]) > 0) return { price: Number(mLead[1]), currency: "CNY" };

  const mCny = cleaned.match(/[¥￥]\s*(\d+(?:\.\d{1,2})?)(?!\d)/);
  if (mCny && Number(mCny[1]) > 0) return { price: Number(mCny[1]), currency: "CNY" };

  const mUsd = cleaned.match(/(?:USD|US\$|\$)\s*(\d+(?:\.\d{1,2})?)(?!\d)/i);
  if (mUsd && Number(mUsd[1]) > 0) return { price: Number(mUsd[1]), currency: "USD" };

  const mYuan = cleaned.match(/(?<!\d)(\d+(?:\.\d{1,2})?)\s*元(?:\s|$|[（(起包/，,。；;！!）)\[\]])/);
  if (mYuan && Number(mYuan[1]) > 0) return { price: Number(mYuan[1]), currency: "CNY" };

  if (/^\s*\d+(?:\.\d{1,2})?\s*$/.test(raw)) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) return { price: num, currency: "CNY" };
  }
  return { price: 0, currency: "" };
}

function extractTitlePrice(text) {
  return parsePriceInfo(text).price;
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function isAllowedHost(rawUrl, allowedSuffixes) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return allowedSuffixes.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

export function extractJdSkuId(text) {
  const s = String(text || "").trim();
  const direct = s.match(
    /(?:(?:item\.jd|item\.yiyaojd|item\.jkcsjd)\.com\/|npcitem\.jd\.hk\/|\/product\/|\/cps\/item\/|[?&](?:sku|skuid|wareid)=)(\d{6,16})/i
  );
  if (direct) return direct[1];
  const mRet = s.match(/[?&](?:returnurl|to|url)=([^&]+)/i);
  if (mRet) {
    try {
      const decoded = decodeURIComponent(mRet[1]);
      if (decoded !== s) {
        const nested = extractJdSkuId(decoded);
        if (nested) return nested;
      }
    } catch {
      // ignore malformed encoding
    }
  }
  if (/^\d{6,16}$/.test(s)) return s;
  return "";
}

export function isJdDynamicItemId(val) {
  return /^[A-Za-z0-9]{12,}_[A-Za-z0-9]{8,}$/.test(String(val || "").trim());
}

export function extractJdItemId(text) {
  const s = String(text || "").trim();
  const mDetail = s.match(/(?:jingfen\.jd\.com\/detail\/|[?&]itemId=)([A-Za-z0-9]{12,}_[A-Za-z0-9]{8,})/i);
  if (mDetail) return mDetail[1];
  if (isJdDynamicItemId(s)) return s;
  return "";
}

function jdStableKey(id) {
  const s = String(id || "").trim();
  if (!s) return "";
  return isJdDynamicItemId(s) ? `jd:${s.split("_").pop()}` : `jd:${s}`;
}

export function isPddGoodsSign(val) {
  const s = String(val || "").trim();
  return /^[A-Za-z0-9_-]{20,80}$/.test(s) && /_[A-Za-z0-9_-]{6,}$/.test(s) && !/^https?:/i.test(s);
}

export function extractPddGoodsSign(text) {
  const s = String(text || "").trim();
  const m = s.match(/[?&]goods_sign=([A-Za-z0-9_-]{16,80})(?:&|$|#)/i);
  if (m) return m[1];
  if (isPddGoodsSign(s)) return s;
  return "";
}

function pddStableKey(goodsSign, goodsId = "") {
  const gid = String(goodsId || "").trim();
  if (/^\d{6,18}$/.test(gid) && gid !== "0") return `pdd:${gid}`;
  const gs = String(goodsSign || "").trim();
  if (isPddGoodsSign(gs)) return `pdd:${gs.split("_").pop()}`;
  return "";
}

export function signPddParams(params, clientSecret) {
  const sorted = Object.keys(params)
    .filter((k) => k !== "sign" && params[k] !== undefined && params[k] !== null)
    .sort();
  let raw = String(clientSecret || "");
  for (const k of sorted) {
    raw += `${k}${params[k]}`;
  }
  raw += String(clientSecret || "");
  return crypto.createHash("md5").update(raw, "utf8").digest("hex").toUpperCase();
}

export function extractItemKey(platform, query) {
  const s = String(query || "").trim();
  if (platform === "jd") {
    const itemId = extractJdItemId(s);
    if (itemId) return jdStableKey(itemId);
    const sku = extractJdSkuId(s);
    return sku ? `jd:${sku}` : "";
  }
  if (platform === "taobao") {
    const enc = extractTaobaoEncryptedId(s);
    if (enc) return taobaoStableKey(enc);
    const m = s.match(/[?&]id=(\d{8,16})(?:&|$)/i);
    return m ? `taobao:${m[1]}` : "";
  }
  if (platform === "pdd") {
    const mId = s.match(/[?&]goods_id=(\d{6,18})(?:&|$)/i);
    if (mId) return `pdd:${mId[1]}`;
    const mSign = s.match(/[?&]goods_sign=([A-Za-z0-9_-]{10,})(?:&|$)/i);
    if (mSign) return `pdd:${mSign[1]}`;
    if (isPddGoodsSign(s)) return pddStableKey(s);
    return "";
  }
  if (platform === "douyin") {
    const m = s.match(/[?&](?:product_id|id)=(\d{10,22})(?:&|$)/i);
    return m ? `douyin:${m[1]}` : "";
  }
  return "";
}

function unwrapPayload(raw) {
  const candidates = [raw];
  if (raw?.tbk_privilege_get_response?.result?.data) {
    candidates.push(raw.tbk_privilege_get_response.result.data);
  }
  if (raw?.data) {
    candidates.push(raw.data);
    if (Array.isArray(raw.data) && raw.data[0]) candidates.push(raw.data[0]);
    if (Array.isArray(raw.data?.list) && raw.data.list[0]) candidates.push(raw.data.list[0]);
    if (Array.isArray(raw.data?.content) && raw.data.content[0]) candidates.push(raw.data.content[0]);
    if (raw.data?.item) candidates.push(raw.data.item);
  }
  if (Array.isArray(raw?.content) && raw.content[0]) candidates.push(raw.content[0]);
  if (Array.isArray(raw?.list) && raw.list[0]) candidates.push(raw.list[0]);
  return candidates.filter((x) => x && typeof x === "object");
}

function pickField(objs, keys) {
  for (const obj of objs) {
    for (const k of keys) {
      const val = obj[k];
      if (val !== undefined && val !== null && val !== "") return val;
    }
  }
  return null;
}

const GENERIC_PRICE_KEYS = [
  "quanhou_jiage",
  "actual_price",
  "actualPrice",
  "qhfinal_price",
  "qh_final_price",
  "coupon_price",
  "final_price",
  "lowestCouponPrice",
  "lowest_price",
  "zk_final_price",
  "itemendprice",
  "price",
  "origin_price",
];

// 仅折淘客淘宝接口把商品原价放在 size 字段，通用上游严禁读取 size 以防误认尺码或分页数
const ZTK_TB_PRICE_KEYS = [...GENERIC_PRICE_KEYS, "size"];

function pickPrice(raw, keys = GENERIC_PRICE_KEYS) {
  const objs = unwrapPayload(raw);
  for (const obj of objs) {
    for (const k of keys) {
      const num = toPosNum(obj[k]);
      if (num > 0) return num;
    }
  }
  return 0;
}

function pickTitle(raw) {
  const objs = unwrapPayload(raw);
  const val = pickField(objs, ["tao_title", "title", "itemtitle", "skuName", "goods_name", "name", "dtitle"]);
  return typeof val === "string" ? val.trim() : "";
}

function pickLink(raw, fallback) {
  const objs = unwrapPayload(raw);
  const val = pickField(objs, [
    "shorturl",
    "shorturl2",
    "short_url",
    "shortUrl",
    "coupon_click_url",
    "click_url",
    "item_url",
    "link",
    "url",
  ]);
  if (typeof val === "string" && /^https?:\/\//i.test(val)) return val;
  return fallback || "";
}

function pickStock(raw) {
  const objs = unwrapPayload(raw);
  const val = pickField(objs, ["stock", "stock_status", "availability"]);
  if (!val) return { stock: "unknown", supports_stock: false };
  const s = String(val).toLowerCase();
  if (["无货", "已售罄", "缺货", "已下架", "outofstock", "out of stock", "0", "false"].some((k) => s.includes(k))) {
    return { stock: "无货", supports_stock: true };
  }
  if (["有货", "现货", "instock", "in stock", "1", "true"].some((k) => s.includes(k))) {
    return { stock: "有货", supports_stock: true };
  }
  return { stock: "unknown", supports_stock: false };
}

function makePricePayload(fields) {
  return {
    item_key: fields.item_key || "",
    resolved_query: fields.resolved_query || "",
    platform: fields.platform,
    track_mode: fields.track_mode || "exact_item",
    match_source: fields.match_source || "",
    actual_price: fields.actual_price,
    actualPrice: fields.actual_price,
    origin_price: fields.origin_price || fields.actual_price,
    currency: fields.currency || "CNY",
    stock: fields.stock || "unknown",
    supports_stock: Boolean(fields.supports_stock),
    title: fields.title || "",
    shop: fields.shop || "",
    link: fields.link || "",
    caveats: fields.caveats || [],
    warnings: fields.warnings || [],
    cached: Boolean(fields.cached),
  };
}

function isEncryptedTaobaoId(s) {
  return /^[A-Za-z0-9_]{12,}-[A-Za-z0-9_]{8,}$/.test(String(s || "").trim());
}

function extractTaobaoEncryptedId(text) {
  const s = String(text || "").trim();
  if (isEncryptedTaobaoId(s)) return s;
  const m = s.match(/uland\.taobao\.com\/item\/edetail\?(?:[^#]*&)?id=([^&#\s]+)/i);
  if (m) {
    try {
      const dec = decodeURIComponent(m[1]).trim();
      if (isEncryptedTaobaoId(dec)) return dec;
    } catch {
      // ignore malformed encoding
    }
  }
  return "";
}

function taobaoStableKey(taoId) {
  const s = String(taoId || "").trim();
  if (!s) return "";
  const parts = s.split("-");
  return parts.length >= 2 && parts[parts.length - 1].length >= 8
    ? `taobao:${parts[parts.length - 1]}`
    : `taobao:${s}`;
}

function normalizeTitleForMatch(text) {
  return stripHtml(String(text || "").replace(/&apos;/gi, "'"))
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function titleSimilarity(a, b) {
  const na = normalizeTitleForMatch(a);
  const nb = normalizeTitleForMatch(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1.0;
  if (na.length >= 8 && (nb.includes(na) || na.includes(nb))) {
    return Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  }
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ba = bigrams(na);
  const bb = bigrams(nb);
  if (!ba.size || !bb.size) return 0;
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter += 1;
  return (2 * inter) / (ba.size + bb.size);
}

function extractTaobaoShareTitle(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/https?:\/\/[^\s<>\"'\]）)】]+/g, " ");
  s = s.replace(/【(?:淘宝|天猫|聚划算|淘口令)[^】]*】/g, " ");
  s = s.replace(/(?:^|\s)[A-Z]{2}\d{3,4}(?=\s|$)/g, " ");
  s = s.replace(/[¥￥$€£₴₳¢《(]\s*[A-Za-z0-9]{8,16}\s*[¥￥$€£₴₳¢》)]/g, " ");
  s = s.replace(/(?:点击链接直接打开|或者\s*淘宝搜索直接打开|复制打开淘宝|手机淘宝打开|打开淘宝)/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s.length >= 4 ? s.slice(0, 80) : "";
}

function buildZtkSearchQueries(title) {
  const clean = stripHtml(String(title || "").replace(/&apos;/gi, " "))
    .replace(/['"`’‘【】\[\]()（）]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return [];
  const queries = [];
  // 折淘客 api_all.ashx 对含撇号或过长串容易返回 0，截取前 22~26 字干净前缀命中率极高
  const beforeApostrophe = String(title || "").split(/['’]/)[0].replace(/[【】\[\]()（）]/g, " ").replace(/\s+/g, " ").trim();
  if (beforeApostrophe.length >= 6 && beforeApostrophe.length <= 32) queries.push(beforeApostrophe);
  if (clean.length <= 28) {
    if (!queries.includes(clean)) queries.push(clean);
  } else {
    const head = clean.slice(0, 24).trim();
    if (!queries.includes(head)) queries.push(head);
  }
  const tokens = clean.match(/[A-Za-z0-9][A-Za-z0-9.+-]{1,}|[\u4e00-\u9fff]{2,4}/g) || [];
  const compact = tokens.slice(0, 4).join(" ").trim();
  if (compact.length >= 4 && !queries.includes(compact)) queries.push(compact);
  return queries.slice(0, 2);
}

const TB_ACCESSORY_WORDS = [
  "保护壳", "保护套", "手机壳", "耳机壳", "耳机套", "贴膜", "钢化膜", "保护膜", "手表膜", "手机膜", "水凝膜", "软膜",
  "数据线", "充电线", "腕带", "支架", "配件", "替换头", "耳塞套", "收纳袋", "收纳盒", "收纳包", "清洁笔",
  "滤芯", "刷头", "充电器", "充电头", "底座", "存储卡", "内存卡", "扩容", "风嘴", "包装盒", "只有包装",
  "手柄", "便携屏", "副屏", "底盘", "转盘", "自拍杆", "云台保护罩", "防滑贴", "鼠标垫", "键帽", "轴体", "笔尖", "笔套", "密封圈",
  "兔笼", "拓展框", "保护框", "遮光罩", "镜头盖", "挂绳", "快拆",
];
const TB_CONTEXT_ACCESSORY_RULES = [
  ["表带", /(?:智能手表|gps版|蜂窝版)/i],
  ["内胆", /(?:电饭煲|电压力锅|电炖锅|保温杯)/i],
  ["拖布", /(?:扫地机器人|扫拖一体|扫拖机器人|洗地机)/i],
  ["边刷", /(?:扫地机器人|扫拖一体|扫拖机器人)/i],
  ["滚刷", /(?:扫地机器人|扫拖一体|扫拖机器人|洗地机|吸尘器)/i],
  ["集尘袋", /(?:扫地机器人|扫拖一体|扫拖机器人)/i],
  ["清洁液", /(?:扫地机器人|扫拖一体|扫拖机器人|洗地机)/i],
  ["接收器", /(?:无线鼠标|蓝牙鼠标|机械键盘|无线键盘)/i],
  ["滤镜", /(?:口袋相机|微单相机|运动相机|单反相机)/i],
];
const TB_UPGRADE_HIJACK_RE = /[A-Za-z0-9._-]{2,20}\s*(?:升级版|升级款|替代款?)/gi;
const TB_NOISE_WORDS = [
  "二手", "99新", "95新", "90新", "85新", "9成新", "8成新", "官翻", "翻新", "开箱机", "资源机", "样机", "展示机", "准新",
  "官换", "工包", "后封", "拆机件", "拆机",
  "仅定金", "预售定金", "空盒", "试用装", "小样", "体验装", "替换装", "单只装", "维修",
  "手机租", "双卡双待租", "租机", "租赁", "以租代购", "仅激活", "华强北", "平替",
];
const TB_OPEN_BOX_RE = /(?<!未)(?:拆包|拆封)|[789]\d?成新|拍拍二手|二手自营/;
const NOISE_SHOP_RE = /(?:二手|拍拍|回收|租机|租赁)/;
const TB_CONTEXT_ACCESSORY_FORCE_REJECT_RE = /(?:适用于?|适配于?|专用|替换|单卖|单独售卖)/i;
const TB_COMPAT_RE =
  /(?:适用于?|适配于?)\s*(?:苹果|华为|小米|索尼|戴森|大疆|任天堂|三星|荣耀|OPPO|VIVO|apple|iphone|ipad|watch|iwatch|airpods|switch|kindle|mate|redmi|dji|pocket|osmo|action|gopro|hd\d|a7m|米家|海尔)/i;
const TB_VARIANT_MODIFIERS = ["pro max", "pro+", "ultra", "max", "plus", "mini", "lite", "air", "se", "fe", "至尊版", "青春版", "活力版", "note"];
const BRAND_SYNONYMS_JS = {
  apple: ["apple", "苹果", "airpods", "iphone", "ipad", "macbook", "iwatch"],
  苹果: ["apple", "苹果", "airpods", "iphone", "ipad", "macbook", "iwatch"],
  sony: ["sony", "索尼"], 索尼: ["sony", "索尼"],
  huawei: ["huawei", "华为"], 华为: ["huawei", "华为"],
  xiaomi: ["xiaomi", "小米", "米家"], 小米: ["xiaomi", "小米", "米家"],
  redmi: ["redmi", "红米"], 红米: ["redmi", "红米"],
  dyson: ["dyson", "戴森"], 戴森: ["dyson", "戴森"],
  dji: ["dji", "大疆", "osmo"], 大疆: ["dji", "大疆", "osmo"],
  logitech: ["logitech", "罗技"], 罗技: ["logitech", "罗技"],
  nike: ["nike", "耐克"], 耐克: ["nike", "耐克"],
  adidas: ["adidas", "阿迪达斯", "阿迪"], 阿迪达斯: ["adidas", "阿迪达斯", "阿迪"],
  uniqlo: ["uniqlo", "优衣库"], 优衣库: ["uniqlo", "优衣库"],
  baleno: ["baleno", "班尼路"], 班尼路: ["baleno", "班尼路"],
  canon: ["canon", "佳能"], 佳能: ["canon", "佳能"],
  lego: ["lego", "乐高"], 乐高: ["lego", "乐高"],
  kindle: ["kindle", "亚马逊"],
  switch: ["switch", "任天堂"], 任天堂: ["switch", "任天堂"],
  samsung: ["samsung", "三星"], 三星: ["samsung", "三星"],
  lenovo: ["lenovo", "联想"], 联想: ["lenovo", "联想"],
  midea: ["midea", "美的"], 美的: ["midea", "美的"],
  haier: ["haier", "海尔"], 海尔: ["haier", "海尔"],
  supor: ["supor", "苏泊尔"], 苏泊尔: ["supor", "苏泊尔"],
  joyoung: ["joyoung", "九阳"], 九阳: ["joyoung", "九阳"],
  panasonic: ["panasonic", "松下"], 松下: ["panasonic", "松下"],
  bosideng: ["bosideng", "波司登"], 波司登: ["bosideng", "波司登"],
  asics: ["asics", "亚瑟士"], 亚瑟士: ["asics", "亚瑟士"],
  zhitai: ["zhitai", "致态"], 致态: ["zhitai", "致态"],
  bose: ["bose", "博士"],
  oppo: ["oppo"], vivo: ["vivo"],
};
const UNIT_LOOKAHEAD_STR = "(?:tb|gb|mb|kg|ml|cm|mm|g|l|w|m|p|hz|mah|寸|英寸|匹|升|包|卷|瓶|箱|盒|袋|片|支|颗|粒|件|套|码|元|块|折|岁|斤|两|克|厘米|毫米|米|毫安|以?内|以下|以上|左右|新款|年|款|[-~–+])";
const SPACED_MODEL_RE = new RegExp(`(?<![a-z0-9])([a-z]{2,10})\\s+(\\d{1,3}[a-z]?)(?![a-z0-9]|\\s*${UNIT_LOOKAHEAD_STR})`, "g");
const MODEL_TOKEN_RE = new RegExp(`(?<![a-z0-9])(?:[a-z]{1,6}[-_]?\\d{1,5}[a-z0-9]*|\\d{4,6})(?![a-z0-9]|\\s*${UNIT_LOOKAHEAD_STR})`, "g");
const ZH_MODEL_RE = new RegExp(`([\\u4e00-\\u9fff]{2,6})(\\d{1,2})(?![0-9.]|\\s*${UNIT_LOOKAHEAD_STR})`, "g");

function extractSlotsJs(text) {
  const s = String(text || "").toLowerCase();
  const numUnits = new Set();
  const sizes = new Set();
  const variants = new Set();
  const models = new Set();

  for (const m of s.matchAll(/(?<!\d)(\d{1,2})\s*(?:gb|g)?\s*\+\s*(\d{2,4})\s*(tb|gb|g|t)(?![a-z])/g)) {
    const uNorm = m[3] === "t" || m[3] === "tb" ? "tb" : "gb";
    numUnits.add(`${m[1]}gb`);
    numUnits.add(`${m[2]}${uNorm}`);
  }
  for (const m of s.matchAll(/(?<!\d)(\d+(?:\.\d+)?)\s*(tb|gb|mb|kg|ml|g|l|w|hz|寸|英寸|匹|p|升|包|卷|瓶|箱|盒|袋|片|支|颗|粒)(?![a-z])/g)) {
    const val = m[1];
    let u = m[2];
    if (val === "5" && u === "g") continue;
    if (u === "英寸") u = "寸";
    if (u === "升") u = "l";
    if (u === "p") {
      if (Number(val) <= 5) u = "匹";
      else continue;
    }
    if (u === "g") {
      u = [4, 6, 8, 12, 16, 24, 32, 64, 128, 256, 512].includes(Number(val)) ? "gb" : "g";
    }
    numUnits.add(`${val}${u}`);
  }
  for (const m of s.matchAll(/(?<!\d)(\d)\s*t(?![a-z])/g)) {
    numUnits.add(`${m[1]}tb`);
  }
  for (const m of s.matchAll(/(?<!\d)(\d{2}(?:\.5)?)\s*码/g)) {
    sizes.add(`${m[1]}码`);
  }
  for (const m of s.matchAll(/(?<![a-z0-9])(xxxl|xxl|2xl|3xl|xl|xs|[sml])\s*码/g)) {
    const v = m[1] === "2xl" ? "xxl" : m[1] === "3xl" ? "xxxl" : m[1];
    sizes.add(v);
  }
  for (const m of s.matchAll(/(?<![a-z0-9])(xxxl|xxl|2xl|3xl|xl|xs)(?![a-z0-9])/g)) {
    const v = m[1] === "2xl" ? "xxl" : m[1] === "3xl" ? "xxxl" : m[1];
    sizes.add(v);
  }
  for (const vm of TB_VARIANT_MODIFIERS) {
    if (/^[a-z +]+$/.test(vm)) {
      const esc = vm.replace(/[.+]/g, "\\$&").replace(/ /g, "\\s*");
      if (new RegExp(`(?<![a-z])${esc}(?![a-z])`, "i").test(s)) variants.add(vm);
    } else if (s.includes(vm)) {
      variants.add(vm);
    }
  }
  if (variants.has("pro max")) {
    variants.delete("pro");
    variants.delete("max");
  } else if (variants.has("pro") && variants.has("max")) {
    variants.add("pro max");
    variants.delete("pro");
    variants.delete("max");
  }
  if (/(?<![a-z])pro(?![a-z])/i.test(s) && !variants.has("pro max") && !variants.has("pro+")) {
    variants.add("pro");
  }
  for (const m of s.matchAll(MODEL_TOKEN_RE)) {
    const tok = m[0];
    if (/^20[2-3]\d$/.test(tok)) continue;
    if (!/^\d+(?:gb|tb|mb|ml|kg|g|w|hz|p|cm|mm|l)$/.test(tok)) models.add(tok);
  }
  for (const m of s.matchAll(SPACED_MODEL_RE)) {
    const numPart = m[2];
    if (/^\d+(?:g|t|l|w|m|p)$/.test(numPart)) continue;
    models.add(`${m[1]}${numPart}`);
  }
  for (const m of s.matchAll(ZH_MODEL_RE)) {
    models.add(`${m[1]}${m[2]}`);
  }
  return { numUnits, sizes, variants, models };
}

function isSubset(sub, sup) {
  for (const x of sub) if (!sup.has(x)) return false;
  return true;
}

function isTaobaoCandidateCompatible(userTitle, candTitle, candShop = "") {
  const ql = String(userTitle || "").toLowerCase();
  const cand = String(candTitle || "");
  const shop = String(candShop || "");
  const matchCand = cand.replace(TB_UPGRADE_HIJACK_RE, " ");
  const cl = matchCand.toLowerCase();
  const clCompact = cl.replace(/\s+/g, "");
  if (TB_ACCESSORY_WORDS.some((w) => cand.includes(w) && !ql.includes(w))) return false;
  for (const [word, safeRe] of TB_CONTEXT_ACCESSORY_RULES) {
    if (cand.includes(word) && !ql.includes(word)) {
      if (TB_CONTEXT_ACCESSORY_FORCE_REJECT_RE.test(cand) || !safeRe.test(cand)) return false;
    }
  }
  if (TB_NOISE_WORDS.some((w) => cand.includes(w) && !ql.includes(w))) return false;
  if (!ql.includes("拆包") && !ql.includes("拆封") && !ql.includes("二手") && !ql.includes("成新") && TB_OPEN_BOX_RE.test(cand)) return false;
  if (shop && !ql.includes("二手") && !ql.includes("拍拍") && !ql.includes("租") && NOISE_SHOP_RE.test(shop)) return false;
  if (!ql.includes("适用") && !ql.includes("适配") && TB_COMPAT_RE.test(cand)) return false;

  const qSlots = extractSlotsJs(userTitle);
  const cSlots = extractSlotsJs(candTitle);
  if (!isSubset(qSlots.numUnits, cSlots.numUnits)) return false;
  // 防京东/淘宝多规格堆砌标题（如 "1T 2T 4TB ... 实际SKU 1TB"）：若候选含多个同级容量且末尾容量不等于目标容量则拒绝
  const storageTokens = [...cl.matchAll(/(?<!\d)(\d+(?:\.\d+)?)\s*(tb|t|gb|g)(?![a-z])/g)]
    .map((m) => {
      const n = Number(m[1]);
      const u = m[2] === "t" || m[2] === "tb" ? "tb" : "gb";
      return u === "tb" || n >= 64 ? `${m[1]}${u}` : "";
    })
    .filter(Boolean);
  const distinctStorage = new Set(storageTokens);
  if (distinctStorage.size >= 2) {
    const qStorage = [...qSlots.numUnits].filter((x) => x.endsWith("tb") || (x.endsWith("gb") && Number(x.slice(0, -2)) >= 64));
    if (qStorage.length === 1 && storageTokens[storageTokens.length - 1] !== qStorage[0]) {
      return false;
    }
  }
  if (!isSubset(qSlots.sizes, cSlots.sizes)) return false;
  if (!isSubset(qSlots.variants, cSlots.variants)) return false;
  const exclusiveExtras = ["pro max", "pro+", "ultra", "plus", "mini", "lite", "至尊版", "青春版", "note"];
  for (const v of cSlots.variants) {
    if (!qSlots.variants.has(v) && exclusiveExtras.includes(v)) return false;
  }
  if (cSlots.variants.has("pro") && !qSlots.variants.has("pro") && !ql.includes("pro")) return false;
  for (const m of qSlots.models) {
    if (/^[a-z0-9._-]+$/i.test(m)) {
      const esc = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const flex = esc.replace(/(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/gi, "\\s*");
      if (!new RegExp(`(?<![a-z0-9])${flex}(?!\\d|[a-z](?![a-z]))`, "i").test(cl)) return false;
    } else if (!clCompact.includes(m)) {
      return false;
    }
  }
  return { ok: true, hasModel: qSlots.models.size > 0 };
}

function parseZtkTaobaoItem(raw, fallbackLink, fallbackKey = "", extra = {}) {
  const price = pickPrice(raw, ZTK_TB_PRICE_KEYS);
  if (!price) return null;
  const objs = unwrapPayload(raw);
  const taoId = String(pickField(objs, ["tao_id", "num_iid", "item_id"]) || "").trim();
  const originPrice = toPosNum(pickField(objs, ["size", "zk_final_price", "origin_price"])) || price;
  const couponAmt = toPosNum(pickField(objs, ["coupon_info_money", "coupon_amount"]));
  const caveats = couponAmt > 0 || originPrice > price ? ["需领券"] : [];
  const rawTitle = pickTitle(raw);
  const cleanTitle = stripHtml(rawTitle.replace(/&apos;/gi, "'"));
  const shop = String(pickField(objs, ["shop_title", "nick"]) || "").trim();
  const warnings = [...(extra.warnings || [])];
  if (extra.track_mode === "title_matched") {
    const shopNote = shop ? `【${shop}】` : "折淘客商品库";
    warnings.push(`淘宝数字链接已通过标题与规格核验匹配到${shopNote}，若原链接含多规格可能为起步价`);
  }
  return makePricePayload({
    item_key: taoId ? taobaoStableKey(taoId) : fallbackKey,
    resolved_query: isEncryptedTaobaoId(taoId) ? taoId : "",
    platform: "taobao",
    track_mode: extra.track_mode || "exact_item",
    match_source: extra.match_source || "direct_id",
    actual_price: price,
    origin_price: Math.max(originPrice, price),
    currency: "CNY",
    stock: "unknown",
    supports_stock: false,
    title: cleanTitle,
    shop,
    link: pickLink(raw, fallbackLink),
    caveats,
    warnings,
  });
}

async function resolveJdSkuId(query, fetchImpl) {
  const directItem = extractJdItemId(query);
  if (directItem) return directItem;
  const direct = extractJdSkuId(query);
  if (direct) return direct;
  const mUrl = String(query || "").match(/https?:\/\/[^\s<>\"'\]）)】)]+/);
  if (!mUrl || !isAllowedHost(mUrl[0], JD_ALLOWED_HOSTS)) return "";

  // 严格禁用自动跳转，逐跳校验域名白名单以防止开放重定向 SSRF
  let currentUrl = mUrl[0];
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    if (!isAllowedHost(currentUrl, JD_ALLOWED_HOSTS)) return "";
    let resp;
    try {
      resp = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; PriceRadar/1.0)" },
        signal: AbortSignal.timeout(SHORT_URL_TIMEOUT_MS),
      });
    } catch {
      return "";
    }

    const loc = resp?.headers?.get ? resp.headers.get("location") : "";
    if (resp && resp.status >= 300 && resp.status < 400 && loc) {
      try {
        await resp.body?.cancel?.();
      } catch {
        // ignore cancel error
      }
      try {
        const nextUrl = new URL(loc, currentUrl).toString();
        if (!isAllowedHost(nextUrl, JD_ALLOWED_HOSTS)) return "";
        const found = extractJdItemId(nextUrl) || extractJdSkuId(nextUrl);
        if (found) return found;
        currentUrl = nextUrl;
        continue;
      } catch {
        return "";
      }
    }

    // 兼容未传 redirect:"manual" 行为的测试桩或 200 最终页
    const finalUrl = resp?.url || currentUrl;
    if (finalUrl && isAllowedHost(finalUrl, JD_ALLOWED_HOSTS)) {
      const found = extractJdItemId(finalUrl) || extractJdSkuId(finalUrl);
      if (found) {
        try {
          await resp.body?.cancel?.();
        } catch {
          // ignore
        }
        return found;
      }
    }

    // 兼容 u.jd.com 常见的 JS 跳转（var hrl='https://...'）
    try {
      const htmlText = (await resp.text()).slice(0, 32768);
      const mJs = htmlText.match(/(?:var\s+(?:hrl|url)\s*=|location\.href\s*=)\s*['"](https?:\/\/[^'"]+)['"]/i);
      if (mJs && isAllowedHost(mJs[1], JD_ALLOWED_HOSTS)) {
        const jsSku = extractJdItemId(mJs[1]) || extractJdSkuId(mJs[1]);
        if (jsSku) return jsSku;
        currentUrl = mJs[1];
        continue;
      }
      const mBodySku = extractJdItemId(htmlText) || extractJdSkuId(htmlText);
      if (mBodySku) return mBodySku;
    } catch {
      return "";
    }
    break;
  }
  return "";
}

async function fetchZhetaokeTaobaoByEncryptedId(encryptedId, env, fetchImpl, fallbackLink = "", extra = {}) {
  const appkey = (env.ZTK_APPKEY || "").trim();
  const sid = (env.ZTK_SID || "").trim();
  const pid = (env.ZTK_PID || "").trim();
  const base = (env.ZTK_TB_ID_URL || DEFAULT_ZTK_TB_ID_URL).trim();
  const params = new URLSearchParams({ appkey, sid, pid, num_iid: encryptedId, signurl: "5" });
  if (env.ZTK_RELATION_ID) params.set("relation_id", String(env.ZTK_RELATION_ID).trim());
  const resp = await fetchImpl(`${base}?${params.toString()}`, {
    headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`Zhetaoke Taobao ID HTTP ${resp.status}`);
  const raw = await resp.json();
  if (raw?.status !== undefined && Number(raw.status) !== 200 && !Array.isArray(raw?.content)) {
    const upMsg = String(raw?.content || raw?.msg || `Zhetaoke status ${raw.status}`).trim();
    const err = new Error(upMsg);
    err.statusCode = /appkey|sid|pid|授权|权限/i.test(upMsg) ? 503 : 422;
    err.exact = false;
    throw err;
  }
  const parsed = parseZtkTaobaoItem(raw, fallbackLink, taobaoStableKey(encryptedId), extra);
  if (!parsed) {
    const err = new Error(raw?.msg || raw?.content || "折淘客按加密ID查价未返回有效价格");
    err.statusCode = 422;
    err.exact = false;
    throw err;
  }
  return parsed;
}

async function resolveTaobaoEncryptedIdByTitle(title, env, fetchImpl) {
  const appkey = (env.ZTK_APPKEY || "").trim();
  const searchBase = (env.ZTK_DEALS_URL || DEFAULT_ZTK_DEALS_URL).trim();
  const queries = buildZtkSearchQueries(title);
  let best = null;
  let bestScore = 0;

  for (const q of queries) {
    try {
      const params = new URLSearchParams({ appkey, q, page: "1", page_size: "10" });
      const resp = await fetchImpl(`${searchBase}?${params.toString()}`, {
        headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!resp.ok) continue;
      const raw = await resp.json();
      const items = Array.isArray(raw?.content) ? raw.content : [];
      for (const it of items) {
        if (!it?.tao_id) continue;
        const candTitle = stripHtml(String(it.tao_title || it.jianjie || it.title || "").replace(/&apos;/gi, "'"));
        const compat = isTaobaoCandidateCompatible(title, candTitle, String(it.shop_title || it.nick || ""));
        if (!compat) continue;
        const score = Math.max(titleSimilarity(title, candTitle), titleSimilarity(title, stripHtml(String(it.title || ""))));
        const minScore = compat.hasModel ? 0.45 : 0.65;
        if (score >= minScore && score > bestScore) {
          bestScore = score;
          best = it;
        }
      }
      if (bestScore >= 0.85) break;
    } catch {
      continue;
    }
  }
  return best ? String(best.tao_id).trim() : "";
}

async function fetchZhetaokeTaobao(query, titleHint, env, fetchImpl) {
  const appkey = (env.ZTK_APPKEY || "").trim();
  const sid = (env.ZTK_SID || "").trim();
  const pid = (env.ZTK_PID || "").trim();
  if (!appkey || !sid || !pid) return null;

  const fallbackLink = /^https?:\/\//i.test(query) ? query : "";

  // 1. 若已是折淘客加密 open_iid（如巡检回查或 uland 搜品直链），直接走高佣转链按 ID 精准查询
  const encTaobaoId = extractTaobaoEncryptedId(query);
  if (encTaobaoId) {
    return fetchZhetaokeTaobaoByEncryptedId(encTaobaoId, env, fetchImpl, fallbackLink, {
      track_mode: "exact_item",
      match_source: "encrypted_id",
    });
  }

  // 2. 淘口令 / 淘客推广链优先走 tkl 接口（跳过明显仅含纯数字 id= 的普通主站链接以省一次必失败请求）
  const isPlainNumericUrl = /^https?:\/\/(?:item\.taobao|detail\.tmall)\.com\/item\.htm\?id=\d+$/i.test(query);
  let lastErr = "折淘客淘宝查价失败";
  if (!isPlainNumericUrl) {
    const params = new URLSearchParams({ appkey, sid, pid, tkl: query, signurl: "5" });
    if (env.ZTK_RELATION_ID) params.set("relation_id", String(env.ZTK_RELATION_ID).trim());
    const urls = env.ZTK_TB_URLS
      ? env.ZTK_TB_URLS.split("||").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_ZTK_TB_URLS;

    for (const base of urls) {
      try {
        const resp = await fetchImpl(`${base}?${params.toString()}`, {
          headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (!resp.ok) {
          lastErr = `Zhetaoke Taobao HTTP ${resp.status}`;
          continue;
        }
        const raw = await resp.json();
        const parsed = parseZtkTaobaoItem(raw, fallbackLink, extractItemKey("taobao", query), {
          track_mode: "exact_item",
          match_source: "tkl",
        });
        if (parsed) return parsed;
        lastErr = raw?.msg || raw?.content || "折淘客淘宝未返回有效价格";
      } catch (err) {
        lastErr = String(err);
      }
    }
  } else {
    lastErr = "淘宝联盟已限制纯数字ID直接转链";
  }

  // 3. 手淘普通分享链接（数字ID）适配：用分享标题+型号/规格硬核验换取加密 open_iid，诚实标记为 title_matched
  const title = (titleHint || extractTaobaoShareTitle(query) || "").trim();
  if (title) {
    const encryptedId = await resolveTaobaoEncryptedIdByTitle(title, env, fetchImpl);
    if (encryptedId) {
      return fetchZhetaokeTaobaoByEncryptedId(encryptedId, env, fetchImpl, fallbackLink, {
        track_mode: "title_matched",
        match_source: "title_search",
      });
    }
  }

  const err = new Error(typeof lastErr === "string" ? lastErr : JSON.stringify(lastErr));
  err.statusCode = 422;
  err.exact = false;
  throw err;
}

function isCouponActive(cp, nowMs = Date.now()) {
  for (const field of ["useEndTime", "getEndTime", "takeEndTime"]) {
    const rawTs = Number(cp?.[field] || 0);
    if (rawTs > 0) {
      const ms = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      if (ms <= nowMs) return false;
    }
  }
  return true;
}

function buildJdPricePayload(item, fallbackId, extra = {}) {
  const pInfo = item.priceInfo || {};
  const originPrice = toPosNum(pInfo.price) || toPosNum(pInfo.lowestPrice);
  let price = toPosNum(pInfo.lowestCouponPrice) || toPosNum(pInfo.lowestPrice) || originPrice || pickPrice(item);
  const caveats = [];
  if (toPosNum(pInfo.lowestCouponPrice) > 0 && originPrice > toPosNum(pInfo.lowestCouponPrice)) {
    caveats.push("需领券");
  }
  const nowMs = Date.now();
  if (price > 0 && !toPosNum(pInfo.lowestCouponPrice) && Array.isArray(item.couponInfo?.couponList)) {
    const baseP = originPrice || price;
    for (const cp of item.couponInfo.couponList) {
      if (!isCouponActive(cp, nowMs)) continue;
      const quota = toPosNum(cp.quota);
      const disc = toPosNum(cp.discount);
      if (disc > 0 && baseP >= quota && baseP - disc > 0 && baseP - disc < price) {
        price = Number((baseP - disc).toFixed(2));
        if (!caveats.includes("需领券")) caveats.push("需领券");
      }
    }
  }
  if (!price) {
    const err = new Error("京东联盟响应中无有效价格");
    err.statusCode = 422;
    err.exact = false;
    throw err;
  }

  const itemId = String(item.itemId || "").trim();
  let link = item.materialUrl || "";
  if (link && !/^https?:\/\//i.test(link)) {
    link = `https://${link.replace(/^\/+/, "")}`;
  }
  if (!link) {
    link = isJdDynamicItemId(itemId)
      ? `https://jingfen.jd.com/detail/${itemId}.html`
      : `https://item.jd.com/${fallbackId}.html`;
  }

  let shop = String(item.shopInfo?.shopName || "").trim();
  if (item.owner === "g" && !/自营/.test(shop)) {
    shop = shop ? `${shop}（京东自营）` : "京东自营";
  }
  const warnings = [...(extra.warnings || [])];
  if (extra.track_mode === "title_matched") {
    const shopNote = shop ? `【${shop}】` : "京东联盟商品库";
    warnings.push(`京东数字链接已通过标题与规格核验匹配到${shopNote}，若原链接含多规格可能为起步价`);
  }

  return makePricePayload({
    item_key: jdStableKey(itemId || fallbackId),
    resolved_query: isJdDynamicItemId(itemId) ? itemId : "",
    platform: "jd",
    track_mode: extra.track_mode || "exact_item",
    match_source: extra.match_source || "jd_sku",
    actual_price: price,
    origin_price: Math.max(originPrice || price, price),
    currency: "CNY",
    stock: "unknown",
    supports_stock: false,
    title: String(item.skuName || pickTitle(item) || "").trim(),
    shop,
    link,
    caveats,
    warnings,
  });
}

function extractJdList(inner) {
  if (Array.isArray(inner?.data)) return inner.data;
  if (Array.isArray(inner?.data?.list)) return inner.data.list;
  if (Array.isArray(inner?.content)) return inner.content;
  return [];
}

async function fetchZhetaokeJd(query, titleHint, env, fetchImpl, cache = null, readiness = null) {
  const appkey = (env.ZTK_APPKEY || "").trim();
  if (!appkey) return null;

  const id = await resolveJdSkuId(query, fetchImpl);
  const title = (titleHint || extractTaobaoShareTitle(query) || "").trim();
  if (!id && !title) {
    const err = new Error("无法提取京东单品 SKU ID，将自动转为全网同款好价监控");
    err.statusCode = 422;
    err.exact = false;
    throw err;
  }

  const isDynamic = isJdDynamicItemId(id);
  if (id && (isDynamic || !title)) {
    const cachedById = cache ? cache.get(`price:${jdStableKey(id)}`) : null;
    if (cachedById) return { ...cachedById, cached: true };
  }

  const jdBase = (env.ZTK_JD_URL || DEFAULT_ZTK_JD_URL).trim();
  const unionId = (env.ZTK_JD_UNION_ID || env.JD_UNION_ID || "").trim();

  async function callJdApi(extraParams) {
    const params = new URLSearchParams({ appkey, ...extraParams });
    if (unionId) params.set("unionId", unionId);
    const resp = await fetchImpl(`${jdBase}?${params.toString()}`, {
      headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const msg = `Zhetaoke JD HTTP ${resp.status}`;
      if (readiness) readiness.jd = { ok: false, error: msg, checked_at: Date.now() };
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }
    const raw = await resp.json();
    if (raw?.status !== undefined && Number(raw.status) !== 200 && !raw?.jd_union_open_goods_query_responce && !raw?.jd_union_open_goods_query_response) {
      const upMsg = String(raw?.content || raw?.msg || `Zhetaoke JD status ${raw.status}`).trim();
      if (readiness) readiness.jd = { ok: false, error: upMsg, checked_at: Date.now() };
      const err = new Error(`京东上游错误: ${upMsg}`);
      err.statusCode = /unionId|appkey|权限|授权/i.test(upMsg) ? 503 : 502;
      err.exact = false;
      throw err;
    }
    let inner = raw;
    const respBox = raw?.jd_union_open_goods_query_responce || raw?.jd_union_open_goods_query_response || raw;
    const wrapped = respBox?.queryResult ?? respBox?.result;
    if (typeof wrapped === "string") {
      try {
        inner = JSON.parse(wrapped);
      } catch {
        inner = raw;
      }
    } else if (wrapped && typeof wrapped === "object") {
      inner = wrapped;
    }
    return inner;
  }

  // 1. 新版京东联盟动态 itemId（jingfen.jd.com 或已解析的 resolved_query）：精准单品直查
  if (isDynamic) {
    const inner = await callJdApi({ itemIds: id, sceneId: "1", pageIndex: "1", pageSize: "5" });
    if (inner?.code !== undefined && Number(inner.code) !== 200 && Number(inner.code) !== 0) {
      const upMsg = String(inner?.message || inner?.msg || `JD Union code ${inner.code}`).trim();
      if (readiness) readiness.jd = { ok: false, error: upMsg, checked_at: Date.now() };
      const err = new Error(`京东联盟错误(${inner.code}): ${upMsg}`);
      err.statusCode = 502;
      err.exact = false;
      throw err;
    }
    if (readiness) readiness.jd = { ok: true, error: "", checked_at: Date.now() };
    const item = extractJdList(inner)[0];
    if (!item) {
      const err = new Error("京东联盟未查到该单品（可能无推广佣金）");
      err.statusCode = 422;
      err.exact = false;
      throw err;
    }
    return buildJdPricePayload(item, id, { track_mode: "exact_item", match_source: "jd_item_id" });
  }

  // 2. 纯数字 SKU ID：优先尝试直查；若遇京东 2024.12+ 停用数字 SKUID（code: 411），转严格标题+规格核验匹配
  let hitNumericDeprecation = false;
  if (id) {
    const inner = await callJdApi({ skuIds: id, pageIndex: "1", pageSize: "5" });
    const innerCode = inner?.code !== undefined ? Number(inner.code) : 200;
    const innerMsg = String(inner?.message || inner?.msg || "").trim();
    if (innerCode === 411 || /不支持入参京东SKUID|仅支持完整的联盟商品ID/i.test(innerMsg)) {
      hitNumericDeprecation = true;
      if (readiness) readiness.jd = { ok: true, error: "", checked_at: Date.now() };
    } else if (innerCode !== 200 && innerCode !== 0) {
      if (readiness) readiness.jd = { ok: false, error: innerMsg || `JD Union code ${innerCode}`, checked_at: Date.now() };
      const err = new Error(`京东联盟错误(${innerCode}): ${innerMsg || `JD Union code ${innerCode}`}`);
      err.statusCode = 502;
      err.exact = false;
      throw err;
    } else {
      if (readiness) readiness.jd = { ok: true, error: "", checked_at: Date.now() };
      const list = extractJdList(inner);
      const item = list.find((x) => String(x?.skuId || "") === id) || list[0];
      if (item) {
        return buildJdPricePayload(item, id, { track_mode: "exact_item", match_source: "jd_sku" });
      }
      if (!title) {
        const err = new Error("京东联盟未查到该单品（可能无推广佣金）");
        err.statusCode = 422;
        err.exact = false;
        throw err;
      }
    }
  }

  // 3. 京东数字链接/分享文案：用与淘宝相同的严格规格/防串款/防二手核验换取动态 itemId（诚实标为 title_matched）
  if (title) {
    const queries = buildZtkSearchQueries(title);
    let bestItem = null;
    let bestScore = -1;
    for (const kw of queries) {
      if (kw.length < 2) continue;
      const inner = await callJdApi({ keyword: kw, pageIndex: "1", pageSize: "20", sortName: "inOrderCount30Days", sort: "desc" });
      const innerCode = inner?.code !== undefined ? Number(inner.code) : 200;
      if (innerCode !== 200 && innerCode !== 0) {
        const upMsg = String(inner?.message || inner?.msg || `JD Union code ${innerCode}`).trim();
        if (readiness) readiness.jd = { ok: false, error: upMsg, checked_at: Date.now() };
        const err = new Error(`京东联盟错误(${innerCode}): ${upMsg}`);
        err.statusCode = 502;
        err.exact = false;
        throw err;
      }
      if (readiness) readiness.jd = { ok: true, error: "", checked_at: Date.now() };
      const list = extractJdList(inner);
      for (const cand of list) {
        const candTitle = String(cand?.skuName || "").trim();
        if (!candTitle) continue;
        if (!title.includes("二手") && String(cand?.categoryInfo?.cid1Name || "").includes("二手")) continue;
        const compat = isTaobaoCandidateCompatible(title, candTitle, String(cand?.shopInfo?.shopName || ""));
        if (!compat) continue;
        const sim = titleSimilarity(title, candTitle);
        const minScore = compat.hasModel ? 0.45 : 0.65;
        if (sim < minScore) continue;
        const selfBonus = cand?.owner === "g" ? 0.12 : 0;
        const orderBonus = Math.min(0.05, Math.log10(1 + (Number(cand?.inOrderCount30Days) || 0)) * 0.015);
        const total = sim + selfBonus + orderBonus;
        if (total > bestScore) {
          bestScore = total;
          bestItem = cand;
        }
      }
      if (bestScore >= 0.85) break;
    }
    if (bestItem) {
      return buildJdPricePayload(bestItem, id || title, { track_mode: "title_matched", match_source: "title_search" });
    }
  }

  const err = new Error(
    hitNumericDeprecation && !title
      ? "京东联盟已停用纯数字 SKU 直查，请附带商品标题或完整京东分享文案"
      : "京东联盟未查到符合规格的可靠单品（可能无推广佣金或存在规格不匹配）"
  );
  err.statusCode = 422;
  err.exact = false;
  throw err;
}

function buildPddPricePayload(item, fallbackLink = "", extra = {}) {
  const groupFen = Number(item?.min_group_price) || 0;
  const normalFen = Number(item?.min_normal_price) || 0;
  let actualFen = groupFen || normalFen;
  const caveats = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const couponEnd = Number(item?.coupon_end_time) || 0;
  const couponDisc = Number(item?.coupon_discount) || 0;
  const couponMin = Number(item?.coupon_min_order_amount) || 0;
  if (
    item?.has_coupon &&
    couponDisc > 0 &&
    (!couponEnd || couponEnd > nowSec) &&
    actualFen >= couponMin &&
    actualFen - couponDisc > 0
  ) {
    actualFen -= couponDisc;
    caveats.push("需领券");
  }
  const tags = Array.isArray(item?.unified_tags) ? item.unified_tags.map(String) : [];
  const isSubsidy = tags.some((t) => t.includes("百亿补贴")) || Number(item?.subsidy_goods_type) > 0;
  if (isSubsidy) {
    caveats.push("百亿补贴");
  } else if (groupFen > 0 && normalFen > groupFen) {
    caveats.push("拼团价");
  }
  const actualPrice = actualFen > 0 ? Number((actualFen / 100).toFixed(2)) : 0;
  const originPrice = Math.max(normalFen, groupFen, actualFen) > 0
    ? Number((Math.max(normalFen, groupFen, actualFen) / 100).toFixed(2))
    : actualPrice;
  if (!actualPrice) {
    const err = new Error("拼多多多多进宝响应中无有效价格");
    err.statusCode = 422;
    err.exact = false;
    throw err;
  }

  const goodsSign = String(item?.goods_sign || "").trim();
  const goodsId = String(item?.goods_id || "").trim();
  const hasRealGid = /^\d{6,18}$/.test(goodsId) && goodsId !== "0";
  const link = extra.link
    || (hasRealGid ? `https://mobile.yangkeduo.com/goods.html?goods_id=${goodsId}` : fallbackLink);
  const shop = String(item?.mall_name || item?.brand_name || "").trim();
  const warnings = [...(extra.warnings || [])];
  if (extra.track_mode === "title_matched") {
    const shopNote = shop ? `【${shop}】` : "拼多多多多进宝商品库";
    warnings.push(`拼多多链接已通过标题与规格核验匹配到${shopNote}，若原链接含多规格可能为起步价`);
  }

  return makePricePayload({
    item_key: pddStableKey(goodsSign, hasRealGid ? goodsId : ""),
    resolved_query: extra.resolved_query !== undefined
      ? extra.resolved_query
      : (isPddGoodsSign(goodsSign) ? goodsSign : ""),
    platform: "pdd",
    track_mode: extra.track_mode || "exact_item",
    match_source: extra.match_source || "pdd_goods_sign",
    actual_price: actualPrice,
    origin_price: originPrice,
    currency: "CNY",
    stock: "unknown",
    supports_stock: false,
    title: String(item?.goods_name || "").trim(),
    shop,
    link,
    caveats,
    warnings,
  });
}

async function fetchOfficialPdd(query, titleHint, env, fetchImpl, cache = null, readiness = null) {
  const clientId = (env.PDD_CLIENT_ID || "").trim();
  const clientSecret = (env.PDD_CLIENT_SECRET || "").trim();
  const pid = (env.PDD_PID || "").trim();
  if (!clientId || !clientSecret || !pid) return null;

  const pddUrl = (env.PDD_API_URL || DEFAULT_PDD_API_URL).trim();

  async function callPddApi(apiType, extraParams = {}) {
    const params = {
      type: apiType,
      client_id: clientId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      data_type: "JSON",
    };
    for (const [k, v] of Object.entries(extraParams)) {
      if (v === undefined || v === null || v === "") continue;
      params[k] = typeof v === "string" ? v : JSON.stringify(v);
    }
    params.sign = signPddParams(params, clientSecret);
    const resp = await fetchImpl(pddUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
        "User-Agent": "PriceRadar-Gateway/1.0",
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) {
      const msg = `PDD API HTTP ${resp.status}`;
      if (readiness) readiness.pdd = { ok: false, error: msg, checked_at: Date.now() };
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }
    const raw = await resp.json();
    if (raw?.error_response) {
      const er = raw.error_response;
      const subCode = String(er.sub_code || er.error_code || "");
      const msg = String(er.sub_msg || er.error_msg || `PDD error ${subCode}`).trim();
      const isAuthErr = ["20001", "60001", "10001", "10019"].includes(subCode)
        || /非多多客|未传入已经授权备案|client_id|签名|sign/i.test(msg);
      if (isAuthErr) {
        if (readiness) readiness.pdd = { ok: false, error: msg, checked_at: Date.now() };
        const err = new Error(`拼多多上游授权错误: ${msg}`);
        err.statusCode = 503;
        err.exact = false;
        throw err;
      }
      // 认证本身正常，仅单次查询失败（如无佣金或非推广链），不污染全局 readiness
      if (readiness) readiness.pdd = { ok: true, error: "", checked_at: Date.now() };
      return { _pddError: msg, _subCode: subCode };
    }
    if (readiness) readiness.pdd = { ok: true, error: "", checked_at: Date.now() };
    return raw;
  }

  async function tryGenShortUrl(goodsSign) {
    if (!goodsSign) return "";
    try {
      const r = await callPddApi("pdd.ddk.goods.promotion.url.generate", {
        p_id: pid,
        goods_sign_list: [goodsSign],
        generate_short_url: "true",
      });
      const u0 = r?.goods_promotion_url_generate_response?.goods_promotion_url_list?.[0];
      return String(u0?.short_url || u0?.mobile_short_url || u0?.url || "").trim();
    } catch {
      return "";
    }
  }

  const mUrl = String(query || "").match(/https?:\/\/[^\s<>\"'\]）)】)]+/);
  const rawUrl = mUrl ? mUrl[0] : "";
  const title = (titleHint || extractTaobaoShareTitle(query) || "").trim();
  let goodsSign = extractPddGoodsSign(query);
  let resolvedLink = "";
  let matchSource = "pdd_goods_sign";

  // 1a. 若传入 p.pinduoduo.com 短链（白名单校验），优先 1 次调用 goods.search(keyword=短链) 精准定位单品
  if (!goodsSign && rawUrl && isAllowedHost(rawUrl, ["p.pinduoduo.com"])) {
    const srchShort = await callPddApi("pdd.ddk.goods.search", { pid, keyword: rawUrl, page: "1", page_size: "10" });
    const sList = Array.isArray(srchShort?.goods_search_response?.goods_list) ? srchShort.goods_search_response.goods_list : [];
    if (sList.length === 1 && (Number(sList[0]?.min_group_price) > 0 || Number(sList[0]?.min_normal_price) > 0)) {
      return buildPddPricePayload(sList[0], rawUrl, {
        track_mode: "exact_item",
        match_source: "pdd_short_url",
        link: rawUrl,
        resolved_query: rawUrl,
      });
    }
  }

  // 1b. 若传入拼多多商品链接或短链（白名单校验），通过官方 zs.unit.url.gen 精准换取短链与 goods_sign
  if (!goodsSign && rawUrl && isAllowedHost(rawUrl, PDD_ALLOWED_HOSTS)) {
    const zs = await callPddApi("pdd.ddk.goods.zs.unit.url.gen", { pid, source_url: rawUrl });
    const zData = zs?.goods_zs_unit_generate_response || {};
    const probeUrls = [zData.multi_group_url, zData.mobile_url, zData.url].filter(Boolean);
    for (const u of probeUrls) {
      const gs = extractPddGoodsSign(u);
      if (gs) {
        goodsSign = gs;
        matchSource = "pdd_url_resolve";
        break;
      }
    }
    resolvedLink = String(zData.short_url || zData.mobile_short_url || zData.multi_group_mobile_short_url || "").trim();
  }

  // 2. 拥有精准 goods_sign：优先直查 goods.detail；若遇 40009（zs 派生 sign），用 zs 返回短链查 goods.search 精准命中唯一原单品
  if (goodsSign) {
    const cachedBySign = cache ? cache.get(`price:${pddStableKey(goodsSign)}`) : null;
    if (cachedBySign) return { ...cachedBySign, cached: true };

    const det = await callPddApi("pdd.ddk.goods.detail", { pid, goods_sign: goodsSign });
    const item = det?.goods_detail_response?.goods_details?.[0];
    if (item) {
      const gid = String(item.goods_id || "").trim();
      if (!resolvedLink && (!/^\d{6,18}$/.test(gid) || gid === "0")) {
        resolvedLink = await tryGenShortUrl(goodsSign);
      }
      return buildPddPricePayload(item, rawUrl, {
        track_mode: "exact_item",
        match_source: matchSource,
        link: resolvedLink,
      });
    }
    if (resolvedLink && isAllowedHost(resolvedLink, PDD_ALLOWED_HOSTS)) {
      const srchZs = await callPddApi("pdd.ddk.goods.search", { pid, keyword: resolvedLink, page: "1", page_size: "10" });
      const zList = Array.isArray(srchZs?.goods_search_response?.goods_list) ? srchZs.goods_search_response.goods_list : [];
      if (zList.length === 1 && (Number(zList[0]?.min_group_price) > 0 || Number(zList[0]?.min_normal_price) > 0)) {
        return buildPddPricePayload(zList[0], rawUrl, {
          track_mode: "exact_item",
          match_source: "pdd_zs_search",
          link: resolvedLink,
          resolved_query: resolvedLink,
        });
      }
    }
  }

  // 3. 兜底：若原链无佣金或仅带分享标题，用与淘宝/京东相同的严格规格核验检索多多进宝（诚实标为 title_matched）
  if (title) {
    const queries = buildZtkSearchQueries(title);
    let bestItem = null;
    let bestScore = -1;
    for (const kw of queries) {
      if (kw.length < 2) continue;
      const srch = await callPddApi("pdd.ddk.goods.search", { pid, keyword: kw, page: "1", page_size: "10" });
      const list = Array.isArray(srch?.goods_search_response?.goods_list) ? srch.goods_search_response.goods_list : [];
      for (const cand of list) {
        const candTitle = String(cand?.goods_name || "").trim();
        if (!candTitle) continue;
        const compat = isTaobaoCandidateCompatible(title, candTitle, String(cand?.mall_name || ""));
        if (!compat) continue;
        const sim = titleSimilarity(title, candTitle);
        const minScore = compat.hasModel ? 0.45 : 0.65;
        if (sim < minScore) continue;
        const tags = Array.isArray(cand?.unified_tags) ? cand.unified_tags.map(String) : [];
        const subBonus = tags.some((t) => t.includes("百亿补贴")) ? 0.12 : 0;
        const brandBonus = [3, 4, 5].includes(Number(cand?.merchant_type)) ? 0.05 : 0;
        const total = sim + subBonus + brandBonus;
        if (total > bestScore) {
          bestScore = total;
          bestItem = cand;
        }
      }
      if (bestScore >= 0.85) break;
    }
    if (bestItem) {
      const shortLink = await tryGenShortUrl(String(bestItem.goods_sign || ""));
      return buildPddPricePayload(bestItem, rawUrl, {
        track_mode: "title_matched",
        match_source: "title_search",
        link: shortLink,
      });
    }
  }

  const err = new Error("拼多多多多进宝未查到该单品（可能无推广佣金或存在规格不匹配）");
  err.statusCode = 422;
  err.exact = false;
  throw err;
}

const BUDGET_PHRASE_RE = /(?:预算不限|预算\s*\d+(?:\s*[-~–]\s*\d+)?\s*(?:元|块)?(?:以?内|以下|左右)?|\d+\s*[-~–]\s*\d+\s*(?:元|块)?|\d+(?:\.\d+)?\s*(?:元|块)?\s*(?:以?内|以下|左右|预算)|\d{2,5}\s*(?:元|块))/gi;
const SOFT_DIM_RE = /(?<!\d)\d+(?:\.\d+)?\s*(?:cm|mm|厘米|毫米)(?![a-z])/gi;
const SKU_SIZE_RE = /(?<![a-z0-9])(?:xxxl|xxl|2xl|3xl|xl|xs|[sml])\s*码|(?<!\d)\d{2}(?:\.5)?\s*码/gi;
const SOFT_MOD_WORD_RE = /^(?:春秋|春夏|秋冬|春季|夏季|秋季|冬季|薄款|厚款|加厚|加绒|不加绒|宽松|修身|合身|常规|大号|中号|小号|特大号|趴姿|站姿|坐姿|立体|平面|男女|男款|女款|情侣|学生|宿舍|家用|便携|网红|可爱|搞怪|预算不限|不限|全能套装|标准版)$/i;
const COLOR_WORD_RE = /^(?:黑色|白色|灰色|银色|蓝色|红色|粉色|黄色|绿色|紫色|米色|卡其色?|浅灰|深灰|藏青|棕色|杏色|奶白|石墨黑|钛金属|原色)$/i;
const CORE_SYNONYMS_JS = {
  显示器: ["显示器", "显示屏", "屏幕"],
  吹风机: ["吹风机", "电吹风"],
  电吹风: ["吹风机", "电吹风"],
  电饭煲: ["电饭煲", "电饭锅"],
  电饭锅: ["电饭煲", "电饭锅"],
  跑鞋: ["跑鞋", "跑步鞋", "运动鞋"],
  卫衣: ["卫衣", "连帽衫", "套头衫", "开衫"],
  抱枕: ["抱枕", "靠枕", "靠垫"],
  耳机: ["耳机", "airpods", "earbuds", "buds", "headphone"],
  行李箱: ["行李箱", "拉杆箱", "登机箱"],
  抽纸: ["抽纸", "纸巾", "面巾纸"],
};

function stripBudgetPhrases(text) {
  return String(text || "").replace(BUDGET_PHRASE_RE, " ").replace(/\s+/g, " ").trim();
}

export function buildRelaxedSearchQueries(keyword) {
  const raw = String(keyword || "").replace(/[，,、/]+/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return [];
  const out = [raw];

  // 1. 剥离预算词、SKU 软尺寸（60cm/L码/42码）及常见软修饰词（支持粘连写法如 "奶蛙抱枕60cm"）
  const strippedInline = raw
    .replace(BUDGET_PHRASE_RE, " ")
    .replace(SOFT_DIM_RE, " ")
    .replace(SKU_SIZE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const nonSoftTokens = strippedInline.split(" ").filter((t) => t && !SOFT_MOD_WORD_RE.test(t));
  const q1 = nonSoftTokens.join(" ").trim();
  if (q1.length >= 2 && !out.includes(q1)) out.push(q1);

  // 2. 粘连中文+硬单位拆空格（如 "显示器27寸" -> "显示器 27寸"），提升淘宝/京东分词召回
  const spacedUnit = (q1 || raw)
    .replace(/([\u4e00-\u9fff])(\d+(?:\.\d+)?\s*(?:tb|gb|mb|kg|ml|g|l|w|hz|寸|英寸|匹|升|包|卷|瓶|箱|盒))/gi, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (spacedUnit.length >= 2 && !out.includes(spacedUnit)) out.push(spacedUnit);

  // 3. 仅在仍有 >=3 个实词时，进一步剥离颜色词（绝不砍掉品牌、硬型号或把 2 词查询砍成 1 词）
  if (nonSoftTokens.length >= 3) {
    const noColor = nonSoftTokens.filter((t) => !COLOR_WORD_RE.test(t));
    if (noColor.length >= 2 && noColor.length < nonSoftTokens.length) {
      const q2 = noColor.join(" ").trim();
      if (q2.length >= 2 && !out.includes(q2)) out.push(q2);
    }
  }
  return out.slice(0, 3);
}

function scoreKeywordModifierMatch(keyword, title) {
  const tl = String(title || "").toLowerCase();
  const tokens = String(keyword || "").replace(/[，,、/]+/g, " ").split(/\s+/).filter(Boolean);
  let score = 0;
  for (const t of tokens) {
    const low = t.toLowerCase();
    if (tl.includes(low)) {
      score += 2;
    } else if (/^[\u4e00-\u9fff]{2}$/.test(low) && tl.includes(low[0])) {
      // 如 "趴姿" 命中 "趴款" / "趴趴"
      score += 1;
    }
  }
  return score;
}

function isSearchCandidateAcceptable(keyword, candTitle, candShop = "", candBrand = "") {
  const cleanKw = stripBudgetPhrases(keyword);
  const ql = String(cleanKw || keyword || "").toLowerCase();
  const cand = String(candTitle || "").trim();
  const shop = String(candShop || "").trim();
  const brand = String(candBrand || "").trim();
  if (!cand) return false;
  const matchCand = cand.replace(TB_UPGRADE_HIJACK_RE, " ");
  const cl = matchCand.toLowerCase();
  if (TB_ACCESSORY_WORDS.some((w) => cand.includes(w) && !ql.includes(w))) return false;
  for (const [word, safeRe] of TB_CONTEXT_ACCESSORY_RULES) {
    if (cand.includes(word) && !ql.includes(word)) {
      if (TB_CONTEXT_ACCESSORY_FORCE_REJECT_RE.test(cand) || !safeRe.test(cand)) return false;
    }
  }
  if (TB_NOISE_WORDS.some((w) => cand.includes(w) && !ql.includes(w))) return false;
  if (!ql.includes("拆包") && !ql.includes("拆封") && !ql.includes("二手") && !ql.includes("成新") && TB_OPEN_BOX_RE.test(cand)) return false;
  if (shop && !ql.includes("二手") && !ql.includes("拍拍") && !ql.includes("租") && NOISE_SHOP_RE.test(shop)) return false;
  if (!ql.includes("适用") && !ql.includes("适配") && TB_COMPAT_RE.test(cand)) return false;

  const qSlots = extractSlotsJs(cleanKw || keyword);
  const cSlots = extractSlotsJs(candTitle);
  if (!isSubset(qSlots.numUnits, cSlots.numUnits)) return false;
  // 搜品场景下服鞋尺码常在 SKU 选项里，标题未标尺码时放行；仅在标题明确标了冲突尺码时拒绝
  if (qSlots.sizes.size > 0 && cSlots.sizes.size > 0 && !isSubset(qSlots.sizes, cSlots.sizes)) return false;
  if (!isSubset(qSlots.variants, cSlots.variants)) return false;

  // 防多容量堆砌混标
  const storageTokens = [...cl.matchAll(/(?<!\d)(\d+(?:\.\d+)?)\s*(tb|t|gb|g)(?![a-z])/g)]
    .map((m) => {
      const n = Number(m[1]);
      const u = m[2] === "t" || m[2] === "tb" ? "tb" : "gb";
      return u === "tb" || n >= 64 ? `${m[1]}${u}` : "";
    })
    .filter(Boolean);
  if (new Set(storageTokens).size >= 2) {
    const qStorage = [...qSlots.numUnits].filter((x) => x.endsWith("tb") || (x.endsWith("gb") && Number(x.slice(0, -2)) >= 64));
    if (qStorage.length === 1 && storageTokens[storageTokens.length - 1] !== qStorage[0]) return false;
  }

  const strictModelMode = qSlots.models.size > 0 || qSlots.variants.size > 0 || /[a-z]{2,}/i.test(ql);
  if (strictModelMode) {
    const exclusiveExtras = ["pro max", "pro+", "ultra", "plus", "mini", "lite", "至尊版", "青春版", "note"];
    for (const v of cSlots.variants) {
      if (!qSlots.variants.has(v) && exclusiveExtras.includes(v)) return false;
    }
    if (cSlots.variants.has("pro") && !qSlots.variants.has("pro") && !ql.includes("pro")) return false;
  }
  const clCompact = cl.replace(/\s+/g, "");
  for (const m of qSlots.models) {
    if (/^[a-z0-9._-]+$/i.test(m)) {
      const esc = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const flex = esc.replace(/(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/gi, "\\s*");
      if (!new RegExp(`(?<![a-z0-9])${flex}(?!\\d|[a-z](?![a-z]))`, "i").test(cl)) return false;
    } else if (!clCompact.includes(m)) {
      return false;
    }
  }

  // 品牌硬守卫：用户明确点名品牌（如 苹果/优衣库/索尼/大疆）时，绝不放行其他品牌串款
  const coreRaw = (cleanKw || keyword)
    .replace(SOFT_DIM_RE, " ")
    .replace(SKU_SIZE_RE, " ")
    .replace(/[，,、/]+/g, " ")
    .trim();
  const coreTokens = coreRaw.split(/\s+/).filter((t) => t && !SOFT_MOD_WORD_RE.test(t) && !COLOR_WORD_RE.test(t));
  const brandHits = new Set();
  for (const tok of coreTokens) {
    const tl = tok.toLowerCase();
    if (BRAND_SYNONYMS_JS[tl]) {
      brandHits.add(tl);
    } else {
      for (const bKey of Object.keys(BRAND_SYNONYMS_JS)) {
        if (/^[\u4e00-\u9fff]{2,}$/.test(bKey) && tl.startsWith(bKey)) brandHits.add(bKey);
      }
    }
  }
  const brandCleanTitle = cl
    .replace(/(?:兼容|支持|适用于?|适配于?)[\u4e00-\u9fffa-z0-9/、·]{1,18}/gi, " ")
    .replace(/[\u4e00-\u9fffa-z0-9/、·]{1,14}(?:通用|适用|适配|可用|专配|mfi)/gi, " ");
  const cleanStructBrand = brand && !/^(?:其他|其它|无品牌|未知|oem|-1|[01])$/i.test(brand) ? brand.toLowerCase() : "";
  const brandMeta = `${brandCleanTitle} ${shop.toLowerCase()} ${cleanStructBrand}`;
  const shopBrandMeta = `${shop.toLowerCase()} ${cleanStructBrand}`;
  for (const bKey of brandHits) {
    const syns = BRAND_SYNONYMS_JS[bKey];
    const matchesBrand = (txt) => syns.some((syn) =>
      /^[a-z]+$/.test(syn) ? new RegExp(`(?<![a-z])${syn}(?![a-z])`, "i").test(txt) : txt.includes(syn)
    );
    if (!matchesBrand(brandMeta)) return false;
    // 若平台返回了明确的结构化品牌名且不是目标品牌（如天语/罗凡尼/OPPO蹭“苹果通用”），直接拦截
    if (cleanStructBrand && !matchesBrand(cleanStructBrand)) return false;
    if (shopBrandMeta.trim() && !matchesBrand(shopBrandMeta)) {
      const competing = Object.values(BRAND_SYNONYMS_JS).some((otherSyns) => {
        if (otherSyns.some((s) => syns.includes(s))) return false;
        return otherSyns.some((s) =>
          /^[a-z]+$/.test(s) ? new RegExp(`(?<![a-z])${s}(?![a-z])`, "i").test(shopBrandMeta) : shopBrandMeta.includes(s)
        );
      });
      if (competing) return false;
    }
  }

  // 品类/核心词守卫：防止搜品放松或平台广撒网返回完全无关品类（如搜卫衣返回棒球服）
  const nounParts = [];
  for (const tok of coreTokens) {
    const tl = tok.toLowerCase();
    if (brandHits.has(tl)) continue;
    if (/^\d+(?:\.\d+)?(?:tb|gb|mb|kg|ml|g|l|w|hz|寸|英寸|匹|升|包|卷|瓶|箱|盒)$/.test(tl)) continue;
    if (/^[a-z0-9._-]{2,}$/.test(tl)) {
      nounParts.push(tl);
      continue;
    }
    const strippedUnit = tl.replace(/\d+(?:\.\d+)?(?:tb|gb|mb|kg|ml|g|l|w|hz|寸|英寸|匹|升|包|卷|瓶|箱|盒)/g, "").trim();
    if (strippedUnit.length >= 2) {
      nounParts.push(strippedUnit);
      if (strippedUnit.length >= 4 && /^[\u4e00-\u9fff]+$/.test(strippedUnit)) {
        nounParts.push(strippedUnit.slice(-2));
        nounParts.push(strippedUnit.slice(0, 2));
      }
    }
  }
  if (nounParts.length > 0) {
    const anyNounHit = nounParts.some((np) => {
      const syns = CORE_SYNONYMS_JS[np] || [np];
      return syns.some((syn) =>
        /^[a-z0-9._-]+$/.test(syn)
          ? new RegExp(`(?<![a-z0-9])${syn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(cl)
          : clCompact.includes(syn)
      );
    });
    if (!anyNounHit) return false;
  }

  return true;
}

function resolveUpstream(env, platform) {
  const p = (platform || "").toUpperCase();
  const url = (env[`UPSTREAM_URL_${p}`] || env.UPSTREAM_URL || "").trim();
  const key = (env[`UPSTREAM_KEY_${p}`] || env.UPSTREAM_KEY || "").trim();
  return { url, key };
}

function stripHtml(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSmzdmDeals(raw) {
  const rows = Array.isArray(raw?.data?.rows)
    ? raw.data.rows
    : Array.isArray(raw?.data)
      ? raw.data
      : [];
  const deals = [];
  for (const row of rows.slice(0, 20)) {
    if (!row || typeof row !== "object") continue;
    const chType = String(row.article_channel_type || "").trim().toLowerCase();
    const link = String(row.article_url || row.article_link || row.url || "").trim();
    // Parse, don't validate: 入站即拒绝社区长文、过期单、售罄单
    if (/post\.smzdm\.com/i.test(link) || (chType && !ALLOWED_SMZDM_CHANNELS.has(chType))) continue;
    if (String(row.article_is_timeout || "").trim() || String(row.article_is_sold_out || "").trim()) continue;
    const statusName = String(row.article_status_name || "").trim();
    const priceText = stripHtml(row.article_price || row.price || "");
    if (["过期", "售罄", "已售罄"].includes(statusName) || /^(?:过期|售罄|已售罄)\s*\|/.test(priceText)) continue;

    const title = stripHtml(row.article_title || row.title || "");
    if (!title) continue;
    let parsedPrice = parsePriceInfo(priceText);
    if (!parsedPrice.price) parsedPrice = parsePriceInfo(title);
    if (!parsedPrice.price) continue;

    const combined = priceText && !title.includes(priceText) ? `${title} ${priceText}` : title;
    deals.push({
      title: combined,
      raw_title: title,
      price_text: priceText,
      price: parsedPrice.price,
      currency: parsedPrice.currency || "CNY",
      caveats: extractCaveats(combined),
      mall: stripHtml(row.article_mall || row.mall_name || ""),
      link: /^https?:\/\//i.test(link) ? link : "",
      worthy: toNonNegInt(row.article_worthy ?? row.worthy),
      unworthy: toNonNegInt(row.article_unworthy ?? row.unworthy),
      comments: toNonNegInt(row.article_comment ?? row.comments),
      published_at: toNonNegInt(row.publish_date_lt || row.timesort || row.article_timesort),
      source: "smzdm",
    });
  }
  return deals;
}

function parseZtkDeals(raw) {
  const rows = Array.isArray(raw?.content) ? raw.content : Array.isArray(raw?.data) ? raw.data : [];
  const deals = [];
  for (const row of rows.slice(0, 10)) {
    const title = stripHtml(row.tao_title || row.title || row.dtitle || "");
    const price = toPosNum(row.quanhou_jiage || row.zk_final_price || row.size);
    if (!title || !price) continue;
    const link = String(row.item_url || row.shorturl || "").trim();
    deals.push({
      title,
      raw_title: title,
      price_text: `${price}元`,
      price,
      currency: "CNY",
      caveats: extractCaveats(title),
      mall: row.user_type === "1" ? "天猫" : "淘宝",
      link: /^https?:\/\//i.test(link) ? link : "",
      worthy: 0,
      unworthy: 0,
      comments: 0,
      published_at: 0,
      source: "zhetaoke",
    });
  }
  return deals;
}

export function parseRssToDeals(xmlText) {
  const deals = [];
  const itemRe = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null && deals.length < 20) {
    const block = m[1];
    const tm = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const lm =
      block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
      block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const title = tm ? stripHtml(tm[1]) : "";
    const link = lm ? stripHtml(lm[1]) : "";
    if (!title) continue;
    const parsedPrice = parsePriceInfo(title);
    deals.push({
      title,
      raw_title: title,
      price_text: "",
      price: parsedPrice.price,
      currency: parsedPrice.currency || "CNY",
      caveats: extractCaveats(title),
      mall: "",
      link: /^https?:\/\//i.test(link) ? link : "",
      worthy: 0,
      unworthy: 0,
      comments: 0,
      published_at: 0,
      source: "rss",
    });
  }
  return deals;
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function dealsToRss(keyword, deals) {
  const items = deals
    .map(
      (d) =>
        `<item><title>${escapeXml(d.title)}</title><link>${escapeXml(d.link)}</link></item>`
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXml(keyword)}</title>${items}</channel></rss>`;
}

export function createGateway(env = process.env, fetchImpl = globalThis.fetch) {
  const cache = new MemoryCache(env.CACHE_MAX_ENTRIES || DEFAULT_CACHE_MAX);
  const limiter = new RateLimiter();
  const breaker = new CircuitBreaker(Number(env.CB_COOLDOWN_MS || DEFAULT_CB_COOLDOWN_MS), 1);
  const readiness = {
    taobao: { ok: null, error: "", checked_at: 0 },
    jd: { ok: null, error: "", checked_at: 0 },
    pdd: { ok: null, error: "", checked_at: 0 },
    smzdm: { ok: null, error: "", checked_at: 0 },
  };
  const corsOrigin = (env.ALLOWED_ORIGIN || "*").trim();

  function makeHeaders(extra = {}) {
    return {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": corsOrigin,
      ...extra,
    };
  }

  function jsonOut(status, body, extraHeaders = {}) {
    return { status, headers: makeHeaders(extraHeaders), body: JSON.stringify(body) };
  }

  async function fetchDeals(keyword) {
    const encoded = encodeURIComponent(keyword);
    const deals = [];
    let primaryOk = false;

    // 1. 主源：直连什么值得买公开 JSON 列表（强制 type=good_price）
    const smzdmTpl = (env.SMZDM_API_URL || DEFAULT_SMZDM_API).trim();
    if (smzdmTpl && !breaker.isOpen("smzdm")) {
      try {
        const resp = await fetchImpl(smzdmTpl.replace("{keyword}", encoded), {
          headers: {
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
            Accept: "application/json, text/plain, */*",
            Referer: "https://search.smzdm.com/",
          },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (resp.ok) {
          const raw = await resp.json();
          if (String(raw?.error_code) === "0" || Array.isArray(raw?.data?.rows) || Array.isArray(raw?.data)) {
            primaryOk = true;
            breaker.recordSuccess("smzdm");
            readiness.smzdm = { ok: true, error: "", checked_at: Date.now() };
            deals.push(...parseSmzdmDeals(raw));
          } else {
            const msg = raw?.error_msg || `SMZDM error_code=${raw?.error_code}`;
            readiness.smzdm = { ok: false, error: msg, checked_at: Date.now() };
          }
        } else {
          readiness.smzdm = { ok: false, error: `HTTP ${resp.status}`, checked_at: Date.now() };
        }
      } catch (err) {
        readiness.smzdm = { ok: false, error: String(err).slice(0, 120), checked_at: Date.now() };
      }
    }

    // 2. 可选补充源：折淘客全网商品搜索（已有 ZTK_APPKEY 且开启 ENABLE_ZTK_DEALS=true 时启用）
    if (env.ZTK_APPKEY && String(env.ENABLE_ZTK_DEALS || "").toLowerCase() === "true") {
      try {
        const ztkDealsUrl = (env.ZTK_DEALS_URL || DEFAULT_ZTK_DEALS_URL).trim();
        const params = new URLSearchParams({
          appkey: env.ZTK_APPKEY.trim(),
          q: keyword,
          page: "1",
          page_size: "10",
          sort: "new",
        });
        const resp = await fetchImpl(`${ztkDealsUrl}?${params.toString()}`, {
          headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (resp.ok) {
          primaryOk = true;
          deals.push(...parseZtkDeals(await resp.json()));
        }
      } catch {
        // optional supplemental source
      }
    }

    if (deals.length > 0 || primaryOk) return { ok: true, deals };

    // 3. 备源：仅主源异常时启用受熔断器保护的 RSS 镜像容灾
    const rssTpls = env.FEED_UPSTREAMS !== undefined
      ? env.FEED_UPSTREAMS.split("||").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_FEED_UPSTREAMS;
    for (const tpl of rssTpls) {
      const cbKey = `rss:${tpl}`;
      if (breaker.isOpen(cbKey)) continue;
      try {
        const resp = await fetchImpl(tpl.replace("{keyword}", encoded), {
          headers: {
            "User-Agent": "PriceRadar-Gateway/1.0",
            Accept: "application/rss+xml, application/xml, text/xml, */*",
          },
          signal: AbortSignal.timeout(4000),
        });
        if (!resp.ok) {
          breaker.recordFailure(cbKey, `HTTP ${resp.status}`);
          continue;
        }
        const xmlText = await resp.text();
        const parsed = parseRssToDeals(xmlText);
        if (parsed.length > 0) {
          breaker.recordSuccess(cbKey);
          return { ok: true, deals: parsed };
        }
        breaker.recordFailure(cbKey, "Empty RSS feed");
      } catch (err) {
        breaker.recordFailure(cbKey, String(err));
        continue;
      }
    }
    return { ok: false, deals: [] };
  }

  async function searchPlatforms(keyword, limit, wantedSet) {
    const platforms = {};
    const errors = {};
    const tasks = [];
    const relaxedQueries = buildRelaxedSearchQueries(keyword);

    // 1. 淘宝 / 天猫（折淘客 api_all，检查 status，过滤后再判断是否放松查询，并在瞬时抖动时温和重试 1 次）
    if (wantedSet.has("taobao") && env.ZTK_APPKEY) {
      tasks.push((async () => {
        const base = (env.ZTK_DEALS_URL || DEFAULT_ZTK_DEALS_URL).trim();
        const fetchTbRaw = async (qStr) => {
          const params = new URLSearchParams({ appkey: env.ZTK_APPKEY.trim(), q: qStr, page: "1", page_size: "12" });
          const resp = await fetchImpl(`${base}?${params.toString()}`, {
            headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const raw = await resp.json();
          if (raw?.status !== undefined && Number(raw.status) !== 200) {
            throw new Error(String(raw?.content || raw?.msg || `ZTK status ${raw.status}`));
          }
          return Array.isArray(raw?.content) ? raw.content : [];
        };
        const parseTbCandidates = (rawList) => {
          const out = [];
          for (const it of rawList) {
            const title = stripHtml(String(it?.tao_title || it?.jianjie || it?.title || "").replace(/&apos;/gi, "'"));
            const shop = String(it?.shop_title || it?.nick || "").trim();
            const rawBrand = String(it?.pinpai_name || "").trim();
            const brand = rawBrand && !/^[01]$|^-1$|^未知$/.test(rawBrand) ? rawBrand : "";
            if (!isSearchCandidateAcceptable(keyword, title, shop, brand)) continue;
            const price = toPosNum(it?.quanhou_jiage) || toPosNum(it?.size);
            if (!price) continue;
            const origin = Math.max(toPosNum(it?.size) || price, price);
            const couponAmt = toPosNum(it?.coupon_info_money);
            const caveats = couponAmt > 0 || origin > price ? ["需领券"] : [];
            const tags = [];
            if (String(it?.user_type) === "1") tags.push("天猫");
            const taoId = String(it?.tao_id || "").trim();
            const link = String(it?.item_url || "").trim()
              || (taoId ? `https://uland.taobao.com/item/edetail?id=${encodeURIComponent(taoId)}` : "");
            out.push({
              platform: "taobao",
              title,
              brand,
              shop,
              price,
              origin_price: origin,
              currency: "CNY",
              caveats,
              sales: String(it?.volume || it?.sellCount || "").trim(),
              comments: toNonNegInt(it?.commentCount),
              good_rate: "",
              rating: String(it?.shop_dsr || "").trim(),
              tags,
              link,
              resolved_query: isEncryptedTaobaoId(taoId) ? taoId : "",
              _rel: scoreKeywordModifierMatch(keyword, title),
            });
          }
          return out;
        };
        let items = [];
        for (let i = 0; i < relaxedQueries.length; i += 1) {
          const qStr = relaxedQueries[i];
          let rawList;
          try {
            rawList = await fetchTbRaw(qStr);
          } catch (firstErr) {
            if (i === 0) {
              await new Promise((r) => setTimeout(r, 350));
              rawList = await fetchTbRaw(qStr).catch(() => { throw firstErr; });
            } else {
              rawList = [];
            }
          }
          items = parseTbCandidates(rawList);
          if (items.length > 0) break;
        }
        items.sort((a, b) => (b._rel - a._rel) || ((b.tags.includes("天猫") ? 1 : 0) - (a.tags.includes("天猫") ? 1 : 0)) || (Number(b.sales || 0) - Number(a.sales || 0)));
        platforms.taobao = items.slice(0, limit).map(({ _rel, ...rest }) => rest);
        readiness.taobao = { ok: true, error: "", checked_at: Date.now() };
      })().catch((e) => {
        platforms.taobao = [];
        errors.taobao = String(e?.message || e).slice(0, 120);
      }));
    }

    // 2. 京东（折淘客京东联盟 HTTPS :10001；按 30 天销量倒序避免默认页被拍拍二手刷屏，并按 spuid 去重）
    if (wantedSet.has("jd") && env.ZTK_APPKEY && (env.ZTK_JD_UNION_ID || env.JD_UNION_ID)) {
      tasks.push((async () => {
        // 与淘宝微错峰，避免同毫秒同 appkey 命中折淘客瞬时流控
        if (wantedSet.has("taobao")) await new Promise((r) => setTimeout(r, 150));
        const jdBase = (env.ZTK_JD_URL || DEFAULT_ZTK_JD_URL).trim();
        const unionId = (env.ZTK_JD_UNION_ID || env.JD_UNION_ID || "").trim();
        const fetchJdList = async (qStr, extra) => {
          const params = new URLSearchParams({
            appkey: env.ZTK_APPKEY.trim(),
            unionId,
            keyword: qStr,
            pageIndex: "1",
            pageSize: "20",
            ...extra,
          });
          const resp = await fetchImpl(`${jdBase}?${params.toString()}`, {
            headers: { "User-Agent": "PriceRadar-Gateway/1.0" },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const raw = await resp.json();
          if (raw?.status !== undefined && Number(raw.status) !== 200 && !raw?.jd_union_open_goods_query_responce && !raw?.jd_union_open_goods_query_response) {
            throw new Error(String(raw?.content || raw?.msg || `status ${raw.status}`));
          }
          const respBox = raw?.jd_union_open_goods_query_responce || raw?.jd_union_open_goods_query_response || raw;
          const wrapped = respBox?.queryResult ?? respBox?.result;
          const inner = typeof wrapped === "string" ? JSON.parse(wrapped) : (wrapped && typeof wrapped === "object" ? wrapped : raw);
          if (inner?.code !== undefined && Number(inner.code) !== 200 && Number(inner.code) !== 0) {
            throw new Error(String(inner?.message || inner?.msg || `code ${inner.code}`));
          }
          return extractJdList(inner);
        };
        const parseJdCandidates = (rawList) => {
          const out = [];
          const seenSpu = new Set();
          for (const it of rawList) {
            const title = String(it?.skuName || "").trim();
            const rawShop = String(it?.shopInfo?.shopName || "").trim();
            const rawBrand = String(it?.brandName || "").trim();
            const brand = rawBrand && rawBrand !== "未知" && rawBrand !== "-1" ? rawBrand : "";
            if (!keyword.includes("二手") && String(it?.categoryInfo?.cid1Name || "").includes("二手")) continue;
            if (!isSearchCandidateAcceptable(keyword, title, rawShop, brand)) continue;
            let payload;
            try {
              payload = buildJdPricePayload(it, String(it?.itemId || ""), { track_mode: "exact_item", match_source: "jd_search" });
            } catch {
              continue;
            }
            const dedupKey = it?.spuid ? `spu:${it.spuid}` : `${payload.shop}:${payload.actual_price}:${payload.title.slice(0, 14)}`;
            if (seenSpu.has(dedupKey)) continue;
            seenSpu.add(dedupKey);
            const goodShare = Number(it?.goodCommentsShare);
            const tags = it?.owner === "g" ? ["京东自营"] : [];
            out.push({
              platform: "jd",
              title: payload.title,
              brand,
              shop: payload.shop,
              price: payload.actual_price,
              origin_price: payload.origin_price,
              currency: "CNY",
              caveats: payload.caveats,
              sales: it?.inOrderCount30Days ? `30天销${it.inOrderCount30Days}` : "",
              comments: toNonNegInt(it?.comments),
              good_rate: Number.isFinite(goodShare) && goodShare > 0 ? `${goodShare}%` : "",
              rating: String(it?.shopInfo?.shopLevel || "").trim(),
              tags,
              link: payload.link,
              resolved_query: payload.resolved_query,
              _rel: scoreKeywordModifierMatch(keyword, payload.title),
            });
          }
          return out;
        };
        let items = [];
        for (let i = 0; i < relaxedQueries.length; i += 1) {
          const jq = relaxedQueries[i];
          let rawList;
          try {
            rawList = await fetchJdList(jq, { sortName: "inOrderCount30Days", sort: "desc" });
          } catch (firstErr) {
            if (i === 0) {
              await new Promise((r) => setTimeout(r, 350));
              rawList = await fetchJdList(jq, { sortName: "inOrderCount30Days", sort: "desc" }).catch(() => { throw firstErr; });
            } else {
              rawList = [];
            }
          }
          items = parseJdCandidates(rawList);
          if (items.length > 0) break;
        }
        if (items.length === 0) {
          const fallbackQ = relaxedQueries[relaxedQueries.length - 1];
          items = parseJdCandidates(await fetchJdList(fallbackQ, {}).catch(() => []));
        }
        items.sort((a, b) => (b._rel - a._rel) || ((b.tags.includes("京东自营") ? 1 : 0) - (a.tags.includes("京东自营") ? 1 : 0)) || (b.comments - a.comments));
        platforms.jd = items.slice(0, limit).map(({ _rel, ...rest }) => rest);
        readiness.jd = { ok: true, error: "", checked_at: Date.now() };
      })().catch((e) => {
        platforms.jd = [];
        errors.jd = String(e?.message || e).slice(0, 120);
      }));
    }

    // 3. 拼多多（官方多多进宝 OpenAPI；支持软词放松、瞬时重试与相关度排序）
    if (wantedSet.has("pdd") && env.PDD_CLIENT_ID && env.PDD_CLIENT_SECRET && env.PDD_PID) {
      tasks.push((async () => {
        const pddUrl = (env.PDD_API_URL || DEFAULT_PDD_API_URL).trim();
        const fetchPddRaw = async (qStr) => {
          const params = {
            type: "pdd.ddk.goods.search",
            client_id: env.PDD_CLIENT_ID.trim(),
            timestamp: String(Math.floor(Date.now() / 1000)),
            data_type: "JSON",
            pid: env.PDD_PID.trim(),
            keyword: qStr,
            page: "1",
            page_size: "12",
          };
          params.sign = signPddParams(params, env.PDD_CLIENT_SECRET.trim());
          const resp = await fetchImpl(pddUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8", "User-Agent": "PriceRadar-Gateway/1.0" },
            body: new URLSearchParams(params).toString(),
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const raw = await resp.json();
          if (raw?.error_response) {
            throw new Error(String(raw.error_response.sub_msg || raw.error_response.error_msg || "PDD error"));
          }
          return Array.isArray(raw?.goods_search_response?.goods_list) ? raw.goods_search_response.goods_list : [];
        };
        const parsePddCandidates = (rawList) => {
          const out = [];
          for (const it of rawList) {
            const title = String(it?.goods_name || "").trim();
            const mall = String(it?.mall_name || "").trim();
            const brand = String(it?.brand_name || "").trim();
            if (!isSearchCandidateAcceptable(keyword, title, mall, brand)) continue;
            let payload;
            try {
              payload = buildPddPricePayload(it, "", { track_mode: "exact_item", match_source: "pdd_search" });
            } catch {
              continue;
            }
            const uTags = Array.isArray(it?.unified_tags) ? it.unified_tags.map(String) : [];
            const hlTags = uTags.filter((t) => /百亿补贴|畅销榜|好评榜|正品险|假一赔十/.test(t)).slice(0, 2);
            const ratingParts = [it?.desc_txt && `描述${it.desc_txt}`, it?.serv_txt && `服务${it.serv_txt}`].filter(Boolean);
            out.push({
              platform: "pdd",
              title: payload.title,
              brand,
              shop: payload.shop,
              price: payload.actual_price,
              origin_price: payload.origin_price,
              currency: "CNY",
              caveats: payload.caveats,
              sales: String(it?.sales_tip || "").trim(),
              comments: 0,
              good_rate: "",
              rating: ratingParts.join("/"),
              tags: hlTags,
              link: payload.link,
              resolved_query: payload.resolved_query,
              _rel: scoreKeywordModifierMatch(keyword, payload.title),
            });
          }
          return out;
        };
        let items = [];
        for (let i = 0; i < relaxedQueries.length; i += 1) {
          const pq = relaxedQueries[i];
          let rawList;
          try {
            rawList = await fetchPddRaw(pq);
          } catch (firstErr) {
            if (i === 0) {
              await new Promise((r) => setTimeout(r, 350));
              rawList = await fetchPddRaw(pq).catch(() => { throw firstErr; });
            } else {
              rawList = [];
            }
          }
          items = parsePddCandidates(rawList);
          if (items.length > 0) break;
        }
        items.sort((a, b) => (b._rel - a._rel) || ((b.caveats.includes("百亿补贴") ? 1 : 0) - (a.caveats.includes("百亿补贴") ? 1 : 0)));
        platforms.pdd = items.slice(0, limit).map(({ _rel, ...rest }) => rest);
        readiness.pdd = { ok: true, error: "", checked_at: Date.now() };
      })().catch((e) => {
        platforms.pdd = [];
        errors.pdd = String(e?.message || e).slice(0, 120);
      }));
    }

    // 4. 全网近期好价（什么值得买；首词搜空时尝试一次软词放松）
    if (wantedSet.has("smzdm")) {
      tasks.push((async () => {
        const parseSmzdmCandidates = (dealsList) => {
          const nowSec = Math.floor(Date.now() / 1000);
          const out = [];
          for (const d of dealsList) {
            if (d.published_at > 0 && nowSec - d.published_at > 14 * 86400) continue;
            if (d.unworthy >= 5 && d.unworthy > d.worthy * 2) continue;
            const rawTitle = d.raw_title || d.title || "";
            if (!isSearchCandidateAcceptable(keyword, rawTitle, d.mall || "")) continue;
            if (!d.price || d.price <= 0) continue;
            const totalVotes = (d.worthy || 0) + (d.unworthy || 0);
            out.push({
              platform: "smzdm",
              title: rawTitle,
              brand: "",
              shop: d.mall || "",
              price: d.price,
              origin_price: d.price,
              currency: d.currency || "CNY",
              caveats: Array.isArray(d.caveats) ? d.caveats : [],
              sales: "",
              comments: toNonNegInt(d.comments),
              good_rate: totalVotes > 0 ? `值${Math.round((d.worthy / totalVotes) * 100)}%` : "",
              rating: "",
              tags: d.mall ? [d.mall] : [],
              link: d.link || "",
              resolved_query: "",
            });
          }
          return out;
        };
        const fetched = await fetchDeals(relaxedQueries[0]);
        if (!fetched.ok) throw new Error("SMZDM fetch failed");
        let items = parseSmzdmCandidates(fetched.deals);
        if (items.length === 0 && relaxedQueries.length > 1) {
          const fetchedAlt = await fetchDeals(relaxedQueries[1]);
          if (fetchedAlt.ok) items = parseSmzdmCandidates(fetchedAlt.deals);
        }
        platforms.smzdm = items.slice(0, limit);
      })().catch((e) => {
        platforms.smzdm = [];
        errors.smzdm = String(e?.message || e).slice(0, 120);
      }));
    }

    await Promise.allSettled(tasks);
    return { platforms, errors };
  }

  async function handle({ method = "GET", url = "/", headers = {}, remoteIp = "127.0.0.1", bodyText = "" }) {
    const parsedUrl = new URL(url, "http://localhost");
    const pathname = parsedUrl.pathname;

    if (method === "OPTIONS") {
      return {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": corsOrigin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pradar-Client",
        },
        body: "",
      };
    }

    if (pathname === "/health" || pathname === "/v1/health") {
      const ztkTaobao = Boolean(env.ZTK_APPKEY && env.ZTK_SID && env.ZTK_PID);
      const ztkJdHasKey = Boolean(env.ZTK_APPKEY);
      const ztkJdHasUnionId = Boolean((env.ZTK_JD_UNION_ID || env.JD_UNION_ID || "").trim());
      const ztkJdReady = ztkJdHasKey && ztkJdHasUnionId && readiness.jd.ok !== false;
      const pddOfficial = Boolean(env.PDD_CLIENT_ID && env.PDD_CLIENT_SECRET && env.PDD_PID);
      const pdd = (pddOfficial && readiness.pdd.ok !== false) || Boolean(env.UPSTREAM_URL_PDD || env.UPSTREAM_URL);
      const douyin = Boolean(env.UPSTREAM_URL_DOUYIN || env.UPSTREAM_URL);
      const jdHint = ztkJdHasKey && !ztkJdHasUnionId
        ? "未配置 ZTK_JD_UNION_ID（折淘客京东接口要求 unionId）"
        : readiness.jd.error;
      return jsonOut(200, {
        ok: true,
        version: VERSION,
        min_client_version: "1.0",
        upstream_configured: ztkTaobao || ztkJdHasKey || pddOfficial || pdd || douyin,
        zhetaoke: { taobao: ztkTaobao, jd: ztkJdHasKey, jd_union_id_configured: ztkJdHasUnionId },
        providers: {
          taobao: ztkTaobao || Boolean(env.UPSTREAM_URL_TAOBAO),
          jd: ztkJdReady || Boolean(env.UPSTREAM_URL_JD),
          pdd,
          douyin,
        },
        readiness: {
          taobao: { configured: ztkTaobao, ok: ztkTaobao ? readiness.taobao.ok : false, error: readiness.taobao.error },
          jd: {
            configured: ztkJdHasKey,
            union_id_configured: ztkJdHasUnionId,
            ok: ztkJdHasKey ? (ztkJdHasUnionId ? readiness.jd.ok : false) : false,
            error: jdHint,
          },
          pdd: { configured: pddOfficial, ok: pddOfficial ? readiness.pdd.ok : false, error: readiness.pdd.error },
          smzdm: { configured: Boolean((env.SMZDM_API_URL || DEFAULT_SMZDM_API).trim()), ...readiness.smzdm },
          breakers: breaker.snapshot(),
        },
        deals: {
          smzdm: Boolean((env.SMZDM_API_URL || DEFAULT_SMZDM_API).trim()),
          ztk_deals: Boolean(env.ZTK_APPKEY && String(env.ENABLE_ZTK_DEALS || "").toLowerCase() === "true"),
          rss_fallback: (env.FEED_UPSTREAMS !== undefined ? env.FEED_UPSTREAMS.trim().length > 0 : DEFAULT_FEED_UPSTREAMS.length > 0),
        },
        cache_entries: cache.size,
      });
    }

    const normHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      normHeaders[k.toLowerCase()] = Array.isArray(v) ? v[0] : String(v || "");
    }

    if (env.GATEWAY_TOKEN) {
      if (normHeaders.authorization !== `Bearer ${env.GATEWAY_TOKEN}`) {
        return jsonOut(401, { code: 401, error: "Unauthorized" });
      }
    }

    // 默认不信任客户端直传代理头（防止伪造 X-Real-IP 绕过限流），仅在反向代理后显式设 TRUST_PROXY=true
    const trustProxy = String(env.TRUST_PROXY ?? "false").toLowerCase() === "true";
    const xffParts = (normHeaders["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    const fwdIp = trustProxy ? (normHeaders["x-real-ip"] || xffParts[xffParts.length - 1] || "").trim() : "";
    const clientIp = fwdIp || remoteIp || "anon";
    const clientId = (normHeaders["x-pradar-client"] || "").trim().slice(0, 64);
    const ipLimit = Number(env.RATE_LIMIT_PER_MIN ?? DEFAULT_IP_RATE_LIMIT);
    const idLimit = Number(env.CLIENT_RATE_LIMIT_PER_MIN ?? DEFAULT_CLIENT_RATE_LIMIT);

    if (!limiter.allow(`ip:${clientIp}`, ipLimit)) {
      return jsonOut(429, { code: 429, error: "Too Many Requests (IP)" });
    }
    if (clientId && !limiter.allow(`cid:${clientId}`, idLimit)) {
      return jsonOut(429, { code: 429, error: "Too Many Requests (Client)" });
    }

    if (pathname === "/v1/deals" || pathname === "/feed") {
      const keyword = (parsedUrl.searchParams.get("keyword") || "").trim();
      if (!keyword) return jsonOut(400, { code: 400, error: "Missing keyword parameter" });
      if (keyword.length > MAX_KEYWORD_LEN) return jsonOut(400, { code: 400, error: "Keyword too long" });
      const wantXml = pathname === "/feed" && parsedUrl.searchParams.get("format") !== "json";
      const dealsTtl = Number(env.DEALS_CACHE_TTL_SEC || env.FEED_CACHE_TTL_SEC || DEFAULT_DEALS_TTL_SEC);
      const cacheKey = `deals:${keyword.toLowerCase()}`;
      let deals = cache.get(cacheKey);
      let cached = true;
      if (deals === null) {
        cached = false;
        const fetched = await fetchDeals(keyword);
        if (!fetched.ok) {
          return jsonOut(502, { code: 502, error: "All deal sources failed" });
        }
        deals = fetched.deals;
        cache.set(cacheKey, deals, deals.length > 0 ? dealsTtl : Math.min(dealsTtl, 300));
      }
      if (wantXml) {
        return {
          status: 200,
          headers: {
            "Content-Type": "application/xml; charset=utf-8",
            "Cache-Control": `public, max-age=${dealsTtl}`,
            "Access-Control-Allow-Origin": corsOrigin,
          },
          body: dealsToRss(keyword, deals),
        };
      }
      return jsonOut(
        200,
        { code: 0, keyword, cached, count: deals.length, data: deals },
        { "Cache-Control": `public, max-age=${dealsTtl}` }
      );
    }

    if (pathname === "/v1/search" || pathname === "/search") {
      const keyword = (parsedUrl.searchParams.get("keyword") || parsedUrl.searchParams.get("q") || "").trim();
      if (!keyword) return jsonOut(400, { code: 400, error: "Missing keyword parameter" });
      if (keyword.length > MAX_KEYWORD_LEN) return jsonOut(400, { code: 400, error: "Keyword too long" });
      const rawLimit = Number(parsedUrl.searchParams.get("limit") || "3");
      const limit = Math.max(1, Math.min(5, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 3));
      const rawPlats = (parsedUrl.searchParams.get("platforms") || "taobao,jd,pdd,smzdm").toLowerCase();
      const wanted = rawPlats.split(",").map((s) => s.trim()).filter((s) => ["taobao", "jd", "pdd", "smzdm"].includes(s));
      const wantedSet = new Set(wanted.length ? wanted : ["taobao", "jd", "pdd", "smzdm"]);
      const platsKey = [...wantedSet].sort().join(",");
      const searchTtl = Number(env.DEALS_CACHE_TTL_SEC || DEFAULT_DEALS_TTL_SEC);
      const cacheKey = `search:${keyword.toLowerCase()}:${limit}:${platsKey}`;
      let result = cache.get(cacheKey);
      let cached = true;
      if (result === null) {
        cached = false;
        result = await searchPlatforms(keyword, limit, wantedSet);
        const total = Object.values(result.platforms).reduce((acc, arr) => acc + (arr?.length || 0), 0);
        const hasErrors = Object.keys(result.errors || {}).length > 0;
        // 含上游报错的残缺结果绝不缓存，避免单次超时/抖动锁死 15 分钟
        if (!hasErrors) {
          cache.set(cacheKey, result, total > 0 ? searchTtl : Math.min(searchTtl, 120));
        }
      }
      const total = Object.values(result.platforms || {}).reduce((acc, arr) => acc + (arr?.length || 0), 0);
      const hasErrors = Object.keys(result.errors || {}).length > 0;
      return jsonOut(
        200,
        { code: 0, keyword, cached, platforms: result.platforms, errors: result.errors },
        { "Cache-Control": hasErrors || total === 0 ? "no-store" : `public, max-age=${searchTtl}` }
      );
    }

    if (pathname !== "/v1/price" && pathname !== "/price") {
      return jsonOut(404, { code: 404, error: "Not Found. Use /v1/price, /v1/search, /v1/deals, or /v1/health" });
    }

    let query = (parsedUrl.searchParams.get("query") || "").trim();
    let platform = (parsedUrl.searchParams.get("platform") || "generic").trim().toLowerCase();
    let titleHint = (parsedUrl.searchParams.get("title") || "").trim();
    if (method === "POST" && bodyText) {
      try {
        const parsedBody = JSON.parse(bodyText);
        if (!query && parsedBody.query) query = String(parsedBody.query).trim();
        if (parsedBody.platform) platform = String(parsedBody.platform).trim().toLowerCase();
        if (!titleHint && parsedBody.title) titleHint = String(parsedBody.title).trim();
      } catch {
        return jsonOut(400, { code: 400, error: "Invalid JSON body" });
      }
    }
    if (!query) return jsonOut(400, { code: 400, error: "Missing query parameter" });
    if (query.length > MAX_QUERY_LEN) return jsonOut(400, { code: 400, error: "Query too long" });
    if (titleHint.length > MAX_TITLE_LEN) titleHint = titleHint.slice(0, MAX_TITLE_LEN);

    const priceTtl = Number(env.CACHE_TTL_SEC || DEFAULT_PRICE_TTL_SEC);
    const isPlainNumericTb = platform === "taobao" && /^https?:\/\/(?:item\.taobao|detail\.tmall)\.com\/item\.htm\?id=\d+$/i.test(query);
    const isPlainNumericJd = platform === "jd" && Boolean(extractJdSkuId(query)) && !extractJdItemId(query);
    const isPlainPdd = platform === "pdd" && !extractPddGoodsSign(query);
    const itemKey = isEncryptedTaobaoId(query) && platform === "taobao"
      ? taobaoStableKey(query)
      : extractItemKey(platform, query);
    const primaryCacheKey = (isPlainNumericTb || isPlainNumericJd || isPlainPdd) && titleHint
      ? `price:${platform}_title:${itemKey || query.slice(0, 48)}:${normalizeTitleForMatch(titleHint).slice(0, 32)}`
      : (itemKey ? `price:${itemKey}` : `price:raw:${platform}:${query}`);
    const hit = cache.get(primaryCacheKey);
    if (hit) {
      return jsonOut(200, { code: 0, data: { ...hit, cached: true } }, { "Cache-Control": `public, max-age=${priceTtl}` });
    }

    try {
      let data = null;
      if (platform === "taobao" && env.ZTK_APPKEY && env.ZTK_SID && env.ZTK_PID) {
        data = await fetchZhetaokeTaobao(query, titleHint, env, fetchImpl);
        readiness.taobao = { ok: true, error: "", checked_at: Date.now() };
      } else if (platform === "jd" && env.ZTK_APPKEY) {
        data = await fetchZhetaokeJd(query, titleHint, env, fetchImpl, cache, readiness);
      } else if (platform === "pdd" && env.PDD_CLIENT_ID && env.PDD_CLIENT_SECRET && env.PDD_PID) {
        data = await fetchOfficialPdd(query, titleHint, env, fetchImpl, cache, readiness);
      } else {
        const { url: upTpl, key: upKey } = resolveUpstream(env, platform);
        if (!upTpl) {
          return jsonOut(503, {
            code: 503,
            exact: false,
            error: `platform_upstream_unconfigured:${platform}`,
          });
        }
        const upstreamUrl = upTpl
          .replace("{query}", encodeURIComponent(query))
          .replace("{platform}", encodeURIComponent(platform))
          .replace("{key}", encodeURIComponent(upKey));
        const upResp = await fetchImpl(upstreamUrl, {
          headers: {
            "User-Agent": "PriceRadar-Gateway/1.0",
            ...(upKey && !upTpl.includes("{key}") ? { Authorization: `Bearer ${upKey}` } : {}),
          },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (!upResp.ok) {
          return jsonOut(502, { code: upResp.status, exact: false, error: `Upstream HTTP ${upResp.status}` });
        }
        const raw = await upResp.json();
        const price = pickPrice(raw, GENERIC_PRICE_KEYS);
        if (!price) {
          return jsonOut(422, { code: 422, exact: false, error: "No valid price in upstream response" });
        }
        const stockInfo = pickStock(raw);
        data = makePricePayload({
          item_key: itemKey,
          platform,
          track_mode: "exact_item",
          actual_price: price,
          origin_price: price,
          currency: "CNY",
          stock: stockInfo.stock,
          supports_stock: stockInfo.supports_stock,
          title: pickTitle(raw),
          link: pickLink(raw, /^https?:\/\//i.test(query) ? query : ""),
          caveats: [],
        });
      }

      cache.set(primaryCacheKey, data, priceTtl);
      if (data.item_key && `price:${data.item_key}` !== primaryCacheKey) {
        cache.set(`price:${data.item_key}`, data, priceTtl);
      }
      return jsonOut(200, { code: 0, data }, { "Cache-Control": `public, max-age=${priceTtl}` });
    } catch (err) {
      const status = err?.statusCode || 500;
      if (platform === "taobao" && status >= 500) {
        readiness.taobao = { ok: false, error: String(err?.message || err).slice(0, 120), checked_at: Date.now() };
      }
      return jsonOut(status, {
        code: status,
        exact: err?.exact ?? false,
        error: err?.message || String(err),
      });
    }
  }

  return { handle, cache, limiter, breaker };
}

function readBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function loadDotEnvIfPresent(env) {
  const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env");
  if (!fs.existsSync(envPath)) return env;
  const merged = { ...env };
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(k in merged) || merged[k] === "") merged[k] = v;
  }
  return merged;
}

export function startServer(env = process.env) {
  const resolvedEnv = loadDotEnvIfPresent(env);
  const gateway = createGateway(resolvedEnv);
  const port = Number(resolvedEnv.PORT || 9000);
  const host = resolvedEnv.HOST || "0.0.0.0";
  const server = http.createServer(async (req, res) => {
    try {
      const bodyText = req.method === "POST" ? await readBody(req) : "";
      const out = await gateway.handle({
        method: req.method,
        url: req.url || "/",
        headers: req.headers,
        remoteIp: req.socket?.remoteAddress || "",
        bodyText,
      });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: 500, error: err?.message || "Internal Server Error" }));
    }
  });
  server.listen(port, host, () => {
    console.log(`[price-radar-gateway ${VERSION}] listening on http://${host}:${port}`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}

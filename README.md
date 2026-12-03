# 小豆 · 电商追踪者（Xiaodou Price Tracker v1.0）

复制本仓库链接让小豆（或任意支持 `SKILL.md` 的 AI 助手）安装即可使用——**客户端 100% Python 3 标准库零依赖，支持小豆 Linux 云电脑、Windows 与 macOS，普通用户免配 API Key、免碰命令行、手机电脑全兼容**。

## 核心能力（面向无技术基础用户）
- **模糊先问、明确全平台分栏比价**：需求不清晰时先发 1 轮极简选择题（如卫衣先问厚薄/圆领还是连帽/预算），绝不先吐一堆图卡；需求明确后通过 `search` 一次并发拉回 **淘宝/天猫 + 京东 + 拼多多 + 全网好价**（并可与小豆抖音商城组成全覆盖），按平台分栏清晰展示品牌/店铺、价格与门槛、评论/销量与折叠直达链接，严禁图片占位与宽表格。
- **先查价、再按需盯价**：问“这个现在多少钱 / 贵不贵”只做只读即时比价（`check` / `search`，零磁盘副作用），不强行建监控；明确要等降价再开监控。
- **精准防串款与门槛透明**：规则槽位提取 + 单字母型号后缀互斥（兼容 `iPhone16Pro`、`256G/256GB` 等写法，阻断 `TiPlus7100/7100s`、`Master3s升级版` 蹭词），拦截配件/耗材/二手/拆包/定金/过期单，并明牌标出“单件直购 / 需领券 / 需淘金币 / 需88VIP / 需拍2件 / 含国补”。
- **诚实追踪与外币隔离**：淘宝/京东优先单品查价 + 同款全网好价双轨（淘宝数字链接标题反查标明 `title_matched` 店铺名与起步价提示）；拼多多/抖音/未开通接口自动降级为全网同款好价并如实告知；外币站点（如 Steam 美元）按原币种独立比价，不与人民币好价混比。
- **稳健告警状态机**：涨价反弹绝不误报降价，冷却期命中不吞单，到期或已买商品随时可重新盯同名款，支持口头校准到手基准价（“我现在看到 229，再降 10% 叫我”）。
- **一键自检**：用户问“怎么没提醒了”时，后台自动执行 `doctor` 排查网关状态、上游就绪度与失效渠道并用人话反馈。

---

## 自建国内公共网关（3 分钟上线，零第三方依赖）

`gateway/server.mjs` 采用 **Node.js 18+ 原生标准库（零 `npm install`）**，可直接部署到 **阿里云函数计算 FC、腾讯云 SCF Web 函数、火山引擎 veFaaS、Docker 或任意轻量云服务器**：

- **淘宝 / 天猫**：原生适配折淘客高佣转链（HTTPS `:10001`），数字链接标题反查带完整规格/噪音核验
- **京东**：原生适配京东联盟 HTTPS `:10001` 动态 `itemId + sceneId=1` 查价（手动逐跳 SSRF 域名白名单安全展开短链 + 过滤过期券 + 数字链接严格标题核验）
- **拼多多**：原生直连拼多多开放平台多多进宝 API（`node:crypto` MD5 签名，通过 `zs.unit.url.gen` + `goods.detail` 实现原链接精准单品查价，过滤过期券并标注百亿补贴/拼团价）
- **抖音**：预留 `UPSTREAM_URL_DOUYIN` 插件位；未配置时诚实返回 `503`，客户端自动降级为全网同款好价
- **全网好价 `/v1/deals`**：强制 `type=good_price` 直连什么值得买结构化 JSON，入站过滤文章/过期/售罄单，配熔断器保护 RSS 容灾源
- **省额度防刷**：按归一化 `platform:item_id` 内存 LRU 缓存 + IP & 匿名 `X-Pradar-Client` 双维限流（反代如 Caddy/Nginx 后部署时开启 `TRUST_PROXY=true`）

### 方式 A：轻量云服务器 / 本机直接启动
```bash
cd gateway
cp .env.example .env   # 填入 ZTK_APPKEY / ZTK_SID / ZTK_PID（京东另需 ZTK_JD_UNION_ID）
set -a && source .env && set +a
node server.mjs
```

### 方式 B：Docker / Serverless（阿里云 FC · 腾讯云 SCF · 火山 veFaaS）
直接用 [gateway/Dockerfile](gateway/Dockerfile) 构建镜像（监听 `PORT=9000`），在云平台环境变量中配置：
```text
ZTK_APPKEY=<折淘客 appkey>
ZTK_SID=<折淘客淘宝授权 ID>         # 与 ZTK_PID 配齐后开启淘宝查价
ZTK_PID=<淘宝联盟 mm_xxx_xxx_xxx>
ZTK_JD_UNION_ID=<京东联盟 ID>       # 可选；配齐并授权后开启京东单品查价
PDD_CLIENT_ID=<多多进宝 client_id>   # 可选；与下方两项配齐后开启拼多多官方直连
PDD_CLIENT_SECRET=<多多进宝 secret>
PDD_PID=<多多进宝推广位 pid>
TRUST_PROXY=true                    # 位于 Caddy/Nginx 等可信反代后时开启
```

### 上线后 2 步完成全员免配置分发
1. 访问 `https://<你的域名>/v1/health`，确认 `"ok": true` 且各上游 `readiness` 状态正常。
2. 打开 [bin/pradar](bin/pradar) 第 **45** 行，填入你的网关域名后推送仓库：
   ```python
   DEFAULT_GATEWAY_BASE = "https://<你的域名>"
   ```
   本地联调时也可临时绑定：
   ```bash
   python3 bin/pradar config --gateway "https://<你的域名>"
   python3 bin/pradar doctor
   ```

---

## 仓库结构
```text
.
├── SKILL.md               # 小豆对话与小白交互规范（确认卡 / 3行推送 / 防串款拆词）
├── bin/pradar             # 100% Python 3.9+ 标准库跨平台盯价引擎（SQLite WAL + 租约锁）
├── gateway/               # 国内公共查价与好价聚合网关（零依赖 Node.js 18+）
│   ├── server.mjs
│   ├── Dockerfile
│   └── .env.example
├── tests/                 # 离线自动化单测与真实抓包黄金评测集（Python unittest + Node test）
├── install.sh             # 可选：仅用于裸 Linux 服务器配置 cron（小豆云电脑使用原生定时任务）
└── README.md
```

## 运行离线自动化测试
```bash
python3 -B -m unittest discover -s tests -v
node --test tests/gateway.test.mjs
```

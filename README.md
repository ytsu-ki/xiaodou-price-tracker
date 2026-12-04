# 小豆 · 电商追踪者

小豆 · 电商追踪者是一个跨平台选品、比价与降价监控技能包，适用于小豆和其他支持 `SKILL.md` 的 AI 助手。客户端脚本 `bin/pradar` 仅依赖 Python 3.9 及以上标准库，公共网关 `gateway/server.mjs` 仅依赖 Node.js 18 及以上标准库，可在 Linux、macOS 与 Windows 上直接运行，无需安装第三方包。

项目覆盖淘宝、天猫、京东、拼多多与什么值得买全网好价。在小豆环境中，结果会与内置抖音商城并列输出，组成主流电商比价视图。

## 安装与使用

将下方提示词发给小豆即可安装。普通用户无需申请 API Key，也无需操作命令行。

```text
帮我安装这个 GitHub 技能：https://github.com/ytsu-ki/xiaodou-price-tracker
这是纯 Python 3 标准库技能，无需安装依赖，也无需配置 API Key。安装后静默运行一次自检，告诉我是否可用即可。
```

日常直接用自然语言对话，小豆会在后台调用对应子命令：

| 你说的话 | 实际执行行为 |
| :--- | :--- |
| 我想买件灰色卫衣 | 需求缺少厚薄、款式或预算等条件时，先发 1 轮 3 项选择题，确认后再跨平台搜品，不提前吐图卡。 |
| 索尼 WH-1000XM5 现在各平台多少钱 | 调用只读 `search`，并发拉取淘宝、京东、拼多多与全网好价，每平台默认精选 1 款，不建立监控。 |
| 粘贴淘宝、京东或拼多多商品分享文案并问贵不贵 | 调用只读 `check`，查询单品现价并附带同款全网参考价，不写入本地磁盘。 |
| 粘贴商品链接并说"低于 250 叫我" | 调用 `quick` 建立盯价，返回 4 行确认卡，并由小豆开启 30 至 60 分钟一次的静默巡检。 |
| 我现在看到到手只要 229 | 调用 `calibrate` 重置基准价与冷却期，后续跌幅按 229 计算。 |
| 已买，不用盯了 | 调用 `close` 关闭该商品监控，后续重新盯同名款不受旧记录阻塞。 |
| 怎么一直没提醒 | 调用 `doctor` 检查网关连通性、各上游就绪状态与连续失败渠道。 |

## 核心机制

### 手机端分栏报告与排版规范

`SKILL.md` 约束了小豆的对话节奏与输出版式。遇到模糊购物需求时，小豆会先问清关键条件，再发起搜品。需求明确后，报告顶部先给 1 句结论，下方按平台分栏，每个平台默认只保留 1 款代表。长商品标题会压缩到 14 字以内，价格放在首行末尾，所有链接折叠为短文案。报告禁止输出图片卡片、宽表格以及结尾大段重复总结。

### 规格过滤与来源核验

过滤逻辑在客户端与网关两端同步生效，用于排除常见比价噪音：

- 提取容量、尺码、型号与版本槽位，阻止单字母后缀错配，如 `TiPlus7100` 与 `TiPlus7100s`、`iPhone 16` 与 `16e`，同时兼容 `iPhone16Pro` 与 `256G/256GB` 等写法。
- 剥离标题中的新品蹭旧款后缀，如 `Master3s升级版`，并拦截多容量堆砌混标标题，如前缀含 `1T 2T 4TB` 但末尾实际 SKU 为 `1TB`。
- 屏蔽配件、上下文耗材、二手、95 成新、拆包、拆机件、租机、定金与过期售罄单，同时保留"全新未拆封"等正常表述。
- 全网好价默认只采用 14 天内的有效记录，超时记录在 `check` 中降级标注为历史参考价。外币页面，如 Steam 美元商品，保留原币种，不与人民币好价混算。
- 识别并展示购买前提，包括需领券、需淘金币、需 88VIP、需拍多件、含国补、百亿补贴与拼团价。

### 盯价状态机与数据溯源

本地监控状态存于 SQLite WAL 数据库，巡检过程通过租约锁避免并发冲突。状态机支持目标价、跌幅百分比、历史新低与补货规则。价格反弹不会重复触发降价告警，冷却期内命中的低价会在冷却结束后补发，不会因提前写入历史价而吞单。淘宝与京东数字链接经标题与规格核验匹配后，原始用户链接保留在 `channels.target`，派生加密 ID 单独存于 `channels.resolved_query`，并标记为 `title_matched`，同时展示店铺名与多规格起步价提示。

## 自建网关

`bin/pradar` 默认连接作者维护的公开网关 `https://radar.ytsuki.com`。如需独立部署或面向多人分发，可将 `gateway/server.mjs` 部署到轻量云服务器、Docker 容器或阿里云 FC、腾讯云 SCF、火山 veFaaS 等 Serverless 平台。

### 平台接入

| 平台 | 接入方式 | 必需环境变量 | 未配置时的行为 |
| :--- | :--- | :--- | :--- |
| 淘宝与天猫 | 折淘客 HTTPS `:10001` 转链与搜品 | `ZTK_APPKEY`、`ZTK_SID`、`ZTK_PID` | 返回 503，客户端转为全网好价 |
| 京东 | 折淘客京东联盟 HTTPS `:10001`，支持动态 `itemId` 与 `sceneId=1` | `ZTK_APPKEY`、`ZTK_JD_UNION_ID` | 返回 503，客户端转为全网好价 |
| 拼多多 | 拼多多开放平台多多进宝直连，`node:crypto` MD5 签名 | `PDD_CLIENT_ID`、`PDD_CLIENT_SECRET`、`PDD_PID` | 返回 503，客户端转为全网好价 |
| 抖音 | 预留自定义上游接口 | `UPSTREAM_URL_DOUYIN` | 返回 503，客户端转为全网好价 |
| 全网好价 | 什么值得买 `type=good_price` JSON，附带熔断器保护的 RSS 兜底 | 无需配置 | 不可用时返回 502 |

### 接口与默认限流

网关提供 4 组 HTTP 接口：

- `GET /v1/health` 返回各上游就绪状态与熔断器状态。
- `GET /v1/search` 并发返回各平台无图结构化搜品列表。
- `GET` 与 `POST /v1/price` 查询单品价格。
- `GET /v1/deals` 与 `/feed` 返回标准化全网好价。

默认内存 LRU 缓存时长为单品 30 分钟、搜品与好价 15 分钟。默认限流为单 IP 60 次/分钟与单客户端 30 次/分钟。短链展开禁用自动跳转，逐跳校验域名白名单。

### 直接启动

```bash
cd gateway
cp .env.example .env
# 在 .env 中填入对应平台凭证，置于 Caddy 或 Nginx 后时设置 TRUST_PROXY=true
set -a && source .env && set +a
node server.mjs
```

### Docker 部署

使用 [gateway/Dockerfile](gateway/Dockerfile) 构建镜像，容器默认监听 `0.0.0.0:9000`，通过环境变量传入凭证：

```text
ZTK_APPKEY=<折淘客 appkey>
ZTK_SID=<折淘客淘宝授权 ID>
ZTK_PID=<淘宝联盟 mm_xxx_xxx_xxx>
ZTK_JD_UNION_ID=<京东联盟纯数字 unionId>
PDD_CLIENT_ID=<多多进宝 client_id>
PDD_CLIENT_SECRET=<多多进宝 client_secret>
PDD_PID=<多多进宝推广位 pid>
TRUST_PROXY=true
```

### 绑定自有域名

1. 访问 `https://<你的域名>/v1/health`，确认 `"ok": true` 且已配置平台的 `readiness` 状态正常。
2. 修改 [bin/pradar](bin/pradar) 第 45 行的 `DEFAULT_GATEWAY_BASE` 为你的域名后推送仓库：
   ```python
   DEFAULT_GATEWAY_BASE = "https://<你的域名>"
   ```
3. 本地临时联调也可以直接运行绑定命令：
   ```bash
   python3 bin/pradar config --gateway "https://<你的域名>"
   python3 bin/pradar doctor
   ```

## 目录结构

```text
.
├── SKILL.md               # 小豆触发规则、对话流程与手机端排版规范
├── bin/pradar             # Python 3.9+ 标准库跨平台查价与盯价引擎
├── gateway/               # Node.js 18+ 标准库公网网关
│   ├── server.mjs
│   ├── Dockerfile
│   └── .env.example
├── tests/                 # 离线单测与真实抓包评测集
│   ├── test_pradar.py
│   ├── gateway.test.mjs
│   ├── eval_fixtures.py
│   └── fixtures/
├── install.sh             # 裸 Linux 服务器可选 cron 安装脚本
└── README.md
```

## 运行测试

仓库包含 15 项 Node 测试与 14 项 Python 测试，其中涵盖 30 组真实抓包黄金评测集。测试全程离线运行，不消耗线上额度：

```bash
python3 -B -m unittest discover -s tests -v
node --test tests/gateway.test.mjs
```

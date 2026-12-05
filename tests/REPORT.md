# 书签站 v1 验收报告（QA / 安全）

- 报告人：qa-security（QA + 安全/数据负责人）
- 被测对象：`/root/bookmarks/server.js` + `src/**`（arch-backend）、`public/**`（frontend-ui），契约 `SPEC.md` v1
- 测试时间：2026-11-12 06:53–07:37 UTC（最终一轮 07:35–07:36）
- 版本快照（sha256 前 16 位，便于对齐）：见第 8 节
- 运行环境：Node v24.22.2（`node:sqlite` DatabaseSync），Linux，`127.0.0.1`
- 测试方式：`node:test` + `node:assert`，**零依赖**；每条用例独立 `spawn('node', ['server.js'])`
  （`HOST=127.0.0.1`、`PORT=8097`、`DATA_DIR=<mkdtemp 临时目录>`），端口就绪轮询 ≤10s，
  用例结束 `SIGTERM` 后删临时目录；启动前做端口占用预检、就绪后二次确认子进程存活（防止误连到别人的实例）

## 结论摘要

| 指标 | 结果 |
|:--|:--|
| 自动化用例 | **15 / 15 通过**，0 失败、0 跳过（`node --test tests/`，67.3s） |
| SPEC §8.1–8.10 | **10 / 10 覆盖并全部通过** |
| 代码阻断级缺陷 | **0 条** |
| 代码一般级缺陷 | **0 条**（原 G-1「限速可被伪造 XFF 绕过」按 Lead 口径改记为**部署必须配置项 P-1**） |
| 建议项 | 5 条（S-1～S-5，均不阻断） |
| 页面冒烟 | 未登录 6/6 通过；已登录 11/11 通过（全部 200，无 404 资源） |
| 部署侧 | D-1（`aws.391520.xyz` Cloudflare 526 / 无 vhost+证书）：**Lead 正在处理，记为「部署进行中」** |

### 能否上线？

**代码侧：可以上线。** 接口契约、多用户数据隔离（最高优先级项）、导入导出往返、favicon SSRF、XSS、参数校验（400 不 500）、请求体/导入条数上限、Cookie 与会话、登录限速行为均实测通过。
**上线前置动作（不在代码里）**：① P-1 反代必须覆盖 `X-Forwarded-For`；② 若前置 Cloudflare，需启用 real-ip 并按 CF 真实 IP 限速；③ 部署前删除 4 个前端自测文件（S-3）；④ 完成 D-1 的站点/证书配置。
这 4 项做完即可上线；没做 P-1 时接口功能依旧正常，但「登录限速」会被绕过（见 P-1）。

## 1. 如何运行

```bash
cd /root/bookmarks
node --test tests/                     # 约定命令（本机 Node 见下方说明）
node --test 'tests/**/*.test.mjs'      # 等价写法
QA_PORT=8101 node --test tests/        # 需要换端口时（默认 QA 端口 8097）
```

- **QA 端口段 8097 起**（`tests/lib/harness.mjs` 基准 8097，可用 `QA_PORT` 覆盖）：因为 `node --test tests/` 会**并行跑多个测试文件**，固定单一端口必然 `EADDRINUSE`。现在按测试文件把端口分成 12 个独立小段（每段 40 个端口：e2e 8097+、v11 8137+、v12 8177+、其余 hash 兜底），段内自动挑空闲端口、撞车自动换端口重试。8090 是生产服务，夹具直接拒绝在其上起实例；8095 是 frontend-ui 的 mock。
- 本机 Node v24.22.2 的 `node --test <目录>` 不再展开目录（会把 `tests/` 当模块加载报 `Cannot find module`），
  因此 `tests/index.js` 只做入口聚合（`import './e2e.test.mjs'; import './xss-static.test.mjs'`），使约定命令可直接用；该文件不含测试逻辑，不影响用例数。
- 页面冒烟：`node tests/smoke-pages.mjs http://127.0.0.1:8090`（`QA_COOKIE="bm_session=..."` 可检查登录后主页面）。

## 2. 用例表（SPEC §8.1–8.10 全覆盖 + 5 条加固）

| # | 对应 SPEC | 用例 | 结果 |
|:--|:--|:--|:--|
| 01 | §8.1 | 未登录：`/api/bookmarks`、`/api/auth/me`、`/api/stats`、`/api/tags`、`POST /api/bookmarks` → 401 `unauthorized`；`GET /` → 302 `/login` | ✅ PASS |
| 02 | §8.2 **隔离** | A/B 两用户：A 建 3 条；B `GET /api/bookmarks` = `[]`；B 用 A 的 id 做 `PUT`×2 / `DELETE` / `visit` → **全部 404**；A 数据 `deepEqual` 一字未变（title/favorite/clickCount）；B 在 query 塞 `user_id`/`userId` 仍 0 条；B 建书签伪造 `user_id` 仍归属 B | ✅ PASS |
| 03 | §8.3 | 同用户重复 URL → 409；不同用户加同一 URL → 双 201 | ✅ PASS |
| 04 | §8.4 | 列表 `createdAt DESC`；`visit` 后 `clickCount` 1→2、`lastClickedAt` 更新；`/api/tags` 计数正确且降序；收藏持久化；`tags:['A','a','b']` 去重 | ✅ PASS |
| 05 | §8.5 | Chrome 风格 HTML（3 层嵌套、`TAGS=`、`<DD>`、`&amp;`/`&lt;`、`javascript:`、`place:`、重复 URL）→ `imported=3, skipped=3`；实体解码 `Tom & Jerry <文档>`；重复导入 `imported=0, skipped=6` | ✅ PASS |
| 06 | §8.6 | A 导出 HTML → 新用户 C 导入：URL/标题集合相等；A 导出 JSON → 新用户 D 导入：全字段 `deepEqual`；导出带 `Content-Disposition: attachment`；JSON 不含 `user_id`/`pass_hash` | ✅ PASS |
| 07 | §8.7 | `title='<img src=x onerror=alert(1)>'` → 创建/列表均**原样字符串**；HTML 导出为 `&lt;img`；前端仅文本渲染（见第 5 节） | ✅ PASS |
| 08 | §8.8 | `PUT /abc`→400；不存在的数字 id→404；url 2100+→400；`file:`/`javascript:`/`data:`→400；非法 JSON→400；缺 url→400；`DELETE /abc`→400；超长 title 不 500；`example.com` 自动补 `https://`；全程无 5xx | ✅ PASS |
| 09 | §8.9 | favicon 内网 11 种写法全部 404（`127.0.0.1:7888`、`localhost`、`10.0.0.5`、`172.16.3.4`、`192.168.1.1`、`169.254.169.254`、`[::1]`、`0.0.0.0`、`2130706433`、`file://` 等）；`https://github.com/` → 200 `image/x-icon` 6518B，二次请求命中缓存且字节一致 | ✅ PASS |
| 10 | §8.10 | 同 IP 错密码：401 ×10 → 第 11 次 429；等满 60s 窗口后正确密码 → 200（未永久锁死） | ✅ PASS |
| 11 | §5 | `Set-Cookie` 含 `HttpOnly`/`Path=/`/`SameSite=Lax`/`Max-Age=2592000`；`X-Forwarded-Proto: https` 时含 `Secure`；`logout` → 204 且随后 `/api/auth/me` → 401 | ✅ PASS |
| 12 | §5 | 首个注册用户 `isOwner:true`、第二个 `false`；重复用户名 409；密码 <8 / 用户名 <3 → 400；`/api/stats` 中 B 的 `total=0/clicks=0`（不泄漏他人统计） | ✅ PASS |
| 13 | §8.7 | 前端静态审查：`public/**` 无 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval(`/`new Function(`；渲染主文件使用 `textContent` | ✅ PASS |
| 14 | §6（加固） | 21MB 请求体 → 413 `payload_too_large`（109ms，不 500/不断连）；导入 5001 条 → 400 `too_many_items`；恰好 5000 条 → 200 `imported:5000` | ✅ PASS |
| 15 | §6（加固） | 路径穿越 8 种（`/../server.js`、`%2e%2e`、`..%2f`、`/data/app.db`、`/%2e%2e%2f%2e%2e%2fetc/passwd`、`/.env`、`/src/db.js`）全 404 且无内容泄漏；未知 API → 404 `not_found`；`OPTIONS` → 405 | ✅ PASS |

## 3. 关键证据（真实输出）

### 3.1 最终一轮全量（07:35–07:36 UTC，端口 8097）

```
✔ 01 未登录：/api/bookmarks 与 /api/auth/me 返回 401，/ 引导登录 (456.874869ms)
✔ 02【隔离】A 的 3 条书签对 B 不可见；B 越权 PUT/DELETE/visit 均 404 且 A 数据一字不变 (501.516659ms)
✔ 03 URL 唯一性：同用户重复 → 409，不同用户同 URL 均可成功 (473.674176ms)
✔ 04 visit 计数 / 排序 / 标签计数 / 收藏 (447.815149ms)
✔ 05 导入 Chrome HTML（嵌套文件夹/实体转义/伪协议/重复）导入与跳过计数正确 (416.000276ms)
✔ 06 导出 HTML/JSON 再导入给新用户 → 数据一致 (550.447035ms)
✔ 07 XSS：title 原样存取（API 不做 HTML 拼接/转义） (412.596426ms)
✔ 08 参数校验：非数字 id / 超长 / file:// / 非法 JSON → 4xx 不 500 (438.420735ms)
✔ 09 favicon SSRF 防护：内网/环回/云元数据地址一律 404 (572.225869ms)
✔ 10 登录限速：同 IP 连续错密码 → 429；窗口过后正确密码仍可登录 (61023.193074ms)
✔ 11 会话 Cookie 属性与登出 (463.480114ms)
✔ 12 注册/登录校验与统计接口的用户维度 (469.578186ms)
✔ 14 容量限制：>20MB 请求体 → 413；单次导入 >5000 条 → 400 (618.874797ms)
✔ 15 静态资源越权与路径穿越：public 外文件一律 404 (369.541606ms)
✔ 13 前端渲染安全：public/ 无 innerHTML 拼接用户数据的 sink (9.417223ms)

ℹ tests 15
ℹ pass 15
ℹ fail 0
ℹ skipped 0
ℹ duration_ms 67337.530544
```

### 3.2 隔离用例（最高优先级）的断言与实际

```
B 越权（用 A 的 bookmark id）：
  PUT    /api/bookmarks/<A的id> {title:'PWNED-BY-B'}  → 404 {"error":{"code":"not_found"}}
  PUT    /api/bookmarks/<A的id> {is_favorite:true}    → 404
  DELETE /api/bookmarks/<A的id>                       → 404
  POST   /api/bookmarks/<A的id>/visit                 → 404
A 自查（B 操作之后）：
  deepEqual(aAfter, aBefore)  ✅ 通过（一字未变）
  aAfter[0].clickCount === 0  ✅ 通过
  aAfter[0].title === 原值     ✅ 通过
  bList === []                ✅ 通过
B 伪造 user_id 建书签：A 仍 3 条、B 变 1 条 ✅ 通过
```

手工复现：

```bash
D=$(mktemp -d); PORT=8097 HOST=127.0.0.1 DATA_DIR=$D node server.js &
curl -s -X POST localhost:8097/api/auth/register -H 'content-type: application/json' -d '{"name":"alice","pass":"password123"}' -c /tmp/a.jar
curl -s -X POST localhost:8097/api/auth/register -H 'content-type: application/json' -d '{"name":"bob_1","pass":"password123"}' -c /tmp/b.jar
AID=$(curl -s -X POST localhost:8097/api/bookmarks -b /tmp/a.jar -H 'content-type: application/json' \
      -d '{"url":"https://secret.example.com/"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).item.id')
curl -s -o /dev/null -w "B PUT A 的 id → %{http_code}\n" -X PUT localhost:8097/api/bookmarks/$AID \
      -b /tmp/b.jar -H 'content-type: application/json' -d '{"title":"pwn"}'
# 期望/实际：404
```

### 3.3 导入 / 导出往返

```
输入：3 层 <DL> + TAGS=文档,前端 + <DD> 描述 + &amp;/&lt; 实体 + javascript:alert(1) + place:... + 1 条重复 URL
实际：{"imported":3,"skipped":3}     期望一致
重复导入：{"imported":0,"skipped":6}  期望一致
实体：落库 "Tom & Jerry <文档>"       期望一致
往返：A(3条) → 导出 HTML → C 导入 imported=3，URL/标题集合相等；JSON 往返全字段相等
```

### 3.4 XSS（API 行为）

```
POST title = '<img src=x onerror=alert(1)>'
GET  /api/bookmarks      → title 原样 '<img src=x onerror=alert(1)>'（API 不转义、不拼 HTML）
GET  /api/export?format=html → &lt;img src=x onerror=alert(1)&gt;（导出时转义）
```

### 3.5 参数 / 容量 / 穿越

```
PUT /api/bookmarks/abc              → 400 invalid_id
PUT /api/bookmarks/9999999          → 404 not_found
url 2100 字符                        → 400 invalid_url
url=file:///etc/passwd              → 400 invalid_url
body='{"url": "https://example.com/",'（非法 JSON）→ 400 invalid_json
21MB 请求体                          → 413 payload_too_large（109ms）
导入 5001 条 / 恰好 5000 条           → 400 too_many_items / 200 imported:5000
/../server.js 等 8 种穿越写法         → 全部 404，无内容泄漏
```

### 3.6 favicon SSRF

```
http://127.0.0.1:7888/       → 404     http://169.254.169.254/latest/meta-data/ → 404
http://localhost/            → 404     http://[::1]/              → 404
http://10.0.0.5/favicon.ico  → 404     http://2130706433/         → 404（十进制环回）
http://172.16.3.4/           → 404     http://0.0.0.0:7888/       → 404
http://192.168.1.1/          → 404     file:///etc/passwd         → 400
https://github.com/          → 200 image/x-icon 6518B（二次请求命中缓存，字节一致）
```

### 3.7 登录限速

```
同 IP 连续错密码：401 ×10 → 第 11 次 429 {"error":{"code":"too_many_requests"}}
窗口内正确密码 → 429（预期）
等满 60s 后正确密码 → 200（未被永久锁死）
```

## 4. 页面冒烟（真实页面，07:37 UTC，QA 实例 8097 + `public/` 同一份）

未登录：

```
page   /            302  0       PASS   （未登录跳 /login，符合 §7）
page   /login       200  4800    PASS
asset  /favicon.svg 200  511     PASS
asset  /theme-boot.js 200 969    PASS
asset  /style.css   200  39695   PASS
asset  /login.js    200  5930    PASS
合计 6 项，失败 0 项
```

已登录（带 `bm_session`）：

```
page   /            200  9035    PASS
asset  /favicon.svg 200  511     PASS
asset  /theme-boot.js 200 969    PASS
asset  /style.css   200  39695   PASS
asset  /app.js      200  5809    PASS
page   /login       200  4800    PASS
asset  /login.js    200  5930    PASS
合计 11 项，失败 0 项
```

页面安全响应头（`GET /`，已登录）：

```
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
X-Frame-Options: DENY
Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'
```

> 早前 8090 实例（未登录）冒烟也是 5/5 通过，那些结果已被本轮 6/6、11/11 取代。
> **浏览器内交互仍有盲区**：搜索→↑↓→Enter、`n` 新建→`Ctrl+Enter` 保存、星标、删除二次确认、主题切换、375px 无横向滚动，需要有头浏览器/真机人工抽查（本环境无 headless 浏览器，我只能做 DOM/CSS/JS 静态与接口级断言）。

## 5. XSS 渲染审查（Lead 要求专项，`public/**` 已可审）

| 检查项 | 结论与证据 |
|:--|:--|
| 危险 sink | **零命中**：`public/**`（排除 `_*.mjs` 自测文件）无 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `document.write` / `eval(` / `new Function(`。`public/js/dom.js` 注释明确「本文件不提供 innerHTML 相关 API」，清空节点用 `replaceChildren()`；`icons.js` 用 `createElementNS` |
| 用户数据进 DOM 的方式 | 全部 `textContent` / `createTextNode`：`render.js:36 titleLink.append(document.createTextNode(titleNode))`、`render.js:246/279 textContent`、`dialogs.js` 全部 `createElement + textContent`（文件头注释「用户输入不进 innerHTML」） |
| `href` 注入（`javascript:`） | 双重防护：① 服务端 `normalizeUrl` 只放行 http/https（伪协议 400，导入时计入 skipped）；② 前端 `render.js:34` 仅当 `isHttpUrl(item.url)` 为真才渲染 `<a href>`，否则退化为纯文本 `span` |
| favicon 参数拼接 | 用 `encodeURIComponent(url)` 拼 `?u=`，无注入 |
| 内联脚本 / 内联事件 | `index.html`、`login.html` 中 **0 个无 `src` 的 `<script>`**、**0 个 `on*=` 内联事件属性**、0 个内联 `style=` 属性（用于配合 CSP 无 `unsafe-inline`）；所有脚本均外链：`/theme-boot.js`、`/app.js`、`/login.js` |
| CSP | `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'` —— 无 `script-src 'unsafe-inline'`，与「禁止内联脚本」一致 |
| 服务端拼 HTML | 不拼用户数据；仅占位页/导出时用 `escapeHtml`（`&`→`&amp;`、`<`→`&lt;` 等） |

**审查结论：XSS 面已闭环**（服务端强制协议 + 前端纯文本渲染 + href 白名单 + 导出转义 + CSP 兜底），第 07/13 条通过。

## 6. 缺陷与风险清单

### 代码缺陷

- **阻断级：0 条**
- **一般级：0 条**
  - 原 G-1「登录限速可被伪造 `X-Forwarded-For` 绕过」经与 Lead 确认，**不作为代码 bug**，改记为部署必须配置项 **P-1**（见下）。理由：应用只监听 `127.0.0.1`，外部必须经反代；限速按键取 `X-Forwarded-For` 首值是反代场景的常规做法，由部署层覆盖该头即可闭合。

### P-1 部署必须配置项：反代覆盖 `X-Forwarded-For`（否则登录限速失效）

- 现状：`src/http.js:158 clientIp()` 取 `X-Forwarded-For` 的**第一个**值；若反代用 `$proxy_add_x_forwarded_for`（追加），客户端自带的伪造值会成为首值 → 限速按伪造 IP 计数 → 可无限爆破。
- 实测（隔离实例，07:07 UTC）：

```bash
# 正常（同一 IP）：401 ×10 → 429
for i in $(seq 1 12); do curl -s -o /dev/null -w "%{http_code} " -X POST localhost:8097/api/auth/login \
  -H 'content-type: application/json' -d '{"name":"xff_probe","pass":"wrong"}'; done
# → 401 401 401 401 401 401 401 401 401 401 429 429

# 每次伪造不同 X-Forwarded-For：始终不触发 429
for i in $(seq 1 12); do curl -s -o /dev/null -w "%{http_code} " -X POST localhost:8097/api/auth/login \
  -H 'content-type: application/json' -H "X-Forwarded-For: 10.9.9.$i" -d '{"name":"xff_probe","pass":"wrong"}'; done
# → 401 ×12（无 429）
```

- 修复（Lead 已确认会在部署时执行）：1Panel/OpenResty 站点配置
  `proxy_set_header X-Forwarded-For $remote_addr;`（覆盖而非追加）
  `proxy_set_header X-Forwarded-Proto $scheme;`（HTTPS 下 Cookie 才会带 `Secure`，第 11 条已覆盖该行为）
- **Cloudflare 场景额外要求**：若前置 CF，源站看到的是 CF 边缘 IP，必须启用 `ngx_http_realip_module` + `set_real_ip_from <CF 段>` + `real_ip_header CF-Connecting-IP`，否则所有访客共享同一限速桶（站长可能被别人的失败尝试连带锁 60s）。
- 修好后的验证方法（部署完再跑，用不存在的用户名，避免影响站长账号）：

```bash
for i in $(seq 1 12); do curl -s -o /dev/null -w "%{http_code} " -X POST https://aws.391520.xyz/api/auth/login \
  -H 'content-type: application/json' -H "X-Forwarded-For: 10.9.9.$i" \
  -d '{"name":"no_such_user","pass":"wrongpass"}'; done; echo
# 期望：401 ×10 → 429 ×2（出现 429 = 覆盖生效）
# 若始终 401：XFF 仍被客户端控制，限速可绕过，需检查反代配置
```

### D-1 部署进行中（Lead 处理，不重复排查）

`https://aws.391520.xyz` 当前返回 Cloudflare **526**；本机 `openssl s_client -connect 127.0.0.1:443 -servername aws.391520.xyz` 返回 `tlsv1 unrecognized name (SSL alert 112)` → 源站尚未配置该域名 vhost/证书。**属部署动作未完成，不是应用代码问题**，由 Lead 继续。

### 建议级（不阻断）

| 编号 | 内容 | 位置 | 建议 |
|:--|:--|:--|:--|
| S-1 | favicon 抓取存在 DNS 解析检查与 `fetch` 使用之间的时间差（理论 rebinding） | `src/favicon.js` `assertPublicHostname`/`fetchFollowing` | 个人自用风险低（已有 IP 段黑名单 + 3s 超时 + ≤3 跳 + 512KB 上限 + 每跳重校验）；若要收紧，可解析后直连 IP 并设 `Host`，或校验连接对端 IP |
| S-2 | 429 窗口内即使密码正确也会被拒（最长 60s） | `server.js` `apiLogin` | 符合 SPEC「有窗口」；可考虑返回 `Retry-After` 提示剩余秒数，改善站长自身体验 |
| S-3 | 前端自测文件会被当静态资源托管上线 | `public/` | **上线前删除**：`_mock-server.mjs`、`_mock.html`、`_selfcheck.mjs`、`mock-panel.js`（4 个）；**保留** `theme-boot.js`（正式首屏主题脚本）。或由 Lead 在 `src/static.js` 屏蔽 `_` 前缀 |
| S-4 | 注册接口无限速，可被脚本刷用户 | `server.js` `apiRegister` | 个人站风险低；可复用登录限速桶给 `/api/auth/register` 加阈值，或在反代层限速该路径 |
| S-5 | `GET /api/favicon` 需登录（符合 §6），响应带 `Cache-Control: public, max-age=2592000` | `server.js` `apiFavicon` | 若反代加共享缓存，注意按 Cookie 区分/或对该路径关闭缓存，避免缓存他人数据（图标本身非隐私，风险极低） |

## 7. 复现命令速查

```bash
cd /root/bookmarks

node --test tests/                                   # 全量（15 条，约 67s，含 60s 限速窗口）
node --test --test-name-pattern="02 " tests/e2e.test.mjs   # 只跑隔离用例
QA_PORT=8101 node --test tests/                      # 换端口

D=$(mktemp -d); PORT=8097 HOST=127.0.0.1 DATA_DIR=$D node server.js   # 手工隔离实例
node tests/smoke-pages.mjs http://127.0.0.1:8090                      # 页面冒烟
QA_COOKIE="bm_session=<token>" node tests/smoke-pages.mjs http://127.0.0.1:8097  # 登录后页面
```

## 8. 版本快照（本次结论对应的代码，sha256 前 16 位）

| 文件 | sha256 |
|:--|:--|
| `server.js` | `1042a5a55d605c6f` |
| `src/auth.js` | `7967daeb03e39927` |
| `src/db.js` | `dcf98bcad23f6d6e` |
| `src/favicon.js` | `3da79bb4b13f08a4` |
| `src/htmlutil.js` | `13cd52b6b6ba3715` |
| `src/http.js` | `379a6f2e786f7151` |
| `src/import.js` | `ce069b6821ba2415` |
| `src/static.js` | `e2df337175954e8a` |
| `src/validate.js` | `42c0732dfc4e02bd` |
| `public/index.html` | `2ffade72bf5bb85b` |
| `public/login.html` | `14f87708ed976840` |
| `public/app.js` | `8065df60c9606c97` |
| `public/login.js` | `5fbd9952853b2e5c` |
| `public/theme-boot.js` | `48f2916d6c6c35ca` |
| `public/js/render.js` | `49c0552d4e34fc51` |
| `public/js/dom.js` | `d0a316667d637ee5` |
| `public/js/store.js` | `45ac23b0d05b1fbe` |
| `public/js/dialogs.js` | `77da692c16a4c29e` |
| `public/js/actions.js` | `aafb2dbab1119853` |
| `public/js/api.js` | `11fb681c419ec4ce` |
| `public/js/keys.js` | `f4535d78c8fa21f5` |
| `public/js/icons.js` | `acc8c5b1d6248830` |
| `public/js/theme.js` | `9a5ddab0cc8088e0` |
| `public/js/toast.js` | `f4e637cd7b2be29e` |

> 后端代码自 07:10 起未变；前端 `style.css` 在 07:35 有过非逻辑性改动（仅样式，冒烟仍全 200），其余脚本文件在最终一轮跑完后未变。

## 9. 测试资产（全部位于 `tests/`，未修改任何他人文件）

| 文件 | 用途 |
|:--|:--|
| `tests/lib/harness.mjs` | 夹具：端口预检 + spawn server.js + 就绪轮询 + 存活复核 + HTTP/Cookie/错误格式断言 |
| `tests/e2e.test.mjs` | 01–12、14、15（SPEC §8.1–8.10 + 容量/路径穿越加固） |
| `tests/xss-static.test.mjs` | 13：`public/**` 危险渲染 sink 静态审查 |
| `tests/smoke-pages.mjs` | 页面/资源冒烟（支持 `QA_COOKIE` 检查登录后页面） |
| `tests/index.js` | 让 `node --test tests/` 在本机 Node 版本可用的入口聚合（无测试逻辑） |
| `tests/REPORT.md` | 本报告 |

---

**最终结论：代码侧可以上线（15/15 通过，隔离/SSRF/XSS/导入导出/参数校验全绿，无代码阻断缺陷）。上线前必须完成：P-1 反代覆盖 XFF（含 CF real-ip）、S-3 删除 4 个前端自测文件、D-1 站点与证书配置。做完这三项即可对外发布。**

---

# v1.1 验收（邀请码注册 + 注册模式 + 站长 CLI）

- 依据：`SPEC.md`「v1.1 增补」§10–§15（2026-11-12 版，含 §12 两处修订：字符集 **31 字符**、权威 code **`user_exists`**）
- 测试时间：2026-11-12 09:44–10:08 UTC（最终两轮全量 10:00、10:05）
- 被测版本：`server.js` + `src/{api,db,config,invites}.js` + `tools/*.js`（sha256 见文末快照）
- 运行方式：`node --test tests/`（QA 端口段 8097+，每用例独立 `DATA_DIR`/`CONFIG_FILE`，详见 §1）

## V1.1 结论摘要

| 指标 | 结果 |
|:--|:--|
| 全量用例 | **28 / 28 通过，0 失败 0 跳过**（v1 15 条 + v1.1 13 条），76s |
| 稳定性 | 连续两轮全量均 28/28（10:00、10:05） |
| v1.1 新增代码阻断缺陷 | **0 条** |
| v1.1 一般级缺陷 | **0 条** |
| 建议项 | 4 条（S-1～S-4，均不阻断） |
| 能否上线 | **可以**。v1.1 全部验收点落地正确，v1 功能与 A/B 隔离无回归 |

## V1.1 用例表（SPEC §15 逐条对齐）

| # | 对应 | 用例 | 结果 |
|:--|:--|:--|:--|
| 20 | §15.1 | `open` 模式：`/api/auth/config` 返回 open；无 code 注册成功；带无效 code 也成功（被忽略） | ✅ PASS |
| 21 | §15.2 | `invite` 模式：无码 → 400 `invite_required`；乱码/长度错/**含易混字符 0O1IL** → 400 `invite_invalid`；有效码 → 200 且列表里 `usedBy=用户id`、`usedAt` 为时间戳；已用码再用 → `invite_invalid`；**码归一化**（小写、省略横杠、首尾空格均可用）；`Invite` 字段白名单校验（只有 code/createdAt/note/usedBy/usedAt，**不含用户名**） | ✅ PASS |
| 22 | §15.3 | **同一码 `Promise.all` 并发两次**：status 组合恰为 `[200,400]`，败方 `invite_invalid`；`invites` 表中该码只有 1 条使用记录；全表 used 记录 = 2（站长码 + 目标码）；`users` 只有 2 个（站长 + 胜者）；`used_by` = 胜者 id | ✅ PASS |
| 23 | §15.4 | `closed` 模式：config 返回 closed；无 code / 带有效码均 → 403 `register_closed` | ✅ PASS |
| 24 | §15.5 | 校验顺序：已存在用户名 + 无效码 → **400 `invite_invalid`**（不泄漏用户名）；+ 无码 → `invite_required`；+ 有效码 → 409 `user_exists` 且**不消耗该码**（换名后仍可用） | ✅ PASS |
| 25 | §15.6 | 非站长 GET/POST/DELETE `/api/invites` → **404 `not_found`**（不是 403），且无副作用；未登录 → 401/404 且不带数据；站长三动作可用（GET 200 / POST 201 / DELETE 204）；列表按 `createdAt DESC` | ✅ PASS |
| 26 | §15.7 | 已用码 DELETE → 400 `invite_used`；未用码 DELETE → 204 且随后注册失败（`invite_invalid`）；删除不存在的码 → 404（非 5xx） | ✅ PASS |
| 27 | §15.8 | `tools/reset-password.js`：旧密码登录 401、新密码 200；**两个重置前签发的 Cookie 均立刻 401**；`sessions` 表该用户记录数 0；无参数 exit 1；不存在用户 exit≠0；不传新密码时自动生成并打印 | ✅ PASS |
| 28 | §15.9 | `tools/invite.js`：默认 1 个码 / `--count 3` 得 3 个不重复码 / `--note "给老王"` 落备注 / `--list` 列表含全部码 + 「未使用」+ 备注；**CLI 生成的码可被重启后的服务接受**；用掉后 `--list` 显示「已使用」+ `uid=` 使用者 | ✅ PASS |
| 29 | §15.10 | `tools/register-mode.js closed/invite/open`：写 config.json 且重启进程后 `/api/auth/config` 与注册行为一致；**`REGISTER_MODE` 环境变量优先于 config.json**；非法模式/无参数 exit 1；自定义 `CONFIG_FILE` 时不触发 `systemctl restart`（不会误重启生产） | ✅ PASS |
| 30 | §15.9 | `tools/users.js`：列出两个用户与书签数；输出中**无明文密码、无 `salt:hash` 散列、无 `pass_hash` 字段名** | ✅ PASS |
| 31 | §10 | 配置回落：无 env 且 config 不存在 → `invite`；坏 JSON / 非法值 `bogus` → 回落 `invite` + stderr 打 `[config]` warning，服务不崩、其它接口正常 | ✅ PASS |
| 32 | §15.11 前置 | v1 回归夹具默认 `REGISTER_MODE=open`（保持 v1 语义），注册无需邀请码 | ✅ PASS |

**§15.11 全量回归：v1 的 15 条（01–15）在同一轮 `node --test tests/` 中全部通过**，尤其 02「A/B 数据隔离」（B 越权 PUT/DELETE/visit → 404 且 A 数据 `deepEqual` 不变）未受邀请码改造影响。

## V1.1 关键证据

### 并发双击（§15.3，最重要）

```
Promise.all([register(u1, code), register(u2, code)]) → status 排序后 = [200, 400]
败方 body: {"error":{"code":"invite_invalid","message":"邀请码无效或已被使用"}}
DB: SELECT code, used_by, used_at FROM invites WHERE used_by IS NOT NULL
    → 2 行 = 站长的码 + 目标码；目标码仅 1 行
DB: SELECT id,name FROM users → 2 行（站长 + 胜者）；used_by == 胜者 id
```

实现侧证据：`src/db.js createAccount()` 在 `BEGIN IMMEDIATE` 事务里「校验码可用 → 标记已用 → 建用户 → 建会话」，被抢先时抛 `InviteUnavailableError` → `src/api.js` 转成 400 `invite_invalid`。

### 校验顺序（§15.5，防用户名探测）

```
已存在用户名 dup_name + 无效码 BEER-BEER → 400 invite_invalid （不是 409）
已存在用户名 + 无码                     → 400 invite_required
已存在用户名 + 有效码                   → 409 user_exists（且该码之后仍可用于其他用户名）
```

### 站长专属接口隐藏（§15.6）

```
成员 Cookie: GET /api/invites → 404 not_found
            POST /api/invites → 404 not_found
            DELETE /api/invites/<真实存在的码> → 404 not_found（码未被删除）
不存在的码 DELETE（站长）→ 404
站长:       GET 200 items[] / POST 201 invite / DELETE 204
Invite 对象字段: code, createdAt, note, usedAt, usedBy（无用户名）
```

### 重置密码（§15.8）

```
node tools/reset-password.js resetme newpass456   → exit 0，输出「用户名：resetme / 新密码：newpass456 / 已清除该用户全部会话（2 个）」
旧密码登录 → 401；新密码登录 → 200
重置前签发的 2 个 Cookie → 均 401 unauthorized
SELECT COUNT(*) FROM sessions WHERE user_id=… → 0（检查时机在「新密码登录」之前）
```

### CLI（§15.9 / §15.10）

```
node tools/invite.js                → 1 个码（XXXX-XXXX，字符集 ABCD…23456789）
node tools/invite.js --count 3      → 3 个不重复码
node tools/invite.js --note "给老王" → 1 个码 + 备注
node tools/invite.js --list         → 标题行「邀请码 状态 备注 创建时间 使用者」+「未使用」+「给老王」+「共 N 个邀请码（未使用 M 个）」
用掉后 --list                        → 「已使用」+「uid=<id> @ 时间」
tools/register-mode.js closed → config.json {"registerMode":"closed"}；重启后 /api/auth/config=closed，注册 403
REGISTER_MODE=open + config=closed → /api/auth/config=open（env 优先）
自定义 CONFIG_FILE → 输出「[info] 未重启服务（CONFIG_FILE 不是默认生产路径…）」→ 不误重启生产
tools/users.js → 「ID 用户名 注册时间 书签数」两行用户，无任何密码信息
```

### 配置回落（§10）

```
无 REGISTER_MODE、CONFIG_FILE 指向不存在文件 → registerMode=invite
坏 JSON                                        → registerMode=invite + stderr「[config] 读取配置文件 … 失败（…），使用默认模式 invite」
{"registerMode":"bogus"}                       → registerMode=invite + stderr warning
```

## V1.1 缺陷与风险

### 阻断级：0 条。一般级：0 条。

### 建议级（不阻断，供 Lead 决定）

| 编号 | 内容 | 位置 | 说明 / 建议 |
|:--|:--|:--|:--|
| V1.1-S1 | 未登录访问 `/api/invites` 返回 **404**（`requireOwner` 对无会话也走「不暴露存在性」），而 SPEC §6 的通用规则是「未登录一律 401」 | `src/api.js requireOwner` | 两者都合理（404 更隐蔽）。我的用例接受 401/404，但**建议 SPEC 明确写一句**，否则前端/后续维护者会以为是 bug |
| V1.1-S2 | 注册接口无速率限制；invite 模式下攻击者可无限次猜码（每次只做一次码查表，不触发 scrypt，成本极低） | `src/api.js apiRegister` | 码空间 31^8 ≈ 8.5×10^11，实际不可爆破；但可用反代层对 `/api/auth/register` 限速（与 P-1 同处配置），顺手挡住刷注册 |
| V1.1-S3 | `tools/*` 默认 `DATA_DIR=/root/bookmarks/data`（生产库） | `tools/cli-utils.js openStore()` | 属预期设计（站长在服务器上直接用）；建议 README 里写明「本机多实例调试必须先设 `DATA_DIR`」，避免误操作生产库。QA 侧已用 `assertTempPath()` 护栏兜住 |
| V1.1-S4 | `reset-password.js` 把新密码打印到 stdout，若经 CI/日志收集会留痕；`DELETE /api/invites/:code` 的码会进反代 access log | `tools/reset-password.js`、`src/api.js apiDeleteInvite` | 风险低（站长单人环境）。建议重置后立即登录并改一次；反代日志按需脱敏 |

## V1.1 测试资产增补

| 文件 | 说明 |
|:--|:--|
| `tests/v11.test.mjs` | v1.1 全部用例（20–32）：三模式、邀请码、并发、校验顺序、404 隐藏、DELETE 语义、CLI、配置回落 |
| `tests/lib/harness.mjs`（扩展） | `startServer({registerMode, dataDir, configFile, cleanup})`（端口段自动选空闲 + 撞车重试）、`runCli()`、`readDbRows()`（只读核对临时库）、`writeConfig/readConfigFile`、`extractCodes()`、invite API 快捷方法 |
| **生产护栏** | ① `assertTempPath()`：`DATA_DIR`/`CONFIG_FILE` 不在 `/tmp` 下直接抛错拒绝执行；② `startServer` 拒绝 `8090`；③ 每用例独立临时 `DATA_DIR` 与临时 `CONFIG_FILE`，**从未读写 `/root/bookmarks/data/app.db` 与 `/root/bookmarks/config.json`**（实测两者 mtime 仍为 08:09 / 09:27，未被 QA 改动） |

## V1.1 版本快照（sha256 前 16 位）

| 文件 | sha256 |
|:--|:--|
| `server.js` | `063e6891d3476885` |
| `src/api.js` | `a72c1095b3cacedb` |
| `src/config.js` | `0ab68f231e1eff80` |
| `src/invites.js` | `6f088882fe779838` |
| `src/db.js` | `6a72fb8231b150da` |
| `tools/cli-utils.js` | `48cdd7fa52488fe7` |
| `tools/invite.js` | `ffe505214a8176b9` |
| `tools/register-mode.js` | `9edd910bdc7ba348` |
| `tools/reset-password.js` | `b5607146afc8777b` |
| `tools/users.js` | `4a0f4b2940379807` |

> 未变动的 v1 文件：`src/auth.js` `src/favicon.js` `src/htmlutil.js` `src/http.js` `src/import.js` `src/static.js` `src/validate.js`（哈希同 v1 章节）。

## V1.1 复核记录（测试自身修正，非产品缺陷）

1. §15.3 用例最初把「全表 used 记录数」写成 1，实际应为 2（站长注册用掉的码 + 目标码）→ 改为按目标码精确核对 + 全表 2 条。
2. §15.8 用例最初在「新密码登录」之后才查 `sessions` 计数（新登录本身会建会话）→ 调整检查时机。
3. §15.6 列表排序断言最初误把 HTTP 响应对象当邀请码对象（`c.code` 应为 `c.json.invite.code`）→ 修正。
4. 夹具原先固定单端口，`node --test tests/` 并行跑 `e2e.test.mjs` 与 `v11.test.mjs` 时 `EADDRINUSE` → 改为 8097 段内动态选端口 + 撞车重试（这也是为什么正式结论要求「跑两次都全绿」）。

---

**v1.1 最终结论：可以上线。** 邀请码注册、三模式切换、校验顺序、并发双击防护、站长专属接口隐藏、重置密码 CLI（含会话立即失效）、四处 CLI 工具、配置回落全部实测符合 SPEC §15；v1 的 15 条回归全绿，A/B 数据隔离未受影响。上线前仍沿用 v1 的部署前置项（P-1 反代覆盖 `X-Forwarded-For`/`X-Forwarded-Proto`、S-3 删除前端自测文件、D-1 站点与证书），另外建议按 V1.1-S2 在反代层给 `/api/auth/register` 加限速。

---

# v1.2 验收：本地缓存优先（ETag/304/缓存头/指纹）

- 依据：`SPEC.md`「v1.2 增补」§16–§19（2026-11-12 版）
- 测试时间：2026-11-12 16:05–16:40 UTC（最终权威轮 16:40，82.9s，跑测期间后端代码哈希未变）
- 被测版本：`server.js` + `src/{api,db,http,version}.js`（sha256 见文末快照）
- 运行方式：`node --test tests/`（QA 端口分段 + 独立临时 `DATA_DIR`/`CONFIG_FILE`，见 §1）
- 分工说明：`§19` 里「SW 二次访问 0 传输」「断网刷新」「DOMContentLoaded<300ms」只能在**真浏览器**验证，属 frontend-ui 的实测项；本次覆盖 §17 全部服务端行为 + §19 的 2/3/5/6/7/9 服务端部分（§19.1/4/8 的浏览器侧不在本报告结论内）。`public/sw.js` 于 16:46 出现（晚于本轮跑测），浏览器侧实测由 frontend-ui 负责。

## V1.2 结论摘要

| 指标 | 结果 |
|:--|:--|
| 全量用例 | **40 / 40 通过，0 失败 0 跳过**（v1 15 + v1.1 13 + v1.2 12），82.9s |
| 稳定性 | 端口分带加固后**连续 3 轮全绿**（16:33、16:36、16:40），最终权威轮代码哈希未变 |
| v1.2 阻断缺陷 | **0 条** |
| v1.2 一般缺陷 | **0 条** |
| 建议项 | 4 条（V1.2-S1～S4，均不阻断） |
| 能否上线 | **接口层可以上线**。ETag/304、rev 隔离、bootstrap 聚合、写操作指纹、favicon/静态缓存头、`/api/version` 全部实测符合 §17；v1/v1.1 全量回归无退化。浏览器侧三条（SW/离线/性能）需 frontend-ui 在 Chromium 实测后合并结论 |

## V1.2 用例表（§17 + §19 服务端部分）

| # | 对应 | 用例 | 结果 |
|:--|:--|:--|:--|
| 40 | §19.2 / §17.1 | bootstrap：200 带 `ETag: "<rev>"` 与 `Cache-Control: private, max-age=0, must-revalidate`；响应含 `items/tags/stats/rev`，`rev` 为 44 字符级指纹且 `ETag == "rev"`；带 `If-None-Match` → **304、body 0 字节**，304 仍保留 ETag 与 Cache-Control | ✅ PASS |
| 41 | §17.1 | `rev` 覆盖度：改标题 / 切收藏 / **visit（clickCount）** / 新增 / 删除，每次操作后旧 ETag 必须失效（200 + 新 ETag），一轮下来至少 6 个不同 rev | ✅ PASS |
| 42 | §19.8 | **rev 隔离（红线）**：A/B rev 不同；B 增删书签后 A 带旧 ETag 仍 304；B 拿 A 的 ETag 请求自己接口 → 200（不是 304）且响应中无 A 的标题；未登录带 ETag → 401（不能 304） | ✅ PASS |
| 43 | §17.1 | bootstrap 的 `tags`/`stats` 与 `GET /api/tags`、`GET /api/stats` **deepEqual**，`items.length == stats.total`；这两个接口也各自带 ETag 且支持 304 空 body | ✅ PASS |
| 44 | §17.2 | 写操作指纹：新增(201)/修改/visit/导入 响应体含 `rev` 且 `ETag == "rev"`，并等于随后 GET 的 ETag；**用写后 rev 直接条件请求能 304**（前端无需回拉）；**DELETE 204 带 ETag**、无 body、且与删除后 GET 一致、与删除前不同 | ✅ PASS |
| 45 | §17.3 / §19.3 | favicon：200 → `Cache-Control: public, max-age=2592000, immutable` + ETag + 304 空 body；**成功抓取后落盘缓存**（`data/favicons/*.bin`）；404 → `max-age=3600`；SSRF 内网地址仍 404（外网不通自动环境跳过） | ✅ PASS |
| 46 | §17.4 | 静态资源 `/`、`/login`、`/style.css`、`/theme-boot.js`、`/favicon.svg`、`/js/*.js`：全部 `no-cache` + ETag + 合法 `Last-Modified`；`If-None-Match` **和** `If-Modified-Since` 都返回 304 且 body 为空 | ✅ PASS |
| 47 | §17.5 / §19.7 | `/api/version` 免登录公开，`api="1.2"`，`assets` 为指纹串；**用 public/ 临时副本**只改 mtime（不改内容）→ `assets` 指纹变化（SW 可据此淘汰旧缓存）；真实 `public/` 源文件未被修改 | ✅ PASS |
| 48 | §19.8 | 304 安全回归（加强）：B 用 A 的 ETag 打 `/api/bookmarks`、`/api/tags`、`/api/stats`——若 304 必须能证明 B 自己的 rev 与之一致，否则不得出现 A 的标题/标签；B 有数据后 A 的 ETag 必 200；未登录带 ETag 三条接口全 401 | ✅ PASS |
| 49 | §17.1 | 缓存策略：用户数据接口不得出现 `public` 或 `no-store`，必须 `private`（否则无法 304） | ✅ PASS |
| 50 | §17.1 | `rev` 只跟数据有关：**重置密码清会话后 rev 不变**（新会话带旧 ETag 仍 304），同时旧会话仍 401（不破坏 v1.1） | ✅ PASS |
| 51 | §17.1 | `rev` 幂等：重复导入同一份 HTML（`imported:0`）rev 不变，条件请求仍 304 | ✅ PASS |

**§19.9 回归：v1 的 15 条 + v1.1 的 13 条在同一轮 `node --test tests/` 中全部通过**（含 A/B 数据隔离、邀请码并发、CLI 全套）。

## V1.2 关键证据

### ETag / 304 与 rev

```
GET /api/bookmarks              → 200  ETag: "<44 字符 base64>"  Cache-Control: private, max-age=0, must-revalidate
GET  （If-None-Match: 同值）     → 304  body 0 字节，仍带 ETag + Cache-Control
PUT 标题 / 切收藏 / visit / 新增 / 删除 → 每个操作后旧 ETag 都返回 200（新 rev），一轮 ≥6 个不同 rev
POST /api/bookmarks             → 201  {item, rev}  ETag == "rev"
PUT  /api/bookmarks/:id         → 200  {item, rev}  随后 GET 的 ETag == PUT 的 ETag
POST /api/bookmarks/:id/visit   → 200  {item, rev}  clickCount 1，rev 变化
POST /api/import                → 200  {imported, skipped, rev}
DELETE /api/bookmarks/:id       → 204  无 body，响应头 ETag == 删除后 GET 的 ETag，且 != 删除前
```

### rev 隔离（安全红线，实测）

```
A(2 条) / B(1 条) → ETag 不同
B 带 A 的 ETag → 200，items 仅 1 条（B 自己的），响应中不含 "A-SECRET-TITLE"
B 再增删书签 → A 带旧 ETag 仍 304（A 的 rev 完全不受 B 影响）
未登录带 A 的 ETag → 401 unauthorized（不会 304）
B 用 A 的 ETag 打 /api/tags、/api/stats → 200；B 的 tags 为 []、stats.total=1（未混入 A 的标签/统计）
```

### bootstrap 聚合一致性

```
boot.tags  deepEqual  GET /api/tags 的 tags
boot.stats deepEqual  GET /api/stats 的响应体（v1 契约：stats 对象在顶层）
boot.items.length == boot.stats.total
/api/tags、/api/stats 均带 ETag，且 If-None-Match → 304 空 body
```

### 缓存头

```
favicon 200 : Cache-Control: public, max-age=2592000, immutable | ETag | 304 空 body | data/favicons/*.bin 落盘
favicon 404 : Cache-Control: public, max-age=3600（SSRF 内网 404 同样带此头）
静态 /、/login、/style.css、/theme-boot.js、/favicon.svg、/js/*.js
            : Cache-Control: no-cache | ETag: "<size16>-<mtime16>" | Last-Modified: <HTTP-date>
              If-None-Match → 304 空 body；If-Modified-Since → 304 空 body
GET /api/version（未登录）: 200 {"assets":"<base64 指纹>","api":"1.2"}
touch 临时副本 public 文件（只改 mtime）→ assets 指纹变化
```

## V1.2 缺陷与风险

### 阻断级：0 条。一般级：0 条。

### 建议级（不阻断）

| 编号 | 内容 | 位置 | 建议 |
|:--|:--|:--|:--|
| V1.2-S1 | 静态资源 ETag = `"<size hex>-<mtime ms hex>"`：若「同尺寸内容 + 同毫秒 mtime」被改写，理论上 ETag 不变导致客户端拿到旧内容 | `src/http.js sendStaticFile` | 实际发布流程（编辑器/rsync）几乎不会同毫秒同尺寸；若想零风险，可加入内容 hash（需读文件，或用 `ino`/`ctimeMs` 一起进指纹） |
| V1.2-S2 | `/api/version` 的 `assets` 是**每次请求现算**（遍历 public/ stat 全部文件），而 SPEC §17.5 写的是「服务启动时计算一次」 | `src/version.js` | 现状更适合「touch 立即生效」，成本也只有几十次 stat；建议 SPEC 措辞同步为「启动时缓存 + 仍按需重算」或明确按请求计算，避免后来者按旧措辞改坏 |
| V1.2-S3 | 用户数据响应没有 `Vary`；靠 `private, must-revalidate` + 每用户 rev 保证不串号（实测同浏览器换账号会因 ETag 失配回 200） | `src/api.js sendConditionalJson` | 当前足够（`private` 已禁止共享缓存）；若将来前面加 CDN，务必让 `/api/*` 绕过 CDN 缓存 |
| V1.2-S4 | favicon 30 天 `immutable`：站点换图标后客户端最多 30 天看不到新图标（SPEC 已接受） | `src/api.js apiFavicon` | 若站长在意，可把 `max-age` 降到 7 天；不影响验收 |

### 测试稳定性说明（透明记录）

首轮全量（16:11）出现过 **1 次** `ECONNREFUSED`：`node --test` 并行跑 `e2e.test.mjs` 与 `v12.test.mjs` 时，两个进程的测试实例极小概率选中同一端口（一方 `EADDRINUSE` 退出，另一方误连到邻居实例）。**属脚手架问题，不是产品缺陷**。已加固：
1. 按测试文件固定端口分段（12 段 × 40 端口），跨文件不再撞车；
2. 失败时自动把被测服务的 stdout/stderr 附在错误里，便于区分「服务崩了」与「断言不符」；
3. 就绪后二次确认子进程存活 + 撞车自动换端口重试。
加固后连续 3 轮全绿（16:33 / 16:36 / 16:40）。

## V1.2 测试资产增补

| 文件 | 说明 |
|:--|:--|
| `tests/v12.test.mjs` | 40–51：bootstrap/ETag/304、rev 覆盖与幂等、rev 隔离、写操作指纹、favicon/静态缓存头、`/api/version` 指纹、304 安全回归、缓存策略 |
| `tests/lib/harness.mjs`（扩展） | 端口按文件分带 + 撞车重试；失败时输出被测服务日志；`withServer` 支持 `env`（本次用 `PUBLIC_DIR` 指向 /tmp 副本验证指纹） |
| 生产护栏 | 沿用 `assertTempPath()` + 拒绝 8090：本次实测 `data/app.db` mtime 仍 10:11、`config.json` 仍 09:27，**未被 QA 改动**；测试结束已清理 `/tmp/bm-qa-*`，无残留进程 |

## V1.2 版本快照（sha256 前 16 位，跑测期间未变）

| 文件 | sha256 |
|:--|:--|
| `server.js` | `ad99648146f75e66` |
| `src/api.js` | `dcf8677a1cb7c6ba` |
| `src/db.js` | `2c6f603dfd3521d9` |
| `src/http.js` | `a0d62afe83487e60` |
| `src/version.js` | `cff75691a661d41f` |

> 未变动：`src/auth.js` `src/config.js` `src/favicon.js` `src/htmlutil.js` `src/import.js` `src/invites.js` `src/static.js` `src/validate.js`（哈希同 v1.1 章节）。

## V1.2 复核记录（测试自身修正，非产品缺陷）

1. 最初把 `/api/stats` 的响应体当成 `{stats:{…}}` 取 `json.stats`；v1 契约就是顶层 `{total,tags,clicks,users}` → 已按契约修正断言。
2. 最初断言 `assets` 必须是 hex；SPEC 未规定编码，后端用 base64（44 字符）→ 改为接受 base64/hex。
3. 首轮把 `/api/version` 注释里出现的字符串当作「路由就绪」信号，导致提前开跑 → 就绪判定改为只看 `server.js`/`src/api.js` 的路由与 rev/bootstrap 实现。

---

**v1.2 最终结论（接口层）：可以上线。** §17 的全部服务端行为（bootstrap+ETag/304、rev 覆盖率与幂等、按用户隔离、写后指纹、favicon/静态缓存头与条件请求、`/api/version` 资源指纹）实测通过，v1/v1.1 的 28 条回归全绿且隔离红线（含 304 路径）无泄漏。上线仍需沿用先前部署前置项（P-1 反代覆盖 `X-Forwarded-For`/`X-Forwarded-Proto`、S-3 删除前端自测文件、D-1 站点与证书；注意反代/CF 不要缓存 `/api/*`）。浏览器侧 §19.1/4/8（SW 0 传输、断网刷新、DCL<300ms）等 frontend-ui 在 Chromium 实测后与此结论合并。

---

# v1.3 验收：分组（一对多归类）

- 依据：`SPEC.md`「v1.3 增补」§20–§24（2026-11-13 版）
- 测试时间：2026-11-13 02:29–02:42 UTC（最终两轮全量 02:36、02:38，均 48/48，跑测期间后端代码哈希未变）
- 被测版本：`server.js` + `src/{api,db,validate,import}.js`（sha256 见文末快照）
- 运行方式：`node --test tests/`（QA 端口分段 + 独立临时 `DATA_DIR`/`CONFIG_FILE`）

## V1.3 结论摘要

| 指标 | 结果 |
|:--|:--|
| 全量用例 | **48 / 48 通过，0 失败 0 跳过**（v1 15 + v1.1 13 + v1.2 12 + v1.3 8），87.8s |
| 稳定性 | 连续两轮全量均 48/48（02:36、02:38），跑测期间后端代码哈希未变 |
| v1.3 阻断缺陷 | **0 条** |
| v1.3 一般缺陷 | **0 条** |
| 建议项 | 5 条（V1.3-S1～S5，均不阻断） |
| **旧库迁移（Lead 特别关注）** | ✅ **通过**：用真实 v1.2 结构库（无 `group_name`）启动 → 自动加列、旧书签/会话/邀请码/字段全部保留、二次启动幂等。复现库保留在 `/tmp/qa-v13-legacy-v12-template` |
| 能否上线 | **可以上线**。分组 CRUD/排序/rev、重命名与删除语义、隔离红线、旧库迁移、导入导出往返全部实测符合 §24；v1/v1.1/v1.2 的 40 条回归全绿 |

## V1.3 用例表（§24 逐条对齐）

| # | 对应 | 用例 | 结果 |
|:--|:--|:--|:--|
| 60 | §24.1 | 建/移动/清空分组：`bootstrap.groups` = `[{Work:2},{Alpha:1},{Beta:1}]`（**count 降序、同数按名、不含未分组**）；items 带 `group`；未分组计数正确；`PUT group` 后**旧 ETag → 200**（rev 变化），移动/清空后计数即时正确 | ✅ PASS |
| 61 | §24.3 | 重命名：`moved=2` 且全部书签跟着改、响应 `ETag == body.rev`；**重名 409 `group_exists`** 且失败不改数据；空名/纯空格/33 字符 → 400；不存在 → 404；**URL 编码中文分组名**重命名成功（moved 正确、旧名消失） | ✅ PASS |
| 62 | §24.4 | 删除分组：`moved=2`、书签变 `group:''`、未分组计数 2、其它分组不受影响、`ETag == body.rev`；重复删除/不存在 → 404；中文分组名编码删除 `moved=1` | ✅ PASS |
| 63 | §24.5 | **隔离红线**：B 对 A 独有分组 PUT/DELETE → 404；A/B 同名分组 `Shared` 各自重命名/删除只动自己 1 条；之后 A 的 `groups`/`items`/ETag **deepEqual 一字不变**；B 的 groups 不含 A 的分组、响应无 A 书签；未登录分组接口 401 | ✅ PASS |
| 64 | §24.8 | `group` 33 字符 → 400 `invalid_group`（POST/PUT 都测）、恰好 32 允许、纯空格 → `''`、`'  Work  '` → `'Work'`、**非字符串 400 不 500**、中文+emoji 允许 | ✅ PASS |
| 65 | §24.6 | **旧库迁移**：自建 v1.2 结构库（无 `group_name`，含 scrypt 密码、有效会话、2 条带 clickCount/tags/lastClickedAt 的书签、2 个邀请码）→ 启动后旧会话 200、旧书签 2 条且 `group===''`、旧字段逐项校验、邀请码保留且 `usedBy` 正确、`PRAGMA table_info` 出现 `group_name`、可新建带 group 的数据；**二次启动幂等**；直接读库确认旧行 id/click_count 未被改写 | ✅ PASS |
| 66 | §24.7 | 导入导出往返：导出 HTML 含 `<H3>Work</H3>`/`<H3>中文组</H3>` 文件夹 → 新用户导入 4 条后 url→group 完全一致（含标签/标题），未分组那条仍为空；JSON 导出每项带 `group` 且往返一致；**嵌套文件夹取最内层 H3**（Inner/Outer/根层三种归属都断言）；无 H3 旧 HTML 全部未分组且 `groups:[]`；**超长分组名导入降级为未分组且不报错** | ✅ PASS |
| 67 | §24.9 | `/api/version` 的 `assets` 不因用户数据变化而变；group 重命名/删除后**旧 ETag → 200**、最新 ETag → 304 空 body | ✅ PASS |

**§24.9 全量回归：v1 15 + v1.1 13 + v1.2 12 = 40 条在同一轮 `node --test tests/` 中全部通过。**

## V1.3 关键证据

### 旧库迁移（§24.6，Lead 特别关注）

```
旧库模板（v1.2 结构，bookmarks 无 group_name）：/tmp/qa-v13-legacy-v12-template
  users=1  sessions=1  bookmarks=2  invites=2 ；旧书签含 click_count=7 / is_favorite=1 / tags=["旧标签"] / last_clicked_at
启动后：
  GET /api/auth/me            → 200 {"user":{"name":"legacy_user",...}}（旧会话 token 仍有效）
  GET /api/bookmarks          → 2 条，group 全为 ''，上面四个字段逐项校验通过
  GET /api/invites（站长）     → LEGA-CY22 / LEGA-CY33 都在，LEGA-CY33.usedBy == 旧用户 id
  PRAGMA table_info(bookmarks)→ 含 group_name
  POST /api/bookmarks {group:'迁移后新组'} → 201，groups 里出现该分组
再启动第二次（幂等）→ 3 条书签、分组仍在、旧会话仍可用
直读库：旧书签 id=1,2 未变，click_count 仍为 7
```

> 复现方法（给 Lead/运维）：`node tests/make-v12-db.mjs /tmp/qa-legacy-v12` →
> `PORT=8097 DATA_DIR=/tmp/qa-legacy-v12 CONFIG_FILE=/tmp/qa-legacy-v12/config.json node server.js`。
> 模板库 `/tmp/qa-v13-legacy-v12-template` 已按要求保留（每次用例只对它的副本做迁移）。
> 另：我另做了一次**生产库只读副本演练**（复制 `data/app.db` + `-wal` 到 /tmp 再启动）——副本启动正常、`users/sessions/bookmarks/invites` 计数与迁移前完全一致、`/api/version` 与 `/api/auth/config` 正常；但该副本里**已经有 `group_name` 列**（说明生产实例在 02:37 已完成迁移）。演练完成后副本（含站长数据）已删除。

### 分组排序 / 计数 / rev

```
5 条书签：Work×2、Alpha×1、Beta×1、未分组×1
groups → [{"name":"Work","count":2},{"name":"Alpha","count":1},{"name":"Beta","count":1}]
把 Alpha 那条移到 Work → groups Work=3，旧 ETag 返回 200（200 而非 304 → rev 含 group_name）
清空该条 group → Work 回到 2，未分组 2
```

### 重命名 / 删除 / 隔离

```
PUT /api/groups/Work {name:'Office'}      → 200 {"moved":2,"rev":"…"}，2 条书签全变 Office，groups=[Office:2,Alpha:1]
PUT /api/groups/Office {name:'Alpha'}     → 409 {"error":{"code":"group_exists"}}，数据未变
PUT /api/groups/Office {name:''}          → 400；{name:'   '} → 400；{name:'x'*33} → 400
PUT /api/groups/NoSuchGroup               → 404
PUT /api/groups/%E4%B8%AD%E6%96%87%E5%88%86%E7%BB%84 {name:'新中文名'} → 200 moved=1
DELETE /api/groups/Temp                   → 200 {"moved":2}，两条变未分组，groups 只剩 Keep
DELETE /api/groups/Temp（再次）            → 404
B: PUT/DELETE /api/groups/A私有组          → 404；A 的 groups/items/ETag 与操作前 deepEqual 完全一致
B: PUT /api/groups/Shared {name:'B改名'}   → 200 moved=1（只动 B 自己）；A 的 Shared 仍 1 条
```

### 导入导出（分组无损）

```
导出 HTML：<DT><H3>Work</H3><DL>…W1、W2…</DL> ；<DT><H3>中文组</H3><DL>…C1…</DL> ；未分组的 U1 在根 DL
新用户导入 → imported=4，url→group 映射与源用户完全一致（Work/Work/中文组/''），标签与标题也一致
JSON 导出：每个 bookmark 都带 group 字段；JSON 导入后同样一致
Chrome 嵌套：Outer > (nested, Inner > deep, sibling) → deep=Inner、nested/sibling=Outer、root=''
无 H3 旧 HTML → 全部未分组、groups=[]
H3 名 36 字符 → 导入成功（1 条），该条 group=''（按未分组）
```

## V1.3 缺陷与风险

### 阻断级：0 条。一般级：0 条。

### 建议级（不阻断）

| 编号 | 内容 | 位置 | 建议 |
|:--|:--|:--|:--|
| V1.3-S1 | 分组名允许 `/ ? # %` 等 URL 敏感字符；实测 `PUT/DELETE /api/groups/d%2Fe` 正常（编码后 200），但前端若用分组名拼 URL 忘记 `encodeURIComponent` 会 404 | `src/api.js` 分组路由 / 前端 | 建议 SPEC 明确「URL 中的分组名必须整体 `encodeURIComponent`」，前端统一走一个 helper；或限制分组名不允许 `/` |
| V1.3-S2 | 重命名到**同名**返回 `200 {"moved":0}`（幂等），SPEC 未定义该情形 | `src/api.js apiRenameGroup` | 行为合理，建议 SPEC 补一句「同名视为成功、moved=0」，避免前端误判 |
| V1.3-S3 | `/api/version` 的 `api` 字段仍为 `"1.2"`（v1.3 未 bump；SW 用的是 `assets` 指纹，功能无影响） | `src/version.js API_VERSION` | 可选：下次发版把 `api` 同步成 "1.3"，便于日志/排障区分版本 |
| V1.3-S4 | 导入时文件夹名 >32 会**静默降级为未分组**（SPEC 允许"截断或跳过"），用户不会收到提示 | `src/import.js` | 建议导出端保证分组名 ≤32（本系统导出必然满足），外部 Chrome HTML 的超长文件夹名可接受降级；如要更友好可在导入结果里返回 `skippedGroups` 计数 |
| V1.3-S5 | 生产实例在 02:37 已完成迁移（副本验证 `group_name` 已存在）；迁移是幂等 ALTER，但**不可逆** | 部署 | 建议 Lead 重启前保留一份 `data/app.db` 备份（`backups/` 目录已有先例），回滚只能靠备份 |

## V1.3 测试资产增补

| 文件 | 说明 |
|:--|:--|
| `tests/v13.test.mjs` | 60–67：分组 CRUD/排序/rev、重命名与删除、隔离红线、校验、旧库迁移、导入导出往返、version/304 前沿 |
| `tests/lib/legacy-db.mjs` | 造 v1.2 结构旧库（幂等，自带 `/tmp` 护栏），测试与运维复现共用 |
| `tests/make-v12-db.mjs` | CLI：`node tests/make-v12-db.mjs /tmp/qa-legacy-v12` 生成旧库并打印旧会话 Cookie/账号，便于一键复现迁移问题 |
| 保留工件 | `/tmp/qa-v13-legacy-v12-template`（v1.2 旧库模板 + `legacy-info.json`），按 Lead 要求**不删除** |

## V1.3 版本快照（sha256 前 16 位，跑测期间未变）

| 文件 | sha256 |
|:--|:--|
| `server.js` | `ad99648146f75e66` |
| `src/api.js` | `bead190b190da2ee` |
| `src/db.js` | `af4f3728d184eb1c` |
| `src/import.js` | `26a1e0f9a3b177ed` |
| `src/validate.js` | `9293e59da220966e` |
| `src/http.js` | `a0d62afe83487e60` |
| `src/version.js` | `cff75691a661d41f` |

> 未变动：`src/auth.js` `src/config.js` `src/favicon.js` `src/htmlutil.js` `src/invites.js` `src/static.js`（哈希同 v1.2 章节）。

## V1.3 复核记录（测试自身修正，非产品缺陷）

1. 「重命名超长」按 SPEC 只断言 400、不锁错误码（Lead 已确认口径：实现统一 `invalid_group`，测试不因此误报）。
2. 「`group` 非字符串」只断言 400 且不 5xx（SPEC 未规定具体 code）。
3. 迁移用例最初把旧库造完即删；按要求改为「模板库保留 + 用例只用副本迁移」，模板不会被测试改动。
4. 边界补测（未写进固定用例，作为报告证据）：分组名含 `/ ? # %`、emoji、空格、32 字符上限、重命名到同名 —— 全部行为正常，无 5xx。

---

**v1.3 最终结论：可以上线。** 分组功能的 CRUD、`bootstrap.groups` 排序与计数、`rev` 纳入 `group_name`、重命名（`moved`/409/400/404/中文编码）、删除（`moved`/未分组计数）、**跨用户隔离红线**（含同名分组）、**v1.2 旧库幂等迁移**、HTML/JSON 分组无损往返（含 Chrome 嵌套取最内层、旧 HTML 全未分组）全部实测通过；v1/v1.1/v1.2 的 40 条回归全绿。上线只需沿用既有部署前置项（P-1 反代覆盖 XFF/XFP、S-3 删除前端自测文件、D-1 站点与证书、反代不缓存 `/api/*`），并建议重启前先备份 `data/app.db`（V1.3-S5）。

---

# v1.4 验收：拖拽排序（服务端部分）

- 依据：`SPEC.md`「v1.4 增补」§25–§29（2026-11-13 版）
- 测试时间：2026-11-13 04:05–04:18 UTC（两轮全量 04:13、04:16，均 54/54，92.4s / 90.2s；两轮期间后端代码哈希未变）
- 被测版本：`server.js` + `src/{api,db}.js`（sha256 见文末快照）
- 覆盖范围：§29 的 **1/2/3/4/9 服务端部分**；§29.5/6/7/8（鼠标/触屏拖拽、长按、自动滚动、Alt+↑↓、模式限制）属 frontend-ui 的 Chromium 实测项，不在本报告结论内。

## V1.4 结论摘要

| 指标 | 结果 |
|:--|:--|
| 全量用例 | **54 / 54 通过，0 失败 0 跳过**（v1 15 + v1.1 13 + v1.2 12 + v1.3 8 + v1.4 6），90–92s |
| 稳定性 | 连续两轮全量均 54/54；两轮期间后端代码哈希未变 |
| v1.4 阻断缺陷 | **0 条** |
| v1.4 一般缺陷 | **0 条** |
| 建议项 | 5 条（V1.4-S1～S5，均不阻断） |
| **旧库迁移（上线前必看）** | ✅ **通过**：v1.3 结构库（有 `group_name`、无 `sort_order`）启动后自动加列，旧数据 `sortOrder=0`、旧会话/分组/邀请码全部保留、`sort_order` 索引已建、按 `createdAt DESC` 兜底有序、二次启动幂等。复现库保留在 `/tmp/qa-v14-legacy-v13-template` |
| 能否上线 | **可以上线**。reorder、新建/导入顺序、导出顺序、隔离与迁移全部符合 §27/§29；48 条历史回归全绿 |

## V1.4 用例表（§29 服务端部分）

| # | 对应 | 用例 | 结果 |
|:--|:--|:--|:--|
| 70 | §29.1 | `PUT /api/bookmarks/reorder`：[b2,b1,b3] → 200 `updated:3` + `rev`，`ETag == "rev"`；`items` 顺序与数组一致且 `sortOrder` 恰为 `[0,1,2]`；旧 ETag → **200**、最新 ETag → **304 空 body** | ✅ PASS |
| 71 | §29.1 | 校验：未登录 401；`order` 非数组/字符串/对象/null/数字、元素为字符串/负数/**0**/小数/null、长度 2001 → 全部 **400 `invalid_order`**（无 5xx）；长度恰 2000 → 200；**混入他人 id 与不存在 id → 静默忽略**（`updated=2` 只算自己的），B 的 items 与 ETag **deepEqual 一字不变**；B 自己重排不影响 A | ✅ PASS |
| 72 | §29.2 | 新建书签落在**最前**（`sortOrder` 最小，连续三次验证）；导入 3 条 → **追加末尾**且 `sortOrder` 按文件内顺序递增（再导入 2 条继续追加）；空库导入同样保持文件顺序 | ✅ PASS |
| 73 | §29.3 | **旧库迁移**：v1.3 结构库（无 `sort_order`）→ 旧会话 200、3 条旧书签 `sortOrder=0`、旧分组（工作×2）保留、邀请码 2 个保留、`PRAGMA` 出现 `sort_order` 列且有索引、排序按 `createdAt DESC` 兜底、迁移后 reorder 可用、**二次启动幂等且顺序保留**、直读库确认 `click_count`/`group_name` 未被改写 | ✅ PASS |
| 74 | §29.4 | 导出顺序：JSON `bookmarks[]` 按全局 `sortOrder`（w2→u2→w1→u1 且每项带 `sortOrder`）；HTML 中 `Work` 文件夹内按 sortOrder（w2→w1）、根层未分组按 sortOrder（u2→u1）；**HTML 往返**后新用户分组内相对顺序一致；**JSON 往返**后全局顺序一致 | ✅ PASS |
| 75 | §29.6 | `items` 都带数值 `sortOrder`；reorder 后 `groups`/`tags`/`stats` 内容 deepEqual 不变、每条的 title/group/tags/clickCount 未被改动；`/api/tags` 的 ETag 在仅改顺序时保持不变 | ✅ PASS |

**§29.9 全量回归：v1 15 + v1.1 13 + v1.2 12 + v1.3 8 = 48 条在同一轮 `node --test tests/` 中全部通过。**

## V1.4 关键证据

### reorder 语义（§27）

```
前置：3 条书签 b1,b2,b3（新建落最前 → 实际顺序 b3,b2,b1）
PUT /api/bookmarks/reorder {"order":[b2,b1,b3]}
  → 200 {"updated":3,"rev":"…"}，ETag == "rev"
GET /api/bookmarks → items = [b2,b1,b3]，sortOrder = [0,1,2]
旧 ETag → 200（rev 含 sort_order）；最新 ETag → 304，body 0 字节

校验（全部 400 invalid_order，无 5xx）：
  {} / {"order":"12,13"} / {"order":{}} / {"order":null} / {"order":12}
  {"order":[id,"2"]} / [id,-1] / [id,0] / [id,1.5] / [id,null]
  {"order":[2001 个 id]}      → 400；恰好 2000 个 → 200

越权/不存在 id 静默忽略：
  A: reorder [a1, b1, b2, 9999999, a2] → 200 updated=2
  A 顺序 [a1,a2]；B 的 items 与 ETag deepEqual 未变
```

### 新建 / 导入顺序（§29.2）

```
新建 b1,b2,b3 → 顺序 [b3,b2,b1]（每条新书签 sort_order = 当前最小 - 1）
导入 imp1,imp2,imp3 → 顺序 [b3,b2,b1,imp1,imp2,imp3]，imp.sortOrder 严格递增且 > 已有书签
再导入 imp4,imp5 → 追加为 [ … , imp4, imp5]
空库用户导入 → 严格保持文件内顺序
```

### 旧库迁移（§29.3，上线前必看）

```
模板：/tmp/qa-v14-legacy-v13-template（v1.3 结构：有 group_name，无 sort_order；
      含旧会话 token、3 条旧书签（其中 2 条分组=工作）、2 个邀请码）
启动后：
  GET /api/auth/me            → 200（旧会话仍有效）
  GET /api/bookmarks          → 3 条，全部 sortOrder=0；groups 里「工作」=2
  全部 sortOrder 相等 → 按 createdAt DESC 兜底（§28.4）
  PRAGMA table_info(bookmarks)→ 含 sort_order
  sqlite_master 索引          → 存在 sort_order 索引
  GET /api/invites            → 2 个邀请码仍在
  reorder [id3,id2,id1]       → 200 updated=3，顺序生效
再次启动（幂等）→ 旧会话 200、顺序保留、sortOrder 正常
直读库 → 旧 click_count=7、group_name='工作' / '' 均未被改写
```

> 复现命令：`node tests/make-v12-db.mjs` 造的是 v1.2 库；v1.3 库模板由
> `tests/lib/legacy-db.mjs` 的 `createV13Database()` 生成（测试运行时会 `ensureV13Template()` 确保它存在）。
> 生产迁移前建议先备份 `data/app.db`；迁移日志会打到 stderr（`[bookmarks] 数据库迁移：…`），可用 `journalctl -u bookmarks` 确认。

### 导出顺序（§29.4）

```
全局自定义顺序 [w2, u2, w1, u1]（w*=Work 分组，u*=未分组）
JSON 导出：bookmarks[] = [w2, u2, w1, u1]（每项带 sortOrder）
HTML 导出：<H3>Work</H3> 文件夹内 = [w2, w1]；根层未分组 = [u2, u1]
HTML 往返（新用户 C 导入）：Work 内 [w2,w1]、未分组 [u2,u1] 一致
JSON 往返（新用户 D 导入）：全局 [w2,u2,w1,u1] 一致
```

## V1.4 缺陷与风险

### 阻断级：0 条。一般级：0 条。

### 建议级（不阻断）

| 编号 | 内容 | 位置 | 建议 |
|:--|:--|:--|:--|
| V1.4-S1 | `order` 里出现**重复 id** 时实现按下标先到先得（`seen` 去重，后出现的重复项索引被跳过）；SPEC 未定义该情形 | `src/db.js reorderBookmarks` | 行为合理，建议 SPEC 补一句「重复 id 只取首次出现」；前端本来也只发唯一 id |
| V1.4-S2 | 被忽略的他人/不存在 id 仍**占用数组下标**（如 `[a1, b1, b2, 9999, a2]` → a2 的 sortOrder=4），导致 sortOrder 不连续 | `src/db.js reorderBookmarks` | 前端只发自己的 id 时无影响；若将来有第三方/多标签并发调用，建议 SPEC 明确「下标即 sort_order、忽略项不压缩」 |
| V1.4-S3 | `order` 长度上限 **2000 是单次请求**，不是书签总数；单用户书签 >2000 时一次拖拽无法全覆盖重排 | `src/api.js MAX_REORDER_ITEMS` | 前端可按批重排（先排可见段）或把上限提到 5000；建议 SPEC 明确分批策略 |
| V1.4-S4 | 导入时 `sort_order = 当前 max + 1` 递增；两个导入请求**并发**时可能读到同一 max，导致顺序并列（随后靠 `createdAt DESC` 兜底） | `src/db.js importBookmarks` | 单用户场景影响极小；若要严格，可在同一事务里 `SELECT MAX` 后再插入（当前导入已在事务内，但两个请求各自事务仍可能交错） |
| V1.4-S5 | 迁移不可逆（`ALTER TABLE ADD COLUMN`），且旧数据 `sort_order` 全为 0 时依赖前端兜底 | `src/db.js migrateBookmarksSchema` | 上线前备份 `data/app.db`（延续 v1.3-S5）；另建议发布说明里告知「首次拖拽会自动建立自定义顺序」 |

## V1.4 测试资产增补

| 文件 | 说明 |
|:--|:--|
| `tests/v14.test.mjs` | 70–75：reorder 语义/校验/越权忽略、新建与导入顺序、v1.3 旧库迁移、导出顺序与往返、bootstrap 字段与旁路接口 |
| `tests/lib/legacy-db.mjs`（扩展） | 新增 `createV13Database()` / `ensureV13Template()`：造 v1.3 结构（有 group_name、无 sort_order）旧库，模板保留在 `/tmp/qa-v14-legacy-v13-template` |
| 保留工件 | `/tmp/qa-v13-legacy-v12-template`（v1.2）与 `/tmp/qa-v14-legacy-v13-template`（v1.3）两份迁移模板，供 Lead 复现 |

## V1.4 版本快照（sha256 前 16 位，两轮跑测期间未变）

| 文件 | sha256 |
|:--|:--|
| `server.js` | `bffef2523a4345e3` |
| `src/api.js` | `59a3e9de507a7d6f` |
| `src/db.js` | `cf6786aae72a32be` |
| `src/http.js` | `529e7a6dbcea337a` |

> 未变动：`src/auth.js` `src/config.js` `src/favicon.js` `src/htmlutil.js` `src/import.js` `src/invites.js` `src/static.js` `src/validate.js` `src/version.js`（哈希同 v1.3 章节）。

## V1.4 复核记录（测试自身修正，非产品缺陷）

1. **v1 的 413 用例抖动**：原先用 `fetch` 真发 21MB，服务端按 `content-length` 提前 413 并关闭连接时，客户端在高并发负载下偶发 `fetch failed`（首轮全量 1/54 失败，定位为测试侧抖动，非产品缺陷）。已改为「声明 `content-length: 21MB`、实际只发 1KB」的确定性触发，实测 ~2–12ms 稳定拿到 413 `payload_too_large`；后续两轮全量均 54/54。
2. 清理了导出 HTML 解析器的草稿实现（改为单一 `parseExportTree()`，按 `<DL>/<H3>/<A>` 词法追踪最内层文件夹名）。

---

**v1.4 最终结论：可以上线（服务端）。** `PUT /api/bookmarks/reorder` 的下标语义、`updated` 计数、越权/不存在 id 静默忽略、全部 `invalid_order` 校验分支、`rev` 随顺序变化、新建落最前、导入追加末尾保序、导出（HTML 分组内 / JSON 全局）按 `sortOrder`、**v1.3 旧库幂等迁移**全部实测通过，48 条历史回归全绿。浏览器侧的 §29.5/6/7/8（鼠标/触屏拖拽、长按 250ms、快速滑动不误触、Alt+↑↓、非自定义模式限制）需 frontend-ui 在 Chromium 实测后合并结论。上线沿用既有部署前置项，建议先备份 `data/app.db`。

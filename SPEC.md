# 个人书签站 SPEC (v1)

> 站点域名：https://aws.391520.xyz ｜ 部署位置：1Panel → OpenResty 反代 → 127.0.0.1:8090
> 本文件是前后端唯一的接口契约。任何一方要改契约，必须先改这里，并通知 Lead。

## 1. 产品目标

给**一个重度使用者**（站长本人）做最好用的自建书签页：
- 打开就是全部书签，**搜索零延迟**（数据一次性加载 + 前端即时过滤）。
- **键盘优先**：`/` 或 `Ctrl+K` 聚焦搜索，`Esc` 清空，`Enter` 打开第一条结果。
- 一眼能看出是哪个网站（favicon），点一下就跳转。
- 浏览器导出的书签 HTML **能直接导入**（这是真用的前提）。
- 收藏（置顶常用）、标签、最近/最常排序。
- 手机上也能用。

服务对象只有站长一人；**其他人可以自行注册使用，但数据必须完全隔离**（任何人看不到别人的书签、标签、统计）。

## 2. 技术约束（硬性）

- Node.js 24，ESM，**零 npm 依赖**（只用 `node:` 内置模块）。禁止引入任何第三方包。
- 数据库：`node:sqlite` 的 `DatabaseSync`，文件 `/root/bookmarks/data/app.db`。
- 前端：原生 HTML/CSS/JS（ES modules），**无构建步骤、无 CDN、无外部字体/图标库**。
  图标用内联 SVG 或系统 emoji/字符。
- 监听 `127.0.0.1:8090`（env `PORT`/`HOST` 可覆盖）。静态文件与 API 同一个 server。
- 代码注释与界面文案：中文界面，代码注释中文或英文均可。

## 3. 目录与归属（改别人目录 = 冲突）

```
/root/bookmarks/
├── SPEC.md            Lead 维护
├── server.js          后端：HTTP 入口、路由、静态托管        [arch-backend]
├── src/               后端：db.js / auth.js / import.js / favicon.js  [arch-backend]
├── public/            前端：index.html / app.js / style.css / login.html ...  [frontend-ui]
├── tests/             QA：node:test 用例                        [qa-security]
└── data/              运行时生成（app.db、favicons/），不要提交
```

## 4. 数据模型

```sql
users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,          -- scrypt: "<saltHex>:<hashHex>"
  created_at INTEGER NOT NULL       -- epoch ms
);

sessions(
  token TEXT PRIMARY KEY,           -- 32 字节随机 hex
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

bookmarks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',  -- JSON 字符串数组，小写去重
  is_favorite INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_clicked_at INTEGER
);
CREATE INDEX idx_bookmarks_user ON bookmarks(user_id);
CREATE UNIQUE INDEX idx_bookmarks_user_url ON bookmarks(user_id, url);
```

## 5. 认证与隔离

- 注册/登录用 `name` + `pass`。用户名 3–32 字符（字母数字下划线中文），密码 ≥ 8 字符。
- 密码：`node:crypto` `scryptSync(pass, salt, 64)`，常量时间比较。
- 会话：随机 32 字节 token 存 `sessions` 表，Cookie 名 `bm_session`，
  `HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`（30 天）；HTTPS 下加 `Secure`
  （用 `X-Forwarded-Proto` 判断）。
- **隔离铁律**：所有 bookmark 读写 SQL 必须带 `WHERE user_id = ?`，
  `user_id` 只能来自会话，**绝不接受请求体/查询参数里的 user id**。
  访问别人的 id 一律返回 404（不是 403，避免探测）。
- 登录限速：内存计数，同一 IP 10 次/分钟失败后返回 429。
- 第一个注册的用户就是站长（`isOwner`），其余是普通用户；功能上完全对等，只是 `GET /api/auth/me` 里多一个标记。

## 6. API 契约

统一：JSON 请求/响应，UTF-8。错误统一 `{"error":{"code":"...","message":"中文说明"}}` + 合适 HTTP 状态码。
Cookie 会话；除 `/api/auth/*` 与静态资源外，未登录一律 401 `{"error":{"code":"unauthorized"}}`。

| 方法 | 路径 | 请求 | 响应 |
|:--|:--|:--|:--|
| POST | `/api/auth/register` | `{name,pass}` | 200 `{user:{id,name,isOwner}}` + Set-Cookie |
| POST | `/api/auth/login` | `{name,pass}` | 200 `{user}` + Set-Cookie |
| POST | `/api/auth/logout` | – | 204，清 Cookie |
| GET | `/api/auth/me` | – | 200 `{user}` / 401 |
| GET | `/api/stats` | – | `{total:int, tags:int, clicks:int, users:int}` |
| GET | `/api/bookmarks` | – | 200 `{items:[Bookmark]}`（当前用户全部，按 `created_at DESC`） |
| POST | `/api/bookmarks` | `{url,title?,description?,tags?}` | 201 `{item}`；URL 已存在 → 409 `conflict` |
| PUT | `/api/bookmarks/:id` | `{url?,title?,description?,tags?,is_favorite?}` | 200 `{item}` / 404 |
| DELETE | `/api/bookmarks/:id` | – | 204 / 404 |
| POST | `/api/bookmarks/:id/visit` | – | 200 `{item}`（`click_count+1`，刷新 `last_clicked_at`） |
| GET | `/api/tags` | – | 200 `{tags:[{name,count}]}` 按 count 降序 |
| POST | `/api/import` | `{format:"html"\|"json", data:"<文本>"}` | 200 `{imported:int, skipped:int}` |
| GET | `/api/export?format=html\|json` | – | 附件下载（`Content-Disposition`） |
| GET | `/api/favicon?u=<encodeURIComponent(url)>` | – | 图片字节流（缓存 30 天）/ 404 |

`Bookmark`：
```json
{"id":12,"url":"https://example.com","title":"示例","description":"",
 "tags":["工具","阅读"],"isFavorite":false,"clickCount":3,
 "createdAt":1762000000000,"updatedAt":1762000000000,"lastClickedAt":null}
```

**校验规则**
- `url`：只允许 `http://` / `https://`；自动补 `https://`（用户粘贴 `example.com` 时）；最长 2048。
- `title`：为空则用 hostname；最长 300。`description` 最长 2000。`tags` 最多 20 个，单个最长 24，去重、小写比较但保留原文。
- 导入 HTML：解析 Netscape bookmark 格式 `<DT><A HREF="..." ADD_DATE="...">标题</A>`（含 `TAGS=` / `<DD>` 描述可选），
  相对 `javascript:` / `place:` 伪协议跳过并计入 skipped；同用户重复 URL 计入 skipped 不报错。
- 导入上限：单次 ≤ 5000 条，请求体 ≤ 20MB（超出 413）。

**favicon**：服务端抓 `https://<host>/favicon.ico`（3 秒超时，跟随跳转 ≤3 次），
可选解析 HTML `<link rel="icon">`；结果按 host 存 `data/favicons/<sha256(host)>.bin` 并缓存 30 天。
只允许 http/https，禁止访问内网/环回地址（127.0.0.0/8、10/8、172.16/12、192.168/16、169.254/16、::1、localhost）。
抓取失败 → 404，前端用首字母色块兜底。

## 7. 前端要求

- 两个页面：`/` 主应用（未登录跳 `/login`），`/login` 登录+注册。
- 主界面布局：左侧标签栏（全部 / 收藏 / 各标签 + 计数），顶部搜索框 + 排序下拉 + 「＋ 添加」，
  主区书签卡片网格（响应式：桌面 3–5 列，手机 1–2 列）。
- 卡片：favicon（失败显示首字母色块）、标题、域名、描述（两行截断）、标签 chips、
  操作（编辑 / 删除 / 收藏星 / 复制链接）。点击卡片标题在新标签页打开并 `POST .../visit`。
- **交互细节（验收重点）**
  - 搜索：输入即时过滤（标题/URL/描述/标签，空格分词 AND），显示命中数；`Esc` 清空；
    `Enter` 打开第一条；上下键在结果间移动焦点。
  - 添加/编辑用弹窗，`Ctrl+Enter` 保存，`Esc` 关闭；保存后列表即时更新，无需刷新。
  - 删除要二次确认；全部提示用轻量 toast（右上角，2.5 秒消失）。
  - 空状态有引导（「粘贴一个网址开始」/ 导入按钮）。
  - 拖拽排序**不做**（v1 范围外）。
- 主题：CSS 变量，深/浅色切换按钮，存 `localStorage`，默认跟随 `prefers-color-scheme`。
- 无框架、无构建；`public/` 直接由 server 静态托管（`index.html` 对 `/`，`/login` 回退同一 SPA 或独立页面）。

## 8. 验收标准（QA 按此写用例）

1. 未登录访问 `/` → 跳转登录页；`/api/bookmarks` → 401。
2. 注册 A、B 两个用户：A 加 3 条书签，B 登录后 `GET /api/bookmarks` 只能看到 0 条；
   B 用 A 的 bookmark id 直接 `PUT`/`DELETE`/`visit` → 404，且 A 的数据不变。
3. 同一 URL 重复添加 → 409；不同用户可加同一 URL。
4. 搜索/排序/收藏/标签计数逻辑正确；`visit` 后 `clickCount` 递增。
5. 导入 Chrome 导出的 HTML（≥3 条，含嵌套文件夹）→ 条数正确，重复导入只增新增。
6. 导出 HTML 再导入到新用户 → 数据一致（除 id/时间）。
7. 注入用例：`title` 含 `<img src=x onerror=alert(1)>` → 前端只当文本渲染，不执行。
8. `PUT /api/bookmarks/abc`（非数字 id）、超长字段、`file://` 协议 → 400，不 500。
9. favicon 代理拒绝 `http://127.0.0.1:7888/` 等内网地址。
10. 密码错误 5 次后仍能登录正确密码；连续错误触发 429。

## 9. 交付

- 后端：`node server.js` 可跑；`node --test tests/` 全绿。
- 前端：`curl http://127.0.0.1:8090/` 返回页面；无 404 资源、无控制台报错。
- QA 出一份 `tests/REPORT.md`：用例 → 结果 → 缺陷列表。

---

# v1.1 增补：注册模式与邀请码（2026-11-12）

> 站长决定：**不接邮件服务器**（不做邮箱验证、不做邮件重置）。账号唯一凭据仍是「用户名 + 密码」。
> 真实需求是两件事：① 忘记密码不能等于丢数据 ② 注册入口不能被爬虫刷空号。
> 因此新增：**邀请码注册** + **站长重置密码 CLI**。本节为 v1.1 契约，与前面章节冲突时以本节为准。

## 10. 注册模式

| 模式 | 行为 |
|:--|:--|
| `open` | 谁都能注册，忽略 `code` 字段 |
| `invite` | **默认值**。注册必须带有效且未被使用的邀请码 |
| `closed` | 关闭注册，注册接口返回 403 `register_closed` |

- 配置来源优先级：环境变量 `REGISTER_MODE` > `config.json` > 默认 `invite`。
- `config.json` 路径：环境变量 `CONFIG_FILE`，默认 `/root/bookmarks/config.json`；文件形如 `{"registerMode":"invite"}`。
  文件不存在 / 解析失败 / 值非法 → 回落默认 `invite`，并在 stderr 打一行 warning（不要崩）。
- 服务启动时读取一次即可（模式变更需重启进程）。

## 11. 数据模型增补

```sql
invites(
  code       TEXT PRIMARY KEY,      -- 8 位大写字母数字，形如 "AB3D-7K9P"（去掉易混字符 0 O 1 I L）
  created_at INTEGER NOT NULL,      -- epoch ms
  created_by INTEGER,              -- 用户 id；NULL 表示命令行生成
  note       TEXT NOT NULL DEFAULT '',
  used_by    INTEGER,              -- NULL = 未使用
  used_at    INTEGER
);
CREATE INDEX idx_invites_used ON invites(used_by);
```

## 12. 新增 API

| 方法 | 路径 | 请求 | 响应 |
|:--|:--|:--|:--|
| GET | `/api/auth/config` | – | 200 `{"registerMode":"invite"\|"open"\|"closed"}`（**公开，免登录**） |
| POST | `/api/auth/register` | `{name,pass,code?}` | 见下 |
| GET | `/api/invites` | – | 200 `{"items":[Invite]}`，按 `created_at DESC`；**非站长 404** |
| POST | `/api/invites` | `{note?}` | 201 `{"invite":Invite}`；**非站长 404** |
| DELETE | `/api/invites/:code` | – | 204（仅能删**未使用**的码，已使用 → 400 `invite_used`）；**非站长 404** |

`Invite`：
```json
{"code":"AB3D-7K9P","createdAt":1762000000000,"note":"给老王","usedBy":3,"usedAt":1762000000000}
```
`usedBy` / `usedAt` 未使用时为 `null`。**响应里不含用户名**（避免通过邀请码列表探测他人账号名）。

> **约定（QA V1.1-S1）**：`/api/invites` 三个接口对**未登录**与**非站长**一律返回 **404**（不是 v1 通用的 401，也不是 403）。这是有意的：不向任何人暴露「该接口存在」或「你不是站长」的信号。

**`POST /api/auth/register` 错误码**（`400`，除特别标注）：

| code | 场景 |
|:--|:--|
| `invite_required` | invite 模式下未带 `code` |
| `invite_invalid` | 码不存在 / 格式不对 / 已被使用（已使用的码也算 invalid，不额外暴露"存在但已用"） |
| `user_exists` | 用户名已存在（HTTP 409）。**这是唯一权威 code**：v1 现有实现 `src/api.js` 已经在用 `user_exists`，前端 `public/login.js` 也兼容旧的 `name_taken` 别名；不要新增别名。校验顺序：**先校验邀请码再校验用户名** |
| `register_closed` | closed 模式（**403**） |

**校验顺序**（必须照此实现，否则会泄漏信息）：模式判断 → 邀请码校验 → 用户名字段格式 → 用户名唯一 → 落库（邀请码标记已用 + 建用户 + 建会话 **在同一个事务里**，避免并发双击把同一个码用两次）。

**码格式**：4 位 + `-` + 4 位大写字母数字，字符集 `ABCDEFGHJKMNPQRSTUVWXYZ23456789`（**31 字符**：A–Z 去掉 I/L/O 剩 23 个 + 数字 2–9 共 8 个；去掉 `0 O 1 I L` 这些易混字符）。
服务端接受大小写、允许省略横杠；存储与展示统一为大写带横杠形式。

## 13. 命令行工具（`tools/`，零依赖，复用 `src/db.js` / `src/auth.js`）

| 命令 | 行为 |
|:--|:--|
| `node tools/invite.js` | 生成 1 个邀请码并打印（`--count N` 生成多个，`--note "备注"`） |
| `node tools/invite.js --list` | 打印全部邀请码表格（码 / 状态 / 备注 / 时间），已用的标注使用者 id |
| `node tools/reset-password.js <用户名> [新密码]` | 重置密码；不传新密码则生成 16 位随机密码并打印。**同时删除该用户全部会话**（改完必须重新登录）。成功后打印用户名 + 新密码 |
| `node tools/register-mode.js <open\|invite\|closed>` | 写 `config.json` 并 `systemctl restart bookmarks`（失败只告警不报错），然后打印当前模式与生效方式 |
| `node tools/users.js` | 列出所有用户（id / 用户名 / 注册时间 / 书签数），**不打印密码** |

通用要求：任一工具参数错误 → 打印用法并 `process.exit(1)`；操作成功 → `exit 0`。所有工具都必须能**在服务运行时**安全执行（SQLite WAL 多连接没问题），并且**不得**修改 `data/` 之外的东西（`register-mode.js` 写 `config.json` 属例外）。

## 14. 前端增补

**登录页 `/login`**
- 进页面先 `GET /api/auth/config`：
  - `invite` → 注册表单多一个「邀请码」输入框（必填、自动转大写、允许粘贴带横杠/空格/小写）；提示文案「向站长索取邀请码」。
  - `open` → 不显示邀请码框。
  - `closed` → 隐藏「注册」切换入口，注册 tab 位置显示「本站已关闭注册」，登录仍可用。
- 邀请码相关错误（`invite_required` / `invite_invalid`）必须显示成中文字段错误，不能弹原始 code。

**主应用（仅站长可见）**
- 账户菜单里多一项「邀请码」，打开弹窗：
  - 列表：码（等宽字体 + 一键复制）、备注、状态（未使用 / 已使用 + 时间）
  - 未使用的条目可「撤销」（DELETE）
  - 底部「生成新邀请码」按钮 + 备注输入框；生成后新码高亮并自动复制到剪贴板（复制失败则静默）
  - 空状态：「还没有邀请码，点下面生成一个」
- 非站长（`isOwner:false`）**不显示**这个入口，且即使直接调接口也应当 404（后端已保证）。

## 15. v1.1 验收标准（QA 增补）

1. `open` 模式：不带 code 注册成功；带了无效 code 也成功（被忽略）。
2. `invite` 模式：不带 code → 400 `invite_required`；乱码 → 400 `invite_invalid`；有效码 → 200 且 `usedBy/usedAt` 被写入。
3. **同一个码连用两次**（并发 `Promise.all`）→ 只成功一个，另一个 400 `invite_invalid`；`invites` 表只有一条 used 记录。
4. `closed` 模式：→ 403 `register_closed`。
5. 校验顺序：invite 模式下「用户名已存在 + 邀请码无效」→ 返回 `invite_invalid`（不泄漏用户名已存在）。
6. 非站长访问 `GET/POST/DELETE /api/invites` → **404**（不是 403）；站长可用。
7. 已使用的邀请码 `DELETE` → 400 `invite_used`；未使用的 → 204 且之后用它注册失败。
8. `tools/reset-password.js`：改完旧密码登录 → 401，新密码 → 200，且**改之前签发的会话 token 立即失效**（旧 Cookie 请求 `/api/bookmarks` → 401）。
9. `tools/invite.js` / `--list` / `--count 3` 输出正确；生成的码能被注册接口接受。
10. `tools/register-mode.js` 写出的 `config.json` 能被重启后的进程读到（测试用独立 `CONFIG_FILE` + 独立 `DATA_DIR`、独立端口）。
11. **全量回归**：v1 的 15 条用例仍全绿（尤其 A/B 数据隔离不受邀请码改动影响）。

---

# v1.2 增补：访问性能（浏览器本地缓存优先） (2026-11-12)

> 站长反馈「访问太慢」。实测根因：① 静态资源与 favicon 响应都是 `Cache-Control: no-store`，每次访问全部重下；
> ② 数据接口无 `ETag`，每次都要传全量 JSON；③ 首屏要等 JS 模块瀑布加载完才敢发数据请求。
> 目标：**重复访问首屏不再等网络**；只有增删改/导入这类写操作才必须联网。

## 16. 量化目标

| 场景 | 现状 | 目标 |
|:--|:--|:--|
| 二次访问（SW 已装） | HTML + 11 个 JS + CSS + N 张 favicon 全量重下 | app shell **全部命中本地缓存**，0 字节静态传输 |
| 数据校验 | 每次全量传 JSON | `If-None-Match` → **304，body 0 字节** |
| favicon（同一站点） | 每次访问都重新请求（no-store） | **30 天浏览器缓存**，二次访问零请求 |
| 首屏数据往返 | `/api/bookmarks` + `/api/tags` + `/api/stats` 三个 | **合并成 1 个** bootstrap 请求 |
| 写操作后 | 需再拉一次全量 | 响应直接带新指纹，**不必回拉** |

## 17. 服务端（向后兼容，不破坏现有字段）

### 17.1 `GET /api/bookmarks` 升级为 bootstrap 聚合

200 响应（**新增字段，`items` 语义不变**）：

```json
{"items":[Bookmark],"tags":[{"name":"工具","count":3}],
 "stats":{"total":12,"tags":5,"clicks":30,"users":1},"rev":"<44 字符 base64 指纹>"}
```

- 响应头：`ETag: "<rev>"`、`Cache-Control: private, max-age=0, must-revalidate`
- 请求带 `If-None-Match` 且与当前 rev 相同 → **`304`，无 body**（仍返回 ETag 与 Cache-Control）
- `rev` 计算：对该用户全部书签的 `(id, updatedAt, isFavorite, clickCount)` 排序后 + 标签汇总 做 `sha256`（base64）。
  **必须覆盖**：增/删/改、收藏切换、点击计数、导入、重置密码清会话后不影响 rev（rev 只跟数据有关）。
- `GET /api/tags`、`GET /api/stats` **保留**（兼容与调试用），也各自带 ETag。

### 17.2 写操作直接返回新指纹

- `POST/PUT /api/bookmarks`、`POST .../visit`、`POST /api/import`：响应体在原有基础上加 `"rev"` 字段，并带 `ETag` 头。
- `DELETE /api/bookmarks/:id`：保持 `204`，但**响应头带 `ETag`**（新 rev）。
- 目的：前端写完就地把本地缓存与我方 rev 对齐，**不需要再拉一次全量**。

### 17.3 favicon 缓存头

- 命中/抓取成功：`Cache-Control: public, max-age=2592000, immutable`，`ETag: "<内容 sha256 前 16 位>"`，支持 `If-None-Match` → 304
- 抓取失败（404）：`Cache-Control: public, max-age=3600`（失败也缓存 1 小时，避免反复打远端）
- 内网地址拒绝（SSRF 防护）仍是 404，且不受缓存影响

### 17.4 静态资源缓存头 + 条件请求

- HTML（`/`、`/login`）：`Cache-Control: no-cache`、`ETag`、`Last-Modified`；支持 `If-None-Match` / `If-Modified-Since` → `304`
- CSS/JS/SVG：同上（`no-cache` + `ETag` + `Last-Modified` + 304）
- 说明：**不做长缓存**（文件名无指纹），重复访问由 Service Worker 承担；这样发版即生效，不会出现「改了代码用户看不到」。

### 17.5 新增 `GET /api/version`（公开、免登录）

```json
{"assets":"<public 目录内容聚合指纹>","api":"1.2"}
```

- `assets` **按请求重算**（`public/` 只有 ~20 个文件，`stat` 成本可忽略）：遍历 `public/` 所有文件，对 `路径+大小+mtime` 排序后做 sha256 聚合。这样 `touch` 一个文件就立即生效，不需要重启进程。（QA S2：早期写法是「启动时算一次」，已按实现修正。）
- 用途：Service Worker 用它做**缓存版本号**，发版后自动淘汰旧缓存，不需要手改 `sw.js`。

## 18. 前端

### 18.1 Service Worker（app shell 缓存）

- 新增 `public/sw.js`，scope `/`；`/login` 与 `/` 都注册（`navigator.serviceWorker.register('/sw.js')`，失败静默降级不影响使用）。
- install：预缓存 shell 清单 = `/`、`/login`、`/style.css`、`/theme-boot.js`、`/app.js`、`/login.js`、`/js/*.js`、`/favicon.svg`。
- 策略：
  - **导航请求（HTML）**：`cache-first` + 后台更新（stale-while-revalidate）
  - **同源静态资源**（上面清单里的）：`cache-first` + 后台更新
  - **`/api/*` 一律绕过 SW**（`return;` 不 respondWith），数据新鲜度交给 ETag 与 store
  - 跨域请求一律不拦截
- 版本淘汰：`CACHE_PREFIX = 'bm-<assets 指纹>'`（取自 `/api/version`）；`activate` 时删掉其他前缀的缓存并 `clients.claim()`。
- 离线兜底：导航请求网络失败且无缓存 → 返回一个极简离线页（内联 HTML，中文提示），不白屏。
- 更新提示：检测到新版本激活后，用现有 toast 提示一次「页面已更新，刷新后生效」，**不自动刷新**（避免打断输入）。

### 18.2 数据层：缓存优先 + 条件校验

- `store.js` 已有 localStorage 缓存（key 带 userId）。改造：
  - 冷启动：**立即用缓存渲染**（已有），同时用缓存里的 `rev` 作为 `If-None-Match` 发起 bootstrap 请求
  - `304` → 什么都不做（不重绘、不闪、不打断正在输入的内容）
  - `200` → 更新 store + 缓存（含新 `rev`）+ 增量重绘（保留搜索框内容与滚动位置）
  - 网络失败/超时（3 秒）→ 保持缓存内容，顶部显示一条细提示「离线：正在显示本地缓存」；恢复后自动消失
- 写操作：
  - 乐观更新（现在星标就是），成功后用响应里的 `rev` 更新本地缓存与 etag
  - 失败 → 回滚 + toast
- **隔离铁律不变**：缓存 key 必须含 userId；退出登录必须清缓存；换账号不得看到上一个账号的数据。

### 18.3 首屏模块图（实测修正，与初版相反）

- ~~`index.html` 加 4 个 `<link rel="modulepreload">`~~ → **实测反而更慢**（③④ 每轮 +15~30ms）：它们和 `app.js` 的模块链抢同 6 条 HTTP/1.1 连接，多一轮排队。**已移除，不要再加**。
- **不要往首屏模块图里加静态 import**：`sw-client.js` 曾被 `login.js`/`app.js` 静态 import，使依赖从 6 个变 7 个 → 多一个连接波次（+1 RTT ≈150ms），是「首次冷启动变慢」的真正原因。现已改为 `load` 之后动态 `import()`。
- 一句话规则：**首屏静态依赖保持 ≤6 个；一切非首屏必需的能力（SW 注册、更新检查）都放到 `load` 之后动态加载。**

## 19. 验收标准（QA 增补，用 Chromium 实测）

1. **二次访问**：SW 已安装后刷新，开发者工具 Network 里 app shell 资源全部标 `(ServiceWorker)`/`from cache`，静态资源 network 传输为 0。
2. **数据 304**：带上次 `ETag` 的 `GET /api/bookmarks` 返回 304 且 body 为空；数据变更后同一请求返回 200。
3. **favicon**：同一 host 第二次请求命中磁盘缓存（无网络请求）；响应头 `max-age=2592000, immutable`。
4. **离线**：断网刷新仍能看到上次的书单（只读），有离线提示，无白屏、无未捕获异常。
5. **写后一致**：加/改/删/收藏/导入后，列表立刻正确；另一浏览器上下文（无缓存）看到的数据与之一致（不存在脏缓存）。
6. **缓存隔离**：A 登录后退出，B 登录 → 页面不出现 A 的任何书签/标签/统计。
7. **发版**：改一个 `public/js/*.js` 后，一次刷新即拿到新版本（`/api/version` 的 assets 指纹变化 → SW 淘汰旧缓存）。
8. **性能**：本机 Chromium 二次访问 `DOMContentLoaded` < 300ms，且无静态资源网络请求。
9. **回归**：v1 的 15 条 + v1.1 的 13 条仍全绿（含数据隔离）。

---

# v1.3 增补：分组（一组一书签） (2026-11-13)

> 站长要求「加一个分组功能」。定位：**分组 = 一对多归类**（一个书签最多属于 1 个分组），与现有的**标签 = 多对多**互补。
> 侧栏结构变成：全部书签 / 收藏 / **分组**（含未分组）/ 标签。

## 20. 数据模型

```sql
ALTER TABLE bookmarks ADD COLUMN group_name TEXT NOT NULL DEFAULT '';  -- '' = 未分组
CREATE INDEX IF NOT EXISTS idx_bookmarks_group ON bookmarks(user_id, group_name);
```

- **迁移必须幂等**：启动时用 `PRAGMA table_info(bookmarks)` 检查，缺列才 `ALTER TABLE`；旧库（v1/v1.2）自动升级且数据、会话、邀请码全部保留。
- 规范化：`trim()`，长度 ≤ **32**，允许中文/空格/emoji；空串 = 未分组。**大小写敏感**（但比较前 trim）。
- 一个书签最多 1 个分组；分组不嵌套；分组不需要单独建表（从 `bookmarks.group_name` 派生），**重命名 = 批量 UPDATE**。

## 21. API 变更（向后兼容）

`Bookmark` 增加字段 `"group": ""`（未分组时为空串）。

| 方法 | 路径 | 请求 | 响应 |
|:--|:--|:--|:--|
| POST | `/api/bookmarks` | 增加可选 `group` | 201 `{item, rev}` |
| PUT | `/api/bookmarks/:id` | 增加可选 `group` | 200 `{item, rev}` |
| GET | `/api/bookmarks` | – | bootstrap 增加 **`groups:[{"name","count"}]`**（仅当前用户的、`count` 降序、同数按名称升序；**不含未分组**） |
| PUT | `/api/groups/:name` | `{name:"新名"}` | 200 `{moved:int, rev}`；目标名已存在 → 409 `group_exists`；空/超长 → 400；原分组不存在 → 404 |
| DELETE | `/api/groups/:name` | – | 200 `{moved:int, rev}`（该书签全部变未分组）；不存在 → 404 |

- `:name` 为 URL 编码的分组名（分组名允许 `/ ? # %` 等字符，**前端必须统一 `encodeURIComponent`**）。QA S1 已实测编码后正常。
- **重命名的三种结果要分开处理**（QA S2 落定）：源分组不存在 → 404；新名非法 → 400 `invalid_group`；`新名 trim 后 == 原名` → **200 `{moved:0}` 幂等 no-op（不写库）**；新名是**另一个已存在的分组** → 409 `group_exists`（失败不改数据）。
- **rev 必须把 `group_name` 纳入指纹**（改名/移动后 ETag 变化 → 前端缓存自动刷新）。
- 隔离：两条 group 接口都只能作用于**当前用户**的分组；别人的分组名 → 404，且不得影响他人数据。
- `group` 校验：字符串，trim 后 ≤32，超长 400 `invalid_group`。

## 22. 导入 / 导出（分组无损往返）

- **导出 HTML**：用 Netscape 的文件夹层级表达分组 —— 每个分组包一层
  `<DT><H3>分组名</H3><DL>…书签…</DL>`；未分组的直接放在根 `<DL>` 里。Chrome/Edge/Firefox 重新导入时能识别成文件夹。
- **导出 JSON**：`bookmarks[].group` 直接带分组名。
- **导入**：解析 `<H3>` 文件夹名 → 该文件夹内书签的 `group`（**取最内层 `<H3>`**）；根层书签 = 未分组；文件夹名 trim 后 >32 截断或跳过该分组（按未分组导入，计入 skipped 的 group 部分不另计）。旧版（无分组）HTML 导入后全部未分组。
- 往返验收：导出 → 新用户导入 → 每个书签的 group 与标签、标题、URL 完全一致。

## 23. 前端

**侧栏**（顺序）：全部书签 / 收藏 / **分组** / 标签
- 「分组」区：可折叠（状态存 localStorage）；每行 `分组名 + 计数`，点击筛选、再点取消；当前选中高亮
- 有未分组书签时，末尾显示「未分组 N」一行（仅当 N>0）
- 行内悬停出现「⋯」→ 重命名（弹窗预填旧名）/ 删除（二次确认，文案说明「N 个书签将变为未分组」）
- 分组排序：count 降序、同数按名称；空分组不显示（删到空即消失）

**添加/编辑弹窗**：新增「分组」字段
- `input` + `<datalist>` 自动补全已有分组；可留空 = 未分组
- 长度前端先截到 32；`Ctrl+Enter` 保存、`Esc` 关闭等既有键盘行为不变

**卡片**
- 有分组时在标签 chips 前显示一个小徽章（点击 = 按该分组筛选）
- 操作区加「移到分组」：小弹层列出已有分组 + 「未分组」+ 「新建分组…」，点击即移动（乐观更新）

**筛选与搜索**
- 分组筛选与标签筛选、收藏筛选**可叠加**（AND）
- 搜索关键词范围增加「分组名」

**缓存兼容**
- 缓存里缺少 `groups` 字段（老缓存）时要能兜底：从 items 现算
- 数据结构变化不改 cache key 前缀（`bm.state.v2:<userId>`），但读缓存后必须能容忍缺字段

## 24. 验收标准（QA 增补）

1. 建/改/移动/清空分组：列表、侧栏计数、`groups` 数组即时正确；`rev` 随之变化（ETag 失效）。
2. 分组 + 标签 + 关键词 三者叠加筛选结果正确。
3. 重命名：该书签全部跟着改；**重名 409 `group_exists`**；空名/超长 400；不存在 404。
4. 删除分组：`moved` 数与实际一致，书签变未分组，未分组行出现。
5. **隔离**：A 建分组 `X`，B 用 `PUT/DELETE /api/groups/X` → 404，且 A 的分组与书签不变；B 的 `groups` 列表不含 A 的；同一分组名 A/B 可各自存在。
6. 旧库迁移：用 v1.2 的库（无 `group_name` 列）启动 → 自动加列、旧数据保留、旧会话仍可用。
7. 导入导出往返：导出 HTML 含 `<H3>` 分组 → 新用户导入 → group 一致；含嵌套文件夹的 Chrome HTML → 取最内层作为分组。
8. 校验：`group` 超 32 → 400 不 500；`group` 为纯空格 → 视为未分组。
9. **全量回归**：v1 15 + v1.1 13 + v1.2 12 全部仍绿（共 40 条）。
10. Chromium 实测：侧栏分组筛选、重命名、删除、卡片移到分组、"全部/收藏/分组/标签"四路叠加不出错。

---

# v1.4 增补：拖拽排序（含触屏适配） (2026-11-13)

> 站长要求「把拖拽排序加上，触屏版也要做好适配」。
> 范围：**卡片手动排序**（自定义顺序）+ **把卡片拖到侧栏分组上直接归组** + **键盘等价操作**。
> 分组在侧栏里的顺序**本期不改**（仍按数量降序，见 §20），需要再说。

## 25. 关键前提：HTML5 拖放不能用

`draggable` + `dragstart/drop` 在 iOS Safari / Android Chrome 上**完全不触发**，所以**禁止使用 HTML5 DnD**。
统一用 **Pointer Events**（`pointerdown/move/up/cancel` + `setPointerCapture`）手写拖拽，一套代码同时覆盖鼠标、触摸、触控笔。

## 26. 数据模型

```sql
ALTER TABLE bookmarks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;  -- 越小越靠前
CREATE INDEX IF NOT EXISTS idx_bookmarks_sort ON bookmarks(user_id, sort_order);
```

- 迁移**幂等**：`PRAGMA table_info` 缺列才 `ALTER`；旧库升级后所有 `sort_order = 0`（此时前端按 `createdAt DESC` 兜底，不会乱）。
- 新建书签：`sort_order = (该用户当前最小 sort_order) - 1`（**放最前**）。
- 导入：追加到**末尾**，按导入文件内部顺序递增（`max + 1, +2, …`）。
- `rev` 指纹必须纳入 `sort_order`（顺序变化要让 ETag 失效）。

## 27. API

| 方法 | 路径 | 请求 | 响应 |
|:--|:--|:--|:--|
| PUT | `/api/bookmarks/reorder` | `{"order":[12,3,7,…]}` | 200 `{"updated":n,"rev":…}` + ETag |

- `order`：书签 id 的数组，**数组下标即新的 `sort_order`**（0 开始）。
- 只更新**属于当前用户且存在**的 id；**别人的 id / 不存在的 id 静默忽略**（不报错、不泄漏、不计入 `updated`）。
- 校验：`order` 必须是数组、元素为正整数、长度 ≤ 2000，否则 400 `invalid_order`。
- 隔离铁律：A 的 reorder 请求里混入 B 的 id → B 的数据**一字不变**。
- 404 不适用（这是批量接口）；未登录 401。
- `Bookmark` 输出增加字段 `"sortOrder": 0`。

## 28. 前端：拖拽交互规范（触屏优先）

### 28.1 拖拽手柄

- 每张卡片操作区最前面加一个**拖拽手柄**（`⠿` grip 图标，`aria-label="拖动排序"`），**只有手柄能起拖**（避免和"点卡片开链接""滚动页面"抢手势）。
- 手柄上 `touch-action: none`、`cursor: grab`（拖拽中 `grabbing`）。

### 28.2 起拖判定（关键差异）

| 设备 | 判定 |
|:--|:--|
| 桌面（`pointer: fine`） | 手柄按下后**移动 > 4px** 即进入拖拽 |
| 触屏（`pointer: coarse`） | **长按 250ms** 后进入拖拽（同时 `navigator.vibrate?.(10)`）；长按未满就移动 → 视为滚动，**不抢手势** |

### 28.3 拖拽中

- 原位留**虚线占位块**，被拖卡片变成 `position: fixed` 浮层跟随指针（`transform: translate3d`），带轻微放大/阴影/旋转。
- 指针进入另一张卡片的上/下半区 → 实时移动占位块（CSS transition 平滑），松手即插入该位置。
- **拖到侧栏分组行**（含「未分组」）：该行高亮 `is-drop-target`；松手 → 调 `PUT /api/bookmarks/:id {group}` 归组 + toast。
- 靠近滚动容器上/下边缘 60px 内**自动滚动**（`requestAnimationFrame` 节流，速度随距离递增）。
- 拖拽期间：禁止页面滚动与文本选择（`overscroll-behavior: contain`、`user-select: none`）、拖拽浮层 `pointer-events: none`。
- 取消：`Esc`、`pointercancel`、或松手在无效区域 → **回弹到原位**，不发请求。

### 28.4 排序模式「自定义顺序」

- 排序下拉新增一项 **自定义顺序**（存 localStorage，和现有 4 种排序并列）。
- **手柄在所有排序模式下都可见**（这样"拖到分组"随时能用），但：
  - 自定义顺序模式：可重排 + 可投递分组
  - 其它模式：**可投递分组**；投到卡片之间 → **不写入顺序**，toast 提示「当前按「XXX」排序，切到「自定义顺序」才能调整位置」
- 旧数据 `sort_order` 全为 0（或相等）时，自定义顺序模式**按 `createdAt DESC` 兜底**，不出现随机顺序。

### 28.5 键盘等价操作（无障碍，也必须做）

- 卡片可 `Tab` 聚焦；`Alt+↑` / `Alt+↓` 上移/下移一位（同样乐观更新 + 调 reorder）。
- 拖到手柄聚焦时按 `Space/Enter` 进入"键盘拖拽模式"（占位高亮，`↑/↓` 移动，`Enter` 确认，`Esc` 取消）。**实现成本高时允许降级为「只用 Alt+↑↓」**，但要有 `aria-live` 播报「已移动到第 N 位，共 M 项」。

### 28.6 乐观更新与失败

- 松手立即按新顺序渲染 + 更新 localStorage 缓存，再发 reorder；失败 → 回滚到原顺序 + toast + `rev` 重新同步。
- 拖拽结束后，`store.state.rev` 用响应里的 `rev` 校准（沿用 v1.2 机制）。

### 28.7 触屏专项适配（验收重点）

- 手指长按拖拽时页面**不能跟着滚**；未达长按时滚动必须**保持原生流畅**（不能在 `pointerdown` 里立刻 `preventDefault`）。
- 拖到屏幕边缘能自动滚动（手机上长列表必需要）。
- 拖拽浮层跟手、无抖动；`pointercancel`（来电话/通知）要能安全回弹。
- 松手后不能触发一次"点击打开书签"（需要抑制 click）。
- iOS Safari 上 `<dialog>` + 拖拽并存不出问题（模态层内拖拽要正常）。

## 29. 验收标准（QA 增补）

1. **服务端**：`PUT /api/bookmarks/reorder` 正常重排（`sort_order` 与数组下标一致）；`updated` 数正确；别人的 id/不存在的 id 被忽略且**他人数据不变**；非数组/负数/超长 → 400 `invalid_order`；未登录 401；**`rev` 随顺序变化**。
2. 新建书签落在最前；导入的书签追加到末尾且保持文件内顺序。
3. 旧库迁移：无 `sort_order` 列 → 自动加列，全部为 0，自定义顺序按 `createdAt DESC` 兜底不乱。
4. 导出：HTML（分组内）/ JSON 按**当前自定义顺序**输出，往返后顺序一致。
5. **Chromium 桌面**：鼠标拖第 1 张到第 3 位 → 顺序变化 + 刷新后保持 + `rev` 变化；拖到侧栏分组 → 归组。
6. **Chromium 触屏（isMobile+hasTouch）**：模拟长按 300ms 后拖动 → 顺序变化；**快速滑动（<250ms）不触发拖拽且页面正常滚动**；拖到分组行生效；`Esc`/取消回弹。
7. 键盘：`Alt+↑↓` 改变顺序并持久化；`aria-live` 有播报。
8. 非自定义排序模式下投到卡片之间 → 不写顺序且给出提示；投到分组 → 生效。
9. **全量回归**：48 条（v1 15 + v1.1 13 + v1.2 12 + v1.3 8）仍全绿。

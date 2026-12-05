# 我的书签（nav.391520.xyz）

一个自建的极简书签站：打开即用、输入即搜、键盘优先。服务对象是站长本人；其他人也能注册，但**数据完全隔离**（各自只能看到自己的书签）。

## 1. 运行架构

```
浏览器 ──HTTPS──> Cloudflare ──> 本机 OpenResty(1Panel 容器，80/443)
                                      │  站点 nav.391520.xyz（1Panel「网站」里的反向代理站点）
                                      ▼
                              127.0.0.1:8090  Node.js 应用（systemd: bookmarks.service）
                                      │
                                      ▼
                              /root/bookmarks/data/app.db   (SQLite, WAL)
```

| 组件 | 位置 |
|:--|:--|
| 应用代码 | `/root/bookmarks`（`server.js` + `src/` + `public/`） |
| 数据 | `/root/bookmarks/data/app.db`（**备份就备份这个目录**） |
| favicon 缓存 | `/root/bookmarks/data/favicons/`（可随时删，会重新抓） |
| 服务 | `systemctl status/restart bookmarks.service` |
| 日志 | `/var/log/bookmarks.log` |
| 1Panel 站点 | 面板 →「网站」→ `nav.391520.xyz`（反向代理类型） |
| nginx 站点配置 | `/www/1panel/www/sites/nav.391520.xyz/`（面板生成，别手改；反代在 `proxy/root.conf`） |

## 2. 常用运维

```bash
systemctl status bookmarks        # 看状态
systemctl restart bookmarks       # 改完代码重启
tail -f /var/log/bookmarks.log    # 看日志
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8090/   # 本机探活（302=正常，未登录跳登录页）
```

代码更新流程（没有构建步骤，改完即生效）：

```bash
systemctl restart bookmarks
```

> ⚠️ **本地调试务必先设 `DATA_DIR`**：`tools/*` 和 `node server.js` 默认读写**生产库** `/root/bookmarks/data/app.db`。
> 想折腾请用隔离实例：`DATA_DIR=/tmp/bm-dev PORT=8098 CONFIG_FILE=/tmp/bm-dev-config.json node server.js`

## 3. 备份与恢复

```bash
# 备份
systemctl stop bookmarks
tar czf /root/bookmark-backup-$(date +%F).tar.gz -C /root/bookmarks data
systemctl start bookmarks

# 恢复：把 data/ 解回去，再 start
```

也可以在 1Panel →「计划任务」里加一条每天打包 `/root/bookmarks/data` 的 shell 任务。

## 4. 账号、邀请码与数据隔离

**不接邮件服务器**（不做邮箱验证、不做邮件重置）。账号只认「用户名 + 密码」，这是刻意的取舍：单人站不需要证明邮箱真实性，而真正的风险（忘记密码＝丢数据）用下面两个工具解决。

### 4.1 注册模式（当前：邀请码）

配置在 `/root/bookmarks/config.json`：

```json
{ "registerMode": "invite" }
```

| 模式 | 行为 |
|:--|:--|
| `invite`（当前） | 注册必须带有效邀请码，一码一人、用后作废 |
| `open` | 谁都能注册 |
| `closed` | 关闭注册，只有已有账号能登录 |

切换模式（会写配置并自动重启服务）：

```bash
cd /root/bookmarks
node tools/register-mode.js open      # 或者 invite / closed
```

> 环境变量 `REGISTER_MODE` 优先级高于 config.json；**不要**在 systemd unit 里加这个变量，否则 config.json 会失效。

### 4.2 邀请码怎么发

站长可以在网页里操作：登录后头像菜单 →「邀请码」→ 生成 / 复制 / 撤销。
也可以在服务器上：

```bash
cd /root/bookmarks
node tools/invite.js                    # 生成 1 个
node tools/invite.js --count 3 --note "给老王"   # 一次生成 3 个
node tools/invite.js --list             # 看全部（含已使用的）
```

邀请码形如 `A2GV-CKQB`，大小写、有没有横杠都能识别。

### 4.3 忘记密码怎么办（不需要邮件）

```bash
cd /root/bookmarks
node tools/reset-password.js 你的用户名              # 自动生成 16 位随机密码并打印
node tools/reset-password.js 你的用户名 新密码         # 自己指定
```

重置后该用户**所有已登录会话立即失效**，必须重新登录。这条命令对站长自己也有效 —— 所以忘了密码不会丢书签。

> 站点没有「修改密码」页面，**换密码就用这条命令**（自己指定新密码时，注意它会出现在你的 shell 历史里；敏感场合可先 `HISTIGNORE='*reset-password*'`）。
> 提醒：命令会把新密码打印到 stdout，别在多人可见的终端里跑。

### 4.4 其他账号命令

```bash
node tools/users.js        # 列出所有用户（id / 用户名 / 注册时间 / 书签数），不打印密码
```

### 4.5 隔离与安全

- **第一个注册的账号是站长**（`isOwner: true`），只有站长能看邀请码接口（其他人访问一律 404）。
- 每个账号的书签、标签、点击统计在数据库里按 `user_id` 硬隔离；拿别人的 id 直接改/删一律 404。
- 密码用 scrypt 加盐存储；会话 Cookie 为 `HttpOnly; SameSite=Lax`，HTTPS 下自动加 `Secure`；登录失败有限速。

## 5. 分组（一对多归类）

**分组和标签的分工**：分组是"目录"（一个书签最多属于 1 个分组），标签是"关键词"（一个书签可以有多个）。两者可同时使用、筛选可叠加。

侧栏结构：**全部书签 / 收藏 / 分组 / 标签**。分组区可折叠（状态会记住），每行显示「分组名 + 数量」，有未分组书签时末尾多一行「未分组 N」。

**怎么建分组**（三种都行）：
1. 添加/编辑书签时，在「分组」输入框里填 —— 输入框带自动补全，能直接选已有分组；留空 = 未分组。
2. 卡片上点「移到分组」→ 选已有分组，或点「新建分组…」当场建。
3. **导入浏览器书签时自动建**（最省事）：导出的 HTML 里文件夹会变成分组 —— 你把 Chrome 的 `书签.html` 导进来，原来的文件夹结构就直接成为分组。

**改名 / 删除**：鼠标移到侧栏分组行上，点「⋯」→ 重命名（书签全部跟着改）或删除分组（**书签不会被删**，只是变成「未分组」，确认框会告诉你影响几个）。

**导出**：导出 HTML 时每个分组会包成一层文件夹，所以导出→再导入到别的浏览器/账号，分组不会丢。

**限制**：分组不支持嵌套和拖拽排序；分组名最长 32 字、大小写敏感（`Work` 和 `work` 是两个分组）。

## 6. 排序与拖拽（自定义顺序）

排序下拉有 5 项：**最近添加 / 最近访问 / 最常访问 / 标题 A→Z / 自定义顺序**。

**拖拽**用卡片操作区最左边的「⠿」手柄（只有手柄能起拖，避免和「点开书签」「滚动页面」抢手势）：

| 设备 | 怎么拖 |
|:--|:--|
| 电脑 | 按住手柄直接拖 |
| 手机/平板 | **长按约 0.25 秒**后再拖（短距离快速滑动仍然是滚动页面，不会误触发） |

- 拖到另一张卡片的上/下半区 → 插到该位置（多列网格按「行 + 左右半区」判定）
- **拖到侧栏的分组行上** → 那一行高亮，松手直接归到这个分组（含「未分组」）
- 拖到屏幕上下边缘会自动滚动（长列表不用松手再滑）
- `Esc` 或拖到空白处松手 = 取消，回弹到原位

**只有「自定义顺序」模式下才会保存位置**。其它排序模式下拖到卡片之间只会提示你切换模式（拖到分组仍然有效，因为归组和排序无关）。

**键盘也能排**：`Tab` 选中卡片后 `Alt+↑` / `Alt+↓` 上下移动一位；手柄聚焦时按 `Space/Enter` 进入键盘拖拽模式（`↑↓` 移动、`Enter` 确认、`Esc` 取消），屏幕阅读器会播报「已移动到第 N 位，共 M 项」。

**顺序语义**：新添加的书签排最前；导入的书签追加到末尾（保持导入文件里的顺序）。顺序存在服务端，换设备/换浏览器看到的顺序一致。

> 技术说明：这里**没有用 HTML5 拖放**（`draggable`/`dragstart` 在 iOS Safari 和 Android Chrome 上基本不触发），全部用 Pointer Events 手写，一套代码覆盖鼠标/触摸/触控笔。

## 7. HTTPS 证书（已上线，自动续期）

- 已通过面板（Let's Encrypt + HTTP 文件验证）签发并自动部署：`CN=aws.391520.xyz`，颁发者 Let's Encrypt，**有效期至 2027-02-10**，面板里 `autoRenew` 已开启。
- 站点已启用 HTTPS：`http://` 自动 301 跳 `https://`，TLS 1.2 / 1.3；证书落在 `/opt/1panel/www/sites/aws.391520.xyz/ssl/`（`fullchain.pem` / `privkey.pem`）。
- `aws.391520.xyz` 目前是 **DNS 直连本机**（Cloudflare 灰云）。以后想开回橙云也可以：Cloudflare 的 Full(strict) 会接受这张 Let's Encrypt 证书，续期也能正常走（CF 的 http→https 跳转后挑战仍可读）。
- 换证书/续期一律在面板「网站 → aws.391520.xyz → HTTPS」里操作，**不要手改 nginx 配置**（面板会覆盖你的改动）。

## 8. 已知限制

- 登录限速按来源 IP 计。Cloudflare 代理时源站看到的都是 CF 节点 IP，若要按真实访客 IP 限速，需要在 OpenResty 里启用 `real_ip` 模块并 `set_real_ip_from <CF 网段>` + `real_ip_header CF-Connecting-IP`。
- 导入浏览器书签 HTML 时，标签里若本身含英文逗号，导出再导入会被拆成两个标签（Netscape 格式固有限制）。
- favicon 只尝试 `https://` 站点；纯 HTTP 站点会显示首字母色块兜底。

## 8.1 v1.5 新增功能

- **自动抓取网页标题与描述**：添加/编辑书签时可一键（或粘贴网址自动）通过 `POST /api/fetch-meta` 抓取目标网页 `<title>` 与 `description`（含完整 SSRF 防护与中文 GBK/GB18030 兼容）。
- **网页端自助修改密码**：头像菜单 →「修改密码」（`POST /api/auth/password`），校验原密码后更新哈希并轮换当前会话、自动踢掉其他设备会话。
- **批量多选管理**：结果栏点击「批量管理」进入多选模式，支持全选当前、批量移到分组、批量追加标签、批量删除（`POST /api/bookmarks/batch`）。
- **PWA 支持**：提供 `/manifest.webmanifest` 与 Service Worker 离线缓存，支持手机/桌面「添加到主屏幕」。

## 9. 工程资产

| 文件 | 说明 |
|:--|:--|
| [SPEC.md](SPEC.md) | 接口契约与验收标准（唯一事实来源） |
| [tests/REPORT.md](tests/REPORT.md) | QA 验收报告：15/15 通过、缺陷分级、复现命令 |
| [tests/e2e.test.mjs](tests/e2e.test.mjs) | 端到端测试（含数据隔离、导入导出、SSRF、限速） |
| `/root/deploy/deploy-app.sh` | 部署脚本（装 systemd 服务 + 修正反代头） |
| `/root/deploy/finalize.sh` | 收尾脚本（清库 + 装每日备份任务） |
| `/root/e2e-tools/` | **真实浏览器验收**（Playwright + Chromium，与应用同机但独立目录） |

## 10. 性能：本地缓存优先（v1.2）

访问慢的三个根因都修掉了：静态资源/favicon 原本是 `no-store` 每次全下、数据接口没有 ETag 每次全量传、首屏要 3 个 API 往返。

| 场景（150ms RTT / 6Mbps 节流实测） | 改造前 | 改造后 |
|:--|--:|--:|
| 首次访问（无缓存） | 577 ms | **565 ms**（持平） |
| **第二次访问（同页）** | 561 ms / 31 KB | **126 ms / 1 KB** |
| 书签页（6 条含 favicon） | 675 ms | **179 ms** |
| 书签页刷新 | 681 ms / 7 KB | **187 ms / 1 KB** |

机制：
- **Service Worker**（`public/sw.js`）缓存 app shell（HTML/CSS/JS×15/SVG，共 17 项）→ 第二次起静态资源 0 字节传输。
- **数据缓存优先**：`localStorage` 立即渲染上次内容；同时用 `If-None-Match` 带 rev 校验 → **304 直接跳过重绘**，只有数据真变了才更新。
- **favicon 30 天浏览器缓存**（`max-age=2592000, immutable` + ETag）。
- **bootstrap 聚合**：一次 `/api/bookmarks` 拿回 items+tags+stats，省掉 2 个往返。
- **写操作**（增/删/改/收藏/点击/导入）响应直接带新 `rev`，本地就地对齐，**不用回拉**。
- 离线可用：断网刷新仍显示上次的书签（只读），顶部提示「离线：正在显示本地缓存」。
- 发版自动换代：`/api/version` 的 assets 指纹变化 → SW 换缓存并提示「页面已更新，刷新后生效」（不自动刷新）。

> 关键经验（别再踩）：**首屏静态依赖保持 ≤ 6 个**。`sw-client.js` 曾是静态 import，多占一个 HTTP/1.1 连接波次 = +1 RTT ≈150ms，这是「首访变慢」的真凶；现在改成 `load` 之后动态 `import()`。4 个 `modulepreload` 实测也拖慢 15~30ms，已移除。

> 想再快只能换网络：现在 `aws.391520.xyz` 是**直连悉尼源站**（Cloudflare 灰云）。把橙云打开，冷启动还能再省掉跨境 RTT —— 这属于 DNS/CF 侧设置，不在代码里。

## 11. 真实浏览器验收（Chromium）

应用本身零依赖；浏览器验收工具单独装在 `/root/e2e-tools`，不污染应用目录。

```bash
bash /root/e2e-tools/run-ui-check.sh     # 起临时实例 → 跑 Chromium 全流程 → 自动清理
```

跑的是 `/root/e2e-tools/ui-check.mjs`，覆盖 20 项：带邀请码注册、邀请码输入规范化、空状态、弹窗添加书签（含 Ctrl+Enter）、favicon 色块兜底、搜索/标签过滤、`/` 聚焦、Esc 清空、Enter 新标签打开、`t` 切主题、XSS 标题按文本渲染、站长邀请码弹窗（生成/列表）、375px 无横向溢出、控制台无真实报错。

- 全程使用 `/tmp` 下的独立 `DATA_DIR`/`CONFIG_FILE` 与 8098 端口，**不碰生产库与 8090**。
- 截图输出：`/root/e2e-tools/shots/*.png`（桌面/深色/移动端/邀请码弹窗等）。
- 只读检查线上：`node /root/e2e-tools/prod-check.mjs`（只打开登录页，不注册、不写数据）。
- 分组功能线上验收：`BASE=https://aws.391520.xyz INVITE_CODE=<码> node /root/e2e-tools/group-check.mjs`（会注册一个临时账号、走完分组全链路并截图，跑完记得删临时账号）。
- 性能对比：`BASE=... INVITE_CODE=... node /root/e2e-tools/perf-check.mjs`（150ms RTT/6Mbps 节流下量 DCL 与传输量）。
- **拖拽排序线上验收**：`BASE=https://aws.391520.xyz CODE1=<码> CODE2=<码> node /root/e2e-tools/dnd-check.mjs`（桌面鼠标拖拽 + 触屏长按拖拽 + 快速滑不误触 + 拖到分组 + 键盘，17 项；会建临时账号，跑完记得删）。
- 触屏不自动聚焦：`node /root/e2e-tools/autofocus-check.mjs`；无障碍细节：`node /root/e2e-tools/a11y-check.mjs`。
- 注意：浏览器会把「未登录时 `/api/auth/me` 探测返回 401」记为一条 `Failed to load resource`，这是**预期**的网络日志，不是 JS 报错。

跑测试：

```bash
cd /root/bookmarks && node --test tests/
```

## 12. 交互与行为约定

- **手机上不会自动弹输入法**：打开登录页、切换登录/注册、打开「添加/编辑/导入/分组/邀请码」弹窗，都不会自动把光标塞进输入框（触屏设备 `pointer: coarse` 判定）。桌面端保持「打开就能直接打字」。
- **错误提示仍会聚焦出错字段**（提交失败后定位到问题输入框），这是刻意保留的。
- 分组 / 标签 / 收藏 / 关键词四路筛选**可叠加**（AND）；结果栏会显示可逐个取消的 pill，另有「清除全部」。
- 键盘：`/` 或 `Ctrl+K` 聚焦搜索、`↑↓` 选结果、`Enter` 打开、`Esc` 清空/关弹窗、`n` 新建、`t` 切主题、`Ctrl+Enter` 保存。
- 删除不可撤销（书签和分组都是）；删除分组不会删书签，只会变成「未分组」。

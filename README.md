# 信屿 · MailIsle

信屿（MailIsle）是一个自部署、单用户的多邮箱聚合客户端，运行在你的个人电脑或小主机上。它直接连接 QQ、163、Gmail、Outlook、QQ Agent 邮箱及任意通用 IMAP/SMTP 邮箱，把邮件索引与正文缓存到本机，通过电脑和手机浏览器统一收发、跨账号搜索与管理邮件——没有第三方中转服务，数据和凭据始终留在你自己的主机上。

![信屿的统一收件箱：左侧是视图和邮箱列表，中间是合并后的邮件列表，右侧是正在阅读的邮件](docs/images/inbox.png)

> **当前版本：v0.1.6（开发中，尚未发布正式版本）。** 真实账号验证进展见[支持的邮箱](#支持的邮箱)。

## 核心功能

### 收件与阅读
- **统一收件箱与多账号管理**：多邮箱来信合并展示，也可按单个邮箱与层级文件夹树查看；侧栏实时展示未读角标，支持统一管理邮箱排序、编辑、删除与**独立收/发开关**（只收信、只发信或收发全开）。
- **实时同步与离线缓存**：IMAP 收件箱通过 IDLE 实时监听，其余目录定时轮询；SQLite 存元数据与索引，磁盘按需缓存完整 `.eml`、正文与附件，断网时仍可阅读已缓存邮件、查看/复制/下载原始邮件。
- **跨邮箱全文搜索与快捷筛选**：基于 SQLite FTS5 + 应用层中文分词，单字、词组与主题/发件人/正文均可秒查；快捷筛选支持阅读状态、星标与按邮箱分组的 IMAP 标签多选，可与搜索叠加。
- **安全 HTML 阅读器**：DOMPurify + CSS 资源清洗 + 沙箱 `iframe` 与 CSP 双重隔离，屏蔽脚本、表单和追踪像素；远程图片默认拦截并支持单封放行，内嵌 `cid:` 图片原生渲染；支持浅色 / 深色 / 跟随系统外观。
- **高效列表工作流**：虚拟滚动列表支持行内星标、右键/键盘操作菜单、长按或 `Ctrl` 多选批量操作（标已读、星标、归档、垃圾邮件、移到已删除）以及键盘快捷键（`j`/`k`/`c`/`r`/`a`/`f`/`/`/`Esc`）。

### 写信与撰写器
- **重构后的现代撰写器**：定高分栏滚动布局（长文自然跟随滚动不遮挡）、宽屏切换、**右下角最小化停靠**（可边翻旧邮件边写信）与移动端全屏编辑。
- **丰富格式与外发排版**：支持标题（H1–H3）、加粗/斜体/下划线/删除线、文字色与背景高亮、对齐、有序/无序列表、引用块、行内代码与代码块、分割线、链接插入/编辑、表格插入与行列编辑，以及**富文本 / 纯文本模式切换**。
- **粘贴、图文与收件人体验**：支持**粘贴 Markdown 自动转富文本**、**粘贴截图或拖放图片直接作为内嵌 CID 图片发送**、拖放上传附件、**收件人 Chip 标签与本地历史联系人自动补全**；发信时自动内联邮件安全 CSS 并派生结构化纯文本，回复/转发保真原邮件安全排版。
- **本地草稿与防丢保护**：防抖自动保存不打断输入，草稿和附件存在服务端可跨设备续写（不同步至服务商草稿箱）；登录过期时覆盖锁屏不卸载撰写内容，重新登录后继续写。

### 系统通知（关网页也能收）
- **本机原生桌面通知**：服务端直接向宿主机弹出系统右下角通知（Windows WinRT Toast / macOS / Linux 桌面），**关闭浏览器也能收到**，无需 HTTPS，点击直达对应邮件。
- **离线 Web 推送（Web Push + PWA）**：内置 VAPID + RFC 8291 端到端加密推送与 Service Worker，支持桌面 Edge/Chrome/Firefox 与手机 PWA 后台推送，可选走全局代理，并支持「是否显示发件人与主题」隐私开关及一键测试通知。详见[系统通知说明](docs/notifications.md)。

### 接入、代理与运维
- **多种接入方式**：通用 IMAP/SMTP（含 Thunderbird ISPDB 自动发现）、Gmail / Outlook / Microsoft 365 OAuth 2.0（预置客户端或自定义应用）、以及 **QQ Agent 邮箱（`agent.qq.com`）** 设备授权直连。
- **全局与账号级代理**：支持 HTTP / HTTPS / SOCKS5 代理，每个邮箱可选择继承全局、独立代理或直连，代理凭据加密存储。
- **版本更新与开源合规**：支持正式版 / CI 预发布 / `main` 提交三渠道检查更新（只提示不自动安装），构建自动生成完整上游开源组件许可声明。

---

## 支持的邮箱

普通邮箱使用 IMAP 收信、SMTP 发信（可独立开关）；**QQ Agent 邮箱**通过官方 HTTP API 与设备授权接入。

| 邮箱 | 登录 / 接入方式 | 验证情况 |
| --- | --- | --- |
| QQ 邮箱 | IMAP/SMTP（客户端授权码） | 已用真实账号验证同步和正文预取；发信待验证 |
| **QQ Agent 邮箱（`agent.qq.com`）** | **设备授权登录（HTTP API）** | **已用真实账号验证授权、同步与发信**（内置限频保护） |
| Gmail / Google Workspace | OAuth 2.0，或应用专用密码 | 已用真实账号验证 OAuth 授权（Thunderbird 预置客户端） |
| Outlook.com / Hotmail | OAuth 2.0 | 已用真实账号验证 OAuth 授权（Thunderbird 预置客户端） |
| Microsoft 365（工作或学校） | OAuth 2.0 | 待真实账号验证；需管理员允许 IMAP 和 SMTP AUTH |
| 网易 163 / 126 / Yeah | IMAP/SMTP（客户端授权码） | 待真实账号验证 |
| iCloud Mail | IMAP/SMTP（App 专用密码） | 待真实账号验证 |
| Yahoo Mail | IMAP/SMTP（应用密码） | 待真实账号验证 |
| 其他 IMAP/SMTP 邮箱 | 密码 / 授权码 | 手动填写服务器，或使用「在线查找服务器」 |

> “待真实账号验证”的服务商已有预设参数，并通过了本地测试服务器上的自动化测试，尚未用真实账号验收。

---

## 快速开始

需要 **Node.js 22.12+** 与 **pnpm 10**（已在 Windows / Node.js 22.22.2 验证）。

```sh
git clone https://github.com/sisi0318/mailisle.git
cd mailisle
pnpm install
```

复制 `.env.example` 为 `.env`，将 `MAIL_MASTER_PASSWORD` 改为自己的长密码（至少 12 个字符），然后构建并启动：

```sh
pnpm build
pnpm start
```

本机打开 <http://127.0.0.1:3000>，手机或其他电脑打开 `http://小主机IP:3000`，使用主密码登录后即可连接邮箱。

Docker、开机自启、HTTPS 与反向代理配置见[部署与远程访问](docs/deployment.md)。

> **已有数据后不要直接修改 `.env` 中的主密码。** 主密码同时用于登录和加密凭据。修改时先停止服务再运行 `pnpm password`，工具会自动备份并重加密全部凭据（含邮箱密码、OAuth/代理与 Web Push VAPID 密钥），保留邮件与草稿。

---

## 环境变量配置

通过 `.env` 文件或环境变量设置：

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MAIL_MASTER_PASSWORD` | 必填 | 登录密码，同时派生 AES-256-GCM 凭据主密钥（≥ 12 字符） |
| `MAIL_HOST` | `0.0.0.0` | 监听地址；`::` 监听 IPv6，`127.0.0.1` 限制仅本机访问 |
| `MAIL_PORT` | `3000` | HTTP/HTTPS 监听端口 |
| `MAIL_DATA_DIR` | `.data` | SQLite 数据库、邮件缓存与上传附件目录 |
| `MAIL_PUBLIC_URL` | 不设置 | 域名访问或反向代理时的完整源地址，如 `https://mail.example.com`（IP 直连无需填写） |
| `MAIL_TLS_CERT` / `MAIL_TLS_KEY` | 不设置 | 可选 PEM 证书与私钥路径，同时设置后由应用直接提供 HTTPS |

---

## OAuth 授权说明

- **Gmail / Outlook / Microsoft 365**：默认使用 Thunderbird 公开 OAuth 客户端（授权页显示 Mozilla Thunderbird），支持本机回调和远程粘贴回调网址；也可在「设置 → 自定义授权应用」换成自己的客户端：[Google 教程](docs/oauth-google.md) · [Microsoft 教程](docs/oauth-microsoft.md)。
- **QQ Agent 邮箱（`agent.qq.com`）**：连接邮箱时选择「QQ Agent 邮箱」或输入 `@agent.qq.com` 自动识别，按提示打开 `agent.qq.com` 网页确认设备授权即可自动识别别名并完成连接。

---

## 安全模型

- **单用户强边界**：除 `/api/session` 与 `/api/login` 外全部接口鉴权；校验 `Host`、`Origin` 与 `Sec-Fetch-Site`，会话 Cookie 为 `HttpOnly; SameSite=Strict`（HTTPS 下自动带 `Secure`），数据库仅存会话令牌 SHA-256 摘要（7 天有效）。
- **防爆破与最小暴露**：登录按客户端地址限速（IPv6 按 `/64` 归并），未登录请求体限制 16 KiB；错误回传经脱敏处理不泄露邮件服务器敏感信息。
- **凭据加密与正文隔离**：邮箱密码、授权码、OAuth / Agently 令牌、代理凭据与 VAPID 私钥均由 `AES-256-GCM` 加密保存；邮件 HTML 经清洗后渲染在无脚本、无同源权限的 `sandbox` iframe 内。
- **磁盘保护提示**：SQLite 邮件元数据、正文缓存与附件未做整库加密，请保护好主机数据目录权限。

---

## 已知限制

- 小主机需保持运行且网络可达；应用不自动配置防火墙、端口转发或内网穿透。
- 本地草稿保存在信屿服务端，不同步到服务商草稿箱，也不支持多人同时编辑冲突合并。
- 点击单封邮件「显示图片」时由浏览器直接请求外链图片，无服务端图片代理。
- 邮件标记、移动、删除操作需联网实时确认，不提供脱机队列；列表删除只会移入「已删除」，永久删目录仅在「删除自建文件夹」中二次确认执行。
- 磁盘正文缓存暂未设容量上限（删账号会清理，服务器已删邮件每小时回收一次）。
- **QQ Agent 邮箱**受限于官方接口能力（10 次/分、200 次/时、每日 50 封），不支持星标、标为未读、新建目录与移至非已删除目录。
- 离线 Web 推送依赖 HTTPS（或本机地址）及浏览器厂商推送通道（Chrome 走 FCM 需代理）；可选两步验证待实现。

---

## 路线图

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 1 | 通用 IMAP/SMTP、本地存储、统一收件箱、全文搜索、读写信、本机登录 | 已实现（含现代富文本撰写器与内嵌 CID 图片）；待补充缓存容量管理与更多真实账号验收 |
| 2 | Gmail / Outlook OAuth 登录、QQ Agent 邮箱接入 | 已实现并完成真实账号验证（Microsoft 365 组织账号待验收） |
| 3 | 远程访问、可选 HTTPS、多端持久登录、PWA、本机桌面通知与离线 Web 推送 | 已实现；可选两步验证待做 |
| 4 | 原生接口：Gmail API、Microsoft Graph、JMAP | 未开始，按需推进 |
| 5 | Proton 桥接、独立桌面壳 | 未开始，按需推进 |

---

## 开发与测试

单个 Node.js 进程同时运行同步引擎、HTTP/SSE API 与静态前端托管，仓库采用 pnpm workspace 结构：

```text
apps/server      服务端入口：HTTP API、SSE、系统通知与 Web Push、静态托管
apps/web         React + Vite 单页应用与 Service Worker
packages/core    同步引擎、IMAP/SMTP 与 Agently 适配器、OAuth、正文缓存与渲染
packages/db      SQLite 表结构、迁移脚本、CJK FTS5 全文搜索
packages/shared  前后端共享的类型与 Zod 校验契约
```

开发模式在两个终端分别启动后端与前端，访问 <http://127.0.0.1:5173>：

```sh
pnpm dev        # 后端（3000 端口，热重载）
pnpm dev:web    # 前端（5173 端口，代理 /api 到 3000）
```

提交前校验：

```sh
pnpm check      # TypeScript 类型检查
pnpm test       # 单元测试（无需外部服务）
pnpm build      # 生成许可声明 + 前后端生产构建
```

集成测试（依赖本地 GreenMail，不连真实邮箱）：

```sh
docker compose -f compose.test.yaml up -d
pnpm test:integration
docker compose -f compose.test.yaml down
```

无 Docker 时的运行方式见[实现说明 · 测试](docs/implementation.md#测试)。

---

## 文档导航

- [系统通知说明](docs/notifications.md)：本机桌面通知与离线 Web 推送（VAPID / PWA）配置与排查。
- [部署与远程访问](docs/deployment.md)：小主机、Docker、HTTPS、反向代理、开机自启、换密与备份。
- [实现说明](docs/implementation.md)：各模块具体行为、同步边界与测试覆盖。
- [DESIGN.md](DESIGN.md)：架构设计、安全边界与协议选型。
- [OAuth 客户端教程](docs/oauth-google.md)：[Google](docs/oauth-google.md) · [Microsoft](docs/oauth-microsoft.md)。
- [许可证资料](legal/README.md)：上游开源许可生成方式与声明。

## 许可证

原创代码以 [Apache License 2.0](LICENSE) 发布，另有声明的文件除外。Thunderbird 配置摘录适用 MPL-2.0；上游组件保留各自许可，见 [NOTICE](NOTICE) 和[许可证资料](legal/README.md)。

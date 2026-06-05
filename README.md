# ccauth — 多 Claude Code 账号秒切

在多个 Claude Code（Pro/Max）账号之间一键切换，**不用每次 `/login` 走浏览器 + 邮箱验证**。
支持 **macOS / Linux / Windows**。

> ⚠️ 用多个账号轮换来延长额度，可能不符合 Anthropic 使用条款，账号有被限制风险。请自行评估，仅在自己付费的账号上使用。

---

## 它解决什么

Claude Code 的登录凭据存在本机一个固定位置，里面只有**一个**账号。换账号就得重新 `/login`。
ccauth 的思路：**每个账号登录一次，把那一刻的凭据快照存下来**；以后切换 = 把某个快照写回去，秒切、无需浏览器。

对话历史、记忆、CLAUDE.md 都存在本地、与账号无关，**切换不会丢**。

---

## 原理（为什么跨平台）

凭据是一段 JSON：`{ "claudeAiOauth": { "accessToken", "refreshToken", "expiresAt", ... } }`。
三个平台**结构相同**，只是存的位置不同：

| 平台 | live 凭据存在哪 |
|---|---|
| macOS | Keychain 条目 `Claude Code-credentials` |
| Linux / Windows | 明文文件 `~/.claude/.credentials.json` |

ccauth 把每个账号的快照存成 `~/.ccauth/snapshots/<名字>.json`（权限 600），切换就是把快照写回 live。查额度走的是 Claude 的 OAuth 接口，纯 HTTP，三平台通用。

---

## 安装

需要 **Node 18+**（装了 Claude Code 就有 Node）。`usage` 查额度还需要 **curl**（mac/Linux 自带，Windows 10+ 自带 `curl.exe`）——因为 Claude 的接口按 TLS 指纹拦截 Node 直发的请求，只放行 curl。**切换功能不发网络，没有 curl 也能用。**

```bash
git clone <这个仓库地址> ccauth
cd ccauth
npm install -g .        # 生成全局 ccauth 命令（Windows 上 npm 会自动建 .cmd）
```

不想全局安装也行，直接：

```bash
node /路径/ccauth.mjs <命令>
```

> macOS 第一次切换时会弹一次 Keychain 授权框，点**“始终允许”**，之后不再弹。

---

## 首次配置（每个账号只做一次）

```bash
claude            # 进去 /login 登录账号A，完成后退出 claude
ccauth save A     # 把当前账号存为快照，名字叫 A

claude            # /login → 网页切到账号B → 邮箱验证，完成后退出
ccauth save B
```

名字随便起（`A`/`B` 或 `work`/`personal`）。

---

## 日常使用

```bash
ccauth usage      # 查每个账号还剩多少额度（5小时窗口 + 本周），并推荐用哪个
ccauth switch     # 轮换到下一个账号
claude -c         # 重启 claude 并接回刚才的对话
```

把切换 + 接回对话合成一条（可选，加到 ~/.zshrc / ~/.bashrc）：

```bash
alias ccx='ccauth switch && claude -c'
```

### 全部命令

| 命令 | 作用 |
|---|---|
| `ccauth save <名>` | 把当前登录的账号存为快照 |
| `ccauth use <名>` | 切换到指定账号 |
| `ccauth switch` | 轮换到下一个账号（别名 `next`）|
| `ccauth list` | 列出所有账号，➤ 标记当前 |
| `ccauth usage [名]` | 查额度（不带名字查全部）|
| `ccauth whoami` | 看当前是哪个账号 |
| `ccauth rm <名>` | 删除某账号快照 |
| `ccauth migrate` | （仅 mac）从旧 bash 版的 Keychain 快照迁移 |

---

## 重要：换号后要重启 claude

正在运行的 claude 会话已经把旧凭据读进内存，**不会自动重读**。切号后：

- 退出 claude（`/exit` 或 Ctrl-C 两下）→ `claude -c` 接回原对话（上下文、记忆都在）。

---

## 几个坑（务必看）

1. **refresh token 是一次性的**：续一次，旧的 access + refresh 同时作废。所以——
   - 一律用 `ccauth use/switch` 切换（工具会自动把当前账号最新 token 存回快照）；
   - **别在工具之外手动 `/login` 切号**，那样上一个账号的快照不会更新、可能失效；真要手动登，先 `ccauth save <当前账号>`。
2. **别同时开多个 claude 还去切号**：多个会话共用同一条 live 凭据，配合一次性轮换会互相覆盖。要切就只留一个会话。
3. **隔很久没用的账号**重新登录一次是正常的（refresh token 过期/被吊销），`usage`/`switch` 会明确提示“需重新登录”。

---

## 安全说明

- 快照是**明文文件**（权限 600）。在 Linux/Windows 上，Claude Code 的 live 凭据本来就是明文文件，安全等级一致；在 macOS 上，这比 Keychain 弱一点——介意的话可改用 Keychain 后端（见下）。
- 快照里就是你的登录 token，**别提交进 git、别发给别人**。`~/.ccauth/` 不在仓库里。

---

## 环境变量

| 变量 | 作用 |
|---|---|
| `CCAUTH_DIR` | 改快照存放目录（默认 `~/.ccauth`）|
| `CLAUDE_CONFIG_DIR` | 跟随 Claude Code 的自定义配置目录（默认 `~/.claude`）|

---

## 平台支持现状

- **macOS**：已实测可用。
- **Linux / Windows**：逻辑按 Claude Code 的 `.credentials.json` 文件机制实现，**建议第一个使用者先 `ccauth whoami` 验证能读到当前账号**，再 `save` / `switch`。如发现凭据文件路径或格式不一致，欢迎提 issue。

---

## 接口说明（维护者参考）

查额度/续期用到的 Claude OAuth 接口：

- `GET https://api.anthropic.com/api/oauth/usage` → `five_hour` / `seven_day`，各含 `utilization`(已用%) 和 `resets_at`。
- `GET https://api.anthropic.com/api/oauth/profile` → `account.email_address`。
- `POST https://platform.claude.com/v1/oauth/token`，body `{grant_type:"refresh_token", refresh_token, client_id}`。

必带请求头：`Authorization: Bearer <token>`、`anthropic-beta: oauth-2025-04-20`、`User-Agent: claude-cli/...`（不带 UA 会被 Cloudflare 拦成 1010）。
这些是 Claude Code 的非公开接口，随官方升级可能变化。

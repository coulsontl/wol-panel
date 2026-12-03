# 远程开机 · WOL Panel

<p align="center">
  <a href="https://github.com/coulsontl/wol-panel/releases/latest"><img alt="release" src="https://img.shields.io/github/v/release/coulsontl/wol-panel?style=flat-square&amp;label=release&amp;color=blue"></a>
  <a href="https://github.com/coulsontl/wol-panel/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/github/license/coulsontl/wol-panel?style=flat-square&amp;label=license&amp;color=orange"></a>
  <a href="https://github.com/coulsontl/wol-panel/releases"><img alt="downloads" src="https://img.shields.io/github/downloads/coulsontl/wol-panel/total?style=flat-square&amp;label=downloads&amp;color=brightgreen"></a>
</p>

一个自托管的 Wake-on-LAN 控制面板：用浏览器或 Android APK 远程唤醒局域网设备，查看在线状态，并按 Cron 定时唤醒。

## 功能

- 设备管理：名称、MAC、IP、广播地址、WOL 端口、状态检测端口、设备类型。
- 一键唤醒：向广播地址与设备 IP 各发送 3 次 Magic Packet。
- 在线状态：常规 10 秒轮询；唤醒后 1 秒快速轮询，设备上线即停止；配置检测端口时用 TCP 连接，否则用 ICMP ping。
- Cron 定时唤醒：5 段表达式（分 时 日 月 周），支持启用 / 停用、下次执行时间、最近执行时间。
- PWA：可安装到手机主屏 / 桌面；Service Worker 缓存应用外壳，启动时先用缓存界面并后台静默刷新。
- 简单密码登录：会话有效期 7 天，登录失败有 nginx 与应用双层限速；登出会轮换服务端会话代际，旧 cookie 立即失效。
- Android APK：通用 WebView 壳，首次启动填写自己的面板地址，不内置任何服务器 URL。

## 快速开始

### 1. 配置

```bash
cp .env.example .env
```

编辑 `.env`：

- `APP_PASSWORD`：登录密码，至少 16 位。
- `SECRET_KEY`：随机的长字符串（建议 64 位十六进制）。
- `TRUSTED_HOSTS`：允许的 Host 头，逗号分隔。必须包含你的访问域名，以及本机健康检查用的 `127.0.0.1:8099` / `localhost:8099`。
- `DEFAULT_BROADCAST`：后端 API 的广播地址兜底值；页面新增设备表单当前默认显示通用的 `192.168.1.255`，提交前请按实际局域网修改。

### 2. 启动

```bash
docker compose up -d --build
```

应用只监听 `127.0.0.1:8099`，本机可通过 `http://127.0.0.1:8099/` 访问。公网或局域网其他设备请通过 nginx HTTPS 反代访问，示例见 `deploy/wol-panel.nginx.conf`。

首次登录后在页面中添加设备；项目不会预置任何设备。

### 3. HTTPS / nginx

复制 `deploy/wol-panel.nginx.conf` 到你的 nginx 配置目录，替换：

- `panel.example.com`：你的访问域名；
- `listen 443 ssl`：按实际监听地址调整；
- 证书路径：替换为你的证书实际路径；
- `if ($host != 'panel.example.com')`：与域名保持一致。

同时确保应用的 `TRUSTED_HOSTS` 包含同一个域名（以及本机健康检查地址），否则应用会返回 400。

PWA 和 Service Worker 需要 HTTPS（`localhost` 除外）。

## Docker 镜像（GitHub Actions）

推送 `main`、推送 `v*` tag（由 **Build Release** 调用），或手动触发 **Build Docker Image** 时，Actions 会构建并推送：

- `ghcr.io/<owner>/wol-panel:latest`（默认分支）
- `ghcr.io/<owner>/wol-panel:main`
- `ghcr.io/<owner>/wol-panel:sha-<short>`
- `v*` tag 会额外生成同名 tag 与 semver tag

本仓库对应 `ghcr.io/coulsontl/wol-panel`。使用预构建镜像时，把 `docker-compose.yml` 里的 `build: .` 换成：

```yaml
services:
  wol-panel:
    image: ghcr.io/coulsontl/wol-panel:latest
    # 其余 env_file、volumes、安全配置保持不变
```

然后执行 `docker compose pull && docker compose up -d`。如果镜像包被设为私有，需要先 `docker login ghcr.io` 并具备 `read:packages` 权限；公开包可直接拉取。

## 发布 Release

推送 `v*` tag 会触发 **Build Release**：

```bash
git tag v1.4.0
git push origin v1.4.0
```

工作流会依次：

1. 用固定签名 key 构建 APK；
2. 构建并推送 GHCR Docker 镜像；
3. 创建 GitHub Release，附 `wol-panel-<tag>.apk` 和 `SHA256SUMS.txt`。

Release 地址：`https://github.com/coulsontl/wol-panel/releases`。Release 说明里同时给出本次 Docker 镜像地址，例如：

```bash
docker pull ghcr.io/coulsontl/wol-panel:v1.4.0
docker pull ghcr.io/coulsontl/wol-panel:latest
```

> 发新版本前记得同步修改 `android/build.sh` 里的 `--version-code` 和 `--version-name`（当前 `5` / `1.4`），否则 APK 版本号不会随 tag 变化。

## 配置项

| 变量 | 说明 |
| --- | --- |
| `APP_PASSWORD` | 登录密码，至少 16 位 |
| `SECRET_KEY` | Flask 会话密钥，随机长字符串 |
| `TRUSTED_HOSTS` | 逗号分隔的 Host 白名单；必须包含访问域名和本机健康检查地址 |
| `DEFAULT_BROADCAST` | 后端 API 的广播地址兜底值；页面表单默认仍显示通用示例值 |
| `TZ` | 时区，默认 `Asia/Shanghai` |
| `DATA_DIR` / `HOST` / `PORT` | 由 compose 设置，通常不用改 |

## 设备数据与隐私

- 公开仓库、Docker 镜像和发布的 APK 都**不包含**任何设备、MAC、内网 IP、部署域名或服务器 URL。
- APK 只是通用 WebView 壳；首次启动只把你填写的面板 URL 保存在手机本地，设备列表来自你自己部署的后端数据库。
- 公开源码不会预置设备。如果你在面板里看到已有设备（例如旧部署留下的 `win11`），它来自你自己的 `data/wol.db`，可在页面删除，或重置数据目录。
- 新增设备时表单里的 `192.168.1.255` 是通用示例值；后端在请求未提供广播地址时会使用 `DEFAULT_BROADCAST`，请按自己的局域网修改。
- `.env`、`data/`、签名 keystore 和密码文件都不应提交到仓库；仓库的 `.gitignore` / `.dockerignore` 已默认排除。

## Android APK（可选）

APK 是一个通用 WebView 壳，**不内置任何服务器地址**。首次启动会弹出输入框，填写你自己部署的面板地址；支持内网 HTTP/HTTPS，URL 只保存在手机本地。

正式发布版本从 [Releases](https://github.com/coulsontl/wol-panel/releases) 下载；Actions artifact 用于每次构建和测试。

### 从 GitHub Actions 构建

1. 打开仓库的 **Actions → Build Android APK → Run workflow**。
2. 运行完成后下载 `wol-panel-apk` artifact。
3. 可选：在仓库 Secrets 中配置固定签名 key，保证后续版本可覆盖安装：
   - `ANDROID_KEYSTORE_BASE64`
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_PASSWORD`
   - keystore alias 必须为 `wolpanel`。

未配置 Secrets 时，CI 会生成一次性的通用 debug key；APK 可以安装，但后续版本可能需要卸载重装。

### 本地构建

依赖 JDK 17、Android SDK platform 35、build-tools 35.0.0。按 `android/README.md` 创建签名 key 和密码文件（不要提交），然后：

```bash
bash android/build.sh
```

产物：`android/wol-panel.apk`。

### 注意

- APK 允许 HTTP 明文，方便内网访问；建议优先使用 HTTPS。
- 自签名 HTTPS 证书会被拒绝；请使用受信任证书或内网 HTTP。
- 更换服务器地址：在离线页点击「更改服务器地址」，或清除应用数据后重新打开。

## 结构

```
wol-panel/
├── app.py                        # Flask 后端：设备/计划 API、WOL、状态检测、调度器
├── run.py                        # Waitress 启动入口（默认 127.0.0.1:8099）
├── requirements.txt
├── Dockerfile
├── docker-compose.yml            # host 网络 + 数据卷；容器只监听回环
├── .env.example
├── deploy/
│   └── wol-panel.nginx.conf
├── scripts/
│   └── make_icons.py
├── static/
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── manifest.webmanifest
│   ├── sw.js
│   └── icons/
├── android/                      # 可选：WebView APK 源码
└── .github/workflows/
    ├── android.yml               # GitHub Actions 构建 APK
    ├── docker.yml                # GitHub Actions 构建并推送 Docker 镜像
    └── release.yml               # tag 触发 Release，附 APK 与 Docker 地址
```

## 安全边界

- 应用只绑定 `127.0.0.1:8099`，公网流量必须经 nginx 的 HTTPS 站点；nginx 与应用都会校验 Host。
- 所有 `/api/*`（除健康检查、登录、会话状态）都要求登录会话；所有写操作还要求 `X-CSRF-Token`。
- nginx 对 `/api/login` 做 `limit_req`（5 次/分钟，burst 3），应用再按客户端 IP 做 15 分钟 5 次失败锁定，并返回 `Retry-After`；失败记录持久化在 SQLite，重启不丢失。
- 唤醒目标只允许内网 / 回环 / 链路本地 IPv4，避免被当成公网 UDP 放大器或内网探测跳板。
- 登出会轮换 `session_epoch`，所有旧会话 cookie 立即失效；登录会话 7 天过期。
- 容器以 UID/GID `10001` 运行，根文件系统只读，`cap_drop: ALL` 仅保留 `NET_RAW`，启用 `no-new-privileges`、`pids_limit` 与内存上限。
- 密码和 `SECRET_KEY` 只放在部署机的 `.env`（600 权限）；不要把 `.env`、`data/` 或签名 keystore 提交到仓库。
- 任何知道密码的人都能唤醒设备；请使用强密码，并定期查看 nginx 访问/错误日志。

## License

[MIT](LICENSE)

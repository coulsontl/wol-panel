# WOL Panel Android APK

一个极简的 WebView 壳：首次启动时填写你部署的 WOL Panel 地址，之后直接加载该地址。支持内网 HTTP/HTTPS，URL 只保存在手机本地的 `SharedPreferences`，源码和 APK 里不内置任何服务器地址。

## 构建

依赖：

- JDK 17
- Android SDK platform 35、build-tools 35.0.0
- `ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向 SDK

```bash
bash android/build.sh
```

产物：`android/wol-panel.apk`。脚本在 Windows（Git Bash）和 Linux/macOS 下都可运行。

## 签名

构建脚本使用：

- `android/.android/wol-panel.jks`（PKCS12，alias `wolpanel`）
- `android/.android/keystore.pass`
- `android/.android/key.pass`

`.android/` 已在 `.gitignore` 中，**不要提交**。首次本地构建可以自己生成一个通用 key：

```bash
mkdir -p android/.android
keytool -genkeypair \
  -keystore android/.android/wol-panel.jks \
  -storetype PKCS12 \
  -alias wolpanel \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=WOL Panel, OU=Open Source, O=Example, C=US" \
  -storepass "your-store-password" \
  -keypass "your-key-password" \
  -noprompt
printf '%s' 'your-store-password' > android/.android/keystore.pass
printf '%s' 'your-key-password' > android/.android/key.pass
```

更换签名 key 后无法覆盖安装旧版本，只能卸载重装。

## GitHub Actions

`.github/workflows/android.yml` 会在手动触发或 `android/` 变更时构建 APK，并上传 `wol-panel-apk` artifact。

如需固定签名 key，在仓库 Secrets 中添加：

- `ANDROID_KEYSTORE_BASE64`：keystore 的 base64（`base64 -w0 android/.android/wol-panel.jks`）
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_PASSWORD`

keystore alias 必须是 `wolpanel`。未配置 Secrets 时，CI 会生成一次性的通用 debug key，APK 可安装，但后续版本可能需要卸载重装。

## 运行时行为

- 首次启动弹窗填写服务器地址，支持 `http://` 和 `https://`；内网地址也可以。
- 地址存在应用私有的 `SharedPreferences`，不会写入 APK 或仓库。
- 只允许在当前服务器同源内导航；外部链接交给系统浏览器。
- 离线或地址不可达时显示「暂时无法连接」，页面提供「重新加载」和「更改服务器地址」。
- SSL 错误直接取消；自签名 HTTPS 证书需要换成受信任证书，或使用内网 HTTP。

## 系统栏

状态栏/导航栏使用页面底色 `#F6F4F9` + 深色图标（API 27+；API 26 导航栏因系统不支持深色图标，保持深橙 `#D9631F` + 白图标）。图标外观同时设置 `WindowInsetsController` 的 `APPEARANCE_LIGHT_*` 和旧版 `SYSTEM_UI_FLAG_LIGHT_*`，并在 `onResume` / `onWindowFocusChanged` 重新应用。

Android 15（targetSdk 35）强制 edge-to-edge：根布局铺页面底色，内容区按 `systemBars() | displayCutout()`（bottom 再与 `ime()` 取 max）加 padding；padding 后必须用 `WindowInsets.Builder.setInsets(systemBars/displayCutout/ime, Insets.NONE)` 把边衬置 0 再交给 WebView，否则 WebView M144+ 会把同样的值转发给网页的 `env(safe-area-inset-*)`，造成双重 padding。

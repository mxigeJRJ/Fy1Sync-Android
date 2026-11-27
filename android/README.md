# Fy1Sync Android 原生工程集成与构建指南

本目录为 Fy1Sync Android（手机与平板全功能移植版）的 Kotlin + Gradle 原生工程，配合独立 Node 22 后端（`mobile/backend/`）与自适应前端（`dist/client/`）一起打包为 APK。

## 方式一：GitHub Actions 云端一键打包 APK（推荐）

本仓库已内置云端自动化工作流 [.github/workflows/android-apk.yml](../.github/workflows/android-apk.yml)，无需在本机安装 Android Studio、NDK 或交叉编译 Node 22：

1. 将代码推送到你自己的 GitHub 仓库后，进入仓库 **Actions -> Android APK Build**。
2. 点击 **Run workflow**（或推送 `android-v*` 标签），云端会自动完成：
   - 构建 Rust WASM、前端页面与独立移动后端并同步到 `android/app/src/main/assets/`；
   - 下载 Android `arm64-v8a` 版静态 `FFmpeg`（放入 `jniLibs/arm64-v8a/libffmpeg.so`）；
   - 使用 NDK r26d 交叉编译 Node.js `v22.15.0` 为 `arm64-v8a`（放入 `jniLibs/arm64-v8a/libnode_bin.so` 与 `libc++_shared.so`，编译结果自动缓存）；
   - 调用 Gradle 输出可直接安装的 `app-debug.apk` 与 `app-release.apk`。
3. 构建完成后在 Workflow 运行页面的 **Artifacts** 中下载 `Fy1Sync-android-arm64-apks` 即可安装到手机或平板。

## 方式二：本地 Android Studio / Gradle 打包

1. 在仓库根目录构建并同步前端与后端资产：
   ```bash
   npm ci
   npm run android:sync
   ```
   该命令会生成并同步：
   - `dist/client/` -> `android/app/src/main/assets/client/`
   - `dist/mobile-backend/` -> `android/app/src/main/assets/mobile-backend/`

2. 准备 `arm64-v8a` 原生二进制到 `android/app/src/main/jniLibs/arm64-v8a/`：
   - `libffmpeg.so`：Android arm64 静态 `ffmpeg` 可执行文件
   - `libnode_bin.so` 与 `libc++_shared.so`：在 Linux/macOS 下使用 Android NDK 执行 `./android-configure <ndk> 26 arm64 && make` 编译 Node 22+ 得到的 `out/Release/node`

3. 使用 Android Studio（配备 JDK 17 与 Android SDK 35）打开 `android/` 目录，执行 `Build -> Build APK(s)`。

## 方式三：无 Android SDK 时在本机浏览器仿真运行

```bash
npm run mobile:serve
```

在浏览器访问 `http://127.0.0.1:19480/?device=phone` 或 `?device=tablet` 即可预览。

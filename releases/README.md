# App 安装包目录

把 APK 放到 `releases/<appId>/<platform>/`，并在同目录维护 `latest.json`。

例如 Workbench 远程（appId `__UNI__99DA4AF`）：

```text
releases/__UNI__99DA4AF/android/
  latest.json
  __UNI__99DA4AF__20261213000000.apk
  __UNI__99DA4AF__20261213120000.wgt   # 可选：资源包热更新
```

`latest.json` 字段见仓库根目录 [README.md](../README.md#app-安装包发布)。`wgt` 是可选的热更新资源包，用 HBuilderX「制作应用 wgt 包」本地生成，版本号需高于当前 APK 才会被应用。覆盖 `latest.json` 后，App 下一次检查更新就会拿到新版本。

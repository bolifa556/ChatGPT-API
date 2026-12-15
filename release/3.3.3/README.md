# ChatGPT API 3.3.3

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.3-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.3-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.3-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.3-macos-arm64.dmg) |

## 本次更新

- 适配 Codex 26.1212.4238.0，修复更新后自定义模型发送按钮变灰、快速模式小闪电消失、切换模型后上下文窗口显示不准的问题。保留旧版客户端的兼容处理。
- 混合入口下，官方模型沿用你在 Codex 里设置的上下文窗口和自动压缩阈值，自定义模型仍按控制台里的各自配置运行。修复 Windows 退出时可能覆盖手动修改的问题。
- 改善自定义生图模型识别，兼容部分接口返回的图片格式。改图时，自动选择的替代模型只限同一 API 来源。接口明确拒绝 JSON 请求时，可改用文件上传。

## 更新方法

在控制台点击「检测更新」，更新完成后完全退出客户端，再从原入口打开。原有配置可以沿用。

macOS 用户如果仍在使用首次发布的 3.3.1 或更早的启动器，请退出客户端和控制台，从新版 DMG 将使用中的入口和控制台 App 替换到「应用程序」。已安装重发版 3.3.1 的用户可直接在控制台更新。

[项目说明](../../README.md)

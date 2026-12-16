# ChatGPT API 3.3.4

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.4-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.4-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.4-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.4-macos-arm64.dmg) |

## 本次更新

- 修复纯 API 入口下，电脑里已登录的 Free 账号可能导致 Codex 不加载原生生图工具的问题。原有登录信息保留，切回官方入口仍可继续使用。
- 修复部分自定义聊天模型明明支持图片输入，却沿用其他模型的纯文本配置，导致原生生图工具不可用的问题。

本次账号隔离仅适用于纯 API 入口。混合入口仍沿用官方登录状态，Free 账号下原生生图工具可能不可用。需要保存新登录时，请使用混合或官方入口。

## 更新方法

在控制台点击「检测更新」，更新完成后完全退出客户端，再从原入口打开。原有配置可以沿用。

macOS 用户如果仍在使用首次发布的 3.3.1 或更早的启动器，请退出客户端和控制台，从新版 DMG 将使用中的入口和控制台 App 替换到「应用程序」。已安装重发版 3.3.1 的用户可直接在控制台更新。

[项目说明](../../README.md)

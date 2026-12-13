# ChatGPT API 3.3.2

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.2-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.2-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.2-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.2-macos-arm64.dmg) |

## 本次更新

- 修复使用 DeepSeek 等自定义模型时，终端命令未执行、工具调用结果无法接回对话的问题。并行调用多个工具时，按调用编号匹配各自的参数和结果。
- 修复从侧边对话发起任务时报 `Unknown role: function` 的问题，以及子代理收不到任务或无法回传结果的问题。
- 改善工具参数错误提示。部分接口返回的参数格式有误时，客户端会显示具体原因，方便区分工具错误和网络断开。

在 Windows 的 `chatgpt-api` 入口，已用词元计划的 `deepseek-flash-2` 验证 Edge 浏览器操作和 Windows 桌面操作。可用的浏览器和插件取决于客户端及本机设置。

## 更新方法

在控制台点击「检测更新」，更新完成后完全退出客户端，再从原入口打开。原有配置可以沿用。

macOS 用户如果仍在使用首次发布的 3.3.1 或更早的启动器，请退出客户端和控制台，从新版 DMG 将使用中的入口和控制台 App 替换到「应用程序」。已安装重发版 3.3.1 的用户可直接在控制台更新。

[项目说明](../../README.md)

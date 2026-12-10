# ChatGPT API 3.2.10

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.2.10-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.2.10-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.2.10-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.2.10-macos-arm64.dmg) |

- 修复控制台将默认窗口读成模型最大容量的情况。当前配置默认取已知容量与 500K 中较小的值，已有手动配置优先。
- 兼容新版客户端的界面资源，恢复纯 API 入口的模型速度选择，以及混合入口在订阅额度用完时使用自己的 API 发消息。启动提示会指出受影响的功能和能定位到的模块。
- 改进 WebSocket 兼容性。上游在生成前拒绝续接历史时，可在新的 WebSocket 上用原上下文重试，保留已选速度档位。支持 WebSocket 的 API 也可接收由纯文本输入转换而来的消息数组。

更新前请完全退出客户端，安装时选择原目录即可保留 API 设置。使用方法见[项目说明](../../README.md)。

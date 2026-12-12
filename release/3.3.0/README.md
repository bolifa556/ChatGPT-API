# ChatGPT API 3.3.0

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.0-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.0-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.0-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.0-macos-arm64.dmg) |

- 支持新版客户端的 GPT-6.3 Astra Persistent 模式，保留客户端发送的任务指令和时间预算。若中转明确拒绝原生的 disabled 参数，启动器会省略该参数重试，实际推理强度由服务商决定。
- 修复侧边聊天切换到部分自定义模型后，因无法识别 agent_message 而中断的问题。
- 改进 WebSocket 断线恢复。临时回退到 HTTP 后，长对话也能重新尝试 WebSocket。已开始生成的请求不会因这项改动自动重发。
- 改进已知容量和思考档位识别。新模型默认使用已知容量与 500K 中的较小值，清空手动设置即可恢复默认。
- 修复新版客户端中官方额度用完后，切到自定义 API 模型仍无法发送消息的问题。
- 控制台改为自动保存，填好 API 地址和 Key 后自动获取模型列表。
- 控制台右上角新增「检测更新」。从 3.3.0 起，可直接下载后续正式版并在原目录更新，保留现有设置。

更新前请完全退出客户端，安装时选择原目录即可保留 API 设置。使用方法见[项目说明](../../README.md)。

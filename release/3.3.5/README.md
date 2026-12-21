# ChatGPT API 3.3.5

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.5-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.5-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.5-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.5-macos-arm64.dmg) |

## 本次更新

- API 地址可以填域名、带 /v1 的地址或完整接口地址。启动器按模型选择 Responses 或 Chat Completions，复用已验证的结果。
- 修复部分网关拒绝 search_content_types 导致消息发送失败的问题。保留联网搜索工具和其他搜索设置。
- 刷新目录后先显示模型列表，思考档位逐行更新。遇到限流会等待后重试，也可以单独检测某款模型。
- 容量检测成功后自动替换旧的已知容量，实测值以绿色加粗显示。手动填写的当前配置保持不变。
- 调整控制台表格、API 来源和使用说明的排版，统一弹窗样式。图片、决策、智能路由、推理路由和文字识别在已知容量列显示类型和用途提示。

## 更新方法

在控制台点击「检测更新」，更新完成后完全退出客户端，再从原入口打开。原有配置可以沿用。

macOS 用户如果仍在使用首次发布的 3.3.1 或更早的启动器，请退出客户端和控制台，从新版 DMG 将使用中的入口和控制台 App 替换到「应用程序」。已安装重发版 3.3.1 的用户可直接在控制台更新。

[项目说明](../../README.md)

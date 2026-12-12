# ChatGPT API 3.3.1

| 平台 | 安装包 |
| --- | --- |
| Windows x64 | [下载 ZIP](ChatGPT-API-Launcher-3.3.1-win-x64.zip) |
| Linux x64 | [下载安装包](ChatGPT-API-Provider-3.3.1-linux-x64.tar.gz) |
| Linux ARM64 | [下载安装包](ChatGPT-API-Provider-3.3.1-linux-arm64.tar.gz) |
| macOS Apple Silicon | [下载 DMG](ChatGPT-API-Provider-3.3.1-macos-arm64.dmg) |

- 修复在长对话中从 GPT 切换到 MiniMax、DeepSeek 等模型时出现的 incompatible_compacted_history 错误。切换后保留可读消息、明文摘要和工具记录，仅保存在 GPT 加密块中的内容仍无法跨模型读取。
- 修正部分接口重复计算缓存用量、流式回复沿用旧合计导致的提前压缩。适配新版 Codex 的上下文显示。
- 新增模型默认已知容量为 1000K，当前配置为 500K。刷新目录仅用短输入检测新模型的思考档位，容量实测改为手动触发。已有配置继续保留。
- 减少启动时的重复读取和界面加载量。修改本地偏好后复用有效的模型列表，退出时合并项目和对话配置的恢复步骤。

已安装 3.3.0 的用户可在控制台点击「检测更新」。更新完成后请完全退出客户端，再从原入口打开。手动安装时选择原目录即可保留设置。详见[项目说明](../../README.md)。

# SSH 面板

[English](./README.en.md)

在 DeepSeek Harness 对话里操作远端服务器，在右侧 SSH 终端查看命令和输出。你在终端第一次敲键后就接管这条 shell；Agent 仍可读取输出，需要继续输入时会另开终端。

![SSH 面板中的远端终端](docs/assets/workspace-light.png)

## 快速开始

1. 使用 DSH `0.2.3-alpha.2` 或更高版本。以 `web` profile 为例，运行 `dsh plugin --profile web add ./dsh-ssh-panel-1.0.0.tgz` 安装，再重启该 profile。从 0.7 或更早版本升级时，请在重启前迁移旧数据。[安装与升级](./INSTALL.md)
2. 打开一个对话，点右上角终端按钮，选择「SSH」，连接服务器。Agent 默认可以按名称连接已保存的服务器。你可以在「设置 → SSH 面板」关闭「AI 自动连接」。
3. 在对话中问「这台机器还剩多少内存？」或切到「文件」浏览登录主目录。Linux 状态页可查看 CPU、内存、磁盘、网络、进程及可用的 NVIDIA GPU 读数。[产品指南](./docs/product-guide.md)

## 日常操作

| 任务 | 在哪里操作 |
| --- | --- |
| 命令 | 在「终端」切换本对话的 shell。快捷命令填入当前输入行，按 Enter 才执行。调用 `ssh_batch` 时由你勾选目标服务器。 |
| 文件 | 在「文件」浏览、上传和下载文件；文本编辑上限为 10 MiB。遇到保存冲突会保留草稿；上传显示「提交结果待核对」时，先核对远端文件再重试。 |
| 网络 | 在「转发」创建本地、远程或动态 SOCKS5 转发。断开 SSH 连接会关闭关联隧道。 |
| 服务器 | 在设置中管理分组、共享凭据、跳板链和远程工作区，可导入 OpenSSH 配置或导出加密备份。 |

界面截图：[状态](./docs/assets/status-light.png) · [文件](./docs/assets/files-light.png) · [设置](./docs/assets/settings-light.png)

## 安全模型

- 已保存的密码和私钥由 DSH 本机凭据库管理。主机指纹按主机、端口和算法校验，默认首次信任新密钥；同一算法的指纹变化会阻止连接。
- Agent 操作遵循当前 DSH 对话的权限。面板发起的审批等待 120 秒，超时即拒绝。Agent 创建非回环监听或远程转发时，默认也要确认；有效策略为「全部放行」时可直接建立。
- 经面板批准的简单删除，`ssh_exec` 或 `sftp_delete` 可将目标移入远端 `~/.dsh-trash/`。复杂删除和策略直接放行的 shell 删除可能永久生效；`terminal_send` 中的命令按原样执行，文件面板确认删除后也会永久生效。

## Agent 工具

交互式终端使用 DSH 官方「持久化终端」插件。Agent 先调用 `terminal_open`（`type` 为 `ssh-panel`）取得会话 ID，再用 `terminal_send` 或 `terminal_read` 操作。以下是 SSH 面板默认注册的工具。

| 类别 | 工具 |
| --- | --- |
| SSH | `ssh_list` · `ssh_connect` · `ssh_connect_profile` · `ssh_info` · `ssh_exec` · `ssh_disconnect` |
| SFTP | `sftp_list` · `sftp_read` · `sftp_write` · `sftp_mkdir` · `sftp_rename` · `sftp_delete` · `sftp_upload_file` · `sftp_upload_dir` · `sftp_download_dir` |
| 转发 | `tunnel_start` · `tunnel_stop` · `tunnel_list` |
| 批量与状态 | `ssh_batch` · `ssh_status` |
| 会话日志 | `ssh_session_log_list` · `ssh_session_log_read` · `ssh_session_log_search` |

## 开发与许可

构建、测试和打包命令见[安装指南](./INSTALL.md)。界面开发见 [UI 规范](./docs/ui-guidelines.md)和[图标来源](./docs/icon-pipeline.md)。

[变更记录](./CHANGELOG.md) · [MIT 许可](./LICENSE) · [第三方组件](./THIRD_PARTY_NOTICES.md)

# SSH panel

[简体中文](./README.md)

Work on a remote server from a DeepSeek Harness conversation and follow the commands and output in the SSH terminal beside it. Your first keystroke takes control of that shell. The agent can still read its output and can open another terminal when it needs to type.

![Remote terminal in the SSH panel](docs/assets/workspace-light.png)

## Quick start

1. Use DSH `0.2.3-alpha.2` or later. Install the release `.tgz` into your profile, then restart it. For example, run `dsh plugin --profile web add ./dsh-ssh-panel-1.0.0.tgz` for the `web` profile. When upgrading from 0.7 or earlier, migrate the old data before restarting. [Installation and migration (Chinese)](./INSTALL.md)
2. Open a conversation, click the terminal button at the top right, choose **SSH** and connect to a server. By default, the agent can connect to saved servers by name. You can turn off **AI auto-connect** in the SSH panel settings.
3. Ask “How much memory is free?” or open **Files** to browse the remote home directory. On Linux, **Status** shows CPU, memory, disk, network, processes and available NVIDIA GPU readings. [Product guide (Chinese)](./docs/product-guide.md)

## Everyday tasks

| Task | Where to go |
| --- | --- |
| Commands | Switch between this conversation’s shells in **Terminal**. Snippets fill the current input line. Press Enter to run one. For `ssh_batch`, you select the target servers. |
| Files | Browse and transfer files, or edit a text file up to 10 MiB. A save conflict keeps your draft. If an upload shows **Commit unconfirmed**, check the remote file before retrying. |
| Networking | Open **Forwarding** to create local, remote or dynamic SOCKS5 forwards. Disconnecting SSH closes its tunnels. |
| Servers | Manage groups, shared credentials, jump hosts and remote workspaces in settings. Import OpenSSH configurations or export an encrypted backup. |

[Status screenshot](./docs/assets/status-light.png) · [Files screenshot](./docs/assets/files-light.png) · [Settings screenshot](./docs/assets/settings-light.png)

## Security model

- DSH stores saved passwords and private keys in its local credential store. By default, the panel trusts a new host key on first use and refuses a changed fingerprint for the same host, port and algorithm.
- Agent actions follow the current DSH conversation’s permissions. Approval requests from the panel expire after 120 seconds. Non-loopback listeners and remote forwards requested by the agent require confirmation by default. An effective Allow All policy permits them directly.
- For a simple delete approved by the panel, `ssh_exec` or `sftp_delete` can move the target to `~/.dsh-trash/` on the server. Complex deletions and shell commands allowed to run directly can be permanent. Commands sent through `terminal_send` run as typed, and deleting a file in the panel is permanent once confirmed.

## Agent tools

Interactive terminals use the official DSH persistent-terminals plugin. The agent calls `terminal_open` with `type` set to `ssh-panel`, then uses the returned session ID with `terminal_send` or `terminal_read`. The SSH panel registers the following tools by default.

| Group | Tools |
| --- | --- |
| SSH | `ssh_list` · `ssh_connect` · `ssh_connect_profile` · `ssh_info` · `ssh_exec` · `ssh_disconnect` |
| SFTP | `sftp_list` · `sftp_read` · `sftp_write` · `sftp_mkdir` · `sftp_rename` · `sftp_delete` · `sftp_upload_file` · `sftp_upload_dir` · `sftp_download_dir` |
| Forwarding | `tunnel_start` · `tunnel_stop` · `tunnel_list` |
| Batch and status | `ssh_batch` · `ssh_status` |
| Session logs | `ssh_session_log_list` · `ssh_session_log_read` · `ssh_session_log_search` |

## Development and license

See the [installation guide (Chinese)](./INSTALL.md) for build, test and packaging commands. For interface changes, see the [UI guidelines](./docs/ui-guidelines.md) and [icon sources (Chinese)](./docs/icon-pipeline.md).

[Changelog (Chinese)](./CHANGELOG.md) · [MIT license](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)

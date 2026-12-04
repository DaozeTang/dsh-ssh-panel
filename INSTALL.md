# 安装

要求 DSH `>=0.2.3-alpha.2`。下例使用 `web` Profile。Desktop 用户先打开一次应用再完全退出，将 `--profile web` 改为 `--profile desktop`，安装后重开应用。**0.7 及更早版本请先看[旧版迁移](#旧版迁移)。**

## 从压缩包安装

从[发布页](https://github.com/DaozeTang/dsh-ssh-panel/releases)下载 `.tgz`，在下载目录运行（文件名按实际版本替换）。离线安装需提前缓存运行时依赖。

```bash
dsh plugin --profile web add ./dsh-ssh-panel-1.1.0.tgz
dsh web
```

## 从源码安装（本地开发）

```bash
git clone https://github.com/DaozeTang/dsh-ssh-panel.git
cd dsh-ssh-panel
npm install
dsh plugin --profile web add "$PWD"
dsh web
```

源码 `.zip` 从解压后的项目根目录执行 `npm install` 及后续命令。`prepare` 会构建 `lib/`；链接安装后需保留源码目录。

## 升级

同包名升级时，`add` 新的 `.tgz`；使用 registry 时运行 `dsh plugin --profile web add dsh-ssh-panel@1.1.0`（换成已发布的版本）。链接安装则更新源码后运行 `npm install`。完整重启目标 Profile，原有资源与凭据继续可用。

### 旧版迁移

1. 保留旧安装包，退出所有共用 DSH 数据目录（默认 `~/.dsh`）的实例。将该目录备份到仅自己可访问的位置，其中含凭据和原始日志。
2. `dsh plugin --profile web remove dsh-harbor` 移除旧包，按上文安装新版，保持 DSH 关闭。
3. 在目标 Profile 目录（Web 默认为 `~/.dsh/profiles/web`）先预演再迁移；自定义数据目录须给**两条命令**都追加 `--home "/实际/数据目录"`。

```bash
node node_modules/dsh-ssh-panel/scripts/migrate-legacy-data.mjs --dry-run
node node_modules/dsh-ssh-panel/scripts/migrate-legacy-data.mjs
```

预演只打印计划。两种模式都先检查全部目标，内容相同则跳过，冲突则在写入前退出。核对冲突并重新预演。正式迁移复制 `storages/harbor_*.json`、`harbor-logs/` 与 `harbor-transfer-journal.json` 到新名称，给 `.credentials.yaml` 添加 `DSH_SSH_PANEL_*` 键，同时保留旧数据。原始凭据备份 `.credentials.yaml.bak-harbor` 仅所有者可读写，重名且内容不同时追加序号。

**中断**后继续停机，重跑预演和正式命令即可补齐。残留的私有 `.ssh-panel-migrate-*` 暂存目录会被跳过。再次预演显示 `nothing to migrate` 后启动 DSH，核对资源和日志并试连。浏览器内的终端外观与快捷命令需重新设置。

**回滚**时先停机并另存升级后的新增数据，再卸载新版、用 `dsh plugin --profile web add ./dsh-harbor-0.7.0.tgz` 装回所保存的旧包（换成实际路径）。旧版可读取原文件与旧凭据键。若要恢复精确旧状态，从停机备份还原；还原整份凭据文件也会撤销其他插件后续修改。重启并试连。

## 验证

用 `dsh plugin --profile web list dsh-ssh-panel --depth 0` 核对包版本。重启后打开「设置 → SSH 面板」，在对话右侧终端中打开「SSH」标签，让 Agent 调用 `ssh_list`。

- **找不到标签**：确认目标 Profile 的 `dsh.profile.bundles` 列有 `dsh-ssh-panel`、插件已启用且宿主提供 `sidebarRightTabs`、`sidebarRight`。缺 `lib/client.js` 时在源码目录运行 `npm install && npm run build` 后重启。若通过 Git 安装且 pnpm 阻止 `prepare`，按提示在该 Profile 的 `pnpm-workspace.yaml` 里用 `allowBuilds` 放行对应包后重装。
- **缺少部分功能**：Agent 交互终端需启用官方「持久化终端」插件。流式传输需宿主 `webServer` 的认证路由（Host、Origin 与 Cookie 校验），状态采样需远端 Linux 的 POSIX shell 与 `/proc`。插件运行使用宿主 Node，无需额外的 SSH 或 SFTP 客户端。

## 开发命令

在源码根目录运行，CI 使用 Ubuntu 和 Node.js 22。

```bash
npm ci                    # 按锁文件安装并构建
npm run build             # 分别构建用 npm run build:host 或 npm run build:client
npm run lint && npm run i18n:extract && npm test
DSH_TEST_BUILT_HOST=1 node --test test/host/files/local-sshd-sftp.mjs test/integration/local-sshd-monitor.mjs
npm run preview:ui        # 离线预览 → preview/out/
npm run pack:release      # .tgz 和源码 .zip → release/
node test/meta/release-packaging.mjs --archives  # 验证 Git 与解压 ZIP 的打包结果
npm run clean             # 清理 lib/、preview/out/、release/
```

`npm run install:dev` 用 `add "$PWD" -w` 重新注册源码目录。主题快照用 `npm run theme:snapshot -- <dsh-ui-theme>/src/styles`。[预览参数与界面约定](./docs/ui-guidelines.md)

## 卸载

运行 `dsh plugin --profile web remove dsh-ssh-panel` 并重启；DSH 数据目录保留资源、凭据、指纹和日志。

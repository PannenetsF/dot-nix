# Agent 导读 (AGENTS.md)

本文件给后续接手的 AI Agent 一个项目级地图：这个仓库现在不只是
Home Manager dotfiles，而是 **Nix Home Manager + nix-darwin + Homebrew**
共同管理的个人开发环境配置库。

## 1. 项目定位

仓库名通常称为 `dot-nix` / `nix-hm`，实际路径多为
`$HOME/.config/nix-hm`。它负责：

- 通过 `init.sh` 一键安装/修复 Nix、拉取本仓库并激活配置；
- 用 Home Manager 管理用户级 shell、CLI、Neovim、tmux 和 dotfile 链接；
- 在 macOS 上默认用 nix-darwin 管理系统级设置、Homebrew、GUI app、defaults、
  Touch ID sudo 和部分 launchd agent；
- 在 Linux 上保留 Home Manager 激活路径，服务器初始化仍由
  `install-linux-server.sh` 执行。

支持的系统：

- `x86_64-darwin`
- `aarch64-darwin`
- `x86_64-linux`
- `aarch64-linux`
- Linux 额外提供 `*-linux-host` profile（更完整的主机工具集）和
  `*-linux-docker` profile（精简的容器层，激活期不联网）。

## 2. 启动与激活流程

`init.sh` 是唯一推荐入口。常用方式：

- `bash ~/.config/nix-hm/init.sh`
- `hm-update`
- `hm-upgrade` 或 `bash init.sh --upgrade`
- Linux 主机工具集：`bash init.sh --host` 或 `NIX_HM_PROFILE=host bash init.sh`
- Linux 容器层：`bash init.sh --docker` 或 `NIX_HM_PROFILE=docker bash init.sh`
  （`--host` 与 `--docker` 互斥，`--docker` 仅限 Linux）
- macOS 强制走 Home Manager 旧路径：`bash init.sh --home-manager` 或
  `NIX_HM_USE_HOME_MANAGER=1 bash init.sh`

启动脚本的真实职责：

1. 读取 `PF_proxy` / `PF_http_proxy` / `PF_https_proxy` / `PF_no_proxy` 等代理变量，
   并同步到标准大小写 proxy 环境变量。
2. 自动安装 Nix。macOS 默认使用 Determinate pkg installer，可用
   `NIX_HM_DARWIN_NIX_INSTALLER=cli` 切换到 CLI installer；Linux 使用
   Determinate CLI installer。CLI installer 冻结在固定 release tag
   （`NIX_HM_DETERMINATE_TAG`，默认 `v3.17.2`），需要跟进新版时显式覆盖
   （例如 `NIX_HM_DETERMINATE_TAG=latest`）；pkg URL 用
   `NIX_HM_DETERMINATE_PKG_URL` 覆盖。
3. source Nix profile，确保 `nix` 可用。
4. 写入仓库托管的 Nix cache 配置块：
   - 用户配置：`$HOME/.config/nix/nix.conf`
   - daemon 配置：`/etc/nix/nix.custom.conf`，并在 `/etc/nix/nix.conf` 中 include
   - 如有 daemon 变更会尝试重启 `nix-daemon`
   - substituter 默认 `https://mirrors.ustc.edu.cn/nix-channels/store
     https://cache.nixos.org/`（中国镜像在前），对所有平台/profile 生效；
     海外网络或需要换源时用 `NIX_HM_SUBSTITUTERS` 整体覆盖，
     `NIX_HM_TRUSTED_PUBLIC_KEYS` 同理。
5. 对本仓库执行安全 `git pull --rebase`：有未提交、暂存或未跟踪改动时会跳过，
   避免覆盖本地工作。
6. 如果 pull 后 `init.sh` 自身更新，会 `exec` 重新运行一次新脚本。
7. `--upgrade` 会先确认，再执行 `nix flake update`；macOS 上 darwin-rebuild
   switch 成功后还会读取**新激活系统** `/run/current-system/activate` 引用的
   Brewfile，依次执行 `brew update`、`brew bundle --file=… --upgrade`，以及
   `HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ASK=1 brew upgrade --greedy --fetch-HEAD`
   （覆盖 `version :latest` / `auto_updates true` cask、传递依赖 formula 与
   HEAD formula 如 `tdlib`；`HOMEBREW_NO_ASK=1` 避免 Homebrew 7 二次确认）。普通
   `hm-update` 不升级任何 brew/cask（nix-darwin 激活固定
   `brew bundle --no-upgrade`，见 `nix-darwin/homebrew.nix`）。
   **两种路径在 switch 成功后都跑 `converge_homebrew_bundle`**（严格声明式
   brew 集合）：`brew bundle cleanup --force` 卸载所有不在 Brewfile 里的
   formula/cask，再重 trust 全部 tap（cleanup 会把 trust store 整体替换为
   Brewfile `trusted:` 条目，而 nix-darwin 生成的 Brewfile 发不出该键），
   最后 `brew cleanup` 清旧版本/下载缓存。**cleanup 子进程必须带
   `HOMEBREW_NO_REQUIRE_TAP_TRUST=1`**：信任被清空后第三方 tap formula 的
   递归依赖元数据加载被信任门拦截，递归依赖保护对 emacs-plus 整棵依赖树
   失效，gdk-pixbuf/pango/librsvg/gcc 等会被当孤儿误删（Brewfile 在只读
   nix store，本身即可信输入）。不能用 nix-darwin 的
   `onActivation.cleanup="uninstall"`：Homebrew 7 已移除 `brew bundle
   install --cleanup` 开关（"disabled, no replacement"），该模式生成的
   flag 会直接让激活失败。Brewfile 路径可用 `NIX_HM_SYSTEM_BREWFILE` 覆盖
   （测试用）。
8. macOS 默认先运行 `brew/install.sh` 确保 Homebrew 和必要 tap 可用，然后通过
   `nix run .#darwin-rebuild -- switch --flake .#<system> --impure` 激活
   nix-darwin。非 root 运行时会通过 `sudo env` 传入 `NIX_HM_USER` 和
   `NIX_HM_HOME`。这一次 `sudo` 就是唯一的管理员授权点；不再默认预授权
   （`sudo -v`），因为在 `timestamp_timeout=0` 或仅 Touch ID 的机器上凭据无法
   复用，预授权只会多弹一次。需要提前预授权 + keepalive 时设
   `NIX_HM_SUDO_KEEPALIVE=1`。
9. Linux 或 macOS `--home-manager` 路径会执行
   `nix run nixpkgs#home-manager -- switch -b backup --flake .#<system>`。

重要环境变量：

- `NIX_HM_USER` / `NIX_HM_HOME`：显式指定 flake 评估时的用户和 home 目录。
- `DEBUG=1`：打开 shell trace，并传给 `NIX_HM_DEBUG`。
- `NIX_HM_SUDO_KEEPALIVE=1`：可选，提前 `sudo -v` 预授权并 keepalive；默认关闭，
  让 `darwin-rebuild` 自己发起唯一一次 sudo 提示。
- `NIX_HM_USE_HOME_MANAGER=1`：macOS 上跳过 nix-darwin，使用 Home Manager。
- `NIX_HM_DETERMINATE_TAG`：覆盖冻结的 Determinate CLI installer release tag。
- `NIX_HM_BREW_BOOTSTRAP`：替换 Homebrew bootstrap 脚本，测试里常用。
- `PIP_POSTFIX`、`PIP_INDEX_URL`、`PIP_TRUSTED_HOST` 等：会保留给激活脚本使用。

## 3. Flake 与模块结构

`flake.nix`

- 输入：
  - `nixpkgs/nixos-25.05`
  - `nixpkgs/nixos-unstable`
  - `home-manager/release-25.05`
  - `nix-darwin/nix-darwin-25.05`
- `mkUserHome` 从 `NIX_HM_*`、`SUDO_USER`、`USER`、`HOME` 推导用户名和 home。
  macOS sudo 场景尤其依赖这里，避免把用户 home 错推成 `/var/root`。
- `mkHomeConfig` 接受 `isHost` 与 `isDocker` 两个开关，通过 `extraSpecialArgs`
  传给 `home.nix`。
- 输出：
  - `homeConfigurations`：Linux（默认桌面/服务器）、Linux host、Linux docker、
    Darwin Home Manager 配置。
  - `darwinConfigurations`：macOS 默认系统配置。
  - `apps.<darwin-system>.darwin-rebuild`：供 `init.sh` 通过 flake app 调用。

`home.nix`

- 不直接读取环境变量。用户名和 home 目录必须由 `flake.nix` 通过
  `extraSpecialArgs` 传入。
- 校验 `home.homeDirectory` 必须是绝对路径。
- 分层选择逻辑：
  - 总是导入 `modules/common.nix`。
  - `isHost && !isDocker` 时导入 `modules/host.nix`（容器保持精简，`isDocker`
    强制关闭 host 层）。
  - host 层（macOS 与 Linux host）共同导入 `modules/herdr-launchers.nix`，
    五个 herdr popup launcher 链接只有这一个来源。
  - Linux：`isDocker` 时导入 `modules/linux-docker.nix`，否则
    `modules/linux.nix`。
  - Darwin 导入 `modules/darwin.nix`。

`modules/common.nix`

- 管理通用 CLI 包：`git`、`lazygit`、`tmux`、`curl`、`wget`、`lua`、`gdb`、
  `nixfmt-classic`、`clang-tools`、`fzf`、`ripgrep`、`tree-sitter`、
  `vim-language-server`、`universal-ctags`（部分取自 `pkgsUnstable`）。
- 管理 Zsh、Bash、Neovim、tmux 和通用 session variables。
- `shellProfileInit` 同时服务于 zsh 和 bash：
  - source Nix daemon 或 single-user profile；
  - 加入 `/run/current-system/sw/bin`、`/etc/profiles/per-user/$USER/bin`、
    `$HOME/.nix-profile/bin`；
  - macOS 加入 `/opt/homebrew/*` 和 `/usr/local/*`；
  - source `hm-session-vars.sh` 时临时关闭 `nounset`。
  - 末尾前置 `~/.local/bin/claude-shim` 与 `~/.local/bin/codex-shim`：两者只预写
    当前目录/repo 根/linked worktree 主 checkout 的目录 trust，Claude 写
    `~/.claude.json`，Codex 追加缺失的 `projects.<root>.trust_level` 到
    `$CODEX_HOME/config.toml`；不放开命令审批、沙箱或 hooks trust。
- zsh 内含 lazy NVM、TERM fallback、natural text editing bindkey、
  `hm-update` / `hm-upgrade` alias，并 source 仓库外的 `local.zsh`（git 忽略，
  放机器本地私有别名/token）。
- Bash completion 故意关闭，兼容 macOS `/bin/bash` 3.2。

`modules/host.nix`

- 主机级开发工具集，包含 `cmake`、`docker`、`gcc`、`jq`、`pandoc`、`poppler`、
  多个 language server（`bash`、`lua`、`yaml`、`ltex`、`vscode-langservers` 等）、
  `pythonEnv`（`python3.withPackages`：`jedi-language-server`、`pip`、`pynvim`、
  `ruff`）、`shfmt`、`stylua`、`gh`、`go`、`tree-sitter`、`ty` 等。
- macOS host 额外加 `colima`、`rar`、`sketchybar`、`terminal-notifier`、
  `yabai`、`macism`。
- 不要把特别巨大的包无脑塞进默认 host 集合；现有测试明确防止
  `texliveFull` 进入这里。

`modules/darwin.nix`

- Home Manager 的 macOS 用户层配置：
  - 链接 `skhd`、`kitty`、`zed`、`neovide` 配置；
  - 启用 `services.skhd`，配置来自 `config/skhd/skhdrc`；
  - 创建 `~/Library/Logs/skhd` 和 `~/Pictures/Screenshots`；
  - 激活前把 `zed/settings.json` 从 symlink 复制成可写文件（首次 seed），并清理旧的
    symlink / git 版 kitty 配置目录；激活后把 `config/karabiner/karabiner.json`
    原子同步为可写普通文件（`0600`，避免 Karabiner-Elements 17+ 对只读 Nix store
    symlink 报不可写警告）；
  - 激活后 source HM session vars、补 PATH，并执行 Nix store 中的
    `install-macos.sh`。

`modules/linux.nix`

- Linux 桌面/服务器层。激活后执行 Nix store 中的 `install-linux-server.sh`
  （联网 clone dot-nvim、初始化 Neovim），随后在 emacs 可用时执行
  `install-doom.sh` 引导 Doom Emacs（细节见 §5）。

`modules/linux-docker.nix`

- Linux 容器/Docker 层。只导入 `modules/common.nix` 的共享配置，**不**运行
  `install-linux-server.sh`，激活期不联网，适合无头、可丢弃的镜像；`isDocker`
  也强制关闭 `modules/host.nix`。

## 4. macOS 系统层：nix-darwin

`nix-darwin/window-manager.nix`（OmniWM 是唯一受管窗口管理器）

- OmniWM 是 Apple Silicon（macOS 26+）唯一的受管 WM；旧 AeroSpace +
  workspace 指示器 + JankyBorders 组合已停用并整体归档到
  `deprecated/00-aerospace-indicator/`（含 nix 胶水冻结快照与手动恢复说明），
  不参与求值/激活/测试。
- OmniWM stable cask 在 `homebrew.nix` 无条件声明；旧 cask/formula 不留盘：
  每次 darwin switch 后 init.sh 跑 `brew bundle cleanup --force` 收敛
  （Homebrew 7 移除了 `--cleanup` 开关，nix-darwin 的
  `onActivation.cleanup` 保持 `"none"`，见 §2 第 7 条）；本地 tap staging
  里的退役 cask 文件也在 preActivation 显式 `rm`。回滚参照
  `deprecated/00-aerospace-indicator/`。
- 用户激活时 preActivation 运行 `config/omniwm/stop-aerospace.sh`，先 bootout
  旧 AeroSpace/indicator/borders LaunchAgents **并删除其 RunAtLoad plist**
  （只 bootout 不删文件，下次 GUI 登录整套会被 launchd 重新拉起），再仅对
  当前用户残留进程发 SIGTERM（拒绝 force-kill）。求值/测试不影响桌面。
- OmniWM 不设自动启动 agent，首次启动、授权、显示器路由由用户操作。
  设置由 OmniWM 首次生成并保持可写，nix 不软链、不整文件覆盖。
- 机器无关的固化键位由 `config/omniwm/apply-hotkey-overrides.sh` 在
  postActivation 以用户身份改写进 OmniWM 自有的 settings.toml：只改固定
  action id 的 `binding`（hjkl 焦点/移动、逗号句号卷轴、`⌥R` 尺寸循环、
  `⌥⇧/` 布局切换、REV 2 起把 OmniWM 默认的 `⌃⌥F` 列扩展动作解绑——
  `ctrl+alt` 字母层归 herdr，`⌃⌥F` 是全局 goto）和固定表标量
  （`SCALAR_SPECS`，REV 3 起：`[general].systemHyperTrigger=None`、
  `[focus].moveMouseToFocusedWindow=true`、一组 `[workspaceBar]` 外观偏好；
  支持 string/bool/float，缺键在对应表段末尾补写），不碰显示器
  路由 / workspace UUID 等机器本地段。新增机器无关 GUI 偏好时加进
  `SCALAR_SPECS` 并 bump REV，不要整文件覆盖 settings.toml。脚本平台中立（禁止特权/包管理关键词，
  有测试断言），nix 模块只负责越权运行。每个 REV seed-once 并写
  `.hotkey-overrides.rev`，之后 GUI 改键不被覆盖；改固化键位要 bump REV，
  `OMNIWM_HOTKEY_FORCE=1` 强制重跑。settings.toml 尚未生成时脚本跳过。
  REV 5 在 schema v5+（OmniWM 0.8+）seed `[niri].moveWindowStacksIntoColumn=false`，
  让单窗口列的横向移动换位而非堆入相邻列；旧 schema 不补这个新键，stamp 用
  `5-legacy`，升级到 v5 后下一次运行可正常 seed REV 5。不要把新键无条件写进旧 schema。
  改键表时同步 `docs/omniwm-keybindings.md` 与测试
  `tests/omniwm_hotkey_overrides_test.sh`。
- OmniWM 强制 `spans-displays = false`（开启独立 Spaces，是该偏好的唯一
  声明处，`macos-defaults.nix` 不再设置它），改变后需注销登录。
  `/etc/dot-nix/window-manager` 固定写 `omniwm`，供 acceptance 判断。
- 上手指南见 `docs/omniwm-trial.md`（含首次启动顺序）。激活只能用户自己执行。

`nix-darwin/configuration.nix`

- 导入：
  - `app-defaults.nix`
  - `gui-apps.nix`
  - `homebrew.nix`
  - `macos-defaults.nix`
  - `herdr-watchdog.nix`
- `system.primaryUser = username`，并设置 `users.users.${username}.home = homeDir`。
- `nix.enable = false`：Determinate Nix Installer 管理 Nix daemon，nix-darwin 不接管。
- 开启 Touch ID sudo，并启用 reattach 以兼容 tmux/screen。
- 关闭系统级 zsh completion，避免和 Home Manager/oh-my-zsh 双重初始化。
- 启用 `services.openssh` 与 `networking.wakeOnLan`；`alwaysOnPowerAvailability`
  activation 用 `pmset -a`（AC 与电池两套配置）把 sleep/displaysleep/disksleep/
  standby 全部置 0，并 `pmset -a disablesleep 1` 置 SleepDisabled——仅 idle sleep=0
  挡不住电池合盖的 Clamshell Sleep（2026-12-04 实测 65 次 Maintenance Sleep；
  2026-12-06 12:49 合盖后又睡到 15:15，Ovis 同步断线），整机永不休眠保证 Ovis
  反向隧道 7×24 可达。脚本正文必须显式挂到 `extraActivation.text`：这版
  nix-darwin 只执行 pre/extra/postActivation，单独的命名 activationScript
  不会进入 `activate`。`acPowerCaffeinate` daemon（`caffeinate -s`）保留作
  disablesleep 被 OS 更新重置时的兜底断言。
- `remoteManagementCurtainMode` 是命名脚本，但尚未挂到 pre/extra/postActivation，
  因此不会随 switch 执行；需要应用 curtain 模式时先把它接入 `postActivation`。
- 内嵌 Home Manager，`isHost = true`，所以 macOS 默认包含 host 工具集。

`nix-darwin/homebrew.nix`

- Homebrew 包、cask 和 tap 的声明位置。
- `brew/install.sh` 只负责安装 Homebrew、更新 tap、预 trust 必要 formula；
  不要在 bootstrap 脚本里新增长期 app 清单。
- preActivation 会在 `~/.cache/dot-nix/homebrew-local-tap` 生成本地 tap，
  用于 unpinned（`version :latest`）的 WhatPulse 系列 cask（7.0+ 走统一 universal
  DMG `macos/whatpulse-mac-latest.dmg`，并动态探测安装器 `.app` 的
  `CFBundleExecutable`），并 trust `dot-nix/local`。
- GUI app cask 例如 `1password`、`chatgpt`、`claude`、`claude-code`、`codex`、
  `firefox`、`kitty`、`maccy`、`microsoft-edge`、`obsidian`、`omniwm`、
  `raycast`、`visual-studio-code`、`zed`、`zotero`，以及本地 tap 的
  WhatPulse 系列在这里维护。停用的 AeroSpace 与 Herdi cask 不再进 tap staging
  和 Brewfile（preActivation 显式 `rm -f` 清理旧 staging 文件）；AeroSpace 留在
  `deprecated/00-aerospace-indicator/`，preActivation 还会 `untap` 掉
  `nikitabobko/tap` 与 `felixkratz/formulae`。
- 字体 cask（`font-sarasa-gothic`、`font-lxgw-wenkai`、
  `font-symbols-only-nerd-font`、`font-ubuntu-mono-nerd-font`、
  `font-sf-pro`）也在这里声明：GUI app（kitty、Emacs）只走 CoreText
  字体注册表，而 `gui-apps.nix` 里的 nix `nerd-fonts.*` 包装在 nix store、
  不注册给 CoreText，没有 cask 两边都看不到。**Sarasa Term SC** 是 kitty
  与 Doom 的共用字体（Iosevka Term 字形的 Latin + 思源黑体 CJK，严格
  500/1000 即天生 2:1 网格，且 UAX ambiguous 符号——箭头/制表符——保持半角
  一格；`Mono SC` 变种把这些符号画成全角，终端 UI 会错位，不要用。旧
  Iosevka NF 是 600 Latin，与 LXGW fallback 的 1000 全角不成整数比、中英
  混排错位，cask 已移除）；LXGW WenKai Mono 仅作 Doom 的**追加** CJK
  fallback。**踩坑固化（macOS GUI Emacs）**：dot-doom 的 fontset 钩子必须
  把 `symbol` charset **显式映射到 Sarasa Term SC**（再 `APPEND=t` 追加
  Apple Symbols 兜底缺字），绝不能留空——Emacs 内置 fontset 对 symbol
  charset（覆盖 `…`U+2026、`™`、`μ`、弯引号、`⋯`）有专门映射，macOS 上
  落到**比例字体 Apple Symbols**，且优先于默认 face；Emacs 按 1 格计数而
  该 face 画 1.5–2 格，which-key 每条含省略号的截断项都把后面的列顶歪。
  映射后这些字符都是 Sarasa 8px（1 格），PUA nerd 图标仍走 Symbols NF
  Mono 不受影响。CJK 四个 charset（`kana/han/cjk-misc/bopomofo`）则先写
  Sarasa 再追加 LXGW。审计方法：弹层开时遍历 buffer 行比较
  `string-pixel-width` 与 `string-width × frame-char-width`，错位行数应
  为 0。
  **Symbols Nerd Font Mono 不可省**——nerd-icons/doom-modeline
  把图标家族写死成它，在 `use-default-font-for-symbols=nil` 下不回退
  Sarasa，缺了 modeline 所有图标都显示成十六进制 tofu 方框（kitty 也会拿
  它当 PUA symbol_map 回退）。Linux host 对等字体在 `modules/host.nix`
  （`sarasa-gothic`/`nerd-fonts.symbols-only`/`lxgw-wenkai`，经
  fontconfig 生效）。
- **quarantine 解封**：Homebrew 7 已彻底移除 `--no-quarantine`（flag、
  `HOMEBREW_CASK_OPTS` 转义口和 Cask::Config 全部删除，commit
  `ba25213c81`），cask 产物一律被强制打 `com.apple.quarantine`。`claude-code`
  和 `codex` 是「已签名但未公证（notarized）的裸 CLI 二进制」，Gatekeeper
  每次 exec 都直接拒绝，且 Homebrew 的升级审批继承只覆盖 `Artifact::App`，
  所以每次 `hm-upgrade` 升级这两个 cask 都会再次坏掉。`brew/unquarantine-casks.sh`
  维护这个小白名单，在 nix-darwin postActivation（`brew bundle` 之后）和
  `init.sh --upgrade` 的 `brew bundle --upgrade` 之后各跑一次，对 Caskroom
  内产物精确 `xattr -d`。脚本幂等、永不致 activation 失败。不要恢复
  cask `args = { no_quarantine = true; }`（Homebrew 7 全新安装会直接报
  invalid option；Skim 的旧写法已因此移除）。`.app` 产物受 TCC App
  Management 保护，xattr 删除即使用户/sudo 也是 EPERM，脚本不处理它们，
  公证 app 走一次首次启动审批、Homebrew 7 会在后续升级继承该审批。
`nix-darwin/gui-apps.nix`

- 只管理适合 Nix 安装的 GUI 辅助项：`nerd-fonts.iosevka`、
  `nerd-fonts.shure-tech-mono` 和 `sketchybar-app-font`。
- 旧 AeroSpace 渲染器、workspace 指示器、borders 守护及三个 launchd agent
  已全部移走；归档目录 `deprecated/00-aerospace-indicator/` 里有冻结的
  `legacy-gui-apps.nix` 快照和恢复步骤。该模块里不允许再出现
  `launchd.user.agents.aerospace` / `bordersCli` / `renderAerospaceConfig`
  （有测试断言）。

`nix-darwin/herdr.nix` / `modules/herdr.nix`（macOS 与 Linux 共用一份激活体）

- 平台无关的激活体全部在仓库根目录的 **`install-herdr-plugins.sh`**：落
  `config/herdr/config.toml` 可写普通文件到 `~/.config/herdr/config.toml`（herdr
  自己会通过设置界面写它，不能是只读 nix store 软链；覆盖前备份/diff/留 5 份），
  随后 `herdr server reload-config` 热加载。脚本以**目标用户身份**运行，通过
  环境变量参数化：`HERDR_TEMPLATE`（必填）、`HERDR_CLI`、`HERDR_CONFIG_DIR`、
  `HERDR_PROJECTS_BIN`、`HERDR_ROADBOARD_SRC`、`HERDR_AGENT_INTEGRATIONS`
  （空格分隔的内置 agent 集成名单，两个薄封装都传 `"claude codex"`；脚本对每个
  名字跑 `herdr integration install <name>`，把 session 上报 hook 合并进该
  agent 自己的配置目录——`~/.claude/hooks/`、`~/.codex/`，pane→agent session
  映射是 radar glyph / zoetrope / transcript 读取的前提。该安装是纯本地文件
  合并、不联网不连 server，幂等（current 时无操作、outdated 时升级），且 agent
  配置目录不存在时自门控 rc=1，所以放在 server 版本门**之外**、每次激活都跑，
  修复被其他工具重写 settings 后丢失的 hook）。脚本里**禁止**出现平台专有关键词
  （`launchctl`/`chown`/`homebrew`，有测试断言）。两个 nix 模块只是薄封装：
  - **herdr 本体是 Nix 包 `pkgs/herdr`（个人 TRAE-enabled fork
    `PannenetsF/herdr`），见 `pkgs/herdr/`**：`pin.nix` 单一 pin（tag、
    srcHash、cargoHash、zigDepsHash、按系统的 `releaseAssets`），
    `default.nix` 按系统在 `binary.nix`（已发布的 per-platform release
    裸二进制，固定 hash，Linux 是 musl 静态）与 `source.nix`（Nix 源码构建，
    照 nixpkgs 官方 herdr 配方，需要 `zig_0_16.fetchDeps`；installCheck 同时
    断言版本行与 `traex` CLI 面，版本字符串单独不能证明 fork 在二进制里）
    之间选择。
    `traex.9` 基于 upstream `e8d7d970`（承接 `traex.8` 的慢 TUI 客户端队列
    有界化、handoff EINTR 重试、Linux pidfd 子进程回收与浅色 terminal 主题
    修复），保留 TRAE 与隐藏 Spaces 定制，并新增 `[ui.notifications]
    agent_policy = "visible_attention"`（仅在侧栏当前 `agent.view` 可见且处于
    需交互 `Blocked` 状态时响铃/弹窗，过滤掉完成音与隐藏 worker 线程）。三平台
    release 资产均由 GitHub Actions 构建并冒烟验证，摘要记录在 release 的
    `BUILD_INFO.txt` 与 `sha256sums.txt` 中。
    **当前 pin `v0.9.5-traex.9` 的系统分流**：`aarch64-darwin`、
    `x86_64-linux`、`aarch64-linux` 三个系统有 release 资产、走 `binary.nix`；
    `x86_64-darwin` 没有 release 资产、走源码构建。包集选择（`flake.nix` 的
    `mkHerdr`）因此按系统分叉：除 `x86_64-darwin` 外用 `nixpkgs-unstable`；
    **`x86_64-darwin` 用独立 flake input `nixpkgs-26_05`（nixos-26.05）**——
    nixpkgs 26.11/unstable 已彻底删除 x86_64-apple-darwin bootstrap，Darwin
    stdenv 对该 target 无条件 `throw "Unsupported platform for the Darwin
    stdenv"`（`allowUnsupportedSystem` 也救不回来，不是普通 unsupported
    gate），而 26.05 是最后一个仍带 Intel Darwin stdenv 且有 `zig_0_16` 的
    release（其 rustc 1.95 略旧于工程工具链 1.96.1；无 Intel Mac 可实跑，
    只能在 aarch64-darwin 上用同一 26.05 包集源码构建作可编译代理验证）。
    26.05 没有 top-level `installAgentSkills` attr，故把该 setup hook 原样
    vendor 进 `pkgs/herdr/install-agent-skills/`（herdr 源里带一个
    `skills/herdr/SKILL.md`，hook 负责装进 `share/skills`），让 `source.nix`
    对两个包集都可构建。**不要把 herdr 加回 Homebrew 或依赖官方 per-user
    安装**。
  - `nix-darwin/herdr.nix`：postActivation 以 root 跑，用一次
    `launchctl asuser … sudo -u … --set-home env PATH=… bash <脚本>` 越权到用户，
    `HERDR_CLI` 显式指向 `${herdrPkg}/bin/herdr`，PATH 把该包 bin 前置；
  - `modules/herdr.nix`（Home Manager，仅 Linux 且 `isHost && !isDocker`，由
    `home.nix` 在非 docker 的 host 层导入）：`home.packages = [ herdrPkg ]`
    把个人 herdr 放进 HM profile（登录 shell 里排在
    `~/.local/bin` 前面，遮蔽但不删除旧的官方 per-user 二进制），
    `home.activation.herdrPlugins` 直接以用户身份 `bash <脚本>`，无需越权，
    `HERDR_CLI` 同样显式指向该包。缺二进制时脚本只落模板、跳过插件。
  `modules/darwin.nix` 不建 config.toml 软链，但通过
  `home.packages = [ herdrPkg ]` 让 HM profile bin 在 PATH 上遮蔽 Homebrew
  core 的 herdr（core keg 留在磁盘上无害；`homebrew.nix` 不再声明
  `herdr` formula，激活后 `brew bundle cleanup` 会把它收敛掉）。
- 键位是 nvim 习惯迁移（prefix `ctrl+b`＋ctrl+alt 直连和弦，裸 Option 归 OmniWM
  所有），速查表见 `docs/herdr-keybindings.md`，改动后同步两边。`P Space` 的
  which-key 浮层是手动安装的社区插件（`herdr plugin install
  CowboyVang/herdr-which-key`），不走 nix 管理；配置里的命令做了 launcher
  缺失兜底。
- zoetrope、herdr-projects 与 herdr-radar 插件由 `install-herdr-plugins.sh`
  pinned ref 安装（macOS/Linux 同一套）；herdr-projects 要求 server ≥ 0.9.5
  （装到运行中的旧 server 会硬失败，脚本按 `herdr status --json` 版本守卫跳过）。
  herdr-projects **永久 pin fork `PannenetsF/herdr-projects@v0.2.34-pf.17`**
  （project + threads 模型），**不要升级到上游 `eliasstravik/herdr-projects`
  1.2.x**：1.2 是另一套不兼容模型（单位是任务 `repo/123`、`data/repos.json`、
  keeper/voice 守护、`sw-coordinator-<repo>`），没有 0.2 的 thread 状态机，
  更没有 ticker 响铃——2026-10 曾切到 1.2.13，结果所有等待交互的 thread
  （ready-for-review / waiting-on-you）不再有任何通知，只能靠人肉翻 pane，
  当月即整体回退并固化本约定。0.2 模型要点：
  - 每个 project 有独立 home 目录 `~/.herdr-projects/<slug>/`（含
    PROJECT.md），单位是 thread（`t-0001`…），状态六分组：waiting-on-you /
    ready-for-review / working / landing / idle / resolved。
  - **常驻 ticker 是唯一响铃源**：thread 进入 waiting-on-you /
    ready-for-review 时 ticker 调
    `herdr notification show --sound request/done`。ticker 按 root flock
    防双开；数据根可用 `--root` 指定（2026-10 回退迁移期数据在
    `~/.herdr-projects-legacy`，迁移后换回 `~/.herdr-projects`）。
    **failed launch 也算 waiting-on-you**（pf.3）：launch 放弃（超时 /
    3 次失败 / profile 被拒）时 ticker 立即落 `last_group=waiting-on-you`
    并发恰好一次 transition 响铃；否则 failed thread 离开扫描后角标永远停在
    旧分组（曾出现角标 14、实际 15 need you 的错位）。
  - **sidebar 受众契约**（pf.4）：每个 pane 都被 ticker 打 `hp_role`
    （coordinator/thread/guest/other）与 `hp_audience`
    （human/internal/stalled）；默认 agents view 用
    `not(in hp_role [guest,other])` 过滤把无关注定 pane（同 project 目录里
    未注册的第二个 harness、与 project 无关的 pane）藏掉，radar pf.2 镜像
    同一 filter/sort。blocked 超过 `HERDR_PROJECTS_STALL_UPGRADE_SECS` 的
    thread 升级 stalled。两个闪烁修复：单个 thread 的 pass 出错不再驱逐该
    project 的 layout Part（曾导致 coordinator 一 tick 被盖成 other 而被
    filter 藏掉）；无 project pane 的 key 从序号 `~!0003` 改成稳定的
    `~!<pane_id>`（snapshot 顺序变化不再每 tick 重写 token）。
  - 注册身份是 `hpc-<slug>` / `hpc-<slug>-N` coordinator agent；fork 特性：
    `coordinator adopt` 接管手开 session、context 注册门、thread-sticky
    nudge、tracked project 目录里第二个 harness 的 untracked-pane claim。
  - pf.5 caller 身份不再信任 agent 自己可改写的 HERDR_ENV 标记/环境变量
    socket：用进程族谱+进程组 ps 事实对照**可信 herdr 二进制**（固定绝对
    路径 canonicalize + 版本探测，绝不走 PATH/HERDR_BIN_PATH，并 scrub
    DYLD_*/LD_*/BASH_ENV 等）只问询 real-home registry 里在跑的会话；
    任何进程事实上在 herdr pane 内、却无注册 agent 行的调用一律 fail-closed
    为 Unverified（agent 用 `pane run`/`send-text` 在 shell tab 里剥掉
    HERDR_ENV 也无法冒充人；连 proven pane 上无名/自定义名的 agent 行也
    一律 fail-closed，coordinator 用 `agent prompt` 驱动这种 tab 同样
    拿不到人的权限）。残留边界：同 uid 起真 herdr rogue session、用服务端
    `agent rename` 自封 hpc 名、完全 double-fork 的孤儿，client 无法判别。
  - **pf.15 收紧 thread 所有权拓扑**：已证明身份的 worker 经
    `coordinator prompt` 只向 thread 当前 owner 投递，owner 不可用时不回退到
    primary；agent 消息带来源标记，不是人的新任务或授权。coordinator 只能
    自领未分配 thread 或交接自己拥有的 thread，不能接管其他 owner 的工作
    （owner 离线也不例外）；人可从 Herdr 外的终端恢复分配。owner 绑定的
    消息投递与重新分配共用锁，防止交接期间串投。
  - **pf.16 隔离 coordinator 工作上下文**：默认 TASKS/MEMORY 位于
    `coordinators/<注册名>/`，不回退到根目录旧文档；根目录共享内容须显式
    选择，自动 context 有总量上限。已有文档和 thread owner 不自动迁移，
    看不到某条 thread 不能推断它完成。生命周期控制、adopt 与自动通知在
    投递锁内重查当前归属；身份发现失败不再退化为人的权限。
  - **pf.17 将 Project 工作流改为显式选择**：普通问答、查询、权限申请、
    编码和测试默认在当前会话完成，不以 context、adopt 或 report 为前置。
    仅用户明确要求 threads/委派，或既有明确授权工作流覆盖的任务才新建线程；
    coordinator 身份、复杂度、`start_threads=auto` 和 yolo 不构成委派授权。
    Project 拒绝只阻断该 Project 操作，不阻断无关授权任务；进度提醒仅在
    当前 turn 显式 report 后启用，新 prompt 会关闭提醒。身份与 owner 门不放宽，
    不自动取消或迁移已有线程。
  - 安装顺序固定为 radar install → radar `configure` → `state-start` →
    projects（门 ≥0.9.5）→ web-ui → portal → push。projects 的 `configure`
    把全局 agents 分组行、tab-bar 项和 **`P a` overview popup** 合并进 radar
    拥有的 marker-fenced 可写配置，所以必须 radar 先 configure、projects 后
    configure；模板里**不发** `P a` 键位（configure 下发）。
  - fork 没有 release 资产，`plugin install` 走本机 cargo 构建，因此
    `nix-darwin/herdr.nix` 与 `modules/herdr.nix` 的激活 PATH 都前置
    `~/.cargo/bin`。**插件自身只在 `startup` 和 `doctor --fix` 里 relink
    `~/.local/bin/herdr-projects`，`configure` 不 relink**——pf.N→pf.N+1
    重装进新 checkout 后，旧链接仍指向上一代，直接 `$hp_bin configure` 会
    静默跑旧二进制。所以激活脚本在 install 之后、configure 之前显式执行
    `refresh_projects_command`：首选 `herdr plugin list --json` 的
    `plugin_root`/`managed_path` 定位当前 PannenetsF 0.2 fork（同时覆盖
    `github-installations/<id>/<n>-0/checkout` 与旧 `plugins/github/<id>`
    两种布局，并拒绝同 id 的 eliasstravik 1.2.x）；JSON 不可用时再文件系统
    扫描两种布局（多候选时优先现有链接目标，否则取最新构建）。链接策略镜像
    插件的 `command_link.rs`：只替换「不存在」或「指向 Herdr 插件树的链接/
    悬空链接」，临时链接 + rename 原子切换；普通文件与指向插件树之外的链接
    一律不碰，只输出诊断，但仍用解析出的新二进制绝对路径执行 configure。
    只有新二进制确实无法定位时才回退
    `herdr plugin action invoke configure --plugin herdr-projects`（action API
    不接受额外参数，故无法经它跑 `doctor --fix`）。`HERDR_PROJECTS_BIN`
    默认 `~/.local/bin/herdr-projects`。
  - 一次性回退窗口：检测到 `eliasstravik/herdr-projects@` 已注册时，脚本先
    `plugin uninstall herdr-projects`，再以平台中立 argv 正则
    `herdr-projects-[a-z0-9._-]+ (keeper|keeper-work|voice helper|serve)`
    `pkill -TERM` 收掉 1.2 的四个孤儿守护（该正则实测不命中 0.2 ticker 的
    `herdr-projects --root … ticker run`，也不命中项目内 watcher 脚本），
    然后才装 0.2 fork。**禁止**把这段回退逻辑删掉。
  `P S-c`（new-project）：fzf 扫
  `HP_PROJECT_ROOTS`（默认冒号分隔 `~/Documents:~/.config`，深度 4 层，含
  worktree）下的 git 仓库新建 project（`project new` + `open --tab`）；
  `P S-a`（add-repo）向已有 project 幂等附加仓库（容忍 already listed）。
  `P C-p`（pick-project）选择并打开 project；`P C-n`（new-coordinator）为
  当前 project 再起一个 coordinator，未注册的根 pane 当场 `coordinator adopt`
  而不是开重复会话；`P C-f`（focus-coordinator）只聚焦不自启（读
  `.state/coordinator.json` pane，再退 `hpc-<slug>` 名字族在线成员，截断
  规则镜像 Rust names.rs：24/22 字符 + `-2/-3` 后缀，判定只在
  `herdr-popup-lib.sh` 实现一次）。仓库解析统一 cwd → 底层 pane cwd → fzf。
  五个 popup launcher（new-project/pick-project/add-repo/new-coordinator/
  focus-coordinator）只有 `modules/herdr-launchers.nix` 这一个来源，新增第六个只改这里：
  config.toml 的键位无条件下发，任何 host 层漏链都会让
  `P C-p` 等静默失败（Linux host 上曾因此静默失败）。
  `herdr_projects_bin()`（`config/herdr/herdr-popup-lib.sh`）的查找顺序：
  `$HERDR_PROJECTS_BIN`（可执行时）→ `~/.local/bin/herdr-projects` → PATH；
  e2e 测试自身的发现顺序另覆盖
  `plugins/github/herdr-projects-*/target/release/` 与
  `plugins/github-installations/herdr-projects-*/*/checkout/target/release/`
  两处 cargo 构建产物，且只接受 `--version` 报 `herdr-projects 0.2.*` 的
  二进制（1.2 二进制显式排除）。
- herdr-radar（pinned fork `v1.4.9-pf.5`，PannenetsF/herdr-radar，基于上游
  hhdebb/herdr-radar v1.4.9）是首个 Node
  插件：运行时 `node` 由 `modules/host.nix` 的 `nodejs_22` 提供，所以 Linux 侧
  herdr 激活也 gate 在 host 层（zoetrope/herdr-projects 是 Rust 单文件二进制，
  不需要解释器）。macOS postActivation 经 sudo 跑整个脚本，`env_reset` 的
  secure_path 不含 HM profile 目录，所以 darwin 封装必须用 `env PATH=…` 把
  `/etc/profiles/per-user/$user/bin` 等重新前置（否则插件 build hook 报
  `failed to start: No such file or directory`）；Linux HM 激活本就有 profile PATH。
  它自管 config.toml 尾部三块 marker-fenced 配置（tab-bar 命令、`[ui.sidebar.*]`、
  `[theme.custom]`）和 `~/Library/Fonts` 图标字体；模板每次激活都会覆盖
  config.toml，所以脚本在落模板后调一次
  `plugin action invoke configure --plugin hhdebb.herdr-radar` 修复三块，并
  调 `state-start` 立即拉起状态 glyph 守护（startup hook 只在 server 启动时
  跑）。两个不可回退的集成约定：
  1. kitty 的 codepoint map 必须预置在 `config/kitty/kitty.conf`（字节与
     插件 setup 生成的块一致），否则插件安装 build hook 在首次激活时写只读
     HM nix-store 软链会 `EACCES` 硬失败（其 setup.js 不捕获该错误）；
  2. 模板把 `[theme]` 的 `light_name`/`dark_name` 钉成 herdr 内置配对
     `solarized-light`/`solarized`（`name` 兜底为 `solarized`），让插件的
     macOS 深浅色跟随在两个内置主题间切换。**不要用 `"terminal"`**：
     terminal 主题借 kitty 的 ANSI 调色板画 chrome（侧栏填充/选中/边框），
     亮色调色板（如 Solarized Light）对比度稀烂；kitty 自身的亮暗跟随与
     herdr 无关。
  键位：上游建议的 `P a` 被 Projects 占用、裸 `P r` 是 resize 模式，
  故 view-flip 用 `P C-r`、settings 用 `P ,`，速查表同步
  `docs/herdr-keybindings.md`。
  共存：herdr-projects 0.2.x 的 configure 安装全局 agents 分组视图
  （waiting-on-you/ready-for-review/…），它把这些行合并进 radar 的
  marker-fenced 侧边栏块，所以两个 configure 有严格顺序（radar 先、
  projects 后），见上条。pf.2 起还有**单一全局 view 共存**：Herdr 只保存
  一个内存中的 agents view、没有读回 API，而 radar 守护每 15s 重放自己的
  view（upstream #49 的 reassert/keeper）；projects 在时 radar 直接安装
  projects 的规格（同一 hp_role 隐藏 filter、hp_group/hp_rank 排序），谁后
  写面板都一样。侧边栏 header 由 radar 按 hp_group 的 slug 每 project 钉
  一个（显示名读 `~/.herdr-projects/<slug>/PROJECT.md` 的
  `name = "..."`），因为每个 thread 住在独立 worktree workspace，按
  workspace/repo 分组会把 thread 拆散、把 repo 名错当组名。projects 探测
  fail-sticky：`plugin list` spawn 失败时保持上次答案、5s 后重试，绝不因
  一次抖动刷回无 filter 的 view。pf.5 修复 live-handoff 的 IPC 无响应
  close：Node socket close 会清掉 inactivity timeout，旧实现因此让 Promise
  永远 pending、16 个并发槽耗尽后 daemon 假活；现在 close 有界返回，另有
  五分钟卡帧 watchdog 经普通 launcher 自动替换进程。激活器的
  `install-sidebar-policy.cjs --activate` **即使策略文件 unchanged 也必须先
  stop 再 start**，因为 unchanged 只说明磁盘未变，不代表常驻 Node 进程加载了
  当前模块；不能直接优化成仅 changed 时重启。

- **Ovis**（plugin id `devswha.ovis`，fork `PannenetsF/ovis`，v0.5.14
  固定 commit `c0a3c4028870de897fcaa9b1e33f756d7a81d937`）是 Bun 插件：浏览器/PWA
  客户端，经 herdr socket API 呈现 workspace/tab/pane、聊天和实时终端，默认只监听
  `127.0.0.1:7317`。必须 `OVIS_FROM_SOURCE=1` 安装，避免拿到不含 fork 补丁的
  upstream release binary。**不得重新安装 legacy `devswha/herdr-web-ui@v0.4.11`**：
  2026-12-07 激活时旧插件抢占 Mac 的 7317，公网聚合报 independently managed Ovis
  too old，Mac 掉线。仅 health 200 / herdr socket running 不能证明三机已接入。
  迁移先成功安装 fork，等旧插件 stop job 真正完成再 uninstall（不是固定 sleep）；
  安装/stop 失败时不继续关闭/启动其他实例。旧 env/.env 只在新配置完全不存在时
  私密复制，已有新配置不覆盖。已匹配 pin 不重装/重启，显式 start 保持幂等。
  **共用网页** `https://herdr-mldev.byted.org/` → EC2 Caddy/登录 → EC2 loopback
  8378 → BOE `herdr-webui-ec2-tunnel.service` → BOE `herdr-web-ui.service` 7317。
  BOE 的 `~/ovis` 是独立 systemd 源站；该 unit active/enabled 时插件激活跳过 Ovis，
  不另装竞争服务。BOE 的 `~/.config/ovis/machines.json` 保存 Mac（反向 SSH 2223）
  和 EC2 的 SSH 机器；核验 `/api/machines` 三台 connected，不能把各机 localhost
  网页当作共用入口。维护 token 不一定有 machine PATCH owner 权限，不可放宽鉴权。
  Bun 运行时是 `modules/host.nix` 的 `bun`（需 ≥1.4，node 22 已由 radar 引入）；
  激活安装后显式 invoke `start`，不必重启 herdr 即拉起 bridge。herdr 换成 Nix 二进制后，
  live-handoff / 无头启动派生的 server 只带裸 PATH，插件的 `with-bun.sh`
  探针（`~/.bun/bin`、`~/.local/bin`、mise shims，不含 Nix profile）会找不到
  bun 而 127、7317 掉线（2026-11-30 在 ec2-herdr-tunnel 实测）。因此激活脚本
  在 `~/.local/bin/bun` 不存在且 PATH 上也找不到 bun 时，把
  `~/.local/bin/bun` 软链到 `~/.nix-profile/bin/bun`（`ensure_nix_profile_bun_shim`），
  让用户自装的 bun 始终优先；该链入 `~/.local/bin` 落在插件探针路径内，
  重启与 handoff 后插件都能自行拉起。
- herdr-portal（pinned fork tag `v1.3.0-pf.4`，PannenetsF/herdr-portal，
  基于上游 loofare/herdr-portal 未打 tag 的 1.3.0 release commit `ba47b65`）
  是纯 Python stdlib（curses）看板插件，把全部 workspace/tab/pane 的 agent
  按 blocked/working/idle/done/unknown 聚合成一个 board，数据经 herdr 自身
  CLI/JSON 采集，无 node/uv 依赖、无 startup hook。上游 1.3.0 重写状态系统，
  `agent_status=unknown`（agent 进程已识别但生命周期状态尚未上报，一个 tab
  里多个 agent 刚启动时常见）有了状态标签、计数和 Spaces 视图，但
  collect() 的 columns 只建 blocked/working/settled/window 四个桶、TUI/web
  主看板只读这四个桶，这类卡仍会从主看板消失，空闲回收也把它们当候选。
  fork 三个补丁：pf.1 把 unknown 卡并入「执行中」列（保留「未知」标签和
  unknown 计数），并在回收判定里保护 unknown；**pf.2 新增最左「待处理」
  （attention）列**，数据直接来自 herdr-projects 0.2 fork 的 thread 状态——
  portal 调 0.2 二进制
  `--root <root> thread list <slug> --json`（root 自动发现：
  `~/.herdr-projects`，回退 `~/.herdr-projects-legacy`；二进制只接受
  `--version` 报 `herdr-projects 0.2.*` 者，1.2 显式忽略），waiting-on-you /
  ready-for-review 的 thread：pane 还活着就标注并挪进 attention 列，pane
  已死则生成虚拟卡（`kind="legacy"`、`pane_id="legacy:<slug>:<id>"`），
  回车触发 `thread restart` 再跳新 pane（web 走 `/api/legacy-restart`）。
  这一列让 ticker 响铃后要处理的 session 在看板第一眼可见，是回退 1.2 的
  直接原因，不要删；虚拟卡在 cleanup 回收里受保护。
  **pf.3 修死卡回车「跳转失败」**：`thread restart` 返回新 pane id 时
  pane 已建但 agent 尚未注册，立刻 `agent focus` 必报
  `agent target <id> not found`；`focus_target` 的 legacy 分支改走
  `_agent_focus_when_ready()`，10s 内每 0.4s 重试、只对 not-found 重试。
  **pf.4 把看板变成真正的通知中心**：attention 列加 per-pane seen store
  （`~/.local/state/herdr-portal/seen.json`，键为 focus 时的
  state_change_seq），卡片被看过后离开 attention、下次状态变化才再进；
  `hp_audience=internal` 的 coordinator 内部确认点永不进 attention，
  stalled（blocked >10min，`hp_audience=stalled`）仍进；保存的 SSH 机器
  聚合成带 `[machine]` 标签的卡，离线快照 + `(machine,pane)` 复合 uid，
  boe-fyq 等远端 pane 不再与本机串位。
  `P S-o` 打开 TUI overlay（活卡回车跳 pane、legacy 卡回车 restart），
  `P C-o` 起 stdlib HTTP daemon（`127.0.0.1:8787`）开 web 大屏
  （web 端可回活 agent 消息，legacy 卡只 restart）；1.3.0 的 daemon 仍是纯
  stdlib，但 `/api/*`
  加了本机 token 鉴权（token 自动生成于
  `~/.local/state/herdr-portal/token`，open-web 动作经 URL 一次性带入）与
  Host/Origin 校验（挡 DNS rebinding）。键位在 `config/herdr/config.toml`
  的 o 命名空间（上游建议的 `P a` 属于 Projects）；激活只 pin 安装，不自动
  开看板。速查表见 `docs/herdr-keybindings.md`。
- herdr-push（pinned HEAD `f4fdb06`，dcolinmorgan/herdr-push）是纯 shell+curl
  事件插件，把 `pane.agent_status_changed` POST 给 herdr-remote relay。它由共享脚本
  内的 `HERDR_PUSH_RELAY_URL` 门控：仅 nix-darwin 封装传
  `http://127.0.0.1:8375`（relay 是 macOS launchd 服务），Linux 封装不传即整块
  跳过。relay URL seed 一次到插件 config 目录的 `.env`（0600），已有文件绝不覆盖
  （换隧道 URL 是用户本地编辑）。
- **当前人类通知面覆盖契约**：`config/herdr/portal-policy.py` 由
  `install-sidebar-policy.cjs` 安装到 pinned Portal，并替换 unread-jump 动作。
  此契约覆盖上述 pf.2/pf.3/pf.4 的 thread/legacy attention 行为：Portal
  所有列和 `P u` 只面向 coordinator/普通 session，隐藏 thread、衍生会话和
  legacy 虚拟卡；thread 交互由 coordinator 处理，不转嫁给人。远端 coordinator
  和普通 session 必须保留，focus 和已读身份始终包含 machine + pane。
  本地快照不等待 SSH、legacy 扫描或用量扫描；SSH 后台并行更新、保留离线
  快照，用量/套餐在独立进程以 60s 缓存更新。TUI/web 500ms 轮询、采集 TTL
  250ms。seen 存储跨进程加锁合并；远端旧焦点不自动标已读，显式跳转才标。
  激活只重启已运行的 web daemon，未运行时保持按需启动。
  Projects 的 `mute = true` 用于关闭 ticker 的 thread 完成/待处理响铃与
  toast（`herdr-projects set <slug> mute true`；新项目也应设置），不影响 inbox
  和 coordinator 工作；插件 error 通知仍会绕过 mute。Herdr 0.9.5 原生
  生命周期通知独立于 ticker，尚无按 thread 角色静默的配置；不要把全局关闭
  Claude/Codex 通知说成只静默 thread，也不要把 Portal 过滤说成原生声音过滤。
- herdr-unread-jump（pinned commit `be4cd1f`，to4iki/herdr-unread-jump，上游无
  release tag）是纯 bash+jq 动作插件（jq 在 `modules/host.nix` 的 host 集合）：
  herdr 应用内 toast 的显示时长硬编码（needs-attention 8s / finished 5s），
  0.9.5 与上游 master 都没有 sticky/persistent 配置项（`delay_seconds` 只是发出前
  防抖，不是驻留时长；上游诉求见 discussion #1379/#2565，未实现）。toast 飘走后
  用 `P u`（`to4iki.unread-jump.next`）循环跳到下一个仍需处理的 pane——blocked
  优先、done 次之，组内循环。插件 min herdr 0.7.5，与 zoetrope 一样在共享脚本的
  服务器版本门之外无条件安装。

`nix-darwin/herdr-remote.nix`（herdr-remote 套件：relay / Telegram bot，事件源 herdr-push 见 install-herdr-plugins.sh）

- **relay 守护**：`nix-darwin/herdr-remote.nix` 用 `fetchFromGitHub` 固定
  本仓库 fork **`PannenetsF/herdr-remote` tag `v0.8.1-pf.24`**（= 上游
  dcolinmorgan/herdr-remote v0.8.1 + 下文 telegram/relay 定制，分支
  `pf/v0.8.1`），以 `uv run --script`（PEP 723 内联依赖，
  nixpkgs 的 uv/python3，首次启动联网装 uv cache）跑 `relay/herdr_relay.py`，
  注册为 `launchd.user.agents.herdrRemote`（label
  `org.nix-community.home.herdr-remote`，日志 `~/Library/Logs/herdr-remote`，
  postActivation kickstart，`KeepAlive = true` 无条件重启——relay 的
  SIGTERM 优雅退出码是 0，`SuccessfulExit = false` 会在任何
  `kickstart -k`/bootout 后把它永久 park；telegram agent 相反，无 token
  时 exit 0 休眠，必须保留 `SuccessfulExit = false`）。默认 `127.0.0.1:8375` loopback；机器本地覆盖放
  `~/.config/herdr-remote/config.env`（不进 git，activation 只 `install -d`
  保目录）：`HERDR_RELAY_HOST` 绑非环回时上游强制要求 `HERDR_RELAY_TOKEN`。
  设了 token 后除静态资源外所有 HTTP/WS 都要 token（index 页也是，验收的
  `http://127.0.0.1:8375/` 检查会自动从 config.env 读 token 带 Bearer）；
  **pf.19 起直连 loopback 的事件推送（`?d=`、无 `X-Forwarded-*`/`Via`
  代理头）免 token**——herdr-push 的 on_event.sh 是裸 curl 带不了 token，
  否则每次推送 401、blocked/done 退化成轮询；经反代/ssh -R 隧道进来的请求
  同样落在 loopback，但带代理头，仍需 token。pf.20 起带 `Upgrade` 的请求
  永不豁免（设了 token 后 relay 跳过 WS origin 校验，`/?d=` 若能开 WS，
  本机任意网页都能拿到免 token 会话）。
  **pf.22 起 Web 端 Projects 投影严格只含 primary session**：Projects 只显示
  coordinator 与手动启动的 session（加无权威 role 的 legacy fail-open 普通
  session），任何 `hp_role=thread` 都不再是独立卡片——无论 `hp_audience`
  （internal/human/stalled）或进程状态如何，guest/other 同样隐藏；human/
  stalled worker 按 (host, hp_project) 聚合成所属最早在线 coordinator 卡片上的
  “N thread follow-ups” 角标，聚合（而非伪造的进程 blocked）把该 coordinator
  归入 Needs you，推送/提示音/Timeline 每个 project 最多一次且深链 coordinator；
  没有在线 coordinator 的 project 不出卡片、角标或提醒，worker 仍可在 All panes
  到达，All panes 保留全部 pane。（pf.21 的初版投影曾允许 human/stalled thread
  成为独立行，线上 95 个 agent 里 75 个 thread 直接淹没了 Projects，pf.22 用
  13 个 primary 行取代。）
  **pf.23 起 Projects 改为 project-first 手风琴**：不再用全局
  Needs/Working/Recent 分段把同一个 project 拆到屏幕各处，而是每个
  (host, hp_project) 一行紧凑列表，点击就地展开该 project 的
  coordinator/session；展开状态按浏览器持久化，需关注（含首行）默认展开、
  平静项默认收起，push 深链会先展开所属分组再开 pane。主标题是完整 slug
  （不再截断成 hpc-*），host 仅在分组层以单个 chip 标注远端、不在每个成员上
  重复；红色只用于 follow-ups/blocked、绿色 active、灰色 idle/recent。
  pf.22 的严格 primary-only 过滤完全不变，All panes 仍是未过滤的完整 triage。
  **pf.24 起终端头部有 Chat 链接**：pane 级对话框不是 herdr-remote 实现的，而是
  `devswha.herdr-web-ui` 插件原生（`Chat | Terminal` 分段切换、审批/提问渲染成
  可点卡片），所以两层分工——herdr-remote 当看板（Projects 投影），点进去用
  插件的原生 Chat。链接只对 `host=local` 的 pane 出现（当前可达实例只服务 boe
  本机 herdr），shell pane 不出现；浏览器可用 `herdr_webui_url` 覆盖端址。
  部署侧：boe `herdr-web-ui.service`（`bun server/managed.ts`，127.0.0.1:7317，
  token 在插件 config dir 的 `env`）+ `herdr-webui-ec2-tunnel.service` 反隧道到
  ec2 127.0.0.1:8378；ec2 Caddy 增开 `:8080` 站点复用同一个 forward_auth sidecar
  并注入 Bearer。插件前端用根绝对路径（`/api`、`/ws`、`/assets`），因此无法与
  `:80` 共用 origin 的子路径，只能独立端口。sidecar 会话 cookie 按 host 而非
  port 生效，一次登录同时覆盖 `:80` 与 `:8080`。
  **远程机器来源（pf.9 起）**：relay 自动发现本地 `herdr machine list` 里
  `enabled` 的机器作为 SSH 轮询目标（45s 缓存、读失败保留上一次集合的
  fail-sticky 语义、跳过会 SSH 回本机的自环项），与
  `HERDR_REMOTES`（逗号分隔，显式项排在最前、永不被发现失败剔除）合并；
  `HERDR_NO_MACHINE_DISCOVERY=1` 只轮询 env 清单。**pf.9 同时修复了
  SSH ControlPath 超长静默失败**：旧代码只量字面模板（`%C` 算 2 字符），
  但 ssh 实际把 `%C` 展开成 40 字符 SHA-1、再追加 17 字符随机后缀，91 字符
  模板生成的 socket 撞 macOS sun_path 104 上限，ControlMaster 建不起来，
  每个远程 tick 静默死亡；新代码按展开后长度预算（默认短路径
  `~/.ssh/herdr-remote-%C`），且某 host 的 master 首次失败后对该 host
  自动降级为无 multiplexing。排查用启动日志 `Polling: local, ...`。
  wrapper 的 PATH 把个人 herdr Nix 包 bin 放在最前，再是 nix uv/python、
  `config.homebrew.brewPrefix`（该值已含 `/bin`，不要再拼 `/bin`）与系统
  `/usr/bin:/bin`；同时**显式 `export HERDR_BIN=${herdrPkg}/bin/herdr`**
  （relay 优先用该环境变量而非 PATH 查找，见 `relay/herdr_relay.py`），
  保证轮询的永远是个人 TRAE-enabled herdr，不会因 Homebrew/PATH 漂移退回
  官方二进制。两个 wrapper source
  config/secrets 都必须 `set -a`：plain `.` 只建 shell 变量，uv/python 子进程
  看到空环境（telegram 曾因此一直报 `Set HERDR_TG_TOKEN`）。
  **2026-11-14 起公网后端迁到 boe-fyq，Mac relay 仅本地 loopback。** 背景：Mac 的
  WireGuard（`new-mac(1)`，network extension 配置仍在但 app 已不在）断开后无 IPv6
  默认路由，旧的 Mac→ec2 `ssh -R 127.0.0.1:8376` LaunchAgent
  （`com.pf.herdr-web-tunnel`，已 `launchctl disable` 并 bootout，plist 保留可回滚）
  持续 exit 255，`https://herdr-mldev.byted.org/` 因此 502/不可达。新链路：
  boe-fyq 用户态 `herdr-remote-relay.service`（`~/herdr-remote` 检出 tag
  `v0.8.1-pf.21`，`uv run --script`，绑 `127.0.0.1:8375`，
  `HERDR_NO_MACHINE_DISCOVERY=1` 且 `HERDR_REMOTES=` 只轮本机 herdr，
  linger=yes）+ 用户态 `herdr-ec2-tunnel.service`（`ssh -R
  127.0.0.1:8376:127.0.0.1:8375 tiger@<ec2 v6>`，**不要加 `-6`**：否则回环转发目标
  `127.0.0.1` 被强制 v6 解析报 Address family not supported）。ec2 侧
  Caddy(`herdr-web-relay`, :80) 与 HTML 登录 sidecar(`herdr-web-login`, :8377)
  完全未动，`forward_auth` 仍保护 HTTP 与 WS，Caddy 注入的后端 Bearer 与
  `~/.config/herdr-remote/config.env` 的 `HERDR_RELAY_TOKEN` 是同一个（迁移时
  scp 过去，权限 600）。Mac 的 nix pin 已同步到 pf.21，下次 `darwin-rebuild
  switch` 会把当前手工替换的 relay plist 收敛到同一 store 路径，无 drift。
  boe-fyq 上无关的 devswha/herdr-web-ui（:7317）不得改动。回滚：Mac 上
  `launchctl enable` + kickstart 旧 tunnel 并在 boe-fyq 停 `herdr-ec2-tunnel`。
- **Telegram bot 守护**：同一 fetchFromGitHub source 的
  `relay/herdr_telegram.py`，第二个 `launchd.user.agents.herdrTelegram`
  （label `org.nix-community.home.herdr-telegram`，日志
  `telegram.{out,err}.log`，同样 postActivation kickstart）。它是 loopback
  relay 的纯 WebSocket **客户端**：long-poll `api.telegram.org` 收命令、推送
  blocked/done 通知，所以只需要出站 HTTPS，**无公网 IP、无端口转发、无
  cloudflared 也能工作**；国内网络若直连不到 Telegram，在 config.env 加
  `HTTPS_PROXY`（launchd 不继承 shell 代理环境）。凭据放机器本地
  `~/.config/herdr-remote/secrets.env`（0600，绝不进 git）：
  `HERDR_TG_TOKEN`（BotFather）与 `HERDR_TG_CHAT_ID`（白名单 chat，bot 忽略
  其他所有人；chat id 用 `getUpdates` 发现，私聊正数、群为负数）。**wrapper
  在 token 缺失时 `exit 0` 休眠**，配合 `KeepAlive.SuccessfulExit=false` 不会
  重启空转——未配置的机器上该 agent 是无害占位。bot 支持
  `/start /agents /dashboard /switch /project /find /unfocus /read /reply /send /trust /interrupt /digest`（`/project` pf.13 起注册：弹出与 📁 项目栏键相同的项目列表两级下钻），
  审批按钮发的是真实数字按键（`send_keys`）而非粘贴文本。
  **Telegram 定制随 fork tag 发布**（2026-10 起不再是仓库内 build-time
  patch；代码只在 `PannenetsF/herdr-remote` 的 `pf/v0.8.1` 分支，tag
  `v0.8.1-pf.N`，`herdr-remote.nix` 直接 `fetchFromGitHub` 该 tag，无
  `runCommandLocal`/`patch` 步骤，仓库里也没有 patch 文件。发布流程：在
  `pf/v0.8.1` 上提交 → 打 `v0.8.1-pf.<N+1>` → 改 `relayPfTag` 与
  sha256 → 同步本条目与 `tests/darwin_herdr_config_test.sh`）：
  1. **通知头身份**：上游 v0.8.1 的 blocked/finished 通知头只有
     `"<harness> blocked in <basename cwd>"`，herdr-projects 主机上几十个
     pane 全是 `agent=claude`、thread pane 的 cwd basename 还都是 `t-NNNN`，
     完全无法区分。改成
     `project > pane(terminal title + pane_id) > 注册 session 名` 三段：
     project 从 `…/<slug>/threads/t-N` 与 worktree 目录名 `hp-<slug>-t-N-…`
     反推 slug（不能直接用 relay 给的 basename）；session 用
     `herdr agent list` 的 `name`（`hp-<slug>-t-N` / `hpc-<slug>`），缺失才
     退回 harness 名（claude/codex/…）。
  2. **正文走 transcript，不转终端画面**：`/read`、`/reply` 选 pane 后的预览、
     pane 卡片正文，全部经 relay 的 `get_history` WS（`relay/transcript.py`
     解析 Claude/Codex/Pi/Kimi JSONL，去 sidechain / thinking / ANSI / tool
     turn）取结构化对话，再由 fork 内的 **Markdown→
     Telegram HTML 渲染器**（`md_to_html`，stdlib re，无新依赖）排版：bold /
     italic / 删除线 / inline code / 链接 / 列表 / 标题 / blockquote / 代码块
     （`<pre><code class="language-…">`）映射到 Telegram HTML 子集，标签始终
     配平；长度按 UTF-16 code unit 计（每 turn 2600、整条 3700，Telegram 上限
     4096），超长按整 block/turn 丢弃保尾，单个畸形巨块降级成 `<pre>` 纯文本
     尾段。**Telegram 没有 Markdown 表格**，表格由 `_render_table` 展平成
     「每行：首格 + `表头: 值` 度量行（`｜` 分隔）」，CJK 不需要等宽对齐、
     手机上可读；代码 span 先 stash 再替换其他标记，`**kwargs`、`snake_case`、
     `__dunder__` 不会被误格式化。最近 6 轮，角色行 `<b>you/agent/note</b>`。
     raw pane capture 只在 transcript 不可用（unknown pane / 超时 / 空）时
     作为兜底，套斜体说明前缀 + `<pre>` 逃逸——这样 TUI 装饰
     （`Update available!`、spinner、输入框、权限 footer）永远不会被转发到
     Telegram。`/read` 视图、reply 预览、pane 卡片正文全部
     `parse_mode="HTML"`；blocked 审批提示仍用旧 Markdown（内容是原始 prompt
     文本，不是对话）。
  3. **（pf.2，pf.14 改为 token 权威）人类受众过滤**：herdr-projects 主机上
     几十个 pane 多数是 thread worker，bot 只面向人。**pf.14 起判定权威来源是
     relay 从 `herdr agent list` 转发的 tokens**（`hp_role` / `hp_project` /
     `hp_audience` / `hp_group`，与 radar/sidebar 同源）：只显示
     `hp_role ∈ {coordinator, session}`，`thread/guest/other` 一律过滤——精确
     镜像侧边栏默认 agents view 的 `not(in hp_role [guest,other])` 再加 thread
     排除；项目分组也以 `hp_project` 注册 slug 为准，不再用 cwd basename 猜
     （修掉了 `/project` 里凭空出现的 "workspace" 项目：一个 cwd 在
     `~/Documents/workspace` 的 `hp_role=other` pane）。无 tokens 的旧 server /
     纯远端才回退 pf.2 的名字/cwd 启发式：`hpc-<slug>` coordinator → 人；
     `hp-<slug>-t-N` thread 名、cwd 落在 `…/<slug>/threads/t-N` 或 worktree
     `…/worktrees/hp-<slug>-t-N-…`、bare `t-NNNN` project → 过滤；仍无标记
     fail-open（普通 session 不因缺标记消失）。
     快照、通知、`/agents`、blocked 按钮全部走同一过滤；`hp_audience=stalled`
     的卡住 thread 仍算人（token 与启发式两条路径都保留该例外）。上游 poll 的
     stray `update:true`（没有已投递卡片时）直接忽略，不发幽灵卡。
  4. **（pf.2）单条 live dashboard + 每 pane 卡片复用**：每个被阻塞的 human
     pane 第一次 block 才发卡，之后 blocked→working→idle/done 全程
     `editMessage` 同一条消息（恢复行 → ✅ 一行完成摘要 + Read/Reply 按钮），
     **完成不再主动推全文、不响铃**，全文只通过卡片上的 Read（或 dashboard
     的 Read 按钮）按需取。另有一条按 project 分组的 dashboard 消息
     （working/blocked/idle 计数、阻塞 pane 的 Read 按钮、📋 All panes 分页），
     1s tick 合并编辑、内容签名去重（时钟变化不触发 edit）、断线不主动发，
     `/start` 原地强制刷新单例；dashboard 消息被用户删掉后自动
     重发，完成行 TTL 30min。**pf.11 起手动 `/dashboard`（及 📊 bar 键）
     语义改为「换新」**：自动快照刷新始终只静默原地 edit，而手动命令先
     best-effort 删除旧单例、再在聊天底部重发一条（删除失败不阻断，旧条
     冻结、后续 edit 只跟踪新条），方便用户找到并置顶；命令本身不另发
     回执，新 dashboard 就是聊天里最后一条。pane→message id 等状态持久化在
     `HERDR_TG_STATE`（默认 `~/.config/herdr-remote/telegram-state.json`，
     0600、原子写、只存 id/时间戳不存内容与密钥），重启不重复发卡。
  5. **（pf.3）sticky focus + 常驻底部 session bar + /switch 选择器 + 发送回执**：
     私聊里维护**一个 sticky focus pane**（`active_pane` + MRU 最近 8 个，
     均持久化进 state 文件），之后直接打字就发往该 pane，不再需要 reply
     卡片；reply 某张卡片、点审批按钮、从选择器挑中都会顺带重设 focus。
     Telegram 的 ReplyKeyboard（输入框上方、独立于任何消息存在）是唯一能
     常驻的控件，做成持久底部 bar：🎯 当前 pane、🔄 最多 3 个最近 pane、
     以及「📋 切换 session / 📊 Dashboard / ✖ 取消聚焦」静态键；bar 靠
     发一条不可见占位消息（实测 Bot API 只接受 U+2060 WORD JOINER，
     U+200B/U+2800/U+1160/U+3164/nbsp/ZWNJ 单独成消息都被判空拒绝）再立刻
     删除来静默换键盘（键盘随消息保留），按内容签名 + 1s 节流，快照抖动
     不会刷屏，输入框 placeholder 显示当前目标的完整 identity。重名 `project › session` 自动补 pane id 后缀；死亡 pane
     与 thread worker 永不上 bar。`/switch [query]`（别名 `/find`）弹出按
     project 相邻排序的内联选择器（all/blocked/working/idle 过滤、搜索、分页、
     callback data ≤64 字节），`/unfocus` 清空目标；没有 focus（或 focus
     已死亡）时打字会**弹选择器而不是被静默吞掉**。每次私聊发送后回一条
     identity 回执（`✅ 已发送 → project > pane > session · HH:MM`，带
     Read / 🔀 切换按钮）；群聊保持旧契约（只有 reply 才发送、回 `"Sent"`、
     不弹 bar）。
  6. **（pf.4/pf.5/pf.8）/switch 按钮：两行式 + coord 缩写 + 手机显示宽度预算**：
     注册名 `hpc-<slug>[-N]`（含 names.rs 的 24/22 截断）缩写成
     `coord`/`coord-N`（底部 bar 的 `project › session` 标签同规则）。
     **宽度按显示 cell（CJK/emoji=2）而非 UTF-16 code unit 计**——u16 预算
     会让 CJK 标题按两倍按钮宽度渲染（pf.4 实测只剩一个汉字）；每行上限
     `SWITCH_LABEL_CELLS=40`（实测 iPhone inline button 单行容量），预算是
     **按行**计（Telegram 自己截溢出的每一行）。pf.4/pf.5 曾用单行
     `glyph project›title (pane_id)·session@host`、每页每 project 只给第一个
     pane 打 project 标签，但固定尾部（pane id+session）吃掉近半行后 title
     只剩 ~11 cell，真正用于分辨的中段全被截掉（截图实证 `DeepSeek……`），
     且 herdr 自带省略号标题与本地截断叠成 `……`。**pf.8 起每个按钮两行**：
     第 1 行 `glyph <title>`（标题独占整行，无 title 才放 project）；第 2 行
     `<project> › <pane_id> · <session>[ @host]`，project 是唯一可缩部分
     （先截短、剩不足 4 cell 就整段丢掉），pane id/session 尾部永不被截；
     title-less pane 第 2 行省略 project 不重复打印。**pf.12** 把同一两行式
     应用到 dashboard「📋 All panes」以及 read/trust 等菜单的
     `build_agent_keyboard`（此前它还是无标题的旧单行 `[STATUS] project
     (agent) [pane]`，同项目多个手开 session 完全分不清），并让超长 pane
     id 改走 `_pane_id_label` **中部省略、保留区分度所在的尾部**
     （`…-2606`/`…-3604`；头部截断会让重复长 id 渲染成同一个）。
     `_cell_truncate` 对源串
     尾部已有的 `…` 去重，杜绝双省略号。不能改成 Markdown 超链接按钮：
     URL 按钮只能带 URL、带不了 switch 所需的 callback_data，交互选择必须
     保留 callback button。过滤键两字中文、不带 emoji：
     `全部 / 待办 / 运行 / 空闲`（emoji+三字实测截成 `O…理`）。
  7. **（pf.6/pf.7，pf.18 修订打开手势）选 session 必带对话预览 + pane 锚点头**：从 `/switch` 行或
     底部 bar 的 🔄 recent 键选定 pane 后，不只发"已聚焦"一行，而是复用 📖 Read
     的视图（`show_pane_view`/`read_views` 每 pane 只追踪一条）：
     `🎯 头 · 已聚焦` + `get_history` 渲染的最近对话（无 transcript 才回退终端
     画面）+ 聚焦 footer。**pf.18 起「打开」与「刷新」分开**：显式打开（选择器点选、
     🔄 recent、卡片 Read 按钮）一律在聊天底部**新发一条**并重新追踪——旧版任何打开都
     原地 edit，该 pane 旧预览被埋在历史里时点击看起来像按钮失灵（2026-11 实测「卡死」）；
     只有 bar 的 🎯 当前 pane 键（打开同一预览、不改聚焦）和 `/read` 保留原地刷新
     （reuse=True，消息没了仍回退新发）。pf.3 引入 sticky focus 时把预览丢成了纯 one-liner，
     pf.6 补回；不再发 ForceReply（输入框提示由常驻 ReplyKeyboard 的 placeholder
     承担）。**pf.7 把头从三段 `project > pane > session` 改成 pane 锚定的
     `<title> (<pane_id>) · <short session>`**：实测一群 pane 多数同 project
     （曾同时 6 个 lagrange-system coordinator），slug 几乎无区分度，`hpc-<slug>`
     又重复一遍 slug；pane title 才是 1:1 的对话主题，pane id 是 title 变化时的
     稳定键，short session（coord/coord-N/claude/codex）留作运行时小尾巴。project
     只在 title 缺失（唯一可读线索）时保留。blocked/finished 通知卡仍用完整三段
     `agent_identity`。
  8. **（pf.10）命令菜单 + 底部栏两个新入口 + /agents 分页**：`post_init` 对
     授权私聊 `set_my_commands`（输入 `/` 即见中文命令提示，注册失败只告警不
     阻启动；手动 app.start 生命周期不跑 builder 的 post_init，main 里显式
     再调一次）。常驻 ReplyKeyboard 新增独立一行 **`🚫 待办`**（等价 Portal
     待办列：直接弹 blocked 过滤的 /switch 选择器，选中走同一 focus + pf.6
     预览；无 blocked 人类 pane 时回「当前没有待办。」）与 **`📁 项目`**
     两级下钻（第一级只列含 ≥1 人类 pane 的 project，按 blocked 数排序、
     按钮带 `🚫n ▶️n` 计数；第二级该 project 的人类 session，复用 pf.8
     两行按钮与分页，带「‹ 返回项目列表」；选中走 focus + 预览。slug 走
     64 字节 callback_data，超长改 12 字符 hash token、点击时按实时快照
     重解析，过期 slug 重弹新列表）。**pf.15 起项目行按 `(host, slug)` 机器
     命名空间分组**：同名 project 同时跑在本机与 boe-fyq 时是两个按钮
     （远端渲染 `📁 slug @host`，callback 带 `h`，hash token 按 host+slug
     分别计算），第二级只列该机器的 session——镜像 sidebar 的机器命名空间
     分组与 Portal 的 `[machine]` 卡，避免远端项目被本机同名项吞掉。
     **pf.16 把 `@host` 机器标记铺到所有跨机界面**：统一 `_host_suffix()`
     一处出标记——`agent_identity`（通知头、`/agents`、发送回执、bar
     placeholder）、focus 预览头、底部 bar 的 `project › session`、
     dashboard 的 blocked 按钮；dashboard 分组也改 `(host, slug)`、渲染
     `project @host` 段头（/switch 行尾与 pane 描述原本已带 @host）。
     双机撞同一 pane id 时 pane token 解析 fail-closed（不动作），不会
     跨机误操作。
     **pf.17 让自由文本能回答 Claude Code 单选问题菜单**：菜单以
     `N. Type something.`（omp 叫 `Other (type your own)`）自定义回答行收尾，
     relay 必须同时检出该行与不可变菜单 footer（`…to navigate…`）才认定为
     真菜单——agent 自己输出里的 1./2./3. markdown 列表（2026-10 实测
     refusal：文档五步列表被检出 5 个编号项）没有 footer，仍然拒绝，绝不
     往无关程序发方向键。投递方式：读当前光标行，发方向键走到自定义行、
     Enter 打开内联输入框、轮询到 `ctrl+g to edit in` footer 出现后 send-text
     正文再 Enter（数字快捷键在单选菜单上只会直接选中该选项，不能输入）。
     输入框已开时走原有纯 text 路由直接打字。bot 侧 `handle_text` 只在快照
     `status == blocked` 时才用缓存 prompt_id 走 `respond`；问题已消失但
     `blocked_prompt_ids` 残留（快照滞后）时，新指令改走 `agent prompt`，
     不再被 relay 的 "no question detected" 门吞掉。
     **所有计数/列表仍只含人类 pane，
     thread worker 不出现也不计数。** `/agents` 不再单条 4096 字符硬截断：
     按段分文本页 + inline 翻页器（新页重发段标题），每一行也有兜底截断。
- **Herdi.app**：已停用移除（曾以 `config/homebrew/Casks/herdi.rb` 走本地 tap，
  现已删除 tracked cask 与 Brewfile 声明，preActivation 显式 `rm -f` 清理本地
  tap staging）。

`nix-darwin/macos-defaults.nix`

- macOS 系统 defaults：键盘（含 `com.apple.keyboard.fnState` 标准功能键，另有
  `refreshFunctionKeyMode` activation 写入用户 GlobalPreferences 并 kickstart
  Karabiner agents）、Dock、Finder、Trackpad、截图目录、Control Center、
  登录窗口等。
- `kittyAppNap` activation 给 `net.kovidgoyal.kitty` 写
  `NSAppSleepDisabled = true`：nix-darwin 的 `system.defaults` 不接受任意域。
  它和 `ensureScreenshotDirectory`、`refreshFunctionKeyMode` 一起显式接入
  `postActivation.text`，并以 `launchctl asuser ... sudo --user=<user>` 在登录
  用户的 cfprefsd 上下文执行。背景：kitty 承载长驻 herdr TUI client，熄屏/锁屏
  后被 App Nap 节流会停读 socket，server 端帧队列只涨不消，是 2026-12-04
  server 冻结的放大因素。对已在运行的 kitty 需重启才生效。

`nix-darwin/herdr-watchdog.nix` / `nix-darwin/herdr-watchdog.sh`（headless
herdr server 卡死看门狗，2026-12-04 事故后引入）

- **事故根因**：traex.7 的 TUI client 停止读帧后，server 主循环在出站帧路径
  无限排队，最终 EMFILE（`Too many open files`，连续 67893 次 accept 失败），
  API socket 12h 无响应；server 是 run-once 分离进程而非 KeepAlive job，冻结后
  不会自愈，Ovis 经反向隧道报「herdr is not answering on the PC」。traex.9
  已含上游 #6097（每 client 64MiB 控制队列上限，溢出即断开）与 5s
  APP_RESPONSE_TIMEOUT；watchdog 是版本内缺陷之外的运行时兜底。
- **探测**：每 30s `timeout 12 herdr status server`，要求输出含
  `status: running`；连续 3 次失败（约 90s）触发恢复。
- **分级恢复**：先 `herdr server live-handoff`（保留 pane），5s 后复检；仍失败
  则对默认会话 server PID 发 SIGTERM、等 15s 再 SIGKILL，随后带
  `HERDR_LAUNCHD_DETACH=1` 重新 `herdr server`（herdr 自己的 launchd 分离契约，
  新进程 fork+setsid，寿命与 client 拉起的 server 相同），最多等 40s socket
  就绪。恢复后 300s 冷却。每个环节经 osascript 发系统通知（不经过 herdr
  socket）。
- **只监管默认会话**：PID 查询要求进程自身 argv[0] basename 为 `herdr`、
  argv[1] 为 `server`，且参数不含 `/sessions/`；不能匹配写死的 Nix store
  路径（重启后 client 可能经 `/etc/profiles/per-user/.../herdr` 拉起 server，
  2026-12-07 实测旧匹配会漏掉 PID 4945），也不能匹配仅在 `zsh -c` 字符串里
  出现 `herdr server` 的 shell。ovis-test 等会话服务器被排除。
- label `org.nix-community.home.herdr-watchdog`，`KeepAlive = true`，日志
  `~/Library/Logs/herdr-watchdog/`，计数状态
  `~/.local/state/herdr-watchdog/state`。脚本独立成文件并留
  `HERDR_WATCHDOG_*` mock 接缝，`tests/herdr_watchdog_test.sh` 用 mock 二进制
  跑完整「探测失败→handoff→强杀→重启→恢复」链路，不碰真实 herdr。

`nix-darwin/app-defaults.nix`

- app 级 defaults：Raycast、Maccy、Snipaste，以及默认打开方式 `duti`。

## 5. 激活脚本与外部配置

**nix-darwin 激活钩子陷阱（2026-12-07 实测）**：当前 nix-darwin 的
`activation-scripts.nix` 只把 `preActivation.text`、`extraActivation.text`、
内建脚本和 `postActivation.text` 拼进最终 `activate`。自定义的
`system.activationScripts.<name>.text` 即使 `enable = true`、`nix eval` 能看到
text，也不会被执行；构建产物 `activate` 里连字符串都不会出现。新增需要随
switch 运行的脚本时，必须再显式挂到上述三个 hook 之一，并在构建后
`grep <关键命令> "$system/activate"` 验证。需要在 `userLaunchd` 之前创建
LaunchAgent 日志目录的放 `extraActivation`；Home Manager/app defaults 之后
执行的用户设置放 `postActivation`。`remoteManagementCurtainMode` 与
`herdrRemote` 目前仍是未挂 hook 的命名脚本，需要其随 switch 执行时按同样
方式接入，不要误以为 `nix eval` 中存在就会运行。

`install-common.sh`

- `install-macos.sh` 与 `install-linux-server.sh` 的共享库（只 source，不直接
  执行）：`sync_config_repo`、`python_tools_available`、`install_python_tools`、
  `setup_pip_extra`。调用方先设置 `INSTALL_LOG_PREFIX` 再 source 它。
- 库本身不切换 `set -e`（Linux 调用方不用，macOS 调用方自己开）。
- Nix 模块必须以 `bash ${../.}/install-macos.sh` 这种**目录形式**引用：直接写
  `${../install-macos.sh}` 会把单个文件压成扁平 store 对象，其 sibling
  `install-common.sh` 不在同一目录，source 必然失败。

`install-macos.sh`

- 薄入口：source `install-common.sh`，安全同步
  `https://github.com/PannenetsF/dot-nvim.git` 到 `$HOME/.config/nvim`
  （目标不存在就 clone；不是 git repo、dirty、staged、untracked 时跳过 pull），
  首次运行在 profile 未提供 `ruff`/`ty`/`jedi-language-server`/`pynvim` 时
  pip fallback 安装，再跑 `nvim --headless -c 'Lazy' -c 'qa'` 和 `TSUpdateSync`。
- 锁文件为 `$HOME/pf-init-macos`。
- `pip3` 不存在时 fallback 到 `python3 -m pip`；只有 pip 支持
  `--break-system-packages` 时才追加该参数。

`install-linux-server.sh`

- 薄入口：source `install-common.sh`，同样安全同步 `dot-nvim`、首次运行 pip
  fallback 并初始化 Neovim。
- 锁文件为 `$HOME/pf-init`；不使用 `set -e`（与 macOS 入口的刻意差异）。

`install-doom.sh`

- Doom Emacs 引导（macOS nix-darwin postActivation、Linux `modules/linux.nix`
  激活），emacs 二进制就绪后运行（macOS 是 Homebrew emacs-plus，Linux 是
  nixpkgs emacs-pgtk）。
- 安全同步两个仓库：`dot-doom`（`PannenetsF/dot-doom`）到
  `$HOME/.config/doom`，上游 `doomemacs/doomemacs` 到 `$HOME/.config/emacs`。
- **不**生成 doomenv（2026-10-25 起删除该步骤）：Doom v2 的
  `doom-load-envvars-file' 是 `modules/doom/compat/init.el` 里的桩函数，
  只 `read` 文件第一个 form——`doom env` 产物的首行恰好是 marker
  `(put 'process-environment 'doom t)`——然后把这个 list 本身当环境变量
  append 进 `process-environment`，真正的 `(setq ...)` 永不执行。
  `call-process` 扫到非字符串条目即停止，所有子进程退回 launchd 裸
  PATH（jka-compr 的 `zstd`/`gzip` 走 `/bin/sh -c`，报
  “command not found”，尽管会话 PATH 正确）。脚本改为
  `rm -f "$DOOM_DIR/doomenv"` 清理旧文件。GUI PATH 由 emacs-plus 的
  `EMACS_PLUS_PATH`（装瓶时烤进 Emacs.app Info.plist，site-start.el
  应用）覆盖，`-nw` 直接继承 shell PATH。
- 首次引导才跑 `doom install --doomdir … --no-env` + `doom sync --aot --rebuild`；
  锁文件 `$HOME/pf-init-doom`。`--aot` 不可省：普通 `doom sync` 只字节编译，
  ~2000 个包全靠 JIT 懒编译，首次用到时卡顿 + 后台 gcc 拖很多天；
  `--aot` 在无 NATIVE_COMP 的 emacs 上是 no-op。已引导过的旧机器每次 activation
  也会检查并修复早期内置 cl-macs 的原生缓存；包缓存仍需手动全量重建
  （锁文件存在，activation 不会重跑首次引导，见下条命令）。
  **Doom v2 的 `--aot` 是增量的**：只编译本次 sync 新装/更新的包，所以对
  已装好的系统跑它 16 秒无事可做；要全量复刻旧版 AOT（如清空 eln 缓存、
  升 Emacs 大版本后）必须 `doom sync --aot --rebuild`（`-b` = 无条件重建
  全部包）。
- **AOT 与运行时初始化要分开**：Doom/straight 对包 build 目录递归执行
  native compile，不要求先加载 major mode 或 LSP client。不要恢复穷举模式的
  独立 warm-up：另一个进程里的 require/模式初始化不会保留到真实会话，还会
  触发不相关的 hook/grammar 提示。先用源文件匹配的 `.eln` 和 mtime 判断
  漏编，不要把 generic/inline/wrapper 的 bytecode 函数一律算漏编。
  2026-10 的启动审计中 151 个已加载包源有 150 个有效 `.eln`，剩下是主题；
  pyim/liberime 和 first-input 初始化仍可卡顿，不能靠重复 AOT 消除。
  dot-doom 的 first-input 初始化在接受按键前完成；LSP 注册在包及 client
  bundle 加载后执行，不再为注册 Python client 在 startup 强制 require LSP。
  可重复 PTY 测试在 dot-doom 的 `tests/startup-latency.py`，覆盖真实 Evil
  j/k、首次输入 hook、空闲后输入；GUI 重绘与项目 LSP 启动须另测。
  注意必须 `LSP_USE_PLISTS=1 doom sync --aot`：lsp-mode 的 JSON 访问器在
  **编译期**按该变量选 plist/gethash 分支，dot-doom config.el 同时设置
  runtime 环境与 `native-comp-async-env-modifier-form` 供 JIT worker 继承。
  不要混用 hash-table 版 `.eln` 与 plist runtime。
- dot-doom 的 `config.el` 不再加载 doomenv（v2 的 loader 是坏桩，见上条）。
  子进程 PATH 依赖 emacs-plus 装瓶时烤进 Info.plist 的快照；快照含
  `/opt/homebrew/bin` 整个目录，新增 Homebrew CLI 工具无需重装 emacs-plus。
  快照之外的**新前缀**不重装 emacs-plus 刷新——由 dot-doom `config.el`
  启动时自愈 append（当前含 `/etc/profiles/per-user/$USER/bin`、
  `~/.nix-profile/bin` 与 MacTeX 的 `/Library/TeX/texbin`；LaunchServices
  启动的 Emacs 不读 /etc/paths.d，不补这条 org 的 latex preview 找不到
  xelatex）。新增这类前缀时改 dot-doom，不要 brew reinstall emacs-plus。
- TeX：org 里的 LaTeX 数组/复杂公式预览（preview-latex：xelatex +
  `preview.sty` + dvisvgm）需要完整发行版；BasicTeX 故意不带这些包。
  macOS 侧声明 brew cask `mactex-no-gui`（~4.5GB pkg，含 ghostscript，
  装到 `/Library/TeX/texbin`），不要往 `modules/host.nix` 塞 texlive
  （`texliveFull` 有测试禁止，scheme 版 GUI Emacs 又看不见 nix PATH）。
  声明必须是 Brewfile 里——brew 集合严格声明式，手装会被下次 switch 的
  converge 卸载。
- 字体跨仓库约定：kitty `config/kitty/kitty.conf` 用 `Sarasa Term SC`
  16.0，dot-doom `config.el` 的 `doom-font` 同样是 CoreText 名
  `Sarasa Term SC` 16（同一家族，改字体两边一起改）；它自带严格 2:1 的
  CJK（500/1000）。钩子逻辑：CJK 四 charset（`kana/han/cjk-misc/bopomofo`）
  先显式写 Sarasa 再 `APPEND=t` 追加 LXGW；`symbol` charset **必须显式映射
  到 Sarasa**（留空时 macOS 内置 fontset 会落到比例字体 Apple Symbols，
  `…/™/μ` 按 1 格计数却画 1.5–2 格，顶歪 which-key，细节见 §4），再
  `APPEND=t` 追加 Apple Symbols 作缺字兜底。字体必须以 Homebrew
  cask 安装（见 §4 homebrew.nix）。
- `-nw` 终端下 Doom 跟随终端调色板（herdr 不跟随终端，见 §4 radar 小节，
  逻辑在 dot-doom `config.el`，nix-hm 无配置项）：通过 kitty remote control
  （`kitty @ get-colors`，socket 探测顺序镜像 `config/kitty/kitty-theme.sh`：
  `KITTY_LISTEN_ON` 先、`/tmp/kitty-<pid>` 按 mtime 新→旧）读实时背景色，按
  相对亮度选 `doom-ayu-dark`/`doom-ayu-light`；兜底 `COLORFGBG`、再兜底 macOS
  `AppleInterfaceStyle`。启动时选定，`focus-in-hook`（kitty 支持 tty focus
  事件）带 2s 节流在重新聚焦时切换；手动 `M-x +terminal-sync-theme`。
  GUI frame 不走这套，固定 `doom-ayu-dark`。
- dot-doom 是独立 git 仓库（`~/.config/doom`）；升级 Doom 大版本后留意被移除的
  module flag（如 `+pomodoro`/`+hugo` 在 25.04 删除，包要在 dot-doom
  `packages.el` 显式声明），且不要再引入 doomenv（v2 loader 坏桩，见上）。
- vulpea 文件监听依赖 `fswatch`（homebrew.nix brews 声明），缺了它每次启动
  提示 “fswatch not found, using polling”。
- Doom `(:checkers spell +flyspell)` 在 macOS 用 Homebrew `aspell`：从
  LaunchServices 启动的 Emacs.app 不继承 Home Manager profile，只稳定看到
  `/opt/homebrew/bin`。
- telega 已无 Doom 内置 module，dot-doom 用普通 `package! telega` 管理；
  Homebrew 提供 `tdlib`（**必须从 HEAD 安装**：homebrew-core stable 冻结在
  2022 的 1.8.0 tag，tdlib 此后再没发过 release tag，而 telega master 跟踪
  tdlib master、要求 ≥1.8.66；升级走 `brew upgrade --fetch-HEAD tdlib`）。
  preActivation 一次性卸载版本号形如 `tdlib 1.8.0` 的 stable 安装，否则
  `brew bundle` 会把任何已装 tdlib 视为满足、永不切换 spec。dot-doom 在
  `telega` 命令的 before advice 里按需构建 `telega-server`：二进制缺失
  **或无法启动**（健康检查 `telega-server -h`，典型于 tdlib 升级后 dylib
  换版本）都触发重编；判断必须用 `(eq 0 (call-process …))`——进程被信号
  杀死时 `call-process` 返回字符串 `"Abort trap: 6"` 而非数字，`zerop` 会
  抛 `wrong-type-argument` 反而中断启动。注意构建产物装到
  INSTALL_PREFIX=`telega-directory`（`~/.telega`），那才是 Emacs 运行的
  二进制；straight build 目录里只是构建用副本。二维码登录依赖 Homebrew
  `qrencode`（telega 用它渲染登录二维码；缺了它 GUI 首登会退回手机号提示）。
  advice 会收到 `telega` 的
  可选 prefix 参数，函数必须声明 `&optional _arg`（或 `&rest _`），否则
  启动即 `wrong-number-of-arguments`。
- **带版本化 token 的 tap formula 必须写规范全名**：如
  `d12frosted/emacs-plus/emacs-plus@31`，不能写别名
  `…/emacs-plus`。`brew bundle` 对全名 formula 只用 Cellar rack 名做
  已装判断，而 tap 的裸名是指向 `emacs-plus@31` 的别名、rack 名带 @31，
  别名 token 会让 `brew bundle check` 永远报缺失、每次 upgrade 重试安装。

注意：这些脚本在 Home Manager activation 中经模块以 `${../.}/script.sh`
目录引用进入只读 Nix store（保证与 `install-common.sh` 同目录）后执行。
脚本必须依赖运行时的 `$HOME`、`PATH` 和传入环境变量，不应假设
自己位于 git 工作树中。

`config/`

- 这是 macOS app/user 配置的源码目录：
  - `config/omniwm/stop-aerospace.sh`（激活前卸载旧 AeroSpace 栈）、
    `config/omniwm/apply-hotkey-overrides.sh`（seed-once 的 niri 风格键位 + 机器无关 GUI 偏好标量）
  - `config/skhd/skhdrc`、`config/skhd/toggle_kitty_dropdown.sh`
  - `config/karabiner/karabiner.json`
  - `config/kitty/*`、`config/herdr/config.toml`、`config/neovide/config.toml`、
    `config/neovide/agent-open-neovide.sh`
  - `config/zed/*`
- 已停用的 AeroSpace + workspace 指示器整套源码（含 patched cask 与冻结的 nix
  胶水快照）不在 `config/`，见 `deprecated/00-aerospace-indicator/`。
- Kitty theme 上游通过 `.gitmodules` 中的 `config/kitty/kitty-themes` submodule
  记录。不要恢复旧的 `dot-kitty` clone 流程。

## 6. 修改指南

- 新增通用 CLI 包：优先改 `modules/common.nix`。
- 新增只在完整主机环境需要的工具：改 `modules/host.nix`。
- 新增只在 Linux 桌面/服务器需要、或需要联网初始化的内容：改 `modules/linux.nix`
  或 `install-linux-server.sh`；容器层要保持精简且激活期不联网，改
  `modules/linux-docker.nix`。
- 新增 macOS GUI app/cask：改 `nix-darwin/homebrew.nix`，必要时同步
  `brew/install.sh` 里的 tap/trust bootstrap。新增的若是「未公证裸二进制」
  cask（`spctl --assess` 报 Unnotarized Developer ID），还要把 cask token
  加进 `brew/unquarantine-casks.sh` 的 `CASKS` 白名单。**brew 集合是严格
  声明式的**：任何手动 `brew install` 的 formula/cask（以及从本地 tap
  删掉的退役 cask）会在下次 darwin switch 后被 init.sh 的
  `converge_homebrew_bundle` 卸载——要长期保留就必须声明进 homebrew.nix；
  不要改回 nix-darwin 的 `onActivation.cleanup`（见 §2 第 7 条）。
- 新增 macOS 系统 defaults：改 `nix-darwin/macos-defaults.nix`。
- 修改 Doom Emacs 引导：改 `install-doom.sh`（不要生成 doomenv，v2 的
  loader 是坏桩会污染 `process-environment`，详见 §4 Doom 小节）。个人
  Doom 配置不在本仓库，在独立的 `PannenetsF/dot-doom`（`~/.config/doom`）；换编辑器字体要三处一起
  改：`config/kitty/kitty.conf`、dot-doom `config.el` 的 `doom-font`、
  homebrew.nix 的字体 cask（细节见 §5）。
- 新增 macOS app defaults 或默认打开方式：改 `nix-darwin/app-defaults.nix`。
- 新增 macOS launchd/system 管理的 GUI 工具：改 `nix-darwin/gui-apps.nix`；
  非 GUI 的后台服务（如 herdr-remote relay）建独立 `nix-darwin/<name>.nix`
  并在 `configuration.nix` imports 登记。
- 新增 pinned herdr 插件：改平台无关的 `install-herdr-plugins.sh`（pin ref +
  guard + 版本门），平台差异通过环境变量从 `nix-darwin/herdr.nix` /
  `modules/herdr.nix` 两个薄封装传入，脚本里禁止写平台名/URL 常量；新增插件
  的解释器依赖（bun/node/uv）加进 `modules/host.nix` 或对应 nix-darwin 模块。
- 新增/调整 herdr agent 集成（claude、codex 等 `herdr integration install`
  的目标）：只改两个薄封装传入的 `HERDR_AGENT_INTEGRATIONS` 名单；不要在共享
  脚本里写死目标名，也不要把它放进 server 版本门（安装是纯本地文件合并）。
  agent 本身未装时安装器自门控 rc=1，故可无条件传完整期望名单。
- 新增只发 GitHub release、无 brew cask 的 macOS app：在
  `config/homebrew/Casks/` 加 tracked cask 并由 homebrew.nix preActivation
  `install` 进本地 tap（停用时须在 preActivation 显式 `rm -f`）。
- 新增用户 dotfile 链接或 Home Manager service：改 `modules/darwin.nix` 或
  对应平台模块。
- 修改启动、Nix 安装、cache、git pull、激活选择逻辑：改 `init.sh`。
- 修改 Neovim/Python 初始化：优先改共享的 `install-common.sh`；入口专属
  （锁文件、`set -e`、shebang）才改 `install-macos.sh` 或
  `install-linux-server.sh`。

设计约定：

1. `home.nix` 保持纯净：不要在里面新增直接环境读取；需要的值从 `flake.nix`
   传入。
2. macOS 默认路径是 nix-darwin。只有兼容旧路径或测试时才走 `--home-manager`。
3. 用户级配置归 Home Manager；系统级 macOS 设置、Homebrew、Touch ID sudo、
   system/defaults 和需要 root/launchd 系统能力的内容归 nix-darwin。
4. activation 脚本必须可重复执行，且遇到本地用户改动要保守跳过。
5. shell startup 要兼容 zsh、bash、macOS `/bin/bash` 3.2、Nix daemon profile、
   Home Manager session vars 和 Homebrew 双架构路径。
6. `TERM` fallback 逻辑不要轻易删除；它避免没有 kitty terminfo 的环境启动报错。
7. `.config/kitty` 由本仓库管理；activation 里只做清理和链接，不再 clone 外部
   kitty 配置仓库。
8. OmniWM 是唯一受管 WM。改 `nix-darwin/window-manager.nix` 与
   `config/omniwm/` 时保留这些不变量：`~/.config/omniwm/settings.toml` 是机器本地
   可写文件（不进 git、不做软链），固化键位与机器无关 GUI 偏好只能经
   `apply-hotkey-overrides.sh` 按 rev stamp「seed 一次」下发，脚本必须平台无关、
   幂等、检出绑定冲突时回滚；旧 AeroSpace 栈的卸载在 preActivation 完成
   （`stop-aerospace.sh`）。归档在 `deprecated/00-aerospace-indicator/` 的文件只作
   手动恢复参考，不要重新接回任何激活路径。
9. `docs/superpowers/specs/2026-03-27-nix-macos-home-manager-design.md` 是历史设计，
   其中“不引入 nix-darwin”的约束已经过时，只能作为演进背景参考。

## 7. 测试与验证

测试主要是 shell 脚本，分为静态断言、stubbed `init.sh` 行为测试、Nix eval 测试和
真实 macOS 验收。

常用测试：

- 启动流程：`bash tests/init_activation_command_test.sh`
- Nix 安装/sudo：`bash tests/init_nix_install_sudo_test.sh`
- pull 后重启：`bash tests/init_reexec_after_pull_test.sh`
- 用户/home 推导：`bash tests/home_identity_eval_test.sh`
- Linux 容器分层：`bash tests/linux_docker_layer_test.sh`
- host 包集合：`bash tests/host_packages_test.sh`
- Herdr 2 侧栏的 `project-catalog.py` 仅读取 `~/.herdr-projects/*/PROJECT.md`，
  为项目启动器提供名称和仓库路径。会话来自原生 agents，子线程嵌套在父会话下。侧栏不提供会话置顶，
  分组和切换顺序忽略其他客户端的置顶标记。用 `bash tests/herdr2_test.sh` 验证。
- Herdr 2 的 `Cmd+P` 使用 `my-picker`，按实际 Space 分组，支持实时标题、窗格名、
  Tab 原名、程序名和项目标签或项目目录名。`modules/herdr2.nix` 把侧栏的
  `my-sheet-side/tab-labels.js` 同时下发到两个 mod，临时检查 `my-picker` 时也需带上它。
  用 `node --test tests/herdr_picker_test.cjs` 验证显示、搜索和跳转。
- Herdr 2 配置与 Roadboard：`bash tests/herdr2_test.sh`、
  `node --test tests/herdr_roadboard_map_test.cjs`。`config/herdr2/herdr-app/mods/roadboard/main.js`
  在 Map 中以 Enter 添加同级任务、Tab 添加子任务，双击任务或按 E 原位改名，
  Esc 放弃草稿，G 跳转会话。List 保留顶部创建栏和 Enter 跳转。
  无编号分组按 Enter 通过 `roadboard add-after` 在整棵子树后创建同级任务，Tab 在组内添加。
  空主题和空分组按 Tab 通过 `roadboard add-under` 创建首条任务，List 也可选空主题。
  两条命令都按主题名、从零开始的行号和原始标题校验位置，由 daemon 创建任务和详情。
  Map 和 List 选中有编号的任务后，按 A 或点 Herdr Sessions 中与 Link session 并排的 Assign，选择机器和该机器上的项目。
  Assign 中按机器旁的数字 1–9 直接选择，或用 ←/→（H/L）循环切换在线机器。↑/↓（K/J）选择项目，
  Tab 在选项和附加说明之间切换。切换机器会重新加载项目并保留说明，选择操作本身不会发送任务。
  在任务详情或 Assign 的 Attachments 区域拖入文件，或点 Attach files 多选。附件随任务保存，取消分派后仍保留。
  发送时先把附件复制到目标机器的项目目录 `uploads/roadboard/<任务 ID>-<批次>/`，校验成功后才启动会话并传入目标路径。
  点 Send issue 或按 `Cmd+Enter` 在目标项目新开协调会话，按 G 跳回已关联的会话。
  分派记录保留在当前任务上，后续分派会预选上次目标，子任务的默认项目保持不变。
  Link session 默认列出所有机器的可关联会话，可选择 Local 或完整远端机器名并叠加搜索。
  关联只保存会话引用，不发送任务或修改任务状态，跳转使用带机器名的完整地址。
  右侧详情栏的文字可逐字段拖选后按 `Cmd+C` 复制。拖选按钮、任务或会话上的文字时不触发单击操作。
  选中任务或分组后按 O，或点 Details note 旁的 Add note / Edit，在右侧原地编辑和预览 Markdown。
  空笔记可单击，已有正文可双击。编辑时保留 Map 或 List，有改动时需先保存或取消才能切换任务。
  `Cmd+S` 保存，Esc 取消，有改动时再按一次 Esc 确认放弃。`roadboard note` 校验版本并保留
  笔记头部元数据，无编号分组首次保存时才获得 ID。分派只会带上笔记中的 `## Description` 段。
  状态切换通过 `roadboard set` 写入，`roadboard show` 读回同一任务的目标状态后才显示成功。
  Map 和 List 按任务状态汇总主题。至少完成一项且其余任务均已完成或取消的主题自动进入
  `Completed`，新增或重开任务后回到 `Open topics`。主题状态不单独写入 Markdown。
  侧栏按钮和全局 `Cmd+Shift+R` 用 `mod.open:roadboard` 切换本机居中浮层，保持当前项目和 Tab。
  打开时按当前会话的任务标签、手动绑定或交接记录定位任务，远端身份包含机器名。
  无关联时恢复浏览位置，普通刷新保留手动选择。跳转到关联会话时先收起浮层。
  修改后还应在临时副本或已部署的 mod 目录运行 `herdr-app check`，避免生成的
  类型文件进入仓库。
- herdr 跨平台插件激活（共享脚本 stub 行为）：
  `bash tests/herdr_plugins_activation_test.sh`
  （配套 `darwin_herdr_config_test.sh` 校验 macOS/Linux 两个薄封装与脚本的
  平台无关性：脚本里不得出现 launchctl/chown/homebrew；两个测试也覆盖
  `HERDR_AGENT_INTEGRATIONS="claude codex"` 经两个薄封装下发、共享脚本对每个
  名字跑 `herdr integration install`（本地幂等、agent 缺失时自门控 rc=1、
  在 server 版本门之外、名单只能来自环境变量不许在脚本里写死）、
  herdr-projects fork pin v0.2.34-pf.17 + 0.9.5 版本门（configure 在 radar
  configure 之后）、检测到 1.2.x 已装时先 uninstall 再 pkill 四类孤儿
  守护（keeper/keeper-work/voice helper/serve，正则不命中 ticker）的回退
  case、configure action 回退、
  **configure 前 `refresh_projects_command` 强制 relink**（pf.N→pf.N+1 旧链接
  换到 JSON 指定的新 checkout 且 configure 跑新二进制、已当前时幂等、活动构建
  缺失/普通文件/插件树外链接/悬空链接的安全行为、JSON 不可用时两种布局扫描
  与多候选消歧、拒绝 eliasstravik 1.2.x 同 id 插件）、
  五个 popup launcher 的单一来源模块、`P a`（configure 合并，不在模板）、
  `P C-f` coordinator.json 聚焦/hpc- 名字族 adopt 回退、
  web-ui v0.4.11、herdr-portal fork tag pin v1.3.0-pf.4（unknown 卡并入执行中列 + attention 列读 0.2 thread 状态 + pf.3 restart 后重试 focus + pf.4 seen-gate/internal 过滤/SSH 机器聚合，只安装、不自动 invoke）、
  radar fork pin v1.4.9-pf.5（socket 无响应 close 有界返回、卡帧 watchdog 自动换 daemon；策略不变时激活也先停旧 daemon 再启动，避免 handoff 后旧模块残留）、
  herdr-push pin + .env seed-once、relay launchd 模块和已停用
  Herdi 清理断言）；真实激活后的 relay/web-ui HTTP、launchd、插件、
  claude/codex agent 集成（`herdr integration status` 必须 current）和
  Herdi 移除验收在 `macos_acceptance.sh`（静态断言在
  `macos_acceptance_script_test.sh`）。
- 个人 TRAE-enabled herdr Nix 包与跨平台接线（不构建，只 `nix eval` + 静态
  断言）：`bash tests/herdr_package_test.sh`（校验 `pkgs/herdr/` pin/
  source/binary 选择、四个支持系统都能求值出 `herdr-0.9.5-traex.*`、
  三系统走 prebuilt 而 `x86_64-darwin` 走源码（其 `drvPath` 必须能实例化，
  证明 26.05 Intel Darwin stdenv gate 通过）、vendor 的
  install-agent-skills hook、macOS/Linux host 层 `home.packages` 含该包而
  docker 层不含、`HERDR_CLI`/`HERDR_BIN` 显式指向该包、Homebrew 不再声明
  core formula、`x86_64-darwin` 的 `allowDeprecatedx86_64Darwin = "force"`
  与 `nixpkgs-26_05` 分流）。
- Herdr macOS TCC 稳定身份（不依赖 MDM/IT）：
  `bash tests/herdr_stable_app_test.sh`。Nix 原始二进制是 ad-hoc linker-signed，
  designated requirement 只有 `cdhash`，且 store 路径随升级变化；直接授权它会在
  每次升级后重新弹窗。Darwin 配置因此额外传入 `herdrSourcePkg`（原始二进制），
  并把 `herdrPkg` 包成固定 wrapper：优先 `exec`
  `~/Applications/Herdr.app/Contents/MacOS/herdr`，缺失时回退原始 Nix 二进制。
  `config/herdr/install-stable-app.sh` 在 login keychain 创建一次性的
  `Herdr Local Code Signing` 自签代码签名证书（只需创建一次），以固定 bundle id
  `local.herdr.stable` 签名并原子替换 app 内二进制；刷新前后 designated requirement
  都必须是 `identifier "local.herdr.stable" and certificate leaf = H"..."`。
  激活在插件 configure 前运行该脚本，失败只警告并保留旧 app/raw fallback，不能让
  一次 codesign/keychain 失败阻塞整个 switch。TCC 服务本身仍需用户在系统设置里
  授权 Herdr.app 一次；脚本不授予任何隐私权限。不要删除或重建该证书，否则 TCC
  身份会再次变化；也不要把 wrapper 当成 `HERDR_SOURCE_CLI` 传给安装器。
  切换运行中的 server 仍只能用 `herdr server live-handoff --import-exe <stable-bin>`。
- herdr server 看门狗（静态断言 + mock 功能测试，不碰真实 herdr）：
  `bash tests/herdr_watchdog_test.sh`（校验 nix 模块/脚本声明、激活 hook、
  shell 语法与 shellcheck；用 mock herdr 二进制 + `HERDR_WATCHDOG_*` 接缝 +
  ONCE 模式跑通健康计数、阈值前不动作、任意 profile/store 路径的 PID 识别、
  会话 server 与 shell 误匹配排除、handoff 失败后 SIGTERM 冻结 PID、带
  HERDR_LAUNCHD_DETACH 重启、就绪复检与计数重置）。
- herdr project/coordinator 选择器 e2e（真实 herdr-projects **0.2.x**
  二进制——只接受 `--version` 报 0.2.* 者，发现路径含 github/ 与
  github-installations/ 两处 cargo target/release——+
  stub fzf/herdr（BASH_ENV 函数只能用 return，不能用 exit，否则带临时
  环境变量前缀的调用会 127）+ stub coordinator，全程跑在 mktemp 里）：
  `bash tests/herdr_pickers_e2e_test.sh`
- shell startup：`bash tests/zsh_startup_test.sh`、`bash tests/bash_profile_env_test.sh`
- herdr 人类会话 sidebar：`node --test tests/herdr_sidebar_policy_test.cjs`。
  `config/herdr/sidebar-policy.cjs` 在 pinned Radar 内统一 keeper/filter/renderer，
  固定项目分组，排序键在 slug 前带机器命名空间（防远端/本地同 slug 交错），
  只显示 coordinator 和手开 session，隐藏 thread/worktree 衍生
  session；保留 `hp_role`/audience/owner 原语义。两个 nix 封装传 installer 与
  policy 的独立 store 路径；共享激活脚本最后幂等安装并等待旧 animator 停完
  再启动（plugin action invoke 本身是异步，不能连续 stop/start 当成同步）。
- herdr config.toml 收敛（声明式基底 + 可写 fence，不做 kitty 式只读符号链）：
  `python3 tests/herdr_config_convergence_test.py`。config.toml 不能像 kitty 那样
  做成只读 store 软链——radar/projects configure、主题 auto-switch、settings UI
  运行时都要回写它。模型：repo 模板是唯一事实来源，激活时 `install-herdr-plugins.sh`
  拷贝成可写 live 文件 → `config/herdr/converge-config.py sanitize`（清掉
  herdr-projects 在无 fence 时追加的**裸** `[ui.sidebar.*]` table 和未入 fence 的
  手工 `tab_bar_right`，否则 TOML 同名 table 唯一约束会让下一次 radar configure
  拒绝写 fence → 侧栏退化成无 project 分组的平铺）→ radar configure → projects
  configure → `check` 断言 fence 内含 `$group`/`$group_stale` 行；缺失则重建 radar
  fence 一次。guard 只重配 radar（分组行只来自 radar fence），绝不再走 projects
  action-API 兜底（有 binary 时 configure 必须走 binary）。两个 nix 封装用
  `HERDR_CONVERGE_CONFIG` 传 store 路径。测试用纯文本手术，不碰真实 server。
- Portal 人类会话投影：`python3 tests/herdr_portal_policy_test.py`（需已安装 pinned
  Portal），覆盖双机同 pane id、thread 排除、远端 focus 路由、快速采集和已读合并。
- Projects 多行 repo UI：`patches/herdr-projects-multiline-repos.patch` 修改 pinned
  0.2 fork 的 popup，每 repo 一行、独立 add、逐项 remove 确认；保留机器和
  完整路径，不用逗号拼接文本作为数据。`install-projects-repo-list.cjs` 在
  共享激活末尾校验/应用补丁、cargo build（失败后可重试、成功后按 hash 跳过），
  两个 nix 封装传 installer/patch 独立 store 路径；不修改 pin 或重启 ticker。
  安装器测试：`node --test tests/herdr_projects_repo_list_test.cjs`，实际源码
  回归：`cargo test --locked popup::tests`（插件 checkout 或隔离开发副本）。
- Claude Code 信任框 shim（stub claude/jq、pty 下跑真 shim；覆盖普通目录/git
  仓库/linked worktree（macOS `/var`→`/private/var` 物理路径）、幂等保数据、
  坏 JSON 不阻启动、非 tty 跳过、python3 fallback、真二进制缺失 127）：
  `bash tests/claude_shim_test.sh`
- Codex 目录信任 shim（临时 CODEX_HOME、stub codex、macOS/Linux pty；覆盖普通目录/
  嵌套 repo/linked worktree、参数边界、TOML 注释与既有配置保留、显式 untrusted
  不覆盖、并发启动不丢项目、文件权限、坏 TOML 不阻启动、非 tty 跳过、真二进制缺失 127）：
  `bash tests/codex_shim_test.sh`
- Homebrew/GUI：`bash tests/brew_gui_apps_test.sh`、
  `bash tests/brew_install_bootstrap_test.sh`
- OmniWM（受管窗口管理器）：`bash tests/omniwm_eval_test.sh`（darwin 配置求值，
  不激活）、`bash tests/omniwm_trial_test.sh`（`stop-aerospace.sh` 清理脚本，桌面
  命令全部 stub）、
  `bash tests/omniwm_hotkey_overrides_test.sh`（固化键位 seed/幂等/冲突回滚）
- cask quarantine 解封：`bash tests/unquarantine_casks_test.sh`（配套
  `init_brew_upgrade_test.sh` 验证 `hm-upgrade` 在 bundle 之后调用脚本，
  以及每次 darwin switch 后 `converge_homebrew_bundle` 的 cleanup→trust→
  cache 序列与 Homebrew 7 不兼容的 `--cleanup` 不再从 nix-darwin 发出）
- macOS defaults / Touch ID：`bash tests/darwin_defaults_test.sh`、
  `bash tests/darwin_touchid_sudo_test.sh`
- macOS 用户环境 / 激活 PATH：`bash tests/darwin_user_env_test.sh`、
  `bash tests/darwin_activation_nvim_path_test.sh`
- app config sync：`bash tests/darwin_app_config_sync_test.sh`
- Neovide agent 打开脚本：`bash tests/neovide_agent_open_test.sh`
- Doom Emacs 引导（禁止 `doom env` 污染 process-environment、kitty/Doom 共用字体 cask）：
  `bash tests/doom_bootstrap_test.sh`
- Kitty：`bash tests/kitty_config_test.sh`
- Python 工具 profile / pip 兼容：`bash tests/install_python_tools_profile_test.sh`、
  `bash tests/install_macos_pip_options_test.sh`
- 配置仓库安全 pull（install 脚本里 dot-nvim 的 pull 行为）：
  `bash tests/config_repo_pull_test.sh`
- 真实 macOS 激活后验收：`bash tests/macos_acceptance.sh`
  （配套 `macos_acceptance_script_test.sh` 静态断言验收脚本本身的检查项）

改动后优先跑与变更相关的测试。涉及 flake、home/darwin module 或 shell startup
时，至少跑对应的 `nix eval` 测试；涉及 `init.sh` 时跑 `init_*` 测试；涉及
OmniWM / `window-manager.nix` / 键位脚本时跑 `omniwm_eval_test.sh`、
`omniwm_trial_test.sh`、`omniwm_hotkey_overrides_test.sh`；涉及 macOS
GUI/Homebrew/defaults 时跑 `brew_*`、`darwin_*` 和必要的 acceptance。无 root 时可用 `nix eval .#...drvPath` / `nix build` 校验配置是否
可求值/可构建，而不必真正 activate。

Nix 文件格式保持 `nixfmt-classic` 风格；shell 脚本保持 Bash 语义，测试中大量使用
stub 命令，请避免引入难以 stub 的外部副作用。

## 8. 可移植性与仓库卫生硬性约定

下列原则是踩坑后固化的规则，改动相关区域时不要回退：

1. **tracked 模板必须机器无关**：不允许出现公司内网主机名/代理（如
   `*.byted.org`、`galaxy-*`、`/data00/<工号>`）、具体用户名路径
   （`/Users/<name>`、`/etc/profiles/per-user/<name>`）、个人会话/项目布局。
   机器本地内容走 gitignore 覆盖层（`local.zsh` 模式）或「HM 只 seed 一次、
   之后可写」的文件（zed settings 模式）；从 HM 链接撤下用户文件时，
   activation 要负责把旧软链物化成普通文件（见 saved-session 迁移）。
2. **路径一律推导**：`$HOME`、`$USER`、`$(id -un)`，禁止写死
   `/Users/bytedance`；测试 fixture 除外。
3. **双架构 Mac**：Homebrew 路径同时处理 `/opt/homebrew` 与 `/usr/local`
   （`[ -d ]` 守卫或双前缀探测，Swift/Python/shell 三处行为要一致）；
   cask 下载 URL 按 `uname -m` 分流，不得把 arm 产物发给 Intel。
4. **跨平台模板只用两平台共有的特性**：config.toml 等 macOS/Linux 都下发的
   文件不得依赖 macOS 专属后端（toast 用 `delivery = "herdr"`，不用仅 macOS
   的 `system`）。确实需要平台分叉时拆模板或按层导入。
5. **单一来源，禁止镜像复制**：跨模块共用的 home.file 放进共享模块
   （`modules/herdr-launchers.nix`）；多个脚本共用的前言/函数进共享库
   （`config/herdr/herdr-popup-lib.sh`、`install-common.sh`）。新增第六个
   launcher 只改共享模块，不在 darwin/linux 两边各抄一份。
6. **需要 sibling 文件的 Nix 脚本引用走目录形式** `bash ${../.}/script.sh`；
   直接 `${../script.sh}` 会把单文件压成扁平 store 对象，旁边的共享库不在
   同目录，source 必失败。
7. **activation 脚本可重复执行、无调试残留**：不加锁地 `pwd`/`env|grep`/
   `echo hello` 之类禁止留在正式路径；一次性锁文件用 `touch`；信息输出带
   脚本前缀。脚本只依赖运行时 `$HOME`/`PATH`/环境变量，不假设位于 git 工作树。
8. **文档与代码同步变更**：pin 版本（herdr 插件、installer tag）、默认值
   （`HP_PROJECT_ROOTS`、substituter）、插件安装位置（共享脚本 + 两个薄封装）、
   `config/` 文件清单与 §7 测试清单，随代码一起改；通用文档里不写具体机器名。
9. **测试不得静默假装通过**：找不到真实依赖时要列出尝试过的路径再 skip；
   实现搬移到共享库时，静态断言的目标文件一起搬，意图不变。
10. **删除文件要删干净**：module 链接、测试断言、acceptance 检查、AGENTS/docs
    引用一并删除（open_iterm2.sh 为鉴）；删除前先全仓 grep 引用。

# 开发

从源码检出运行 Wuu，可以修改 Go 核心、Electron 桌面、插件或客户端。以下命令均在仓库根目录执行，贡献与评审规则见[贡献指南（英文）](../../../CONTRIBUTING.md)。

## 准备开发环境

Go 版本以 [`go.mod`](../../../go.mod) 为准，Node 使用 [`.node-version`](../../../.node-version) 指定版本，并安装 npm。桌面包要求 Node 22 或更新版本；macOS 打包和原生 Computer Use 辅助程序还需要 macOS 与 Xcode/Swift 工具链。

```bash
make setup
make dev
```

开发模式使用当前检出目录中的 `.wuu-dev/` 作为 Wuu 数据目录，将配置和运行数据与安装版及其他检出目录隔离。
需要使用已有数据进行 dogfood 时，显式指定绝对路径 `WUU_HOME`，例如
`WUU_HOME="$HOME/.wuu" make dev`。共享数据意味着开发版可以修改安装版的数据，旧版可能无法识别新增配置。
macOS LaunchServices 启动器也会转发该设置。

`make setup` 安装桌面、共享客户端核心、保留的 Web/Expo 客户端、插件 SDK、TypeScript 插件、协议包和文档站的锁定依赖，不会安装原生手机工具链或配置远程服务。

`make dev` 运行桌面启动器，在启动 Electron 前构建共享 Web 资源、适用平台的原生辅助程序，以及 TypeScript 插件运行包和当前 Go 核心。应用使用该检出目录的私有 `wuu-core`，不是 `PATH` 中另行安装的 `wuu`。renderer 修改通过 Vite 更新；修改 Go、原生辅助程序或进程启动代码后，应重启启动器，让运行中的进程使用新构建。

在 macOS 上，`make dev` 和 `npm --prefix desktop run dev` 默认启用 Computer Use。可设置 `WUU_ENABLE_CUA_MAC=0` 在本次开发运行中关闭；`dev:direct` 仍可显式启用。使用时仍需 macOS 的辅助功能和屏幕录制权限。

macOS 源码启动器会跨 LaunchServices 保留启动终端的 `PATH`、shell/工具链目录和
`WUU_<ID>_BINARY` 覆盖值。图形方式打开的安装包会检测常见用户安装位置，并在需要时
读取登录 shell 路径。在 Wuu 运行期间安装 CLI 后，可点击“设置 → Agent → 刷新”。

桌面安装包在 `Resources/tools` 中内置一份校验过 checksum 的固定版本 ripgrep，并把该目录追加到核心的 `PATH` 末尾，因此即使系统没有安装 `rg`，搜索工具和 agent 的 shell 命令也能使用它；`PATH` 中已有的 `rg` 优先。`make dev` 不会下载它。如需在开发时使用内置版本，先运行一次 `npm --prefix desktop run build:ripgrep`；否则核心使用 `PATH` 中的 `rg`，或回退到内置的搜索实现。

在本机 macOS 上，常规 Electron E2E 默认在后台运行。调试时可设置
`WUU_E2E_VISIBLE=1` 显示窗口。依赖原生焦点、窗口层级或系统截屏的测试需要接管前台，
本机运行时须设置 `WUU_E2E_FOREGROUND=1`。CI 会自动允许前台测试。

构建桌面后，在方便切换窗口时运行 `WUU_E2E_FOREGROUND=1 npm --prefix desktop run test:e2e:settings-overlay`，验证真实的
原生设置菜单，而不是主 renderer 中隐藏的尺寸测量副本。测试检查可见边界、实际绘制
像素、点击命中、关闭与焦点、运行中对话和草稿在设置往返后的保留，以及首次呈现确认
丢失后的恢复。合成后端不需要模型或账户。结果、传输日志和分别采集的主界面/菜单
截图保存在 `desktop/out/e2e/settings-overlay/`；可用 `WUU_SETTINGS_OVERLAY_OUTPUT`
更改目录。Linux 与托管 macOS CI 运行此门禁；分层截图不替代完整桌面截图或实体
macOS 验收。

已有的 macOS focused-controls CI 任务也会使用合成传输验证 Personal 电脑端
主页、设置与动作权限界面。安装锁定的 desktop、plugins 和共享客户端依赖后，
可在 macOS 复现：

```bash
node scripts/build-personal-desktop.mjs --check
node desktop/scripts/build-personal-fixture.cjs
desktop/node_modules/.bin/electron desktop/scripts/personal-settings-e2e.cjs
clients/mobile-web/node_modules/.bin/playwright install chromium
WUU_REVIEW_PLAYWRIGHT_PATH="$PWD/clients/mobile-web/node_modules/playwright" \
  node desktop/scripts/personal-approval-ui-e2e.cjs
```

两个渲染器均保留沙箱。检查覆盖明暗主题、宽窄窗口、大字号、服务不可用、
同意与拒绝、撤回、响应丢失后的恢复，以及自动审核开关和记住规则。CI 将截图、
报告、日志、准确的检出与 PR 身份、夹具哈希和失败证据上传为
`personal-desktop-hosted-macos-evidence-<PR head SHA>`，不上传浏览器配置目录，
不使用真实账户、模型或外部操作。应同时检查截图与断言；这不代表手机端、
原生宿主授权、真实提供商或实体设备验收。

生产审批按钮还可直接连接真实 UserHost，在临时目录执行真实命令。先构建上述 fixture，再运行 `WUU_PERSONAL_BROWSER_E2E=1 go test ./internal/appserver -run '^TestPersonalApprovalBrowserToNativeEffect$' -count=1 -v`。截图和回执报告写入 `desktop/out/personal-approval-native/`；导航与模型仍使用测试替身。可用 `WUU_REVIEW_CHROMIUM` 指定已安装的 Chromium。macOS 设置 `TMPDIR=/private/tmp`，避免临时目录软链接别名。

账号完整链路使用真实内置运行时与合成 HTTP 提供方：

```bash
WUU_CONNECTOR_CHAIN_E2E=1 go test -ldflags "-X github.com/blueberrycongee/wuu/internal/version.Version=v$(cat VERSION)-dev" ./internal/appserver -run '^TestPersonalConnectorRealBundleOwnerReceiptChain$' -count=1 -v
```

只开发 CLI 时可以运行：

```bash
make build-go
./bin/wuu --help
```

内置业务插件使用 `plugins/<id>/src/` 中的 TypeScript 源码。
`make build-plugins` 把独立 JavaScript 运行包生成到内嵌资源目录；`make build-go`、
`make install` 和桌面核心构建会先重新生成这些资源，再编译 Go。已提交的运行包
让普通 Go 构建不依赖 npm 安装；`make check-plugins` 会拒绝过期的生成产物。

桌面对所有 Node 插件提供自身的 Electron Node 运行时，安装版无需系统 Node，
也不再包含独立的业务插件辅助程序。CLI 默认使用 `PATH` 中的 Node；可通过
`WUU_NODE_EXECUTABLE` 显式选择运行时。本地 TypeScript 单文件开发需要 Node 22.7
或更新版本，也可以使用桌面运行时。

执行 `make build-plugins` 后，可运行 `./bin/wuu plugin dev plugins/todo`，通过公开的
目录开发流程监听内置插件源码。生成的 `plugin.json` 和 `dist/` 副本不会提交；
清单和界面资源仍编辑 `internal/plugin/bundled/<id>/` 中的原始文件，再重新构建
以更新副本。运行时源码保存后会自动重建。经过授权验证的开发代次优先于已安装包，
同时保留开发来源身份。独立 TypeScript 文件仍可直接运行 `wuu plugin dev ./extension.ts`，
不要求清单或构建。参见[插件快速开始](../customize/plugin-quickstart.md)。

`make install` 从当前检出安装 CLI。发布工作流仅打包 macOS arm64 桌面预览版；Linux x64 AppImage / Debian 包仍为实验性源码构建。存在 Windows CI 和打包脚本，不代表已经发布 Windows 版本。用户可用的发行方式见[安装](../getting-started/installation.md)。

### 桌面安装包体积与运行验证

桌面的生产依赖仅保留 Electron 运行时加载的模块（`electron-updater` 和
`node-pty`）。渲染进程依赖放在 devDependencies：Vite 已将代码、动态加载块、
worker、字体和样式打入 `out/`。继续把这些库列为生产依赖会让 electron-builder
再装入一份原始文件。渲染 JavaScript 经过压缩，同时保留 Cordis 使用的函数和类名。不要为缩小体积删除 worker、资源输出或原生 PTY 文件。

渲染构建生成 `out/renderer/THIRD-PARTY-LICENSES.txt`，保留传递依赖的声明。
缺失许可证正文会导致构建失败；按版本补充的上游许可证位于
`desktop/vendor/licenses`。安装包排除 JavaScript/CSS source map，源码级调试应使用
开发构建。每次 `afterPack` 都检查运行依赖、worker 和许可证是否完整。

在 macOS 打包后执行 `npm --prefix desktop run test:e2e:packaged --
/absolute/path/wuu.app /absolute/path/evidence`。脚本将应用复制到仓库外，使用隔离的
配置和工作目录，实际验证 core、更新器、原生终端、Monaco TypeScript 诊断、PDF
worker 与页面渲染，以及 Mermaid。证据目录保存归档哈希、日志、结果和截图。
添加 `--artifact-only` 可只检查包内容而不启动应用。

测量更新时，分别比较完整 ZIP 字节数和更新器计划下载的字节数。基线与优化组应
使用相同的新旧源码版本、架构、签名策略、压缩选项和构建输入。未压缩的 ASAR
缩减量不等于下载缩减量；即使多数文件未变，压缩仍可能影响差量块的复用。

### Linux 桌面包

在 Linux x64 上，`npm --prefix desktop run pack:linux` 生成目录包，
`dist:linux` 生成本地 AppImage / Debian 包，`release:linux` 生成包并检查产物。
三者均为实验构建，不连接公开更新源。先安装 `make setup` 所需的锁定依赖；
还需要 `dpkg-deb` 和 Electron 常用 Linux 运行库。构建包含 Go core、Linux CUA 辅助程序、
内置插件、Web 资源、node-pty 原生模块及固定校验值的 Linux ripgrep。
该命令不会上传或发布。正式发布前仍需验证真实 Secret Service 集成、
默认配置 Ubuntu 24.04 上的 Debian 安装、FUSE 挂载及 AppImage 跨版本更新和重启。
启动器使用 X11 或 XWayland，保留 Chromium 沙箱；不要为启动应用而关闭系统安全控制。
受限工具执行需要 Landlock ABI 3 或更高版本，MCP OAuth 需要会话 D-Bus 和
已解锁的 Secret Service 密钥环。原生 Wayland 和 Linux arm64 暂不支持。

`npm --prefix desktop run test:e2e:linux-package` 在 X11/XWayland 会话中
打开两种解包产物，检查正式 renderer 和 preload，将截图和日志保存在
`desktop/release/linux-package-evidence/`。CI 使用 `xvfb-run --auto-servernum`，
保留 Chromium 沙箱。此检查不等于包管理器安装、FUSE 挂载、原生 Wayland
或完整跨版本更新验收。Linux 打包 CI 还要求已有的五项 Landlock 文件系统
边界检查全部通过，不能跳过。

### 原生引导端到端检查

构建核心后，使用 Node 22.13 或更新版本运行
`WUU_E2E_CORE=bin/wuu node scripts/native-steering-e2e.mjs`。
该脚本启动真实 stdio app-server、受控的原生子进程和临时 SQLite 存储，
检查当前轮次补充、轮次 ID 约束、延迟确认、拒绝、取消、持久化故障、重启恢复
和不支持协议时的排队回退。结果、协议记录和被测二进制哈希保存在
`.tmp/e2e/native-steering/`；可用 `WUU_STEER_E2E_OUTPUT` 指定其他输出目录。
检查只使用合成数据，不调用外部模型，也不验证桌面渲染或已安装的原生引擎。

构建桌面渲染器后，运行 `cd desktop && electron scripts/native-steering-e2e.cjs`，
在正式 UI 中检查恢复出的未确认输入：只读恢复、完整复制、普通待处理项的操作，
以及宽窗口默认字号和窄窗口大字号布局。结果和截图保存在
`desktop/out/e2e/native-steering/`；可用 `WUU_STEER_UI_OUTPUT` 更改目录。

### 实时活动预览验收

macOS 预览画布是随主进程构建的本地资源，解码器随沙箱 preload 发布，不依赖 `ELECTRON_RENDERER_URL`。工具再次访问已确定的目标时，会把对应卡片提到最前。活动仍可产生画面时，采集故障会按设有间隔上限的退避自动重试，界面显示连接状态，无需手动重试。不可用的画面会隐藏，直到新画面到达。

安装桌面依赖后，运行 `node desktop/scripts/activity-preview-e2e.cjs`。脚本会打包产品中的 Electron 预览窗口与浏览器/原生内容适配器，打开独立的合成网页，并通过 JSONL 命令与二进制 AVC 会话输出启动合成原生画面宿主子进程。它检查同一会话的独立目标、最多 5 张可见卡片及候补补位、提到最前、会话可见性、对话框遮挡、单张隐藏与重新打开、多个保留目标的原生控制状态更新、旧回调拒绝、画面确认、捕获错误恢复和关闭清理。结果、传输日志、出现动画帧采样、堆叠几何信息和截图保存在 `desktop/out/activity-preview/`；可用 `WUU_ACTIVITY_PREVIEW_OUTPUT` 修改目录。macOS 还会保存浅色默认字号和深色大字号布局的堆叠合成截图。无图形会话的 Linux 自动使用软件渲染和合成显示器。

构建 core 后，运行 `WUU_BROWSER_OWNERSHIP_CORE=bin/wuu node desktop/scripts/browser-task-ownership-e2e.cjs`，检查真实 Go 执行归属和 Chromium 输入。停止必须中断当前任务；之后的新指令应取得新的操作权限，旧执行 ID 仍须被拒绝。该脚本也覆盖浏览器任务隔离、保留页面、待发送输入期间接管与清理。证据保存在 `desktop/out/browser-task-ownership/`。

这些检查不验证 ScreenCaptureKit、原生应用输入、macOS 权限或安装包签名。在启用 Computer Use 的 macOS 构建中，还需检查浏览器 → 原生应用 → 浏览器切换、同一应用的两个窗口、将终端和 Wuu 作为普通目标、隐藏或最小化窗口、目标关闭、屏幕录制权限拒绝或撤销，以及待发送输入期间的接管。隐藏和停止不能退出被观察的应用；停用或替换扩展必须停止它的流。还需检查明暗主题、默认与大字号、减少动态效果，以及输入框附近的拖拽和缩放。`node desktop/scripts/inspect-cua-pip.cjs` 可为运行中的原生预览记录进程/窗口诊断与截图；辅助进程正在运行本身不能证明画面实时有效。

## 外部引擎发现冒烟检查

在 macOS 上构建桌面与核心后，通过 LaunchServices 使用系统 PATH 和临时用户数据
验证真实设置刷新流程：

```bash
go build -o desktop/build/bin/wuu-core ./cmd/wuu
go build -o desktop/build/bin/fakecodex ./internal/codexengine/testdata/fakecodex
(cd desktop && npx electron-vite build)
open -n -W -a "$PWD/desktop/node_modules/electron/dist/Electron.app" \
  --env PATH=/usr/local/bin:/usr/bin:/bin \
  --args "$PWD/desktop/scripts/engine-discovery-e2e.cjs" --use-mock-keychain
```

结果写入 `desktop/out/e2e/engine-discovery/result.json`（`open` 不转发应用退出码）。
检查覆盖启动检测、运行期间安装、真实设置刷新按钮、Codex 原生协议轮次、新增 shell
目录，以及显式禁用。使用合成 Codex 协议端，要求系统公共目录没有安装 Codex；
不验证上游登录与推理。可向 `open` 添加 `--env WUU_ENGINE_DISCOVERY_OUTPUT=/absolute/output`
以保留独立证据目录。

## 选择相关检查

| 命令 | 检查或构建内容 |
| --- | --- |
| `make check-go` | 模块一致性、格式、vet，以及 Windows/macOS 交叉构建 |
| `make test-go` | CLI、核心、运行时边界和提示词的 Go 测试 |
| `make check-plugins build-plugins` | TypeScript 插件类型、生成产物一致性及运行包 |
| `make test-plugins` | 验证插件源码契约，并在临时宿主环境中验证已打包插件的 JSONL 生命周期、工具、持久化和后台行为 |
| `make check-desktop test-desktop` | 桌面 TypeScript、启动器和单元测试 |
| `make build-desktop` | 共享 Web 资源和 Electron main/preload/renderer 产物，不生成安装包 |
| `make check-clients test-clients build-clients` | 协议/SDK/客户端类型、SDK/客户端测试，以及保留的 Web/Expo 产物 |
| `make test-native` | 桌面 macOS Computer Use 辅助程序测试，不是手机测试 |
| `make build-macos` | 核心/辅助程序、桌面构建和 macOS 目录包 |
| `make docs-policy-check check-docs build-docs` | 文档政策、站点诊断，以及生成站点和链接检查 |

`make check`、`make test`、`make build` 分别汇总对应的仓库目标。`make ci` 运行三者，但不包含原生手机验证、macOS 打包或文档站构建。`make release-check` 包含版本验证、无缓存 Go 测试、桌面测试和 macOS 原生辅助程序检查。发布要求见[发行指南（英文）](../../en/project/release.md)。

类型检查、单元测试和构建成功，与应用实际可用是不同的证据。UI 修改需按[桌面 UI 指南](desktop-ui.md)检查受影响的渲染与交互；插件修改还需验证实际工具调用或界面贡献，包验证不会完成这些检查。

验证 SDK 工具调度时，先执行 `npm --prefix packages/plugin-sdk run build`，再执行 `node scripts/plugin-tool-scheduling-e2e.mjs`。脚本通过真实 JSONL 子进程管道测试官方 TypeScript SDK，以及内置子任务和同级会话工具；宿主服务使用合成响应，不需要构建 Go 或提供模型凭据。结果和协议帧保存在 `.tmp/plugin-tool-scheduling/results.json`；可用 `WUU_E2E_OUTPUT` 指定其他产物目录。它验证 SDK 进程边界，不代表完整 Go 宿主、推理服务或桌面 UI 验收。

`npm --prefix desktop run test:renderer-recovery` 会主动让隐藏的 Chromium 渲染进程
崩溃，检查恢复、重试上限、窗口隔离和 IPC。测试使用临时配置目录和模拟内容，不读取
你的 Wuu 数据。请在图形桌面会话中运行；它不验证原生对话框外观或打包应用行为。

`npm --prefix desktop run test:e2e:stream-settlement` 检查回复完成时段落、标题、
列表、引用和代码的实际渲染位置与尺寸是否稳定，覆盖提前和结束时才确认为最终回答的
两条路径，以及浅色/深色、宽/窄窗口和 14/15/20px 字号。脚本自行启动测试页面服务器
和临时 Electron 配置目录，无需运行中的桌面或模型服务。Linux CI 使用
`xvfb-run --auto-servernum` 并追加 `-- --no-sandbox`。
测量结果和截图保存在 `desktop/out/stream-settlement/`，可用 `WUU_SETTLEMENT_OUTPUT`
更改目录。桌面 CI 运行同一检查并上传证据。

`npm --prefix desktop run test:e2e:stream-code-cursor` 检查代码块位于流式回复末尾时
光标的绘制位置，覆盖未闭合和已闭合的围栏、有无语言标记、空代码块以及列表内的代码块。
光标必须紧跟最后一个代码字符并留在代码卡片内，不能进入被复制的 `<code>` 文本，回复完成
后代码卡片高度保持不变。脚本使用同样的自启动测试页面服务器，覆盖浅色/深色、1000/420px
窗口和 15/20px 字号。测量结果和截图保存在 `desktop/out/stream-code-cursor/`，可用
`WUU_CODE_CURSOR_OUTPUT` 更改目录。

### 首条消息连续性验收

构建桌面和核心后，运行 `npm --prefix desktop run test:e2e:first-send`；
`WUU_DESKTOP_CORE` 指定被测核心。脚本使用独立临时配置和 loopback 合成模型服务，
通过真实 Electron 键盘输入、preload、主进程与 Go 接收链路，分别暂停会话创建、
消息接收与通知。用 `WUU_FIRST_SEND_ORDER=event-first|ack-first|rejected` 选择
通知先到、响应先到或明确拒绝。重复 Enter 只能接收一条消息；气泡在每个采样帧中
必须连续可见，不能重新播放入场动画。确认或失败均不得覆盖用户后来编辑的草稿。
`WUU_FIRST_SEND_ATTACHMENT=1` 添加附件；`WUU_FIRST_SEND_THEME`、
`WUU_FIRST_SEND_FONT`、`WUU_FIRST_SEND_WIDTH` 控制主题、字号与窗口宽度。
中文采用原生文本插入，不模拟操作系统输入法候选词选择。

桌面 session CI 运行三种顺序和入场动画期间快速确认的场景，包含深色、窄窗口、
大字号和附件，并上传
`report.json`、逐帧 `frames.json`、日志、截图以及核心和渲染器哈希。
`WUU_FIRST_SEND_OUTPUT` 指定证据目录，`WUU_FIRST_SEND_DESKTOP` 可选择已构建的
基线，复现修复前失败。Linux 无头渲染不等同于实体 macOS 验收；使用本文说明的
独立 Electron 测试环境。

### 错误消息外观与恢复验收

构建桌面和核心后，分别运行：

```sh
WUU_ERROR_STYLE_FONT=15 npm --prefix desktop run test:e2e:error-message-style
WUU_ERROR_STYLE_FONT=20 npm --prefix desktop run test:e2e:error-message-style
```

`WUU_DESKTOP_CORE` 指定已构建的核心。每次使用独立的应用与用户配置和 loopback
合成模型服务，经过真实 Electron 输入、preload、主进程和 Go。检查浅色/深色、
1280/640px 窗口、IM/普通气泡、字号与裁切、原生详情开合和键盘焦点、HTTP 401 后
手动继续，以及 HTTP 503 后自动恢复。详情应保留核心输出的诊断。对于原生适配器
收到的结构化模型服务错误，核心提取错误消息、遮蔽凭据格式的片段，并将详情限制为
200 个 Unicode 字符。其他响应字段和非结构化代理页面不会转发；无法解析的错误
保留其失败类别。

session CI 使用已有渲染器/核心构建运行两种字号，并上传合成截图、布局测量、日志
和构建哈希。证据默认位于 `desktop/out/e2e/error-message-style-15/` 或
`error-message-style-20/`；`WUU_ERROR_STYLE_OUTPUT` 更改目录，
`WUU_ERROR_STYLE_DESKTOP` 选择已构建的对照桌面。应目视检查实际画面的气泡风格
一致性；自动检查不固定 CSS 声明，也不能替代视觉验收。Linux 结果不等同于实体
macOS 验收。

### 确认归档验收

构建桌面与核心后，逐一运行独立场景：

```sh
for mode in running stale-completed workspace-switched provider-replaced; do
  WUU_ARCHIVE_MODE="$mode" npm --prefix desktop run test:e2e:confirmed-archive
done
```

`WUU_DESKTOP_CORE` 指定核心。测试使用原生侧栏与提示按钮点击、loopback 流式模型
服务和公开本地插件，不使用真实账户或对话。检查重复点击只提交一次明确确认的强制
归档、过期运行状态、工作区切换、插件提供者替换、用户与助手历史持久化以及归档列表。
运行中场景还会排队一条输入，并在独立进程中打开当前选定的存储，证明原始输入仍被
保留且没有自动启动下一轮模型请求。默认构建 `scripts/session-fixture`；可用
`WUU_SESSION_FIXTURE` 指定已有辅助程序。持久化检查不会恢复或激活对话。

session CI 运行全部四个场景，包含深色、窄窗口和 20px 确认按钮。
`WUU_ARCHIVE_THEME`、`WUU_ARCHIVE_FONT`、`WUU_ARCHIVE_WIDTH` 控制视觉变体。
报告记录原生输入、请求结果、持久化历史、合成截图和构建哈希，默认目录为
`desktop/out/e2e/confirmed-archive/<mode>/`；`WUU_ARCHIVE_OUTPUT` 更改目录，
`WUU_ARCHIVE_DESKTOP` 选择已构建的对照桌面。应同时目视检查截图，不能只看断言。
Linux Electron 结果不等同于实体 macOS 验收。

### 输入框底栏验收

构建桌面与核心后，运行字号和名称长度矩阵：

```sh
for font in 15 20; do
  for long_names in 0 1; do
    WUU_FOOTER_FONT="$font" WUU_FOOTER_LONG_NAMES="$long_names" \
      npm --prefix desktop run test:e2e:composer-footer
  done
done
```

每个临时 Git 项目通过生产 main/preload/core 验证浅色与深色、宽窄窗格，以及工具栏
展开和收起。原生拖动面板分隔条复现 240–320px 输入框。检查底栏几何、控件字号不变、
无裁切、可信点击、焦点和草稿可编辑性；测试禁止发送消息或发起模型推理。

session CI 复用已有 renderer/core 构建，运行全部四种组合。`WUU_DESKTOP_CORE`
指定核心，`WUU_FOOTER_DESKTOP` 指定已构建的桌面。报告、几何、截图和构建哈希默认
位于 `desktop/out/e2e/composer-footer-<font>/`（长名称增加 `-long` 后缀）；
`WUU_FOOTER_OUTPUT` 更改证据目录。应同时目视检查合成截图，不能只看断言。
Linux Electron 结果不等同于实体 macOS 验收。

### MCP 连接生命周期

构建核心后，运行 loopback 生命周期验收：

```sh
go build -o bin/wuu ./cmd/wuu
node scripts/mcp-connection-generations-e2e.mjs
```

此脚本使用独立临时数据、合成 MCP 服务和真实 app-server 进程，通过确定性的响应屏障，
验证后台初始化及工具发现期间的 Disconnect、Connect、Refresh 与退出，以及之后的
显式重连和其他服务不受影响。它还会占满四个后台连接名额，验证后续 Disconnect、
Connect 和 Refresh 能覆盖尚在排队的启动任务。它不使用真实凭据，也不验证桌面界面。
`WUU_E2E_CORE` 可指定其他核心二进制；`WUU_MCP_E2E_OUTPUT` 可指定证据目录，
默认为 `.tmp/e2e/mcp-connection-generations/`，保存 JSON RPC 往返、服务端请求、
二进制哈希与通过/失败记录。现有 manager 测试另行覆盖串行 app-server RPC 分发器
无法同时发起的并发操作、永久撤销，以及旧客户端的延迟回调。

### MCP 重载期间的身份验证

必需的 Public provider conformance CI 作业运行带当前版本标记的夹具程序，
核对源码提交、可执行文件哈希和通过的边界报告。只上传报告及诊断日志，
不会上传夹具凭据存储。

运行 `go run ./scripts/mcp-auth-reload-e2e`，使用回环 OAuth/MCP 服务验证共享
运行时与 app-server 协议。夹具将合成凭据保存到临时文件存储，覆盖带凭据启动、
管理器代际替换、跨替换完成登录、旧代前台工具调用、禁用后重新启用，以及无 MCP
启动后首次添加服务器。它还检查管理器和传输会话保持代际独立，RPC 响应不泄露凭据。
夹具不会调用模型或外部引擎。

待完成的认证保留最初的管理器和所选凭据服务，不把 OAuth 状态转交给新代。
兼容重载可以继续；禁用、资源或来源变化、凭据权限主体变化会撤销尝试。
重启生效的服务商配置按准备阶段的值在内部比较；含秘密或可变配置时，保守地
禁止跨代复用。取消、连接关闭或到期后，等待物理清理完成再释放保留的代际。

相同的所选凭据权限主体只共享有界的进程内刷新协调，凭据提交仍使用比较交换。
这不提供分布式或多主机刷新保证。现有发布写操作仍串行化，其他发布可能等待
旧代清理；凭据 I/O 不持有代际查找锁或管理器全局锁。

此夹具显式选择 headless 组合及其文件凭据服务，不发现业务插件；
不验证 macOS Keychain 或桌面 UI。
结果、连接标识与 RPC 记录默认写入 `.tmp/e2e/mcp-auth-reload/`；可用
`WUU_MCP_AUTH_E2E_OUTPUT` 指定其他证据目录。

### 服务商延迟评估

内置服务商分别减少连接准备和上传工作：每个服务商持有一个流式 HTTP 客户端与连接池；
Codex、Grok Build 和 SuperGrok 凭证适配器共享连接池，但逐请求重建认证信息。自定义 HTTP transport 保留代理与
超时行为。Codex `auto` 可复用预热的 WebSocket，并在兼容续接时只发送历史增量。
gzip 仍是按端点显式开启的 HTTP 请求体实验；API 格式兼容不代表支持压缩。
这些机制保留载荷语义、取消与提交计量约束，运行边界见
[模型服务说明](../getting-started/model-services.md#流式响应延迟)。

用已配置的服务商标识运行可复用的真实服务评估：

```sh
mkdir -p .tmp/provider-latency
go run ./scripts/provider-latency-e2e -provider openai-codex -transport sse \
  -records 320 -repeats 2 -turns 2 -label candidate \
  > .tmp/provider-latency/candidate.jsonl
python3 scripts/provider-latency-e2e/score.py .tmp/provider-latency/*.jsonl
```

它通过正常路径读取本机凭证，只发送生成的仓库记录，可能产生费用，不修改已保存配置。
`-records 0` 测短历史，`-tool` 执行合成工具并核对结果，默认强制首个工具调用。
端点拒绝强制调用时，增加 `-force-tool=false` 测普通自动选择；两种策略分开统计。比较
`-transport websocket`（完整上下文）与 `-transport auto`（符合条件的增量），再用
`-prewarm` 测量预热后的发送延迟；预热耗时单独记录。`-gzip-endpoint` 为当前进程指定
一个完整请求 URL；未传入时会清除评估进程继承的 gzip 设置。失败会停止同一会话的后续
依赖回合，其他重复样本仍继续。

JSONL 包含夹具哈希、模型、负载、期限、正确性、首字、首个可用文本或工具调用、完成、
DNS/TLS 与 HTTP 时间、HTTP 暴露 Content-Length 时的请求体大小、连接复用、WebSocket
续接状态、提交次数及服务商报告的 token 用量。不包含凭证、原始错误、提示词或模型思考。
缺失计时是未知，不表示没有开销。范围覆盖真实 Agent 循环、工具执行和服务商；不包含
桌面 IPC 与绘制。请求写完时间包含本机准备、连接和上传，HTTP 首字节还包含服务端工作；
探针不能独立分离服务端排队与模型预填充。

基线与候选使用同一 runner、依赖和机器，随报告保留源码提交、补丁、runner 与可执行文件
哈希。链接 worktree 建议使用 `go build -buildvcs=false`，配合
`-ldflags='-X main.sourceRevision=<commit> -X main.sourceDiff=<patch-sha256>'`；核对声明
与实际源码，仅在服务商基线没有改动时填 `none`。用相同提示词、effort、期限和工具策略
交错运行 A/B/B/A，分别统计首轮与后续轮、服务商/模型、短长历史和工具循环。
不要混合真实网络、请求体节流、注入延迟或性能采样结果。记录提示缓存用量，服务端缓存
与负载可能主导结果。

评分脚本的正确性分为 `100 × 通过数 / 计划数`。通过要求回答符合预期、工具结果正确、
没有截断且提交次数符合预期。恢复导致的额外提交即使最终回答正确，也不通过这一严格
约束。未执行的依赖回合仍计入计划分母。延迟指数为 `100 × 基线 / 候选`，比较首字平均
时间，失败和未执行回合按完整期限计入。基线为标签 `baseline` 的未压缩 SSE，按负载和
回合匹配，全部通过正确性检查后才输出指数。高于 100 表示该样本更快；同时检查成功样本
的 P50/P90、完成时间及失败。小样本不能证明尾延迟或整体产品分数。

用 `-loop-workload short|long|tools|many-tools` 通过默认 driver 运行精确短回答、
128 行长输出，或 8/64 次依赖前一步结果的合成工具调用。每次工具结果才会揭示下一次
调用需要的 token。例如：

```sh
go run ./scripts/provider-latency-e2e -provider openai-codex \
  -model gpt-6.1-terra -reuse-codex-credentials -transport auto \
  -loop-workload many-tools -records 320 -repeats 4 -timeout 600s \
  -label candidate > .tmp/provider-latency/loop-candidate.jsonl
```

`-model` 只覆盖当前进程的模型。`-reuse-codex-credentials` 为循环负载显式选择本机
只读 Codex CLI 凭证源。这些负载固定 low 推理档位，关闭自动压缩，不包含运行时持久存储。
报告记录请求准备完成与模型完成的时间、服务商续接状态、内存分配、工具定义读取次数和
重试次数。恢复产生额外提交时，即使任务正确完成，严格的 `passed` 检查仍为失败；应保留
该样本及其全部耗时。传输评分脚本不为 `loop_sample` 记录评分，应按负载、历史规模和
传输方式比较完整任务，并记录同时运行多个版本时的并发度。

用 `-list-providers` 列出已配置的名称和模型，不输出凭证。测试命令调度时，
对已配置的 DeepSeek 或 Codex 增加 `-shell-workload -repeats 3 -timeout 120s`。
增加 `-shell-delay 0s` 可运行短命令对照。这个独立负载不使用合成历史、合成工具和预热参数。真实模型执行白名单内的 PTC
程序，并行运行 25 秒 shell 夹具与独立读取，再在第二轮读取最终结果。runner 检查
只启动一次、两次回答、工具次数、完成所属会话，以及后台转交前后的输出。报告分别
记录首个回答的 `ready_ms`、最终验证的 `total_ms`，以及各工具执行与
`queue_wait_ms`（旧基线为未知）。完成事件来自真实进程管理器，由 runner 启动
第二次模型轮次；不覆盖桌面通知交付。传输评分脚本不为此负载评分，应按服务商和
版本比较 JSONL。首个回答更早不代表构建更早完成。前后使用同一 runner，并保留失败记录。

本机原始报告放在忽略的产物目录。公开性能结论需要在 [evals](../../../evals/README.md)
提交完整且来源干净的记录。CI 应检查确定性的连接复用、载荷与重定向契约、预热/增量、
取消和恢复行为，不依赖真实服务耗时阈值或凭证。

### 工作区 PDF 预览

在图形会话中运行 `npm --prefix desktop run test:e2e:workspace-preview`，
用生成的 PDF 验证真实 renderer 和 PDF.js。检查包括重试、命名与显式目标、
键盘和中键跳转、页码范围、来源替换、保留挂载的隐藏面板，以及关闭或重试期间的竞态。外链 IPC 仅记录，
不打开系统浏览器；部分真实目标解析结果会被延迟，以检查过期结果。
JSON、合成 PDF 和截图写入 `desktop/out/e2e/workspace-preview/`，
不使用已安装应用的配置目录或 Go 核心。

无图形会话时，运行
`node desktop/scripts/workspace-preview-e2e.cjs --pdf-fixtures-only`，
用真实 Node PDF.js 验证相同的 PDF 字节。此模式检查解析、命名和页面引用解析，
以及不安全动作数据，不验证渲染或点击。

### 原生浏览器布局与动画

Workbench 网页使用保留的 Electron `WebContentsView` 实例。选择其他入口时隐藏
页面，不重新导航或创建；显式关闭、资源回收和 renderer 恢复有各自的生命周期规则。
Agent Browser 在现有任务归属约束下接入同一个页面。

main 以设备独立像素管理原生视图边界。铺满窗口的页面上报 chrome 内边距，使原生
窗口缩放无需等待 renderer 的下一帧；嵌入扩展面板的页面上报 DOM 矩形。后者跟踪
页面及其祖先的 CSS transition 和 animation，包括取消、反向和重叠效果，也跟踪
移动的遮挡层、合并重复几何上报，并在动画结束后停止采样。滚动驱动的效果依靠滚动
事件更新，不在静止时保持连续定时采样。原生兄弟视图不会继承
React 元素的 transform 或裁剪；renderer 到 main 的边界消息不是原子的呈现事务。

不要让原生网页和 React 工具栏分别沿两条独立时间线运动。修改原生动画时必须检查
合成画面、中间网页视口尺寸、原生命中测试、焦点与输入法、中断，以及页面实例保留。
单纯看到合成器变换平滑，不能证明这些契约成立。

构建 core 和桌面后，在图形会话运行
`desktop/node_modules/.bin/electron desktop/scripts/browser-workspace-switch-e2e.cjs`。
测试使用生产 main、preload、renderer 和真实网页，检查状态保留、CSS 动画期间的
原生边界、遮挡、取消和静止后停止采样。产物位于
`desktop/out/e2e/browser-workspace-switch/`，可通过 `WUU_BROWSER_SWITCH_OUTPUT`
指定其他目录。几何检查容许异步采样偏差，不测量实际呈现帧率，也不证明每一帧都对齐。

### 实时缩放布局护栏

桌面生产构建完成后，在图形会话中运行
`npm --prefix desktop run test:e2e:resize-live-layout`。CI 可以用
`xvfb-run --auto-servernum` 直接调用 Electron 脚本，不需要再次构建 renderer。
测试复用 `resize-e2e-preload.cjs` 的长 Markdown 消息流，注入合成通知并记录浏览器
宿主边界；它不启动真实 Go 进程或嵌入式浏览器。

`desktop/out/e2e/resize-live-layout.json` 记录公开主题/语法 token、宿主几何尺寸，
以及左右拖动和收起/展开动画中的中间消息宽度与文字行数。测试还检查退出中的工作区
面板反向展开、窗口失焦时结束拖动、流式跟随、
暂停阅读的终点锚定，以及重新排版期间的提交问题定位和保持。
连续样本用于证明拖动中真实换行；终点检查本身不能证明每个绘制帧的滚动偏移都不变。
CI 不使用实际耗时性能门槛。

在相同环境对源码构建的 A/B 版本做对比时，先运行基线，再运行候选。
用 `WUU_E2E_RENDERER` 分别选择构建后的 `out/renderer/index.html`，用
`WUU_RESIZE_OUTPUT` 保存独立 JSON。候选运行设置 `WUU_RESIZE_COMPARE` 为基线
JSON 路径，就会比较全部公开 token 和稳定后的宿主几何尺寸。此 driver 不注入 CSS。
不要把这类带布局探针的检查与低探针耗时样本混合。
Linux 无界面 Electron 需要
`--ozone-platform=headless --ozone-override-screen-size=1440,1000`，
否则默认显示尺寸可能太小，无法形成有效的桌面视口。

低探针面板诊断使用同一命令和产物选择参数，增加 `WUU_RESIZE_DIAGNOSTIC=panels`。
它在空输入框场景中，分别以相同的 81 个输入步骤往返拖动左右侧栏，复用真实 resize
处理器。JSON 包含 CDP style/layout 计数、动作耗时、rAF 间隔和观察到的 inline
宽度变化；不逐帧读取几何尺寸、不注入 CSS、不做 CPU profile、不录屏，也不设置耗时门槛。
在相同显示条件下顺序运行基线与候选，分别保存结果。此诊断模式独立于完整正确性门禁。

### 会话切换性能护栏

安装依赖后构建核心与桌面，在图形桌面会话中运行真实 Electron/main/preload/Go 测试：

```sh
mkdir -p .tmp/performance
go build -o "$PWD/.tmp/performance/wuu-core" ./cmd/wuu
(cd desktop && ./node_modules/.bin/electron-vite build)
WUU_DESKTOP_CORE="$PWD/.tmp/performance/wuu-core" WUU_SWITCH_CHECK_BUDGET=1 desktop/node_modules/.bin/electron desktop/scripts/session-switch-e2e.cjs
```

测试打开临时合成会话，不发送推理请求。它记录原生点击到内容帧、草稿回显及发送就绪帧
的耗时，再累计到后台恢复完成后两个动画帧的工作量。动画帧不证明物理呈现完成；交互
确认包括输入探针的 IPC 开销。首次访问、重复访问、进程池淘汰与归档阻塞分组记录。
墙钟 P50/P75 仅供诊断，不作为 CI 门槛。

CI 检查大历史样本的重复切换，恢复调用、布局及样式重算的上限由
[`session-switch-budget.json`](../../../desktop/scripts/session-switch-budget.json)
定义。计数包括观察器和输入探针的开销。恢复调用和布局次数要求每次切换都不超过上限；
样式重算使用每个大历史会话三次切换的中位数，因为页面动画可能随时机增加计数。
证据中保留各次样本和最大值。护栏拒绝提高上限、删除计数项或改变工作负载；原始结果、
报告、日志和最终合成截图以 `session-switch-evidence` 工件上传。

诊断时去掉 `WUU_SWITCH_CHECK_BUDGET`，可设置 `WUU_SWITCH_TURNS=3000`、
`WUU_SWITCH_ROUNDS` 或 `WUU_SWITCH_INIT_DELAY_MS=600`。
`WUU_SWITCH_TRACE=1` 记录带动作、内容及交互标记的 Chromium trace；不要将 trace 运行
与墙钟基线混合统计。`WUU_SWITCH_OUTPUT` 指定证据目录，不包含临时 profile 和数据库。
`WUU_SWITCH_MAIN` 可选择另一个已构建的 main bundle 及相邻 preload/renderer 进行 A/B
验证。结果记录实际加载工件的哈希；仅凭 checkout 提交不能确定外部构建的版本。

诊断订阅历史对导航的影响时，设置 `WUU_SWITCH_SUBSCRIPTION_TURNS=30000`，并去掉
`WUU_SWITCH_CHECK_BUDGET`。夹具会增加约 2 GiB 的临时历史和两个订阅服务，隔离凭据，
禁用外部引擎。它在 IPC 层挂起按需统计响应、随后注入 IPC 失败，检查跨项目新建对话，
并核对真实后端的请求归属和 token 总量。`results.json` 单独记录启动到会话画面的耗时，包含 `subscriptionResults`、
数据库大小、观察到的进程启动次数、导航 RPC 耗时和挂起前的统计响应耗时。
这些是 RPC 整体耗时，不是独立 SQL 计时；首次进入项目不一定启动新进程，应与冷启动区分。
夹具还保存 `subscription-navigation.png`。挂起响应验证导航独立性，不模拟数据库锁或账户服务故障。

### 核心 RPC 分段计时

以 `WUU_RPC_TIMING=1` 启动诊断核心，会在 `WUU_HOME/log/debug.log` 中增加
`rpc_timing` JSON 记录。正常核心启动会初始化此元数据日志，无须 verbose 或
`WUU_DEBUG_WIRE`。延迟测试不要开启 wire 日志，它可能包含请求和响应正文。
默认计时路径不创建 recorder、不哈希、不取时钟、不分配诊断对象。修改 Go 测点后
需重建核心；测试已用 `WUU_DESKTOP_CORE` 选择核心时，不必重建渲染器。

记录仅含核心 PID、白名单方法名（未知方法记为 `other`）、请求/会话 ID 哈希、
阶段、单调时钟毫秒数及写入结果，不含提示词、历史、附件、路径、凭据或错误正文。
stdin 包装器中的请求 ID 可按 `SHA256(JSON.stringify(id)).slice(0, 16)` 的十六进制
结果关联；会话哈希使用 ID 的 UTF-8 字节。按 PID 和请求哈希分组，再按 `at_ms`
排序；该时间相对于本核心的 recorder，不属于渲染器或主进程的时钟域。
临界区内仅在内存中保存测量，解锁后才写日志，因此日志行顺序不一定是事件顺序。
响应记录使用有界元数据缓冲，在 handler、服务自有后台任务返回或服务关闭时写出；
`response_records_dropped` 明确标记溢出，此时记录不完整。
开启计时有探针开销，应与未插桩的墙钟基线分开统计。

- `stdin_read`、`handler_start`、`response_written`、`handler_end` 区分请求处理
  和回复后的工作。`stdin_read` 表示串行扫描器已读到完整帧，不是字节最早到达管道
  的时刻。已有异步 handler 可能先返回、后回复。
  `resume_dispatch_wait` 和 `resume_dispatch_begin/end` 标记移出入口的恢复读取
  及其同会话后继；此时 `handler_end` 仅表示入口已返回，不是后台完成。活动 Stop
  可越过纯恢复读取，但不越过先前提交的输入；待处理输入汇总和回复快照的锁等待
  与 provider 读取分别计时。
- `resume_*` 区分持久历史载入、子代理/工作树检查、元数据/暂存输入读取、进程恢复、
  缓存分离及已分离资源清理。
- `queue_*` 区分输入准备、权限/控制检查、真正的互斥锁获取等待及持久接受。
  `queue_persist` 包含所选存储服务，不是单独的 SQL 或文件系统耗时。
- `admission_*`、`answer_ready_handoff` 和 `turn_launch_committed` 区分上轮结算、
  插件刷新、执行租约、历史刷新、运行环境准备、hook 和用户输入持久追加。
  launch **不等于** provider 请求，仍需保留本地 provider/HTTP 包装器的派发时间。
- `session_control_mutex_wait` 直接测量按会话控制锁的获取等待；
  `session_control_input_read` 和 `session_control_read` 分别测量锁外和锁内所选 provider
  的控制读取。不同会话的控制事务不再共享包含 provider 等待的临界区。
- `interrupt_*` 区分会话控制、暂存输入持久化、取消、worker 冻结、受管理进程停止
  及生命周期记录。中断回复与后续终态通知/UI 更新是不同事件。

若包装器测得 queue RPC 往返很长，但其 handler 很短，应先检查前一 handler 的
回复到返回间隔，再判断是否是锁等待。聚合阶段耗时长不能证明锁竞争，只有
`*_mutex_wait` 直接测量获取锁。保留精确核心/UI 哈希、夹具规模，以及插桩和未插桩结果。

### 端到端用户流程诊断

同一测试现在始终记录从主进程 bundle 导入到恢复会话、原生输入草稿、
发送按钮可用且经过两帧的启动耗时。它不包含 Electron 可执行文件启动
或合成数据准备；使用新配置目录，但不清空文件系统缓存。

设置 `WUU_SWITCH_PACED_STREAM=1`，通过真实输入框、preload、主进程及 Go
核心向本地合成 SSE 服务发送请求。服务每 16 ms 按绝对时间发送 256 字节，
内容含 Markdown 段落、代码和表格。测试验证首尾文本进入可见区域、
完整内容持久化，以及流式期间输入的未发送草稿不丢失。
`paced-stream-results.json` 保留逐帧间隔、服务写入时间、渲染事件时间、
长任务、DOM 变更、CDP 工作量/堆内存和 Electron 进程 CPU/内存快照。
主进程和渲染器的时钟域不同，仅比较各自的时间间隔。进程快照不含 Go
核心；未强制 GC 的堆大小不代表分配量，也不能证明内存泄漏。

聚焦归因时可加 `WUU_SWITCH_STREAM_ONLY=1`：保留启动，原生打开长会话 1、5，
再验证快照协议并发送流式请求，记录的缓存面板应与完整流程的 0/1/5 一致。
它省略其他切换和缓存换出场景，结果应单独分析。
`WUU_SWITCH_BUILD_COMMIT` 标识 UI 构建，`WUU_SWITCH_CORE_BUILD_COMMIT`
标识独立选择的核心，便于 UI/核心交叉比较；始终保留实际构建哈希。
仓库外保存的构建必须提供 UI 提交，其源码修改状态记为 null，并应同时保留已验证构建清单。
隔离运行器导出不带 `.git` 的源码时，还需通过 `WUU_SWITCH_SOURCE_COMMIT` 和
`WUU_SWITCH_SOURCE_CHANGES` 标识测试脚本来源，同时保留导出的源码及其哈希清单。
未提供源码修改信息时记为 null，不视为干净的工作区。

输入仍固定在服务已发送约三分之一内容时触发，新增零起始块索引、发送/接收字符进度、
渲染文字大小、渲染器输入/帧时间偏移、主进程派发到帧的耗时和重叠长任务。
这有助于区分事件处理、IPC 调度及流式阶段，不改变触发点追求更好的数字。
`WUU_SWITCH_CPU_PROFILE=1` 和 `WUU_SWITCH_TRACE=1` 现在覆盖流式阶段，
结果标记 `profileOnly`，须与普通计时样本分开。

可选 `WUU_SWITCH_SIDEBAR_THREADS=1500`（额外 30 个项目）或 `5000`（额外 50 个项目）
加入仅含元数据的侧栏历史，覆盖置顶、归档、草稿和依赖 cwd 的旧式会话。
它不模拟真实运行中的进程，不能与 `WUU_SWITCH_CHECK_BUDGET=1` 混用。

基线与候选使用相同最终测试脚本、机器、窗口、依赖和数据量，通过
`WUU_SWITCH_MAIN` 和 `WUU_DESKTOP_CORE` 选择各自匹配的完整构建。至少交错
运行三组，保留原始数据、日志和构建哈希，分开首次打开、重复切换及采样运行。
预热样本应单独保留，不并入测量结果。
无图形 Linux 可用 `--no-sandbox --ozone-platform=headless`；两帧仅表示绘制
机会，不证明物理显示或 120 Hz。墙钟耗时仅供诊断，不作为 CI 阈值。

### 仅消息流的导航切换展示

在 session-switch 测试中设置 `WUU_SWITCH_PRESENTATION=1`、`WUU_SWITCH_STABLE_PRESENTATION=1`、
`WUU_SWITCH_TURNS=12` 和 `WUU_SWITCH_ROUNDS=1`，运行独立的产品回归流程。
它通过真实侧栏和输入框的原生输入，检查普通会话、分屏、新草稿，以及从浏览器新页面
经可见的「会话」导航入口切换工作区，并覆盖普通动效和减少动态效果设置。
工作区选择器流程还验证多行未发送草稿及较高输入区的保留，返回原工作区时其原草稿也仍在。
窗口保持 1380×860，
不会为通过截图预算而缩小；CI 分别以 1× 和 2× 设备缩放运行，之后独立检查
820px 深色窄窗口与保存的 20px 界面字号。

门禁逐帧检查外壳动画、输入区和状态区被覆盖、旧画面侵入新界面的可交互区域，
以及普通切换意外进入全窗口恢复视图。每次切换后验证输入框接收原生输入，
并注入截图停滞，检查有界动作调度及迟到结果不会重复执行导航。
稳定模式是默认值和 CI/npm 门禁：仅允许一次消息动作截图，不得出现全窗口位图或
恢复视图；同 surface 的普通业务换代必须保留 shell、侧栏、输入框、底栏及工具栏 DOM。
分屏和浏览器路由可以有意替换输入框结构。`WUU_SWITCH_STABLE_PRESENTATION=0`
只用于旧构建基线对比，严格要求旧版的第二次退役截图，不作为当前产品门禁。
证据包括 `presentation-results.json`、合成器逐帧 PNG、最终截图和日志。
这些是隔离测试中的 Chromium 合成器观测，不代表物理屏幕呈现证明。
截图只保留像素，不保留退役业务服务。选择新契约的 UI 注册和 DOM 跨业务换代
保留，但动作获得新的权限作用域；旧模块与有意的代码或 surface 替换仍使用有界截图和恢复。

工作区业务交接会先同步停止旧 controller、撤销真实 workbench 回调，再激活后继。
已捕获原生 PTY ID 的回收可在交接后完成：renderer 文档保留这些任务，报告失败，并在
原生退出时等候完成；`flushCleanup()` 仍是完整的显式 drain。Web 资源的 destination
ID 可能跨 controller 复用，因此其清理仍会阻塞交接。这不是通用的异步销毁策略，
也不会取消受管理的代理进程。

desktop 的 `session` CI 复用已构建产物运行 `terminal-handoff-e2e.cjs`，覆盖四个隔离
场景：PTY 启动挂起、PTY 停止挂起、Web 所有权屏障，以及旧 PTY 尚未完成时原生退出。
测试使用原生输入和真实 IPC/PTY，验证侧栏节点保留、后继可编辑，并保存产物哈希、事件
记录和截图，不发送推理请求。手动复验时设置 `WUU_HANDOFF_COMMIT`，以
`WUU_DESKTOP_CORE` 选择现有二进制，再用 `WUU_HANDOFF_MODE=start|stop|web|quit`
运行 `npm --prefix desktop run test:e2e:terminal-handoff`。`WUU_HANDOFF_OUTPUT`
指定源码树外的证据目录，默认位于系统临时目录；测试命令不会重新构建产品。

### 新进程启动诊断

可选的 `startup-e2e.cjs` 驱动在创建 Electron 子进程前启动单调时钟。
先用 `WUU_STARTUP_PREPARE_ONLY=1`、指向新目录的 `WUU_STARTUP_PREPARE_DIR`
以及通常的 turn/sidebar 数量准备一次性数据。准备阶段复用切换 fixture，
将所有运行时记录固定为 `permission_mode=standard`，默认选择会话 1，
并写入合成 fixture 标记，不导入桌面应用。每次试验都用同一 seed core
和数量单独准备新 fixture；不要传入真实 WUU home 或复用 Electron profile。

```bash
# 依赖、生产包和内置 helper 必须已构建。
WUU_STARTUP_PREPARE_ONLY=1 WUU_STARTUP_PREPARE_DIR="$PWD/.tmp/startup-a" \
  WUU_SWITCH_TURNS=3000 WUU_SWITCH_SIDEBAR_THREADS=1500 \
  WUU_DESKTOP_CORE="$SEED_CORE" desktop/node_modules/.bin/electron \
  --no-sandbox --ozone-platform=headless desktop/scripts/session-switch-e2e.cjs
WUU_SWITCH_MAIN="$MAIN_BUNDLE" WUU_DESKTOP_CORE="$TEST_CORE" \
  WUU_SWITCH_BUILD_COMMIT="$UI_COMMIT" WUU_SWITCH_CORE_BUILD_COMMIT="$CORE_COMMIT" \
  node desktop/scripts/startup-e2e.cjs .tmp/startup-a .tmp/startup-a-results
```

测量进程默认启用正常的内置扩展。使用保留构建时，提供已核验的 helper
路径和 source root，并保留 helper 清单；结果记录 core 实际环境、初始化
扩展清单及显式 helper 文件哈希。安全模式是单独标记的对照。这是已配置的
返回用户 fixture，不是全新安装的 onboarding 测量，也不使用真实凭据、
账号或推理服务。

Linux 驱动在创建窗口前配置 1440×1000 的无头显示器。产品自行决定初始
窗口尺寸；harness 不会在导航后调整大小或手动显示窗口。零 viewport
按无效测试环境失败。结果保留显示器、工作区、缩放、可见性及合成状态。
终点要求目标历史的最后标记已出现、原生可信输入进入可见可编辑的 composer，
并且输入值和可用的 Send 按钮持续两个动画帧。不据此声称物理呈现或 OS 冷启动。

`startup-results.json` 区分父进程 spawn、窗口/导航、前后台 core 请求、
main IPC、历史 DOM 及输入就绪。core 响应与 main IPC 耗时重叠，不能相加。
同步偏好 IPC 只覆盖 main handler，不含 renderer 往返。回溯读取的
PaintTiming 保留 renderer 导航时钟；CDP 计数从 debugger 连接后开始，
更早的解析/执行和首次 React commit 不在覆盖范围。子进程枚举失败时
helper CPU/IO 不可用。不要混合新进程、普通切换、流式、profile 或旧诊断
harness 数据。隔离 core 优化时使用完全相同的 UI，保留全部重复样本，
并以最终 main 修订作为优化基线。

### 桌面图表渲染

桌面及共享 Web renderer 使用 [Pele](https://github.com/obsidianmd/pele) 渲染
`mermaid` 代码块。原生 iOS/Android 和文档站仍使用 Mermaid.js。原生图表打包脚本
仍依赖桌面的 Mermaid 包，因此需保留该依赖；修改桌面锁文件后，运行
`node clients/native/shared-ui/build-mermaid.mjs` 刷新记录的哈希。

Pele 使用自己的布局和 Wuu 的 CSS 主题变量。Mermaid 的 `themeVariables`、任意
HTML 标签及外部 Mermaid 插件与原渲染器并不等价。图表源码中的链接和图片已禁用。
保留源码指定的流程方向，图表适配现有预览区域，支持点击放大和导出独立 SVG。

执行 `npm --prefix desktop run build` 后，运行
`cd desktop && npx electron dev/pele/verify.cjs` 验证桌面图表。它在深浅主题、
15/20px 字号及宽窄窗口下加载实际 Markdown 组件，检查流式输出、错误恢复和导出
颜色，再用合成会话打开生产版桌面 renderer。JSON 报告、截图和导出的 SVG 保存到
`desktop/out/pele-acceptance/`。

同一次运行会在同一个 Electron 页面内比较 Pele 与 Mermaid.js：每份源码预热三次、
测量十次，并交替执行引擎。耗时包含生成 SVG、插入 DOM 和强制布局，不包含模块加载、
屏幕绘制或模型延迟。另以相同构建参数比较独立引擎的压缩包体和 gzip 大小；这些数字
不代表整个应用安装包的大小。

## 原生手机与远程服务

当前手机实现位于 [`clients/native`](../../../clients/native/README.md)，iOS 使用 SwiftUI，Android 使用 Jetpack Compose。专用验证命令为：

```bash
bash clients/native/verify.sh all
```

可用 `ios` 或 `android` 选择单个平台。脚本启动隔离的 PostgreSQL 测试环境，构建测试宿主，并运行平台测试和构建。PostgreSQL、Xcode、Java 和 Android SDK 要求见原生 README。通过这些检查不代表完成真机或发布验收。

iOS 构建打包已提交的小球与过程摘要资源快照，不要求快照与最新桌面源码一致。采用桌面表现层变化属于主动的 iOS 更新；生成、校验和视觉验收步骤见[共享渲染器说明（英文）](../../../clients/native/shared-ui/README.md)。

旧的 `clients/mobile`、`clients/mobile-web`、`clients/mobile-app` 手机实现已停止开发。部分代码仍参与共享 Web 构建和仓库检查，通过这些检查不能证明原生 App 已通过验证。账号和 relay 部署与本地桌面设置分开，见[远程访问](../automation/remote.md)。

## CI 覆盖范围

iOS 的核心集成、模拟器构建和设备构建在三个独立任务中运行，分别上传证据。CI 通过 `bash clients/native/verify.sh ios-core` 运行真实服务器集成；独立使用的 `ios` 和 `all` 模式仍包含模拟器构建。一组失败不会取消另外两组。

[Native mobile](../../../.github/workflows/native-mobile.yml) 在修改 iOS 客户端、共享原生测试环境、远程协议或 Go 依赖的拉取请求与 `main` 推送上，运行 iOS 核心集成和未签名模拟器／真机目标构建。手动 `workflow_dispatch` 还会运行原有 Android 集成、Release 构建和 lint。这些检查不覆盖真机签名、商店分发或实体手机交互。

[主 CI 工作流](../../../.github/workflows/ci.yml)按完整 PR 差异，或 `main` 推送中从 `github.event.before` 到推送 SHA 的差异选择任务，包含删除文件和重命名前后的路径。推送的基准提交缺失、全零、不可用或不是目标提交的祖先时，执行完整覆盖。仓库契约与元数据检查必须在共享构建前通过；选中非单元 Desktop 套件时，依赖安装与这些检查在同一 runner 上并行，所有分支均等待结束，任一失败仍会阻止构建。该 runner 随后生成校验源码提交和文件哈希的只读 renderer/core 构建产物，避免独立构建任务再次排队。纯文档或仅单元测试改动不安装构建依赖。纯文档或原生手机改动跳过主 CI 的产品测试套件；原生手机仍由独立工作流验证。

Renderer 改动运行 Desktop 和 Clients，因为 Web 客户端直接引用 renderer 源码。其他桌面改动运行 Desktop、Clients 和原生系统检查。共享协议、客户端 core、Go、插件及 SDK、上述限定目录之外的依赖锁文件、构建脚本及未知路径保守地运行全部套件。prompts 或插件中的运行时 Markdown 不属于豁免项。Go CI 提供 PostgreSQL，覆盖数据库相关行为。

Go 验证拆分为静态及跨平台检查、其他 Go 包、插件验收，以及三个 appserver 测试分片。每片通过 `go test -list` 枚举已编译包中的全部顶层测试、示例及 fuzz 种子测试，按名称分配，再用 `-count=1` 实际执行；清单随运行上传。可通过 `node .github/scripts/go-test-shard.mjs ./internal/appserver 0 3` 复现一个分片；编号从零开始。CI 合约测试验证分配完整且能传递失败。

其他 Go 包验证保留 Makefile 中的包发现与测试调用，仅增加 JSON 报告以记录逐测试耗时。`go-package-timings` 产物保留原始 stdout／stderr、结构化事件和汇总；缓存结果标记为重放，不当作本次实测。测试和构建失败仍会使该任务失败。

公开 provider 验收分为独立的 controller、authority 和 cooperation 三组。每组构建被测版本，保留原有边界断言及证据，并检查自己的报告。所有 Go 矩阵组使用 `fail-fast: false`，汇总结果仍进入 `Go check`。拆分会增加 runner 需求，因此判断总耗时改善时必须同时检查排队与执行时间。

Windows PR 打包显式启用 CI 验证模式，归档使用快速 level-1 压缩，并关闭安装器外层重复压缩。NSIS 内部差分更新归档也使用快速压缩，但格式与更新设置不变。安装包和 ZIP 格式、文件内容、原生模块重建、打包后 PTY／运行时验证与证据不变。产物仅用于验证，不作为正式发布；其体积和压缩性能不能代表正式发行包。main／标签推送和手动运行继续使用原有发布压缩默认值。

Linux 拉取请求打包将 xz 压缩限制为四个线程，保留现有压缩级别、归档格式、文件内容和包验证。仅打包子进程接收此验证设置；其他事件保留继承的默认配置。压缩后的字节和大小可能与发布产物不同。阶段时间戳分别记录前置构建、打包和验证，避免将整个打包步骤的耗时都归因于压缩。

Desktop 验证拆为八个独立 Linux 任务并行运行：两个单元测试分片，包含类型检查与 renderer 恢复；文件与回复选择；会话语料回放；图片、流式输出与缩放布局；会话与 core 交互；会话生命周期；外壳、引导与设置。单元分片在选择完成后直接启动，不等待其不使用的构建产物。非单元组校验并复用同次运行的构建产物；各条验收旅程保留独立 Electron 配置、Xvfb 显示器和证据上传。session 与 shell 组各以三个隔离 worker 有界并发运行，保留全部十一条 session 和十二条 shell 旅程。lifecycle 组保留全部六条旅程，拆为三个隔离通道：presentation 独立运行；switch 后接 archive；request lifecycle 后接 footer 和 terminal handoff。所有 worker（包括失败的 worker）结束后才上传证据。layout 组保留两个批次以限制动画连续性检查的资源争用：独立界面／图片检查与缩放并行，完成后再并行运行流式输出和图片布局；保留独立显示器和原有旅程时限。文件选择 CI 用两个隔离进程运行原有四种视觉变体，并汇总校验恰好 24 个不重复用例；只上传明确声明的平铺 PNG／JSON／日志证据，不上传子进程配置目录。Annotation 验收保留不分片的四变体命令。语料回放将全部十二个样例均衡分配给三个隔离 worker，等待全部结果后仍执行独立的 sample-02 纯文本回放，即使某个 worker 失败也不省略。稳定 Desktop 门禁要求所有选中的单元和 E2E 分组成功。一组失败不会取消其他组。`Desktop check` 保留为稳定汇总门禁，任何已选组失败或取消都会阻止通过。

仅修改[分组映射](../../../.github/scripts/desktop-ci-suites.json)中独立 E2E 入口时，CI 运行所属组的并集，不触发无关 Clients/native 检查。共享 helper、preload、fixture、产品代码、样式、依赖、CI 配置和未知路径仍保守回退全部组，避免根据组件文件名猜测完整依赖关系。原有测试命令、断言、场景矩阵和证据上传均保留；手动运行执行全部组。扩展映射前应确认入口不是共享 helper。使用 `node --test .github/scripts/select-ci.test.mjs` 通过临时 Git 改动验证范围选择，包括删除文件和混合范围。

PR 仅修改已有 renderer TypeScript/TSX 模块（可同时修改文档）时，单元测试按解析出的 import/export 依赖选择测试，覆盖重导出、静态动态导入、实际 Vite 别名和 setup 文件依赖；测试清单由 Vitest 提供。包含计算式加载、文件读取或进程执行、解析失败、无法解析的本地导入的测试保守保留。找不到受影响消费者时回退完整单元测试。选择证据上传为 `unit-dependency-selection`；测试执行失败不会通过重跑来掩盖。

样式、资源、测试环境、运行时插件模块、新增／删除／重命名、依赖、配置和混合范围保持全量单元覆盖。类型检查、开发启动器检查、串行 Git 服务测试及原有 E2E 组均保留。现有 E2E 加载完整 App，共享其依赖闭包，不能因为某测试没有打开某页面就按静态依赖排除该组。安装桌面依赖后，使用 `node --test desktop/scripts/ci-unit-dependencies.test.mjs` 验证依赖选择契约。

桌面 CI 在并行单元测试前串行安装 Electron 二进制，避免并发解压同一目录。macOS 和 Windows 在相关 PR 和 main 推送上保留平台专属测试；macOS 在原生资源或打包输入变化时还验证打包。

`main` 推送与 PR 按相同差异规则运行 Go 验证／竞态／契约、Desktop 单元／E2E、Clients 和原生平台验证，每次推送还运行 Repository check。保留原有 main 专属 macOS／Windows 打包，以及 Linux 打包、沙箱和启动门禁。手动 `workflow_dispatch` 执行全部检查和三平台打包。自定义 Go 竞态、Swift 和 Windows 原生模块缓存仅在 PR 中恢复；只有成功的 main 推送在精确键未命中时才保存。

`Go check` 仅在路径选择明确排除 Go 时接受 Go 任务跳过。`CI check` 要求路径选择成功、所有选中任务成功；意外跳过、失败或取消都会导致汇总失败。这些汇总不修改仓库保护规则。

[文档工作流](../../../.github/workflows/docs.yml)在文档、站点、landing 或相关构建文件变化时检查政策并构建站点。拉取请求只构建，不部署；`main` 构建会部署到 GitHub Pages。产品发行标签使用独立工作流，不发布独立 CLI 压缩包。

## 代码边界

`cmd/wuu` 和 `internal` 包含 CLI 与 Go 核心；`desktop` 负责 Electron main/preload、renderer UI、IPC 和打包。`packages/protocol` 保存共享客户端协议类型，`clients/core` 实现无 UI 的远程行为。官方 TypeScript 插件 SDK 位于 `packages/plugin-sdk`，内置实现位于 `plugins`。`internal/sdk` 是 Go 宿主的内部应用嵌入接口，不是插件编写 API。其他语言的运行时也可实现相同的、与语言无关的 JSONL 进程契约。

Electron API 应留在桌面外壳。新外壳应通过[协议（英文）](../../en/integrations/app-server-protocol.md)与 `wuu app-server` 通信，不应依赖桌面内部实现或另建一套核心。行为变化时同步更新公开文档的中英文版本，放置和检查规则见[文档维护（英文）](../../../docs/README.md)。


## 原生历史协议端到端验证

先运行 `make build-go` 构建 CLI，再运行
`go build -o bin/fakecodex ./internal/codexengine/testdata/fakecodex` 构建本地协议
替身，最后运行 `node scripts/native-history-e2e.mjs`。脚本启动真实 Wuu 与
fake Codex 子进程，并使用临时存储，不使用供应商凭据或真实推理。
覆盖原生分支、编辑截止点、事务失败、不支持的响应、旧记录标识、父子隔离
与重启恢复。结果和原始协议日志保存在 `.tmp/e2e/native-history/`，可通过
`WUU_HISTORY_E2E_OUTPUT` 更改目录。这验证应用服务器协议，不代表桌面渲染
或真实供应商 CLI 已通过验收。

### 下一句建议验收

`make test-plugins` 包含 next-message 已交付 JSONL 运行时和桌面 provider 生命周期契约。先运行 `make build-go`，再运行 `node scripts/next-message-model-e2e.mjs`，可验证真实插件 → Go 模型服务 → HTTP 传输链路。它仅使用本机回环合成提供商，检查 token、输入、取消和用量记录，证据保存到 `.tmp/e2e/next-message-model/`，可用 `WUU_NEXT_MESSAGE_E2E_OUTPUT` 覆盖。

构建桌面后运行 `cd desktop && electron scripts/next-message-e2e.cjs`，可用生产 App 和插件、合成轮次、模拟模型回复检查按键、工作区路由、设置，以及亮暗主题、宽窄窗口、默认和大字号；保存截图和实际捕获的录制帧。Linux 需要 Xvfb 等图形显示服务；仅在需要的可丢弃测试环境中使用 `--no-sandbox`。`WUU_NEXT_MESSAGE_E2E_OUTPUT` 可指定证据目录。这些检查不评估真实模型建议质量和提供商费用。
### 真实会话样本验收

运行 `npm --prefix desktop run test:e2e:conversation-corpus`，构建当前 checkout，
通过现有 UI tour 回放十二份经过脱敏的本机会话片段。macOS 使用当前 checkout 的
Wuu Dev host，复用已有签名身份（默认 `Wuu Dev Signing`，也可设置
`WUU_DEV_SIGN_ID`）。若没有可用身份，可设 `WUU_DEV_SIGN_ID=-` 使用临时签名。
验收流程不会创建签名密钥、导入证书或修改钥匙串信任。Linux 需要图形会话或 `xvfb-run --auto-servernum`；CI 传入
`-- --no-sandbox`。`npm --prefix desktop run test:corpus` 检查样本包的共享边界。

样本包位于 `desktop/scripts/fixtures/conversation-corpus/corpus.json`。
保留原话、Markdown、空白、回复顺序和工具调用数量，只针对身份名称、私有服务、
凭据片段、路径和历史定位信息做一致替换。包内不含原始会话 ID、服务配置、隐藏推理、
工具参数与结果、附件。回放中的工具只读取隔离环境内的合成文件。
模型标签来自原始记录；所有回放使用同一个本地脚本服务，因此不验证厂商协议或当前模型行为。

运行器在目标回复输出到一半、完整输出和最终回答完成前暂停，采集明暗主题、
15px 宽窗口和 20px 窄窗口，再采集完成态并重新载入应用，验证持久化历史。
原始数据没有逐字时间记录，分块和节奏明确标记为模拟。
每个检查点通过协议条目 ID 和完整源文本定位当前回复步骤，再滚动目标文字到可见区域，
检查裁剪后的实际几何位置。只有包含工具调用的样本才展开过程历史。
页面横向溢出、内容缺失或不可见、历史缺失、渲染器错误会使运行失败；截图和布局数据用于人工视觉复核，
不代表自动审美评分。

每次运行把截图和 `corpus-report.json` 写到 `artifacts/conversation-corpus/` 下。
`WUU_TOUR_OUTPUT` 指定输出目录；`WUU_TOUR_MATRIX` 可覆盖外观组合，例如
`light:15:1280,dark:20:720`。`WUU_TOUR_ONLY=sample-04` 可单独复现一份样本，
报告会记录所选 ID。`WUU_CORPUS_TEXT_ONLY=1` 只将所选样本的最终回答作为单步、
无工具的对话回放，报告明确标记为 `final-answer-only`，不视作原始回复序列。
CI 额外使用 sample-02 运行此回归，两次运行一起上传为 `conversation-corpus-evidence`。`WUU_CORPUS_SKIP_BUILD=1` 复用已有构建，
`WUU_TOUR_CORE` 指定核心二进制；仅在确认它们对应待验收 checkout 时使用。

新增样本时，先在本地阅读完整片段，一致替换敏感内容，并比较 Markdown 结构、换行数量和
长度变化。原始数据和替换映射保存在公开仓库之外。校验器会拒绝额外字段、常见密钥和
非示例 HTTP 地址，但不能证明任意正文已经脱敏，每份新样本仍须人工复核。
样本中的技术结论属于历史会话内容，不应作为当前产品文档。运行无需真实账号或模型密钥。

### Linux Computer Use 开发

Linux 开发启动器会构建 X11 Computer Use 辅助程序，并默认启用对应内置扩展。
设置 `WUU_ENABLE_CUA_LINUX=0` 可退出。只构建辅助程序可运行
`npm --prefix desktop run build:cua-linux`；该命令使用 Go 工具链，并将 XGB
许可证复制到包内声明目录。运行环境须为支持 XTEST 和 XComposite 的 X11 会话，
暂不支持原生 Wayland 控制。这不会改变当前正式发布的安装包平台范围。

### Linux Computer Use 验收

先用 `go build -ldflags "-X github.com/blueberrycongee/wuu/internal/version.Version=v$(cat VERSION)" -o desktop/build/bin/wuu-core ./cmd/wuu` 构建核心，运行
`npm --prefix desktop run build:cua-linux` 构建辅助程序，再用
`cd desktop && npx electron-vite build` 构建桌面端。回到仓库根目录，在隔离的
X11 会话中运行 `node desktop/scripts/linux-cua-e2e.cjs`；需要 XComposite、
XTEST、窗口管理器、合成器和 FFmpeg。Linux 验收工作流提供 Xvfb、Openbox 和
xcompmgr。用例使用生产辅助程序执行输入、捕获指定窗口，并使用生产 PiP 工厂；
活动直接传入观察协调器。

同一次运行会采样动态预览 30 秒、2560×1600 大窗口 15 秒、隐藏预览后的空闲状态
8 秒，以及恢复采集后 10 秒。原生动作包含宿主的精确目标发现调用。
`desktop/out/e2e/linux-cua/performance.json` 保存主进程事件循环延迟、渲染器响应、
视频帧间隔、输入响应时间、各进程 CPU 与 RSS 样本、内存趋势，以及重复释放和恢复
采集轨道的结果。`results.json`、截图和 GIF 保留功能与视觉证据。
`WUU_LINUX_CUA_OUTPUT` 可指定证据目录。

预算用于发现卡顿和资源持续增长回归；CPU 样本只作为测量结果，不作为跨机器基准。
CI 会记录虚拟显示、CPU、Electron 版本和软件渲染环境。

第二个进程使用隔离配置和本地脚本化模型服务，加载生产桌面主进程、preload 和渲染器。
真实输入框通过内置 Linux CUA 插件启动 Go app-server 回合。模型请求边界必须收到
目标 ID、截图图像和新的快照元数据，包括 `after=vision` 的结果；其返回图像还必须
显示测试目标在点击后同步绘制的新状态，而非旧画面。持续动画目标还会单独验证等待
画面稳定的超时上限。真实 Go 活动通知
自动创建 PiP；关闭预览必须释放采集，同时允许两次原生点击继续执行，回合随后完成并
持久化。`full-app.json` 记录这些检查和 10 秒应用响应采样；`full-app-live.png` 与
`full-app-desktop.png` 展示真实应用。全程不使用凭据或真实模型推理。该源码构建验收
不验证安装包、物理 Linux 硬件、真实模型行为，或与 Mac 的性能等价性。


### 中断恢复故障夹具

运行 `go test -race ./internal/appserver ./internal/agent ./internal/providers/... -run 'TestTurnContinue|TestRecoveryFaultMatrix|TestFailedStepKeeps|TestExplicitResume' -count=1 -v`，模拟验证接纳、重启、工具结果和 provider 协议恢复。

安装锁定的 desktop 与 `clients/mobile-web` 依赖后，运行 `node desktop/scripts/continuation-recovery-e2e.mjs`。它通过 Chromium headless 渲染生产 Composer/提示组件，使用合成回调。需要时用 `WUU_HEADLESS_CHROMIUM` 指向已有的无界面 Chromium 可执行文件；脚本不会安装浏览器。截图和 `report.json` 写入忽略的 `artifacts/issue-903/ui/`（可用 `WUU_RECOVERY_OUTPUT` 指定目录）。矩阵覆盖浅色 15px/宽窗口、深色 20px/窄窗口的恢复状态及重复点击抑制。这是组件夹具，补充公开 RPC/HTTP Go 测试，不代表原生 Electron、真实模型或实际断网验收。

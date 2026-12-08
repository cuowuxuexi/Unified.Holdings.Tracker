# UHT 桌面看板（desktop.html）架构与排障

> input：`frontend/public/desktop.html`、`apps/backend/src/routes/preferences.ts`、本机 Lively / Coodesker / Seelen 配置、`D:\cxks\工具\改便签.ps1`
> output：改看板前必须知道的组成、职责、接口、部署和已知坑
> position：桌面看板的唯一说明；改代码或改本机壁纸配置前先读这里

## 1. 一句话

笔记本内屏的动态壁纸是一张网页：Lively 用 WebView2 打开 guonei 上的 `http://100.88.115.43:8080/desktop.html`，页面从同源 `/api` 取持仓、行情和偏好。页面是独立静态文件，不进 React 构建。

```
本机（Windows）                                    guonei（Docker，/opt/stacks/uht）
┌──────────────────────────────┐   Tailscale    ┌───────────────────────────────┐
│ Lively.exe                   │ ─────────────▶ │ tracker-nginx :8080           │
│  └ Lively.Player.WebView2    │  GET 页面/静态  │  /            静态文件         │
│     └ desktop.html（壁纸层） │ ◀───────────── │  /api/ → backend:3001/api/    │
│ 改便签.ps1（普通窗口，能打字）│ ─GET/PUT──────▶ │ tracker-backend（Express）    │
└──────────────────────────────┘                │  SQLite 表 "AppPreference"    │
                                                 └───────────────────────────────┘
```

## 2. 各部分职责

| 部分                                  | 在哪                                                                                                                   | 负责                                                                                                | 不负责                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Lively Wallpaper 2.2.1                | 本机 `C:\Program Files\Lively Wallpaper`；配置 `%LOCALAPPDATA%\Lively Wallpaper\Settings.json`、`WallpaperLayout.json` | 把网页挂到桌面图标后面的 WorkerW 层；决定挂在哪块屏；把鼠标点击转发给网页                           | 键盘输入（`InputForward=1` 只转发鼠标）；页面内容 |
| 壁纸条目「投资组合」                  | `Lively Wallpaper\Library\wallpapers\invest-portfolio\LivelyInfo.json`                                                 | 只记录 URL `http://100.88.115.43:8080/desktop.html`                                                 | 无代码，改页面不用动它                            |
| `desktop.html`                        | 源码 `frontend/public/desktop.html`；现网在 `uht-nginx:live` 镜像的 `/usr/share/nginx/html/`                           | 画背景、看板、便签；轮询数据；双击切换显示/隐藏面板                                                 | 存任何数据（偏好都存后端）                        |
| `bg-beiming.jpg`                      | 只在镜像里（不入库）                                                                                                   | 「北冥有鱼」背景图                                                                                  |                                                   |
| tracker-nginx                         | guonei 容器，端口 8080                                                                                                 | 静态文件 + `/api/` 反代；Tailscale/本机免密，公网需 Basic Auth                                      |                                                   |
| tracker-backend                       | guonei 容器                                                                                                            | `/api/*` 接口；偏好存 SQLite `"AppPreference"` 表（key/value JSON）                                 |                                                   |
| `改便签.ps1` + 桌面快捷方式「改便签」 | `D:\cxks\工具\改便签.ps1`；`%USERPROFILE%\Desktop\改便签.lnk`                                                          | 弹出普通窗口输入便签（中文输入法可用），整份读回桌面偏好、只换 `note` 后写回                        | 页面显示（页面自己每 5 秒同步）                   |
| Coodesker                             | `%APPDATA%\Coodesker`                                                                                                  | 桌面图标盒子；自带「双击桌面隐藏图标」，注册表 `HKCU\Software\Coodesker\config\dclick`（现为 0=关） | 看板                                              |
| Seelen UI                             | 本机                                                                                                                   | 主屏（外接 4K）的壁纸                                                                               | 笔记本内屏                                        |

### 屏幕分工（约定）

| 屏              | Windows 名     | 物理分辨率            | 壁纸                      |
| --------------- | -------------- | --------------------- | ------------------------- |
| 外接 4K（主屏） | `\\.\DISPLAY5` | 3840×2160，200%       | Seelen 壁纸，**不放看板** |
| 笔记本内屏 BOE  | `\\.\DISPLAY1` | 2560×1600，在主屏左侧 | Lively「投资组合」看板    |

显示器编号可能因为插拔或 GameViewer 虚拟显示器变化；以 Lively 日志里的 `Sending wallpaper(Screen): \\.\DISPLAYn | {…Width=…}` 为准核对。

## 3. 后端接口（看板用到的）

全部同源 `/api`，经 nginx 反代到 backend。

| 接口                                                  | 用途                              | 页面里谁调                                    | 频率                    |
| ----------------------------------------------------- | --------------------------------- | --------------------------------------------- | ----------------------- |
| `GET /api/portfolio`                                  | 按名字「2026投资组合」找组合 id   | `init()`                                      | 启动一次                |
| `GET /api/portfolio/:id/stats`                        | 净资产、今日盈亏、持仓            | `fast()`                                      | 30 秒                   |
| `GET /api/market/quote?codes=…`                       | 大盘卡片行情                      | `fast()`                                      | 30 秒                   |
| `GET /api/market/intraday?code=…`                     | 点选标的后的当日分时              | `loadIntraday()`                              | 30 秒（有选中时）       |
| `GET /api/portfolio/:id/history-context?year=`        | 今年收益曲线                      | `slow()`                                      | 1 小时                  |
| `GET /api/market/kline?code=&period=daily&startDate=` | 卡片迷你走势                      | `slow()`                                      | 1 小时                  |
| `GET /api/market/ipo`                                 | A 股打新日历（东财，15 分钟缓存） | `init()`、`slow()`、`fast()` 跨日             | 启动 + 1 小时 / 跨午夜  |
| `GET /api/preferences/watchlist`                      | 大盘栏目名单（与主站共用）        | `init()`、`slow()`                            | 1 小时                  |
| `GET /api/preferences/quotes`                         | 顶栏语录                          | `slow()`                                      | 1 小时；每 5 分钟换一条 |
| `GET /api/preferences/desktop`                        | 看板偏好                          | `loadPrefs()`（在 `fast()` 里）、`pollNote()` | 30 秒；便签 5 秒        |
| `PUT /api/preferences/desktop`                        | 存看板偏好（整份覆盖）            | `savePrefs()` 防抖 300ms；`改便签.ps1`        | 用户操作时              |

`/api/preferences/desktop` 的结构（`parseDesktopPayload` 校验，未知字段会被丢掉）：

| 字段            | 类型                             | 说明                                             |
| --------------- | -------------------------------- | ------------------------------------------------ |
| `hideAmounts`   | boolean，必填                    | 「隐藏金额」                                     |
| `holdingsOrder` | string[]，必填                   | 持仓拖动后的顺序                                 |
| `marketOrder`   | string[]，必填                   | 大盘卡片顺序                                     |
| `background`    | string，可选，默认 `mountain`    | 背景主题 id（`beiming` 等，定义在页面 `THEMES`） |
| `note`          | string，可选，≤200 字，默认 `''` | 便签内容                                         |

PUT 是整份覆盖：新增字段时必须同时改后端校验和页面的 `state.prefs` / `loadPrefs()`，否则旧端会把新字段写丢。

## 4. 页面内部逻辑（desktop.html）

### 图层

| 元素             | 作用                                                                                         | 双击隐藏时                     |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------------ |
| `#bg`（canvas）  | 背景主题，按屏幕大小重画                                                                     | 保留                           |
| `#canvas`        | 看板本体：顶栏（标题/隐藏金额/换背景/语录/时钟）、总览、收益曲线、持仓、大盘卡片、换背景面板 | `body.bare` 时透明且不接收点击 |
| `#pin` > `#note` | 便签虚线框，屏幕最下方、大盘卡片下面居中                                                     | 保留；不接收点击               |

`#canvas` 和 `#pin` 都是固定 1440×900 的画布，`fit()` 按 `min(宽/1440, 高/900)` 等比缩放；左侧 250px 留给桌面图标，底部 104px 留给任务栏。

### 定时器

| 函数         | 周期   | 内容                                                                     |
| ------------ | ------ | ------------------------------------------------------------------------ |
| `tick()`     | 1 秒   | 时钟；到 5 分钟时间槽换语录                                              |
| `fast()`     | 30 秒  | stats + 行情 + `loadPrefs()`（本地有未发出的修改或正在拖动时跳过）+ 分时 |
| `slow()`     | 1 小时 | 栏目名单、语录、收益曲线、迷你走势                                       |
| `pollNote()` | 5 秒   | 只同步便签                                                               |

### 交互

| 操作                  | 处理                                                                              |
| --------------------- | --------------------------------------------------------------------------------- |
| 双击空白处            | 切换 `body.bare`（只看壁纸）。状态不存偏好，刷新后恢复为显示                      |
| 拖动持仓行 / 大盘卡片 | 改顺序，松手后 `savePrefs()`                                                      |
| 单击持仓行 / 卡片     | 曲线区临时切到该标的当日分时，关闭后回到原标签                                    |
| 切换右上卡片标签      | 默认「打新日历」，可切换「今年收益」；右上可切换「含北交 / 仅沪深」，状态不存偏好 |
| 隐藏金额、换背景      | 改偏好并保存                                                                      |
| 便签                  | 只显示；编辑走「改便签」快捷方式                                                  |

### 双击判定（最容易出错的地方）

Lively 只在桌面（Progman）是前台窗口时才完整转发点击；别的窗口有焦点时，第一次按下被吞掉，页面只收到一个孤立的 `pointerup` 加一次完整点击，**原生 `dblclick` 不触发**。因此现网代码两路并用：

1. 「500ms 内两次 `pointerup`」判定（覆盖前台不是桌面的情况）；
2. 原生 `dblclick`（覆盖普通情况）；
3. 600ms 内只切换一次，防止两路同时命中或重复转发造成「切了又切回」。

点在面板（`.panel`、`.eye`）上不触发；隐藏状态下点哪里都算。时间统一用 `performance.now()`。

## 5. 改动与部署流程

1. 改 `frontend/public/desktop.html`（和/或 `apps/backend/src/...`）。
2. 本地验证：后端 `npx jest src/routes/__tests__/preferences.desktop.test.ts`（在 `apps/backend`）；页面用只读预览（静态托管 `frontend/public`，GET `/api` 透传现网，PUT 只存内存，**不写现网**）在浏览器里看。
3. 后端有改动时：`npm run build:backend`，取 `apps/backend/dist/server-bundle.js`。
4. 上传到 guonei `/root/uht-release/uht-release-<日期>-<名>/`，写 `NOTES`。薄层 Dockerfile：
   - `Dockerfile.nginx`：`FROM uht-nginx:pre-<名>` + `COPY desktop.html /usr/share/nginx/html/`
   - `Dockerfile.backend`：`FROM uht-backend:pre-<名>` + `COPY server-bundle.js /app/dist/server-bundle.js`
5. 先把当前 `live` 打成回滚 tag：`docker tag uht-nginx:live uht-nginx:pre-<名>`（后端同理），再 `docker build -t uht-nginx:live`，然后在 `/opt/stacks/uht` 执行 `docker compose up -d [nginx]`。
6. 验证：`curl http://100.88.115.43:8080/api/health`；`curl …/desktop.html | grep <新代码特征>`。
7. 回滚：`docker tag uht-nginx:pre-<名> uht-nginx:live` → `docker compose up -d nginx`。
8. 在 cxks `服务器/国内服务器/README.md` 的 `/root/uht-release/` 行登记。

**部署后壁纸不会自动刷新**：Lively 里已打开的页面还是旧版本，必须重新加载壁纸。重新加载的方式见下节。

## 6. 本机 Lively：怎么操作才不出事

- **挂到哪块屏，用命令行指定，不靠界面**：界面里选屏不一定被记住（2026-11-07 实测：界面选了笔记本屏，`Settings.json` 的 `SelectedDisplay` 仍是 `DISPLAY5`，壁纸照样挂到外接屏）。Lively 的屏幕编号：1=笔记本屏，2=外接屏（以日志的 `Sending wallpaper(Screen)` 核对）。

```powershell
$lv = 'C:\Program Files\Lively Wallpaper\Lively.exe'
& $lv setwp --file "$env:LOCALAPPDATA\Lively Wallpaper\Library\wallpapers\invest-portfolio" --monitor 1   # 挂到笔记本屏，也用于重载页面
& $lv closewp --monitor 2   # 关掉外接屏上的
```

执行后核对 `WallpaperLayout.json` 里只有 `\\.\DISPLAY1`。

- **重载页面**：再执行一次上面的 `setwp … --monitor 1`；或者用调试端口执行 `location.reload()`（见第 7 节）。**不要结束 Lively 进程再启动**：Lively 启动时按 `WallpaperLayout.json` 恢复，若当时布局里记的是外接屏，看板就会被挂到外接屏，压在 Seelen 和 Coodesker 盒子上面。
- 在 Lively 主界面「设为壁纸」前，先在屏幕选择里选**笔记本屏**；`RememberSelectedScreen=true`，它会记住上次选的屏。
- `InputForward`：1=只鼠标（现状），2=鼠标+键盘。壁纸层拿不到键盘焦点，中文输入法实际不可用，所以便签不在页面里编辑。
- 设置文件里的 `WebDebugPort` 对 WebView2 播放器无效。

## 7. 排障工具

在壁纸里看真实事件，不靠猜：

1. 让 Lively 带调试端口启动（只对本次运行有效）：在 PowerShell 里设 `$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9333'` 后启动 `Lively.exe`。**这会重启 Lively，先确认布局只含笔记本屏。**
2. `http://127.0.0.1:9333/json` 拿到页面的 `webSocketDebuggerUrl`，用 CDP `Runtime.evaluate` 执行脚本：查 `document.body.className`、`state`，或挂事件记录：

```js
window.__log = [];
['pointerdown', 'pointerup', 'click', 'dblclick'].forEach((t) =>
  document.addEventListener(
    t,
    (e) =>
      __log.push([
        t,
        e.target.id || e.target.tagName,
        Math.round(performance.now()),
        document.body.className,
      ]),
    true
  )
);
```

3. 让用户在笔记本屏空白处双击，再读 `__log`，看实际收到了哪些事件。
4. 不要用合成点击点持仓行或卡片：丢失的 `pointerup` 会让拖拽悬空，之后鼠标移动会改顺序并写回服务器偏好。

Lively 日志：`%LOCALAPPDATA%\Lively Wallpaper\logs\*.txt`，看 `Sending wallpaper(Screen)`（挂到哪块屏）和 `Process exited`（壁纸被关）。

## 8. 2026-11-07 事故复盘

| 时间         | 发生了什么                                                                                       | 原因                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 16:19        | 部署便签（后端加 `note` + 页面），同时带上了工作区里未提交的「两次 pointerup」双击判定           | 这段判定是同日另一会话查明 Lively 吞点击后写的正确修复，本身没问题                                         |
| 16:24–16:26  | 按指引「在 Lively 里重新加载壁纸」，Lively 关掉了两块屏的壁纸，再设置时只挂到了外接屏 `DISPLAY5` | 指引含糊，没说明要选笔记本屏；从此笔记本屏没有看板                                                         |
| 16:2x        | 反馈「双击没反应」                                                                               | 笔记本屏上已经没有看板，外接屏的看板压在 Seelen/Coodesker 下面，双击测试对象不对。当时误判为双击代码的问题 |
| 16:29        | 改双击为「dblclick 为主 + pointerup 补判 + 600ms 去重」并部署                                    | 基于误判；新逻辑保留了 pointerup 判定，行为上兼容                                                          |
| 16:36、16:38 | 为开调试端口两次结束并重启 Lively                                                                | 重启按布局恢复到外接屏，看板再次压在外接屏桌面上                                                           |
| 16:42        | 用户在 Lively 里撤掉外接屏壁纸，`WallpaperLayout.json` 变为空                                    | 现在两块屏都没有 Lively 看板                                                                               |

结论：**双击逻辑在笔记本屏上还没被真正测过**；今天看到的「双击没反应」都发生在看板不在笔记本屏、或页面还是旧版本的时候。

## 9. 当前状态（2026-12-08 收口）

| 项       | 状态                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 现网页面 | 右上卡片默认显示全部 A 股打新日历（含北交冻资提示，可切换「今年收益」/「分时」及「含北交/仅沪深」）；便签每 5 秒同步；双击 = pointerup 判定 + dblclick + 600ms 去重 |
| 现网后端 | 新增 `GET /api/market/ipo`（东财 `RPTA_APP_IPOAPPLY`，15 分钟缓存 + 失败回退旧缓存 + 北京时间 `today`）；`/api/preferences/desktop` 支持 `note`                     |
| 回滚 tag | `uht-backend:pre-ipo-20261208`、`uht-nginx:pre-ipo-20261208`                                                                                                        |
| 发布目录 | guonei `/root/uht-release/uht-release-20261208-ipo/`                                                                                                                |
| 改便签   | 用户已在笔记本屏实测写入、显示正常                                                                                                                                  |
| Lively   | 用命令行挂在笔记本屏，布局只含 `DISPLAY1`                                                                                                                           |

最后更新：2026-12-08

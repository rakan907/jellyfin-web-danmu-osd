# Jellyfin Web Danmu & OSD Enhancer

适用于 **Jellyfin Web（含 Jellyfin 10.11 / 12.x）** 的前端弹幕与播放器 OSD 增强方案，通过 [Jellyfin JavaScript Injector](https://github.com/n00bcodr/Jellyfin-JavaScript-Injector) 注入运行，无需修改 Jellyfin 服务端二进制文件。

在 [ehehela/jellyfin-inject-danmu](https://github.com/ehehela/jellyfin-inject-danmu) 与 [weizhenye/Danmaku](https://github.com/weizhenye/Danmaku) 基础上深度增强，重点解决原生 Jellyfin Web 播放器的四个核心痛点：

- **弹幕来源透明 & 手动搜索热切换**：顶部状态卡片实时显示当前匹配的剧名、分集、平台徽标与弹幕总条数；支持手动输入剧名搜索（兼容 `danmu_api` / 弹弹play v2 接口）或直接粘贴爱优腾芒哔播放链接拉取弹幕，选集后无刷新热切换并按视频记忆到浏览器本地；即使自动匹配为 0 条也会常驻 OSD 按钮。
- **引擎级真·弹幕防重叠**：直接修补本地托管的 `danmaku@2.0.10` 渲染引擎（`assets/danmaku.min.js`），基于浏览器实测 DOM 像素宽高逐条校验 `runningList` 活跃弹幕，消除原版区间表错位与满屏取模叠字 Bug；并支持 2.5 秒刷屏去重与 OSD 一键开关。
- **OSD 实时字幕字号 & 位置控制（覆盖 SRT/WebVTT + ASS/SSA）**：
  - 解决 Jellyfin 动态注入 `#htmlvideoplayer-cuestyle` 覆盖样式的问题；
  - 将原生 WebVTT `VTTCue` 从按字号行高漂移的 `line = -3` 锁定为百分比居中贴底定位，并修正 DOM 字幕 `margin-bottom: 2.7em` 随字号漂移的问题，放大不偏上、不偏右；
  - 同步支持 `libass-wasm`（ASS/SSA 画布）底部居中锚点缩放与双向位置微调（`-15% ~ +25%`）。
- **完整手柄 & 键盘方向键导航**：适配 Jellyfin `gamepadtokey` 事件（`GamepadDPad*` / `keyCode 37–40, 13, 27`），手柄十字键/摇杆上下移动、左右直接调节滑块与切换选项/标签页，`A` 确认、`B` 关闭。

---

## 目录结构

```text
.
├── inject-danmu-osd.js           # 主注入脚本（填入 JavaScript Injector）
├── assets/
│   └── danmaku.min.js            # 修补了底层零重叠轨道算法的 danmaku@2.0.10
└── css/
    └── elegantfin-smiley-sans.css # 可选：ElegantFin 主题 + 得意黑字幕 Custom CSS 参考
```

---

## 快速安装

### 1. 准备弹幕后端（`danmu_api`）
部署兼容弹弹play v2 接口的在线弹幕服务，例如 [huangxd-/danmu_api](https://github.com/huangxd-/danmu_api)，确保：
- 可通过 HTTPS 访问（若 Jellyfin 自身为 HTTPS 页面），并正确返回 `Access-Control-Allow-Origin`；
- 建议在 `danmu_api` 的 `SOURCE_ORDER` 中按需启用主流源（例如 `douban,360,bilibili,tencent,youku,iqiyi,imgo,renren,dandan,bahamut`）。

### 2. 部署本地零重叠弹幕引擎（推荐）
将本仓库的 `assets/danmaku.min.js` 放到 Jellyfin 的 `jellyfin-web/assets/js/danmaku.min.js` 路径下，使其可通过 `/web/assets/js/danmaku.min.js` 访问（既避免海外 CDN 卡顿，也启用底层零重叠修补）：
- **macOS 原生版**：`/Applications/Jellyfin.app/Contents/Resources/jellyfin-web/assets/js/danmaku.min.js`
- **Linux / Docker 版**：映射到对应 `jellyfin-web/assets/js/danmaku.min.js`

### 3. 安装 JavaScript Injector 并注入主脚本
1. 在 Jellyfin 后台添加插件仓库 `https://raw.githubusercontent.com/n00bcodr/jellyfin-plugins/main/manifest.json`，安装 **JavaScript Injector** 并重启 Jellyfin。
2. 打开 `控制台 → 插件 → JavaScript Injector`，新增一条自定义脚本：
   - 勾选 **Enabled** 与 **Requires Authentication**（推荐仅登录态下发脚本，避免未登录用户看到你的弹幕接口地址）。
   - 将 `inject-danmu-osd.js` 粘贴进去，并修改顶部配置：
     ```js
     // 本地托管的修补版弹幕引擎（若未本地托管，也可改为 CDN 地址，但将失去引擎级零重叠修补）
     const DANMAKU_LIB_URL = '/web/assets/js/danmaku.min.js?v=2';

     // 填入你的 danmu_api 完整地址（含 TOKEN 路径）
     const ONLINE_DANMU_SERVICE_URL = 'https://danmu.example.com/YOUR_TOKEN';

     // 查询顺序：仅在线 ['online']，或优先本地插件再在线 ['local', 'online']
     const DANMAKU_QUERY_ORDER = ['online'];
     ```
3. 保存后强刷浏览器（`Cmd/Ctrl + Shift + R`）即可生效。

### 4. （可选）ElegantFin 主题 + 得意黑字幕
参考 `css/elegantfin-smiley-sans.css`，将内容粘贴到 Jellyfin `控制台 → 品牌（常规） → 自定义 CSS`：
- 主题：[lscambo13/ElegantFin](https://github.com/lscambo13/ElegantFin)（推荐本地托管 CSS）
- 字体：[atelier-anchor/smiley-sans](https://github.com/atelier-anchor/smiley-sans)（`SmileySans-Oblique.ttf` 放入 Jellyfin 备用字体目录并开启「启用备用字体」，`SmileySans-Oblique.woff2` 放入 `jellyfin-web/assets/fonts/` 供网页端软字幕免鉴权加载）

---

## 手柄操控说明

| 按键 | 功能 |
| :--- | :--- |
| 十字键 / 左摇杆 `上 / 下` | 在面板所有控件、搜索结果与分集间移动焦点并自动滚动 |
| 十字键 / 左摇杆 `左 / 右` | 切换标签页 / 实时增减滑块（字幕大小、位置、弹幕字号等）/ 循环切换下拉选项 |
| `A / ✕` | 触发按钮、展开剧集列表或立即切换分集弹幕 |
| `B / ○` | 关闭面板并将焦点交回播放栏 |

---

## 致谢

- [ehehela/jellyfin-inject-danmu](https://github.com/ehehela/jellyfin-inject-danmu) — 原始 Jellyfin Web 弹幕注入脚本框架
- [weizhenye/Danmaku](https://github.com/weizhenye/Danmaku) — 轻量弹幕渲染引擎
- [huangxd-/danmu_api](https://github.com/huangxd-/danmu_api) — 全网聚合弹幕 API 服务
- [n00bcodr/Jellyfin-JavaScript-Injector](https://github.com/n00bcodr/Jellyfin-JavaScript-Injector) — Jellyfin 前端 JS 注入插件
- [lscambo13/ElegantFin](https://github.com/lscambo13/ElegantFin) & [atelier-anchor/smiley-sans](https://github.com/atelier-anchor/smiley-sans) — 主题与得意黑字体

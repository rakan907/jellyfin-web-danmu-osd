// 用途：在 Jellyfin 的 JavaScript Injector 插件中使用的 JS 注入脚本，用于在 HTML5 播放器中请求、解析并渲染弹幕，同时提供自定义的弹幕设置控制面板。
(function () {
    'use strict';

    /**
     * 弹幕功能固定语义说明：
     * 1. UI 按需渲染：只有当获取到有效的弹幕数据时，才会在播放器上渲染弹幕相关的控制按钮，否则不显示。
     * 2. 来源状态通知：成功获取到弹幕时，会在页面底部弹出短时间的通知提示，如"获取到在线弹幕"或"获取到本地弹幕"。
     * 3. 查询顺序可控：脚本顶部提供 DANMAKU_QUERY_ORDER 配置项，允许用户自由组合或精简弹幕接口的查询顺序。
     * 4. 在线服务校验：如果用户未配置有效的在线服务地址（如非合法的 HTTP/HTTPS URL），则自动跳过在线查询路线。
     * 5. 异步状态安全：每个播放生命周期拥有独立 generation 与 AbortController；切集或离页立即取消请求、观察器和 UI，
     *    每次异步返回都会确认仍属于同一视频，避免 SPA 中旧请求覆盖新页面。
     * 6. 环境主动检测：脚本加载时立即检测 QtWebEngine 环境，检测到后直接退出，不启动 MutationObserver，不进行任何 DOM 监听，确保对非兼容环境零侵入。
     * 7. UI 与引擎分离：只有弹幕数据和真实 video 都就绪后才创建引擎与控制按钮；无弹幕或加载失败不保留 UI。
     * 8. 视频生命周期锁定：通过 currentItemIdCache 缓存当前视频 ID，在 DOM 变化时通过对比 ID 判断是否真的是视频切换，而非同一视频内的正常 DOM 波动。
     * 9. 异步安全退出：取消是正常控制流，不触发重试；未拿到 ItemId 时仅在同一 video 上限速重试，
     *    避免把 Sessions API 变成高频轮询。
     * 10. 直方图仅限桌面端：直方图（弹幕密度可视化）仅在桌面端渲染和提供调节选项。
     *    移动端不显示直方图，画布不创建，设置面板中也不提供"直方图高度"调节项。
     *    判断依据：window.innerWidth <= 768 或 userAgent 匹配 Mobi|Android|iPhone|iPad。
     * 11. 时间偏移每视频独立：时间偏移（timeOffset）用于将弹幕时间线相对视频水平平移，以对齐弹幕与视频内容。
     *    该值为会话级状态，切换视频或刷新页面后自动重置为 0，不跨视频保留。
     *    效果同时体现在弹幕直方图上（直方图随时间偏移左右平移）。
     */

    // 配置项
    // 固定依赖版本，避免 unpkg 的 latest 标签在无感情况下改变播放器行为。
    const DANMAKU_LIB_URL = '/web/assets/js/danmaku.min.js?v=2';
    // 填写你的 danmu_api 完整地址（含 TOKEN 路径），例如：https://danmu.example.com/YOUR_TOKEN
    const ONLINE_DANMU_SERVICE_URL = '';
    const DANMAKU_QUERY_ORDER = ['online'];
    // 直方图功能开关（设为 false 可临时禁用，排查问题时使用）
    const ENABLE_HISTOGRAM = true;

    // 检测是否为 QtWebEngine 环境（JMP 桌面客户端）
    // danmaku.js 在 QtWebEngine 中 RTL 弹幕轨道计算严重异常（canvas 引擎和 DOM 引擎均失效），
    // JMP 端弹幕无法正常工作。检测到 JMP 时脚本在加载阶段直接退出，不进行任何监听和初始化。
    function isQtWebEngine() {
        const ua = navigator.userAgent || '';
        // QtWebEngine 特征：UA 中包含 Qt 相关信息，或平台为 Linux 且存在 jellyfin-desktop 相关标识
        return !!(window.QtWebEngine || window.qt ||
            ua.includes('QtWebEngine') ||
            ua.includes('JellyfinDesktop') ||
            (ua.includes('Linux') && ua.includes('Qt')) ||
            // JMP 特有的 navigator.platform 值
            (navigator.platform && navigator.platform.includes('Jellyfin'))
        );
    }

    // 弹幕来源通知提示配置
    const TOAST_FONT_SIZE = '32px'; // 提示字体大小 (默认: 32px)
    const TOAST_POSITION_VERTICAL = 'center'; // 垂直位置: 'center' (竖直居中) 或 'top' (顶部)
    let danmakuInstance = null;
    let danmakuLibraryPromise = null;
    let playbackGeneration = 0;
    let activePlayback = null;
    let currentItemIdCache = null;
    let isDanmakuVisible = true;
    let originalCommentsCache = []; // 原始弹幕数据缓存，用于修改设置时重新生成
    let currentDanmakuMeta = {
        animeTitle: '',
        episodeTitle: '',
        source: '',
        episodeId: '',
        count: 0,
        isManual: false,
        status: 'idle'
    };
    let currentItemMeta = {
        itemId: '',
        seriesName: '',
        name: '',
        season: 1,
        episode: 1,
        type: '',
        year: ''
    };
    const MANUAL_OVERRIDE_KEY = 'jellyfin_danmaku_manual_overrides_v1';

    function loadManualOverrides() {
        try {
            const raw = localStorage.getItem(MANUAL_OVERRIDE_KEY);
            const parsed = raw ? JSON.parse(raw) : {};
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    function saveManualOverride(itemId, entry) {
        if (!itemId) return;
        try {
            const map = loadManualOverrides();
            if (!entry) {
                delete map[itemId];
            } else {
                map[itemId] = { ...entry, savedAt: Date.now() };
                const keys = Object.keys(map);
                if (keys.length > 200) {
                    keys.sort((a, b) => (map[a]?.savedAt || 0) - (map[b]?.savedAt || 0));
                    for (let i = 0; i < keys.length - 200; i++) delete map[keys[i]];
                }
            }
            localStorage.setItem(MANUAL_OVERRIDE_KEY, JSON.stringify(map));
        } catch (e) {
            console.warn('[Danmaku Injector] 保存手动弹幕映射失败:', e);
        }
    }

    // 直方图功能相关的状态变量
    let cachedVideoDuration = 0;

    // 默认配置项与本地存储初始化
    const DEFAULT_SETTINGS = {
        opacity: 1,
        fontSize: 24,
        fontFamily: "'Smiley Sans', sans-serif",
        area: 100,
        speed: 144,
        baseColor: 'original',
        style: 'default',
        blocklist: '',
        density: 100,
        histogramHeight: 24,
        timeOffset: 0,
        subtitleScale: 100,
        subtitleBottom: 0,
        preventOverlap: true
    };
    let currentSettings = { ...DEFAULT_SETTINGS };
    let timeOffset = 0; // 弹幕时间偏移量（秒），负数=提前，正数=延后

    function clampNumber(value, fallback, min, max) {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    }

    function normalizeSettings(saved) {
        const input = saved && typeof saved === 'object' ? saved : {};
        return {
            ...DEFAULT_SETTINGS,
            opacity: clampNumber(input.opacity, DEFAULT_SETTINGS.opacity, 0.1, 1),
            fontSize: clampNumber(input.fontSize, DEFAULT_SETTINGS.fontSize, 12, 48),
            fontFamily: typeof input.fontFamily === 'string' ? input.fontFamily : DEFAULT_SETTINGS.fontFamily,
            area: clampNumber(input.area, DEFAULT_SETTINGS.area, 25, 100),
            speed: clampNumber(input.speed, DEFAULT_SETTINGS.speed, 1, 500),
            baseColor: typeof input.baseColor === 'string' ? input.baseColor : DEFAULT_SETTINGS.baseColor,
            style: typeof input.style === 'string' ? input.style : DEFAULT_SETTINGS.style,
            blocklist: typeof input.blocklist === 'string' ? input.blocklist : '',
            density: clampNumber(input.density, DEFAULT_SETTINGS.density, 0, 100),
            histogramHeight: clampNumber(input.histogramHeight, DEFAULT_SETTINGS.histogramHeight, 0, 48),
            timeOffset: 0,
            subtitleScale: clampNumber(input.subtitleScale, DEFAULT_SETTINGS.subtitleScale, 50, 200),
            subtitleBottom: clampNumber(input.subtitleBottom, DEFAULT_SETTINGS.subtitleBottom, -15, 25),
            preventOverlap: input.preventOverlap !== false
        };
    }

    function loadSettings() {
        try {
            const saved = localStorage.getItem('jellyfin_danmaku_settings');
            if (saved) currentSettings = normalizeSettings(JSON.parse(saved));
            // timeOffset 不从 localStorage 恢复，每个视频默认从 0 开始
            timeOffset = 0;
        } catch (e) {
            currentSettings = { ...DEFAULT_SETTINGS };
            timeOffset = 0;
        }
    }

    function saveSettings() {
        try {
            currentSettings.timeOffset = timeOffset;
            localStorage.setItem('jellyfin_danmaku_settings', JSON.stringify(currentSettings));
        } catch (e) {
            console.warn('[Danmaku Injector] 保存弹幕设置失败：', e);
        }
    }

    // 初始化时加载配置
    loadSettings();
    window.__dmPreventOverlap = currentSettings.preventOverlap !== false;

    function pinWebVttCuesPosition() {
        const video = activePlayback?.video || document.querySelector('video:not([data-injected-video="1"])');
        if (!video || !video.textTracks) return;
        const bottom = clampNumber(currentSettings.subtitleBottom, 0, -15, 25);
        // 92% 距顶（即固定距底 8%），随用户「字幕位置」线性微调，彻底摆脱 VTTCue line=-3 按字号行高成倍上飘的问题！
        const targetLine = Math.max(10, Math.min(96, 92 - bottom));
        for (let i = 0; i < video.textTracks.length; i++) {
            const track = video.textTracks[i];
            if (!track || !track.cues || !track.cues.length) continue;
            if (track._dmPinnedLine === targetLine && track._dmPinnedLen === track.cues.length) continue;
            for (let j = 0; j < track.cues.length; j++) {
                const cue = track.cues[j];
                if (!cue) continue;
                try {
                    const extraLines = ((cue.text || '').match(/\n/g) || []).length;
                    const linePct = Math.max(10, Math.min(96, targetLine - extraLines * 4));
                    if (cue.snapToLines !== false || cue.line !== linePct || cue.align !== 'center' || cue.position !== 50) {
                        cue.snapToLines = false;
                        cue.line = linePct;
                        if ('lineAlign' in cue) cue.lineAlign = 'end';
                        cue.align = 'center';
                        cue.position = 50;
                        if ('positionAlign' in cue) cue.positionAlign = 'center';
                        cue.size = 100;
                    }
                } catch (_) {}
            }
            track._dmPinnedLine = targetLine;
            track._dmPinnedLen = track.cues.length;
        }
    }

    function applySubtitleOverrideStyles() {
        let st = document.getElementById('dm-subtitle-override-style');
        if (!st) {
            st = document.createElement('style');
            st.id = 'dm-subtitle-override-style';
        }
        // 永远挪到 <head> 最末尾，确保压过 Jellyfin 播放时动态插入的 #htmlvideoplayer-cuestyle
        document.head.appendChild(st);
        const scale = clampNumber(currentSettings.subtitleScale, 100, 50, 200);
        const bottom = clampNumber(currentSettings.subtitleBottom, 0, -15, 25);
        const cueEm = (1.36 * (scale / 100)).toFixed(2);
        const scaleRatio = (scale / 100).toFixed(2);
        const cssRules = [];
        // 1. 固定 DOM 字幕底部距离为视口百分比（覆盖 Jellyfin 原版随字号成倍放大的 margin-bottom: 2.7em！）
        const domBottomVh = Math.max(1, 5 + bottom);
        cssRules.push(`body .videoSubtitles .videoSubtitlesInner, body .videoSubtitles .videoSecondarySubtitlesInner { margin-bottom: ${domBottomVh}vh !important; }`);
        // 修正 Jellyfin 原版 ::-webkit-media-text-track-display 的 margin-left:15% 在百分比定位下导致字幕偏右的问题
        cssRules.push(`body .videoPlayerContainer video.htmlvideoplayer::-webkit-media-text-track-display, video.htmlvideoplayer::-webkit-media-text-track-display { margin-left: 0 !important; max-width: 100% !important; text-align: center !important; }`);
        // 2. 只线性缩放最内层字幕文字（::cue 与 .videoSubtitlesInner）
        if (scale !== 100) {
            cssRules.push(`body .videoPlayerContainer video.htmlvideoplayer::cue, video.htmlvideoplayer::cue { font-size: ${cueEm}em !important; }`);
            cssRules.push(`body .videoSubtitles .videoSubtitlesInner, body .videoSubtitles .videoSecondarySubtitlesInner { font-size: ${cueEm}em !important; line-height: 1.35 !important; }`);
        }
        // 3. 同时支持 ASS/SSA 字幕（libass-wasm canvas）：锚点贴底(98%)避免放大时上漂，且支持正负微调位置
        if (scale !== 100 || bottom !== 0) {
            const transforms = [];
            if (bottom !== 0) transforms.push(`translateY(${-bottom}vh)`);
            if (scale !== 100) transforms.push(`scale(${scaleRatio})`);
            cssRules.push(`body .videoPlayerContainer .libassjs-canvas-parent canvas.libassjs-canvas, .libassjs-canvas-parent canvas.libassjs-canvas { transform-origin: 50% 98% !important; transform: ${transforms.join(' ')} !important; transition: transform 0.08s ease-out; }`);
        }
        st.textContent = cssRules.join('\n');
        // 4. 同步锁定原生 WebVTT VTTCue 为百分比定位，彻底消除字号变大时 line=-3 向上漂移！
        pinWebVttCuesPosition();
    }
    applySubtitleOverrideStyles();

    // 注入全局的弹幕样式及控制面板样式
    (function injectGlobalStyles() {
        if (document.getElementById('danmaku-custom-styles')) return;
        const style = document.createElement('style');
        style.id = 'danmaku-custom-styles';
        style.textContent = `
            #custom-danmaku-container {
                font-size: 24px;
                opacity: 1;
            }
            /* 字体描边防重叠 */
            #custom-danmaku-container > div > div {
                font-size: inherit !important;
                text-shadow: 1px 1px 2px #000, -1px -1px 2px #000, 1px -1px 2px #000, -1px 1px 2px #000 !important;
                font-weight: bold;
            }
            
            /* 赛博朋克风格 (青色主调 + 洋红阴影) */
            #custom-danmaku-container[data-color-style="cyberpunk"] > div > div {
                color: #0ff !important;
                text-shadow: 2px 2px 0px #f0f, -1px -1px 1px #000, 1px -1px 1px #000 !important;
            }
            /* 黑客帝国风格 (荧光绿发光) */
            #custom-danmaku-container[data-color-style="matrix"] > div > div {
                color: #0f0 !important;
                text-shadow: 0px 0px 8px #0f0, 1px 1px 2px #000 !important;
                font-family: "Courier New", Courier, monospace !important;
            }
            /* 幻彩渐变风格 (利用色相旋转动画实现彩虹效果) */
            @keyframes dm-rainbow-anim {
                0% { filter: hue-rotate(0deg); }
                100% { filter: hue-rotate(360deg); }
            }
            #custom-danmaku-container[data-color-style="rainbow"] > div > div {
                color: #ff2a2a !important;
                animation: dm-rainbow-anim 3s linear infinite !important;
            }

            /* 移动端特制面板 (避开所有原生 class，纯自定义，模仿现代 Bottom Sheet) */
            .dm-mobile-panel {
                position: fixed !important;
                bottom: 0 !important;
                left: 0 !important;
                right: 0 !important;
                background: var(--theme-background-color, rgba(20,20,20,0.95)) !important;
                color: var(--theme-text-color-primary, #fff) !important;
                z-index: 99999 !important;
                display: none;
                flex-direction: column;
                border-radius: 16px 16px 0 0 !important;
                box-shadow: 0 -4px 24px rgba(0,0,0,0.6) !important;
                padding: 16px !important;
                padding-bottom: calc(16px + env(safe-area-inset-bottom, 0)) !important;
                animation: dm-slide-up 0.25s cubic-bezier(0.2, 0.8, 0.2, 1) both !important;
            }
            @keyframes dm-slide-up {
                0% { transform: translateY(100%); }
                100% { transform: translateY(0); }
            }

            /* 弹幕行距与左右安全边距，配合防重叠轨道算法杜绝文字紧贴 */
            #custom-danmaku-container > div > div {
                padding: 2px 10px !important;
                line-height: 1.35 !important;
                white-space: nowrap !important;
                box-sizing: border-box !important;
            }
            /* 增强版 OSD 弹幕与字幕面板样式 (适配 ElegantFin 毛玻璃风) */
            #danmaku-settings-panel {
                backdrop-filter: blur(22px) saturate(140%) !important;
                -webkit-backdrop-filter: blur(22px) saturate(140%) !important;
                background: rgba(18, 20, 28, 0.92) !important;
                border: 1px solid rgba(255, 255, 255, 0.12) !important;
                border-radius: 14px !important;
                box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55) !important;
                color: #f1f5f9 !important;
            }
            .dm-tabs {
                display: flex;
                gap: 6px;
                padding: 0 14px 10px 14px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
            }
            .dm-tab-btn {
                flex: 1;
                padding: 7px 10px;
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 8px;
                background: rgba(255,255,255,0.04);
                color: rgba(255,255,255,0.75);
                font-size: 13px;
                font-weight: 500;
                cursor: pointer;
                transition: all 0.15s ease;
            }
            .dm-tab-btn.active {
                background: rgba(99, 102, 241, 0.28);
                border-color: rgba(129, 140, 248, 0.65);
                color: #fff;
            }
            .dm-source-card {
                background: rgba(255,255,255,0.05);
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 10px;
                padding: 10px 12px;
                margin-bottom: 10px;
                font-size: 12.5px;
                line-height: 1.5;
            }
            .dm-source-title {
                font-weight: 600;
                color: #fff;
                word-break: break-word;
            }
            .dm-source-sub {
                color: rgba(255,255,255,0.72);
                margin-top: 3px;
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 6px;
            }
            .dm-pill {
                display: inline-block;
                padding: 1px 7px;
                border-radius: 999px;
                font-size: 11px;
                font-weight: 600;
                background: rgba(99, 102, 241, 0.28);
                color: #c7d2fe;
                border: 1px solid rgba(129, 140, 248, 0.4);
            }
            .dm-pill.manual {
                background: rgba(16, 185, 129, 0.22);
                color: #a7f3d0;
                border-color: rgba(52, 211, 153, 0.45);
            }
            .dm-pill.empty {
                background: rgba(239, 68, 68, 0.2);
                color: #fecaca;
                border-color: rgba(248, 113, 113, 0.45);
            }
            .dm-search-bar {
                display: flex;
                gap: 6px;
                margin-bottom: 8px;
            }
            .dm-search-input {
                flex: 1;
                min-width: 0;
                padding: 7px 10px;
                border-radius: 8px;
                border: 1px solid rgba(255,255,255,0.16);
                background: rgba(0,0,0,0.35);
                color: #fff;
                font-size: 13px;
                outline: none;
            }
            .dm-search-input:focus {
                border-color: rgba(129, 140, 248, 0.8);
            }
            .dm-action-btn {
                padding: 7px 12px;
                border-radius: 8px;
                border: 1px solid rgba(129, 140, 248, 0.55);
                background: rgba(99, 102, 241, 0.35);
                color: #fff;
                font-size: 12.5px;
                font-weight: 500;
                cursor: pointer;
                white-space: nowrap;
            }
            .dm-action-btn:hover { background: rgba(99, 102, 241, 0.55); }
            .dm-action-btn.secondary {
                border-color: rgba(255,255,255,0.16);
                background: rgba(255,255,255,0.06);
                color: rgba(255,255,255,0.85);
            }
            .dm-results-box {
                max-height: 220px;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .dm-result-item {
                padding: 8px 10px;
                border-radius: 8px;
                background: rgba(255,255,255,0.04);
                border: 1px solid rgba(255,255,255,0.08);
                cursor: pointer;
                transition: background 0.15s;
            }
            .dm-result-item:hover {
                background: rgba(99, 102, 241, 0.22);
                border-color: rgba(129, 140, 248, 0.45);
            }
            .dm-ep-grid {
                display: grid;
                grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
                gap: 6px;
                margin-top: 6px;
            }
            .dm-ep-btn {
                padding: 6px 8px;
                border-radius: 7px;
                border: 1px solid rgba(255,255,255,0.12);
                background: rgba(255,255,255,0.05);
                color: #e2e8f0;
                font-size: 12px;
                text-align: left;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                cursor: pointer;
            }
            .dm-ep-btn:hover, .dm-ep-btn.active {
                background: rgba(99, 102, 241, 0.35);
                border-color: rgba(129, 140, 248, 0.75);
                color: #fff;
            }
            /* 手柄 / 键盘方向键高亮焦点环，沙发远距离也清晰可见 */
            #danmaku-settings-panel button:focus,
            #danmaku-settings-panel input:focus,
            #danmaku-settings-panel select:focus,
            #danmaku-settings-panel textarea:focus,
            #danmaku-settings-panel .dm-result-item:focus,
            #danmaku-settings-panel .dm-action-btn:focus {
                outline: 2px solid #818cf8 !important;
                outline-offset: 2px !important;
                box-shadow: 0 0 0 4px rgba(129, 140, 248, 0.35) !important;
                background-color: rgba(99, 102, 241, 0.25) !important;
            }
            .dm-val-tag {
                font-size: 12px;
                color: #a5b4fc;
                font-variant-numeric: tabular-nums;
                min-width: 42px;
                text-align: right;
            }
            .dm-section-label {
                font-size: 11.5px;
                font-weight: 600;
                letter-spacing: 0.04em;
                color: rgba(255,255,255,0.52);
                margin: 10px 0 4px 0;
                text-transform: uppercase;
            }
            /* 通用独立滚动区与列表项 (双端共用，彻底剥离原生的 .listItem 和 .scrollY 干扰) */
            .dm-scroll-container {
                flex: 1;
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                touch-action: pan-y !important;
                overscroll-behavior-y: contain;
                max-height: 60vh;
                padding: 8px 0;
            }
            .dm-setting-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 10px 0;
                color: inherit;
            }
            .dm-mobile-panel .dm-setting-row {
                padding: 14px 0;
                border-bottom: 1px solid var(--line-background, rgba(255,255,255,0.05));
            }
            .dm-mobile-panel .dm-setting-row:last-child {
                border-bottom: none;
            }
            #danmaku-settings-panel select,
            #danmaku-settings-panel textarea {
                background: var(--theme-background-color, rgba(0, 0, 0, 0.4));
                color: inherit;
                border: 1px solid var(--line-background, rgba(255, 255, 255, 0.2));
                border-radius: 4px;
                padding: 4px 8px;
                font-family: inherit;
                outline: none;
            }
            #danmaku-settings-panel textarea::-webkit-scrollbar { width: 6px; }
            #danmaku-settings-panel textarea::-webkit-scrollbar-thumb { background: var(--theme-primary-color, #888); border-radius: 3px; }
            .dm-setting-btn {
                font-size: 12px;
                cursor: pointer;
                background: var(--theme-primary-color, #555);
                color: #fff;
                padding: 2px 6px;
                border-radius: 4px;
                border: none;
                transition: filter 0.2s;
            }
            .dm-setting-btn:hover { filter: brightness(1.2); }
        `;
        document.head.appendChild(style);
    })();

    // 随机生成亮色
    function getRandomBrightColor() {
        const letters = '89ABCDEF'; // 限制在较高数值保证色彩明亮不刺眼
        let color = '#';
        for (let i = 0; i < 6; i++) color += letters[Math.floor(Math.random() * 8)];
        return color;
    }

    // 将当前设置（颜色/屏蔽词）应用到原始弹幕数据上
    function applySettingsToComments() {
        const blocks = String(currentSettings.blocklist || '').split('\n').map(s => s.trim()).filter(s => s);

        let filtered = originalCommentsCache;
        // 1. 过滤屏蔽词
        if (blocks.length > 0) {
            filtered = filtered.filter(c => !blocks.some(b => c.text.includes(b)));
        }

        // 2. 过滤弹幕密度
        const density = parseInt(currentSettings.density || 100, 10);
        if (density < 100) {
            filtered = filtered.filter(c => {
                // 利用弹幕的时间与长度计算固定的伪随机值(0-99)，保证每次重载UI时筛选出的弹幕是固定的，防止闪烁
                const hash = (Math.round(c.time * 10) + (c.text ? c.text.length : 0)) % 100;
                return hash < density;
            });
        }

        // 3. 弹幕防重叠：按实际容器尺寸、字号、速度、显示区域模拟轨道占位，溢出直接丢弃而非叠字，并对 2.5s 内刷屏重复弹幕去重
        const offset = timeOffset; // 负数=提前，正数=延后
        let prepared = filtered.map(c => {
            let outColor = c.originalColor;
            if (currentSettings.baseColor === 'random') {
                outColor = getRandomBrightColor();
            } else if (currentSettings.baseColor !== 'original') {
                const colorMap = {
                    white: '#ffffff', red: '#ff2a2a', yellow: '#ffff00',
                    green: '#00ff00', cyan: '#00ffff', blue: '#4444ff', magenta: '#ff00ff'
                };
                outColor = colorMap[currentSettings.baseColor] || currentSettings.baseColor || c.originalColor;
            }
            return { ...c, time: c.time + offset, style: { ...c.style, color: outColor } };
        }).filter(c => c.time >= 0);

        prepared.sort((a, b) => a.time - b.time);

        if (currentSettings.preventOverlap !== false && prepared.length > 1) {
            const videoRect = activePlayback?.video?.getBoundingClientRect?.();
            const stageW = Math.max(480, (videoRect && videoRect.width > 100) ? videoRect.width : window.innerWidth);
            const stageH = Math.max(240, (videoRect && videoRect.height > 100) ? videoRect.height : window.innerHeight);
            const areaPct = clampNumber(currentSettings.area, 100, 25, 100) / 100;
            const fontSize = clampNumber(currentSettings.fontSize, 24, 12, 48);
            const speed = clampNumber(currentSettings.speed, 144, 1, 500);
            const duration = Math.max(2.5, stageW / speed);
            const laneHeight = Math.ceil(fontSize * 1.48);
            const usableH = Math.max(laneHeight * 2, stageH * areaPct - 12);
            const scrollLanesCount = Math.max(2, Math.floor(usableH / laneHeight));
            const fixedLanesCount = Math.max(1, Math.min(4, Math.floor(scrollLanesCount / 2)));

            const scrollLanes = new Array(scrollLanesCount).fill(null);
            const topLanes = new Array(fixedLanesCount).fill(-9999);
            const bottomLanes = new Array(fixedLanesCount).fill(-9999);
            const recentTextTime = new Map();

            const estimateWidth = (txt) => {
                let units = 0;
                for (let i = 0; i < txt.length; i++) {
                    units += txt.charCodeAt(i) > 255 ? 1.0 : 0.56;
                }
                return units * fontSize + 32; // 含左右安全间距 32px
            };

            const nonOverlapping = [];
            for (let i = 0; i < prepared.length; i++) {
                const c = prepared[i];
                const t = c.time;
                // 2.5 秒内相同刷屏弹幕去重
                const normText = (c.text || '').trim().toLowerCase();
                const lastSame = recentTextTime.get(normText);
                if (lastSame !== undefined && (t - lastSame) < 2.5) continue;

                if (c.mode === 'top' || c.mode === 'bottom') {
                    const lanes = c.mode === 'top' ? topLanes : bottomLanes;
                    let placed = false;
                    for (let l = 0; l < lanes.length; l++) {
                        if (t - lanes[l] >= 4.2) {
                            lanes[l] = t;
                            placed = true;
                            break;
                        }
                    }
                    if (placed) {
                        recentTextTime.set(normText, t);
                        nonOverlapping.push(c);
                    }
                } else {
                    const w = estimateWidth(c.text || '');
                    const v = (stageW + w) / duration;
                    let placed = false;
                    for (let l = 0; l < scrollLanes.length; l++) {
                        const prev = scrollLanes[l];
                        if (!prev) {
                            scrollLanes[l] = { time: t, width: w, speed: v };
                            placed = true;
                            break;
                        }
                        const dt = t - prev.time;
                        if (dt < 0) continue;
                        // 条件 1：前一条弹幕必须已经完全进入右边界（带安全间距）
                        const prevEntered = prev.speed * dt >= prev.width;
                        if (!prevEntered) continue;
                        // 条件 2：当前弹幕不能在前一条完全滚出左边界前追尾
                        const prevRemainTime = Math.max(0, (prev.time + duration) - t);
                        const currReachLeftTime = stageW / v;
                        if (currReachLeftTime >= prevRemainTime * 0.96) {
                            scrollLanes[l] = { time: t, width: w, speed: v };
                            placed = true;
                            break;
                        }
                    }
                    if (placed) {
                        recentTextTime.set(normText, t);
                        nonOverlapping.push(c);
                    }
                }
                if (recentTextTime.size > 400) {
                    for (const [k, ts] of recentTextTime) {
                        if (t - ts > 4) recentTextTime.delete(k);
                    }
                }
            }
            console.log(`[Danmaku Injector] 防重叠过滤: ${prepared.length} -> ${nonOverlapping.length} 条 (${scrollLanesCount} 轨道)`);
            return nonOverlapping;
        }
        return prepared;
    }

    // 当配置变更时，实时重刷弹幕数据
    function reloadDanmakuData() {
        if (!activePlayback || !originalCommentsCache.length) return;
        const newComments = applySettingsToComments();
        recreateDanmakuEngine(newComments);
    }

    // 1. 动态加载弹幕库
    function loadDanmakuLibrary() {
        if (window.Danmaku) return Promise.resolve(window.Danmaku);
        if (danmakuLibraryPromise) return danmakuLibraryPromise;

        danmakuLibraryPromise = new Promise((resolve, reject) => {
            const scriptId = 'jellyfin-danmaku-library';
            const existingScript = document.getElementById(scriptId);
            const script = existingScript || document.createElement('script');
            const timeoutId = setTimeout(() => finish(new Error('加载 Danmaku 渲染库超时')), 10000);
            let settled = false;

            function finish(error) {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                script.onload = null;
                script.onerror = null;
                if (error) {
                    if (!existingScript) script.remove();
                    danmakuLibraryPromise = null;
                    reject(error);
                } else {
                    resolve(window.Danmaku);
                }
            }

            script.onload = () => window.Danmaku
                ? finish()
                : finish(new Error('Danmaku 渲染库加载完成但未暴露 window.Danmaku'));
            script.onerror = () => finish(new Error('Danmaku 渲染库加载失败'));

            if (!existingScript) {
                script.id = scriptId;
                script.src = DANMAKU_LIB_URL;
                script.async = true;
                document.head.appendChild(script);
            }
        });
        return danmakuLibraryPromise;
    }

    // 2. 获取当前视频的 itemId（Jellyfin 10.11 专用）
    //    Jellyfin 10.11 的视频 src 格式为：http://host/Videos/{itemId}/stream.mp4
    //    优先从 video.src 同步提取；已缓存时需验证是否与当前视频匹配，避免切集后返回旧缓存
    function getCurrentItemId(videoElement) {
        // 从 video.src 中提取 itemId（/Videos/{itemId}/stream.mp4）
        let extractedId = null;
        if (videoElement) {
            const src = videoElement.src || videoElement.currentSrc || '';
            const match = src.match(/\/Videos\/([a-f0-9]{32})/i);
            if (match) {
                extractedId = match[1];
            }
        }

        // 已缓存过 itemId：只有当缓存值与当前视频提取的 ID 一致时才使用缓存
        // 修复 Bug：切集后（如 intro skipper 自动跳到下一集）视频 src 已变，
        // 但 currentItemIdCache 尚未被 cleanup 清除，此时必须以新提取的 ID 为准
        if (currentItemIdCache && extractedId && currentItemIdCache === extractedId) {
            return currentItemIdCache;
        }

        // 仅在 ID 真正变化（获取到有效新 ID）时记录日志，避免播放期间的频繁日志刷屏
        if (extractedId) {
            console.log(`[Danmaku Injector] [getCurrentItemId] 从 video.src 提取: ${extractedId}`);
        }

        return extractedId;
    }

    function showDanmakuSourceToast(text) {
        if (!text) return;
        removeDanmakuSourceToast();
        const toast = document.createElement('div');
        toast.id = 'danmaku-source-toast';
        toast.innerText = text;
        Object.assign(toast.style, {
            position: 'fixed',
            top: TOAST_POSITION_VERTICAL === 'center' ? '50%' : '40px',
            left: '50%',
            transform: TOAST_POSITION_VERTICAL === 'center' ? 'translate(-50%, -50%)' : 'translateX(-50%)',
            zIndex: '999999',
            background: 'rgba(0, 0, 0, 0.8)',
            color: '#fff',
            padding: '10px 20px',
            borderRadius: '999px',
            fontSize: TOAST_FONT_SIZE,
            boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            pointerEvents: 'none',
            opacity: '0',
            transition: 'opacity 0.3s ease',
            maxWidth: '90%',
            textAlign: 'center',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis'
        });

        document.body.appendChild(toast);

        setTimeout(() => {
            if (toast.isConnected) toast.style.opacity = '1';
        }, 50);

        toast._hideTimer = setTimeout(() => {
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 250);
        }, 5000);
    }

    function removeDanmakuSourceToast() {
        const oldToast = document.getElementById('danmaku-source-toast');
        if (oldToast) {
            clearTimeout(oldToast._hideTimer);
            oldToast.remove();
        }
    }

    function createAbortError() {
        return typeof DOMException === 'function'
            ? new DOMException('操作已取消', 'AbortError')
            : Object.assign(new Error('操作已取消'), { name: 'AbortError' });
    }

    function throwIfAborted(signal) {
        if (signal && signal.aborted) throw createAbortError();
    }

    function isAbortError(error) {
        return error && error.name === 'AbortError';
    }

    // ApiClient.serverAddress() 会携带 Jellyfin 的 Base URL；只有它不可用时才回退到当前 Origin。
    function getJellyfinApiUrl(path) {
        const serverAddress = window.ApiClient?.serverAddress?.();
        const webPath = window.location.pathname.match(/^(.*)\/web(?:\/|$)/i);
        const base = typeof serverAddress === 'string' && serverAddress
            ? `${serverAddress.replace(/\/+$/, '')}/`
            : new URL(webPath ? `${webPath[1]}/` : '/', window.location.origin).toString();
        return new URL(String(path).replace(/^\/+/, ''), base).toString();
    }

    // 在线服务必须是 HTTPS，且可以带 Cloudflare Worker 的路径前缀。
    function getOnlineApiUrl(path) {
        const base = new URL(ONLINE_DANMU_SERVICE_URL);
        if (base.protocol !== 'https:') throw new Error('在线弹幕 API 必须使用 HTTPS URL');
        base.pathname = `${base.pathname.replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`;
        return base.toString();
    }

    function hasOnlineApiConfiguration() {
        if (!ONLINE_DANMU_SERVICE_URL.trim()) return false;
        try {
            getOnlineApiUrl('api/v2/match');
            return true;
        } catch (_) {
            return false;
        }
    }

    function waitWithSignal(delay, signal) {
        return new Promise((resolve, reject) => {
            throwIfAborted(signal);
            const timer = setTimeout(done, delay);
            function done() {
                if (signal) signal.removeEventListener('abort', onAbort);
                resolve();
            }
            function onAbort() {
                clearTimeout(timer);
                reject(createAbortError());
            }
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    // 调用方的 signal 与超时 signal 同时生效，便于切集/离页时立刻终止网络请求。
    async function fetchWithTimeout(resource, options = {}) {
        const { timeout = 8000, signal: callerSignal, ...fetchOptions } = options;
        throwIfAborted(callerSignal);
        const controller = new AbortController();
        let timedOut = false;
        const onCallerAbort = () => controller.abort();
        const timeoutId = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeout);
        if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        try {
            return await fetch(resource, { ...fetchOptions, signal: controller.signal });
        } catch (error) {
            if (timedOut && isAbortError(error)) error.danmakuTimeout = true;
            throw error;
        } finally {
            clearTimeout(timeoutId);
            if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
        }
    }

    // 最多三次请求：只重试超时、网络 TypeError 与明确的瞬时 HTTP 状态。
    async function fetchWithRetry(resource, options = {}) {
        const {
            retries = 2,
            retryDelay = 800,
            timeout = 8000,
            signal,
            retryableStatusCodes = [429, 502, 503, 504],
            ...fetchOptions
        } = options;
        let lastError;
        for (let attempt = 0; attempt <= retries; attempt++) {
            throwIfAborted(signal);
            try {
                const response = await fetchWithTimeout(resource, { ...fetchOptions, timeout, signal });
                if (response.ok || !retryableStatusCodes.includes(response.status) || attempt === retries) return response;
                lastError = new Error(`HTTP ${response.status}`);
            } catch (error) {
                if (isAbortError(error) && !error.danmakuTimeout) throw error;
                if (!(isAbortError(error) || error instanceof TypeError) || attempt === retries) throw error;
                lastError = error;
            }
            const delay = retryDelay * Math.pow(2, attempt) + Math.random() * 250;
            console.log(`[Danmaku Injector] 请求失败，${delay.toFixed(0)}ms 后重试 (${attempt + 1}/${retries})`);
            await waitWithSignal(delay, signal);
        }
        throw lastError || new Error('请求失败');
    }

    function waitForApiClient(signal) {
        return new Promise((resolve, reject) => {
            let retryCount = 0;
            let timer = null;
            const maxRetries = 30;
            const finish = (value, error) => {
                if (timer) clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
                error ? reject(error) : resolve(value);
            };
            const onAbort = () => finish(null, createAbortError());
            const check = () => {
                if (signal && signal.aborted) return onAbort();
                const token = window.ApiClient?.accessToken?.();
                if (token) return finish(token);
                if (++retryCount >= maxRetries) {
                    console.warn('[Danmaku Injector] 等待 ApiClient 超时，继续以无 token 方式尝试。');
                    return finish(null);
                }
                timer = setTimeout(check, 500);
            };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            check();
        });
    }

    // 3. 调度获取弹幕数据
    async function fetchDanmakuData(itemId, signal) {
        try {
            const token = await waitForApiClient(signal);
            throwIfAborted(signal);
            const headers = token ? { Authorization: `MediaBrowser Token="${token}"` } : {};
            for (const source of DANMAKU_QUERY_ORDER) {
                throwIfAborted(signal);
                if (source === 'local') {
                    const comments = await fetchDanmakuFromLocalApi(itemId, headers, signal);
                    if (comments.length) {
                        throwIfAborted(signal);
                        showDanmakuSourceToast('获取到本地弹幕');
                        return comments;
                    }
                } else if (source === 'online') {
                    if (!hasOnlineApiConfiguration()) {
                        console.log('[Danmaku Injector] 在线弹幕 API 未配置或不是 HTTPS，跳过在线查询。');
                        continue;
                    }
                    const online = await fetchDanmakuFromOnlineApi(itemId, headers, signal);
                    const comments = Array.isArray(online) ? online : (online?.comments || []);
                    if (Array.isArray(comments) && comments.length) {
                        throwIfAborted(signal);
                        const label = online?.animeTitle
                            ? `${online.animeTitle}${online.episodeTitle ? ' · ' + online.episodeTitle : ''} (${comments.length}条)`
                            : (online?.displayText ? `${online.displayText} (${comments.length}条)` : `在线弹幕 (${comments.length}条)`);
                        showDanmakuSourceToast(`弹幕已加载：${label}`);
                        return comments;
                    }
                }
            }
            console.log(`[Danmaku Injector] ID: ${itemId} 所有配置源均未查到弹幕。`);
            return [];
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.error('[Danmaku Injector] 获取弹幕失败:', error);
            return [];
        }
    }

    // /api/danmu/{id} 只用于存在性探测，返回的 url 可为内网绝对 HTTP 地址。
    // 播放必须请求 Jellyfin 当前 Origin/Base URL 下的 raw，避免公网 HTTPS 页面混合内容和 Token 外泄。
    async function fetchDanmakuFromLocalApi(itemId, headers, signal) {
        const rawUrl = getJellyfinApiUrl(`api/danmu/${encodeURIComponent(itemId)}/raw`);
        try {
            const response = await fetchWithTimeout(rawUrl, { headers, timeout: 8000, signal, cache: 'no-store' });
            if (!response.ok) return [];
            const xmlString = await response.text();
            throwIfAborted(signal);
            return xmlString ? parseDanmakuData(xmlString) : [];
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.warn('[Danmaku Injector] 本地 /raw 弹幕获取失败:', error);
            return [];
        }
    }

    async function fetchAndParseDanmakuFromUrl(url, { retry = false, signal } = {}) {
        try {
            const response = await (retry
                ? fetchWithRetry(url, { timeout: 10000, retries: 2, signal })
                : fetchWithTimeout(url, { timeout: 10000, signal }));
            if (!response.ok) {
                if (response.status === 404) return [];
                throw new Error(`弹幕文件获取失败 (HTTP ${response.status})`);
            }
            const xmlString = await response.text();
            throwIfAborted(signal);
            return xmlString ? parseDanmakuData(xmlString) : [];
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.warn('[Danmaku Injector] 获取在线弹幕 XML 失败:', error);
            return [];
        }
    }

    async function fetchItemDetails(itemId, headers, signal) {
        try {
            await waitForApiClient(signal);
            const userId = window.ApiClient?.getCurrentUserId?.();
            if (!userId) return null;
            const url = getJellyfinApiUrl(`Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(itemId)}`);
            const response = await fetchWithTimeout(url, { headers, timeout: 5000, signal });
            if (!response.ok) return null;
            const item = await response.json();
            throwIfAborted(signal);
            return item;
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.warn('[Danmaku Injector] 获取视频元数据失败:', error);
            return null;
        }
    }

    // URL/blob 无法提取 ItemId 时，使用当前用户和设备的 Sessions 记录兜底。
    async function fetchCurrentPlayingItemId(signal) {
        try {
            await waitForApiClient(signal);
            const client = window.ApiClient;
            const token = client?.accessToken?.();
            const userId = client?.getCurrentUserId?.();
            const deviceId = client?.deviceId?.();
            if (!token || !userId || !deviceId) return null;
            const response = await fetchWithTimeout(getJellyfinApiUrl('Sessions'), {
                headers: { Authorization: `MediaBrowser Token="${token}"` }, timeout: 5000, signal
            });
            if (!response.ok) return null;
            const sessions = await response.json();
            throwIfAborted(signal);
            const session = Array.isArray(sessions) && sessions.find(s =>
                s.NowPlayingItem?.Id && s.UserId === userId && s.DeviceId === deviceId
            );
            return session?.NowPlayingItem?.Id || null;
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.warn('[Danmaku Injector] fetchCurrentPlayingItemId 失败：', error);
            return null;
        }
    }

    function extractSourcePlatform(text, fallback = '') {
        if (fallback) return fallback;
        const m = String(text || '').match(/from\s+([a-zA-Z0-9_-]+)|【([a-zA-Z0-9_-]+)】/i);
        return m ? (m[1] || m[2] || '') : '';
    }

    async function fetchDanmakuFromOnlineApi(itemId, headers, signal, { ignoreOverride = false } = {}) {
        try {
            const itemInfo = await fetchItemDetails(itemId, headers, signal);
            if (itemInfo) {
                currentItemMeta = {
                    itemId: itemId,
                    seriesName: itemInfo.SeriesName || '',
                    name: itemInfo.Name || '',
                    season: itemInfo.ParentIndexNumber ?? 1,
                    episode: itemInfo.IndexNumber ?? 1,
                    type: itemInfo.Type || '',
                    year: itemInfo.ProductionYear || ''
                };
            }

            // 1. 优先检查该视频是否已有用户手动选择的弹幕源
            if (!ignoreOverride) {
                const overrides = loadManualOverrides();
                const saved = overrides[itemId];
                if (saved && (saved.episodeId || saved.directUrl)) {
                    let targetUrl;
                    if (saved.directUrl) {
                        const u = new URL(getOnlineApiUrl('api/v2/comment'));
                        u.searchParams.set('url', saved.directUrl);
                        u.searchParams.set('format', 'xml');
                        targetUrl = u.toString();
                    } else {
                        const u = new URL(getOnlineApiUrl(`api/v2/comment/${encodeURIComponent(String(saved.episodeId))}`));
                        u.searchParams.set('format', 'xml');
                        u.searchParams.set('duration', 'true');
                        targetUrl = u.toString();
                    }
                    const comments = await fetchAndParseDanmakuFromUrl(targetUrl, { retry: true, signal });
                    if (comments.length) {
                        currentDanmakuMeta = {
                            animeTitle: saved.animeTitle || '手动指定弹幕',
                            episodeTitle: saved.episodeTitle || '',
                            source: saved.source || extractSourcePlatform(saved.animeTitle || saved.episodeTitle),
                            episodeId: saved.episodeId || '',
                            count: comments.length,
                            isManual: true,
                            status: 'loaded'
                        };
                        return { comments, displayText: saved.animeTitle || '', animeTitle: currentDanmakuMeta.animeTitle, episodeTitle: currentDanmakuMeta.episodeTitle };
                    }
                }
            }

            if (!itemInfo) {
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                return [];
            }
            let queryFileName = '';
            let displayText = '';
            if (itemInfo.Type === 'Episode') {
                const seriesName = itemInfo.SeriesName || '';
                const season = String(itemInfo.ParentIndexNumber ?? 1).padStart(2, '0');
                const episode = String(itemInfo.IndexNumber ?? 1).padStart(2, '0');
                queryFileName = seriesName ? `${seriesName}.S${season}E${episode}` : '';
                displayText = `${seriesName} S${season}E${episode}`.trim();
            } else {
                queryFileName = itemInfo.Name || '';
                if (itemInfo.ProductionYear) queryFileName += `.${itemInfo.ProductionYear}`;
                displayText = `${itemInfo.Name || ''}${itemInfo.ProductionYear ? ` (${itemInfo.ProductionYear})` : ''}`.trim();
            }
            if (!queryFileName) {
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                return [];
            }

            const matchResponse = await fetchWithTimeout(getOnlineApiUrl('api/v2/match'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fileName: queryFileName }), timeout: 25000, signal
            });
            if (!matchResponse.ok) {
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                return [];
            }
            const matchData = await matchResponse.json();
            throwIfAborted(signal);
            if (matchData?.success !== true || matchData?.isMatched !== true || !Array.isArray(matchData.matches) || !matchData.matches.length) {
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                return [];
            }
            const topMatch = matchData.matches[0];
            const episodeId = topMatch?.episodeId;
            if (episodeId === undefined || episodeId === null || episodeId === '') {
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                return [];
            }
            const commentUrl = getOnlineApiUrl(`api/v2/comment/${encodeURIComponent(String(episodeId))}`);
            const url = new URL(commentUrl);
            url.searchParams.set('format', 'xml');
            url.searchParams.set('duration', 'true');
            const comments = await fetchAndParseDanmakuFromUrl(url.toString(), { retry: true, signal });
            currentDanmakuMeta = {
                animeTitle: topMatch.animeTitle || displayText,
                episodeTitle: topMatch.episodeTitle || '',
                source: extractSourcePlatform(topMatch.animeTitle || topMatch.episodeTitle),
                episodeId: String(episodeId),
                count: comments.length,
                isManual: false,
                status: comments.length ? 'loaded' : 'empty'
            };
            return { comments, displayText, animeTitle: currentDanmakuMeta.animeTitle, episodeTitle: currentDanmakuMeta.episodeTitle };
        } catch (error) {
            if (isAbortError(error)) throw error;
            console.warn(`[Danmaku Injector] 在线匹配 API 请求失败 (itemId=${itemId})：`, error);
            currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'error' };
            return [];
        }
    }

    // 热切换弹幕数据（供手动搜索/换源/恢复自动匹配直接调用，无需刷新页面）
    async function hotSwapDanmakuComments(comments, metaInfo) {
        const playback = activePlayback;
        if (!playback || !document.body.contains(playback.video)) return false;
        currentDanmakuMeta = { ...metaInfo, count: comments.length, status: comments.length ? 'loaded' : 'empty' };
        originalCommentsCache = comments;
        timeOffset = 0;
        const offsetInput = document.getElementById('dm-timeoffset');
        if (offsetInput) offsetInput.value = '+0';

        if (!comments.length) {
            destroyDanmakuInstance();
            removeHistogram();
            updateDanmakuSourceCardUI();
            showDanmakuSourceToast('该剧集暂无弹幕数据');
            return false;
        }

        await loadDanmakuLibrary();
        if (!isPlaybackCurrent(playback)) return false;

        let container = document.getElementById('custom-danmaku-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'custom-danmaku-container';
            Object.assign(container.style, {
                position: 'fixed', pointerEvents: 'none', zIndex: '999',
                opacity: String(currentSettings.opacity), fontSize: `${currentSettings.fontSize}px`,
                fontFamily: currentSettings.fontFamily
            });
            container.setAttribute('data-color-style', currentSettings.style);
            document.body.appendChild(container);
            playback.container = container;
            syncDanmakuGeometry(playback);
        }
        isDanmakuVisible = true;
        createDanmakuEngine(applySettingsToComments());
        syncDanmakuGeometry(playback);
        updateDanmakuSourceCardUI();
        const canvas = document.getElementById('danmaku-histogram-canvas');
        if (canvas && cachedVideoDuration > 0) {
            drawHistogramCanvas(canvas, cachedVideoDuration);
        } else {
            injectDanmakuUI();
        }
        const toggleIcon = document.querySelector('#danmaku-toggle-btn i, #danmaku-toggle-btn span.material-icons');
        if (toggleIcon) {
            toggleIcon.style.color = 'inherit';
            toggleIcon.textContent = 'subtitles';
        }
        showDanmakuSourceToast(`已切换弹幕：${metaInfo.animeTitle}${metaInfo.episodeTitle ? ' · ' + metaInfo.episodeTitle : ''} (${comments.length}条)`);
        return true;
    }

    function escapeHtml(str) {
        return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function updateDanmakuSourceCardUI() {
        const card = document.getElementById('dm-current-source-card');
        if (!card) return;
        const m = currentDanmakuMeta;
        if (m.status === 'loaded' && m.count > 0) {
            const srcBadge = m.source ? `<span class="dm-pill">${escapeHtml(m.source)}</span>` : '';
            const modeBadge = m.isManual
                ? `<span class="dm-pill manual">手动选择</span>`
                : `<span class="dm-pill">自动匹配</span>`;
            card.innerHTML = `
                <div class="dm-source-title">${escapeHtml(m.animeTitle || '已加载弹幕')}</div>
                <div class="dm-source-sub">
                    ${srcBadge}${modeBadge}
                    <span>${escapeHtml(m.episodeTitle || '')}</span>
                    <span style="color:#a5b4fc;font-weight:600;">${m.count} 条</span>
                </div>
            `;
        } else if (m.status === 'loading') {
            card.innerHTML = `
                <div class="dm-source-title">正在自动匹配弹幕...</div>
                <div class="dm-source-sub">
                    <span class="dm-pill">匹配中</span>
                    <span>等待期间也可直接调节下方字幕字号或手动搜索</span>
                </div>
            `;
        } else {
            card.innerHTML = `
                <div class="dm-source-title">当前未加载弹幕</div>
                <div class="dm-source-sub">
                    <span class="dm-pill empty">未匹配</span>
                    <span>请在下方输入剧名搜索，或直接粘贴爱优腾芒哔链接</span>
                </div>
            `;
        }
        const searchInput = document.getElementById('dm-search-input');
        if (searchInput && !searchInput.value) {
            const defaultKw = currentItemMeta.seriesName || currentItemMeta.name || '';
            if (defaultKw) searchInput.value = defaultKw;
        }
        const autoBtn = document.getElementById('dm-restore-auto-btn');
        if (autoBtn) {
            autoBtn.style.display = m.isManual ? 'inline-block' : 'none';
        }
    }

    // 2. 之前的 TODO: 现由 parseDanmakuData 处理response，继续往下

    // 解析获取到的 Bilibili 标准 XML 弹幕数据
    function parseDanmakuData(xmlString) {
        const comments = [];
        try {
            const parser = new DOMParser();
            const xmlDoc = parser.parseFromString(xmlString, "text/xml");
            if (xmlDoc.getElementsByTagName('parsererror').length) throw new Error('XML 格式无效');
            const dTags = xmlDoc.getElementsByTagName('d');

            for (let i = 0; i < dTags.length; i++) {
                const text = (dTags[i].textContent || '').trim();
                const p = dTags[i].getAttribute('p');
                if (!p || !text) continue;
                const attrs = p.split(',');
                const time = Number.parseFloat(attrs[0]);
                const type = Number.parseInt(attrs[1], 10);
                if (!Number.isFinite(time) || time < 0 || !Number.isFinite(type) || type === 7 || type === 8) continue;

                // Bilibili 颜色是 24 bit 十进制；越界值钳制，避免生成非法 CSS 色值。
                const colorDec = clampNumber(Number.parseInt(attrs[3], 10), 16777215, 0, 0xffffff);
                const color = `#${Math.round(colorDec).toString(16).padStart(6, '0')}`;
                let mode = 'rtl';
                if (type === 4) mode = 'bottom';
                else if (type === 5) mode = 'top';
                else if (type === 6) mode = 'ltr';
                comments.push({ text, time, mode, originalColor: color, style: { color } });
            }
            console.log(`[Danmaku Injector] 成功解析了 ${comments.length} 条弹幕`);
        } catch (e) {
            console.error('[Danmaku Injector] 解析弹幕 XML 失败:', e);
        }
        return comments;
    }

    function destroyDanmakuInstance() {
        if (danmakuInstance) {
            try {
                danmakuInstance.destroy();
            } catch (error) {
                console.warn('[Danmaku Injector] 销毁 Danmaku 引擎失败：', error);
            }
            danmakuInstance = null;
        }
    }

    function isPlaybackCurrent(playback) {
        return !!playback && activePlayback === playback &&
            playback.generation === playbackGeneration &&
            !playback.controller.signal.aborted &&
            document.body.contains(playback.video);
    }

    function removeHistogram() {
        const canvas = document.getElementById('danmaku-histogram-canvas');
        if (!canvas) return;
        if (canvas._ro) canvas._ro.disconnect();
        if (canvas._resizeHandler) window.removeEventListener('resize', canvas._resizeHandler);
        canvas.remove();
    }

    function syncDanmakuGeometry(playback) {
        if (!isPlaybackCurrent(playback) || !playback.container) return;
        const rect = playback.video.getBoundingClientRect();
        const container = playback.container;
        if (rect.width <= 0 || rect.height <= 0) {
            container.style.display = 'none';
            playback.hiddenByGeometry = true;
            if (danmakuInstance) danmakuInstance.hide();
            return;
        }
        const height = rect.height * (clampNumber(currentSettings.area, 100, 25, 100) / 100);
        Object.assign(container.style, {
            display: 'block', position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`,
            width: `${rect.width}px`, height: `${height}px`
        });
        if (playback.hiddenByGeometry) {
            playback.hiddenByGeometry = false;
            if (danmakuInstance && isDanmakuVisible) danmakuInstance.show();
        }
        if (danmakuInstance) danmakuInstance.resize();
    }

    function updateVideoDuration(playback) {
        if (!isPlaybackCurrent(playback)) return;
        const duration = playback.video.duration;
        if (Number.isFinite(duration) && duration > 0) {
            cachedVideoDuration = duration;
            injectDanmakuUI();
        }
    }

    function bindPlaybackEvents(playback) {
        const updateGeometry = () => syncDanmakuGeometry(playback);
        const updateDuration = () => updateVideoDuration(playback);
        playback.video.addEventListener('loadedmetadata', updateDuration);
        playback.video.addEventListener('durationchange', updateDuration);
        window.addEventListener('resize', updateGeometry, { passive: true });
        document.addEventListener('fullscreenchange', updateGeometry);
        playback.cleanupEvents = () => {
            playback.video.removeEventListener('loadedmetadata', updateDuration);
            playback.video.removeEventListener('durationchange', updateDuration);
            window.removeEventListener('resize', updateGeometry);
            document.removeEventListener('fullscreenchange', updateGeometry);
        };
        if (window.ResizeObserver) {
            playback.resizeObserver = new ResizeObserver(updateGeometry);
            playback.resizeObserver.observe(playback.video);
        }
        updateGeometry();
        updateDuration();
    }

    // 切集、离开播放页或失败时统一调用；初始化中的请求也会被 AbortController 立即取消。
    function cleanupDanmaku({ resetVideoState = true } = {}) {
        playbackGeneration++;
        const playback = activePlayback;
        activePlayback = null;
        if (playback) {
            playback.controller.abort();
            if (playback.retryTimer) clearTimeout(playback.retryTimer);
            if (playback.resizeObserver) playback.resizeObserver.disconnect();
            if (playback.cleanupEvents) playback.cleanupEvents();
        }
        destroyDanmakuInstance();
        const container = document.getElementById('custom-danmaku-container');
        if (container) {
            container.remove();
        }
        currentItemIdCache = null;
        originalCommentsCache = [];
        currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'idle' };
        currentItemMeta = { itemId: '', seriesName: '', name: '', season: 1, episode: 1, type: '', year: '' };
        cachedVideoDuration = 0;
        if (resetVideoState) timeOffset = 0;
        removeHistogram();
        removeDanmakuUI();
        removeDanmakuSourceToast();
    }

    function createDanmakuEngine(comments) {
        const playback = activePlayback;
        if (!isPlaybackCurrent(playback) || !playback.container || !comments.length || !window.Danmaku) return false;
        destroyDanmakuInstance();
        danmakuInstance = new window.Danmaku({
            container: playback.container,
            media: playback.video,
            comments: comments.slice().sort((a, b) => a.time - b.time),
            engine: 'dom'
        });
        danmakuInstance.speed = Number(currentSettings.speed);
        if (!isDanmakuVisible) danmakuInstance.hide();
        syncDanmakuGeometry(playback);
        applyVisualSettings();
        return true;
    }

    // danmaku@2 不支持安全地替换私有 comments；设置变化时重建，保留媒体、时间和显示开关。
    function recreateDanmakuEngine(comments) {
        const playback = activePlayback;
        if (!isPlaybackCurrent(playback)) return;
        if (!comments.length) {
            // 屏蔽词/密度过滤后没有可显示评论时，保留设置 UI 以便用户恢复筛选，
            // 但销毁旧引擎，避免旧评论继续显示。
            destroyDanmakuInstance();
            return;
        }
        const currentTime = playback.video.currentTime;
        if (createDanmakuEngine(comments) && Number.isFinite(currentTime)) {
            // 新实例读取同一 video 的 currentTime，不修改播放器进度。
            syncDanmakuGeometry(playback);
            injectDanmakuUI();
        }
    }

    // 创建或移除控制面板及按钮
    function removeDanmakuUI() {
        const wrapper = document.getElementById('danmaku-ui-wrapper');
        const toggle = document.getElementById('danmaku-toggle-btn');
        const settings = document.getElementById('danmaku-settings-btn');
        const panel = document.getElementById('danmaku-settings-panel');
        const backdrop = document.getElementById('danmaku-settings-backdrop');
        if (wrapper) wrapper.remove();
        if (toggle) toggle.remove();
        if (settings) settings.remove();
        if (panel) panel.remove();
        if (backdrop) backdrop.remove();
    }

    function createSettingsPanel() {
        if (document.getElementById('danmaku-settings-panel')) return;
        const panel = document.createElement('div');
        panel.id = 'danmaku-settings-panel';

        // 检测是否为移动设备 (宽度 <= 768px 或是触控设备标识)
        const isMobile = window.innerWidth <= 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

        if (!isMobile) {
            // 桌面端：融入原生组件体系 (Pattern 3)，彻底剥离强写死的固定位置
            panel.className = 'focuscontainer dialog actionsheet-not-fullscreen actionSheet';
            panel.style.cssText = 'position: fixed; margin: 0px; width: 390px; max-width: 92vw; z-index: 99999; display: none; box-sizing: border-box;';
        } else {
            // 移动端：完全使用特制 class 避开 Jellyfin JS 劫持
            panel.className = 'dm-mobile-panel';
        }

        // 利用 Web Component 的 is 属性和原生 class，让桌面端表单组件彻底原生化
        const selectClass = isMobile ? '' : 'emby-select-withcolor emby-select';
        const inputClass  = isMobile ? '' : 'emby-input';
        const btnClass    = isMobile ? 'dm-setting-btn' : 'raised emby-button';
        const isSelect    = isMobile ? '' : 'is="emby-select"';
        const isInput     = isMobile ? '' : 'is="emby-input"';
        const isBtn       = isMobile ? '' : 'is="emby-button"';

        const innerHTML = `
            <div class="${isMobile ? '' : 'actionSheetContent'}" style="${isMobile ? 'display:flex; flex-direction:column; height:100%;' : 'box-sizing: border-box;'}">
                <div style="display:flex; justify-content:space-between; align-items:center; padding: ${isMobile ? '0 4px 10px 4px' : '12px 14px 10px 14px'}; box-sizing: border-box;">
                    <h3 style="margin: 0; font-size: 1.15em; font-weight: 600; color:#fff;">弹幕与字幕控制</h3>
                    <button id="danmaku-settings-reset" class="dm-action-btn secondary" style="padding:4px 10px; font-size:12px;">重置样式</button>
                </div>
                <div class="dm-tabs">
                    <button id="dm-tab-source" class="dm-tab-btn active" type="button">弹幕源 / 切换</button>
                    <button id="dm-tab-style" class="dm-tab-btn" type="button">字幕 / 弹幕样式</button>
                </div>
                <div class="${isMobile ? 'dm-scroll-container' : 'actionSheetScroller scrollY'}" style="${isMobile ? '' : 'max-height: 58vh; overflow-y: auto; padding: 12px 14px 14px 14px; box-sizing: border-box;'}">
                    <!-- TAB 1: 当前弹幕来源 & 手动搜索切换 -->
                    <div id="dm-pane-source">
                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                            <span class="dm-section-label" style="margin:0;">当前弹幕</span>
                            <button id="dm-restore-auto-btn" class="dm-action-btn secondary" type="button" style="display:none; padding:2px 8px; font-size:11px;">恢复自动匹配</button>
                        </div>
                        <div id="dm-current-source-card" class="dm-source-card"></div>

                        <div class="dm-section-label">搜索 / 切换弹幕源（或粘贴视频链接）</div>
                        <div class="dm-search-bar">
                            <input type="text" id="dm-search-input" class="dm-search-input" placeholder="输入剧名搜索，或粘贴爱优腾芒哔链接">
                            <button id="dm-search-btn" class="dm-action-btn" type="button">搜索</button>
                        </div>
                        <div id="dm-search-status" style="font-size:12px; color:rgba(255,255,255,0.65); margin-bottom:6px;"></div>
                        <div id="dm-search-results" class="dm-results-box"></div>
                    </div>

                    <!-- TAB 2: 字幕字号 & 弹幕样式 -->
                    <div id="dm-pane-style" style="display:none;">
                        <div class="dm-section-label" style="margin-top:0;">视频字幕（Web 软字幕实时生效）</div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">字幕大小</div>
                            <div style="display:flex; align-items:center; gap:8px;">
                                <input type="range" id="dm-sub-scale" min="50" max="200" step="5" value="100" style="width:120px; margin:0;">
                                <span id="dm-sub-scale-val" class="dm-val-tag">100%</span>
                            </div>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">字幕位置</div>
                            <div style="display:flex; align-items:center; gap:8px;">
                                <input type="range" id="dm-sub-bottom" min="-15" max="25" step="1" value="0" style="width:120px; margin:0;">
                                <span id="dm-sub-bottom-val" class="dm-val-tag">0%</span>
                            </div>
                        </div>

                        <div class="dm-section-label">弹幕外观与行为</div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕字号</div>
                            <div style="display:flex; align-items:center; gap:8px;">
                                <input type="range" id="dm-fontsize" min="12" max="48" step="2" value="24" style="width:120px; margin:0;">
                                <span id="dm-fontsize-val" class="dm-val-tag">24px</span>
                            </div>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">透明度</div>
                            <div style="display:flex; align-items:center; gap:8px;">
                                <input type="range" id="dm-opacity" min="0.1" max="1" step="0.1" value="1" style="width:120px; margin:0;">
                                <span id="dm-opacity-val" class="dm-val-tag">100%</span>
                            </div>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕字体</div>
                            <select id="dm-fontfamily" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="'Smiley Sans', sans-serif">得意黑 (Smiley Sans)</option>
                                <option value="sans-serif">默认 (无衬线)</option>
                                <option value="'Microsoft YaHei', sans-serif">微软雅黑</option>
                                <option value="KaiTi, serif">楷体</option>
                                <option value="SimSun, serif">宋体</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">显示区域</div>
                            <select id="dm-area" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="100">全部 (100%)</option>
                                <option value="75">偏上 (75%)</option>
                                <option value="50">半屏 (50%)</option>
                                <option value="25">顶部 (25%)</option>
                            </select>
                        </div>
                        ${!isMobile ? `
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">高能进度条 (<span id="dm-histogram-height-label">24px</span>)</div>
                            <input type="range" id="dm-histogram-height" min="0" max="48" step="4" value="24" style="width:145px; margin:0;">
                        </div>
                        ` : ''}
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕防重叠</div>
                            <select id="dm-prevent-overlap" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="1">开启 (推荐)</option>
                                <option value="0">关闭</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕密度</div>
                            <div style="display:flex; align-items:center; gap:8px;">
                                <input type="range" id="dm-density" min="0" max="100" step="10" value="100" style="width:120px; margin:0;">
                                <span id="dm-density-val" class="dm-val-tag">100%</span>
                            </div>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕颜色</div>
                            <select id="dm-base-color" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="original">原色</option>
                                <option value="#ffffff">纯白</option>
                                <option value="#ff4d4f">红</option>
                                <option value="#faad14">黄</option>
                                <option value="#52c41a">绿</option>
                                <option value="#1890ff">蓝</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">炫酷风格</div>
                            <select id="dm-color-style" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="default">标准</option>
                                <option value="cyberpunk">赛博朋克</option>
                                <option value="matrix">黑客帝国</option>
                                <option value="rainbow">幻彩流光</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">弹幕速度</div>
                            <select id="dm-speed" style="width:145px; margin:0;" class="${selectClass}" ${isSelect}>
                                <option value="96">慢</option>
                                <option value="144">标准</option>
                                <option value="200">快</option>
                                <option value="280">极快</option>
                            </select>
                        </div>
                        <div class="dm-setting-row">
                            <div style="font-size:13.5px;">时间偏移(秒)</div>
                            <div style="display:flex; align-items:center; gap:4px;">
                                <button id="dm-timeoffset-dec" class="dm-action-btn secondary" type="button" style="padding:3px 8px;">-</button>
                                <input type="text" id="dm-timeoffset" value="+0" style="width:52px; text-align:center; padding:4px; border-radius:6px; border:1px solid rgba(255,255,255,0.16); background:rgba(0,0,0,0.3); color:#fff; font-size:12px;">
                                <button id="dm-timeoffset-inc" class="dm-action-btn secondary" type="button" style="padding:3px 8px;">+</button>
                            </div>
                        </div>
                        <div class="dm-setting-row" style="flex-direction:column; align-items:flex-start; gap:6px; border-bottom:none;">
                            <div style="display:flex; justify-content:space-between; width:100%; align-items:center;">
                                <div style="font-size:13.5px;">屏蔽关键词 (每行一个)</div>
                                <span id="dm-blocklist-clear" class="dm-action-btn secondary" style="padding:2px 8px; font-size:11.5px; cursor:pointer;">清空</span>
                            </div>
                            <textarea id="dm-blocklist" rows="2" style="width:100%; resize:vertical; box-sizing:border-box; margin:0; padding:6px 8px; border-radius:8px; border:1px solid rgba(255,255,255,0.16); background:rgba(0,0,0,0.3); color:#fff; font-size:12.5px;"></textarea>
                        </div>
                    </div>
                </div>
            </div>
        `;

        // 引入原生播放器常用的“物理遮罩层”理念，继承原生点击背景关闭菜单的逻辑
        // [修复] 必须先于 Panel 插入 DOM，确保遮罩层永远压在面板底部
        if (!document.getElementById('danmaku-settings-backdrop')) {
            const backdrop = document.createElement('div');
            backdrop.id = 'danmaku-settings-backdrop';
            // [修复] 彻底剥离原生 class，防止 Jellyfin 全局 CSS (如最高级的 z-index) 导致遮罩反盖在面板上方
            backdrop.style.position = 'fixed';
            backdrop.style.top = '0';
            backdrop.style.left = '0';
            backdrop.style.width = '100%';
            backdrop.style.height = '100%';
            backdrop.style.zIndex = '99998'; // 处于面板(99999)之下，播放器画面之上
            backdrop.style.background = 'rgba(0,0,0,0.4)'; // 手动补充原本 class 带有的半透明暗化遮罩
            backdrop.style.display = 'none';
            document.body.appendChild(backdrop);

            backdrop.onclick = () => {
                // 点击遮罩层时，仅隐藏面板与遮罩，事件会被物理阻挡，不会触及视频
                const btn = document.getElementById('danmaku-settings-btn');
                if (btn) btn.click();
            };
        }

        // 避免重复包裹 actionSheetContent 导致 padding 嵌套溢出
        panel.innerHTML = innerHTML;
        document.body.appendChild(panel);

        // 全面拦截面板内的所有交互事件，形成“事件黑洞”，防止泄漏到播放器底层被误认为单击（导致暂停）或滑动
        const stopProp = (e) => e.stopPropagation();
        // 面板内支持完整手柄（Jellyfin gamepadtokey: keyCode 37/38/39/40/13/27）与键盘方向键导航
        function getPanelFocusables(targetPanel) {
            if (!targetPanel) return [];
            const nodes = Array.from(targetPanel.querySelectorAll(
                'button, input, select, textarea, .dm-result-item[tabindex="0"], #dm-blocklist-clear'
            ));
            return nodes.filter((el) => {
                if (el.disabled) return false;
                if (el.offsetParent === null) return false;
                const st = window.getComputedStyle(el);
                return st.display !== 'none' && st.visibility !== 'hidden';
            });
        }

        const blocklistClearBtn = document.getElementById('dm-blocklist-clear');
        if (blocklistClearBtn) blocklistClearBtn.tabIndex = 0;

        function closeSettingsPanel(targetPanel) {
            if (!targetPanel) return;
            const bg = document.getElementById('danmaku-settings-backdrop');
            const isMob = targetPanel.classList.contains('dm-mobile-panel');
            targetPanel.style.display = 'none';
            if (!isMob) {
                targetPanel.classList.remove('opened');
                targetPanel.style.animation = '';
            }
            if (bg) {
                bg.style.display = 'none';
                if (!isMob) bg.classList.remove('dialogBackdropOpened');
            }
            const btn = document.getElementById('danmaku-settings-btn');
            if (btn && btn.offsetParent !== null) {
                setTimeout(() => { try { btn.focus(); } catch (_) {} }, 30);
            }
        }

        if (!window.__dmGamepadKeyHandlerBound) {
            window.__dmGamepadKeyHandlerBound = true;
            window.addEventListener('keydown', (e) => {
                const p = document.getElementById('danmaku-settings-panel');
                if (!p || p.style.display === 'none' || p.style.display === '') return;

                const kc = e.keyCode || e.which || 0;
                const key = String(e.key || '');
                const isUp = kc === 38 || key === 'ArrowUp' || /Up$/i.test(key);
                const isDown = kc === 40 || key === 'ArrowDown' || /Down$/i.test(key);
                const isLeft = kc === 37 || key === 'ArrowLeft' || /Left$/i.test(key);
                const isRight = kc === 39 || key === 'ArrowRight' || /Right$/i.test(key);
                const isEnter = kc === 13 || key === 'Enter' || key === 'GamepadA';
                const isBack = kc === 27 || key === 'Escape' || key === 'GamepadB' || (kc === 8 && key !== 'Process');

                const active = document.activeElement;
                const isTextInput = active && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && active.type === 'text'));

                if (isBack && (!isTextInput || kc === 27 || key === 'Escape' || key === 'GamepadB')) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeSettingsPanel(p);
                    return;
                }

                if (!isUp && !isDown && !isLeft && !isRight && !isEnter) {
                    if (p.contains(active)) e.stopPropagation();
                    return;
                }

                const focusables = getPanelFocusables(p);
                if (!focusables.length) return;
                let idx = focusables.indexOf(active);

                // 如果焦点还在面板外面，按任意方向键立即把焦点拉进面板第一项
                if (idx === -1) {
                    e.preventDefault();
                    e.stopPropagation();
                    focusables[0].focus();
                    focusables[0].scrollIntoView({ block: 'nearest' });
                    return;
                }

                if (isUp || isDown) {
                    e.preventDefault();
                    e.stopPropagation();
                    const nextIdx = isDown
                        ? (idx + 1) % focusables.length
                        : (idx - 1 + focusables.length) % focusables.length;
                    focusables[nextIdx].focus();
                    focusables[nextIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    return;
                }

                if (isLeft || isRight) {
                    if (isTextInput) {
                        e.stopPropagation();
                        return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    const dir = isRight ? 1 : -1;

                    // 1. Tab 按钮左右直接切换标签页
                    if (active.id === 'dm-tab-source' || active.id === 'dm-tab-style') {
                        const targetTab = active.id === 'dm-tab-source' ? document.getElementById('dm-tab-style') : document.getElementById('dm-tab-source');
                        if (targetTab) {
                            targetTab.click();
                            targetTab.focus();
                        }
                        return;
                    }
                    // 2. 滑块（字幕大小、字幕位置、弹幕字号、透明度、密度、直方图）左右直接增减！
                    if (active.tagName === 'INPUT' && active.type === 'range') {
                        const step = parseFloat(active.step) || 1;
                        const min = parseFloat(active.min);
                        const max = parseFloat(active.max);
                        const cur = parseFloat(active.value);
                        const next = Math.min(max, Math.max(min, Math.round((cur + dir * step) * 1000) / 1000));
                        if (next !== cur) {
                            active.value = String(next);
                            active.dispatchEvent(new Event('input', { bubbles: true }));
                            active.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                        return;
                    }
                    // 3. 下拉框（弹幕字体、显示区域、颜色、风格、速度）左右直接循环切换选项，不用点开原生下拉菜单！
                    if (active.tagName === 'SELECT') {
                        const len = active.options.length;
                        if (len > 0) {
                            active.selectedIndex = (active.selectedIndex + dir + len) % len;
                            active.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                        return;
                    }
                    // 4. 分集网格或普通按钮左右移动焦点
                    const nextIdx = Math.min(focusables.length - 1, Math.max(0, idx + dir));
                    focusables[nextIdx].focus();
                    focusables[nextIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    return;
                }

                if (isEnter) {
                    if (isTextInput) {
                        // 搜索框内按确认直接触发搜索
                        if (active.id === 'dm-search-input') {
                            e.preventDefault();
                            e.stopPropagation();
                            const sb = document.getElementById('dm-search-btn');
                            if (sb) sb.click();
                        } else {
                            e.stopPropagation();
                        }
                        return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    if (active.tagName === 'SELECT') {
                        const len = active.options.length;
                        if (len > 0) {
                            active.selectedIndex = (active.selectedIndex + 1) % len;
                            active.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                    } else if (typeof active.click === 'function') {
                        active.click();
                    }
                }
            }, true);
        }

        // 全面拦截面板内的指针/鼠标/滚轮事件，防止泄漏到播放器底层被误认为单击暂停
        ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mousemove', 'mouseup', 'click', 'wheel'].forEach(evt => {
            panel.addEventListener(evt, stopProp);
        });

        // 更新面板UI匹配当前状态
        function updateUIValues() {
            document.getElementById('dm-opacity').value = currentSettings.opacity;
            document.getElementById('dm-opacity-val').textContent = Math.round(Number(currentSettings.opacity) * 100) + '%';
            document.getElementById('dm-fontsize').value = currentSettings.fontSize;
            document.getElementById('dm-fontsize-val').textContent = currentSettings.fontSize + 'px';
            document.getElementById('dm-fontfamily').value = currentSettings.fontFamily;
            document.getElementById('dm-area').value = currentSettings.area;
            const dens = currentSettings.density !== undefined ? currentSettings.density : 100;
            document.getElementById('dm-density').value = dens;
            document.getElementById('dm-density-val').textContent = dens + '%';
            const poSel = document.getElementById('dm-prevent-overlap');
            if (poSel) poSel.value = currentSettings.preventOverlap !== false ? '1' : '0';
            document.getElementById('dm-speed').value = currentSettings.speed;
            document.getElementById('dm-base-color').value = currentSettings.baseColor;
            document.getElementById('dm-color-style').value = currentSettings.style;
            document.getElementById('dm-blocklist').value = currentSettings.blocklist;
            document.getElementById('dm-timeoffset').value = timeOffset >= 0 ? '+' + timeOffset : timeOffset;
            document.getElementById('dm-sub-scale').value = currentSettings.subtitleScale;
            document.getElementById('dm-sub-scale-val').textContent = currentSettings.subtitleScale + '%';
            document.getElementById('dm-sub-bottom').value = currentSettings.subtitleBottom;
            document.getElementById('dm-sub-bottom-val').textContent = currentSettings.subtitleBottom + '%';
            if (!isMobile) {
                document.getElementById('dm-histogram-height').value = currentSettings.histogramHeight;
                document.getElementById('dm-histogram-height-label').textContent =
                    currentSettings.histogramHeight === 0 ? '关闭' : currentSettings.histogramHeight + 'px';
            }
            updateDanmakuSourceCardUI();
        }
        updateUIValues();

        // Tab 切换
        const tabSource = document.getElementById('dm-tab-source');
        const tabStyle = document.getElementById('dm-tab-style');
        const paneSource = document.getElementById('dm-pane-source');
        const paneStyle = document.getElementById('dm-pane-style');
        function switchTab(which) {
            const isSrc = which === 'source';
            tabSource.classList.toggle('active', isSrc);
            tabStyle.classList.toggle('active', !isSrc);
            paneSource.style.display = isSrc ? 'block' : 'none';
            paneStyle.style.display = isSrc ? 'none' : 'block';
        }
        tabSource.onclick = () => switchTab('source');
        tabStyle.onclick = () => switchTab('style');

        // 弹幕防重叠开关 + 字号/区域/速度变更防抖重算防重叠轨道
        let overlapRecalcTimer = null;
        const scheduleOverlapRecalc = () => {
            if (currentSettings.preventOverlap === false) return;
            clearTimeout(overlapRecalcTimer);
            overlapRecalcTimer = setTimeout(reloadDanmakuData, 220);
        };
        const poSel = document.getElementById('dm-prevent-overlap');
        if (poSel) {
            poSel.onchange = (e) => {
                currentSettings.preventOverlap = e.target.value === '1';
                window.__dmPreventOverlap = currentSettings.preventOverlap;
                saveSettings();
                reloadDanmakuData();
            };
        }

        // 字幕实时字号 & 抬高调节
        document.getElementById('dm-sub-scale').oninput = (e) => {
            currentSettings.subtitleScale = Number(e.target.value);
            document.getElementById('dm-sub-scale-val').textContent = currentSettings.subtitleScale + '%';
            saveSettings();
            applySubtitleOverrideStyles();
        };
        document.getElementById('dm-sub-bottom').oninput = (e) => {
            currentSettings.subtitleBottom = Number(e.target.value);
            document.getElementById('dm-sub-bottom-val').textContent = currentSettings.subtitleBottom + '%';
            saveSettings();
            applySubtitleOverrideStyles();
        };

        // 手动搜索 & 切换弹幕源/剧集
        const searchInput = document.getElementById('dm-search-input');
        const searchBtn = document.getElementById('dm-search-btn');
        const searchStatus = document.getElementById('dm-search-status');
        const searchResults = document.getElementById('dm-search-results');

        async function runManualSearch() {
            const kw = (searchInput.value || '').trim();
            if (!kw) return;
            searchResults.innerHTML = '';

            // 支持直接粘贴爱优腾芒哔等播放链接拉取弹幕
            if (/^https?:\/\//i.test(kw)) {
                searchStatus.textContent = '正在解析视频链接弹幕...';
                try {
                    const u = new URL(getOnlineApiUrl('api/v2/comment'));
                    u.searchParams.set('url', kw);
                    u.searchParams.set('format', 'xml');
                    const comments = await fetchAndParseDanmakuFromUrl(u.toString(), { retry: true });
                    const meta = {
                        animeTitle: '自定义视频链接',
                        episodeTitle: kw.slice(0, 48),
                        source: 'url',
                        episodeId: '',
                        isManual: true
                    };
                    if (comments.length && currentItemMeta.itemId) {
                        saveManualOverride(currentItemMeta.itemId, { ...meta, directUrl: kw });
                    }
                    await hotSwapDanmakuComments(comments, meta);
                    searchStatus.textContent = comments.length ? `解析成功：共 ${comments.length} 条弹幕` : '该链接未获取到弹幕';
                } catch (err) {
                    searchStatus.textContent = '链接解析失败：' + (err.message || err);
                }
                return;
            }

            searchStatus.textContent = `正在全网搜索“${kw}”...`;
            try {
                const u = new URL(getOnlineApiUrl('api/v2/search/anime'));
                u.searchParams.set('keyword', kw);
                const resp = await fetchWithTimeout(u.toString(), { timeout: 15000 });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();
                const animes = Array.isArray(data?.animes) ? data.animes : [];
                if (!animes.length) {
                    searchStatus.textContent = '未搜索到匹配剧集，建议精简关键词或直接粘贴平台播放链接';
                    return;
                }
                searchStatus.textContent = `找到 ${animes.length} 个来源，点击展开选集：`;
                animes.forEach((anime) => {
                    const row = document.createElement('div');
                    row.className = 'dm-result-item';
                    row.tabIndex = 0;
                    row.setAttribute('role', 'button');
                    const src = anime.source || extractSourcePlatform(anime.animeTitle);
                    row.innerHTML = `
                        <div style="font-size:13px;font-weight:600;color:#fff;">${escapeHtml(anime.animeTitle)}</div>
                        <div style="display:flex;gap:6px;align-items:center;margin-top:4px;font-size:11.5px;color:rgba(255,255,255,0.68);">
                            ${src ? `<span class="dm-pill">${escapeHtml(src)}</span>` : ''}
                            <span>${anime.typeDescription ? escapeHtml(anime.typeDescription) : ''}</span>
                            ${anime.episodeCount ? `<span>共 ${anime.episodeCount} 集</span>` : ''}
                        </div>
                        <div class="dm-ep-container"></div>
                    `;
                    row.onclick = async () => {
                        const epBox = row.querySelector('.dm-ep-container');
                        if (epBox.dataset.loaded === '1') {
                            epBox.style.display = epBox.style.display === 'none' ? 'block' : 'none';
                            return;
                        }
                        epBox.innerHTML = '<div style="font-size:12px;color:#a5b4fc;margin-top:6px;">加载剧集列表中...</div>';
                        try {
                            const bResp = await fetchWithTimeout(getOnlineApiUrl(`api/v2/bangumi/${encodeURIComponent(String(anime.animeId))}`), { timeout: 15000 });
                            if (!bResp.ok) throw new Error(`HTTP ${bResp.status}`);
                            const bData = await bResp.json();
                            const eps = Array.isArray(bData?.bangumi?.episodes) ? bData.bangumi.episodes : [];
                            if (!eps.length) {
                                epBox.innerHTML = '<div style="font-size:12px;color:#fca5a5;margin-top:6px;">该源暂无可选分集</div>';
                                return;
                            }
                            epBox.dataset.loaded = '1';
                            const grid = document.createElement('div');
                            grid.className = 'dm-ep-grid';
                            const curEpNum = String(currentItemMeta.episode || '');
                            eps.forEach((ep) => {
                                const btn = document.createElement('button');
                                btn.type = 'button';
                                btn.className = 'dm-ep-btn';
                                const isCur = String(ep.episodeId) === String(currentDanmakuMeta.episodeId) ||
                                    (currentItemMeta.type === 'Episode' && String(ep.episodeNumber || '') === curEpNum);
                                if (isCur) btn.classList.add('active');
                                btn.title = ep.episodeTitle || `第${ep.episodeNumber}集`;
                                btn.textContent = ep.episodeTitle || `第 ${ep.episodeNumber} 集`;
                                btn.onclick = async (ev) => {
                                    ev.stopPropagation();
                                    searchStatus.textContent = `正在加载：${ep.episodeTitle || ep.episodeNumber}...`;
                                    try {
                                        const cUrl = new URL(getOnlineApiUrl(`api/v2/comment/${encodeURIComponent(String(ep.episodeId))}`));
                                        cUrl.searchParams.set('format', 'xml');
                                        cUrl.searchParams.set('duration', 'true');
                                        const comments = await fetchAndParseDanmakuFromUrl(cUrl.toString(), { retry: true });
                                        const meta = {
                                            animeTitle: anime.animeTitle,
                                            episodeTitle: ep.episodeTitle || `第${ep.episodeNumber}集`,
                                            source: src,
                                            episodeId: String(ep.episodeId),
                                            isManual: true
                                        };
                                        if (comments.length && currentItemMeta.itemId) {
                                            saveManualOverride(currentItemMeta.itemId, meta);
                                        }
                                        await hotSwapDanmakuComments(comments, meta);
                                        searchStatus.textContent = comments.length
                                            ? `已切换到：${meta.episodeTitle} (${comments.length} 条)`
                                            : '该分集暂无弹幕，请尝试其他平台源';
                                    } catch (e2) {
                                        searchStatus.textContent = '加载弹幕失败：' + (e2.message || e2);
                                    }
                                };
                                grid.appendChild(btn);
                            });
                            epBox.innerHTML = '';
                            epBox.appendChild(grid);
                        } catch (err) {
                            epBox.innerHTML = `<div style="font-size:12px;color:#fca5a5;margin-top:6px;">获取分集失败：${escapeHtml(err.message || err)}</div>`;
                        }
                    };
                    searchResults.appendChild(row);
                });
            } catch (err) {
                searchStatus.textContent = '搜索失败：' + (err.message || err);
            }
        }

        searchBtn.onclick = runManualSearch;
        searchInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                runManualSearch();
            }
        };

        document.getElementById('dm-restore-auto-btn').onclick = async () => {
            if (!currentItemMeta.itemId) return;
            saveManualOverride(currentItemMeta.itemId, null);
            searchStatus.textContent = '正在恢复自动匹配...';
            try {
                const token = await waitForApiClient();
                const headers = token ? { Authorization: `MediaBrowser Token="${token}"` } : {};
                const online = await fetchDanmakuFromOnlineApi(currentItemMeta.itemId, headers, activePlayback?.controller?.signal, { ignoreOverride: true });
                const comments = Array.isArray(online) ? online : (online?.comments || []);
                await hotSwapDanmakuComments(comments, { ...currentDanmakuMeta, isManual: false });
                searchStatus.textContent = comments.length ? `已恢复自动匹配 (${comments.length} 条)` : '自动匹配未找到弹幕';
            } catch (err) {
                searchStatus.textContent = '恢复自动匹配失败：' + (err.message || err);
            }
        };

        // 一键重置
        document.getElementById('danmaku-settings-reset').onclick = () => {
            currentSettings = { ...DEFAULT_SETTINGS };
            timeOffset = DEFAULT_SETTINGS.timeOffset || 0;
            saveSettings();
            updateUIValues();
            applySubtitleOverrideStyles();
            applyVisualSettings();
            reloadDanmakuData();
            // 重绘直方图
            const canvas = document.getElementById('danmaku-histogram-canvas');
            if (canvas && cachedVideoDuration > 0) {
                drawHistogramCanvas(canvas, cachedVideoDuration);
            }
        };

        // 绑定用户输入事件
        document.getElementById('dm-opacity').oninput = (e) => {
            currentSettings.opacity = e.target.value;
            document.getElementById('dm-opacity-val').textContent = Math.round(Number(e.target.value) * 100) + '%';
            saveSettings(); applyVisualSettings();
        };
        document.getElementById('dm-fontsize').oninput = (e) => {
            currentSettings.fontSize = e.target.value;
            document.getElementById('dm-fontsize-val').textContent = e.target.value + 'px';
            saveSettings(); applyVisualSettings(); scheduleOverlapRecalc();
        };
        document.getElementById('dm-fontfamily').onchange = (e) => {
            currentSettings.fontFamily = e.target.value; saveSettings(); applyVisualSettings();
        };
        document.getElementById('dm-area').onchange = (e) => {
            currentSettings.area = e.target.value; saveSettings(); applyVisualSettings(); scheduleOverlapRecalc();
        };
        if (!isMobile) {
            document.getElementById('dm-histogram-height').oninput = (e) => {
                const h = parseInt(e.target.value, 10);
                currentSettings.histogramHeight = h;
                saveSettings();
                document.getElementById('dm-histogram-height-label').textContent = h === 0 ? '关闭' : h + 'px';
                // 即时更新直方图：0=隐藏，>0=显示并刷新位置
                const canvas = document.getElementById('danmaku-histogram-canvas');
                if (!canvas) return;
                if (h === 0) {
                    canvas.style.display = 'none';
                } else {
                    // 确保 canvas 显示出来
                    canvas.style.display = 'block';
                    canvas.style.height = h + 'px';
                    const sliderContainer = document.querySelector('.sliderContainer.mdl-slider-container');
                    if (sliderContainer) {
                        const rect = sliderContainer.getBoundingClientRect();
                        if (rect.width > 0 && rect.height > 0) {
                            canvas.style.left = rect.left + 'px';
                            canvas.style.width = rect.width + 'px';
                            canvas.style.top = (rect.top - h) + 'px';
                        }
                    }
                    // 重新绘制以适应新高度
                    if (cachedVideoDuration > 0) {
                        drawHistogramCanvas(canvas, cachedVideoDuration);
                    }
                }
            };
        }
        document.getElementById('dm-density').oninput = (e) => {
            document.getElementById('dm-density-val').textContent = e.target.value + '%';
        };
        document.getElementById('dm-density').onchange = (e) => {
            currentSettings.density = parseInt(e.target.value);
            document.getElementById('dm-density-val').textContent = currentSettings.density + '%';
            saveSettings();
            reloadDanmakuData(); // 更改密度需要重新计算并投递弹幕数据
        };
        document.getElementById('dm-speed').onchange = (e) => {
            currentSettings.speed = parseInt(e.target.value); saveSettings(); applyVisualSettings();
        };

        // 时间偏移控制
        const timeOffsetInput = document.getElementById('dm-timeoffset');
        const updateTimeOffset = (newOffset) => {
            timeOffset = newOffset;
            timeOffsetInput.value = timeOffset >= 0 ? '+' + timeOffset : timeOffset;
            saveSettings();
            reloadDanmakuData();
            // 即时重绘直方图
            const canvas = document.getElementById('danmaku-histogram-canvas');
            if (canvas && cachedVideoDuration > 0) {
                drawHistogramCanvas(canvas, cachedVideoDuration);
            }
        };
        document.getElementById('dm-timeoffset-dec').onclick = () => {
            updateTimeOffset(parseFloat((timeOffset - 0.5).toFixed(1)));
        };
        document.getElementById('dm-timeoffset-inc').onclick = () => {
            updateTimeOffset(parseFloat((timeOffset + 0.5).toFixed(1)));
        };
        timeOffsetInput.onchange = () => {
            const val = parseFloat(timeOffsetInput.value);
            if (!isNaN(val)) {
                updateTimeOffset(parseFloat(val.toFixed(1)));
            } else {
                timeOffsetInput.value = timeOffset >= 0 ? '+' + timeOffset : timeOffset;
            }
        };
        // 阻止数字键等按键冒泡到视频播放器，确保输入框能正常接收
        timeOffsetInput.onkeydown = (e) => {
            // 数字键、负号、正号、句点、退格、删除、左右方向键、小数点
            if ((e.key >= '0' && e.key <= '9') || e.key === '-' || e.key === '+' || e.key === '.' ||
                e.key === 'Backspace' || e.key === 'Delete' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.stopPropagation();
            }
        };
        document.getElementById('dm-base-color').onchange = (e) => {
            currentSettings.baseColor = e.target.value;
            saveSettings();
            reloadDanmakuData(); // 颜色变更需要重算
        };
        document.getElementById('dm-color-style').onchange = (e) => {
            currentSettings.style = e.target.value;
            saveSettings();
            applyVisualSettings();
        };

        // 屏蔽词变更
        let blocklistTimer = null;
        document.getElementById('dm-blocklist').oninput = (e) => {
            currentSettings.blocklist = e.target.value;
            saveSettings();
            // 防抖动重算
            clearTimeout(blocklistTimer);
            blocklistTimer = setTimeout(reloadDanmakuData, 600);
        };
        document.getElementById('dm-blocklist-clear').onclick = () => {
            document.getElementById('dm-blocklist').value = '';
            currentSettings.blocklist = '';
            saveSettings();
            reloadDanmakuData();
        };
    }

    // 应用直接视觉更改（无需重载数据的项）
    // [重要] 已移到外层作用域，使其在 createSettingsPanel() 外部也可访问
    function applyVisualSettings() {
        const container = document.getElementById('custom-danmaku-container');
        const engine = danmakuInstance ? danmakuInstance.engine : null;

        if (container) {
            container.style.opacity = currentSettings.opacity;
            container.style.fontSize = currentSettings.fontSize + 'px';
            container.style.fontFamily = currentSettings.fontFamily;
            container.setAttribute('data-color-style', currentSettings.style);
        }
        if (danmakuInstance) {
            danmakuInstance.speed = parseInt(currentSettings.speed);
            // [重要] canvas 引擎不读取 DOM 样式，必须直接设置到 danmaku 实例
            if (engine === 'canvas') {
                danmakuInstance.fontSize = parseInt(currentSettings.fontSize);
                danmakuInstance.fontFamily = currentSettings.fontFamily;
                danmakuInstance.opacity = parseFloat(currentSettings.opacity);
            }
            danmakuInstance.resize();
        }
        if (activePlayback) syncDanmakuGeometry(activePlayback);
    }

    function createDanmakuButtons(btnClasses = '', isAttr = '', iconTag = 'i', iconClass = 'material-icons') {
        const toggleBtn = document.createElement('button');
        if (isAttr) toggleBtn.setAttribute('is', isAttr);
        toggleBtn.id = 'danmaku-toggle-btn';
        toggleBtn.className = btnClasses;
        toggleBtn.title = '弹幕开关';
        toggleBtn.setAttribute('aria-label', '弹幕开关');
        toggleBtn.style.display = 'block'; // 借鉴 jellysleep: 强制声明盒模型，解决 JMP(Qt) 渲染器丢失动态组件 display 属性导致按钮 0x0 隐形的 Bug
        toggleBtn.innerHTML = `<${iconTag} class="${iconClass}" style="color:${isDanmakuVisible ? 'inherit' : '#888'}; transition: color 0.2s;" aria-hidden="true">${isDanmakuVisible ? 'subtitles' : 'subtitles_off'}</${iconTag}>`;
        toggleBtn.onclick = (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (!danmakuInstance) {
                const sb = document.getElementById('danmaku-settings-btn');
                if (sb) sb.click();
                return;
            }
            isDanmakuVisible = !isDanmakuVisible;
            isDanmakuVisible ? danmakuInstance.show() : danmakuInstance.hide();
            const iconEl = toggleBtn.querySelector(iconTag);
            if (iconEl) {
                iconEl.style.color = isDanmakuVisible ? 'inherit' : '#888';
                iconEl.textContent = isDanmakuVisible ? 'subtitles' : 'subtitles_off';
            }
        };

        const settingsBtn = document.createElement('button');
        if (isAttr) settingsBtn.setAttribute('is', isAttr);
        settingsBtn.id = 'danmaku-settings-btn';
        settingsBtn.className = btnClasses;
        settingsBtn.title = '弹幕设置';
        settingsBtn.setAttribute('aria-label', '弹幕设置');
        settingsBtn.style.display = 'block'; // 借鉴 jellysleep: 确保按钮强行占据渲染空间
        settingsBtn.innerHTML = `<${iconTag} class="${iconClass}" aria-hidden="true">line_style</${iconTag}>`;
        settingsBtn.onclick = (e) => {
            e.stopPropagation();
            e.preventDefault();
            const p = document.getElementById('danmaku-settings-panel');
            const bg = document.getElementById('danmaku-settings-backdrop');
            const isMobile = p && p.classList.contains('dm-mobile-panel');

            if (p) {
                if (p.style.display === 'none' || p.style.display === '') {
                    updateDanmakuSourceCardUI();
                    p.style.display = isMobile ? 'flex' : 'block';
                    if (!isMobile) {
                        p.classList.add('opened');
                        p.style.animation = '140ms ease-out 0s 1 normal both running scaleup';
                        const btnRect = settingsBtn.getBoundingClientRect();
                        const panelWidth = p.offsetWidth || 390;
                        let leftPos = btnRect.left - panelWidth + btnRect.width;
                        if (leftPos < 12) leftPos = 12;
                        if (leftPos + panelWidth > window.innerWidth - 12) leftPos = Math.max(12, window.innerWidth - panelWidth - 12);
                        const bottomPos = Math.max(12, window.innerHeight - btnRect.top + 14);
                        p.style.left = leftPos + 'px';
                        p.style.top = 'auto';
                        p.style.bottom = bottomPos + 'px';
                    }
                    // 打开面板后立刻将焦点移入面板，手柄方向键立即可控
                    setTimeout(() => {
                        const activeTab = p.querySelector('.dm-tab-btn.active') || p.querySelector('button, input');
                        if (activeTab) { try { activeTab.focus(); } catch (_) {} }
                    }, 30);
                    if (bg) {
                        bg.style.display = 'block';
                        if (!isMobile) bg.classList.add('dialogBackdropOpened');
                    }
                } else {
                    p.style.display = 'none';
                    if (!isMobile) {
                        p.classList.remove('opened');
                        p.style.animation = '';
                    }
                    if (bg) {
                        bg.style.display = 'none';
                        if (!isMobile) bg.classList.remove('dialogBackdropOpened');
                    }
                }
            }
        };

        return { toggleBtn, settingsBtn };
    }

    function drawHistogramCanvas(canvas, duration) {
        if (!originalCommentsCache || originalCommentsCache.length === 0) return;

        // 动态读取当前 Jellyfin 进度条”已播放”部分的准确主题颜色
        const progressFill = document.querySelector('.mdl-slider-background-lower');
        const themeColor = progressFill ? window.getComputedStyle(progressFill).backgroundColor : '#00a4dc';

        // 将视频切分为 100 个时间桶
        const bucketsCount = 100;
        const buckets = new Array(bucketsCount).fill(0);
        let maxDensity = 0;

        // 应用时间偏移计算桶分布
        originalCommentsCache.forEach(c => {
            const shiftedTime = c.time + timeOffset;
            // 弹幕时间偏移后可能出现负数或超出视频时长，只统计在 [0, duration] 范围内的
            if (shiftedTime < 0 || shiftedTime > duration) return;
            const bucketIndex = Math.floor((shiftedTime / duration) * bucketsCount);
            if (bucketIndex >= 0 && bucketIndex < bucketsCount) {
                buckets[bucketIndex]++;
                if (buckets[bucketIndex] > maxDensity) {
                    maxDensity = buckets[bucketIndex];
                }
            }
        });

        const ctx = canvas.getContext('2d');
        const dpr = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();

        // 防止在元素隐藏 (display:none) 宽度为 0 时进行无用绘制
        if (rect.width === 0 || rect.height === 0) return;

        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        ctx.scale(dpr, dpr);

        ctx.clearRect(0, 0, rect.width, rect.height);
        ctx.fillStyle = themeColor;

        const barWidth = rect.width / bucketsCount;
        const gap = barWidth > 4 ? 2 : 1; // 柱间隙自适应

        ctx.shadowColor = themeColor;
        ctx.shadowBlur = 4; // 添加微微的泛光，匹配进度条质感

        if (maxDensity === 0) return; // 拦截无有效分发弹幕时的异常，防止出现被 0 除的情况

        for (let i = 0; i < bucketsCount; i++) {
            const density = buckets[i];
            if (density === 0) continue;

            // 使用平方根算法平滑过高的波峰，防止个别高潮导致其他柱子过矮
            const normalizedDensity = Math.sqrt(density) / Math.sqrt(maxDensity);
            const barHeight = normalizedDensity * (rect.height * 0.85); // 最大高度 85%，顶部留白

            const x = i * barWidth;
            const y = rect.height - barHeight;

            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(x + gap / 2, y, barWidth - gap, barHeight, [2, 2, 0, 0]); // 顶部带圆角
            } else {
                ctx.fillRect(x + gap / 2, y, barWidth - gap, barHeight); // 降级兼容
            }
            ctx.fill();
        }
        ctx.shadowBlur = 0; // 重置阴影避免溢出
    }

    function renderHistogram(sliderContainer, duration) {
        let canvas = document.getElementById('danmaku-histogram-canvas');
        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.id = 'danmaku-histogram-canvas';

            // 【核心重构：零侵入设计】不再干预 sliderContainer 的内部子节点。
            // 挂载到 body，利用 fixed 绝对定位实现视觉悬浮，彻底根除破坏 React 虚拟 DOM 导致的 JMP 客户端卡死。
            Object.assign(canvas.style, {
                position: 'fixed',
                pointerEvents: 'none',
                opacity: '0.6',
                zIndex: '9999' // 确保在原生 OSD 控件层之上
            });

            document.body.appendChild(canvas);

            // 动态同步坐标，幽灵贴靠在进度条上方
            const syncPosition = () => {
                if (!document.body.contains(sliderContainer)) return;
                const rect = sliderContainer.getBoundingClientRect();
                // 如果进度条处于隐藏状态，或直方图高度为0（关闭），直方图同步消失
                if (rect.width === 0 || rect.height === 0 || window.getComputedStyle(sliderContainer).display === 'none') {
                    canvas.style.display = 'none';
                    return;
                }
                const h = currentSettings.histogramHeight;
                if (h === 0) {
                    canvas.style.display = 'none';
                    return;
                }
                canvas.style.display = 'block';
                canvas.style.left = rect.left + 'px';
                canvas.style.width = rect.width + 'px';
                canvas.style.top = (rect.top - h) + 'px'; // 精准置于进度条顶部上方 h px 处
                canvas.style.height = h + 'px';
            };

            // 监听容器大小改变 (解决 OSD UI 面板隐藏显示、窗口缩放导致分辨率变糊的情况)
            if (window.ResizeObserver) {
                const ro = new ResizeObserver(() => {
                    syncPosition();
                    const rect = canvas.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) {
                        if (currentSettings.histogramHeight > 0) {
                            drawHistogramCanvas(canvas, duration);
                        }
                    }
                });
                ro.observe(sliderContainer);
                canvas._ro = ro; // 挂载到DOM元素以便销毁时释放
                syncPosition();
                if (currentSettings.histogramHeight > 0) drawHistogramCanvas(canvas, duration);
            } else {
                const resizeHandler = () => {
                    if (document.getElementById('danmaku-histogram-canvas')) {
                        syncPosition();
                        if (currentSettings.histogramHeight > 0) {
                            drawHistogramCanvas(canvas, duration);
                        }
                    }
                };
                window.addEventListener('resize', resizeHandler, { passive: true });
                canvas._resizeHandler = resizeHandler; // 挂载引用供清理时解绑

                syncPosition();
                if (currentSettings.histogramHeight > 0) {
                    drawHistogramCanvas(canvas, duration);
                }
            }
        }
    }

    function injectDanmakuUI() {
        // 常驻 OSD 入口：只要处于视频播放页（activePlayback 存在）就挂载按钮与设置面板，确保无弹幕或匹配中也能调字幕与手动搜弹幕
        if (!activePlayback) return;

        // 检测是否为移动设备
        const isMobile = window.innerWidth <= 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

        // ====== 直方图注入逻辑 (仅限桌面端，且已开启) ======
        if (!isMobile && originalCommentsCache.length > 0 && ENABLE_HISTOGRAM) {
            const sliderContainer = document.querySelector('.sliderContainer.mdl-slider-container');
            const existingCanvas = document.getElementById('danmaku-histogram-canvas');
            if (sliderContainer) {
                // 若已成功获取时长，且 Canvas 尚未创建，则渲染
                if (cachedVideoDuration > 0) {
                    if (!existingCanvas) {
                        renderHistogram(sliderContainer, cachedVideoDuration);
                    } else {
                        // Canvas 已存在但可能处于隐藏状态（sliderContainer 之前不可见时被 syncPosition 隐藏）
                        // 需要主动触发一次 syncPosition 使其重新显示
                        const rect = sliderContainer.getBoundingClientRect();
                        const h = currentSettings.histogramHeight;
                        if (rect.width > 0 && rect.height > 0 && window.getComputedStyle(sliderContainer).display !== 'none' && h > 0) {
                            existingCanvas.style.display = 'block';
                            existingCanvas.style.left = rect.left + 'px';
                            existingCanvas.style.width = rect.width + 'px';
                            existingCanvas.style.top = (rect.top - h) + 'px';
                            existingCanvas.style.height = h + 'px';
                            drawHistogramCanvas(existingCanvas, cachedVideoDuration);
                        } else if (h === 0) {
                            existingCanvas.style.display = 'none';
                        }
                    }
                }
            }
        }

        // 移动端/安卓客户端修复：客户端通常会通过原生代码接管全屏，并用 CSS 永久隐藏网页端的全屏按钮（display: none）。
        // 如果弹幕按钮挂载到这个被永久隐藏的全屏按钮旁，就会导致短暂出现悬浮窗后，被立即移动到不可见的 OSD 容器中而彻底消失。
        // 对策：采用优先级降级查找锚点，优先寻找最稳定的“设置(齿轮)”按钮，其次“字幕”按钮，最后才是“全屏”按钮。
        const anchorQueries = [
            'button.btnVideoOsdSettings, button[data-action="osdsettings" i], button[title*="设置" i], button[title*="Settings" i]',
            'button.btnSubtitles, button[data-action="subtitles" i], button[title*="字幕" i]',
            'button.btnFullscreen, button[data-action="fullscreen" i], button[title*="全屏" i], button[title*="Full screen" i], button[title*="Fullscreen" i]',
            'button.btnAudio, button[title*="音频" i], button[title*="Audio" i]', // 音频轨按钮
            '.videoOsdBottom button[is="paper-icon-button-light"]' // 最通用的回退：兼容并截获控制栏上如 sleep timer 等其他插件的有效图标按钮
        ];

        let targetBtn = null;
        let fallbackTargetBtn = null;

        // 提取 Jellysleep 插件使用的目标容器，作为强制挂载的最强备选点
        const controlsContainer = document.querySelector('.videoOsdBottom .buttons.focuscontainer-x') || document.querySelector('.osdControls .buttons');

        for (const query of anchorQueries) {
            // 修复严重Bug：过滤掉我们自己注入的弹幕按钮。
            // 因为弹幕设置按钮的 title 是"弹幕设置"，会导致被当作原生设置按钮捕获。
            // 这会让程序误判挂载目标，从而触发销毁和重建，形成每秒出现又消失的无限闪烁死循环。
            const btns = Array.from(document.querySelectorAll(query)).filter(b => b.id !== 'danmaku-toggle-btn' && b.id !== 'danmaku-settings-btn');
            const visibleBtn = btns.find(b => b.offsetWidth > 0 || b.offsetHeight > 0);
            if (visibleBtn) {
                targetBtn = visibleBtn;
                break; // 找到真实可见的按钮，立即锁定
            }
            if (!fallbackTargetBtn && btns.length > 0) {
                fallbackTargetBtn = btns[0]; // 记录优先级最高的备用按钮（防 OSD 整体由于 display:none 隐藏时的判断失效）
            }
        }

        targetBtn = targetBtn || fallbackTargetBtn;

        const oldToggle = document.getElementById('danmaku-toggle-btn');
        const oldSettings = document.getElementById('danmaku-settings-btn');
        const oldWrapper = document.getElementById('danmaku-ui-wrapper'); // 兼容旧版以及兜底 Wrapper 清理

        if (!targetBtn) {
            // 采纳 Jellysleep 插件的注入策略：当特定锚点按钮隐藏时，直接找到底层控制栏容器强行推入
            if (controlsContainer) {
                if (oldToggle && oldToggle.parentNode === controlsContainer) return;
                
                if (oldToggle) oldToggle.remove();
                if (oldSettings) oldSettings.remove();
                if (oldWrapper) oldWrapper.remove();

                // 使用与 Jellysleep 相同的类名与组件属性，深度伪装成原生按钮，防止被 OSD 布局引擎踢出
                const { toggleBtn, settingsBtn } = createDanmakuButtons('autoSize paper-icon-button-light', 'paper-icon-button-light', 'span', 'xlargePaperIconButton material-icons');
                
                // 像 Jellysleep 一样，尝试插在 userRating 之前，或者直接追加到末尾
                const userRatingBtn = controlsContainer.querySelector('.btnUserRating');
                if (userRatingBtn) {
                    controlsContainer.insertBefore(settingsBtn, userRatingBtn);
                    controlsContainer.insertBefore(toggleBtn, userRatingBtn);
                } else {
                    controlsContainer.appendChild(settingsBtn);
                    controlsContainer.appendChild(toggleBtn);
                }
                createSettingsPanel();
                return;
            }

            // 当找不到目标按钮时，使用固定悬浮栏方式回退，避免按钮整套消失
            if (oldWrapper && oldWrapper.dataset.fallback === 'true') return;
            if (oldWrapper) oldWrapper.remove();
            if (oldToggle) oldToggle.remove();
            if (oldSettings) oldSettings.remove();

            const fallbackWrapper = document.createElement('div');
            fallbackWrapper.id = 'danmaku-ui-wrapper';
            fallbackWrapper.dataset.fallback = 'true';
            Object.assign(fallbackWrapper.style, {
                position: 'fixed',
                bottom: '80px',
                right: '20px',
                zIndex: '100000',
                display: 'flex',
                gap: '6px',
                pointerEvents: 'auto'
            });

            document.body.appendChild(fallbackWrapper);
            const { toggleBtn, settingsBtn } = createDanmakuButtons();
            fallbackWrapper.appendChild(settingsBtn);
            fallbackWrapper.appendChild(toggleBtn);
            // [关键修复] Fallback 路径同样需要调用 createSettingsPanel（它内部有防重保护）
            createSettingsPanel();
            return;
        }

        // 直接校验按钮在 DOM 里的顺序与位置：settingsBtn -> toggleBtn -> targetBtn
        if (oldToggle && oldToggle.nextElementSibling === targetBtn && oldSettings && oldSettings.nextElementSibling === oldToggle) {
            return; // 状态健康且位置完全正确，直接退出
        }

        // 弃用 display: contents 的 Wrapper 包裹器，彻底解决桌面端 Web 引擎渲染子元素凭空消失的 Bug
        if (oldToggle) oldToggle.remove();
        if (oldSettings) oldSettings.remove();
        if (oldWrapper) oldWrapper.remove();

        const buttonContainer = targetBtn.parentNode;

        // 获取目标按钮上的所有样式类，移除专属全屏类名，防止附加特定的 CSS 逻辑
        const btnClasses = targetBtn.className.replace(/\b(btnFullscreen|btnVideoOsdSettings|btnSubtitles|btnAudio)\b/ig, '').trim();
        const isAttr = targetBtn.getAttribute('is'); // 兼容 Web Component

        // 动态寻找内部的图标元素 (span 或 i)，兼容不同主题和版本的标签类型
        const targetIcon = targetBtn.querySelector('i, span.material-icons');
        const iconTag = targetIcon ? targetIcon.tagName.toLowerCase() : 'i';
        let iconClass = targetIcon ? targetIcon.className : 'material-icons';
        iconClass = iconClass.replace(/\b(fullscreen|settings|subtitles|audiotrack)\b/ig, '').trim(); // 防止复制了其它特定功能的 icon class

        const { toggleBtn, settingsBtn } = createDanmakuButtons(btnClasses, isAttr, iconTag, iconClass);

        // 采用倒序插入，确保 UI 上排布为：弹幕设置、弹幕开关、原生的锚点按钮
        buttonContainer.insertBefore(settingsBtn, targetBtn);
        buttonContainer.insertBefore(toggleBtn, targetBtn);

        createSettingsPanel();
    }

    // 4. 初始化和挂载弹幕：每次真实视频生命周期都有独立 generation 与 AbortController。
    async function initDanmaku(videoElement) {
        if (!videoElement || activePlayback) return;
        const playback = {
            generation: ++playbackGeneration,
            controller: new AbortController(),
            video: videoElement,
            itemId: null,
            container: null,
            completed: false,
            resizeObserver: null,
            cleanupEvents: null,
            retryTimer: null
        };
        activePlayback = playback;
        const signal = playback.controller.signal;
        // 立刻挂载 OSD 弹幕/字幕控制按钮，绝不等待后端弹幕匹配超时，确保 100% 视频立即可见
        currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'loading' };
        applySubtitleOverrideStyles();
        bindPlaybackEvents(playback);
        injectDanmakuUI();
        updateDanmakuSourceCardUI();

        try {
            let itemId = getCurrentItemId(videoElement);
            for (let attempt = 0; !itemId && attempt < 8; attempt++) {
                itemId = await fetchCurrentPlayingItemId(signal);
                if (!isPlaybackCurrent(playback)) return;
                if (itemId) {
                    console.log(`[Danmaku Injector] Sessions API 获取到 ItemId: ${itemId}`);
                    break;
                }
                await new Promise((resolve) => {
                    playback.retryTimer = setTimeout(resolve, 1500);
                });
                if (!isPlaybackCurrent(playback)) return;
                itemId = getCurrentItemId(videoElement);
            }
            if (!itemId) {
                console.warn('[Danmaku Injector] 无法自动识别当前视频 ItemId，保留 OSD 供手动搜弹幕与调字幕。');
                currentDanmakuMeta = { animeTitle: '', episodeTitle: '', source: '', episodeId: '', count: 0, isManual: false, status: 'empty' };
                playback.completed = true;
                updateDanmakuSourceCardUI();
                return;
            }

            playback.itemId = itemId;
            currentItemIdCache = itemId;
            console.log(`[Danmaku Injector] 初始化弹幕 (itemId=${itemId})`);
            const comments = await fetchDanmakuData(itemId, signal);
            if (!isPlaybackCurrent(playback) || playback.itemId !== itemId) return;
            if (!comments.length) {
                playback.completed = true;
                originalCommentsCache = [];
                updateDanmakuSourceCardUI();
                console.log('[Danmaku Injector] 自动匹配未获取到弹幕，已保留 OSD 按钮供手动搜索切换与字幕调节。');
                return;
            }

            await loadDanmakuLibrary();
            if (!isPlaybackCurrent(playback) || playback.itemId !== itemId) return;

            const container = document.createElement('div');
            container.id = 'custom-danmaku-container';
            Object.assign(container.style, {
                position: 'fixed', pointerEvents: 'none', zIndex: '999',
                opacity: String(currentSettings.opacity), fontSize: `${currentSettings.fontSize}px`,
                fontFamily: currentSettings.fontFamily
            });
            container.setAttribute('data-color-style', currentSettings.style);
            document.body.appendChild(container);
            playback.container = container;
            originalCommentsCache = comments;
            syncDanmakuGeometry(playback);
            if (!isPlaybackCurrent(playback)) return;
            if (!createDanmakuEngine(applySettingsToComments())) throw new Error('Danmaku 引擎创建失败');
            playback.completed = true;
            injectDanmakuUI();
            updateDanmakuSourceCardUI();
        } catch (error) {
            if (isAbortError(error)) return;
            console.error('[Danmaku Injector] 弹幕初始化出错:', error);
            if (isPlaybackCurrent(playback)) {
                destroyDanmakuInstance();
                if (playback.container) playback.container.remove();
                playback.container = null;
                if (playback.resizeObserver) playback.resizeObserver.disconnect();
                playback.resizeObserver = null;
                if (playback.cleanupEvents) playback.cleanupEvents();
                playback.cleanupEvents = null;
                originalCommentsCache = [];
                removeHistogram();
                removeDanmakuUI();
                removeDanmakuSourceToast();
                playback.completed = true;
            }
        }
    }

    // 5. 监听 DOM 变化，寻找 <video> 元素
    // [重要] JMP 环境检测前置：脚本加载时直接退出，不启动 Observer
    if (isQtWebEngine()) {
        console.log('[Danmaku Injector] JMP/QtWebEngine 环境检测成功，脚本静默退出，不进行任何监听和初始化');
        return;
    }

    // 防抖扫描播放状态；不会向 Jellyfin 的虚拟 DOM 写入任何节点。
    let observerDebounceTimer = null;
    const OBSERVER_DEBOUNCE_MS = 200;
    function scanPlaybackState() {
        const videoElement = document.querySelector('video:not([data-injected-video="1"])');
        const isVideoPage = window.location.hash.includes('/video') || window.location.hash.includes('videoosd') || window.location.href.includes('/play') || document.querySelector('.videoOsdPage') !== null;
        if (!isVideoPage || !videoElement) {
            if (activePlayback) cleanupDanmaku();
            return;
        }
        if (activePlayback) {
            const observedItemId = getCurrentItemId(videoElement);
            const changedVideo = activePlayback.video !== videoElement;
            const changedItem = observedItemId && activePlayback.itemId && observedItemId !== activePlayback.itemId;
            if (changedVideo || changedItem) {
                cleanupDanmaku();
                initDanmaku(videoElement);
            } else {
                if (danmakuInstance) syncDanmakuGeometry(activePlayback);
                pinWebVttCuesPosition();
                injectDanmakuUI();
            }
            return;
        }
        initDanmaku(videoElement);
    }

    const observer = new MutationObserver(() => {
        if (observerDebounceTimer !== null) return;
        observerDebounceTimer = setTimeout(() => {
            observerDebounceTimer = null;
            scanPlaybackState();
        }, OBSERVER_DEBOUNCE_MS);
    });

    // 启动观察器，增加 attributes: true 以便监听 src 属性的后期赋值
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    scanPlaybackState();
    console.log('[Danmaku Injector] 脚本已加载，正在监听播放器状态...');

})();

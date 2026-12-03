(() => {
  const PLUGIN_ID = "xhs-parser";
  const APP_ID = "xhs-parser-home";
  const CARD_TYPE_ID = "xhs-note-card";
  const PLUS_ACTION_ID = "send-xhs-link";

  const STORAGE_KEYS = {
    SETTINGS: "settings",
    HISTORY: "history",
    CACHE: "urlCache"
  };

  // 用于 preflight 在尚未打开 App 时读取配置（清空插件数据时会同步清除）
  const LOCAL_SETTINGS_MIRROR_KEY = "roche_plugin_xhs_parser_settings_v1";
  const LOCAL_CACHE_MIRROR_KEY = "roche_plugin_xhs_parser_cache_v1";

  const DEFAULT_VISION_PROMPT =
    "请详细分析这个视频或图片：1) 画面里发生了什么（人物、场景、动作）；" +
    "2) 逐字读出画面上出现的所有文字与字幕；3) 叙事结构与情绪走向；4) 立意与倾向。用中文，条理清晰。";

  const DEFAULT_SETTINGS = {
    mode: "worker", // "worker" | "direct"
    workerUrl: "",
    workerToken: "",
    parseApiBase: "https://v1.apizero.cn/api/video-parse",
    parseApiKey: "",
    commentsApiBase: "",
    visionApiBase: "https://api.modelbest.cn/v1/chat/completions",
    visionApiKey: "",
    visionModel: "MiniCPM-V-4.6-1B",
    corsProxy: "",
    enableVision: true,
    enableAutoPreflight: true,
    visionPrompt: DEFAULT_VISION_PROMPT
  };

  let activeCardStyleCount = 0;
  let lastSettings = { ...DEFAULT_SETTINGS };
  let lastCache = {};

  /* ======================== 工具函数 ======================== */

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeUrl(url) {
    const str = String(url || "").trim();
    if (/^https?:\/\//i.test(str)) return str;
    return "";
  }

  function extractXhsUrl(text) {
    const raw = String(text || "");
    const urls = raw.match(/https?:\/\/[^\s"'<>，。！？、）】]+/gi) || [];
    for (const u of urls) {
      if (/(xhslink\.com|xiaohongshu\.com)/i.test(u)) {
        return u.replace(/[.,!?;:)\]}]+$/, "");
      }
    }
    return "";
  }

  function extractAnyUrl(text) {
    const xhs = extractXhsUrl(text);
    if (xhs) return xhs;
    const match = String(text || "").match(/https?:\/\/[^\s"'<>，。！？、）】]+/i);
    return match ? match[0].replace(/[.,!?;:)\]}]+$/, "") : "";
  }

  function normalizeCacheKey(url) {
    return String(url || "").trim();
  }

  function formatDuration(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return "";
    const m = Math.floor(n / 60);
    const s = Math.floor(n % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function formatTime(ts) {
    const d = new Date(ts || Date.now());
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function withCorsProxy(url, corsProxy) {
    const proxy = String(corsProxy || "").trim();
    if (!proxy) return url;
    if (proxy.includes("{url}")) return proxy.replace("{url}", encodeURIComponent(url));
    return `${proxy}${encodeURIComponent(url)}`;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 120000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /* ======================== 存储同步 ======================== */

  function readMirror(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeMirror(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // 忽略配额或隐私模式异常
    }
  }

  function removeMirror(key) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // 忽略异常
    }
  }

  async function loadSettings(roche) {
    let saved = null;
    if (roche?.storage?.get) {
      saved = await roche.storage.get(STORAGE_KEYS.SETTINGS);
    }
    if (!saved) {
      saved = readMirror(LOCAL_SETTINGS_MIRROR_KEY, null);
    }
    lastSettings = { ...DEFAULT_SETTINGS, ...(saved || {}) };
    return lastSettings;
  }

  async function saveSettings(roche, nextSettings) {
    const merged = { ...DEFAULT_SETTINGS, ...(nextSettings || {}) };
    lastSettings = merged;
    if (roche?.storage?.set) {
      await roche.storage.set(STORAGE_KEYS.SETTINGS, merged);
    }
    writeMirror(LOCAL_SETTINGS_MIRROR_KEY, merged);
    return merged;
  }

  async function loadCache(roche) {
    let saved = null;
    if (roche?.storage?.get) {
      saved = await roche.storage.get(STORAGE_KEYS.CACHE);
    }
    if (!saved) {
      saved = readMirror(LOCAL_CACHE_MIRROR_KEY, {});
    }
    lastCache = saved && typeof saved === "object" ? saved : {};
    return lastCache;
  }

  async function saveCacheEntry(roche, url, parsed) {
    const key = normalizeCacheKey(url);
    if (!key) return;
    const cache = await loadCache(roche);
    // 遵循教程经验：只缓存稳定的文字结论与元数据，不依赖带时效签名的媒体直链
    cache[key] = {
      url: key,
      title: parsed.title || "",
      author: parsed.author || "",
      desc: parsed.desc || "",
      duration: parsed.duration || null,
      mediaType: parsed.mediaType || "image",
      coverUrl: parsed.coverUrl || "",
      imageCount: parsed.imageCount || 0,
      hotComments: parsed.hotComments || [],
      visionSummary: parsed.visionSummary || "",
      visionError: parsed.visionError || "",
      parsedAt: parsed.parsedAt || Date.now()
    };

    const entries = Object.entries(cache).sort((a, b) => (b[1].parsedAt || 0) - (a[1].parsedAt || 0));
    const trimmed = Object.fromEntries(entries.slice(0, 60));
    lastCache = trimmed;

    if (roche?.storage?.set) {
      await roche.storage.set(STORAGE_KEYS.CACHE, trimmed);
    }
    writeMirror(LOCAL_CACHE_MIRROR_KEY, trimmed);
  }

  async function appendHistory(roche, parsed) {
    if (!roche?.storage?.get || !roche?.storage?.set) return;
    const list = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
    const next = [
      {
        id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
        ...parsed,
        parsedAt: parsed.parsedAt || Date.now()
      },
      ...list.filter((item) => item.url !== parsed.url)
    ].slice(0, 50);
    await roche.storage.set(STORAGE_KEYS.HISTORY, next);
  }

  /* ======================== 解析与视觉理解核心 ======================== */

  function normalizeComments(raw) {
    const source =
      raw?.hot_comments ||
      raw?.hotComments ||
      raw?.comments ||
      raw?.comment_list ||
      raw?.top_comments ||
      [];
    if (!Array.isArray(source)) return [];
    return source
      .map((item) => {
        if (typeof item === "string") {
          return { author: "网友", content: item.trim(), likes: "" };
        }
        const author =
          item?.author ||
          item?.nickname ||
          item?.user_name ||
          item?.user?.nickname ||
          item?.user?.name ||
          "网友";
        const content =
          item?.content ||
          item?.text ||
          item?.comment ||
          item?.body ||
          "";
        const likes =
          item?.likes ??
          item?.like_count ??
          item?.liked_count ??
          item?.digg_count ??
          "";
        return {
          author: String(author || "网友").trim(),
          content: String(content || "").trim(),
          likes: likes === "" || likes === null || likes === undefined ? "" : String(likes)
        };
      })
      .filter((c) => c.content)
      .slice(0, 5);
  }

  async function callWorkerMcp(settings, toolName, args) {
    const endpoint = safeUrl(settings.workerUrl);
    if (!endpoint) {
      throw new Error("未配置 Cloudflare Worker MCP 端点");
    }
    const headers = { "content-type": "application/json" };
    if (settings.workerToken) {
      headers.authorization = `Bearer ${settings.workerToken.trim()}`;
    }

    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args
          }
        })
      },
      120000
    );

    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Worker 返回非 JSON：${text.slice(0, 160)}`);
    }

    if (payload?.error) {
      throw new Error(payload.error.message || "MCP 调用失败");
    }

    const contentText = payload?.result?.content?.[0]?.text || "";
    let data = null;
    try {
      data = JSON.parse(contentText);
    } catch {
      data = { ok: !payload?.result?.isError, analyze: contentText };
    }

    if (payload?.result?.isError && !data?.title && !data?.desc && !data?.analyze) {
      throw new Error(data?.error || data?.vision_error || contentText || "Worker 解析失败");
    }

    return data;
  }

  async function fetchDirectParse(settings, url) {
    const base = safeUrl(settings.parseApiBase);
    if (!base) {
      throw new Error("未配置解析 API 地址");
    }
    if (!settings.parseApiKey) {
      throw new Error("未配置解析 API Key");
    }

    const target = withCorsProxy(`${base}?url=${encodeURIComponent(url)}&flat=2`, settings.corsProxy);
    const res = await fetchWithTimeout(
      target,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${settings.parseApiKey.trim()}`
        },
        body: JSON.stringify({ url })
      },
      45000
    );

    const j = await res.json().catch(() => null);
    const d = j?.data?.data || j?.data || j;
    if (!res.ok || !d) {
      throw new Error(j?.msg || j?.message || `解析接口请求失败（HTTP ${res.status}）`);
    }

    const images = Array.isArray(d.imagelist)
      ? d.imagelist
      : Array.isArray(d.images)
        ? d.images
        : [];
    const videoUrl = safeUrl(d.video_url || d.videoUrl);
    const coverUrl = safeUrl(d.cover_url || d.cover || d.coverUrl || images[0]);

    let hotComments = normalizeComments(d);

    // 可选：如果配置了单独的热评扩展接口，补充拉取热评
    if (!hotComments.length && safeUrl(settings.commentsApiBase)) {
      try {
        const cUrl = withCorsProxy(
          `${settings.commentsApiBase.trim()}?url=${encodeURIComponent(url)}`,
          settings.corsProxy
        );
        const cRes = await fetchWithTimeout(
          cUrl,
          {
            method: "GET",
            headers: settings.parseApiKey
              ? { authorization: `Bearer ${settings.parseApiKey.trim()}` }
              : {}
          },
          20000
        );
        const cj = await cRes.json().catch(() => null);
        hotComments = normalizeComments(cj?.data || cj);
      } catch {
        // 热评扩展接口失败不影响主解析
      }
    }

    return {
      title: String(d.title || d.note_title || "").trim(),
      desc: String(d.desc || d.content || d.text || "").trim(),
      author: String(d.source?.author_name || d.author?.nickname || d.author_name || d.author || "").trim(),
      duration: d.duration || null,
      videoUrl,
      coverUrl,
      images,
      hotComments
    };
  }

  async function callDirectVision(settings, mediaUrl, kind, prompt) {
    if (!settings.visionApiKey) {
      return { ok: false, error: "未配置视觉模型 API Key" };
    }
    const base = safeUrl(settings.visionApiBase);
    if (!base) {
      return { ok: false, error: "未配置视觉模型 API 地址" };
    }

    const media =
      kind === "image"
        ? { type: "image_url", image_url: { url: mediaUrl } }
        : { type: "video_url", video_url: { url: mediaUrl } };

    const target = withCorsProxy(base, settings.corsProxy);
    const res = await fetchWithTimeout(
      target,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${settings.visionApiKey.trim()}`
        },
        body: JSON.stringify({
          model: settings.visionModel || "MiniCPM-V-4.6-1B",
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: prompt || settings.visionPrompt || DEFAULT_VISION_PROMPT }, media]
            }
          ],
          max_tokens: 1600
        })
      },
      120000
    );

    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      return { ok: false, error: `视觉模型返回非 JSON：${text.slice(0, 160)}` };
    }

    const content = j?.choices?.[0]?.message?.content;
    if (!res.ok || !content) {
      return { ok: false, error: j?.error?.message || `视觉模型未返回内容（HTTP ${res.status}）` };
    }
    return { ok: true, content: String(content).trim() };
  }

  async function parseXhsLink(url, options = {}) {
    const cleanUrl = extractAnyUrl(url);
    if (!cleanUrl) {
      throw new Error("未检测到有效的链接，请粘贴小红书分享链接");
    }

    const roche = options.roche || null;
    const settings = options.settings || (await loadSettings(roche));
    const useVision = options.useVision !== undefined ? Boolean(options.useVision) : Boolean(settings.enableVision);
    const forceRefresh = Boolean(options.forceRefresh);

    const cache = await loadCache(roche);
    const cached = cache[normalizeCacheKey(cleanUrl)];
    if (!forceRefresh && cached && (!useVision || cached.visionSummary)) {
      return { ...cached, fromCache: true };
    }

    let result;

    if (settings.mode === "worker") {
      const data = await callWorkerMcp(settings, "video_summary", {
        url: cleanUrl,
        prompt: settings.visionPrompt || DEFAULT_VISION_PROMPT
      });
      result = {
        url: cleanUrl,
        title: String(data.title || "").trim(),
        author: String(data.author || "").trim(),
        desc: String(data.desc || "").trim(),
        duration: data.duration || null,
        mediaType: data.media_type === "video" ? "video" : "image",
        coverUrl: safeUrl(data.cover_url || (data.media_type === "image" ? data.media_url : "")),
        imageCount: Array.isArray(data.images) ? data.images.length : 0,
        hotComments: normalizeComments(data),
        visionSummary: String(data.analyze || "").trim(),
        visionError: data.vision_error ? String(data.vision_error) : "",
        parsedAt: Date.now()
      };
    } else {
      const parsed = await fetchDirectParse(settings, cleanUrl);
      const mediaUrl = parsed.videoUrl || parsed.images[0] || parsed.coverUrl;
      const mediaType = parsed.videoUrl ? "video" : "image";

      let visionSummary = "";
      let visionError = "";

      if (useVision && mediaUrl) {
        const visionRes = await callDirectVision(settings, mediaUrl, mediaType, settings.visionPrompt);
        if (visionRes.ok) {
          visionSummary = visionRes.content;
        } else {
          visionError = visionRes.error;
        }
      }

      result = {
        url: cleanUrl,
        title: parsed.title,
        author: parsed.author,
        desc: parsed.desc,
        duration: parsed.duration,
        mediaType,
        coverUrl: parsed.coverUrl,
        imageCount: parsed.images.length,
        hotComments: parsed.hotComments,
        visionSummary,
        visionError,
        parsedAt: Date.now()
      };
    }

    await saveCacheEntry(roche, cleanUrl, result);
    if (roche) {
      await appendHistory(roche, result);
    }

    return { ...result, fromCache: false };
  }

  function buildModelText(data) {
    const lines = [];
    const typeLabel = data.mediaType === "video" ? "视频笔记" : "图文笔记";
    lines.push(`我分享了一条小红书${typeLabel}：${data.title || "（无标题）"}`);
    if (data.author) lines.push(`作者：${data.author}`);
    if (data.duration) lines.push(`时长：${formatDuration(data.duration)}`);
    if (data.desc) lines.push(`正文文案：${data.desc}`);
    if (data.hotComments && data.hotComments.length) {
      lines.push("热评摘录：");
      data.hotComments.forEach((c, idx) => {
        const likes = c.likes ? `（${c.likes}赞）` : "";
        lines.push(`${idx + 1}. ${c.author}${likes}：${c.content}`);
      });
    }
    if (data.visionSummary) {
      lines.push(`AI 画面与字幕解析：\n${data.visionSummary}`);
    }
    if (data.url) lines.push(`原链接：${data.url}`);
    return lines.join("\n");
  }

  /* ======================== 样式管理 ======================== */

  const CARD_CSS = `
    .roche-plugin-xhs-card {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #1f2329;
      background: #ffffff;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 12px;
      overflow: hidden;
      width: 100%;
      max-width: 300px;
      box-sizing: border-box;
      font-size: 13px;
      line-height: 1.5;
    }
    .roche-plugin-xhs-card * { box-sizing: border-box; }
    .roche-plugin-xhs-card .xhs-cover-wrap {
      position: relative;
      width: 100%;
      aspect-ratio: 16 / 10;
      background: #f3f4f6;
      overflow: hidden;
    }
    .roche-plugin-xhs-card .xhs-cover-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .roche-plugin-xhs-card .xhs-cover-fallback {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #8c959f;
      font-size: 12px;
      background: #f5f5f7;
    }
    .roche-plugin-xhs-card .xhs-badge {
      position: absolute;
      right: 8px;
      bottom: 8px;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(0, 0, 0, 0.62);
      color: #fff;
      font-size: 11px;
    }
    .roche-plugin-xhs-card .xhs-body {
      padding: 10px 12px;
    }
    .roche-plugin-xhs-card .xhs-brand-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
      font-size: 11px;
      color: #6b7280;
    }
    .roche-plugin-xhs-card .xhs-tag {
      color: #ff2442;
      font-weight: 600;
    }
    .roche-plugin-xhs-card .xhs-title {
      font-weight: 600;
      font-size: 14px;
      color: #111827;
      margin: 0 0 4px;
      word-break: break-word;
    }
    .roche-plugin-xhs-card .xhs-desc {
      margin: 0 0 8px;
      color: #4b5563;
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .roche-plugin-xhs-card .xhs-section {
      border-top: 1px solid rgba(15, 23, 42, 0.08);
      padding-top: 8px;
      margin-top: 8px;
    }
    .roche-plugin-xhs-card .xhs-section-title {
      font-size: 11px;
      font-weight: 600;
      color: #6b7280;
      margin-bottom: 4px;
    }
    .roche-plugin-xhs-card .xhs-comment {
      font-size: 12px;
      color: #374151;
      margin-bottom: 4px;
      word-break: break-word;
    }
    .roche-plugin-xhs-card .xhs-comment-author {
      font-weight: 600;
      color: #111827;
    }
    .roche-plugin-xhs-card .xhs-vision-text {
      font-size: 12px;
      color: #374151;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 110px;
      overflow: auto;
      background: #f9fafb;
      padding: 6px 8px;
      border-radius: 6px;
    }
    .roche-plugin-xhs-card .xhs-actions {
      display: flex;
      gap: 6px;
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid rgba(15, 23, 42, 0.08);
    }
    .roche-plugin-xhs-card .xhs-btn {
      flex: 1;
      border: 1px solid rgba(15, 23, 42, 0.12);
      background: #fff;
      color: #1f2329;
      border-radius: 8px;
      padding: 5px 8px;
      font-size: 12px;
      cursor: pointer;
      text-align: center;
      text-decoration: none;
    }
    .roche-plugin-xhs-card .xhs-btn-primary {
      background: #ff2442;
      border-color: #ff2442;
      color: #fff;
    }
    .roche-plugin-xhs-modal-mask {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: rgba(15, 23, 42, 0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .roche-plugin-xhs-modal {
      width: 100%;
      max-width: 440px;
      max-height: 85vh;
      overflow: auto;
      background: #ffffff;
      color: #1f2329;
      border-radius: 14px;
      padding: 16px;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .roche-plugin-xhs-modal * { box-sizing: border-box; }
    .roche-plugin-xhs-modal h3 {
      margin: 0 0 10px;
      font-size: 16px;
    }
    .roche-plugin-xhs-modal textarea {
      width: 100%;
      min-height: 84px;
      padding: 10px;
      border: 1px solid #d1d5db;
      border-radius: 8px;
      font-size: 13px;
      resize: vertical;
    }
    .roche-plugin-xhs-modal .xhs-modal-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 10px;
      font-size: 13px;
    }
    .roche-plugin-xhs-modal .xhs-modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 14px;
    }
    .roche-plugin-xhs-modal button {
      border: 1px solid #d1d5db;
      background: #fff;
      color: #1f2329;
      border-radius: 8px;
      padding: 7px 14px;
      font-size: 13px;
      cursor: pointer;
    }
    .roche-plugin-xhs-modal button.primary {
      background: #ff2442;
      border-color: #ff2442;
      color: #fff;
    }
    .roche-plugin-xhs-modal button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
  `;

  function ensureCardStyle() {
    activeCardStyleCount += 1;
    if (!document.getElementById("roche-plugin-xhs-parser-card-style")) {
      const style = document.createElement("style");
      style.id = "roche-plugin-xhs-parser-card-style";
      style.textContent = CARD_CSS;
      document.head.appendChild(style);
    }
  }

  function releaseCardStyle() {
    activeCardStyleCount = Math.max(0, activeCardStyleCount - 1);
    if (activeCardStyleCount === 0) {
      const style = document.getElementById("roche-plugin-xhs-parser-card-style");
      if (style) style.remove();
    }
  }

  function openDetailModal(data) {
    ensureCardStyle();
    const mask = document.createElement("div");
    mask.className = "roche-plugin-xhs-modal-mask";

    const commentsHtml = data.hotComments?.length
      ? data.hotComments
          .map(
            (c) =>
              `<div style="margin-bottom:6px;padding:6px 8px;background:#f9fafb;border-radius:6px;">
                <strong>${escapeHtml(c.author)}</strong>${c.likes ? ` <span style="color:#6b7280;font-size:12px;">${escapeHtml(c.likes)}赞</span>` : ""}
                <div style="margin-top:2px;color:#374151;">${escapeHtml(c.content)}</div>
              </div>`
          )
          .join("")
      : `<div style="color:#6b7280;font-size:12px;">当前解析接口未返回热评</div>`;

    const linkHtml = safeUrl(data.url)
      ? `<a href="${escapeHtml(safeUrl(data.url))}" target="_blank" rel="noopener noreferrer" style="color:#ff2442;text-decoration:none;font-size:13px;">打开原链接</a>`
      : "";

    mask.innerHTML = `
      <div class="roche-plugin-xhs-modal">
        <h3>${escapeHtml(data.title || "小红书笔记详情")}</h3>
        <div style="font-size:12px;color:#6b7280;margin-bottom:10px;">
          ${data.author ? `作者：${escapeHtml(data.author)} · ` : ""}${data.mediaType === "video" ? "视频" : "图文"}${data.duration ? ` · ${escapeHtml(formatDuration(data.duration))}` : ""}
        </div>
        ${safeUrl(data.coverUrl) ? `<img src="${escapeHtml(safeUrl(data.coverUrl))}" alt="封面" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px;margin-bottom:10px;" />` : ""}
        <div style="font-weight:600;margin-bottom:4px;">正文文案</div>
        <div style="white-space:pre-wrap;color:#374151;font-size:13px;margin-bottom:12px;">${escapeHtml(data.desc || "（无文案）")}</div>
        <div style="font-weight:600;margin-bottom:4px;">热评</div>
        <div style="margin-bottom:12px;">${commentsHtml}</div>
        ${
          data.visionSummary
            ? `<div style="font-weight:600;margin-bottom:4px;">AI 视频/画面解析</div>
               <div style="white-space:pre-wrap;background:#f9fafb;padding:8px 10px;border-radius:8px;font-size:13px;color:#374151;margin-bottom:12px;">${escapeHtml(data.visionSummary)}</div>`
            : ""
        }
        <div class="xhs-modal-actions" style="justify-content:space-between;align-items:center;">
          <div>${linkHtml}</div>
          <button type="button" class="primary" data-close>关闭</button>
        </div>
      </div>
    `;

    const close = () => {
      mask.remove();
      releaseCardStyle();
    };
    mask.addEventListener("click", (e) => {
      if (e.target === mask || e.target.closest("[data-close]")) close();
    });
    document.body.appendChild(mask);
  }

  function renderNoteCardHtml(data) {
    const cover = safeUrl(data.coverUrl);
    const badgeText =
      data.mediaType === "video"
        ? `视频${data.duration ? " " + formatDuration(data.duration) : ""}`
        : data.imageCount > 1
          ? `图文 ${data.imageCount}P`
          : "图文";

    const commentsHtml = data.hotComments?.length
      ? `<div class="xhs-section">
          <div class="xhs-section-title">热评 (${data.hotComments.length})</div>
          ${data.hotComments
            .slice(0, 3)
            .map(
              (c) =>
                `<div class="xhs-comment"><span class="xhs-comment-author">${escapeHtml(c.author)}：</span>${escapeHtml(c.content)}</div>`
            )
            .join("")}
        </div>`
      : "";

    const visionHtml = data.visionSummary
      ? `<div class="xhs-section">
          <div class="xhs-section-title">AI 视频/画面解析</div>
          <div class="xhs-vision-text">${escapeHtml(data.visionSummary)}</div>
        </div>`
      : data.visionError
        ? `<div class="xhs-section">
            <div class="xhs-section-title">AI 画面解析提示</div>
            <div style="font-size:12px;color:#b45309;">${escapeHtml(data.visionError)}</div>
          </div>`
        : "";

    const linkBtn = safeUrl(data.url)
      ? `<a class="xhs-btn" href="${escapeHtml(safeUrl(data.url))}" target="_blank" rel="noopener noreferrer">原链接</a>`
      : "";

    return `
      <div class="roche-plugin-xhs-card">
        <div class="xhs-cover-wrap">
          ${
            cover
              ? `<img class="xhs-cover-img" src="${escapeHtml(cover)}" alt="封面" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
                 <div class="xhs-cover-fallback" style="display:none;">封面链接已过期</div>`
              : `<div class="xhs-cover-fallback">暂无封面</div>`
          }
          <span class="xhs-badge">${escapeHtml(badgeText)}</span>
        </div>
        <div class="xhs-body">
          <div class="xhs-brand-row">
            <span class="xhs-tag">小红书</span>
            <span>${escapeHtml(data.author || "未知作者")}</span>
          </div>
          <div class="xhs-title">${escapeHtml(data.title || "小红书笔记")}</div>
          ${data.desc ? `<div class="xhs-desc">${escapeHtml(data.desc)}</div>` : ""}
          ${commentsHtml}
          ${visionHtml}
          <div class="xhs-actions">
            <button type="button" class="xhs-btn xhs-btn-primary" data-action="detail">查看全文</button>
            ${!data.visionSummary ? `<button type="button" class="xhs-btn" data-action="analyze">AI看视频</button>` : ""}
            ${linkBtn}
          </div>
        </div>
      </div>
    `;
  }

  /* ======================== + 面板发卡弹窗 ======================== */

  function openPlusComposerModal(ctx, roche) {
    ensureCardStyle();
    const mask = document.createElement("div");
    mask.className = "roche-plugin-xhs-modal-mask";

    mask.innerHTML = `
      <div class="roche-plugin-xhs-modal">
        <h3>发送小红书解析卡片</h3>
        <textarea id="xhs-composer-input" placeholder="粘贴小红书分享链接或完整分享文案，例如：http://xhslink.com/..."></textarea>
        <label class="xhs-modal-row">
          <input type="checkbox" id="xhs-composer-vision" checked />
          <span>同时调用视觉模型理解视频/画面与字幕</span>
        </label>
        <div id="xhs-composer-status" style="margin-top:8px;font-size:12px;color:#6b7280;"></div>
        <div class="xhs-modal-actions">
          <button type="button" data-cancel>取消</button>
          <button type="button" class="primary" data-submit>解析并发送</button>
        </div>
      </div>
    `;

    const close = () => {
      mask.remove();
      releaseCardStyle();
    };

    const inputEl = mask.querySelector("#xhs-composer-input");
    const visionEl = mask.querySelector("#xhs-composer-vision");
    const statusEl = mask.querySelector("#xhs-composer-status");
    const submitBtn = mask.querySelector("[data-submit]");

    loadSettings(roche).then((cfg) => {
      visionEl.checked = Boolean(cfg.enableVision);
    });

    mask.addEventListener("click", (e) => {
      if (e.target === mask || e.target.closest("[data-cancel]")) close();
    });

    submitBtn.addEventListener("click", async () => {
      const raw = inputEl.value.trim();
      const url = extractAnyUrl(raw);
      if (!url) {
        statusEl.textContent = "请粘贴有效的小红书链接";
        statusEl.style.color = "#dc2626";
        return;
      }

      submitBtn.disabled = true;
      statusEl.style.color = "#6b7280";
      statusEl.textContent = visionEl.checked
        ? "正在解析链接并分析视频画面，可能需要 20~50 秒..."
        : "正在解析链接...";

      try {
        const parsed = await parseXhsLink(url, {
          roche,
          useVision: visionEl.checked
        });

        await roche.chat.createCard({
          conversationId: ctx.conversationId,
          messageType: CARD_TYPE_ID,
          isMe: true,
          cardData: parsed,
          modelText: buildModelText(parsed)
        });

        roche.ui.toast("小红书卡片已发送");
        close();
      } catch (err) {
        statusEl.style.color = "#dc2626";
        statusEl.textContent = `解析失败：${err?.message || String(err)}`;
        submitBtn.disabled = false;
      }
    });

    document.body.appendChild(mask);
    inputEl.focus();
  }

  /* ======================== 插件主页面 App ======================== */

  const APP_CSS = `
    .roche-plugin-xhs-parser {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      background: transparent;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: inherit;
      font-size: 14px;
    }
    .roche-plugin-xhs-parser * { box-sizing: border-box; }
    .roche-plugin-xhs-parser .page-header {
      flex: 0 0 auto;
      padding: 14px 20px 10px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.18);
    }
    .roche-plugin-xhs-parser .header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }
    .roche-plugin-xhs-parser .header-title {
      font-size: 17px;
      font-weight: 600;
      margin: 0;
    }
    .roche-plugin-xhs-parser .back-btn {
      border: none;
      background: transparent;
      color: inherit;
      font-size: 14px;
      padding: 4px 8px 4px 0;
      cursor: pointer;
      opacity: 0.85;
    }
    .roche-plugin-xhs-parser .tabs {
      display: flex;
      gap: 8px;
    }
    .roche-plugin-xhs-parser .tab-btn {
      border: 1px solid rgba(128, 128, 128, 0.25);
      background: transparent;
      color: inherit;
      border-radius: 999px;
      padding: 5px 14px;
      font-size: 13px;
      cursor: pointer;
    }
    .roche-plugin-xhs-parser .tab-btn.active {
      background: #ff2442;
      border-color: #ff2442;
      color: #ffffff;
    }
    .roche-plugin-xhs-parser .page-content {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 16px 20px 28px;
    }
    .roche-plugin-xhs-parser .field {
      margin-bottom: 14px;
    }
    .roche-plugin-xhs-parser .field label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    .roche-plugin-xhs-parser .field input[type="text"],
    .roche-plugin-xhs-parser .field input[type="password"],
    .roche-plugin-xhs-parser .field select,
    .roche-plugin-xhs-parser .field textarea {
      width: 100%;
      padding: 9px 11px;
      border: 1px solid rgba(128, 128, 128, 0.3);
      border-radius: 8px;
      background: rgba(128, 128, 128, 0.05);
      color: inherit;
      font-size: 13px;
    }
    .roche-plugin-xhs-parser .field textarea {
      min-height: 84px;
      resize: vertical;
    }
    .roche-plugin-xhs-parser .hint {
      font-size: 12px;
      opacity: 0.7;
      margin-top: 4px;
      line-height: 1.45;
    }
    .roche-plugin-xhs-parser .check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
      font-size: 13px;
    }
    .roche-plugin-xhs-parser .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 10px;
    }
    .roche-plugin-xhs-parser .btn {
      border: 1px solid rgba(128, 128, 128, 0.3);
      background: transparent;
      color: inherit;
      border-radius: 8px;
      padding: 8px 14px;
      font-size: 13px;
      cursor: pointer;
    }
    .roche-plugin-xhs-parser .btn.primary {
      background: #ff2442;
      border-color: #ff2442;
      color: #ffffff;
    }
    .roche-plugin-xhs-parser .btn.danger {
      border-color: #dc2626;
      color: #dc2626;
    }
    .roche-plugin-xhs-parser .btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .roche-plugin-xhs-parser .status-line {
      margin-top: 10px;
      font-size: 13px;
      opacity: 0.85;
    }
    .roche-plugin-xhs-parser .preview-wrap {
      margin-top: 16px;
    }
    .roche-plugin-xhs-parser .history-item {
      padding: 12px 0;
      border-bottom: 1px solid rgba(128, 128, 128, 0.16);
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .roche-plugin-xhs-parser .history-main {
      min-width: 0;
      flex: 1;
      cursor: pointer;
    }
    .roche-plugin-xhs-parser .history-title {
      font-weight: 600;
      font-size: 14px;
      margin-bottom: 3px;
      word-break: break-word;
    }
    .roche-plugin-xhs-parser .history-meta {
      font-size: 12px;
      opacity: 0.7;
    }
  `;

  function createAppDefinition() {
    let styleEl = null;

    return {
      id: APP_ID,
      name: "小红书解析",
      icon: "extension",
      iconImage: "",

      async mount(container, roche) {
        styleEl = document.createElement("style");
        styleEl.id = "roche-plugin-xhs-parser-app-style";
        styleEl.textContent = APP_CSS;
        document.head.appendChild(styleEl);
        ensureCardStyle();

        let currentTab = "parse";
        let settings = await loadSettings(roche);
        let history = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
        let previewData = null;
        let isParsing = false;
        let statusMessage = "";

        const root = document.createElement("div");
        root.className = "roche-plugin-xhs-parser";
        container.replaceChildren(root);

        function render() {
          root.innerHTML = `
            <div class="page-header">
              <div class="header-top">
                <button type="button" class="back-btn" data-back>← 返回</button>
                <h1 class="header-title">小红书链接解析</h1>
                <span style="width:44px;"></span>
              </div>
              <div class="tabs">
                <button type="button" class="tab-btn ${currentTab === "parse" ? "active" : ""}" data-tab="parse">解析测试</button>
                <button type="button" class="tab-btn ${currentTab === "history" ? "active" : ""}" data-tab="history">历史缓存 (${history.length})</button>
                <button type="button" class="tab-btn ${currentTab === "settings" ? "active" : ""}" data-tab="settings">接口设置</button>
              </div>
            </div>
            <div class="page-content" id="xhs-page-content"></div>
          `;

          root.querySelector("[data-back]").onclick = () => roche.ui.closeApp();
          root.querySelectorAll("[data-tab]").forEach((btn) => {
            btn.onclick = async () => {
              currentTab = btn.dataset.tab;
              if (currentTab === "history") {
                history = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
              }
              render();
            };
          });

          const contentEl = root.querySelector("#xhs-page-content");
          if (currentTab === "parse") renderParseTab(contentEl);
          else if (currentTab === "history") renderHistoryTab(contentEl);
          else renderSettingsTab(contentEl);
        }

        function renderParseTab(el) {
          el.innerHTML = `
            <div class="field">
              <label for="xhs-url-input">小红书分享链接或分享文案</label>
              <textarea id="xhs-url-input" placeholder="直接粘贴小红书复制出来的分享文案或 http://xhslink.com/... 链接"></textarea>
            </div>
            <label class="check-row">
              <input type="checkbox" id="xhs-use-vision" ${settings.enableVision ? "checked" : ""} />
              <span>同时调用视觉模型读取视频画面与字幕（耗时约 20~50 秒）</span>
            </label>
            <div class="btn-row">
              <button type="button" class="btn primary" id="xhs-parse-btn" ${isParsing ? "disabled" : ""}>
                ${isParsing ? "解析中..." : "开始解析"}
              </button>
              <button type="button" class="btn" id="xhs-force-btn" ${isParsing ? "disabled" : ""}>忽略缓存重新解析</button>
              ${previewData ? `<button type="button" class="btn" id="xhs-copy-btn">复制汇总文本</button>` : ""}
            </div>
            ${statusMessage ? `<div class="status-line">${escapeHtml(statusMessage)}</div>` : ""}
            <div class="preview-wrap" id="xhs-preview-wrap"></div>
          `;

          const inputEl = el.querySelector("#xhs-url-input");
          const visionEl = el.querySelector("#xhs-use-vision");
          const previewWrap = el.querySelector("#xhs-preview-wrap");

          if (previewData) {
            previewWrap.innerHTML = renderNoteCardHtml(previewData);
            const detailBtn = previewWrap.querySelector('[data-action="detail"]');
            if (detailBtn) detailBtn.onclick = () => openDetailModal(previewData);
            const analyzeBtn = previewWrap.querySelector('[data-action="analyze"]');
            if (analyzeBtn) {
              analyzeBtn.onclick = () => runParse(previewData.url, true, true);
            }
          }

          async function runParse(rawText, useVision, forceRefresh) {
            const url = extractAnyUrl(rawText);
            if (!url) {
              roche.ui.toast("未找到有效链接");
              return;
            }
            isParsing = true;
            statusMessage = useVision ? "正在解析链接并请求视觉模型理解画面..." : "正在解析链接...";
            render();

            try {
              previewData = await parseXhsLink(url, { roche, settings, useVision, forceRefresh });
              history = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
              statusMessage = previewData.fromCache ? "已命中本地文字结论缓存" : "解析完成并已写入缓存";
            } catch (err) {
              statusMessage = `解析失败：${err?.message || String(err)}`;
            } finally {
              isParsing = false;
              render();
            }
          }

          el.querySelector("#xhs-parse-btn").onclick = () =>
            runParse(inputEl.value, visionEl.checked, false);
          el.querySelector("#xhs-force-btn").onclick = () =>
            runParse(inputEl.value, visionEl.checked, true);

          const copyBtn = el.querySelector("#xhs-copy-btn");
          if (copyBtn && previewData) {
            copyBtn.onclick = async () => {
              try {
                await navigator.clipboard.writeText(buildModelText(previewData));
                roche.ui.toast("已复制汇总文本");
              } catch {
                roche.ui.toast("复制失败，请手动打开详情复制");
              }
            };
          }
        }

        function renderHistoryTab(el) {
          if (!history.length) {
            el.innerHTML = `<div class="hint">暂无解析历史。在聊天里发送链接或在“解析测试”页解析后会自动保存文字结论。</div>`;
            return;
          }

          el.innerHTML = `
            <div class="btn-row" style="margin-top:0;margin-bottom:10px;">
              <button type="button" class="btn danger" id="xhs-clear-history">清空历史与缓存</button>
            </div>
            <div id="xhs-history-list">
              ${history
                .map(
                  (item, idx) => `
                  <div class="history-item">
                    <div class="history-main" data-open-idx="${idx}">
                      <div class="history-title">${escapeHtml(item.title || item.url)}</div>
                      <div class="history-meta">
                        ${item.author ? `${escapeHtml(item.author)} · ` : ""}${item.mediaType === "video" ? "视频" : "图文"}${item.visionSummary ? " · 含AI画面解析" : ""} · ${escapeHtml(formatTime(item.parsedAt))}
                      </div>
                    </div>
                    <button type="button" class="btn" data-del-idx="${idx}">删除</button>
                  </div>
                `
                )
                .join("")}
            </div>
          `;

          el.querySelector("#xhs-clear-history").onclick = async () => {
            const ok = await roche.ui.confirm({
              title: "清空历史与缓存",
              message: "确定清空所有已保存的解析历史和链接结论缓存吗？"
            });
            if (!ok) return;
            await roche.storage.delete(STORAGE_KEYS.HISTORY);
            await roche.storage.delete(STORAGE_KEYS.CACHE);
            removeMirror(LOCAL_CACHE_MIRROR_KEY);
            lastCache = {};
            history = [];
            roche.ui.toast("已清空历史与缓存");
            render();
          };

          el.querySelectorAll("[data-open-idx]").forEach((node) => {
            node.onclick = () => {
              const item = history[Number(node.dataset.openIdx)];
              if (item) openDetailModal(item);
            };
          });

          el.querySelectorAll("[data-del-idx]").forEach((btn) => {
            btn.onclick = async () => {
              const idx = Number(btn.dataset.delIdx);
              history.splice(idx, 1);
              await roche.storage.set(STORAGE_KEYS.HISTORY, history);
              render();
            };
          });
        }

        function renderSettingsTab(el) {
          el.innerHTML = `
            <div class="field">
              <label for="cfg-mode">接入模式</label>
              <select id="cfg-mode">
                <option value="worker" ${settings.mode === "worker" ? "selected" : ""}>Cloudflare Worker MCP 模式（推荐，无跨域且隐藏 Key）</option>
                <option value="direct" ${settings.mode === "direct" ? "selected" : ""}>浏览器直连 API 模式（免部署 Worker）</option>
              </select>
            </div>

            <div id="cfg-worker-box" style="display:${settings.mode === "worker" ? "block" : "none"};">
              <div class="field">
                <label for="cfg-worker-url">Worker MCP 端点 URL</label>
                <input type="text" id="cfg-worker-url" value="${escapeHtml(settings.workerUrl)}" placeholder="https://你的worker.workers.dev/mcp" />
                <div class="hint">按教程部署 Cloudflare Worker 后的 /mcp 地址，API Key 存在 Worker Secret 中更安全。</div>
              </div>
              <div class="field">
                <label for="cfg-worker-token">Bearer Token（可选）</label>
                <input type="password" id="cfg-worker-token" value="${escapeHtml(settings.workerToken)}" placeholder="如果 Worker 没设鉴权可留空" />
              </div>
            </div>

            <div id="cfg-direct-box" style="display:${settings.mode === "direct" ? "block" : "none"};">
              <div class="field">
                <label for="cfg-parse-base">解析 API 地址</label>
                <input type="text" id="cfg-parse-base" value="${escapeHtml(settings.parseApiBase)}" />
              </div>
              <div class="field">
                <label for="cfg-parse-key">解析 API Key</label>
                <input type="password" id="cfg-parse-key" value="${escapeHtml(settings.parseApiKey)}" placeholder="填入解析服务 Key" />
              </div>
              <div class="field">
                <label for="cfg-comments-base">热评扩展 API 地址（可选）</label>
                <input type="text" id="cfg-comments-base" value="${escapeHtml(settings.commentsApiBase)}" placeholder="若主解析接口不含热评，可填补充接口" />
              </div>
              <div class="field">
                <label for="cfg-vision-base">视觉模型 API 地址（OpenAI 兼容）</label>
                <input type="text" id="cfg-vision-base" value="${escapeHtml(settings.visionApiBase)}" />
              </div>
              <div class="field">
                <label for="cfg-vision-model">视觉模型名称</label>
                <input type="text" id="cfg-vision-model" value="${escapeHtml(settings.visionModel)}" />
              </div>
              <div class="field">
                <label for="cfg-vision-key">视觉模型 API Key</label>
                <input type="password" id="cfg-vision-key" value="${escapeHtml(settings.visionApiKey)}" placeholder="填入视觉模型 Key" />
              </div>
              <div class="field">
                <label for="cfg-cors-proxy">CORS 跨域代理前缀（可选）</label>
                <input type="text" id="cfg-cors-proxy" value="${escapeHtml(settings.corsProxy)}" placeholder="直连报跨域错误时填写，如 https://proxy.example.com/?url=" />
              </div>
            </div>

            <label class="check-row">
              <input type="checkbox" id="cfg-auto-preflight" ${settings.enableAutoPreflight ? "checked" : ""} />
              <span>聊天发送小红书链接时自动解析并注入上下文（Preflight）</span>
            </label>
            <label class="check-row">
              <input type="checkbox" id="cfg-enable-vision" ${settings.enableVision ? "checked" : ""} />
              <span>默认开启 AI 视频/画面与字幕理解</span>
            </label>

            <div class="field">
              <label for="cfg-vision-prompt">视觉分析提示词</label>
              <textarea id="cfg-vision-prompt">${escapeHtml(settings.visionPrompt)}</textarea>
            </div>

            <div class="btn-row">
              <button type="button" class="btn primary" id="cfg-save-btn">保存设置</button>
              <button type="button" class="btn" id="cfg-test-btn">测试 Worker 连接</button>
              <button type="button" class="btn danger" id="cfg-reset-btn">清空全部插件数据</button>
            </div>
          `;

          const modeEl = el.querySelector("#cfg-mode");
          modeEl.onchange = () => {
            el.querySelector("#cfg-worker-box").style.display = modeEl.value === "worker" ? "block" : "none";
            el.querySelector("#cfg-direct-box").style.display = modeEl.value === "direct" ? "block" : "none";
          };

          const collectForm = () => ({
            mode: el.querySelector("#cfg-mode").value,
            workerUrl: el.querySelector("#cfg-worker-url").value.trim(),
            workerToken: el.querySelector("#cfg-worker-token").value.trim(),
            parseApiBase: el.querySelector("#cfg-parse-base").value.trim(),
            parseApiKey: el.querySelector("#cfg-parse-key").value.trim(),
            commentsApiBase: el.querySelector("#cfg-comments-base").value.trim(),
            visionApiBase: el.querySelector("#cfg-vision-base").value.trim(),
            visionModel: el.querySelector("#cfg-vision-model").value.trim() || "MiniCPM-V-4.6-1B",
            visionApiKey: el.querySelector("#cfg-vision-key").value.trim(),
            corsProxy: el.querySelector("#cfg-cors-proxy").value.trim(),
            enableAutoPreflight: el.querySelector("#cfg-auto-preflight").checked,
            enableVision: el.querySelector("#cfg-enable-vision").checked,
            visionPrompt: el.querySelector("#cfg-vision-prompt").value.trim() || DEFAULT_VISION_PROMPT
          });

          el.querySelector("#cfg-save-btn").onclick = async () => {
            settings = await saveSettings(roche, collectForm());
            roche.ui.toast("设置已保存");
          };

          el.querySelector("#cfg-test-btn").onclick = async () => {
            const temp = collectForm();
            if (!safeUrl(temp.workerUrl)) {
              roche.ui.toast("请先填写有效的 Worker MCP 端点");
              return;
            }
            try {
              const headers = { "content-type": "application/json" };
              if (temp.workerToken) headers.authorization = `Bearer ${temp.workerToken}`;
              const res = await fetchWithTimeout(
                temp.workerUrl,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
                },
                15000
              );
              const j = await res.json();
              const names = (j?.result?.tools || []).map((t) => t.name).join("、");
              roche.ui.toast(names ? `连接成功，发现工具：${names}` : "连接成功，但未发现工具");
            } catch (err) {
              roche.ui.toast(`连接失败：${err?.message || String(err)}`);
            }
          };

          el.querySelector("#cfg-reset-btn").onclick = async () => {
            const ok = await roche.ui.confirm({
              title: "清空全部插件数据",
              message: "将删除所有接口配置、解析历史与缓存，确定继续吗？"
            });
            if (!ok) return;
            await roche.storage.delete(STORAGE_KEYS.SETTINGS);
            await roche.storage.delete(STORAGE_KEYS.HISTORY);
            await roche.storage.delete(STORAGE_KEYS.CACHE);
            removeMirror(LOCAL_SETTINGS_MIRROR_KEY);
            removeMirror(LOCAL_CACHE_MIRROR_KEY);
            settings = { ...DEFAULT_SETTINGS };
            lastSettings = { ...DEFAULT_SETTINGS };
            lastCache = {};
            history = [];
            previewData = null;
            roche.ui.toast("已清空全部插件数据");
            render();
          };
        }

        render();
      },

      async unmount(container) {
        if (styleEl) {
          styleEl.remove();
          styleEl = null;
        }
        releaseCardStyle();
        container.replaceChildren();
      }
    };
  }

  /* ======================== 注册 Roche 插件 ======================== */

  window.RochePlugin.register({
    id: PLUGIN_ID,
    name: "小红书链接解析",
    version: "1.0.0",
    apps: [createAppDefinition()],

    chat: {
      promptOnly:
        "当用户发送小红书或短视频链接时，不要凭空猜测链接内容。如果本轮上下文已提供解析结果（封面、文案、热评、视频画面与字幕），请直接基于这些内容回复；如果尚未生成可视化卡片且需要展示笔记卡片，可调用 render_xhs_card 工具。",

      async preflight(ctx) {
        const settings = await loadSettings(null);
        if (!settings.enableAutoPreflight) return null;

        const url = extractXhsUrl(ctx?.latestUserMessage || "");
        if (!url) return null;

        try {
          const parsed = await parseXhsLink(url, {
            settings,
            useVision: settings.enableVision
          });
          return `[小红书链接自动解析结果]\n${buildModelText(parsed)}`;
        } catch (err) {
          return `[小红书链接解析失败] 链接：${url}，原因：${err?.message || String(err)}。请如实告知用户暂时无法读取该链接内容，不要猜测。`;
        }
      },

      tools: [
        {
          id: "render_xhs_card",
          description: "解析小红书链接并在当前聊天中生成一张包含封面、文案、热评和视频解析的可视化卡片。",
          parameters: {
            url: "string",
            useVision: "boolean"
          },
          async execute(args, ctx, roche) {
            const url = extractAnyUrl(args?.url || ctx?.latestUserMessage || "");
            if (!url) return { ok: false, error: "缺少有效链接" };

            try {
              const parsed = await parseXhsLink(url, {
                roche,
                useVision: args?.useVision
              });
              const modelText = buildModelText(parsed);

              await roche.chat.createCard({
                conversationId: ctx.conversationId,
                messageType: CARD_TYPE_ID,
                isMe: false,
                senderId: ctx.contact?.id,
                cardData: parsed,
                modelText
              });

              return {
                ok: true,
                title: parsed.title,
                author: parsed.author,
                hasVisionSummary: Boolean(parsed.visionSummary),
                hotCommentCount: parsed.hotComments.length
              };
            } catch (err) {
              return { ok: false, error: err?.message || String(err) };
            }
          }
        }
      ],

      messageTypes: [
        {
          id: CARD_TYPE_ID,
          name: "小红书笔记卡片",
          scope: { conversationTypes: ["direct", "group"] },

          mount(container, message, roche) {
            ensureCardStyle();
            const data = message.cardData || {};
            container.innerHTML = renderNoteCardHtml(data);

            const detailBtn = container.querySelector('[data-action="detail"]');
            if (detailBtn) detailBtn.onclick = () => openDetailModal(message.cardData || {});
            const analyzeBtn = container.querySelector('[data-action="analyze"]');
            if (analyzeBtn) {
              analyzeBtn.onclick = () => {
                roche.chat.dispatchCardAction({
                  conversationId: message.conversationId,
                  messageId: message.id,
                  action: "analyze_vision"
                });
              };
            }
          },

          update(container, message, roche) {
            const data = message.cardData || {};
            container.innerHTML = renderNoteCardHtml(data);
            const detailBtn = container.querySelector('[data-action="detail"]');
            if (detailBtn) detailBtn.onclick = () => openDetailModal(data);
            const analyzeBtn = container.querySelector('[data-action="analyze"]');
            if (analyzeBtn) {
              analyzeBtn.onclick = () => {
                roche.chat.dispatchCardAction({
                  conversationId: message.conversationId,
                  messageId: message.id,
                  action: "analyze_vision"
                });
              };
            }
          },

          unmount(container) {
            releaseCardStyle();
            container.replaceChildren();
          },

          async onAction(message, action, _payload, roche) {
            if (action !== "analyze_vision") return;
            const current = message.cardData || {};
            if (!current.url) {
              roche.ui.toast("缺少原链接，无法分析视频");
              return;
            }
            roche.ui.toast("正在调用视觉模型分析画面，请稍候...");
            try {
              const updated = await parseXhsLink(current.url, {
                roche,
                useVision: true,
                forceRefresh: true
              });
              await roche.chat.updateCard({
                conversationId: message.conversationId,
                messageId: message.id,
                cardData: updated,
                modelText: buildModelText(updated)
              });
              roche.ui.toast("视频/画面解析已完成");
            } catch (err) {
              roche.ui.toast(`画面解析失败：${err?.message || String(err)}`);
            }
          }
        }
      ],

      plusActions: [
        {
          id: PLUS_ACTION_ID,
          label: "小红书解析",
          iconSvg:
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9.5 9.5l5 2.5-5 2.5v-5z"/></svg>',
          scope: { conversationTypes: ["direct", "group"] },
          async open(ctx, roche) {
            openPlusComposerModal(ctx, roche);
          }
        }
      ]
    }
  });
})();
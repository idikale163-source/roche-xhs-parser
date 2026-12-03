(() => {
  // 如果想实现“地址已内置，无需每次填写”，部署好 Worker 后把地址填在这里即可：
  const DEFAULT_WORKER_URL = "";

  const PLUGIN_ID = "xhs-parser";
  const APP_ID = "xhs-parser-home";
  const CARD_TYPE_ID = "xhs-note-card";
  const PLUS_ACTION_ID = "send-xhs-link";

  const STORAGE_KEYS = {
    SETTINGS: "settings",
    HISTORY: "history",
    CACHE: "urlCache"
  };

  const LOCAL_SETTINGS_MIRROR_KEY = "roche_plugin_xhs_parser_settings_v3";
  const LOCAL_CACHE_MIRROR_KEY = "roche_plugin_xhs_parser_cache_v3";

  const DEFAULT_VISION_PROMPT =
    "请详细分析这个视频或图片：1) 画面里发生了什么（人物、场景、动作）；" +
    "2) 逐字读出画面上出现的所有文字与字幕；3) 叙事结构与情绪走向；4) 立意与倾向。用中文，条理清晰。";

  const DEFAULT_SETTINGS = {
    workerUrl: DEFAULT_WORKER_URL,
    workerToken: "",
    xhsCookie: "",
    xhsNickname: "",
    xhsUserId: "",
    visionApiKey: "",
    visionApiBase: "https://api.modelbest.cn/v1/chat/completions",
    visionModel: "MiniCPM-V-4.6-1B",
    enableVision: true,
    enableAutoPreflight: true,
    visionPrompt: DEFAULT_VISION_PROMPT
  };

  let activeCardStyleCount = 0;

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
    return /^https?:\/\//i.test(str) ? str : "";
  }

  function extractXhsUrl(text) {
    const raw = String(text || "");
    const urls = raw.match(/https?:\/\/[^\s"'<>，。！？、）】]+/gi) || [];
    for (const u of urls) {
      if (/(xhslink\.com|xhslink\.cn|xiaohongshu\.com)/i.test(u)) {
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

  async function fetchWithTimeout(url, options = {}, timeoutMs = 120000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /* ======================== 存储管理 ======================== */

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
      // 忽略异常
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
    if (!saved) saved = readMirror(LOCAL_SETTINGS_MIRROR_KEY, null);
    return { ...DEFAULT_SETTINGS, ...(saved || {}) };
  }

  async function saveSettings(roche, next) {
    const merged = { ...DEFAULT_SETTINGS, ...(next || {}) };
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
    if (!saved) saved = readMirror(LOCAL_CACHE_MIRROR_KEY, {});
    return saved && typeof saved === "object" ? saved : {};
  }

  async function saveCacheEntry(roche, url, parsed) {
    const cache = await loadCache(roche);
    cache[url] = {
      url,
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
      visionSkipped: parsed.visionSkipped || "",
      noteType: parsed.noteType || "",
      parsedAt: parsed.parsedAt || Date.now()
    };
    const trimmed = Object.fromEntries(
      Object.entries(cache)
        .sort((a, b) => (b[1].parsedAt || 0) - (a[1].parsedAt || 0))
        .slice(0, 60)
    );
    if (roche?.storage?.set) {
      await roche.storage.set(STORAGE_KEYS.CACHE, trimmed);
    }
    writeMirror(LOCAL_CACHE_MIRROR_KEY, trimmed);
  }

  async function appendHistory(roche, parsed) {
    if (!roche?.storage?.get || !roche?.storage?.set) return;
    const list = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
    const next = [
      { id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()), ...parsed },
      ...list.filter((item) => item.url !== parsed.url)
    ].slice(0, 50);
    await roche.storage.set(STORAGE_KEYS.HISTORY, next);
  }

  function normalizeComments(raw) {
    const source = raw?.hot_comments || raw?.hotComments || raw?.comments || [];
    if (!Array.isArray(source)) return [];
    return source
      .map((c) => ({
        author: String(c?.author || c?.nickname || "网友").trim(),
        content: String(c?.content || c?.text || "").trim(),
        likes: c?.likes !== undefined && c?.likes !== null ? String(c.likes) : ""
      }))
      .filter((c) => c.content)
      .slice(0, 5);
  }

  /* ======================== Worker 通信（随请求传 Cookie） ======================== */

  function buildWorkerHeaders(settings) {
    const headers = { "content-type": "application/json" };
    if (settings.workerToken && settings.workerToken.trim()) {
      headers.authorization = `Bearer ${settings.workerToken.trim()}`;
    }
    if (settings.xhsCookie && settings.xhsCookie.trim()) {
      headers["x-xhs-cookie"] = settings.xhsCookie.trim();
    }
    return headers;
  }

  async function testWorkerAndCookie(settings) {
    const endpoint = safeUrl(settings.workerUrl);
    if (!endpoint) throw new Error("请先填写你的 Cloudflare Worker 地址");

    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: buildWorkerHeaders(settings),
        body: JSON.stringify({
          action: "test_cookie",
          cookie: String(settings.xhsCookie || "").trim()
        })
      },
      20000
    );

    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      throw new Error(`HTTP ${res.status}，请检查 Worker 地址或访问令牌`);
    }
    return data;
  }

  async function callWorker(settings, toolName, args) {
    const endpoint = safeUrl(settings.workerUrl);
    if (!endpoint) {
      throw new Error("请先在「小红书解析」设置页填入你的 Cloudflare Worker 地址");
    }

    const payloadArgs = {
      ...args,
      vision_api_key: settings.visionApiKey || undefined,
      vision_api_base: settings.visionApiBase || undefined,
      vision_model: settings.visionModel || undefined
    };

    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: buildWorkerHeaders(settings),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name: toolName, arguments: payloadArgs }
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
      throw new Error(payload.error.message || "Worker 调用失败");
    }

    const contentText = payload?.result?.content?.[0]?.text || "";
    let data = null;
    try {
      data = JSON.parse(contentText);
    } catch {
      data = { ok: !payload?.result?.isError, analyze: contentText };
    }
    if (payload?.result?.isError || data?.ok === false) {
      throw new Error(data?.error || data?.vision_error || contentText || "解析失败");
    }
    return data;
  }

  async function parseXhsLink(rawInput, options = {}) {
    const url = extractAnyUrl(rawInput);
    if (!url) throw new Error("未识别到有效的小红书链接");

    const roche = options.roche || null;
    const settings = options.settings || (await loadSettings(roche));
    const useVision = options.useVision !== undefined ? Boolean(options.useVision) : Boolean(settings.enableVision);
    const forceRefresh = Boolean(options.forceRefresh);

    const cache = await loadCache(roche);
    const cached = cache[url];
    if (!forceRefresh && cached && (!useVision || cached.visionSummary)) {
      return { ...cached, fromCache: true };
    }

    const data = await callWorker(settings, "video_summary", {
      url,
      use_vision: useVision,
      prompt: settings.visionPrompt || DEFAULT_VISION_PROMPT
    });

    const result = {
      url: data.url || url,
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
      visionSkipped: data.vision_skipped ? String(data.vision_skipped) : "",
      noteType: String(data.note_type || "").trim(),
      parsedAt: Date.now()
    };

    await saveCacheEntry(roche, url, result);
    if (roche) await appendHistory(roche, result);
    return { ...result, fromCache: false };
  }

  function buildModelText(data) {
    const lines = [];
    const typeLabel = data.mediaType === "video" ? "视频笔记" : "图文笔记";
    lines.push(`我分享了一条小红书${typeLabel}：${data.title || "（无标题）"}`);
    if (data.author) lines.push(`作者：${data.author}`);
    if (data.duration) lines.push(`时长：${formatDuration(data.duration)}`);
    if (data.desc) lines.push(`正文文案：${data.desc}`);
    if (data.hotComments?.length) {
      lines.push("首屏热评：");
      data.hotComments.forEach((c, idx) => {
        const likes = c.likes ? `（${c.likes}赞）` : "";
        lines.push(`${idx + 1}. ${c.author}${likes}：${c.content}`);
      });
    }
    if (data.visionSummary) {
      lines.push(`AI 视频/画面与字幕解析：\n${data.visionSummary}`);
    }
    if (data.url) lines.push(`原链接：${data.url}`);
    return lines.join("\n");
  }

  /* ======================== 卡片与弹窗 UI ======================== */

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
    .roche-plugin-xhs-card .xhs-cover-img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .roche-plugin-xhs-card .xhs-cover-fallback {
      width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
      color: #8c959f; font-size: 12px; background: #f5f5f7;
    }
    .roche-plugin-xhs-card .xhs-badge {
      position: absolute; right: 8px; bottom: 8px; padding: 2px 7px; border-radius: 999px;
      background: rgba(0, 0, 0, 0.62); color: #fff; font-size: 11px;
    }
    .roche-plugin-xhs-card .xhs-body { padding: 10px 12px; }
    .roche-plugin-xhs-card .xhs-brand-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 4px; font-size: 11px; color: #6b7280;
    }
    .roche-plugin-xhs-card .xhs-tag { color: #ff2442; font-weight: 600; }
    .roche-plugin-xhs-card .xhs-title { font-weight: 600; font-size: 14px; color: #111827; margin: 0 0 4px; word-break: break-word; }
    .roche-plugin-xhs-card .xhs-desc {
      margin: 0 0 8px; color: #4b5563; font-size: 12px; white-space: pre-wrap; word-break: break-word;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .roche-plugin-xhs-card .xhs-section { border-top: 1px solid rgba(15, 23, 42, 0.08); padding-top: 8px; margin-top: 8px; }
    .roche-plugin-xhs-card .xhs-section-title { font-size: 11px; font-weight: 600; color: #6b7280; margin-bottom: 4px; }
    .roche-plugin-xhs-card .xhs-comment { font-size: 12px; color: #374151; margin-bottom: 4px; word-break: break-word; }
    .roche-plugin-xhs-card .xhs-comment-author { font-weight: 600; color: #111827; }
    .roche-plugin-xhs-card .xhs-vision-text {
      font-size: 12px; color: #374151; white-space: pre-wrap; word-break: break-word;
      max-height: 110px; overflow: auto; background: #f9fafb; padding: 6px 8px; border-radius: 6px;
    }
    .roche-plugin-xhs-card .xhs-actions {
      display: flex; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(15, 23, 42, 0.08);
    }
    .roche-plugin-xhs-card .xhs-btn {
      flex: 1; border: 1px solid rgba(15, 23, 42, 0.12); background: #fff; color: #1f2329;
      border-radius: 8px; padding: 5px 8px; font-size: 12px; cursor: pointer; text-align: center; text-decoration: none;
    }
    .roche-plugin-xhs-card .xhs-btn-primary { background: #ff2442; border-color: #ff2442; color: #fff; }
    .roche-plugin-xhs-modal-mask {
      position: fixed; inset: 0; z-index: 99999; background: rgba(15, 23, 42, 0.45);
      display: flex; align-items: center; justify-content: center; padding: 16px;
    }
    .roche-plugin-xhs-modal {
      width: 100%; max-width: 440px; max-height: 85vh; overflow: auto; background: #ffffff; color: #1f2329;
      border-radius: 14px; padding: 16px; box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
      font-size: 14px; line-height: 1.5;
    }
    .roche-plugin-xhs-modal * { box-sizing: border-box; }
    .roche-plugin-xhs-modal h3 { margin: 0 0 10px; font-size: 16px; }
    .roche-plugin-xhs-modal textarea {
      width: 100%; min-height: 84px; padding: 10px; border: 1px solid #d1d5db;
      border-radius: 8px; font-size: 13px; resize: vertical;
    }
    .roche-plugin-xhs-modal .xhs-modal-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; font-size: 13px; }
    .roche-plugin-xhs-modal .xhs-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .roche-plugin-xhs-modal button {
      border: 1px solid #d1d5db; background: #fff; color: #1f2329;
      border-radius: 8px; padding: 7px 14px; font-size: 13px; cursor: pointer;
    }
    .roche-plugin-xhs-modal button.primary { background: #ff2442; border-color: #ff2442; color: #fff; }
    .roche-plugin-xhs-modal button:disabled { opacity: 0.6; cursor: not-allowed; }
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
      : `<div style="color:#6b7280;font-size:12px;">当前笔记未获取到首屏热评</div>`;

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
        <div style="font-weight:600;margin-bottom:4px;">首屏热评</div>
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
            <div class="xhs-section-title">AI 画面解析失败</div>
            <div style="font-size:12px;color:#b45309;">${escapeHtml(data.visionError)}</div>
          </div>`
        : data.visionSkipped
          ? `<div class="xhs-section">
              <div class="xhs-section-title">AI 画面解析未执行</div>
              <div style="font-size:12px;color:#6b7280;">${escapeHtml(data.visionSkipped)}</div>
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
          <span>同时调用视觉模型理解视频/画面</span>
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
      const url = extractAnyUrl(inputEl.value);
      if (!url) {
        statusEl.style.color = "#dc2626";
        statusEl.textContent = "请粘贴有效的小红书链接";
        return;
      }
      submitBtn.disabled = true;
      statusEl.style.color = "#6b7280";
      statusEl.textContent = visionEl.checked ? "正在解析链接并理解画面..." : "正在解析封面、文案和热评...";

      try {
        const parsed = await parseXhsLink(url, { roche, useVision: visionEl.checked });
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
      display: flex; flex-direction: column; width: 100%; height: 100%;
      min-width: 0; min-height: 0; overflow: hidden; background: transparent;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      color: inherit; font-size: 14px;
    }
    .roche-plugin-xhs-parser * { box-sizing: border-box; }
    .roche-plugin-xhs-parser .page-header {
      flex: 0 0 auto; padding: 14px 20px 10px; border-bottom: 1px solid rgba(128, 128, 128, 0.18);
    }
    .roche-plugin-xhs-parser .header-top {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px;
    }
    .roche-plugin-xhs-parser .header-title { font-size: 17px; font-weight: 600; margin: 0; }
    .roche-plugin-xhs-parser .back-btn {
      border: none; background: transparent; color: inherit; font-size: 14px;
      padding: 4px 8px 4px 0; cursor: pointer; opacity: 0.85;
    }
    .roche-plugin-xhs-parser .tabs { display: flex; gap: 8px; }
    .roche-plugin-xhs-parser .tab-btn {
      border: 1px solid rgba(128, 128, 128, 0.25); background: transparent; color: inherit;
      border-radius: 999px; padding: 5px 14px; font-size: 13px; cursor: pointer;
    }
    .roche-plugin-xhs-parser .tab-btn.active { background: #ff2442; border-color: #ff2442; color: #ffffff; }
    .roche-plugin-xhs-parser .page-content { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 16px 20px 28px; }
    .roche-plugin-xhs-parser .field { margin-bottom: 14px; }
    .roche-plugin-xhs-parser .field label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    .roche-plugin-xhs-parser .field input,
    .roche-plugin-xhs-parser .field textarea {
      width: 100%; padding: 9px 11px; border: 1px solid rgba(128, 128, 128, 0.3);
      border-radius: 8px; background: rgba(128, 128, 128, 0.05); color: inherit; font-size: 13px;
    }
    .roche-plugin-xhs-parser .field textarea { min-height: 80px; resize: vertical; }
    .roche-plugin-xhs-parser .cookie-mask-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 10px 12px; border: 1px solid rgba(128, 128, 128, 0.28); border-radius: 8px;
      background: rgba(128, 128, 128, 0.05); font-size: 13px;
    }
    .roche-plugin-xhs-parser .link-btn {
      border: none; background: transparent; color: #ff2442; font-size: 13px; font-weight: 600; cursor: pointer; padding: 0;
    }
    .roche-plugin-xhs-parser .notice {
      padding: 10px 12px; border-radius: 8px; background: rgba(128, 128, 128, 0.08);
      font-size: 12px; line-height: 1.55; margin-bottom: 14px; opacity: 0.9;
    }
    .roche-plugin-xhs-parser .hint { font-size: 12px; opacity: 0.72; margin-top: 4px; line-height: 1.45; }
    .roche-plugin-xhs-parser .check-row { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: 13px; }
    .roche-plugin-xhs-parser .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .roche-plugin-xhs-parser .btn {
      border: 1px solid rgba(128, 128, 128, 0.3); background: transparent; color: inherit;
      border-radius: 8px; padding: 8px 14px; font-size: 13px; cursor: pointer;
    }
    .roche-plugin-xhs-parser .btn.primary { background: #ff2442; border-color: #ff2442; color: #ffffff; }
    .roche-plugin-xhs-parser .btn.danger { border-color: #dc2626; color: #dc2626; }
    .roche-plugin-xhs-parser .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .roche-plugin-xhs-parser .status-box {
      margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: rgba(128, 128, 128, 0.08);
      font-size: 12px; white-space: pre-wrap; word-break: break-word;
    }
    .roche-plugin-xhs-parser .account-grid {
      display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px;
    }
    .roche-plugin-xhs-parser .history-item {
      padding: 12px 0; border-bottom: 1px solid rgba(128, 128, 128, 0.16);
      display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
    }
    .roche-plugin-xhs-parser .history-main { min-width: 0; flex: 1; cursor: pointer; }
    .roche-plugin-xhs-parser .history-title { font-weight: 600; font-size: 14px; margin-bottom: 3px; word-break: break-word; }
    .roche-plugin-xhs-parser .history-meta { font-size: 12px; opacity: 0.7; }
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

        let currentTab = "settings";
        let settings = await loadSettings(roche);
        if (settings.workerUrl && settings.xhsCookie) currentTab = "parse";

        let history = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
        let previewData = null;
        let isParsing = false;
        let statusMessage = "";
        let testOutput = "";
        let showCookieEditor = !settings.xhsCookie;
        let showCookieGuide = false;

        const root = document.createElement("div");
        root.className = "roche-plugin-xhs-parser";
        container.replaceChildren(root);

        function render() {
          root.innerHTML = `
            <div class="page-header">
              <div class="header-top">
                <button type="button" class="back-btn" data-back>← 返回</button>
                <h1 class="header-title">小红书解析 Lite</h1>
                <span style="width:44px;"></span>
              </div>
              <div class="tabs">
                <button type="button" class="tab-btn ${currentTab === "parse" ? "active" : ""}" data-tab="parse">解析测试</button>
                <button type="button" class="tab-btn ${currentTab === "history" ? "active" : ""}" data-tab="history">历史缓存 (${history.length})</button>
                <button type="button" class="tab-btn ${currentTab === "settings" ? "active" : ""}" data-tab="settings">Cookie 与设置</button>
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
              <textarea id="xhs-url-input" placeholder="直接粘贴小红书分享文案或 http://xhslink.com/..."></textarea>
            </div>
            <label class="check-row">
              <input type="checkbox" id="xhs-use-vision" ${settings.enableVision ? "checked" : ""} />
              <span>同时调用视觉模型理解视频/画面与字幕</span>
            </label>
            <div class="btn-row">
              <button type="button" class="btn primary" id="xhs-parse-btn" ${isParsing ? "disabled" : ""}>
                ${isParsing ? "解析中..." : "开始解析"}
              </button>
              <button type="button" class="btn" id="xhs-force-btn" ${isParsing ? "disabled" : ""}>忽略缓存重解析</button>
              ${previewData ? `<button type="button" class="btn" id="xhs-copy-btn">复制汇总文本</button>` : ""}
            </div>
            ${statusMessage ? `<div class="status-box">${escapeHtml(statusMessage)}</div>` : ""}
            <div style="margin-top:16px;" id="xhs-preview-wrap"></div>
          `;

          const inputEl = el.querySelector("#xhs-url-input");
          const visionEl = el.querySelector("#xhs-use-vision");
          const previewWrap = el.querySelector("#xhs-preview-wrap");

          if (previewData) {
            previewWrap.innerHTML = renderNoteCardHtml(previewData);
            const detailBtn = previewWrap.querySelector('[data-action="detail"]');
            if (detailBtn) detailBtn.onclick = () => openDetailModal(previewData);
            const analyzeBtn = previewWrap.querySelector('[data-action="analyze"]');
            if (analyzeBtn) analyzeBtn.onclick = () => runParse(previewData.url, true, true);
          }

          async function runParse(rawText, useVision, forceRefresh) {
            const url = extractAnyUrl(rawText);
            if (!url) {
              roche.ui.toast("未找到有效链接");
              return;
            }
            isParsing = true;
            statusMessage = useVision ? "正在解析笔记并理解画面..." : "正在解析封面、文案与热评...";
            render();

            try {
              previewData = await parseXhsLink(url, { roche, settings, useVision, forceRefresh });
              history = (await roche.storage.get(STORAGE_KEYS.HISTORY)) || [];
              statusMessage = previewData.fromCache ? "已命中本地文字结论缓存" : "解析成功并已缓存";
            } catch (err) {
              statusMessage = `解析失败：${err?.message || String(err)}`;
            } finally {
              isParsing = false;
              render();
            }
          }

          el.querySelector("#xhs-parse-btn").onclick = () => runParse(inputEl.value, visionEl.checked, false);
          el.querySelector("#xhs-force-btn").onclick = () => runParse(inputEl.value, visionEl.checked, true);

          const copyBtn = el.querySelector("#xhs-copy-btn");
          if (copyBtn && previewData) {
            copyBtn.onclick = async () => {
              try {
                await navigator.clipboard.writeText(buildModelText(previewData));
                roche.ui.toast("已复制汇总文本");
              } catch {
                roche.ui.toast("复制失败");
              }
            };
          }
        }

        function renderHistoryTab(el) {
          if (!history.length) {
            el.innerHTML = `<div class="hint">暂无解析历史。</div>`;
            return;
          }
          el.innerHTML = `
            <div class="btn-row" style="margin-top:0;margin-bottom:10px;">
              <button type="button" class="btn danger" id="xhs-clear-history">清空历史与缓存</button>
            </div>
            ${history
              .map(
                (item, idx) => `
                <div class="history-item">
                  <div class="history-main" data-open-idx="${idx}">
                    <div class="history-title">${escapeHtml(item.title || item.url)}</div>
                    <div class="history-meta">
                      ${item.author ? `${escapeHtml(item.author)} · ` : ""}${item.mediaType === "video" ? "视频" : "图文"}${item.hotComments?.length ? ` · ${item.hotComments.length}条热评` : ""}${item.visionSummary ? " · 含AI解析" : ""} · ${escapeHtml(formatTime(item.parsedAt))}
                    </div>
                  </div>
                  <button type="button" class="btn" data-del-idx="${idx}">删除</button>
                </div>
              `
              )
              .join("")}
          `;

          el.querySelector("#xhs-clear-history").onclick = async () => {
            const ok = await roche.ui.confirm({
              title: "清空历史与缓存",
              message: "确定清空所有解析历史与文字缓存吗？"
            });
            if (!ok) return;
            await roche.storage.delete(STORAGE_KEYS.HISTORY);
            await roche.storage.delete(STORAGE_KEYS.CACHE);
            removeMirror(LOCAL_CACHE_MIRROR_KEY);
            history = [];
            roche.ui.toast("已清空");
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
              history.splice(Number(btn.dataset.delIdx), 1);
              await roche.storage.set(STORAGE_KEYS.HISTORY, history);
              render();
            };
          });
        }

        function renderSettingsTab(el) {
          const cookieLen = String(settings.xhsCookie || "").trim().length;

          el.innerHTML = `
            <div class="notice">
              使用说明：Cookie 保存在本机插件存储中；解析时会随请求发送到你自己的 Cloudflare Worker 用于访问小红书，Worker 不主动留存。建议使用小红书小号，Cookie 失效后在这里直接覆盖更新即可。
            </div>

            <div class="field">
              <label>小红书 COOKIE</label>
              ${
                !showCookieEditor && cookieLen > 0
                  ? `<div class="cookie-mask-bar">
                      <span>已填写 ${cookieLen} 字符，已隐藏防截屏泄露</span>
                      <button type="button" class="link-btn" id="toggle-cookie-edit">显示 / 编辑</button>
                    </div>`
                  : `<textarea id="cfg-cookie" placeholder="粘贴小红书网页版 Cookie 字符串">${escapeHtml(settings.xhsCookie)}</textarea>
                     ${cookieLen > 0 ? `<div class="hint"><button type="button" class="link-btn" id="hide-cookie-edit">隐藏 Cookie</button></div>` : ""}`
              }
            </div>

            <div class="btn-row" style="margin-top:-4px;margin-bottom:14px;">
              <button type="button" class="btn primary" id="cfg-test-btn" style="flex:1;">测试连接</button>
            </div>

            ${
              settings.xhsNickname || settings.xhsUserId
                ? `<div class="account-grid">
                    <div class="field" style="margin-bottom:0;">
                      <label>小红书昵称</label>
                      <input type="text" readonly value="${escapeHtml(settings.xhsNickname || "已识别")}" />
                    </div>
                    <div class="field" style="margin-bottom:0;">
                      <label>用户 ID</label>
                      <input type="text" readonly value="${escapeHtml(settings.xhsUserId || "-")}" />
                    </div>
                  </div>`
                : ""
            }

            <div style="margin-bottom:14px;">
              <button type="button" class="link-btn" id="toggle-cookie-guide">
                ${showCookieGuide ? "收起获取 Cookie 教程 ▲" : "点击查看获取 Cookie 教程 ▼"}
              </button>
              ${
                showCookieGuide
                  ? `<div class="status-box" style="margin-top:8px;">1. 用电脑浏览器打开 xiaohongshu.com 并登录小号
2. 按 F12 打开开发者工具 → 切到 Network（网络）→ 刷新页面
3. 点第一条 www.xiaohongshu.com 请求 → 在 Request Headers 中复制 Cookie 整行内容
4. 粘贴到上方输入框，点「保存配置」并「测试连接」</div>`
                  : ""
              }
            </div>

            <div class="field">
              <label for="cfg-worker-url">你的 Cloudflare Worker 地址（只需填一次）</label>
              <input type="text" id="cfg-worker-url" value="${escapeHtml(settings.workerUrl)}" placeholder="https://你的域名/mcp" />
              <div class="hint">部署一次 worker.js 后填入这里，以后换 Cookie 只需要在上面改，不用再登 Cloudflare 后台。</div>
            </div>

            <div class="field">
              <label for="cfg-worker-token">Worker 访问令牌 ACCESS_TOKEN（可选）</label>
              <input type="password" id="cfg-worker-token" value="${escapeHtml(settings.workerToken)}" placeholder="没设可留空" />
            </div>

            <div class="field">
              <label for="cfg-vision-key">视觉模型 API Key（可选，想让 AI 看视频画面再填）</label>
              <input type="password" id="cfg-vision-key" value="${escapeHtml(settings.visionApiKey)}" placeholder="留空也能正常解析封面、文案和首屏热评" />
            </div>

            <div class="field">
              <label for="cfg-vision-base">视觉模型 API 地址</label>
              <input type="text" id="cfg-vision-base" value="${escapeHtml(settings.visionApiBase)}" />
            </div>

            <div class="field">
              <label for="cfg-vision-model">视觉模型名称</label>
              <input type="text" id="cfg-vision-model" value="${escapeHtml(settings.visionModel)}" />
            </div>

            <label class="check-row">
              <input type="checkbox" id="cfg-auto-preflight" ${settings.enableAutoPreflight ? "checked" : ""} />
              <span>聊天直接发小红书链接时自动解析并注入上下文</span>
            </label>
            <label class="check-row">
              <input type="checkbox" id="cfg-enable-vision" ${settings.enableVision ? "checked" : ""} />
              <span>默认调用视觉模型看懂视频画面与字幕</span>
            </label>

            <div class="field">
              <label for="cfg-vision-prompt">自定义视觉分析提示词</label>
              <textarea id="cfg-vision-prompt">${escapeHtml(settings.visionPrompt)}</textarea>
            </div>

            <div class="btn-row">
              <button type="button" class="btn primary" id="cfg-save-btn">保存配置</button>
              <button type="button" class="btn danger" id="cfg-reset-btn">清空全部插件数据</button>
            </div>
            ${testOutput ? `<div class="status-box">${escapeHtml(testOutput)}</div>` : ""}
          `;

          const toggleEditBtn = el.querySelector("#toggle-cookie-edit");
          if (toggleEditBtn) {
            toggleEditBtn.onclick = () => {
              showCookieEditor = true;
              render();
            };
          }
          const hideEditBtn = el.querySelector("#hide-cookie-edit");
          if (hideEditBtn) {
            hideEditBtn.onclick = () => {
              const box = el.querySelector("#cfg-cookie");
              if (box) settings.xhsCookie = box.value.trim();
              showCookieEditor = false;
              render();
            };
          }
          el.querySelector("#toggle-cookie-guide").onclick = () => {
            showCookieGuide = !showCookieGuide;
            render();
          };

          const readForm = () => {
            const cookieBox = el.querySelector("#cfg-cookie");
            return {
              ...settings,
              xhsCookie: cookieBox ? cookieBox.value.trim() : settings.xhsCookie,
              workerUrl: el.querySelector("#cfg-worker-url").value.trim(),
              workerToken: el.querySelector("#cfg-worker-token").value.trim(),
              visionApiKey: el.querySelector("#cfg-vision-key").value.trim(),
              visionApiBase: el.querySelector("#cfg-vision-base").value.trim() || "https://api.modelbest.cn/v1/chat/completions",
              visionModel: el.querySelector("#cfg-vision-model").value.trim() || "MiniCPM-V-4.6-1B",
              enableAutoPreflight: el.querySelector("#cfg-auto-preflight").checked,
              enableVision: el.querySelector("#cfg-enable-vision").checked,
              visionPrompt: el.querySelector("#cfg-vision-prompt").value.trim() || DEFAULT_VISION_PROMPT
            };
          };

          el.querySelector("#cfg-save-btn").onclick = async () => {
            settings = await saveSettings(roche, readForm());
            if (settings.xhsCookie) showCookieEditor = false;
            roche.ui.toast("配置已保存");
            render();
          };

          el.querySelector("#cfg-test-btn").onclick = async () => {
            const temp = readForm();
            settings = await saveSettings(roche, temp);
            testOutput = "正在通过 Worker 测试小红书 Cookie 连通性...";
            render();

            try {
              const res = await testWorkerAndCookie(settings);
              if (res.loggedIn) {
                settings.xhsNickname = res.nickname || settings.xhsNickname;
                settings.xhsUserId = res.userId || settings.xhsUserId;
                settings = await saveSettings(roche, settings);
                showCookieEditor = false;
                testOutput = `连接成功！已识别登录账号：${res.nickname || "小红书用户"}${res.userId ? ` (${res.userId})` : ""}`;
                roche.ui.toast("连接成功");
              } else {
                testOutput = `Worker 已连通，但 Cookie 校验未通过：${res.message || "可能已过期"}`;
                roche.ui.toast("Cookie 校验未通过");
              }
            } catch (err) {
              testOutput = `测试失败：${err?.message || String(err)}\n\n排查提示：\n1. 国内直连 *.workers.dev 常被阻断，请开代理或在 CF Worker 绑定自定义域名\n2. 确认已粘贴最新版 worker.js 并点击 Deploy`;
              roche.ui.toast("测试连接失败");
            }
            render();
          };

          el.querySelector("#cfg-reset-btn").onclick = async () => {
            const ok = await roche.ui.confirm({
              title: "清空全部插件数据",
              message: "将删除本地保存的 Cookie、Worker 地址、历史与缓存，确定继续吗？"
            });
            if (!ok) return;
            await roche.storage.delete(STORAGE_KEYS.SETTINGS);
            await roche.storage.delete(STORAGE_KEYS.HISTORY);
            await roche.storage.delete(STORAGE_KEYS.CACHE);
            removeMirror(LOCAL_SETTINGS_MIRROR_KEY);
            removeMirror(LOCAL_CACHE_MIRROR_KEY);
            settings = { ...DEFAULT_SETTINGS };
            history = [];
            previewData = null;
            testOutput = "";
            showCookieEditor = true;
            roche.ui.toast("已清空全部数据");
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
    version: "1.2.3",
    apps: [createAppDefinition()],

    chat: {
      promptOnly:
        "当用户发送小红书链接时，不要凭空猜测内容。若本轮上下文已提供解析结果（封面、文案、热评、视频画面与字幕），请直接基于这些内容回复；需要展示可视化卡片时可调用 render_xhs_card 工具。",

      async preflight(ctx) {
        const settings = await loadSettings(null);
        if (!settings.enableAutoPreflight || !safeUrl(settings.workerUrl)) return null;

        const url = extractXhsUrl(ctx?.latestUserMessage || "");
        if (!url) return null;

        try {
          const parsed = await parseXhsLink(url, {
            settings,
            useVision: settings.enableVision
          });
          return `[小红书链接自动解析结果]\n${buildModelText(parsed)}`;
        } catch (err) {
          return `[小红书链接解析失败] 链接：${url}，原因：${err?.message || String(err)}。请如实告知用户暂时无法读取，不要猜测。`;
        }
      },

      tools: [
        {
          id: "render_xhs_card",
          description: "解析小红书链接并在当前聊天中生成一张包含封面、文案、热评和视频解析的卡片。",
          parameters: { url: "string", useVision: "boolean" },
          async execute(args, ctx, roche) {
            const url = extractAnyUrl(args?.url || ctx?.latestUserMessage || "");
            if (!url) return { ok: false, error: "缺少有效链接" };
            try {
              const parsed = await parseXhsLink(url, { roche, useVision: args?.useVision });
              await roche.chat.createCard({
                conversationId: ctx.conversationId,
                messageType: CARD_TYPE_ID,
                isMe: false,
                senderId: ctx.contact?.id,
                cardData: parsed,
                modelText: buildModelText(parsed)
              });
              return {
                ok: true,
                title: parsed.title,
                author: parsed.author,
                hotCommentCount: parsed.hotComments.length,
                hasVisionSummary: Boolean(parsed.visionSummary)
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
              roche.ui.toast("缺少原链接");
              return;
            }
            roche.ui.toast("正在调用视觉模型分析视频/画面...");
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
              roche.ui.toast("画面解析已完成");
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
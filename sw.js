/* ============================================================================
 * KLC SimBusLo｜九龍城巴士佬模擬器 — 穩陣版 Service Worker (sw.js)
 * ----------------------------------------------------------------------------
 * 核心設計：
 *   1. Strict Cache-First（嚴格鎖定本地舊版 index.html）：
 *      就算 Kill App 重開都直接讀本地快取，唔會未問過就自動換新版，亦極慳 Data。
 *   2. 先問後更（由 index.html 偵測 version.json 後決定）：
 *      平時毋須次次修改本檔；更新版本時只需上載新版 index.html + version.json。
 *   3. 絕對唔郁更表資料：
 *      本檔只管理「klc-simbuslo-*」前綴嘅網頁檔案快取（Cache Storage）。
 *      Service Worker 本身無法存取 localStorage / sessionStorage，
 *      亦絕對唔會觸碰 IndexedDB（klc_simbuslo_v1_data 更表資料安全保留）。
 *   4. 雙重防卡死後門：
 *      - URL 後門：瀏覽器打開  網址/?force-refresh=1  即自動驗證並重抓新版快取
 *      - 按鈕後門：index.html 呼叫 postMessage({ type: 'FORCE_CLEAR_CACHE' })
 *      兩者都會「先成功抓到完整有效 HTML，先清空舊快取並寫入」，
 *      避免喺斷網或 GitHub 500 時誤刪唯一可用離線版本。
 * ============================================================================ */

'use strict';

const SW_VERSION = '1.0.0';
const CACHE_PREFIX = 'klc-simbuslo-';
const CACHE_NAME = CACHE_PREFIX + 'shell-v1';

// 全部用相對範圍路徑，確保相容 GitHub Pages 子路徑（例如 /KCSimBusLo/）
const SCOPE_URL = self.registration.scope;
const SCOPE_PATH = new URL(SCOPE_URL).pathname;
const SCOPE_PATH_NO_SLASH = SCOPE_PATH.endsWith('/') && SCOPE_PATH.length > 1
  ? SCOPE_PATH.slice(0, -1)
  : SCOPE_PATH;
const SHELL_URL = new URL('./index.html', SCOPE_URL).href;
const SHELL_PATH = new URL(SHELL_URL).pathname;

// ---------------------------------------------------------------------------
// 共用工具函式
// ---------------------------------------------------------------------------

/**
 * 移除 redirected 標記，避開 iOS Safari / 部分瀏覽器回傳導向回應時報錯
 */
async function toCleanResponse(res) {
  if (!res || !res.redirected) return res;
  const body = await res.clone().arrayBuffer();
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
}

/**
 * 檢查抓返嚟嘅 index.html 是否完整有效（防止 GitHub 500 或截斷檔覆蓋舊版）
 */
async function isValidHtmlResponse(res) {
  if (!res || !res.ok) return false;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return false;
  const text = await res.clone().text();
  if (text.length < 300) return false;
  return /<html[\s>]/i.test(text) && /<\/html>/i.test(text);
}

/**
 * 強制繞過瀏覽器快取，重新向伺服器抓取最新 index.html
 */
async function fetchFreshShell() {
  const bustUrl = SHELL_URL + '?_sw_ts=' + Date.now();
  const res = await fetch(bustUrl, {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  const okHtml = await isValidHtmlResponse(res);
  if (!okHtml) {
    throw new Error('INVALID_HTML_RESPONSE_' + (res ? res.status : 'EMPTY'));
  }
  return toCleanResponse(res);
}

/**
 * 安全清除本 App 專用網頁快取（只清 CACHE_PREFIX，絕不影響其他網站或更表資料）
 */
async function deleteAppCaches(keepCacheName) {
  const keys = await caches.keys();
  const targets = keys.filter(
    (key) => key.startsWith(CACHE_PREFIX) && key !== keepCacheName
  );
  await Promise.all(targets.map((key) => caches.delete(key)));
  return targets.length;
}

/**
 * 安全更新 index.html 快取：
 * 永遠「先抓取並驗證成功」先清快取 / 覆蓋，避免更新途中斷線卡死。
 */
async function updateShellCache(options) {
  const clearAllAppCaches = Boolean(options && options.clearAllAppCaches);
  const freshRes = await fetchFreshShell();

  if (clearAllAppCaches) {
    // 傳入 null 代表清走所有 klc-simbuslo-* 網頁快取，隨即重新寫入最新 index.html
    await deleteAppCaches(null);
  }

  const cache = await caches.open(CACHE_NAME);
  await cache.put(SHELL_URL, freshRes.clone());
  return freshRes;
}

function buildOfflineFallbackResponse() {
  const html =
    '<!DOCTYPE html><html lang="zh-HK"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>KLC SimBusLo - 離線提示</title>' +
    '<style>body{margin:0;background:#06231c;color:#e6f4ef;font-family:sans-serif;' +
    'display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;text-align:center}' +
    '.box{max-width:340px;background:#0d352b;border:1px solid #1e604f;border-radius:16px;padding:24px}' +
    'button{margin-top:16px;background:#10b981;color:#052e23;border:none;border-radius:10px;' +
    'padding:10px 20px;font-size:15px;font-weight:700}</style></head>' +
    '<body><div class="box"><h2>暫時無法載入畫面</h2>' +
    '<p>你目前可能離線或伺服器暫時忙碌；更表紀錄依然安全保留喺手機本地。</p>' +
    '<button onclick="location.reload()">重新嘗試</button></div></body></html>';
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function replyToClient(event, payload) {
  try {
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage(payload);
    } else if (event.source && typeof event.source.postMessage === 'function') {
      event.source.postMessage(payload);
    }
  } catch (err) {
    // 忽略已關閉視窗嘅回覆錯誤
  }
}

function isAppShellRequest(request, url) {
  if (request.mode === 'navigate') return true;
  const p = url.pathname;
  return p === SHELL_PATH || p === SCOPE_PATH || p === SCOPE_PATH_NO_SLASH;
}

// ---------------------------------------------------------------------------
// 生命週期：Install / Activate
// ---------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  // 唔盲目呼叫 skipWaiting()：日後如有新版 sw.js，亦要經頁面確認先接管。
  // （第一次安裝且無舊版 SW 時，瀏覽器會自動直接進入 activate。）
  event.waitUntil(
    updateShellCache({ clearAllAppCaches: false }).catch(() => {
      // 首次離線安裝時唔抛錯，待下次連線會再嘗試快取
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 只清理屬於 klc-simbuslo- 嘅舊快取名，唔郁更表資料
      await deleteAppCaches(CACHE_NAME);
      await self.clients.claim();
    })()
  );
});

// ---------------------------------------------------------------------------
// 請求攔截：Fetch
// ---------------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }

  // 跨網域請求（例如 CDN 字型／圖示）交返瀏覽器處理
  if (url.origin !== self.location.origin) return;

  const lowerPath = url.pathname.toLowerCase();

  // 1) version.json 及 sw.js：永遠直連網路（Network-Only，唔快取），確保偵測準確
  if (lowerPath.endsWith('/version.json') || lowerPath.endsWith('/sw.js')) {
    event.respondWith(
      fetch(request.url, { cache: 'no-store', credentials: 'same-origin' })
    );
    return;
  }

  // 2) changelog.json 及 manifest.json：Network-First，離線時先退回快取
  if (lowerPath.endsWith('/changelog.json') || lowerPath.endsWith('/manifest.json')) {
    event.respondWith(
      (async () => {
        const cleanKey = url.origin + url.pathname;
        try {
          const fresh = await fetch(request.url, {
            cache: 'no-store',
            credentials: 'same-origin',
          });
          if (fresh && fresh.ok && fresh.type === 'basic') {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(cleanKey, fresh.clone());
          }
          return fresh;
        } catch (err) {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match(cleanKey);
          if (cached) return cached;
          return new Response(
            JSON.stringify({ offline: true }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
            }
          );
        }
      })()
    );
    return;
  }

  // 3) App 主畫面（index.html / navigate）
  if (isAppShellRequest(request, url)) {
    const forceRefresh =
      url.searchParams.get('force-refresh') === '1' ||
      url.searchParams.get('clear-cache') === '1';

    // 防卡死 URL 後門：?force-refresh=1 或 ?clear-cache=1
    if (forceRefresh) {
      event.respondWith(
        (async () => {
          try {
            return await updateShellCache({ clearAllAppCaches: true });
          } catch (err) {
            // 抓唔到新版時，安全退回本地舊版避免白屏
            const cache = await caches.open(CACHE_NAME);
            const cached = await cache.match(SHELL_URL);
            if (cached) return cached;
            return buildOfflineFallbackResponse();
          }
        })()
      );
      return;
    }

    // 正常啟動 / Kill App 重開：嚴格 Cache-First（鎖死舊版，唔食 Data）
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(SHELL_URL);
        if (cached) return cached;

        try {
          return await updateShellCache({ clearAllAppCaches: false });
        } catch (err) {
          return buildOfflineFallbackResponse();
        }
      })()
    );
    return;
  }

  // 4) 其他同網域靜態檔（圖示、圖片、樣式、字型等）：Cache-First + 背景補快取
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;

      const fresh = await fetch(request);
      if (fresh && fresh.ok && fresh.type === 'basic') {
        await cache.put(request, fresh.clone());
      }
      return fresh;
    })()
  );
});

// ---------------------------------------------------------------------------
// 訊息通道：由 index.html 主動觸發更新 / 防卡死只清快取
// ---------------------------------------------------------------------------

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const type = data.type;

  // (A) 用戶確認「立即更新」後，才抓取新版 index.html 並寫入快取
  if (type === 'UPDATE_APP_NOW') {
    event.waitUntil(
      (async () => {
        try {
          await updateShellCache({ clearAllAppCaches: false });
          replyToClient(event, {
            ok: true,
            action: 'UPDATE_APP_NOW',
            swVersion: SW_VERSION,
          });
        } catch (err) {
          replyToClient(event, {
            ok: false,
            action: 'UPDATE_APP_NOW',
            error: err && err.message ? err.message : String(err),
          });
        }
      })()
    );
    return;
  }

  // (B) 防卡死後門：先驗證抓到有效新版 index.html，再清走所有 klc-simbuslo-* 快取重寫
  //     （絕不觸碰 localStorage / 更表資料）
  if (type === 'FORCE_CLEAR_CACHE') {
    event.waitUntil(
      (async () => {
        try {
          await updateShellCache({ clearAllAppCaches: true });
          replyToClient(event, {
            ok: true,
            action: 'FORCE_CLEAR_CACHE',
            swVersion: SW_VERSION,
          });
        } catch (err) {
          replyToClient(event, {
            ok: false,
            action: 'FORCE_CLEAR_CACHE',
            error: err && err.message ? err.message : String(err),
          });
        }
      })()
    );
    return;
  }

  // (C) 緊急純清快取指令（不重新抓檔；僅供設定頁高階救援用，仍不碰 localStorage）
  if (type === 'WIPE_CACHE_ONLY') {
    event.waitUntil(
      (async () => {
        try {
          const deleted = await deleteAppCaches(null);
          replyToClient(event, {
            ok: true,
            action: 'WIPE_CACHE_ONLY',
            deleted,
          });
        } catch (err) {
          replyToClient(event, {
            ok: false,
            action: 'WIPE_CACHE_ONLY',
            error: err && err.message ? err.message : String(err),
          });
        }
      })()
    );
    return;
  }

  // (D) 配合日後更新 sw.js 本身時手動接管
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
    replyToClient(event, { ok: true, action: 'SKIP_WAITING' });
    return;
  }

  // (E) 查詢快取狀態（供設定頁診斷）
  if (type === 'GET_STATUS') {
    event.waitUntil(
      (async () => {
        const keys = await caches.keys();
        const appCaches = keys.filter((k) => k.startsWith(CACHE_PREFIX));
        const cache = await caches.open(CACHE_NAME);
        const hasShell = Boolean(await cache.match(SHELL_URL));
        replyToClient(event, {
          ok: true,
          action: 'GET_STATUS',
          swVersion: SW_VERSION,
          cacheName: CACHE_NAME,
          hasShell,
          caches: appCaches,
        });
      })()
    );
  }
});

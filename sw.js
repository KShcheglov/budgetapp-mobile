// Service worker для мобильной страницы-просмотрщика бюджета.
// Три стратегии:
// 1. Сама страница (переход на неё, index.html) - СЕТЬ в приоритете, с
//    проверкой свежести у сервера (cache: 'no-cache' - если файл не
//    менялся, сервер отвечает коротким 304). Без сети - копия из кэша.
//    Раньше страница бралась из кэша в первую очередь, и новая версия
//    доходила до телефона только через смену CACHE_NAME ниже. Хуже того:
//    при установке новой версии cache.addAll брал index.html из обычного
//    HTTP-кэша браузера (GitHub Pages отдаёт max-age=600), и если две
//    версии выходили с разницей меньше 10 минут, в кэш новой версии
//    ложилась старая страница - телефон застревал на ней до следующей
//    версии (так и случилось с v17/v18).
// 2. Остальная статика (manifest, иконки) - кэш в приоритете, сеть как
//    запасной вариант. При установке всё качается мимо HTTP-кэша
//    (cache: 'reload').
// 3. SNAPSHOT_CACHE - только ПОСЛЕДНИЙ удачно загруженный снимок данных:
//    сеть в приоритете (свежие цифры, когда связь есть); без сети, при
//    молчании сервера дольше 4 с и при его ошибках - этот снимок со старой
//    пометкой "Обновлено...". Страница очищает этот кэш
//    при смене ссылки (saveLink в index.html).

const CACHE_NAME = 'budgetapp-mobile-v29'; // тот же номер - APP_VERSION в index.html
const SNAPSHOT_CACHE = 'budgetapp-snapshot'; // то же имя - в index.html
const APP_SHELL = ['./', './index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' })))
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter((n) => n !== CACHE_NAME && n !== SNAPSHOT_CACHE).map((n) => caches.delete(n)))
    )
  );
  self.clients.claim();
});

// Сколько ждать сеть, когда есть что показать из памяти телефона. Раньше
// таймаута не было: сервер принял соединение и молчит (метро, лифт) -
// страница висела на "Загружаю...", хотя хороший снимок лежал в кэше.
// Ответ, пришедший позже, всё равно сохраняется - покажется в следующий раз.
const NETWORK_TIMEOUT_MS = 4000;
const TIMED_OUT = Symbol('timeout');

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), NETWORK_TIMEOUT_MS); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Сохраняем только настоящий снимок: ответ 200 со страницей входа или
// ошибкой Dropbox раньше затирал последний хороший снимок.
async function saveSnapshot(req, resp) {
  let data = null;
  try { data = await resp.clone().json(); } catch (e) { return; }
  if (!data || data.ok !== true) return;
  const cache = await caches.open(SNAPSHOT_CACHE);
  await cache.put(req, resp);
  for (const key of await cache.keys()) if (key.url !== req.url) await cache.delete(key);
}

// Снимок из памяти телефона с пометкой: страница пишет, что данные не
// свежие (navigator.onLine для этого не годится - он true и при Wi-Fi
// без интернета).
async function savedSnapshot(req) {
  const cached = await caches.open(SNAPSHOT_CACHE).then((cache) => cache.match(req));
  if (!cached) return null;
  const headers = new Headers(cached.headers);
  headers.set('X-From-Cache', '1');
  return new Response(await cached.arrayBuffer(), { status: 200, headers });
}

async function snapshotNetworkFirst(req, network) {
  let resp;
  try {
    resp = await withTimeout(network);
  } catch (e) {
    const saved = await savedSnapshot(req);
    if (saved) return saved;
    throw e;
  }
  // Молчит или занят (429, 5xx) - показать сохранённое. 403/404 - нет: ссылку
  // удалили, и об этом надо сказать, а не прятать за старыми цифрами.
  if (resp === TIMED_OUT || resp.status === 429 || resp.status >= 500) {
    return (await savedSnapshot(req)) || (resp === TIMED_OUT ? network : resp);
  }
  return resp;
}

async function savedPage(req) {
  return (await caches.match(req, { ignoreSearch: true })) || caches.match('./index.html');
}

async function pageNetworkFirst(req, network) {
  let resp;
  try {
    resp = await withTimeout(network);
  } catch (e) {
    const saved = await savedPage(req);
    if (saved) return saved;
    throw e;
  }
  return resp === TIMED_OUT ? (await savedPage(req)) || network : resp;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const isSameOrigin = new URL(req.url).origin === self.location.origin;

  if (isSameOrigin && req.mode === 'navigate') {
    const network = fetch(req, { cache: 'no-cache' });
    // Копию снимаем сразу по приходу ответа, до отдачи странице: тело ответа читается один раз.
    const saved = network.then((resp) => {
      if (!resp.ok) return;
      const copy = resp.clone();
      return caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
    }).catch(() => {});
    event.waitUntil(saved);
    event.respondWith(pageNetworkFirst(req, network));
    return;
  }

  if (isSameOrigin) {
    event.respondWith(caches.match(req).then((cached) => cached || fetch(req)));
    return;
  }

  // Запрос к Dropbox (или куда угодно ещё) - сеть в приоритете.
  const network = fetch(req);
  event.waitUntil(network.then((resp) => (resp.ok ? saveSnapshot(req, resp.clone()) : undefined)).catch(() => {}));
  event.respondWith(snapshotNetworkFirst(req, network));
});

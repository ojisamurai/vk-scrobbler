#!/usr/bin/env node
'use strict';

/*
 * VK Music Scrobbler — локальный сервер без внешних зависимостей.
 *
 * Что делает:
 *   1. Отдаёт index.html на http://localhost:8787
 *   2. /api/status?user=<ник>  — проксирует страницу vk.ru/<ник> и возвращает
 *      { status, statusAudio } (обход CORS для браузера).
 *   3. /api/history?user=<ник>&limit=100 — история из SQLite (GET), очистка (DELETE).
 *   4. Встроенный коллектор: сам опрашивает VK каждые COLLECT_INTERVAL секунд
 *      (по умолчанию 15) и пишет сессии прослушивания в SQLite (data/scrobbles.db).
 *
 * Переменные окружения:
 *   PORT=8787, HOST=127.0.0.1, COLLECT_USER=med0week, COLLECT_INTERVAL=15,
 *   COLLECT=0 (выключить коллектор), DB_PATH=... , NO_OPEN=1 (не открывать браузер)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { normalizeUser, parseVkHtml, fetchProfile, sliceBalancedJson } = require('./lib/vk');
const store = require('./lib/store');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const COLLECT_USER = normalizeUser(process.env.COLLECT_USER || 'med0week') || 'med0week';
const COLLECT_INTERVAL_SEC = Math.max(5, Number(process.env.COLLECT_INTERVAL) || 15);
const COLLECT_ENABLED = process.env.COLLECT !== '0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'scrobbles.db');
const OPEN_BROWSER = process.env.NO_OPEN !== '1';
const INDEX_PATH = path.join(__dirname, 'index.html');

const db = store.openDatabase(DB_PATH);

// ────────────────────────── коллектор ──────────────────────────

let collectTimer = null;
let collecting = false;

function log(...args) {
  console.log(`[${new Date().toLocaleTimeString('ru-RU')}]`, ...args);
}

function describeTrack(track) {
  if (!track) return 'тишина';
  const artists =
    track.artists && track.artists.length > 1 ? `; исп.: ${track.artists.join(' | ')}` : '';
  return `${track.artist} — ${track.title} [${track.source}${artists}]`;
}

async function collectNow() {
  if (collecting) return;
  collecting = true;
  const started = Date.now();
  try {
    const parsed = await fetchProfile(COLLECT_USER);
    const track = store.decideTrack(parsed);
    const now = Date.now();
    const result = store.applyCheck(db, COLLECT_USER, track, now, {
      staleAfterMs: Math.max(45000, COLLECT_INTERVAL_SEC * 3000),
    });
    log(
      `${COLLECT_USER}: ${describeTrack(track)} -> ${result.action}` +
        (result.id ? ` #${result.id}` : '') +
        ` (${Date.now() - started} мс)`
    );
  } catch (err) {
    log(`${COLLECT_USER}: ошибка — ${err && err.message ? err.message : err}`);
  } finally {
    collecting = false;
  }
}

function scheduleCollect() {
  if (!COLLECT_ENABLED) return;
  collectTimer = setTimeout(async () => {
    await collectNow();
    scheduleCollect();
  }, COLLECT_INTERVAL_SEC * 1000);
}

function startCollector() {
  if (!COLLECT_ENABLED) {
    log('Коллектор отключён (COLLECT=0)');
    return;
  }
  log(
    `Коллектор: vk.ru/${COLLECT_USER}, каждые ${COLLECT_INTERVAL_SEC} с, база: ${DB_PATH}`
  );
  collectNow().finally(scheduleCollect);
}

// ────────────────────────── HTTP ──────────────────────────

function corsHeaders(extra) {
  return Object.assign(
    {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, DELETE, OPTIONS',
      'access-control-allow-headers': '*',
    },
    extra || {}
  );
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(
    statusCode,
    corsHeaders({
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
    })
  );
  res.end(body);
}

function sendIndex(res) {
  let html;
  try {
    html = fs.readFileSync(INDEX_PATH);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Не найден index.html рядом с server.js');
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': html.length,
    'cache-control': 'no-store',
  });
  res.end(html);
}

async function handleStatus(res, url) {
  const user = normalizeUser(url.searchParams.get('user') || COLLECT_USER);
  if (!user) {
    sendJson(res, 400, { ok: false, error: 'Некорректный ник профиля VK' });
    return;
  }
  const started = Date.now();
  try {
    const parsed = await fetchProfile(user);
    const payload = {
      ok: true,
      user,
      sourceUrl: `https://vk.ru/${user}`,
      status: parsed.status,
      statusAudio: parsed.statusAudio,
      fetchedAt: new Date().toISOString(),
      ms: Date.now() - started,
    };
    sendJson(res, 200, payload);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    sendJson(res, 502, { ok: false, user, error: message, fetchedAt: new Date().toISOString() });
  }
}

function handleHistoryGet(res, url) {
  const user = normalizeUser(url.searchParams.get('user') || COLLECT_USER);
  if (!user) {
    sendJson(res, 400, { ok: false, error: 'Некорректный ник профиля VK' });
    return;
  }
  const limit = Number(url.searchParams.get('limit')) || 100;
  try {
    const scrobbles = store.listScrobbles(db, user, limit);
    sendJson(res, 200, {
      ok: true,
      user,
      count: scrobbles.length,
      storage: 'sqlite',
      scrobbles,
    });
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      user,
      error: err && err.message ? err.message : String(err),
    });
  }
}

function handleHistoryDelete(res, url) {
  const user = normalizeUser(url.searchParams.get('user') || COLLECT_USER);
  if (!user) {
    sendJson(res, 400, { ok: false, error: 'Некорректный ник профиля VK' });
    return;
  }
  try {
    const deleted = store.deleteUserHistory(db, user);
    log(`${user}: история очищена (${deleted} записей)`);
    sendJson(res, 200, { ok: true, user, deleted });
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      user,
      error: err && err.message ? err.message : String(err),
    });
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders({ 'access-control-max-age': '600' }));
    res.end();
    return;
  }

  const pathname = url.pathname;

  if (pathname === '/api/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
      return;
    }
    await handleStatus(res, url);
    return;
  }

  if (pathname === '/api/history') {
    if (req.method === 'GET') {
      handleHistoryGet(res, url);
      return;
    }
    if (req.method === 'DELETE') {
      handleHistoryDelete(res, url);
      return;
    }
    sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    sendIndex(res);
    return;
  }

  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404');
});

function openBrowser(target) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', target], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    /* не критично */
  }
}

if (require.main === module) {
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.log(`Порт ${PORT} уже занят — похоже, сервер уже запущен.`);
      console.log(`Откройте в браузере: http://localhost:${PORT}`);
      process.exit(1);
    }
    console.error('Ошибка сервера:', err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    const pageUrl = `http://localhost:${PORT}`;
    console.log('┌──────────────────────────────────────────────┐');
    console.log('│  VK Music Scrobbler                          │');
    console.log('└──────────────────────────────────────────────┘');
    console.log(`Страница:  ${pageUrl}`);
    console.log(`Профиль:   https://vk.ru/${COLLECT_USER}`);
    console.log(`База:      ${DB_PATH}`);
    console.log('Остановить: Ctrl+C');
    console.log('');
    if (OPEN_BROWSER) openBrowser(pageUrl);
    startCollector();
  });

  const shutdown = () => {
    if (collectTimer) clearTimeout(collectTimer);
    try {
      db.close();
    } catch {
      /* уже закрыта */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  parseVkHtml,
  normalizeUser,
  sliceBalancedJson,
  store,
  db,
  server,
  collectNow,
};

'use strict';

/*
 * Экспорт данных для статической веб-страницы (GitHub Pages, папка docs/).
 *
 * Коллектор раз в commit-every секунд (вместе с коммитом SQLite) обновляет:
 *   docs/data/status.json  — что играет сейчас (или тишина), время проверки;
 *   docs/data/history.json — последние 300 скробблов и статистика.
 * Страница docs/index.html читает эти JSON с GitHub Pages / raw.githubusercontent.com.
 */

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const HISTORY_LIMIT = 300;

function buildWebExport(db, user, state = {}) {
  const now = Number.isFinite(state.now) ? state.now : Date.now();
  const scrobbles = store.listScrobbles(db, user, HISTORY_LIMIT);
  const open = store.getOpenScrobble(db, user);
  const stats = store.getStats(db, user);

  const status = {
    version: 1,
    user,
    generatedAt: now,
    updatedAt: new Date(now).toISOString(),
    playing: open
      ? {
          id: open.id,
          artist: open.artist,
          artists: open.artists,
          title: open.title,
          source: open.source,
          duration: open.duration,
          cover: open.cover,
          startedAt: open.startedAt,
          lastSeenAt: open.lastSeenAt,
        }
      : null,
    lastAction: state.action || null,
    totalScrobbles: stats.totalScrobbles,
  };

  const history = {
    version: 1,
    user,
    generatedAt: now,
    updatedAt: new Date(now).toISOString(),
    totalScrobbles: stats.totalScrobbles,
    totalListenMs: stats.totalListenMs,
    firstStartedAt: stats.firstStartedAt,
    artistsCount: stats.artistsCount,
    topArtists: stats.topArtists,
    scrobbles,
  };

  return { status, history };
}

/**
 * Пишет docs/data/status.json и docs/data/history.json, если папка docs/ есть рядом.
 * Возвращает true, если файлы записаны.
 */
function writeWebExport(db, user, state = {}, cwd = process.cwd()) {
  const docsDir = path.join(cwd, 'docs');
  if (!fs.existsSync(docsDir)) return false;
  const dataDir = path.join(docsDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const { status, history } = buildWebExport(db, user, state);
  fs.writeFileSync(path.join(dataDir, 'status.json'), JSON.stringify(status) + '\n');
  fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify(history) + '\n');
  return true;
}

module.exports = { HISTORY_LIMIT, buildWebExport, writeWebExport };

'use strict';

/*
 * Хранилище скробблов + общие правила разбора трека.
 *
 * База: SQLite через встроенный модуль Node.js `node:sqlite` (без зависимостей).
 * Файл по умолчанию: data/scrobbles.db (задаётся через DB_PATH).
 *
 * Таблицы:
 *   artists          — уникальные исполнители (после разбиения по , & x feat.)
 *   scrobbles        — сессии прослушивания (started_at/ended_at/last_seen_at, мс;
 *                      confirmed=0 — трек ещё проверяется, в историю/статистику не входит;
 *                      checks — сколько проверок подряд он уже выдержал)
 *   scrobble_artists — связь скроббла с исполнителями (с порядком)
 *
 * Правила учёта:
 *   - трек попадает в историю и статистику только после 3 проверок подряд одним и тем же
 *     треком (CONFIRM_CHECKS); до этого он виден в «сейчас играет», но не в счётчиках;
 *   - «Время в музыке» считается не по длительности сессии, а по длительности трека из VK
 *     (duration, сек); если она больше 10 минут — засчитывается 3 минуты;
 *   - один и тот же трек не записывается дважды подряд: при паузе/возврате/повторе подряд
 *     переоткрывается последняя запись; повтор «через один» (A → B → A) разрешён.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS artists (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  name     TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS scrobbles (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user         TEXT NOT NULL,
  artist_raw   TEXT NOT NULL,
  title        TEXT NOT NULL,
  source       TEXT NOT NULL DEFAULT 'status_audio',
  duration     INTEGER,
  cover        TEXT,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  last_seen_at INTEGER NOT NULL,
  confirmed    INTEGER NOT NULL DEFAULT 1,
  checks       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_scrobbles_user_started ON scrobbles(user, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_scrobbles_user_open ON scrobbles(user, ended_at);

CREATE TABLE IF NOT EXISTS scrobble_artists (
  scrobble_id INTEGER NOT NULL REFERENCES scrobbles(id) ON DELETE CASCADE,
  artist_id   INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scrobble_id, artist_id)
);

CREATE INDEX IF NOT EXISTS idx_scrobble_artists_artist ON scrobble_artists(artist_id);
`;

// Трек попадает в историю/статистику только после 3 проверок подряд одним и тем же треком.
const CONFIRM_CHECKS = 3;
// Для «Времени в музыке» берём длительность трека из VK, а не время сессии.
// Если заявленная длительность больше 10 минут (реаплоады и т.п.) — считаем 3 минуты.
const MAX_DURATION_SEC = 600;
const LONG_DURATION_SEC = 180;

// ────────────────────────── разбор трека и исполнителей ──────────────────────────

/** Делит текст статуса по тире: «Исполнитель — Трек». */
function parseStatusText(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const separators = [' — ', ' – ', ' - ', '—', '–'];
  for (const sep of separators) {
    const i = t.indexOf(sep);
    if (i > 0) {
      const artist = t.slice(0, i).trim();
      const title = t.slice(i + sep.length).trim();
      if (artist && title) return { artist, title };
    }
  }
  return null;
}

/**
 * Правила разбиения строки исполнителей на отдельных артистов:
 *   - запятая `,`
 *   - амперсанд `&`
 *   - `x` / `X` / `×` как отдельный разделитель между именами («A x B», «A×B»)
 *   - `feat.` / `feat` / `ft.` / `ft` / `featuring`
 * Возвращает массив имён без пустых и без дублей (без учёта регистра), порядок сохраняется.
 */
const ARTIST_SPLIT_RE = /\s*(?:,|&|×|\s[xX]\s|\b(?:feat(?:uring)?|ft)\.?\s+)\s*/g;

function splitArtists(raw) {
  if (raw === null || raw === undefined) return [];
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s) return [];
  const parts = s.split(ARTIST_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const key = p.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out.length ? out : [s];
}

/**
 * Решает, какой трек сейчас играет:
 *  1) текст статуса с тире — приоритет (source = 'status');
 *  2) иначе музыкальный статус ВК status_audio (source = 'status_audio');
 *  3) иначе null — тишина.
 * К результату добавляется массив artists (разбиение artist по правилам splitArtists).
 */
function decideTrack(data) {
  if (!data) return null;
  let base = null;
  const fromText = parseStatusText(data.status);
  if (fromText) {
    const sa = data.statusAudio;
    base = {
      artist: fromText.artist,
      title: fromText.title,
      cover: sa && sa.cover ? sa.cover : null,
      duration: sa && Number.isFinite(sa.duration) ? sa.duration : null,
      source: 'status',
    };
  } else if (data.statusAudio && data.statusAudio.artist && data.statusAudio.title) {
    const sa = data.statusAudio;
    base = {
      artist: String(sa.artist),
      title: String(sa.title),
      cover: sa.cover || null,
      duration: Number.isFinite(sa.duration) ? sa.duration : null,
      source: 'status_audio',
    };
  }
  if (!base) return null;
  base.artists = splitArtists(base.artist);
  return base;
}

function trackKeyOf(track) {
  return (
    String(track.artist || '').trim().toLocaleLowerCase() +
    '|||' +
    String(track.title || '').trim().toLocaleLowerCase()
  );
}

// ────────────────────────── база данных ──────────────────────────

/** Добавляет новые колонки в старую базу (миграция без потери данных). */
function ensureColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(scrobbles)').all().map((r) => r.name));
  if (!cols.has('confirmed')) {
    db.exec('ALTER TABLE scrobbles ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
  }
  if (!cols.has('checks')) {
    db.exec('ALTER TABLE scrobbles ADD COLUMN checks INTEGER NOT NULL DEFAULT 0');
  }
}

/**
 * Убирает повторы одного и того же трека дважды подряд (идемпотентно):
 * из серии одинаковых подряд идущих записей оставляет последнюю.
 * Повтор «через один» (A, B, A) разрешён и не трогается.
 */
function dedupeConsecutiveScrobbles(db) {
  const users = db.prepare('SELECT DISTINCT user FROM scrobbles').all().map((r) => r.user);
  for (const user of users) {
    const rows = db
      .prepare('SELECT id, artist_raw, title FROM scrobbles WHERE user = ? ORDER BY id ASC')
      .all(user);
    const toDelete = [];
    let prev = null;
    for (const row of rows) {
      const key = trackKeyOf({ artist: row.artist_raw, title: row.title });
      if (prev && key === prev.key) toDelete.push(Number(prev.id));
      prev = { id: row.id, key };
    }
    if (!toDelete.length) continue;
    db.exec('BEGIN');
    try {
      const delArtists = db.prepare('DELETE FROM scrobble_artists WHERE scrobble_id = ?');
      const delScrobble = db.prepare('DELETE FROM scrobbles WHERE id = ?');
      for (const id of toDelete) {
        delArtists.run(id);
        delScrobble.run(id);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  ensureColumns(db);
  dedupeConsecutiveScrobbles(db);
  return db;
}

function getScrobbleArtists(db, scrobbleId) {
  return db
    .prepare(
      `SELECT a.name AS name
         FROM scrobble_artists sa
         JOIN artists a ON a.id = sa.artist_id
        WHERE sa.scrobble_id = ?
        ORDER BY sa.position, a.id`
    )
    .all(scrobbleId)
    .map((r) => r.name);
}

function getOpenScrobble(db, user) {
  const row = db
    .prepare(
      `SELECT id, user, artist_raw, title, source, duration, cover,
              started_at, ended_at, last_seen_at, confirmed, checks
         FROM scrobbles
        WHERE user = ? AND ended_at IS NULL
        ORDER BY id DESC
        LIMIT 1`
    )
    .get(user);
  if (!row) return null;
  return {
    id: Number(row.id),
    user: row.user,
    artist: row.artist_raw,
    title: row.title,
    source: row.source,
    duration: row.duration === null || row.duration === undefined ? null : Number(row.duration),
    cover: row.cover || null,
    startedAt: Number(row.started_at),
    lastSeenAt: Number(row.last_seen_at),
    confirmed: Number(row.confirmed) === 1 ? 1 : 0,
    checks: Number(row.checks) || 0,
    key: trackKeyOf({ artist: row.artist_raw, title: row.title }),
    artists: getScrobbleArtists(db, Number(row.id)),
  };
}

/** Последний подтверждённый скроббл пользователя (для правила «не два одинаковых подряд»). */
function getLastConfirmedScrobble(db, user) {
  const row = db
    .prepare(
      `SELECT id, artist_raw, title, duration, cover, started_at, last_seen_at
         FROM scrobbles
        WHERE user = ? AND confirmed = 1
        ORDER BY id DESC
        LIMIT 1`
    )
    .get(user);
  if (!row) return null;
  return {
    id: Number(row.id),
    artist: row.artist_raw,
    title: row.title,
    duration: row.duration === null || row.duration === undefined ? null : Number(row.duration),
    cover: row.cover || null,
    startedAt: Number(row.started_at),
    lastSeenAt: Number(row.last_seen_at),
    key: trackKeyOf({ artist: row.artist_raw, title: row.title }),
  };
}

function getOrCreateArtist(db, name) {
  const clean = name.trim();
  const key = clean.toLocaleLowerCase();
  const row = db.prepare('SELECT id FROM artists WHERE name_key = ?').get(key);
  if (row) return Number(row.id);
  const res = db.prepare('INSERT INTO artists (name, name_key) VALUES (?, ?)').run(clean, key);
  return Number(res.lastInsertRowid);
}

function startScrobble(db, user, track, now, opts = {}) {
  const artists =
    Array.isArray(track.artists) && track.artists.length
      ? track.artists
      : splitArtists(track.artist);
  const duration = Number.isFinite(track.duration) ? track.duration : null;
  const cover = track.cover || null;
  const source = track.source === 'status' ? 'status' : 'status_audio';
  const confirmed = opts.confirmed === 0 ? 0 : 1;
  const checks = Number.isFinite(opts.checks) ? Number(opts.checks) : confirmed ? 0 : 1;

  db.exec('BEGIN');
  try {
    const res = db
      .prepare(
        `INSERT INTO scrobbles
           (user, artist_raw, title, source, duration, cover,
            started_at, ended_at, last_seen_at, confirmed, checks)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(user, track.artist, track.title, source, duration, cover, now, now, confirmed, checks);
    const id = Number(res.lastInsertRowid);
    const insArtist = db.prepare(
      'INSERT OR IGNORE INTO scrobble_artists (scrobble_id, artist_id, position) VALUES (?, ?, ?)'
    );
    artists.forEach((name, i) => insArtist.run(id, getOrCreateArtist(db, name), i));
    db.exec('COMMIT');
    return id;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function touchScrobble(db, id, track, now) {
  const duration = Number.isFinite(track.duration) ? track.duration : null;
  const cover = track.cover || null;
  db.prepare(
    `UPDATE scrobbles
        SET last_seen_at = ?,
            duration = COALESCE(?, duration),
            cover = COALESCE(?, cover)
      WHERE id = ?`
  ).run(now, duration, cover, id);
}

function closeScrobble(db, id, endedAt) {
  db.prepare('UPDATE scrobbles SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(
    Math.max(0, Math.floor(endedAt)),
    id
  );
}

/** Удаляет неподтверждённый (ожидающий 3 проверок) скроббл. */
function deletePendingScrobble(db, id) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM scrobble_artists WHERE scrobble_id = ?').run(id);
    db.prepare('DELETE FROM scrobbles WHERE id = ? AND confirmed = 0').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Обновляет счётчик проверок у неподтверждённого трека. */
function updatePendingScrobble(db, id, checks, track, now, resetStart) {
  const duration = Number.isFinite(track.duration) ? track.duration : null;
  const cover = track.cover || null;
  if (resetStart) {
    db.prepare(
      `UPDATE scrobbles
          SET checks = ?,
              started_at = ?,
              last_seen_at = ?,
              duration = COALESCE(?, duration),
              cover = COALESCE(?, cover)
        WHERE id = ?`
    ).run(checks, now, now, duration, cover, id);
  } else {
    db.prepare(
      `UPDATE scrobbles
          SET checks = ?,
              last_seen_at = ?,
              duration = COALESCE(?, duration),
              cover = COALESCE(?, cover)
        WHERE id = ?`
    ).run(checks, now, duration, cover, id);
  }
}

/** Трек подтверждён (3 проверки подряд) — с этого момента он в истории и статистике. */
function confirmScrobble(db, id, checks, track, now) {
  const duration = Number.isFinite(track.duration) ? track.duration : null;
  const cover = track.cover || null;
  db.prepare(
    `UPDATE scrobbles
        SET confirmed = 1,
            checks = ?,
            last_seen_at = ?,
            duration = COALESCE(?, duration),
            cover = COALESCE(?, cover)
      WHERE id = ?`
  ).run(checks, now, duration, cover, id);
}

/**
 * Переоткрывает последний подтверждённый скроббл того же трека: пауза/возврат/повтор
 * подряд не создают вторую запись в истории. Начало отсчёта «сейчас играет» — с сейчас.
 */
function reopenScrobble(db, id, track, now) {
  const duration = Number.isFinite(track.duration) ? track.duration : null;
  const cover = track.cover || null;
  db.prepare(
    `UPDATE scrobbles
        SET started_at = ?,
            ended_at = NULL,
            last_seen_at = ?,
            duration = COALESCE(?, duration),
            cover = COALESCE(?, cover),
            confirmed = 1,
            checks = MAX(checks, ?)
      WHERE id = ?`
  ).run(now, now, duration, cover, CONFIRM_CHECKS, id);
}

/**
 * Главная функция коллектора: применяет результат одной проверки к базе.
 *
 * Правила:
 *   - трек попадает в историю/статистику только после 3 проверок подряд одним и тем же
 *     треком (до этого он виден в «сейчас играет», но не в истории и не в счётчиках);
 *   - один и тот же трек не записывается дважды подряд: если после паузы/возврата снова
 *     идёт тот же трек, что и в последнем подтверждённом скроббле, запись переоткрывается,
 *     а не создаётся заново (повтор «через один» A → B → A разрешён).
 *
 * options:
 *   staleAfterMs  — если открытый скроббл видели дольше этого назад, он считается
 *                   «зависшим» (сервер был выключен): закрываем его по last_seen_at.
 *   endAtLastSeen — закрывать сессии по last_seen_at, а не по «сейчас»
 *                   (режим редких запусков по расписанию, cron).
 *   confirmChecks — сколько проверок подряд нужно для подтверждения (по умолчанию 3).
 *
 * Возвращает { action, id }:
 *   'pending' (ещё проверяется) | 'started' (подтверждён) | 'touched' |
 *   'resumed' (тот же трек после паузы/повтора) | 'discarded' (не подтвердился) |
 *   'stopped' | 'idle'
 */
function applyCheck(db, user, track, now, options = {}) {
  const staleAfterMs = Number.isFinite(options.staleAfterMs) ? options.staleAfterMs : 60000;
  const endAtLastSeen = options.endAtLastSeen === true;
  const confirmChecks =
    Number.isFinite(options.confirmChecks) && options.confirmChecks > 0
      ? Math.floor(options.confirmChecks)
      : CONFIRM_CHECKS;
  const open = getOpenScrobble(db, user);
  const gap = open ? now - open.lastSeenAt : 0;
  const stale = open ? gap > staleAfterMs : false;
  const closeBase = (row) =>
    Math.max(row.startedAt, stale || endAtLastSeen ? row.lastSeenAt : now);

  if (!track) {
    if (!open) return { action: 'idle', id: null };
    if (open.confirmed !== 1) {
      deletePendingScrobble(db, open.id);
      return { action: 'discarded', id: null };
    }
    closeScrobble(db, open.id, closeBase(open));
    return { action: 'stopped', id: open.id };
  }

  const key = trackKeyOf(track);

  // Тот же трек продолжает играть.
  if (open && open.key === key) {
    if (open.confirmed !== 1) {
      if (stale) {
        updatePendingScrobble(db, open.id, 1, track, now, true);
        return { action: 'pending', id: open.id, checks: 1 };
      }
      const checks = (open.checks || 0) + 1;
      if (checks >= confirmChecks) {
        confirmScrobble(db, open.id, checks, track, now);
        return { action: 'started', id: open.id };
      }
      updatePendingScrobble(db, open.id, checks, track, now, false);
      return { action: 'pending', id: open.id, checks };
    }
    if (stale) {
      reopenScrobble(db, open.id, track, now);
      return { action: 'resumed', id: open.id };
    }
    touchScrobble(db, open.id, track, now);
    return { action: 'touched', id: open.id };
  }

  // Трек сменился (или тишина): закрываем неподтверждённый (удаляем) или подтверждённый.
  if (open) {
    if (open.confirmed !== 1) {
      deletePendingScrobble(db, open.id);
    } else {
      closeScrobble(db, open.id, closeBase(open));
    }
  }

  // Не два одинаковых трека подряд: если новый трек совпадает с последним
  // подтверждённым — переоткрываем ту же запись (пауза, возврат, повтор подряд).
  const last = getLastConfirmedScrobble(db, user);
  if (last && last.key === key) {
    reopenScrobble(db, last.id, track, now);
    return { action: 'resumed', id: last.id };
  }

  // Новый трек: пока не подтверждён тремя проверками подряд, в историю не попадает.
  const id = startScrobble(db, user, track, now, { confirmed: 0, checks: 1 });
  if (confirmChecks <= 1) {
    confirmScrobble(db, id, 1, track, now);
    return { action: 'started', id };
  }
  return { action: 'pending', id, checks: 1 };
}

function safeParseArray(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function listScrobbles(db, user, limit = 100) {
  const lim = Math.min(500, Math.max(1, Math.floor(Number(limit) || 100)));
  const rows = db
    .prepare(
      `SELECT s.id, s.user, s.artist_raw, s.title, s.source, s.duration, s.cover,
              s.started_at, s.ended_at, s.last_seen_at,
              (SELECT json_group_array(name) FROM (
                 SELECT a.name AS name
                   FROM scrobble_artists sa
                   JOIN artists a ON a.id = sa.artist_id
                  WHERE sa.scrobble_id = s.id
                  ORDER BY sa.position, a.id
              )) AS artists_json
         FROM scrobbles s
        WHERE s.user = ? AND s.confirmed = 1
        ORDER BY s.id DESC
        LIMIT ?`
    )
    .all(user, lim);
  return rows.map((r) => ({
    id: Number(r.id),
    user: r.user,
    artistRaw: r.artist_raw,
    title: r.title,
    artists: safeParseArray(r.artists_json),
    source: r.source === 'status' ? 'status' : 'status_audio',
    duration: r.duration === null || r.duration === undefined ? null : Number(r.duration),
    cover: r.cover || null,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null || r.ended_at === undefined ? null : Number(r.ended_at),
    lastSeenAt: Number(r.last_seen_at),
  }));
}

function deleteUserHistory(db, user) {
  const info = db.prepare('DELETE FROM scrobbles WHERE user = ?').run(user);
  return Number(info.changes || 0);
}

/**
 * Сколько миллисекунд прослушивания засчитать за скроббл:
 * берём длительность трека из VK (duration, сек); если она больше 10 минут —
 * считаем 3 минуты; если длительности нет — откатываемся к длительности сессии.
 */
const LISTEN_MS_SQL =
  `CASE` +
  ` WHEN duration IS NOT NULL AND duration > ${MAX_DURATION_SEC} THEN ${LONG_DURATION_SEC * 1000}` +
  ` WHEN duration IS NOT NULL AND duration > 0 THEN CAST(duration AS INTEGER) * 1000` +
  ` ELSE MAX(0, COALESCE(ended_at, last_seen_at) - started_at)` +
  ` END`;

function countedListenMs(scrobble) {
  const d = Number(scrobble && scrobble.duration);
  if (Number.isFinite(d) && d > 0) {
    return (d > MAX_DURATION_SEC ? LONG_DURATION_SEC : d) * 1000;
  }
  const ended = scrobble && scrobble.endedAt !== null && scrobble.endedAt !== undefined
    ? Number(scrobble.endedAt)
    : Number(scrobble && scrobble.lastSeenAt);
  const started = Number(scrobble && scrobble.startedAt);
  return Math.max(0, (Number.isFinite(ended) ? ended : 0) - (Number.isFinite(started) ? started : 0));
}

/** Сводная статистика пользователя для веб-страницы (docs/data/history.json). */
function getStats(db, user) {
  const total = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              MIN(started_at) AS first,
              COALESCE(SUM(${LISTEN_MS_SQL}), 0) AS listen
         FROM scrobbles
        WHERE user = ? AND confirmed = 1`
    )
    .get(user);
  const artists = db
    .prepare(
      `SELECT COUNT(DISTINCT sa.artist_id) AS cnt
         FROM scrobble_artists sa
         JOIN scrobbles s ON s.id = sa.scrobble_id
        WHERE s.user = ? AND s.confirmed = 1`
    )
    .get(user);
  const top = db
    .prepare(
      `SELECT a.name AS name, COUNT(*) AS count
         FROM scrobble_artists sa
         JOIN artists a ON a.id = sa.artist_id
         JOIN scrobbles s ON s.id = sa.scrobble_id
        WHERE s.user = ? AND s.confirmed = 1
        GROUP BY a.id
        ORDER BY count DESC, a.name COLLATE NOCASE ASC
        LIMIT 24`
    )
    .all(user);
  return {
    totalScrobbles: Number(total.cnt) || 0,
    totalListenMs: Number(total.listen) || 0,
    firstStartedAt: total.first === null || total.first === undefined ? null : Number(total.first),
    artistsCount: Number(artists.cnt) || 0,
    topArtists: top.map((r) => ({ name: r.name, count: Number(r.count) })),
  };
}

module.exports = {
  CONFIRM_CHECKS,
  MAX_DURATION_SEC,
  LONG_DURATION_SEC,
  parseStatusText,
  splitArtists,
  decideTrack,
  trackKeyOf,
  openDatabase,
  getOpenScrobble,
  getLastConfirmedScrobble,
  startScrobble,
  touchScrobble,
  closeScrobble,
  countedListenMs,
  applyCheck,
  listScrobbles,
  deleteUserHistory,
  getStats,
};

#!/usr/bin/env node
'use strict';

/*
 * Сбор статуса VK для запуска по расписанию (GitHub Actions, cron, Планировщик Windows).
 *
 * Два режима:
 *
 * 1) Один цикл (по умолчанию):
 *      node collect.js [--user med0week] [--stale-sec 660] [--db data/scrobbles.db]
 *    Проверяет статус один раз, обновляет SQLite и завершается.
 *    Подходит для cron раз в 5–10 минут (stale-sec должен быть больше периода cron).
 *
 * 2) Длинный цикл (--loop) — для GitHub Actions, чтобы проверять каждые 15 секунд бесплатно:
 *      node collect.js --loop [--user med0week] [--interval 15] [--max-minutes 330]
 *                       [--stale-sec 60] [--commit-every 300] [--db data/scrobbles.db]
 *    Крутится внутри одного job'а (пока не выйдет max-minutes, максимум GitHub — 6 часов),
 *    каждые interval секунд опрашивает VK и пишет в SQLite. Раз в commit-every секунд
 *    коммитит и пушит изменения в git (если запущено в репозитории), а раз в heartbeat-hours
 *    обновляет data/heartbeat.txt, чтобы коммит был даже при тишине.
 *    В workflow с concurrency-группой следующий такой job стартует сразу после предыдущего.
 *
 * Переменные окружения: VK_USER (или COLLECT_USER), STALE_SEC, DB_PATH.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeUser, fetchProfile } = require('./lib/vk');
const store = require('./lib/store');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] !== undefined && !String(process.argv[i + 1]).startsWith('--')
    ? process.argv[i + 1]
    : fallback;
}

const hasFlag = (name) => process.argv.includes('--' + name);

const rawUser = arg('user', process.env.VK_USER || process.env.COLLECT_USER || 'med0week');
const user = normalizeUser(rawUser);
if (!user) {
  console.error(JSON.stringify({ ok: false, error: 'Некорректный ник профиля: ' + rawUser }));
  process.exit(2);
}

const dbPath = arg('db', process.env.DB_PATH || path.join(__dirname, 'data', 'scrobbles.db'));

function describeTrack(track) {
  if (!track) return 'тишина';
  const artists =
    track.artists && track.artists.length > 1 ? `; исп.: ${track.artists.join(' | ')}` : '';
  return `${track.artist} — ${track.title} [${track.source}${artists}]`;
}

/**
 * Коммит и пуш изменений (база, возможно другие файлы) в текущем git-репозитории.
 * Возвращает 'pushed' | 'nothing' | 'error'.
 */
function gitCommitPush(message, cwd) {
  const run = (args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

  const status = run(['status', '--porcelain']);
  if (status.status !== 0) {
    console.error('[git] status error:', (status.stderr || '').trim());
    return 'error';
  }
  if (!status.stdout.trim()) return 'nothing';

  const add = run(['add', '-A']);
  if (add.status !== 0) {
    console.error('[git] add error:', (add.stderr || '').trim());
    return 'error';
  }
  const commit = run(['commit', '-m', message]);
  if (commit.status !== 0) {
    console.error('[git] commit error:', (commit.stderr || commit.stdout || '').trim());
    return 'error';
  }
  // На случай, если в удалённом репозитории что-то изменилось (например, ручной коммит)
  run(['pull', '--rebase', '--autostash']);
  const push = run(['push']);
  if (push.status !== 0) {
    console.error('[git] push error:', (push.stderr || push.stdout || '').trim());
    return 'error';
  }
  return 'pushed';
}

/**
 * «Сердцебиение»: раз в heartbeatHours обновляет data/heartbeat.txt, чтобы коммиты были
 * даже когда ничего не играет (иначе GitHub отключит расписание после 60 дней простоя).
 */
function heartbeatIfDue(hours, cwd) {
  if (!(hours > 0)) return false;
  const file = path.join(cwd, 'data', 'heartbeat.txt');
  let last = 0;
  try {
    const t = Date.parse(require('node:fs').readFileSync(file, 'utf8').trim());
    if (Number.isFinite(t)) last = t;
  } catch {
    /* файла ещё нет */
  }
  if (Date.now() - last >= hours * 3600 * 1000) {
    require('node:fs').mkdirSync(path.dirname(file), { recursive: true });
    require('node:fs').writeFileSync(file, new Date().toISOString() + '\n');
    return true;
  }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ────────────────────────── режим 1: один цикл ──────────────────────────

async function runOnce() {
  const staleSec = Math.max(60, Number(arg('stale-sec', process.env.STALE_SEC || 660)) || 660);
  let db;
  try {
    db = store.openDatabase(dbPath);
    const parsed = await fetchProfile(user);
    const track = store.decideTrack(parsed);
    const now = Date.now();
    const result = store.applyCheck(db, user, track, now, {
      staleAfterMs: staleSec * 1000,
      endAtLastSeen: true,
    });
    console.log(
      JSON.stringify({
        ok: true,
        user,
        at: new Date(now).toISOString(),
        track: track
          ? {
              artist: track.artist,
              artists: track.artists,
              title: track.title,
              source: track.source,
              duration: track.duration,
            }
          : null,
        action: result.action,
        scrobbleId: result.id,
        db: dbPath,
      })
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        ok: false,
        user,
        error: err && err.message ? err.message : String(err),
      })
    );
    process.exitCode = 1;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
}

// ────────────────────────── режим 2: длинный цикл ──────────────────────────

async function runLoop() {
  const intervalSec = Math.max(5, Number(arg('interval', 15)) || 15);
  const maxMinutes = Math.max(0.05, Number(arg('max-minutes', 335)) || 335);
  const commitEverySec = Math.max(0, Number(arg('commit-every', 0)) || 0);
  const heartbeatHours = Math.max(0, Number(arg('heartbeat-hours', 24)) || 0);
  const loopStaleSec = Math.max(
    45,
    Number(arg('stale-sec', Math.max(45, intervalSec * 3))) || Math.max(45, intervalSec * 3)
  );
  const deadline = Date.now() + maxMinutes * 60 * 1000;

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log(
    `[loop] старт: user=${user}, interval=${intervalSec}с, max=${maxMinutes} мин, ` +
      `stale=${loopStaleSec}с, commit-every=${commitEverySec}с, heartbeat=${heartbeatHours}ч, db=${dbPath}`
  );

  let iteration = 0;
  let lastCommitAt = 0;
  let lastTrackLabel = '';

  while (!stopping && Date.now() < deadline) {
    const started = Date.now();
    iteration++;
    let db;
    let track = null;
    let trackChanged = false;
    try {
      db = store.openDatabase(dbPath);
      const parsed = await fetchProfile(user);
      track = store.decideTrack(parsed);
      const now = Date.now();
      const result = store.applyCheck(db, user, track, now, {
        staleAfterMs: loopStaleSec * 1000,
      });
      const label = describeTrack(track);
      if (label !== lastTrackLabel) {
        trackChanged = true;
        lastTrackLabel = label;
      }
      console.log(
        `[${new Date().toLocaleTimeString('ru-RU')}] #${iteration} ${label} -> ${result.action}` +
          (result.id ? ` #${result.id}` : '') +
          ` (${Date.now() - started} мс)`
      );
      db.close();
      db = null;

      if (commitEverySec > 0 && Date.now() - lastCommitAt >= commitEverySec * 1000) {
        lastCommitAt = Date.now();
        heartbeatIfDue(heartbeatHours, __dirname);
        const message = track
          ? `scrobble: ${track.artist} — ${track.title} (${result.action})`
          : `scrobble: тишина (${result.action})`;
        const commitResult = gitCommitPush(message, __dirname);
        console.log(
          commitResult === 'pushed'
            ? '[git] изменения отправлены в репозиторий'
            : commitResult === 'nothing'
              ? '[git] коммитить нечего'
              : '[git] не удалось закоммитить/отправить (см. выше)'
        );
      }
    } catch (err) {
      console.error(
        `[${new Date().toLocaleTimeString('ru-RU')}] #${iteration} ошибка — ` +
          `${err && err.message ? err.message : err}`
      );
      // не завершаем цикл из-за единичной ошибки сети/VK
      if (commitEverySec > 0 && Date.now() - lastCommitAt >= commitEverySec * 1000) {
        lastCommitAt = Date.now();
        gitCommitPush('scrobble: ошибка проверки', __dirname);
      }
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          /* ignore */
        }
      }
    }

    const elapsed = Date.now() - started;
    const remaining = deadline - Date.now();
    if (stopping || remaining <= 0) break;
    const wait = Math.min(Math.max(0, intervalSec * 1000 - elapsed), remaining);
    if (wait > 0) await sleep(wait);
  }

  console.log(`[loop] завершено: итераций ${iteration}`);
}

// ────────────────────────── запуск ──────────────────────────

if (hasFlag('loop')) {
  runLoop().catch((err) => {
    console.error('[loop] фатальная ошибка:', err && err.message ? err.message : err);
    process.exitCode = 1;
  });
} else {
  runOnce();
}

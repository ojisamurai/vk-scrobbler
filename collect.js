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
 *    Раз в commit-every секунд (и в одиночном режиме) обновляет docs/data/status.json и
 *    docs/data/history.json — данные для статической страницы docs/index.html (GitHub Pages).
 *    Раз в 10 секунд кладёт компактные «живые» данные в кольцо веток live-00 … live-35
 *    (ветка = номер 10-секундной корзины времени mod 36, один коммит через force-push) —
 *    страница видит «сейчас играет» и новые треки через ~10–20 секунд, не дожидаясь
 *    ни 5-минутного коммита БД, ни 5-минутного кэша raw.githubusercontent.com.
 *    `--live-every 0` отключает.
 *
 *    Флаг --relay (для GitHub Actions): в самом начале ставит в очередь следующий запуск
 *    этого же workflow через GitHub API (workflow_dispatch, токен GITHUB_TOKEN с правом
 *    actions: write). Не зависит от cron GitHub (он часто задерживается/не срабатывает):
 *    пока этот job работает, следующий ждёт в concurrency-группе и стартует сразу после
 *    завершения текущего. Если поставить не удалось — повторяет попытку раз в минуту.
 *
 * Переменные окружения: VK_USER (или COLLECT_USER), STALE_SEC, DB_PATH.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeUser, fetchProfile } = require('./lib/vk');
const store = require('./lib/store');
const webExport = require('./lib/export');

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
  const dirty = Boolean(status.stdout.trim());
  if (dirty) {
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
  }

  // Если коммитить нечего, но есть незапушенные коммиты (например, прошлый push не прошёл) — всё равно пробуем push.
  const ahead = run(['rev-list', '--count', '@{u}..HEAD']);
  const aheadCount = ahead.status === 0 ? Number(ahead.stdout.trim()) || 0 : -1;
  if (!dirty && aheadCount === 0) return 'nothing';

  // Сразу push; если отклонён (удалённый репозиторий ушёл вперёд — чужой коммит/гонка), делаем
  // pull --rebase --autostash и повторяем (до 3 попыток).
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const push = run(['push']);
    if (push.status === 0) return 'pushed';
    lastErr = (push.stderr || push.stdout || '').trim();
    if (attempt < 3) {
      const pull = run(['pull', '--rebase', '--autostash']);
      if (pull.status !== 0) {
        console.error('[git] pull --rebase error:', (pull.stderr || pull.stdout || '').trim());
        return 'error';
      }
    }
  }
  console.error('[git] push error:', lastErr);
  return 'error';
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

/**
 * Ставит в очередь следующий запуск workflow (workflow_dispatch) через GitHub API.
 * Работает только в GitHub Actions (нужны GITHUB_REPOSITORY и GITHUB_TOKEN с actions: write).
 * Возвращает { ok, status, ref?, error? }.
 */
async function relayNextRun() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!repo || !token) {
    return { ok: false, status: 0, error: 'нет GITHUB_REPOSITORY/GITHUB_TOKEN (запуск не в GitHub Actions)' };
  }
  const workflow = process.env.RELAY_WORKFLOW || 'collect.yml';
  const ref = process.env.RELAY_REF || process.env.GITHUB_REF_NAME || 'main';
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'vk-scrobbler-collector',
        },
        body: JSON.stringify({ ref }),
      }
    );
    if (res.status === 204) return { ok: true, status: 204, ref };
    const text = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: text.slice(0, 300) };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Обновляет одну ветку из «живого кольца» live-00 … live-35 одним коммитом
 * (force-push): в ней только status.json с «живыми» данными (что играет сейчас +
 * последние 8 скробблов). Номер ветки = Math.floor(generatedAt / 10 с) % 36:
 * каждая ветка переиспользуется раз в 360 с, что больше 300-секундного кэша
 * raw.githubusercontent.com, поэтому страница всегда читает свежий файл.
 * Работает только в git-репозитории с настроенным origin.
 */
function updateLiveBranch(payload, cwd) {
  const run = (args, input) =>
    spawnSync('git', args, { cwd, encoding: 'utf8', input, timeout: 25000 });
  const bucket = Math.floor(payload.generatedAt / webExport.LIVE_BUCKET_MS) % webExport.LIVE_RING;
  const branch = 'live-' + String(bucket).padStart(2, '0');
  const json = JSON.stringify(payload);
  const blob = run(['hash-object', '-w', '--stdin'], json);
  if (blob.status !== 0) {
    return { ok: false, error: (blob.stderr || blob.stdout || 'hash-object').trim() };
  }
  const blobSha = blob.stdout.trim();
  const tree = run(['mktree'], `100644 blob ${blobSha}\tstatus.json\n`);
  if (tree.status !== 0) {
    return { ok: false, error: (tree.stderr || tree.stdout || 'mktree').trim() };
  }
  const treeSha = tree.stdout.trim();
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'vk-scrobbler-bot',
    GIT_AUTHOR_EMAIL: 'vk-scrobbler-bot@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'vk-scrobbler-bot',
    GIT_COMMITTER_EMAIL: 'vk-scrobbler-bot@users.noreply.github.com',
  };
  const commit = spawnSync('git', ['commit-tree', treeSha, '-m', `live ${branch}`], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
  if (commit.status !== 0) {
    return { ok: false, error: (commit.stderr || commit.stdout || 'commit-tree').trim() };
  }
  const commitSha = commit.stdout.trim();
  const push = run(['push', '-f', '--quiet', 'origin', `${commitSha}:refs/heads/${branch}`]);
  if (push.status !== 0) {
    return { ok: false, error: (push.stderr || push.stdout || 'push').trim() };
  }
  return { ok: true, sha: commitSha, branch };
}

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
    try {
      webExport.writeWebExport(db, user, { now, action: result.action }, __dirname);
    } catch (err) {
      console.error('[web] не удалось обновить docs/data:', err && err.message ? err.message : err);
    }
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
  const liveEverySec = Math.max(
    0,
    Number(arg('live-every', process.env.LIVE_EVERY || 10)) || 0
  );
  const deadline = Date.now() + maxMinutes * 60 * 1000;
  const relay = hasFlag('relay');
  let relayDone = !relay;
  let lastRelayAttempt = 0;
  let lastLiveBucket = -1;
  let lastLiveAt = 0;
  let lastLiveLogAt = 0;

  const tryRelay = async () => {
    if (relayDone) return;
    lastRelayAttempt = Date.now();
    const res = await relayNextRun();
    if (res.ok) {
      relayDone = true;
      console.log(`[relay] следующий запуск поставлен в очередь (workflow dispatch, ref=${res.ref})`);
    } else {
      console.error(`[relay] не удалось поставить следующий запуск: ${res.error || 'HTTP ' + res.status}`);
    }
  };

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log(
    `[loop] старт: user=${user}, interval=${intervalSec}с, max=${maxMinutes} мин, ` +
      `stale=${loopStaleSec}с, commit-every=${commitEverySec}с, live-every=${liveEverySec}с, ` +
      `heartbeat=${heartbeatHours}ч, relay=${relay ? 'да' : 'нет'}, db=${dbPath}`
  );

  // Сразу ставим в очередь следующий запуск (он будет ждать в concurrency-группе).
  await tryRelay();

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
          (result.action === 'pending' && result.checks
            ? ` (${result.checks}/${store.CONFIRM_CHECKS})`
            : '') +
          (result.id ? ` #${result.id}` : '') +
          ` (${Date.now() - started} мс)`
      );
      const commitDue = commitEverySec > 0 && now - lastCommitAt >= commitEverySec * 1000;
      if (commitDue) {
        // Статическая страница (docs/) обновляется вместе с коммитом БД.
        try {
          webExport.writeWebExport(db, user, { now, action: result.action }, __dirname);
        } catch (err) {
          console.error('[web] не удалось обновить docs/data:', err && err.message ? err.message : err);
        }
      }
      // «Живое» кольцо обновляем один раз на каждую 10-секундную корзину времени
      // (если live-every <= 10 с), либо по интервалу live-every.
      const liveBucketNow = Math.floor(now / webExport.LIVE_BUCKET_MS);
      const liveAligned = liveEverySec > 0 && liveEverySec <= webExport.LIVE_BUCKET_MS / 1000;
      const liveDue = liveEverySec > 0 && (
        liveAligned ? liveBucketNow !== lastLiveBucket : now - lastLiveAt >= liveEverySec * 1000
      );
      let livePayload = null;
      if (liveDue) {
        try {
          livePayload = webExport.buildLivePayload(db, user, { now, action: result.action });
        } catch (err) {
          console.error('[live] не удалось собрать данные:', err && err.message ? err.message : err);
        }
      }
      db.close();
      db = null;

      if (liveDue && livePayload) {
        const liveRes = updateLiveBranch(livePayload, __dirname);
        if (liveRes.ok) {
          if (liveAligned) lastLiveBucket = liveBucketNow;
          else lastLiveAt = now;
          if (iteration <= 3 || Date.now() - lastLiveLogAt > 120000) {
            lastLiveLogAt = Date.now();
            console.log(`[live] ветка ${liveRes.branch} обновлена (${liveRes.sha.slice(0, 7)})`);
          }
        } else {
          console.error('[live] не удалось обновить ветку live:', liveRes.error);
        }
      }

      if (commitDue) {
        lastCommitAt = now;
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

    // Если следующий запуск ещё не поставлен — пробуем раз в минуту.
    if (!relayDone && Date.now() - lastRelayAttempt >= 60000) {
      await tryRelay();
    }

    const elapsed = Date.now() - started;
    const remaining = deadline - Date.now();
    if (stopping || remaining <= 0) break;
    const wait = Math.min(Math.max(0, intervalSec * 1000 - elapsed), remaining);
    if (wait > 0) await sleep(wait);
  }

  // Последняя попытка перед выходом.
  await tryRelay();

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

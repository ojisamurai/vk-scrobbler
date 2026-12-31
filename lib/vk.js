'use strict';

/*
 * Работа со страницей профиля VK: запрос, декодирование (windows-1251),
 * вытаскивание текста статуса и музыкального статуса (status_audio).
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function normalizeUser(input) {
  if (input === undefined || input === null) return null;
  let s = String(input).trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      /* оставляем как есть */
    }
  }
  s = s.replace(/^@+/, '').replace(/[?#].*$/, '');
  const parts = s.split('/').filter(Boolean);
  s = parts.length ? parts[parts.length - 1] : '';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(s)) return null;
  return s;
}

function decodeBody(buf, contentType) {
  let charset = '';
  const m = /charset=["']?([\w-]+)/i.exec(contentType || '');
  if (m) charset = m[1].toLowerCase();
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    const mm = /charset=["']?([\w-]+)/i.exec(head);
    if (mm) charset = mm[1].toLowerCase();
  }
  if (!charset) charset = 'windows-1251';
  if (charset === 'cp1251' || charset === 'win-1251') charset = 'windows-1251';
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

/** Возвращает подстроку сбалансированного JSON-объекта, начиная с text[start] === '{'. */
function sliceBalancedJson(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Достаёт из HTML профиля VK:
 *  - status      — текст статуса (может быть пустым или скрытым для анонимов);
 *  - statusAudio — объект музыкального статуса (artist/title/duration/cover) или null.
 */
function parseVkHtml(html) {
  const anchor = html.indexOf('"method":"users.get"');
  const from = anchor >= 0 ? anchor : 0;

  let status = '';
  const re = /"status":"((?:[^"\\]|\\.)*)"/g;
  re.lastIndex = from;
  const m = re.exec(html);
  if (m) {
    try {
      status = JSON.parse('"' + m[1] + '"');
    } catch {
      status = m[1];
    }
  }

  let statusAudio = null;
  const saIdx = html.indexOf('"status_audio":{', from);
  if (saIdx >= 0) {
    const brace = html.indexOf('{', saIdx);
    const raw = sliceBalancedJson(html, brace);
    if (raw) {
      try {
        const o = JSON.parse(raw);
        const thumb = (o.album && o.album.thumb) || null;
        const cover = thumb
          ? thumb.photo_270 || thumb.photo_135 || thumb.photo_68 || thumb.photo_34 || null
          : null;
        statusAudio = {
          artist: typeof o.artist === 'string' ? o.artist : '',
          title: typeof o.title === 'string' ? o.title : '',
          duration: Number(o.duration) || null,
          cover,
        };
      } catch {
        /* некорректный объект — игнорируем */
      }
    }
  }

  const hasProfile = anchor >= 0 || /"screen_name":"/.test(html);
  return { hasProfile, status, statusAudio };
}

async function fetchProfile(user) {
  const url = `https://vk.ru/${encodeURIComponent(user)}`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) throw new Error(`VK ответил HTTP ${res.status}`);
  const html = decodeBody(buf, res.headers.get('content-type'));
  const parsed = parseVkHtml(html);
  if (!parsed.hasProfile) {
    throw new Error('VK вернул страницу без данных профиля (возможно, капча или профиль удалён)');
  }
  return parsed;
}

module.exports = {
  UA,
  normalizeUser,
  decodeBody,
  sliceBalancedJson,
  parseVkHtml,
  fetchProfile,
};

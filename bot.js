#!/usr/bin/env node
/**
 * Fortnite Shop Bot
 * Присылает в Telegram фото и названия предметов, которые появились в магазине
 * Fortnite сегодня (то есть их не было вчера). Каждый предмет — отдельным сообщением.
 *
 * Запуск:  node bot.js
 * Переменные окружения:
 *   TELEGRAM_BOT_TOKEN  — токен от @BotFather (обязательно)
 *   TELEGRAM_CHAT_ID    — куда отправлять (обязательно)
 *   DRY_RUN=1           — только показать в консоли, ничего не отправлять
 *   FORCE=1             — отправить даже если магазин за сегодня уже отправлен
 *   LIMIT=5             — отправить только первые N предметов (для проверки)
 *   STATE_FILE          — путь к файлу состояния (по умолчанию state.json рядом с ботом)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SHOP_API = 'https://fortnite-api.com/v2/shop?language=ru';
const TG_API = 'https://api.telegram.org/bot';
const REQUEST_DELAY_MS = 1100; // пауза между сообщениями, чтобы не ловить лимиты
const CANVAS = 768;            // размер итоговой картинки (квадрат)
const ART_BOX = 650;           // во сколько пикселей вписываем сам предмет
const COMPOSE_WORKERS = 4;     // сколько картинок готовим одновременно
const SHOP_API_EN = 'https://fortnite-api.com/v2/shop?language=en';
const FGG_ITEMS_API = 'https://fortnite.gg/data/items/all.en.js';
const FGG_VIDEO_URL = (id) => `https://fnggcdn.com/items/${id}/video.mp4`;
const VIDEO_MAX_BYTES = 45 * 1024 * 1024;

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const FORCE = process.env.FORCE === '1';
const LIMIT = Number(process.env.LIMIT) || 0;
const THEME = process.env.THEME || 'dark'; // dark | light | auto — подложка картинки
const DRY_RUN = process.env.DRY_RUN === '1' || !TOKEN || !CHAT_ID;
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state.json');

// Цвета редкостей — ими подсвечивается фон картинки.
const RARITY_COLORS = {
  common: '#9aa3ad',
  uncommon: '#5cc47a',
  rare: '#4a9ae8',
  epic: '#b26ff0',
  legendary: '#f0a03c',
  mythic: '#f2d14b',
  marvel: '#e23b3b',
  dc: '#4a7fe8',
  icon: '#4ad4e0',
  gaminglegends: '#b45cff',
  starwars: '#4a6cf0',
  creator: '#4ad4e0',
  frozen: '#7fd4f0',
  lava: '#ff6b3d',
  shadow: '#8b6cd4',
  slurp: '#3ad4d4',
  dark: '#c0392b',
  marble: '#d8d4c8',
};

// ---------- вспомогательное ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatPrice(value) {
  return Number(value).toLocaleString('ru-RU');
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

async function fetchJson(url, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'fortnite-shop-bot/1.0' },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        log(`Ошибка запроса (${error.message}), попытка ${attempt}/${attempts}...`);
        await sleep(2000 * attempt);
      }
    }
  }
  throw lastError;
}

/** Скачивает файл в память (видео эмоции). */
async function downloadFile(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; fortnite-shop-bot)' },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`видео: HTTP ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > VIDEO_MAX_BYTES) throw new Error('видео слишком большое');
  return buffer;
}

/** Каталог fortnite.gg: «английское название» → внутренний id (для ссылки на mp4). */
let fggIndexPromise = null;
function emoteVideoIndex() {
  if (!fggIndexPromise) {
    fggIndexPromise = (async () => {
      const res = await fetch(FGG_ITEMS_API, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; fortnite-shop-bot)' },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const index = new Map();
      const re = /\{id:(\d+)[^{}]*?name:"((?:[^"\\]|\\.)*)"/g;
      let match;
      while ((match = re.exec(text))) {
        const name = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').toLowerCase();
        if (!index.has(name)) index.set(name, Number(match[1]));
      }
      return index;
    })().catch((error) => {
      log(`Каталог fortnite.gg недоступен (${error.message}) — видео эмоций не будет.`);
      return new Map();
    });
  }
  return fggIndexPromise;
}

/** Английские названия предметов — по ним ищем видео в каталоге fortnite.gg. */
async function englishNames() {
  try {
    const data = (await fetchJson(SHOP_API_EN))?.data;
    const map = new Map();
    for (const entry of data?.entries || []) {
      for (const item of entry.brItems || []) {
        if (item?.id && item?.name) map.set(item.id, item.name);
      }
    }
    return map;
  } catch (error) {
    log(`Английские названия не загрузились (${error.message}) — видео эмоций не будет.`);
    return new Map();
  }
}

/** Подставляет эмоциям готовый mp4 со звуком (если он есть на CDN fortnite.gg). */
async function attachVideos(items) {
  const emotes = items.filter((item) => item.isEmote);
  if (emotes.length === 0) return;
  const [names, index] = await Promise.all([englishNames(), emoteVideoIndex()]);
  if (index.size === 0) return;
  let found = 0;
  for (const item of emotes) {
    const english = names.get(item.epicId);
    if (!english) continue;
    const id = index.get(String(english).toLowerCase());
    if (!id) continue;
    item.videoFile = FGG_VIDEO_URL(id);
    found++;
  }
  log(`Видео найдено для ${found} из ${emotes.length} эмоций.`);
}

/** Запрос к Telegram обычным JSON (sendMessage и т.п.). */
async function telegram(method, payload, attempts = 3) {
  if (DRY_RUN) return { dry_run: true };
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(`${TG_API}${TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (body.ok) return body.result;

      lastError = new Error(`${method}: ${body.description || res.status}`);
      if (res.status === 429) {
        const wait = (Number(body?.parameters?.retry_after) || 5) + 1;
        log(`Telegram просит подождать ${wait} c...`);
        await sleep(wait * 1000);
        continue;
      }
      if (res.status < 500) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(1500 * attempt);
  }
  throw lastError;
}

/** Ссылка на официальное видео-превью предмета (обычно YouTube), если оно есть. */
function videoLink(item) {
  const raw = String(item.video || '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return `https://youtu.be/${raw}`;
  return null;
}

/** Отправка фото файлом (multipart) — так картинка гарантированно без прозрачности. */
async function sendPhotoFile(item, buffer, attempts = 3) {
  if (DRY_RUN) return { dry_run: true };
  const video = videoLink(item);
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const form = new FormData();
      form.append('chat_id', CHAT_ID);
      form.append('caption', caption(item).slice(0, 1024));
      form.append('parse_mode', 'HTML');
      form.append('photo', new Blob([buffer], { type: 'image/jpeg' }), 'fortnite.jpg');
      if (video) {
        form.append(
          'reply_markup',
          JSON.stringify({
            inline_keyboard: [[{ text: '▶️ Смотреть видео', url: video }]],
          }),
        );
      }

      const res = await fetch(`${TG_API}${TOKEN}/sendPhoto`, { method: 'POST', body: form });
      const body = await res.json().catch(() => ({}));
      if (body.ok) return body.result;

      lastError = new Error(body.description || `HTTP ${res.status}`);
      if (res.status === 429) {
        const wait = (Number(body?.parameters?.retry_after) || 5) + 1;
        log(`Telegram просит подождать ${wait} c...`);
        await sleep(wait * 1000);
        continue;
      }
      if (res.status < 500) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(1500 * attempt);
  }
  throw lastError;
}

/** Отправка видео файлом (multipart) — эмоция со звуком. */
async function sendVideoFile(item, buffer, attempts = 3) {
  if (DRY_RUN) return { dry_run: true };
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const form = new FormData();
      form.append('chat_id', CHAT_ID);
      form.append('caption', caption(item).slice(0, 1024));
      form.append('parse_mode', 'HTML');
      form.append('supports_streaming', 'true');
      form.append('video', new Blob([buffer], { type: 'video/mp4' }), 'fortnite.mp4');

      const res = await fetch(`${TG_API}${TOKEN}/sendVideo`, { method: 'POST', body: form });
      const body = await res.json().catch(() => ({}));
      if (body.ok) return body.result;

      lastError = new Error(body.description || `HTTP ${res.status}`);
      if (res.status === 429) {
        const wait = (Number(body?.parameters?.retry_after) || 5) + 1;
        log(`Telegram просит подождать ${wait} c...`);
        await sleep(wait * 1000);
        continue;
      }
      if (res.status < 500) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(1500 * attempt);
  }
  throw lastError;
}

// ---------- разбор магазина ----------

function buildItem(entry) {
  const brItems = Array.isArray(entry.brItems) ? entry.brItems : [];
  const tracks = Array.isArray(entry.tracks) ? entry.tracks : [];
  const cars = Array.isArray(entry.cars) ? entry.cars : [];
  const instruments = Array.isArray(entry.instruments) ? entry.instruments : [];
  const legoKits = Array.isArray(entry.legoKits) ? entry.legoKits : [];

  let name = null;
  let image = null;
  let kind = null;
  let rarity = null;
  let extra = 0;
  let video = null;
  let epicId = null;
  let isEmote = false;

  if (entry.bundle && entry.bundle.name) {
    name = entry.bundle.name;
    image = entry.bundle.image || brItems[0]?.images?.featured || null;
    kind = 'Набор';
    rarity = brItems[0]?.rarity?.displayValue || null;
    video = brItems[0]?.showcaseVideo || null;
  } else if (brItems.length === 1) {
    const item = brItems[0];
    name = item.name;
    image = item.images?.featured || item.images?.icon || null;
    kind = item.type?.displayValue || null;
    rarity = item.rarity?.displayValue || null;
    video = item.showcaseVideo || null;
    epicId = item.id || null;
    isEmote = item.type?.value === 'emote';
  } else if (brItems.length > 1) {
    const first = brItems[0];
    name = first.name;
    image = first.images?.featured || first.images?.icon || null;
    kind = first.type?.displayValue || 'Комплект';
    rarity = first.rarity?.displayValue || null;
    extra = brItems.length - 1;
    video = first.showcaseVideo || null;
  } else if (tracks.length) {
    const track = tracks[0];
    name = track.title;
    image = track.albumArt || null;
    kind = track.artist ? `Трек · ${track.artist}` : 'Трек';
  } else if (cars.length) {
    name = cars[0].name;
    image = cars[0].images?.large || cars[0].images?.featured || cars[0].images?.small || null;
    kind = cars[0].type?.displayValue || 'Транспорт';
    rarity = cars[0].rarity?.displayValue || null;
  } else if (instruments.length) {
    name = instruments[0].name;
    image =
      instruments[0].images?.large ||
      instruments[0].images?.featured ||
      instruments[0].images?.small ||
      null;
    kind = instruments[0].type?.displayValue || 'Инструмент';
    rarity = instruments[0].rarity?.displayValue || null;
  } else if (legoKits.length) {
    name = legoKits[0].name;
    image =
      legoKits[0].images?.large ||
      legoKits[0].images?.featured ||
      legoKits[0].images?.small ||
      null;
    kind = 'LEGO';
  }

  if (!name) return null;

  const rarityKey = String(
    entry.bundle?.rarity?.value ||
      brItems[0]?.rarity?.value ||
      tracks[0]?.rarity?.value ||
      cars[0]?.rarity?.value ||
      instruments[0]?.rarity?.value ||
      '',
  ).toLowerCase();

  return {
    name,
    image,
    kind,
    rarity,
    extra,
    video,
    epicId,
    isEmote,
    color: RARITY_COLORS[rarityKey] || '#7b8cff',
    price: Number(entry.finalPrice) || 0,
    regularPrice: Number(entry.regularPrice) || 0,
  };
}

function caption(item) {
  const lines = [`<b>${esc(item.name)}</b>`];

  const subtitle = [item.kind, item.rarity].filter(Boolean).join(' · ');
  if (subtitle) lines.push(esc(subtitle));
  if (item.extra > 0) lines.push(`+ ещё ${item.extra} предм. в комплекте`);

  if (item.price > 0) {
    lines.push(
      item.regularPrice > item.price
        ? `💰 ${formatPrice(item.price)} В-баксов (было ${formatPrice(item.regularPrice)})`
        : `💰 ${formatPrice(item.price)} В-баксов`,
    );
  } else {
    lines.push('💰 Бесплатно');
  }

  return lines.join('\n');
}

function shopDateLabel(isoDate) {
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Moscow',
  })
    .format(new Date(`${isoDate}T00:00:00Z`))
    .replace(/\s*г\.$/, '');
}

// ---------- картинка ----------

let sharpLib = null;
function sharp() {
  if (!sharpLib) sharpLib = require('sharp');
  return sharpLib;
}

function backgroundSvg(color, light, artLuminance) {
  const [top, bottom] = light ? ['#eef4fc', '#b6c6d8'] : ['#233246', '#070b10'];
  const glowOpacity = light ? 0.62 : 0.78;
  // Тёмный предмет на тёмной подложке подсвечиваем сильнее, чтобы силуэт не утонул.
  const spotOpacity = light ? 0.18 : artLuminance < 110 ? 0.34 : 0.14;
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="${top}"/>
          <stop offset="1" stop-color="${bottom}"/>
        </linearGradient>
        <radialGradient id="glow" cx="0.5" cy="0.3" r="0.85">
          <stop offset="0" stop-color="${color}" stop-opacity="${glowOpacity}"/>
          <stop offset="0.55" stop-color="${color}" stop-opacity="${glowOpacity * 0.35}"/>
          <stop offset="1" stop-color="${color}" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="spot" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stop-color="#ffffff" stop-opacity="${spotOpacity}"/>
          <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="vignette" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.62" stop-color="#000000" stop-opacity="0"/>
          <stop offset="1" stop-color="#000000" stop-opacity="${light ? 0.10 : 0.28}"/>
        </linearGradient>
      </defs>
      <rect width="100%" height="100%" fill="url(#bg)"/>
      <rect width="100%" height="100%" fill="url(#glow)"/>
      <rect width="100%" height="100%" fill="url(#spot)"/>
      <rect width="100%" height="100%" fill="url(#vignette)"/>
    </svg>`,
  );
}

/** Рисует предмет на аккуратной подложке и возвращает JPEG-буфер. */
async function composeImage(item) {
  const lib = sharp();
  const res = await fetch(item.image, {
    headers: { 'User-Agent': 'fortnite-shop-bot/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`картинка: HTTP ${res.status}`);
  const source = Buffer.from(await res.arrayBuffer());
  const meta = await lib(source).metadata();

  // Оцениваем, светлый предмет или тёмный, чтобы выбрать подложку по контрасту.
  const tiny = await lib(source)
    .resize(96, 96, { fit: 'inside' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let visible = 0;
  let luminance = 0;
  for (let i = 0; i < tiny.data.length; i += 4) {
    if (tiny.data[i + 3] < 32) continue;
    visible++;
    luminance += 0.2126 * tiny.data[i] + 0.7152 * tiny.data[i + 1] + 0.0722 * tiny.data[i + 2];
  }
  const artLuminance = visible ? luminance / visible : 128;
  const light =
    THEME === 'light' ? true : THEME === 'dark' ? false : artLuminance < 140; // тёмный предмет — на светлом фоне, и наоборот

  let artPipeline = lib(source).resize(ART_BOX, ART_BOX, {
    fit: 'inside',
    withoutEnlargement: false,
    kernel: 'lanczos3',
  });
  // Маленькие иконки (эмоции, кирки) при увеличении становятся мыльными — чуть подчёркиваем контуры.
  if (Math.min(meta.width || 0, meta.height || 0) < 400) {
    artPipeline = artPipeline.sharpen({ sigma: 1.2, m1: 1.0, m2: 0.6 });
  }
  const art = await artPipeline.png().toBuffer();

  return lib(backgroundSvg(item.color, light, artLuminance))
    .composite([{ input: art, gravity: 'center' }])
    .jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toBuffer();
}

/** Готовит картинки параллельно, но сохраняет исходный порядок. */
async function composeAll(items) {
  const result = new Array(items.length).fill(null);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      if (!item.image) continue;
      try {
        result[index] = await composeImage(item);
      } catch (error) {
        log(`Не смог подготовить картинку «${item.name}»: ${error.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(COMPOSE_WORKERS, items.length) }, worker));
  return result;
}

// ---------- отправка ----------

async function sendItem(item, buffer) {
  // Эмоции отправляем готовым видео со звуком, чтобы их можно было посмотреть в чате.
  if (item.videoFile) {
    try {
      const video = await downloadFile(item.videoFile);
      await sendVideoFile(item, video);
      return;
    } catch (error) {
      log(`Видео «${item.name}» не отправилось (${error.message}), отправляю фото.`);
    }
  }

  const text = caption(item);

  if (buffer) {
    try {
      await sendPhotoFile(item, buffer);
      return;
    } catch (error) {
      log(`Фото «${item.name}» не ушло (${error.message}), отправляю текстом.`);
    }
  }

  const video = videoLink(item);
  await telegram('sendMessage', {
    chat_id: CHAT_ID,
    text: video ? `${text}\n\n▶️ <a href="${video}">Смотреть видео</a>` : text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

// ---------- основной сценарий ----------

async function main() {
  log('Загружаю магазин с fortnite-api.com...');
  const response = await fetchJson(SHOP_API);
  const data = response?.data;
  const shopDate = String(data?.date || '').slice(0, 10);
  const entries = Array.isArray(data?.entries) ? data.entries : [];

  if (!/^\d{4}-\d{2}-\d{2}$/.test(shopDate) || entries.length === 0) {
    throw new Error('Не удалось прочитать данные магазина');
  }

  const utcToday = new Date().toISOString().slice(0, 10);
  const state = loadState();
  log(`Дата магазина: ${shopDate} (UTC сегодня: ${utcToday})`);

  if (!FORCE && state.lastSentShopDate && state.lastSentShopDate >= shopDate) {
    log(`Магазин за ${shopDate} уже отправлен — выхожу.`);
    return;
  }
  if (!FORCE && !state.lastSentShopDate && shopDate !== utcToday) {
    log('Магазин ещё не обновился на сегодня — попробую позже.');
    return;
  }

  // Новые позиции = те, что появились в магазине именно сегодня.
  let items = entries
    .filter((entry) => String(entry.inDate || '').slice(0, 10) === shopDate)
    .map(buildItem)
    .filter(Boolean);

  log(`Новых позиций: ${items.length}`);
  if (items.length === 0) {
    log('Новых предметов нет — ничего не отправляю.');
    return;
  }

  if (LIMIT > 0) {
    items = items.slice(0, LIMIT);
    log(`Ограничение LIMIT=${LIMIT}: отправлю только ${items.length} шт.`);
  }

  await attachVideos(items);

  if (DRY_RUN) {
    log('РЕЖИМ ПРОВЕРКИ: сообщения не отправляются.');
    console.log('----------------------------------------');
    console.log(`🛒 Новые предметы в магазине Fortnite\n${shopDateLabel(shopDate)} · ${items.length} шт.`);
    for (const item of items) {
      console.log('----------------------------------------');
      console.log(caption(item).replace(/<[^>]+>/g, ''));
      console.log(`фото: ${item.image || '—'}`);
      const v = videoLink(item);
      if (v) console.log(`видео: ${v}`);
      if (item.videoFile) console.log(`видео-файл: ${item.videoFile}`);
    }
    return;
  }

  log('Готовлю картинки...');
  const images = await composeAll(items);
  log('Картинки готовы, отправляю...');

  const header =
    `🛒 <b>Новые предметы в магазине Fortnite</b>\n` +
    `${esc(shopDateLabel(shopDate))} · ${items.length} шт.\n` +
    `<a href="https://fortnite.gg/shop">Открыть магазин</a>`;

  await telegram('sendMessage', {
    chat_id: CHAT_ID,
    text: header,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  let sent = 0;
  for (let i = 0; i < items.length; i++) {
    await sendItem(items[i], images[i]);
    sent++;
    if (sent % 10 === 0) log(`Отправлено ${sent} из ${items.length}...`);
    await sleep(REQUEST_DELAY_MS);
  }

  if (LIMIT === 0) {
    saveState({
      lastSentShopDate: shopDate,
      lastSentAt: new Date().toISOString(),
      lastSentCount: items.length,
    });
  }

  log(`Готово: отправлено ${items.length} предметов.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Ошибка:', error?.message || error);
    process.exit(1);
  });
}

module.exports = { buildItem, caption, composeImage, composeAll };

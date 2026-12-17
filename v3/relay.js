/**
 * CFM Relay — kompletny serwer pośredniczący stara aplikacja CFM → Feishu Base.
 * Jeden plik, zero zależności (czysty Node >= 16). Zastępuje poprzedni skrypt relayu.
 *
 * Endpointy:
 *   POST /api/report              — raport dzienny: spłaszcza {data,scrap_entries,
 *                                   rework_entries} → webhooki RaportDzienny + PrzyczynyJakosc
 *   POST /api/report-godzinny     — raport godzinowy: transformacja + webhooki
 *                                   (RaportDzienny + PrzyczynyJakosc)
 *   POST /api/awaria              — zgłoszenie/zamknięcie awarii → webhook tabeli Awarie
 *   POST /api/rework-processing   — przetworzenie rework: spłaszcza {data,
 *                                   final_scrap_entries,recovered_entries} → webhooki
 *                                   ReworkProcessing + PrzyczynyJakosc
 *   GET  /api/health              — status serwisu
 *
 * Wbudowany sync arkusza Google „Raport godzinny" (cykl co INTERVAL_MIN minut,
 * WYŁĄCZONY domyślnie — patrz SHEET_SYNC poniżej, GID trzeba ustawić na właściwą
 * zakładkę przed włączeniem): czyta zakładkę jako CSV (gviz, arkusz udostępniony
 * „każdy z linkiem: przeglądający") i forwarduje nowe/zmienione wiersze na
 * /api/report-godzinny (lokalnie, przez pętlę wewnętrzną).
 *
 * Uruchomienie na VPS:
 *   node relay.js                    # serwer + sync w tle (jeśli SHEET_SYNC=1)
 *   node relay.js --dry-run          # tylko jeden cykl syncu, pokazuje co wyśle
 *   node relay.js --once             # jeden cykl syncu (do crona)
 *   pm2 start relay.js --name cfm-relay
 *
 * ENV:
 *   RELAY_PORT / PORT       — port HTTP (domyślnie 8788; w tym wdrożeniu Docker
 *                             ustaw PORT=3000, zgodnie z Traefik/docker-compose)
 *   REPORT_WEBHOOK_URL      — webhook automatyzacji tabeli RaportDzienny (WYMAGANY)
 *   REASONS_WEBHOOK_URL    — webhook tabeli PrzyczynyJakosc (opcjonalny, zalecany)
 *   AWARIE_WEBHOOK_URL     — webhook tabeli Awarie (WYMAGANY dla /api/awaria)
 *   REWORK_WEBHOOK_URL     — webhook tabeli ReworkProcessing (WYMAGANY dla /api/rework-processing)
 *   HOURLY_WEBHOOK_URL     — osobna automatyzacja tylko-dopisująca dla raportów godzinnych
 *                            (bez Find/Update; domyślnie REPORT_WEBHOOK_URL)
 *   RELAY_TOKEN            — token znany automatyzacji Base (domyślnie CFM 2026)
 *   SHEET_ID               — id arkusza Google (domyślnie produkcyjny CFM)
 *   SHEET_GID              — gid zakładki godzinowej „Raport godzinny" (SPRAWDŹ przed
 *                             włączeniem syncu — domyślna wartość w tym pliku wskazywała
 *                             na zakładkę Awarie, nie na raport godzinny)
 *   INTERVAL_MIN           — odstęp cykli syncu w minutach (domyślnie 10)
 *   SINCE                  — od jakiej daty produkcyjnej importować (YYYY-MM-DD)
 *   STATE_FILE             — plik stanu deduplikacji syncu (domyślnie obok skryptu)
 *   SHEET_SYNC             — '1' włącza wbudowany sync (domyślnie WYŁĄCZONY, '0'/puste)
 *   RELAY_URL              — nadpisuje cel POST-ów syncu (domyślnie lokalny endpoint)
 *
 * WAŻNE: w ustawieniach starej aplikacji / arkusza (FEISHU PROXY URL) musi być
 * sam domen: https://cfm-relay.maciejmostowski.pl  — aplikacja sama dokleja
 * ścieżki /api/...; adres z doklejonym /api/report-godzinny je psuje.
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// ─── KONFIGURACJA ───────────────────────────────────────────────────────────

const PORT = Number(process.env.RELAY_PORT || process.env.PORT || 3000);

const REPORT_WEBHOOK_URL = process.env.REPORT_WEBHOOK_URL || '';
const REASONS_WEBHOOK_URL = process.env.REASONS_WEBHOOK_URL || '';
const AWARIE_WEBHOOK_URL = process.env.AWARIE_WEBHOOK_URL || '';
const REWORK_WEBHOOK_URL = process.env.REWORK_WEBHOOK_URL || '';
const HOURLY_WEBHOOK_URL = process.env.HOURLY_WEBHOOK_URL || '';
const TOKEN = process.env.RELAY_TOKEN || 'cfm2026magazynX7k9';
const DEFAULT_LINE = 'CFM';
const PRODUCTION_DAY_START_MIN = 360;

const SHEET_ID = process.env.SHEET_ID || '1_BxX5ih3uvj-g9ZhVkLseAPz2nmRRCJg4me9QPuMu-0';
const SHEET_GID = process.env.SHEET_GID || '1187590629';
const INTERVAL_MIN = Math.max(1, Number(process.env.INTERVAL_MIN || 10));
const SINCE = process.env.SINCE || new Date().toISOString().slice(0, 10);
const STATE_FILE =
  process.env.STATE_FILE || path.join(__dirname, 'sheet-sync-state.json');
const SYNC_ENABLED = process.env.SHEET_SYNC === '1';
const RELAY_URL =
  process.env.RELAY_URL || `http://127.0.0.1:${PORT}/api/report-godzinny`;

const MAX_PER_CYCLE = 200;
const PAUSE_MS = 300;

// ─── NARZĘDZIA WSPÓLNE ──────────────────────────────────────────────────────

const pad2 = (v) => String(v).padStart(2, '0');
const log = (...args) => console.log(`[${new Date().toISOString()}]`, ...args);

class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const str = (v) =>
  typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim();

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

const firstOf = (src, keys) => {
  for (const key of keys) {
    if (src[key] !== undefined && src[key] !== null && src[key] !== '') return src[key];
  }
  return undefined;
};

const norm = (v) =>
  String(v === undefined || v === null ? '' : v)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9_]/g, '');

/** 'YYYY-MM-DD' | 'DD.MM.YYYY' → 'YYYY-MM-DD' */
const parseDateInput = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return `${m[3]}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
  return null;
};

/** 9 | '9' | '09' | '9:00-10:00' → 9 */
const parseHourInput = (v) => {
  if (typeof v === 'number' && Number.isInteger(v)) return v >= 0 && v <= 23 ? v : null;
  if (typeof v === 'string') {
    const m = v.trim().match(/(\d{1,2})/);
    if (m) {
      const h = Number(m[1]);
      return h >= 0 && h <= 23 ? h : null;
    }
  }
  return null;
};

const nextDay = (isoDate) => {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const shiftOfHour = (hour) => (hour >= 6 && hour <= 13 ? 'A' : hour >= 14 && hour <= 21 ? 'B' : 'C');

// ─── RAPORT GODZINOWY: TRANSFORMACJA ────────────────────────────────────────

const cleanEntries = (v) => {
  if (!Array.isArray(v)) return [];
  const out = [];
  v.forEach((item) => {
    if (item === null || typeof item !== 'object') return;
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    const qty = Number(item.qty) || 0;
    if (reason === '' || qty <= 0) return;
    out.push({ reason, qty });
  });
  return out;
};

const normalizeReasons = (v) => {
  if (v === undefined || v === null || v === '') return { scrap: [], rework: [] };
  let parsed = v;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { scrap: [], rework: [] };
    }
  }
  if (Array.isArray(parsed)) {
    const scrap = [];
    const rework = [];
    parsed.forEach((item) => {
      if (item === null || typeof item !== 'object') return;
      const rawReason = typeof item.reason === 'string' ? item.reason : '';
      const qty = Number(item.qty) || 0;
      if (rawReason === '' || qty <= 0) return;
      if (rawReason.startsWith('[rework]'))
        rework.push({ reason: rawReason.replace(/^\[rework\]/, '').trim(), qty });
      else scrap.push({ reason: rawReason.replace(/^\[scrap\]/, '').trim(), qty });
    });
    return { scrap, rework };
  }
  if (typeof parsed === 'object') {
    const hasArrays = Array.isArray(parsed.scrap) || Array.isArray(parsed.rework);
    if (!hasArrays && typeof parsed.reasons_json === 'string' && parsed.reasons_json !== '') {
      return normalizeReasons(parsed.reasons_json);
    }
    return { scrap: cleanEntries(parsed.scrap), rework: cleanEntries(parsed.rework) };
  }
  return { scrap: [], rework: [] };
};

/**
 * Wpis ze starego fronta → payload webhooka RaportDzienny + wiersze przyczyn.
 * timestamp = data + godzina (godziny < 06:00 lądują na następnym dniu
 * kalendarzowym — doba produkcyjna 06:00); event_type = RAPORT_GODZINNY,
 * żeby podsumowanie dzienne nie liczyło się podwójnie.
 */
const toHourlyPayload = (input) => {
  const src = input !== null && typeof input === 'object' ? input : {};

  const date = parseDateInput(firstOf(src, ['date', 'data', 'dzien', 'dzien_produkcyjny']));
  if (!date) throw new RelayError(400, 'Brak lub nieznana data (date, format YYYY-MM-DD albo DD.MM.YYYY).');

  const hour = parseHourInput(firstOf(src, ['hour', 'godzina', 'orig_hour', 'slot', 'hour_slot']));
  if (hour === null) throw new RelayError(400, 'Brak lub nieprawidłowa godzina (hour, 0–23).');

  const station = str(firstOf(src, ['station', 'stanowisko', 'stacja']));
  if (station === '') throw new RelayError(400, 'Brak stanowiska (station).');

  const qty = num(firstOf(src, ['qty', 'ilosc', 'ilosc_sz', 'amount']));
  if (qty === null || qty < 0) throw new RelayError(400, 'Brak lub nieprawidłowa ilość (qty).');

  const operator = str(firstOf(src, ['operator', 'osoba']));
  const line = str(firstOf(src, ['line', 'linia'])) || DEFAULT_LINE;
  const shift = str(firstOf(src, ['shift', 'zmiana'])) || shiftOfHour(hour);
  const notes = str(firstOf(src, ['notes', 'uwagi']));
  const recovered = Math.max(0, num(firstOf(src, ['recovered', 'naprawione'])) ?? 0);

  const reasons = normalizeReasons(firstOf(src, ['reasons_json', 'reasons', 'przyczyny']));
  const scrapSum = reasons.scrap.reduce((acc, e) => acc + e.qty, 0);
  const reworkSum = reasons.rework.reduce((acc, e) => acc + e.qty, 0);

  const hourSlot = pad2(hour);
  const minuteOfDay = hour * 60;
  // Godzina przed 07:00 normalnie należy do następnego dnia kalendarzowego (ogon
  // nocnej zmiany), ale gdy wpis wysłano tego samego dnia co `date` (nadgodziny
  // rano), to jest ten sam dzień.
  const sentDate = parseDateInput(str(src.timestamp));
  const earlyHour = minuteOfDay < PRODUCTION_DAY_START_MIN;
  const realDay = earlyHour && sentDate !== date ? nextDay(date) : date;
  const timestamp = `${realDay}T${hourSlot}:00:00`;
  const submittedAt = new Date().toISOString();

  const ok = Math.max(0, qty - scrapSum - reworkSum + recovered);
  const passRate = qty > 0 ? ((ok / qty) * 100).toFixed(1).replace(/\.0$/, '') : '0';

  const innerReasons = {
    scrap: reasons.scrap,
    rework: reasons.rework,
    orig_hour: hourSlot,
    submitted_at: submittedAt,
  };

  const payload = {
    date,
    timestamp,
    station,
    shift,
    operator,
    line,
    notes,
    qty: String(qty),
    scrap: String(scrapSum),
    rework: String(reworkSum),
    recovered: String(recovered),
    ok_count: String(ok),
    pass_rate: passRate,
    reasons_json: JSON.stringify(innerReasons),
    event_type: 'RAPORT_GODZINNY',
    orig_hour: hourSlot,
    submitted_at: submittedAt,
    token: TOKEN,
  };

  const reasonRows = [
    ...reasons.scrap.map((e) => ({ category: 'scrap', ...e })),
    ...reasons.rework.map((e) => ({ category: 'rework', ...e })),
  ].map((e) => ({
    category: e.category,
    date,
    timestamp,
    station,
    shift,
    operator,
    line,
    reason: e.reason,
    qty: String(e.qty),
  }));

  return { payload, reasonRows };
};

// ─── AWARIE: TRANSFORMACJA ───────────────────────────────────────────────────

/** 7 | '07:20' | '07:20-08:05' | '2026-12-10T07:20:41.108' → 'HH:MM:SS.mmm' */
const parseTimePart = (v) => {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v === 'number' && Number.isInteger(v)) return `${pad2(v)}:00:00.000`;
  const s = String(v).trim();
  const full = s.match(/T(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?/);
  if (full) {
    const ms = (full[4] || '0').padEnd(3, '0');
    return `${pad2(Number(full[1]))}:${full[2]}:${full[3] || '00'}.${ms}`;
  }
  const hhmm = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (hhmm) return `${pad2(Number(hhmm[1]))}:${hhmm[2]}:${hhmm[3] || '00'}.000`;
  if (/^\d{1,2}$/.test(s)) return `${pad2(Number(s))}:00:00.000`;
  return '';
};

const timestampOf = (dateValue, timeValue) => {
  const date = parseDateInput(dateValue);
  const time = parseTimePart(timeValue);
  if (!date || !time) return '';
  return `${date}T${time}`;
};

const startTimestampOf = (src) => {
  const direct = firstOf(src, [
    'start_timestamp',
    'start',
    'startTime',
    'data_start',
    'rozpoczecie',
    'timestamp',
  ]);
  if (typeof direct === 'string' && /\d{4}-\d{2}-\d{2}T/.test(direct)) {
    return direct.trim();
  }
  const date = firstOf(src, ['data', 'date', 'dzien']);
  const hour = firstOf(src, ['godzina', 'hour', 'godzina_start']);
  if (date !== undefined && hour !== undefined) return timestampOf(date, hour);
  if (typeof direct === 'string') return timestampOf(date || direct, direct);
  return '';
};

const endTimestampOf = (src) => {
  const direct = firstOf(src, [
    'koniec_timestamp',
    'koniec',
    'end_timestamp',
    'stop',
    'data_konca',
    'zakonczenie',
  ]);
  if (typeof direct === 'string' && /\d{4}-\d{2}-\d{2}T/.test(direct)) {
    return direct.trim();
  }
  if (typeof direct === 'string' && /^\d{1,2}:\d{2}/.test(direct)) {
    const start = startTimestampOf(src);
    const date = start.slice(0, 10) || parseDateInput(firstOf(src, ['data', 'date'])) || '';
    return date ? timestampOf(date, direct) : '';
  }
  return '';
};

const minutesBetween = (start, end) => {
  if (!start || !end) return null;
  const a = new Date(start).getTime();
  const b = new Date(end).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.round((b - a) / 60000);
};

/**
 * Zgłoszenie ze starej aplikacji → payload webhooka tabeli `Awarie`.
 * Webhook tylko DODAJE rekordy — zamknięcie przychodzi jako osobny wiersz
 * z tym samym start_timestamp i statusem ZAMKNIETA (aplikacja zwina pary).
 */
const toAwariaPayload = (input) => {
  const src = input !== null && typeof input === 'object' ? input : {};

  const station = str(firstOf(src, ['station', 'stanowisko', 'stacja']));
  if (station === '') {
    throw new RelayError(400, 'Brak stanowiska (station / stanowisko).');
  }

  const start = startTimestampOf(src);
  if (start === '') {
    throw new RelayError(400, 'Brak czasu rozpoczęcia (start_timestamp / data + godzina).');
  }

  const end = endTimestampOf(src);
  const rawStatus = str(firstOf(src, ['status', 'stan'])).toUpperCase();
  const status =
    rawStatus === 'ZAMKNIETA' || rawStatus === 'ZAMKNIĘTA' || rawStatus === 'CLOSED' || end !== ''
      ? 'ZAMKNIETA'
      : 'OTWARTA';

  const givenMinutes = num(firstOf(src, ['czas_min', 'czas', 'minuty', 'duration_min']));
  const computedMinutes = minutesBetween(start, end);
  const czasMin = Math.max(0, givenMinutes ?? computedMinutes ?? 0);

  const type = str(firstOf(src, ['type', 'typ', 'awaria', 'rodzaj', 'nazwa']));
  const description = str(firstOf(src, ['opis', 'description', 'opis_awarii', 'notes', 'uwagi']));
  const resolution = str(firstOf(src, ['resolution', 'rozwiazanie', 'naprawa']));

  return {
    start_timestamp: start,
    station,
    operator: str(firstOf(src, ['Operator', 'operator', 'osoba'])),
    Operator: str(firstOf(src, ['Operator', 'operator', 'osoba'])),
    type,
    koniec_timestamp: status === 'ZAMKNIETA' ? end : '',
    czas_min: status === 'ZAMKNIETA' ? czasMin : 0,
    status,
    line: str(firstOf(src, ['line', 'linia'])) || DEFAULT_LINE,
    opis: description,
    resolution,
    token: TOKEN,
  };
};

// ─── HTTP ─────────────────────────────────────────────────────────────────────

const postJson = (urlStr, body, timeoutMs = 15000) =>
  new Promise((resolve, reject) => {
    if (!urlStr) {
      reject(new RelayError(500, 'Nie skonfigurowano URL webhooka.'));
      return;
    }
    const url = new URL(urlStr);
    const data = Buffer.from(JSON.stringify(body));
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Webhook nie odpowiedział w czasie.')));
    req.on('error', (err) => reject(err));
    req.end(data);
  });

const readBody = (req, limitBytes = 262144) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new RelayError(413, 'Zbyt duża treść żądania.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/** JSON albo form-urlencoded (Apps Script potrafi wysłać form) → obiekt. */
const parseBody = (raw) => {
  if (raw === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    /* próbuj form-urlencoded */
  }
  if (raw.includes('=') && !raw.trim().startsWith('{')) {
    const params = new URLSearchParams(raw);
    const out = {};
    params.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  throw new RelayError(400, 'Treść żądania nie jest poprawnym JSON-em ani form-urlencoded.');
};

const sendJson = (res, status, body) => {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(data);
};

// ─── HANDLERY ────────────────────────────────────────────────────────────────

const handleHourlyReport = async (input) => {
  const { payload, reasonRows } = toHourlyPayload(input);

  if (!REPORT_WEBHOOK_URL) {
    throw new RelayError(500, 'Relay nie ma ustawionego REPORT_WEBHOOK_URL.');
  }

  const reportRes = await postJson(HOURLY_WEBHOOK_URL || REPORT_WEBHOOK_URL, payload);
  if (reportRes.status < 200 || reportRes.status >= 300) {
    throw new RelayError(502, `Webhook raportu odpowiedział ${reportRes.status}: ${reportRes.body.slice(0, 200)}`);
  }

  let reasonsSent = 0;
  if (REASONS_WEBHOOK_URL) {
    for (const row of reasonRows) {
      const res = await postJson(REASONS_WEBHOOK_URL, row);
      if (res.status < 200 || res.status >= 300) {
        throw new RelayError(502, `Webhook przyczyn odpowiedział ${res.status}: ${res.body.slice(0, 200)}`);
      }
      reasonsSent += 1;
    }
  }

  return {
    ok: true,
    date: payload.date,
    hour: payload.orig_hour,
    station: payload.station,
    timestamp: payload.timestamp,
    reasons_sent: reasonsSent,
  };
};

const handleAwaria = async (input) => {
  const payload = toAwariaPayload(input);
  const res = await postJson(AWARIE_WEBHOOK_URL, payload);
  if (res.status < 200 || res.status >= 300) {
    throw new RelayError(502, `Webhook awarii odpowiedział ${res.status}: ${res.body.slice(0, 200)}`);
  }
  return {
    ok: true,
    station: payload.station,
    start: payload.start_timestamp,
    status: payload.status,
    czas_min: payload.czas_min,
  };
};

/**
 * Raport dzienny ze starej apki ({ data, scrap_entries, rework_entries }):
 * spłaszczony `data` → webhook RaportDzienny, a każdy wpis scrap/rework →
 * osobny wiersz na webhook PrzyczynyJakosc (tak jak oczekuje apka).
 */
const handleDailyReport = async (input) => {
  if (!REPORT_WEBHOOK_URL) {
    throw new RelayError(500, 'Relay nie ma ustawionego REPORT_WEBHOOK_URL.');
  }
  const src = input !== null && typeof input === 'object' ? input : {};
  const d = src.data && typeof src.data === 'object' ? src.data : src;

  const res = await postJson(REPORT_WEBHOOK_URL, d);
  if (res.status < 200 || res.status >= 300) {
    throw new RelayError(502, `Webhook raportu odpowiedział ${res.status}: ${res.body.slice(0, 200)}`);
  }

  let reasonsSent = 0;
  if (REASONS_WEBHOOK_URL) {
    const rows = [
      ...cleanEntries(src.scrap_entries).map((e) => ({ category: 'scrap', ...e })),
      ...cleanEntries(src.rework_entries).map((e) => ({ category: 'rework', ...e })),
    ];
    for (const e of rows) {
      const r = await postJson(REASONS_WEBHOOK_URL, {
        timestamp: d.timestamp || '',
        date: d.date || '',
        shift: d.shift || '',
        station: d.station || '',
        operator: d.operator || '',
        category: e.category,
        reason: e.reason,
        qty: e.qty,
      });
      if (r.status < 200 || r.status >= 300) {
        throw new RelayError(502, `Webhook przyczyn odpowiedział ${r.status}: ${r.body.slice(0, 200)}`);
      }
      reasonsSent += 1;
    }
  }

  return {
    ok: true,
    event: str(firstOf(d, ['event_type', 'event', 'typ'])) || 'RAPORT_DZIENNY',
    station: str(firstOf(d, ['station', 'stanowisko'])),
    date: str(firstOf(d, ['date', 'data'])),
    reasons_sent: reasonsSent,
  };
};

/**
 * Przetworzenie rework ({ data, final_scrap_entries, recovered_entries }):
 * `data` → webhook ReworkProcessing, a final_scrap/recovered → osobne
 * wiersze na webhook PrzyczynyJakosc.
 */
const handleReworkProcessing = async (input) => {
  if (!REWORK_WEBHOOK_URL) {
    throw new RelayError(500, 'Relay nie ma ustawionego REWORK_WEBHOOK_URL.');
  }
  const src = input !== null && typeof input === 'object' ? input : {};
  const d = src.data && typeof src.data === 'object' ? src.data : src;

  const res = await postJson(REWORK_WEBHOOK_URL, d);
  if (res.status < 200 || res.status >= 300) {
    throw new RelayError(502, `Webhook rework odpowiedział ${res.status}: ${res.body.slice(0, 200)}`);
  }

  let reasonsSent = 0;
  if (REASONS_WEBHOOK_URL) {
    const rows = [
      ...cleanEntries(src.final_scrap_entries).map((e) => ({ category: 'rework_final_scrap', ...e })),
      ...cleanEntries(src.recovered_entries).map((e) => ({ category: 'rework_recovered', ...e })),
    ];
    for (const e of rows) {
      const r = await postJson(REASONS_WEBHOOK_URL, {
        timestamp: d.timestamp || '',
        date: d.date || '',
        shift: '',
        station: d.zone || '',
        operator: d.operator || '',
        category: e.category,
        reason: e.reason,
        qty: e.qty,
      });
      if (r.status < 200 || r.status >= 300) {
        throw new RelayError(502, `Webhook przyczyn odpowiedział ${r.status}: ${r.body.slice(0, 200)}`);
      }
      reasonsSent += 1;
    }
  }

  return {
    ok: true,
    zone: str(firstOf(d, ['zone', 'strefa'])),
    date: str(firstOf(d, ['date', 'data'])),
    reasons_sent: reasonsSent,
  };
};

// ─── SYNC ARKUSZA GOOGLE ────────────────────────────────────────────────────

const COLUMN_ALIASES = {
  date: ['data', 'dzien', 'dzienprodukcyjny', 'date'],
  hour: ['godzina', 'hour', 'orighour', 'orig_hour', 'slot'],
  station: ['stanowisko', 'station', 'stacja', 'maszyna'],
  operator: ['operator', 'osoba', 'pracownik'],
  shift: ['zmiana', 'shift'],
  qty: ['ilosc', 'qty', 'iloscszt', 'szt', 'sztuki', 'wykonano', 'wykonanie'],
  rework: ['rework', 'reworkqty', 'poprawki'],
  scrap: ['scrap', 'braki', 'ng', 'ngszt'],
  delay: ['delay', 'opoznienie', 'przestoj', 'przestoje', 'przes'],
  reasons: ['reworkreasonsjson', 'rework_reasons_json', 'reasonsjson', 'reasons_json', 'reasons', 'przyczyny'],
  event: ['eventtype', 'event_type', 'event', 'typwpisu'],
  timestamp: ['timestamp', 'wyslano', 'czaswyslania'],
};

const findColumn = (headers, aliases) => {
  for (const alias of aliases) {
    const idx = headers.findIndex((h) => h === alias);
    if (idx !== -1) return idx;
  }
  for (const alias of aliases) {
    const idx = headers.findIndex((h) => h.startsWith(alias));
    if (idx !== -1) return idx;
  }
  return -1;
};

const mapColumns = (headers) => {
  const normed = headers.map(norm);
  const map = {};
  Object.keys(COLUMN_ALIASES).forEach((field) => {
    map[field] = findColumn(normed, COLUMN_ALIASES[field]);
  });
  return map;
};

/** Parser CSV z obsługą cudzysłowów, przecinków i nowych linii w polach. */
const parseCsv = (text) => {
  const src = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
};

/**
 * Wiersz arkusza → { key, date, payload, hash } albo null, gdy wiersz nie jest
 * kompletnym wpisem godzinowym. Klucz slotu: data | godzina | stanowisko | zmiana
 * (identycznie jak deduplikacja w aplikacji).
 */
const parseSheetRow = (row, cols) => {
  const at = (field) => (cols[field] !== -1 ? String(row[cols[field]] || '').trim() : '');

  const event = at('event');
  if (event !== '' && norm(event).replace(/_/g, '') !== 'raportgodzinny') return null;

  let hour = parseHourInput(at('hour'));
  const date = parseDateInput(at('date')) || parseDateInput(at('timestamp'));
  if (hour === null && at('timestamp') !== '') {
    const m = at('timestamp').match(/[T ](\d{1,2})[:\d]/);
    if (m) hour = Number(m[1]) >= 0 && Number(m[1]) <= 23 ? Number(m[1]) : null;
  }
  if (!date || hour === null) return null;

  const station = at('station');
  if (station === '') return null;

  const qty = num(at('qty'));
  if (qty === null || qty < 0) return null;

  const operator = at('operator');
  const shift = at('shift').toUpperCase().slice(0, 1) || shiftOfHour(hour);
  const reworkN = Math.max(0, num(at('rework')) ?? 0);
  const scrapN = Math.max(0, num(at('scrap')) ?? 0);
  const delayN = Math.max(0, num(at('delay')) ?? 0);

  let reasons;
  const rawReasons = at('reasons');
  let parsedOk = false;
  if (rawReasons !== '') {
    try {
      const parsed = JSON.parse(rawReasons);
      if (Array.isArray(parsed) || typeof parsed === 'object') {
        reasons = parsed;
        parsedOk = true;
      }
    } catch {
      parsedOk = false;
    }
  }
  if (!parsedOk) {
    reasons = [];
    if (scrapN > 0) reasons.push({ reason: 'Braki (arkusz godzinowy)', qty: scrapN });
    if (reworkN > 0) reasons.push({ reason: '[rework] Rework (arkusz godzinowy)', qty: reworkN });
  }

  const notes = delayN > 0 ? `Przestój: ${delayN} min` : '';

  const payload = { date, hour, station, shift, operator, qty, notes, reasons, timestamp: at('timestamp') };

  const key = `${date}|${pad2(hour)}|${station}|${shift}`;
  const hash = crypto
    .createHash('md5')
    .update(JSON.stringify({ date, hour, station, shift, operator, qty, scrapN, reworkN, delayN, rawReasons }))
    .digest('hex');

  return { key, date, payload, hash };
};

const loadState = () => {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (data && typeof data === 'object' && typeof data.keys === 'object') return data;
  } catch {
    /* brak lub uszkodzony plik — start od zera */
  }
  return { keys: {} };
};

const saveState = (state) => {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
};

const fetchText = (urlStr, redirectsLeft = 5) =>
  new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, { method: 'GET', timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Za dużo przekierowań.'));
          return;
        }
        const next = new URL(res.headers.location, url).toString();
        fetchText(next, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} przy pobieraniu arkusza.`));
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
      });
      res.on('end', () => resolve(buf));
    });
    req.on('timeout', () => req.destroy(new Error('Przekroczono czas pobierania arkusza.')));
    req.on('error', reject);
    req.end();
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runCycle = async (options) => {
  const dryRun = options.dryRun;
  const csvUrl = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${SHEET_GID}`;

  const csv = await fetchText(csvUrl);
  const rows = parseCsv(csv);
  if (rows.length < 2) {
    log(`Arkusz pusty albo niedostępny (linie: ${rows.length}) — nic do zrobienia.`);
    return;
  }

  const headers = rows[0];
  const cols = mapColumns(headers);
  if (cols.station === -1 || cols.qty === -1) {
    log(
      'Nie rozpoznano kolumn. Dostępne nagłówki:',
      headers.join(' | '),
      '— dopisz nazwy z COLUMN_ALIASES albo zmień nagłówki arkusza.',
    );
    return;
  }

  const state = loadState();
  const pending = [];
  const seen = new Set();

  rows.slice(1).forEach((row) => {
    const parsed = parseSheetRow(row, cols);
    if (!parsed) return;
    if (parsed.date < SINCE) return;
    seen.add(parsed.key);
    const prev = state.keys[parsed.key];
    if (prev && prev.hash === parsed.hash) return;
    pending.push(parsed);
  });

  if (pending.length === 0) {
    log(`OK: arkusz aktualny (wierszy: ${rows.length - 1}, nic do wysłania).`);
    return;
  }

  const batch = pending.slice(0, MAX_PER_CYCLE);
  log(`Do wysłania: ${pending.length} (w tym cyklu: ${batch.length}).`);

  let sent = 0;
  let failed = 0;
  for (const item of batch) {
    if (dryRun) {
      log(
        `[dry-run] ${item.key} → qty ${item.payload.qty}, operator "${item.payload.operator}",` +
          ` reasons ${JSON.stringify(item.payload.reasons)}`,
      );
      continue;
    }
    try {
      const res = await postJson(RELAY_URL, item.payload, 20000);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Relay odpowiedział ${res.status}: ${res.body.slice(0, 200)}`);
      }
      state.keys[item.key] = { hash: item.hash, at: new Date().toISOString() };
      sent += 1;
      await sleep(PAUSE_MS);
    } catch (err) {
      failed += 1;
      log(`BŁĄD przy ${item.key}: ${String(err.message || err)}`);
    }
  }

  Object.keys(state.keys).forEach((key) => {
    if (!seen.has(key)) delete state.keys[key];
  });

  if (!dryRun) {
    saveState(state);
    log(`Cykl zakończony: wysłano ${sent}, błędów ${failed}.`);
  }
};

// ─── SERWER ─────────────────────────────────────────────────────────────────

const startServer = () => {
  const server = http.createServer(async (req, res) => {
    const route = req.url.split('?')[0];

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && route === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'cfm-relay',
        webhooks: {
          report: REPORT_WEBHOOK_URL !== '',
          reasons: REASONS_WEBHOOK_URL !== '',
          awarie: AWARIE_WEBHOOK_URL !== '',
          rework: REWORK_WEBHOOK_URL !== '',
          hourly: HOURLY_WEBHOOK_URL !== '',
        },
        sync: {
          enabled: SYNC_ENABLED,
          sheet_id: SHEET_ID,
          gid: SHEET_GID,
          interval_min: INTERVAL_MIN,
          since: SINCE,
        },
      });
      return;
    }

    const postHandlers = {
      '/api/report-godzinny': handleHourlyReport,
      '/api/report': handleDailyReport,
      '/api/awaria': handleAwaria,
      '/api/rework-processing': handleReworkProcessing,
    };

    const handler = postHandlers[route];
    if (req.method === 'POST' && handler) {
      try {
        const raw = await readBody(req);
        let input;
        try {
          input = parseBody(raw);
        } catch (err) {
          throw err instanceof RelayError ? err : new RelayError(400, String(err.message || err));
        }
        const result = await handler(input);
        log(`OK ${route} ${JSON.stringify(result).slice(0, 200)}`);
        sendJson(res, 200, result);
      } catch (err) {
        const status = err instanceof RelayError ? err.status : 500;
        console.error(`[${new Date().toISOString()}] BŁĄD ${route} ${status}: ${String(err.message || err)}`);
        sendJson(res, status, { ok: false, error: String(err.message || err) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Nieznana ścieżka.' });
  });

  server.listen(PORT, () => {
    log(`cfm-relay nasłuchuje na porcie ${PORT} (/api/report, /api/report-godzinny, /api/awaria, /api/rework-processing)`);
  });
  return server;
};

const startSyncLoop = () => {
  const tick = async () => {
    try {
      await runCycle({ dryRun: false });
    } catch (err) {
      log(`BŁĄD cyklu syncu: ${String(err.message || err)}`);
    }
  };
  log(`sheet-sync: arkusz gid=${SHEET_GID}, cykl co ${INTERVAL_MIN} min, od ${SINCE}.`);
  setTimeout(tick, 3000);
  setInterval(tick, INTERVAL_MIN * 60 * 1000);
};

// ─── START ──────────────────────────────────────────────────────────────────

const runCliCycle = async () => {
  const args = process.argv.slice(2);
  const once = args.includes('--once');
  const dryRun = args.includes('--dry-run');
  log(`sheet-sync: relay=${RELAY_URL} gid=${SHEET_GID} od ${SINCE}${dryRun ? ' (dry-run)' : ''}.`);
  try {
    await runCycle({ dryRun });
  } catch (err) {
    log(`BŁĄD cyklu: ${String(err.message || err)}`);
    process.exitCode = 1;
  }
  if (dryRun && !once) {
    setInterval(async () => {
      try {
        await runCycle({ dryRun });
      } catch (err) {
        log(`BŁĄD cyklu: ${String(err.message || err)}`);
      }
    }, INTERVAL_MIN * 60 * 1000);
    return false;
  }
  return true;
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const cliMode = args.includes('--once') || args.includes('--dry-run');
  if (cliMode) {
    runCliCycle().then((keepRunning) => {
      if (!keepRunning) process.exit(0);
    });
  } else {
    startServer();
    if (SYNC_ENABLED) startSyncLoop();
  }
}

module.exports = {
  toHourlyPayload,
  handleHourlyReport,
  toAwariaPayload,
  handleAwaria,
  handleDailyReport,
  handleReworkProcessing,
  parseCsv,
  parseSheetRow,
  mapColumns,
  parseDateInput,
  parseHourInput,
  norm,
  RelayError,
};

// CFM Feishu Base Relay — Node.js (bez zaleznosci, tylko wbudowane moduly)
//
// Prosty przekaznik CORS pomiedzy aplikacja CFM (przegladarka telefonu) a
// automatyzacjami "Gdy odebrano webhook" w Feishu Base. Zero kluczy API
// Feishu, zero App ID/Secret — tylko docelowe URL-e webhookow wygenerowane
// w UI samej Bazy (Workflow -> nowa automatyzacja -> wyzwalacz webhook).
//
// Base automation przez webhook potrafi tylko DODAC rekord — nie ma
// odpowiednika do odczytu danych z powrotem bez "custom app" (ktorego
// unikamy, bo wymaga uprawnien admina). Dlatego endpointy odczytu ponizej
// zwracaja status=error, a aplikacja CFM automatycznie przelacza sie wtedy
// na dane zapisane lokalnie na telefonie (to juz wbudowane w apke).
//
// Uruchomienie:  node relay.js        (port 3000, zmien PORT ponizej)
// Produkcyjnie:  uruchom pod PM2/systemd i za reverse proxy Nginx z HTTPS —
// apka CFM dziala po HTTPS, przegladarka zablokuje polaczenie do zwyklego http://.

const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;

// ── KONFIGURACJA ─────────────────────────────────────────────────────
// Wklej tutaj 4 adresy webhookow automatyzacji z Feishu Base (patrz README).
const WEBHOOK_REPORT = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/ZrobapVv3wZ91VhphJ0joUwXpiQ'; // RaportDzienny
const WEBHOOK_QUALITY = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/OmoIaHIzewO2tYhvJLvj0TPQpBh'; // PrzyczynyJakosc
const WEBHOOK_AWARIA = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/HL1taj5vdwhM8xhle7QjY9hgpHb'; // Awarie
const WEBHOOK_REWORK = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/T5MQaNgSAweEFkhNmZMjckZhpig'; // ReworkProcessing
// ─────────────────────────────────────────────────────────────────────

const ts = () => new Date().toISOString();

function forwardToFeishu(targetUrl, payload) {
  return new Promise((resolve) => {
    if (targetUrl.indexOf('XXXXXXXX') >= 0) { resolve(false); return; } // nie skonfigurowano jeszcze
    const u = new URL(targetUrl);
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 10000,
      },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            console.error(`[${ts()}] webhook HTTP ${res.statusCode}: ${targetUrl}`);
          }
          resolve(true);
        });
      }
    );
    req.on('error', (e) => {
      console.error(`[${ts()}] webhook error: ${String((e && e.message) || e)}`);
      resolve(false);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(body);
    req.end();
  });
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(raw)); } catch (e) { resolve({}); }
    });
  });
}

// ── Przekształcenie raportu godzinnego (dowolny zestaw nazw pól) ───────
const PRODUCTION_DAY_START_HOUR = 7; // doba produkcyjna startuje o 07:00

function pad2(v) { return String(v).padStart(2, '0'); }
function strVal(v) { return typeof v === 'string' ? v.trim() : (v === undefined || v === null ? '' : String(v)); }
function numVal(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function firstOf(src, keys) {
  for (const key of keys) {
    if (src[key] !== undefined && src[key] !== null && src[key] !== '') return src[key];
  }
  return undefined;
}
// 'YYYY-MM-DD' lub 'DD.MM.YYYY' -> 'YYYY-MM-DD'
function parseDateInput(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + pad2(Number(m[2])) + '-' + pad2(Number(m[3]));
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return m[3] + '-' + pad2(Number(m[2])) + '-' + pad2(Number(m[1]));
  return null;
}
// 9 | '9' | '09' | '9:00-10:00' -> 9
function parseHourInput(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return (v >= 0 && v <= 23) ? v : null;
  if (typeof v === 'string') {
    const m = v.trim().match(/(\d{1,2})/);
    if (m) {
      const h = Number(m[1]);
      return (h >= 0 && h <= 23) ? h : null;
    }
  }
  return null;
}
function nextDay(isoDate) {
  const d = new Date(isoDate + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function shiftOfHour(hour) { return (hour >= 6 && hour <= 13) ? 'A' : (hour >= 14 && hour <= 21) ? 'B' : 'C'; }
function cleanEntries(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  v.forEach(function (item) {
    if (item === null || typeof item !== 'object') return;
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    const qty = Number(item.qty) || 0;
    if (reason === '' || qty <= 0) return;
    out.push({ reason: reason, qty: qty });
  });
  return out;
}
// Obiekt {scrap:[],rework:[]}, string JSON, albo stara plaska tablica [{reason:'[rework] ...',qty}]
function normalizeReasons(v) {
  if (v === undefined || v === null || v === '') return { scrap: [], rework: [] };
  let parsed = v;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (e) { return { scrap: [], rework: [] }; }
  }
  if (Array.isArray(parsed)) {
    const scrap = [];
    const rework = [];
    parsed.forEach(function (item) {
      if (item === null || typeof item !== 'object') return;
      const rawReason = typeof item.reason === 'string' ? item.reason : '';
      const qty = Number(item.qty) || 0;
      if (rawReason === '' || qty <= 0) return;
      if (rawReason.indexOf('[rework]') === 0) rework.push({ reason: rawReason.replace(/^\[rework\]/, '').trim(), qty: qty });
      else scrap.push({ reason: rawReason.replace(/^\[scrap\]/, '').trim(), qty: qty });
    });
    return { scrap: scrap, rework: rework };
  }
  if (typeof parsed === 'object') {
    const hasArrays = Array.isArray(parsed.scrap) || Array.isArray(parsed.rework);
    if (!hasArrays && typeof parsed.reasons_json === 'string' && parsed.reasons_json !== '') {
      return normalizeReasons(parsed.reasons_json);
    }
    return { scrap: cleanEntries(parsed.scrap), rework: cleanEntries(parsed.rework) };
  }
  return { scrap: [], rework: [] };
}

const READ_ONLY_PATHS = ['/api/history', '/api/last-entry', '/api/rework-buffer', '/api/rework-history', '/api/awaria-check'];

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const path = req.url.split('?')[0];
  console.log(`[${ts()}] ${req.method} ${path}`);

  try {
    if (path === '/api/report' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const d = body.data || {};
      await forwardToFeishu(WEBHOOK_REPORT, d);

      for (const e of body.scrap_entries || []) {
        await forwardToFeishu(WEBHOOK_QUALITY, {
          timestamp: d.timestamp || '', date: d.date || '', shift: d.shift || '',
          station: d.station || '', operator: d.operator || '',
          category: 'scrap', reason: e.reason || '', qty: e.qty || 0,
        });
      }
      for (const e of body.rework_entries || []) {
        await forwardToFeishu(WEBHOOK_QUALITY, {
          timestamp: d.timestamp || '', date: d.date || '', shift: d.shift || '',
          station: d.station || '', operator: d.operator || '',
          category: 'rework', reason: e.reason || '', qty: e.qty || 0,
        });
      }
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (path === '/api/awaria' && req.method === 'POST') {
      const body = await readJsonBody(req);
      await forwardToFeishu(WEBHOOK_AWARIA, {
        event: body.event || '', station: body.station || '', operator: body.operator || '', type: body.type || '',
        start_timestamp: body.start_timestamp || '', koniec_timestamp: body.koniec_timestamp || '',
        czas_min: body.czas_min || '', status: body.status || '',
      });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (path === '/api/rework-processing' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const d = body.data || {};
      await forwardToFeishu(WEBHOOK_REWORK, d);

      for (const e of body.final_scrap_entries || []) {
        await forwardToFeishu(WEBHOOK_QUALITY, {
          timestamp: d.timestamp || '', date: d.date || '', shift: '',
          station: d.zone || '', operator: d.operator || '',
          category: 'rework_final_scrap', reason: e.reason || '', qty: e.qty || 0,
        });
      }
      for (const e of body.recovered_entries || []) {
        await forwardToFeishu(WEBHOOK_QUALITY, {
          timestamp: d.timestamp || '', date: d.date || '', shift: '',
          station: d.zone || '', operator: d.operator || '',
          category: 'rework_recovered', reason: e.reason || '', qty: e.qty || 0,
        });
      }
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (path === '/api/report-godzinny' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const src = Object.assign({}, body.data || {}, body);

      const date = parseDateInput(firstOf(src, ['date', 'data', 'dzien', 'dzien_produkcyjny']));
      const hour = parseHourInput(firstOf(src, ['hour', 'godzina', 'orig_hour', 'slot', 'hour_slot']));
      const station = strVal(firstOf(src, ['station', 'stanowisko', 'stacja']));
      const qty = numVal(firstOf(src, ['qty', 'ilosc', 'ilosc_sz', 'amount']));

      if (!date || hour === null || station === '' || qty === null || qty < 0) {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 'error', msg: 'Wymagane: date, hour, station, qty.' }));
        return;
      }

      const operator = strVal(firstOf(src, ['operator', 'osoba']));
      const shift = strVal(firstOf(src, ['shift', 'zmiana'])) || shiftOfHour(hour);
      const notes = strVal(firstOf(src, ['notes', 'uwagi']));
      const recovered = Math.max(0, numVal(firstOf(src, ['recovered', 'naprawione'])) || 0);

      const reasonsInput = firstOf(src, ['reasons', 'reasons_json', 'przyczyny']);
      const reasons = reasonsInput !== undefined
        ? normalizeReasons(reasonsInput)
        : { scrap: [], rework: Array.isArray(body.rework_entries) ? cleanEntries(body.rework_entries) : [] };

      const scrapSum = reasons.scrap.reduce(function (acc, e) { return acc + e.qty; }, 0);
      const reworkSum = reasons.rework.reduce(function (acc, e) { return acc + e.qty; }, 0);

      const hourSlot = pad2(hour);
      const realDay = hour < PRODUCTION_DAY_START_HOUR ? nextDay(date) : date;
      const timestamp = realDay + 'T' + hourSlot + ':00:00';
      const submittedAt = new Date().toISOString();

      const okN = Math.max(0, qty - scrapSum - reworkSum + recovered);
      const passN = qty > 0 ? ((okN / qty) * 100).toFixed(1) : '0';

      const payload = {
        token: strVal(firstOf(src, ['token'])) || 'cfm2026magazynX7k9',
        event_type: 'RAPORT_GODZINNY',
        date: date, timestamp: timestamp,
        station: station, shift: shift, operator: operator,
        orig_hour: hourSlot, notes: notes,
        qty: String(qty), scrap: String(scrapSum), rework: String(reworkSum), recovered: String(recovered),
        ok_count: String(okN), pass_rate: passN, plan: '0',
        reasons_json: JSON.stringify({ scrap: reasons.scrap, rework: reasons.rework, orig_hour: hourSlot, submitted_at: submittedAt }),
        submitted_at: submittedAt,
      };
      await forwardToFeishu(WEBHOOK_REPORT, payload);

      const reasonRows = reasons.scrap.map(function (e) { return { category: 'scrap', entry: e }; })
        .concat(reasons.rework.map(function (e) { return { category: 'rework', entry: e }; }));
      for (const row of reasonRows) {
        await forwardToFeishu(WEBHOOK_QUALITY, {
          timestamp: timestamp, date: date, shift: shift,
          station: station, operator: operator,
          category: row.category, reason: row.entry.reason, qty: row.entry.qty,
        });
      }

      console.log(`[${ts()}] raport godzinny OK: ${station} ${date} ${hourSlot}:00 · qty=${qty} scrap=${scrapSum} rework=${reworkSum}`);
      res.end(JSON.stringify({ status: 'ok', date: date, hour: hourSlot, timestamp: timestamp, reasons_sent: reasonRows.length }));
      return;
    }

    if (READ_ONLY_PATHS.indexOf(path) >= 0) {
      res.end(JSON.stringify({ status: 'error', msg: 'odczyt niedostepny w trybie Feishu Base webhook' }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ status: 'error', msg: 'unknown endpoint' }));
  } catch (e) {
    console.error(`[${ts()}] BŁĄD 500 na ${path}: ${String((e && e.message) || e)}`);
    res.writeHead(500);
    res.end(JSON.stringify({ status: 'error', msg: String((e && e.message) || e) }));
  }
});

server.listen(PORT, () => console.log('CFM relay listening on port ' + PORT));

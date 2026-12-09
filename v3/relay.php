<?php
/**
 * CFM Feishu Base Relay — PHP
 *
 * Prosty przekaznik CORS pomiedzy aplikacja CFM (przegladarka telefonu) a
 * automatyzacjami "Gdy odebrano webhook" w Feishu Base. Zero kluczy API
 * Feishu, zero App ID/Secret — tylko docelowe URL-e webhookow wygenerowane
 * w UI samej Bazy (Workflow -> nowa automatyzacja -> wyzwalacz webhook).
 *
 * Base automation przez webhook potrafi tylko DODAC rekord — nie ma
 * odpowiednika do odczytu danych z powrotem bez "custom app" (ktorego
 * unikamy, bo wymaga uprawnien admina). Dlatego endpointy odczytu ponizej
 * zwracaja status=error, a aplikacja CFM automatycznie przelacza sie wtedy
 * na dane zapisane lokalnie na telefonie (to juz wbudowane w apke).
 *
 * Wymagania: PHP z rozszerzeniem curl (standard na kazdym hostingu, w tym
 * Hostinger). Serwuj przez HTTPS — apka CFM dziala po HTTPS i przegladarka
 * zablokuje polaczenie do zwyklego http://.
 */

// ── KONFIGURACJA ─────────────────────────────────────────────────────
// Wklej tutaj 4 adresy webhookow automatyzacji z Feishu Base (patrz README).
$WEBHOOK_REPORT  = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/ZrobapVv3wZ91VhphJ0joUwXpiQ'; // RaportDzienny
$WEBHOOK_QUALITY = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/OmoIaHIzewO2tYhvJLvj0TPQpBh'; // PrzyczynyJakosc
$WEBHOOK_AWARIA  = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/HL1taj5vdwhM8xhle7QjY9hgpHb'; // Awarie
$WEBHOOK_REWORK  = 'https://ocn7yfudom36.jp.feishu.cn/base/workflow/webhook/event/T5MQaNgSAweEFkhNmZMjckZhpig'; // ReworkProcessing
// ─────────────────────────────────────────────────────────────────────

header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');
header('Content-Type: application/json; charset=utf-8');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function forward_to_feishu($url, $payload) {
    if (strpos($url, 'XXXXXXXX') !== false) return false; // nie skonfigurowano jeszcze tego webhooka
    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($payload));
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json']);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_TIMEOUT, 10);
    curl_exec($ch);
    $ok = curl_errno($ch) === 0;
    curl_close($ch);
    return $ok;
}

function read_json_body() {
    $raw = file_get_contents('php://input');
    $data = json_decode($raw, true);
    return is_array($data) ? $data : [];
}

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$path = preg_replace('#^.*(/api/[a-z-]+)$#', '$1', $path);
$method = $_SERVER['REQUEST_METHOD'];

if ($path === '/api/report' && $method === 'POST') {
    $body = read_json_body();
    $d = isset($body['data']) ? $body['data'] : [];
    forward_to_feishu($WEBHOOK_REPORT, $d);

    foreach ((isset($body['scrap_entries']) ? $body['scrap_entries'] : []) as $e) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => isset($d['timestamp']) ? $d['timestamp'] : '',
            'date' => isset($d['date']) ? $d['date'] : '',
            'shift' => isset($d['shift']) ? $d['shift'] : '',
            'station' => isset($d['station']) ? $d['station'] : '',
            'operator' => isset($d['operator']) ? $d['operator'] : '',
            'category' => 'scrap',
            'reason' => isset($e['reason']) ? $e['reason'] : '',
            'qty' => isset($e['qty']) ? $e['qty'] : 0,
        ]);
    }
    foreach ((isset($body['rework_entries']) ? $body['rework_entries'] : []) as $e) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => isset($d['timestamp']) ? $d['timestamp'] : '',
            'date' => isset($d['date']) ? $d['date'] : '',
            'shift' => isset($d['shift']) ? $d['shift'] : '',
            'station' => isset($d['station']) ? $d['station'] : '',
            'operator' => isset($d['operator']) ? $d['operator'] : '',
            'category' => 'rework',
            'reason' => isset($e['reason']) ? $e['reason'] : '',
            'qty' => isset($e['qty']) ? $e['qty'] : 0,
        ]);
    }
    echo json_encode(['status' => 'ok']);
    exit;
}

// ── Przekształcenie raportu godzinnego (dowolny zestaw nazw pól) ──────
const PRODUCTION_DAY_START_HOUR = 7; // doba produkcyjna startuje o 07:00

function str_val($v) {
    if (is_string($v)) return trim($v);
    if ($v === null) return '';
    return (string)$v;
}
function num_val($v) {
    if (is_int($v) || is_float($v)) return $v;
    if (is_string($v) && trim($v) !== '') {
        $n = str_replace(',', '.', trim($v));
        return is_numeric($n) ? (float)$n : null;
    }
    return null;
}
function first_of($src, $keys) {
    foreach ($keys as $key) {
        if (isset($src[$key]) && $src[$key] !== '') return $src[$key];
    }
    return null;
}
// 'YYYY-MM-DD' lub 'DD.MM.YYYY' -> 'YYYY-MM-DD'
function parse_date_input($v) {
    if (!is_string($v)) return null;
    $s = trim($v);
    if (preg_match('/^(\d{4})-(\d{1,2})-(\d{1,2})/', $s, $m)) {
        return sprintf('%04d-%02d-%02d', $m[1], $m[2], $m[3]);
    }
    if (preg_match('/^(\d{1,2})\.(\d{1,2})\.(\d{4})/', $s, $m)) {
        return sprintf('%04d-%02d-%02d', $m[3], $m[2], $m[1]);
    }
    return null;
}
// 9 | '9' | '09' | '9:00-10:00' -> 9
function parse_hour_input($v) {
    if (is_int($v)) return ($v >= 0 && $v <= 23) ? $v : null;
    if (is_string($v) && preg_match('/(\d{1,2})/', trim($v), $m)) {
        $h = (int)$m[1];
        return ($h >= 0 && $h <= 23) ? $h : null;
    }
    return null;
}
function next_day($isoDate) {
    $d = new DateTime($isoDate, new DateTimeZone('UTC'));
    $d->modify('+1 day');
    return $d->format('Y-m-d');
}
function shift_of_hour($hour) {
    if ($hour >= 6 && $hour <= 13) return 'A';
    if ($hour >= 14 && $hour <= 21) return 'B';
    return 'C';
}
function clean_entries($v) {
    if (!is_array($v)) return [];
    $out = [];
    foreach ($v as $item) {
        if (!is_array($item)) continue;
        $reason = isset($item['reason']) && is_string($item['reason']) ? trim($item['reason']) : '';
        $qty = isset($item['qty']) ? (float)$item['qty'] : 0;
        if ($reason === '' || $qty <= 0) continue;
        $out[] = ['reason' => $reason, 'qty' => $qty];
    }
    return $out;
}
// Obiekt {scrap:[],rework:[]}, string JSON, albo stara plaska tablica [{reason:'[rework] ...',qty}]
function normalize_reasons($v) {
    if ($v === null || $v === '') return ['scrap' => [], 'rework' => []];
    $parsed = $v;
    if (is_string($parsed)) {
        $decoded = json_decode($parsed, true);
        if ($decoded === null) return ['scrap' => [], 'rework' => []];
        $parsed = $decoded;
    }
    if (is_array($parsed) && array_keys($parsed) === range(0, count($parsed) - 1)) {
        $scrap = [];
        $rework = [];
        foreach ($parsed as $item) {
            if (!is_array($item)) continue;
            $rawReason = isset($item['reason']) && is_string($item['reason']) ? $item['reason'] : '';
            $qty = isset($item['qty']) ? (float)$item['qty'] : 0;
            if ($rawReason === '' || $qty <= 0) continue;
            if (strpos($rawReason, '[rework]') === 0) {
                $rework[] = ['reason' => trim(preg_replace('/^\[rework\]/', '', $rawReason)), 'qty' => $qty];
            } else {
                $scrap[] = ['reason' => trim(preg_replace('/^\[scrap\]/', '', $rawReason)), 'qty' => $qty];
            }
        }
        return ['scrap' => $scrap, 'rework' => $rework];
    }
    if (is_array($parsed)) {
        $hasArrays = isset($parsed['scrap']) || isset($parsed['rework']);
        if (!$hasArrays && isset($parsed['reasons_json']) && is_string($parsed['reasons_json']) && $parsed['reasons_json'] !== '') {
            return normalize_reasons($parsed['reasons_json']);
        }
        return [
            'scrap' => clean_entries(isset($parsed['scrap']) ? $parsed['scrap'] : []),
            'rework' => clean_entries(isset($parsed['rework']) ? $parsed['rework'] : []),
        ];
    }
    return ['scrap' => [], 'rework' => []];
}

if ($path === '/api/report-godzinny' && $method === 'POST') {
    $body = read_json_body();
    $src = array_merge(isset($body['data']) && is_array($body['data']) ? $body['data'] : [], $body);

    $date = parse_date_input(first_of($src, ['date', 'data', 'dzien', 'dzien_produkcyjny']));
    $hour = parse_hour_input(first_of($src, ['hour', 'godzina', 'orig_hour', 'slot', 'hour_slot']));
    $station = str_val(first_of($src, ['station', 'stanowisko', 'stacja']));
    $qty = num_val(first_of($src, ['qty', 'ilosc', 'ilosc_sz', 'amount']));

    if ($date === null || $hour === null || $station === '' || $qty === null || $qty < 0) {
        http_response_code(400);
        echo json_encode(['status' => 'error', 'msg' => 'Wymagane: date, hour, station, qty.']);
        exit;
    }

    $operator = str_val(first_of($src, ['operator', 'osoba']));
    $shift = str_val(first_of($src, ['shift', 'zmiana']));
    if ($shift === '') $shift = shift_of_hour($hour);
    $notes = str_val(first_of($src, ['notes', 'uwagi']));
    $recoveredRaw = num_val(first_of($src, ['recovered', 'naprawione']));
    $recovered = max(0, $recoveredRaw === null ? 0 : $recoveredRaw);

    $reasonsInput = first_of($src, ['reasons', 'reasons_json', 'przyczyny']);
    if ($reasonsInput !== null) {
        $reasons = normalize_reasons($reasonsInput);
    } else {
        $reworkEntries = isset($body['rework_entries']) && is_array($body['rework_entries']) ? $body['rework_entries'] : [];
        $reasons = ['scrap' => [], 'rework' => clean_entries($reworkEntries)];
    }

    $scrapSum = array_sum(array_column($reasons['scrap'], 'qty'));
    $reworkSum = array_sum(array_column($reasons['rework'], 'qty'));

    $hourSlot = sprintf('%02d', $hour);
    $realDay = $hour < PRODUCTION_DAY_START_HOUR ? next_day($date) : $date;
    $timestamp = $realDay . 'T' . $hourSlot . ':00:00';
    $submittedAt = gmdate('Y-m-d\TH:i:s\Z');

    $okN = max(0, $qty - $scrapSum - $reworkSum + $recovered);
    $passN = $qty > 0 ? number_format($okN / $qty * 100, 1, '.', '') : '0';

    $token = str_val(first_of($src, ['token']));
    if ($token === '') $token = 'cfm2026magazynX7k9';

    $payload = [
        'token' => $token,
        'event_type' => 'RAPORT_GODZINNY',
        'date' => $date,
        'timestamp' => $timestamp,
        'station' => $station,
        'shift' => $shift,
        'operator' => $operator,
        'orig_hour' => $hourSlot,
        'notes' => $notes,
        'qty' => (string)$qty,
        'scrap' => (string)$scrapSum,
        'rework' => (string)$reworkSum,
        'recovered' => (string)$recovered,
        'ok_count' => (string)$okN,
        'pass_rate' => $passN,
        'plan' => '0',
        'reasons_json' => json_encode(['scrap' => $reasons['scrap'], 'rework' => $reasons['rework'], 'orig_hour' => $hourSlot, 'submitted_at' => $submittedAt]),
        'submitted_at' => $submittedAt,
    ];
    forward_to_feishu($WEBHOOK_REPORT, $payload);

    $reasonRows = array_merge(
        array_map(function ($e) { return ['category' => 'scrap', 'entry' => $e]; }, $reasons['scrap']),
        array_map(function ($e) { return ['category' => 'rework', 'entry' => $e]; }, $reasons['rework'])
    );
    foreach ($reasonRows as $row) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => $timestamp,
            'date' => $date,
            'shift' => $shift,
            'station' => $station,
            'operator' => $operator,
            'category' => $row['category'],
            'reason' => $row['entry']['reason'],
            'qty' => $row['entry']['qty'],
        ]);
    }
    echo json_encode(['status' => 'ok', 'date' => $date, 'hour' => $hourSlot, 'timestamp' => $timestamp, 'reasons_sent' => count($reasonRows)]);
    exit;
}

if ($path === '/api/awaria' && $method === 'POST') {
    $body = read_json_body();
    forward_to_feishu($WEBHOOK_AWARIA, [
        'event' => isset($body['event']) ? $body['event'] : '',
        'station' => isset($body['station']) ? $body['station'] : '',
        'operator' => isset($body['operator']) ? $body['operator'] : '',
        'type' => isset($body['type']) ? $body['type'] : '',
        'start_timestamp' => isset($body['start_timestamp']) ? $body['start_timestamp'] : '',
        'koniec_timestamp' => isset($body['koniec_timestamp']) ? $body['koniec_timestamp'] : '',
        'czas_min' => isset($body['czas_min']) ? $body['czas_min'] : '',
        'status' => isset($body['status']) ? $body['status'] : '',
    ]);
    echo json_encode(['status' => 'ok']);
    exit;
}

if ($path === '/api/rework-processing' && $method === 'POST') {
    $body = read_json_body();
    $d = isset($body['data']) ? $body['data'] : [];
    forward_to_feishu($WEBHOOK_REWORK, $d);

    foreach ((isset($body['final_scrap_entries']) ? $body['final_scrap_entries'] : []) as $e) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => isset($d['timestamp']) ? $d['timestamp'] : '',
            'date' => isset($d['date']) ? $d['date'] : '',
            'shift' => '',
            'station' => isset($d['zone']) ? $d['zone'] : '',
            'operator' => '',
            'category' => 'rework_final_scrap',
            'reason' => isset($e['reason']) ? $e['reason'] : '',
            'qty' => isset($e['qty']) ? $e['qty'] : 0,
        ]);
    }
    foreach ((isset($body['recovered_entries']) ? $body['recovered_entries'] : []) as $e) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => isset($d['timestamp']) ? $d['timestamp'] : '',
            'date' => isset($d['date']) ? $d['date'] : '',
            'shift' => '',
            'station' => isset($d['zone']) ? $d['zone'] : '',
            'operator' => '',
            'category' => 'rework_recovered',
            'reason' => isset($e['reason']) ? $e['reason'] : '',
            'qty' => isset($e['qty']) ? $e['qty'] : 0,
        ]);
    }
    echo json_encode(['status' => 'ok']);
    exit;
}

// Odczyt niedostepny w trybie Base-webhook — apka CFM automatycznie
// przelacza sie na dane lokalne z telefonu, gdy dostanie status=error.
$readOnlyPaths = ['/api/history', '/api/last-entry', '/api/rework-buffer', '/api/rework-history', '/api/awaria-check'];
if (in_array($path, $readOnlyPaths)) {
    echo json_encode(['status' => 'error', 'msg' => 'odczyt niedostepny w trybie Feishu Base webhook']);
    exit;
}

http_response_code(404);
echo json_encode(['status' => 'error', 'msg' => 'unknown endpoint']);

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

// Raport godzinny: przekształcamy do kształtu rekordu RaportDzienny
// (timestamp = data + wybrana godzina, ok_count/pass_rate liczone tutaj),
// żeby nowa aplikacja widziała wpisy godzinowe 1:1 jak swoje własne.
if ($path === '/api/report-godzinny' && $method === 'POST') {
    $body = read_json_body();
    $d = isset($body['data']) ? $body['data'] : [];
    $reworkEntries = isset($body['rework_entries']) ? $body['rework_entries'] : [];
    if (!is_array($reworkEntries)) $reworkEntries = [];

    $qtyN    = isset($d['qty']) ? (int)$d['qty'] : 0;
    $reworkN = isset($d['rework']) ? (int)$d['rework'] : 0;
    if ($reworkN < 0) $reworkN = 0;
    $okN   = max($qtyN - $reworkN, 0);
    $passN = $qtyN > 0 ? number_format($okN / $qtyN * 100, 1, '.', '') : '0';

    $hh = null;
    if (isset($d['hour']) && preg_match('/\d{1,2}/', $d['hour'], $m)) {
        $hh = str_pad($m, 2, '0', STR_PAD_LEFT);
    }
    $ts = ($hh && !empty($d['date']))
        ? $d['date'] . 'T' . $hh . ':00:00'
        : (isset($d['timestamp']) ? $d['timestamp'] : '');

    $payload = [
        'token' => isset($d['token']) ? $d['token'] : '',
        'event_type' => 'RAPORT_GODZINNY',
        'operator' => isset($d['operator']) ? $d['operator'] : '',
        'station' => isset($d['station']) ? $d['station'] : '',
        'shift' => isset($d['shift']) ? $d['shift'] : '',
        'hour' => isset($d['hour']) ? $d['hour'] : '',
        'orig_hour' => isset($d['orig_hour']) ? $d['orig_hour'] : '',
        'delay' => isset($d['delay']) ? $d['delay'] : '',
        'rework_other_desc' => isset($d['rework_other_desc']) ? $d['rework_other_desc'] : '',
        'date' => isset($d['date']) ? $d['date'] : '',
        'qty' => (string)$qtyN,
        'scrap' => '0',
        'rework' => (string)$reworkN,
        'recovered' => '0',
        'ok_count' => (string)$okN,
        'pass_rate' => $passN,
        'plan' => '0',
        'notes' => '',
        'reasons_json' => json_encode(['scrap' => [], 'rework' => $reworkEntries]),
        'timestamp' => $ts,
        'submitted_at' => isset($d['timestamp']) ? $d['timestamp'] : '',
    ];
    forward_to_feishu($WEBHOOK_REPORT, $payload);

    foreach ($reworkEntries as $e) {
        forward_to_feishu($WEBHOOK_QUALITY, [
            'timestamp' => $ts,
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

<?php
/**
 * Обработчик заявки из квиза (Проект 3).
 *
 * Отвечает за отправку лида в Telegram-бот. Данные квиза приходят JSON-ом
 * (fetch с Content-Type: application/json), поэтому читаем php://input,
 * а не $_POST.
 *
 * Google Sheets обрабатывается отдельно на клиенте — заявка дублируется
 * напрямую в Apps Script (см. google-apps-script/Code.gs).
 *
 * Настройка: cp config.example.php config.php, подставьте токен и chat_id.
 */

declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    header('Allow: POST');
    echo json_encode(['ok' => false, 'message' => 'Метод не поддерживается']);
    exit;
}

/* CSRF-lite: отклоняем чужие Origin */
if (!empty($_SERVER['HTTP_ORIGIN'])) {
    $originHost = parse_url($_SERVER['HTTP_ORIGIN'], PHP_URL_HOST);
    $siteHost   = parse_url($_SERVER['HTTP_HOST'] ?? '', PHP_URL_HOST) ?: ($_SERVER['HTTP_HOST'] ?? '');
    if ($originHost && strcasecmp($originHost, (string) $siteHost) !== 0) {
        http_response_code(403);
        echo json_encode(['ok' => false, 'message' => 'Запрос отклонён']);
        exit;
    }
}

/* Антифлуд: не более 3 заявок с одного IP за 10 минут */
$rateFile = sys_get_temp_dir() . '/quiz_rate_' . hash('sha256', (string) ($_SERVER['REMOTE_ADDR'] ?? ''));
$rateRaw  = @file_get_contents($rateFile);
$rateData = $rateRaw ? @unserialize($rateRaw) : ['count' => 0, 'start' => time()];
if (!is_array($rateData) || !isset($rateData['count'], $rateData['start'])) {
    $rateData = ['count' => 0, 'start' => time()];
}
if (time() - (int) $rateData['start'] > 600) {
    $rateData = ['count' => 0, 'start' => time()];
}
if (++$rateData['count'] > 3) {
    http_response_code(429);
    echo json_encode(['ok' => false, 'message' => 'Слишком много заявок. Попробуйте позже.']);
    exit;
}
@file_put_contents($rateFile, serialize($rateData));

$configFile = __DIR__ . '/config.php';
if (!file_exists($configFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'message' => 'Обработчик не настроен']);
    exit;
}
$config = require $configFile;

/* ---------- Читаем JSON ---------- */
$raw  = file_get_contents('php://input');
$data = json_decode($raw ?: '', true);
if (!is_array($data)) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'message' => 'Некорректный JSON']);
    exit;
}

/* ---------- Антиспам: honeypot ---------- */
// Поле "website" скрыто от людей через CSS; если оно заполнено — это бот.
// Боту не раскрываем правду: отвечаем «ок», ничего не отправляя.
if (!empty($data['website'])) {
    echo json_encode(['ok' => true]);
    exit;
}

/* ---------- 152-ФЗ: согласие обязательно и на сервере ---------- */
if (empty($data['consent'])) {
    http_response_code(422);
    echo json_encode(['ok' => false, 'message' => 'Необходимо согласие на обработку персональных данных']);
    exit;
}

/* ---------- Валидация (дублируем клиентскую на сервере) ---------- */
$nameRaw  = $data['name'] ?? '';
$phoneRaw = $data['phone'] ?? '';
$name  = is_string($nameRaw)  ? mb_substr(strip_tags(trim($nameRaw)), 0, 60)  : '';
$phone = is_string($phoneRaw) ? trim($phoneRaw) : '';

// В номере должны быть реальные цифры (10–15): «----------» проходит
// по форме, но не по содержанию
$phoneDigits = preg_replace('/\D/', '', $phone);
if (mb_strlen($name) < 2
    || !preg_match('/^\+?[\d\s()\-]{10,18}$/', $phone)
    || strlen($phoneDigits) < 10 || strlen($phoneDigits) > 15) {
    http_response_code(422);
    echo json_encode(['ok' => false, 'message' => 'Проверьте имя и телефон']);
    exit;
}

// Ключевые поля квиза приводим к строке и ограничиваем длину
$field = static fn (string $key, int $max = 200): string =>
    mb_substr(strip_tags(trim((string) ($data[$key] ?? ''))), 0, $max);

$object     = $field('object');
$area       = $field('area_m2');
$renovation = $field('renovation');
$extras     = $field('extras');
$priceMin   = number_format((float) ($data['price_min'] ?? 0), 0, '', ' ');
$priceMax   = number_format((float) ($data['price_max'] ?? 0), 0, '', ' ');
$term       = $field('term_months', 40);
$discount   = $field('discount_percent', 10);
$comment    = $field('comment', 300);

/* ---------- Telegram ---------- */
function sendTelegram(string $text, array $config): bool
{
    if (empty($config['telegram_token']) || empty($config['telegram_chat_id'])
        || !function_exists('curl_init')) {
        return false;
    }

    $ch = curl_init("https://api.telegram.org/bot{$config['telegram_token']}/sendMessage");
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => http_build_query([
            'chat_id'                  => $config['telegram_chat_id'],
            'text'                     => $text,
            'parse_mode'               => 'HTML',
            'disable_web_page_preview' => true,
        ]),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT        => 10,
    ]);
    $result = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    return $status === 200;
}

$e = static fn (string $s): string => htmlspecialchars($s, ENT_QUOTES, 'UTF-8');

$text =
    "<b>🧱 Заявка из квиза — РемонтПро</b>\n" .
    "Имя: {$e($name)}\n" .
    "Телефон: {$e($phone)}\n" .
    "Объект: {$e($object)}, {$e($area)} м²\n" .
    "Ремонт: {$e($renovation)}\n" .
    "Доп. работы: {$e($extras)}\n" .
    "Расчёт по квизу: {$priceMin}–{$priceMax} ₽\n" .
    "Срок: {$e($term)} мес. · скидка {$e($discount)}%\n" .
    ($comment !== '' ? "Комментарий: {$e($comment)}\n" : '') .
    'Время: ' . date('d.m.Y H:i');

$ok = sendTelegram($text, $config);

echo json_encode(['ok' => $ok]);

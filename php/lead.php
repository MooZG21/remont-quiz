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
    echo json_encode(['ok' => false, 'message' => 'Метод не поддерживается']);
    exit;
}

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

/* ---------- Валидация (дублируем клиентскую на сервере) ---------- */
$name  = mb_substr(strip_tags(trim((string) ($data['name'] ?? ''))), 0, 60);
$phone = trim((string) ($data['phone'] ?? ''));

if (mb_strlen($name) < 2 || !preg_match('/^\+?[\d\s()\-]{10,18}$/', $phone)) {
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
    if (empty($config['telegram_token']) || empty($config['telegram_chat_id'])) {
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

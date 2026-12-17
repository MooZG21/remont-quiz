<?php
/**
 * Обработчик заявки из квиза (Проект 3).
 *
 * Данные квиза приходят JSON-ом (fetch с Content-Type: application/json),
 * поэтому читаем php://input, а не $_POST.
 *
 * Каналы доставки, по порядку:
 *  1. Telegram-бот (Bot API через cURL) — основной.
 *  2. Email через mail(), если в config.php заполнён email_to.
 *  3. Не сработал ни один канал — заявка сохраняется в php/leads/leads.php,
 *     чтобы она не потерялась.
 *
 * Google Sheets обрабатывается отдельно на клиенте — заявка дублируется
 * напрямую в Apps Script (см. google-apps-script/Code.gs).
 *
 * Настройка: cp config.example.php config.php, подставьте токен и chat_id.
 * config.php не коммитится (см. .gitignore в корне проекта).
 */

declare(strict_types=1);

// Предупреждения PHP не должны попадать в JSON-ответ: если на хостинге включён
// display_errors, клиент вместо JSON получит кусок HTML
ini_set('display_errors', '0');

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

/* ---------- Вспомогательные функции ---------- */

/** Отправляет JSON и завершает работу. */
function respond(int $status, array $payload): void
{
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE);
    exit;
}

/** Адрес посетителя с учётом прокси-фронта хостинга. */
function clientIp(array $config): string
{
    $header = (string) ($config['client_ip_header'] ?? '');
    if ($header !== '' && isset($_SERVER[$header])) {
        return (string) $_SERVER[$header];
    }
    $remote = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
    // Если PHP стоит за локальным прокси (nginx-фронт), REMOTE_ADDR — приватный адрес самого
    // прокси, одинаковый у всех посетителей; настоящий адрес прокси передаёт в X-Real-IP.
    // При прямом соединении заголовкам не верим: их может подставить сам клиент.
    $isPublic = filter_var(
        $remote,
        FILTER_VALIDATE_IP,
        FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE
    ) !== false;
    if (!$isPublic && !empty($_SERVER['HTTP_X_REAL_IP'])) {
        return (string) $_SERVER['HTTP_X_REAL_IP'];
    }
    return $remote;
}

/**
 * Счётчик заявок с одного адреса: не более $limit за $window секунд.
 * Счётчик лежит в JSON-файле во временном каталоге (вне папки сайта) и обновляется
 * под блокировкой файла — параллельные отправки не теряют счёт.
 * Если каталог недоступен (open_basedir), лимит не мешает посетителям.
 */
function rateLimitAllow(string $key, int $limit, int $window): bool
{
    $file = sys_get_temp_dir() . '/lead_rate_' . hash('sha256', $key) . '.json';
    $fp = @fopen($file, 'c+');
    if ($fp === false) {
        return true;
    }
    flock($fp, LOCK_EX);
    $data = json_decode((string) stream_get_contents($fp), true);
    $now = time();
    if (!is_array($data) || !isset($data['count'], $data['start']) || $now - (int) $data['start'] > $window) {
        $data = ['count' => 0, 'start' => $now];
    }
    $data['count']++;
    ftruncate($fp, 0);
    rewind($fp);
    fwrite($fp, (string) json_encode($data));
    flock($fp, LOCK_UN);
    fclose($fp);
    return $data['count'] <= $limit;
}

/** Отправляет сообщение в Telegram-чат через Bot API. */
function sendTelegram(string $text, array $config): bool
{
    if (empty($config['telegram_token']) || empty($config['telegram_chat_id'])
        || !function_exists('curl_init')) {
        return false; // не настроено или нет cURL — но не роняем страницу
    }

    $apiBase = rtrim((string) ($config['telegram_api_url'] ?? ''), '/');
    if ($apiBase === '') {
        $apiBase = 'https://api.telegram.org';
    }

    $ch = curl_init($apiBase . '/bot' . rawurlencode((string) $config['telegram_token']) . '/sendMessage');
    curl_setopt_array($ch, [
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => http_build_query([
            'chat_id'                  => $config['telegram_chat_id'],
            'text'                     => $text,
            'parse_mode'               => 'HTML',
            'disable_web_page_preview' => true,
        ]),
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => 10,
        // Официальный API — только по HTTPS. Обычный http разрешён лишь для локальных
        // тестов с мок-сервером (telegram_api_url в config.php)
        CURLOPT_PROTOCOLS      => strpos($apiBase, 'http://') === 0
            ? (CURLPROTO_HTTP | CURLPROTO_HTTPS)
            : CURLPROTO_HTTPS,
        CURLOPT_SSL_VERIFYPEER => true,
    ]);
    $result = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $error  = curl_errno($ch);
    curl_close($ch);

    // 200 + валидный {"ok":true} от Telegram
    if ($error !== 0 || $status !== 200 || !is_string($result)) {
        return false;
    }
    $answer = json_decode($result, true);
    return is_array($answer) && !empty($answer['ok']);
}

/** Письмо через mail() — запасной канал, если Telegram недоступен. */
function sendMail(string $to, string $from, string $subject, string $body): bool
{
    $headers = implode("\r\n", [
        'From: ' . $from,
        'Content-Type: text/plain; charset=UTF-8',
        'MIME-Version: 1.0',
    ]);
    return @mail($to, '=?UTF-8?B?' . base64_encode($subject) . '?=', $body, $headers);
}

/**
 * Резервная копия заявки: php/leads/leads.php, по JSON-строке на заявку после «<?php exit;».
 * Файл нельзя прочитать по HTTP (PHP выполняет exit) — это работает даже там,
 * где .htaccess не действует. Обработанные заявки удаляйте из файла вручную.
 */
function saveLeadFallback(array $lead): bool
{
    $dir = __DIR__ . '/leads';
    if (!is_dir($dir) && !@mkdir($dir, 0755, true)) {
        return false;
    }
    $fp = @fopen($dir . '/leads.php', 'c+');
    if ($fp === false) {
        return false;
    }
    flock($fp, LOCK_EX);
    $stat = fstat($fp);
    if (empty($stat['size'])) {
        fwrite($fp, "<?php exit; ?>\n");
    }
    fwrite($fp, (string) json_encode($lead, JSON_UNESCAPED_UNICODE) . PHP_EOL);
    flock($fp, LOCK_UN);
    fclose($fp);
    return true;
}

/* ---------- 0. Метод и источник запроса ---------- */

// Только POST — заявки через GET не принимаем
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    respond(405, ['ok' => false, 'message' => 'Метод не поддерживается']);
}

/* CSRF-lite: отклоняем чужие Origin */
// Браузер всегда шлёт Origin на cross-origin POST; прямые запросы ботов
// без Origin отсекает honeypot и rate-limit ниже.
if (!empty($_SERVER['HTTP_ORIGIN'])) {
    $originHost = parse_url($_SERVER['HTTP_ORIGIN'], PHP_URL_HOST);
    $siteHost   = parse_url($_SERVER['HTTP_HOST'] ?? '', PHP_URL_HOST) ?: ($_SERVER['HTTP_HOST'] ?? '');
    if ($originHost && strcasecmp($originHost, (string) $siteHost) !== 0) {
        respond(403, ['ok' => false, 'message' => 'Запрос отклонён']);
    }
}

/* ---------- 1. Конфигурация ---------- */
$configFile = __DIR__ . '/config.php';
if (!file_exists($configFile)) {
    respond(500, ['ok' => false, 'message' => 'Обработчик не настроен']);
}
$config = require $configFile;
if (!is_array($config)) {
    respond(500, ['ok' => false, 'message' => 'Обработчик настроен неверно']);
}

/* ---------- 2. Читаем JSON ---------- */
$raw  = file_get_contents('php://input');
$data = json_decode($raw ?: '', true);
if (!is_array($data)) {
    respond(400, ['ok' => false, 'message' => 'Некорректный JSON']);
}

/* ---------- 3. Антиспам: honeypot ---------- */
// Поле "website" скрыто от людей через CSS; если оно заполнено — это бот.
// Боту не раскрываем правду: отвечаем «ок», ничего не отправляя.
if (!empty($data['website'])) {
    respond(200, ['ok' => true]);
}

/* ---------- 4. Согласие и валидация (дублируем клиентскую на сервере) ---------- */
// 152-ФЗ: согласие обязательно и на сервере, не только в UI
if (empty($data['consent'])) {
    respond(422, ['ok' => false, 'message' => 'Необходимо согласие на обработку персональных данных']);
}

/** Скаляр из JSON как строка (массивы и объекты не проходят). */
$scalar = static function ($value): string {
    return is_scalar($value) ? (string) $value : '';
};

/** Чистит строку: срез управляющих символов (в т.ч. \r\n — защита от инъекций в письмо). */
$clean = static function (string $value, int $max): string {
    $value = trim(preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $value) ?? '');
    return mb_substr($value, 0, $max);
};

$name  = $clean($scalar($data['name'] ?? null), 60);
$phone = $clean($scalar($data['phone'] ?? null), 18);

// В номере должны быть реальные цифры (10–15): «----------» проходит
// по форме, но не по содержанию
$phoneDigits = preg_replace('/\D/', '', $phone) ?? '';
if (mb_strlen($name) < 2
    || !preg_match('/^\+?[\d\s()\-]{10,18}$/', $phone)
    || strlen($phoneDigits) < 10 || strlen($phoneDigits) > 15) {
    respond(422, ['ok' => false, 'message' => 'Проверьте имя и телефон']);
}

// strip_tags НЕ применяем: он молча удаляет половину текста после «<»,
// а вывод и так экранируется (htmlspecialchars в Telegram, plain text в письме)

// Поля квиза приводим к строке и ограничиваем длину
$field = static function (string $key, int $max = 200) use ($data, $scalar, $clean): string {
    return $clean($scalar($data[$key] ?? null), $max);
};

$object     = $field('object');
$area       = $field('area_m2');
$renovation = $field('renovation');
$extras     = $field('extras');
$term       = $field('term_months', 40);
$discount   = $field('discount_percent', 10);
$comment    = $field('comment', 300);

// Цены — только числа; всё остальное (и отрицательные) считаем нулём,
// верх ограничен триллионом, чтобы в чат не летели числа вроде 1e30
$price = static function (string $key) use ($data): string {
    $value = is_numeric($data[$key] ?? null) ? (float) $data[$key] : 0.0;
    if (!is_finite($value) || $value < 0) {
        $value = 0.0;
    }
    return number_format(min($value, 999999999999.0), 0, '', ' ');
};
$priceMin = $price('price_min');
$priceMax = $price('price_max');

/* ---------- 5. Антифлуд: не более 3 заявок с адреса за 10 минут ---------- */
// Идёт после валидации: ошибочный ввод не расходует лимит и не блокирует посетителя
$ip = clientIp($config);
if (!rateLimitAllow('remontquiz|' . $ip, (int) ($config['rate_limit'] ?? 3), (int) ($config['rate_window'] ?? 600))) {
    respond(429, ['ok' => false, 'message' => 'Слишком много заявок. Попробуйте позже.']);
}

/* ---------- 6. Telegram ---------- */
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

$telegramSent = sendTelegram($text, $config);

/* ---------- 7. Email (необязательный второй канал) ---------- */
$emailTo   = (string) ($config['email_to'] ?? '');
$emailFrom = (string) ($config['email_from'] ?? '');
$emailSent = false;

// Без email_from отправляем с адреса на домене сайта: письмо от noreply@localhost
// не проходит проверку SPF и чаще всего уходит в спам
if (!$telegramSent && $emailTo !== '' && filter_var($emailTo, FILTER_VALIDATE_EMAIL)) {
    $siteHost = (string) ($_SERVER['SERVER_NAME'] ?? 'localhost');
    $from = $emailFrom !== '' ? $emailFrom : 'noreply@' . preg_replace('/^www\./', '', $siteHost);
    $emailSent = sendMail(
        $emailTo,
        $from,
        'Заявка из квиза — ' . $name,
        "Заявка из квиза — РемонтПро\r\n\r\n" .
        "Имя: {$name}\r\n" .
        "Телефон: {$phone}\r\n" .
        "Объект: {$object}, {$area} м²\r\n" .
        "Ремонт: {$renovation}\r\n" .
        "Доп. работы: {$extras}\r\n" .
        "Расчёт по квизу: {$priceMin}–{$priceMax} ₽\r\n" .
        "Срок: {$term} мес. · скидка {$discount}%\r\n" .
        ($comment !== '' ? "Комментарий: {$comment}\r\n" : '') .
        'Дата: ' . date('d.m.Y H:i')
    );
}

/* ---------- 8. Ни один канал не сработал: сохраняем заявку в файл ---------- */
$saved = false;
if (!$telegramSent && !$emailSent) {
    $saved = saveLeadFallback([
        'time'    => date('d.m.Y H:i'),
        'ip'      => $ip,
        'name'    => $name,
        'phone'   => $phone,
        'object'  => $object,
        'area'    => $area,
        'renovation' => $renovation,
        'extras'  => $extras,
        'price'   => "{$priceMin}–{$priceMax} ₽",
        'term'    => $term,
        'discount' => $discount,
        'comment' => $comment,
    ]);
}

/* ---------- 9. Ответ ---------- */
if ($telegramSent || $emailSent) {
    respond(200, ['ok' => true, 'message' => 'Заявка отправлена']);
}
if ($saved) {
    respond(200, ['ok' => true, 'message' => 'Заявка сохранена']);
}
respond(500, ['ok' => false, 'message' => 'Не удалось отправить заявку']);

/**
 * Google Apps Script: приём заявок из квиза в Google Таблицу.
 *
 * Как развернуть (подробно — в README проекта):
 *  1. Создайте пустую Google Таблицу, назовите, например, «Заявки РемонтПро».
 *  2. Расширения → Apps Script → вставьте этот код → сохраните.
 *  3. Развернуть → Новое приложение → доступ «У всех» → Развернуть.
 *  4. Скопируйте /exec-ссылку и вставьте её в js/quiz.js в GOOGLE_SHEETS_URL.
 *
 * Данные приходят JSON-ом (POST с Content-Type: text/plain — так браузер
 * не делает CORS-предзапрос и скрипт работает без настроек доступа).
 */

const SHEET_NAME = 'Лиды';

/** Заголовки колонок таблицы */
const HEADERS = [
  'Дата',
  'Имя',
  'Телефон',
  'Комментарий',
  'Объект',
  'Площадь, м²',
  'Тип ремонта',
  'Доп. работы',
  'Смета от, ₽',
  'Смета до, ₽',
  'Срок, мес.',
  'Скидка, %',
  'Источник',
];

/**
 * Точка входа для POST-запросов из квиза.
 * @param {Object} e Событие Apps Script (e.postData.contents — JSON).
 */
function doPost(e) {
  let lead;
  try {
    lead = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad json' });
  }

  const sheet = getOrCreateSheet_();
  sheet.appendRow([
    new Date(lead.sent_at || Date.now()),
    lead.name || '',
    lead.phone || '',
    lead.comment || '',
    lead.object || '',
    lead.area_m2 || '',
    lead.renovation || '',
    lead.extras || '',
    lead.price_min || '',
    lead.price_max || '',
    lead.term_months || '',
    lead.discount_percent || '',
    lead.source || '',
  ]);

  // Форматирование даты в первой колонке (разово, если лист новый)
  formatSheet_(sheet);

  return json_({ ok: true });
}

/** GET — используется для проверки, что приложение живо. */
function doGet() {
  return json_({ ok: true, message: 'Скрипт заявок РемонтПро работает' });
}

/** Возвращает лист «Лиды», создавая его с шапкой при первом обращении. */
function getOrCreateSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
  }
  return sheet;
}

/** Разовая косметика: ширина колонок и жирная шапка. */
function formatSheet_(sheet) {
  if (sheet.getLastRow() > 1) return; // форматировали уже
  sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  sheet.setFrozenRows(1);
  for (let i = 1; i <= HEADERS.length; i++) {
    sheet.autoResizeColumn(i);
  }
}

/** JSON-ответ. */
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

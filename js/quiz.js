/* ==========================================================================
   РемонтПро — движок квиза-калькулятора (ES6+, без зависимостей)
   ------------------------------------------------------------------
   1. Конфиг и состояние
   2. Навигация по шагам + прогресс-бар
   3. Валидация шагов
   4. Расчёт сметы
   5. Отправка лида (PHP -> Telegram, Apps Script -> Google Sheets)
   6. Результат
   7. Мобильное меню (бургер)
   8. FAQ: плавное раскрытие вопросов
   ========================================================================== */
'use strict';

/* ---------- 1. Конфиг и состояние ---------- */

// URL веб-приложения Google Apps Script (см. google-apps-script/Code.gs и README).
// После деплоя скрипта вставьте сюда /exec-ссылку. Пусто = шаг пропускается.
const GOOGLE_SHEETS_URL = '';

// Серверный обработчик: php/lead.php -> Telegram Bot API
const LEAD_HANDLER_URL = 'php/lead.php';

// Скидка за прохождение квиза и срок её действия
const DISCOUNT_PERCENT = 10;
const DISCOUNT_DAYS = 7;

const state = {
    object: null,      // тип объекта + коэффициент
    coef: 1,
    area: 50,          // м²
    renovation: null,  // тип ремонта + база ₽/м²
    rate: 0,
    extras: [],        // [{title, perM2, fixed}]
    name: '',
    phone: '',
    comment: '',
};

const TOTAL_STEPS = 5;

/* DOM-узлы */
const card = document.getElementById('quiz-card');
const bar = document.getElementById('quiz-bar');
const stepLabel = document.getElementById('quiz-step-label');
const steps = [...card.querySelectorAll('.quiz-step')];
const btnBack = document.getElementById('quiz-back');
const btnNext = document.getElementById('quiz-next');
const btnSubmit = document.getElementById('quiz-submit');
const resultBox = document.getElementById('quiz-result');
const form = document.getElementById('quiz-form');

let currentStep = 0;

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let cardAnim = null; // незавершённая анимация высоты карточки

/**
 * Подменяет содержимое карточки без прыжка: её высота проходит от старой к новой,
 * а не меняется мгновенно. Без Web Animations API или при «уменьшить движение» — сразу.
 * @param {() => void} mutate — меняет содержимое карточки
 * @param {() => void} [after] — выполняется, когда высота доехала
 */
function swapCard(mutate, after) {
    if (reducedMotion || !card.animate) {
        mutate();
        if (after) after();
        return;
    }
    if (cardAnim) cardAnim.cancel();
    const from = card.getBoundingClientRect().height;
    mutate();
    const to = card.offsetHeight;
    if (Math.abs(to - from) < 1) {
        if (after) after();
        return;
    }
    cardAnim = card.animate(
        [{ height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' }],
        { duration: 320, easing: 'cubic-bezier(.4, 0, .2, 1)' } // = --dur-hover / --ease-hover в style.css
    );
    cardAnim.onfinish = () => {
        cardAnim.cancel(); // снимаем фиксированную высоту — дальше карточка живёт своей
        cardAnim = null;
        if (after) after();
    };
}

/** Прячет или показывает кнопку навигации, не убирая её из раскладки. */
const setButtonHidden = (button, hidden) => button.classList.toggle('is-hidden', hidden);

/* ---------- 2. Навигация по шагам ---------- */

/** Показывает шаг currentStep и обновляет прогресс. */
function renderStepContent() {
    steps.forEach((step, i) => { step.hidden = i !== currentStep; });

    const percent = ((currentStep + 1) / TOTAL_STEPS) * 100;
    bar.style.width = `${percent}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(percent)));
    stepLabel.textContent = `Шаг ${currentStep + 1} из ${TOTAL_STEPS}`;

    // Фокус не должен теряться на кнопке, которая только что скрылась, — уводим его на соседнюю
    const focused = document.activeElement;
    setButtonHidden(btnBack, currentStep === 0);
    setButtonHidden(btnNext, currentStep === TOTAL_STEPS - 1);
    setButtonHidden(btnSubmit, currentStep !== TOTAL_STEPS - 1);
    if (focused === btnBack && currentStep === 0) btnNext.focus({ preventScroll: true });
    if (focused === btnNext && currentStep === TOTAL_STEPS - 1) btnSubmit.focus({ preventScroll: true });
}

function renderStep() {
    swapCard(renderStepContent);
}

btnNext.addEventListener('click', () => {
    if (!validateStep(currentStep)) return;
    collectStep(currentStep);
    currentStep += 1;
    renderStep();
});

btnBack.addEventListener('click', () => {
    if (currentStep === 0) return;
    currentStep -= 1;
    renderStep();
});

/* Слайдер площади: живое обновление вывода */
const areaInput = document.getElementById('area-input');
const areaOutput = document.getElementById('area-output');
areaInput.addEventListener('input', () => {
    state.area = Number(areaInput.value);
    areaOutput.textContent = `${state.area} м²`;
});

/* ---------- 3. Валидация шагов ---------- */

const setError = (el, message) => {
    const wrap = el.closest('.quiz-form__field') || el.closest('.quiz-form');
    const errorEl = wrap ? wrap.querySelector(`[data-error-for="${el.id}"]`) : null;
    if (wrap) wrap.classList.add('has-error');
    if (errorEl) errorEl.textContent = message;
};

const clearError = (el) => {
    const wrap = el.closest('.quiz-form__field') || el.closest('.quiz-form');
    const errorEl = wrap ? wrap.querySelector(`[data-error-for="${el.id}"]`) : null;
    if (wrap) wrap.classList.remove('has-error');
    if (errorEl) errorEl.textContent = '';
};

/** Плавно убирает подсказку об ошибке (или сразу — при «уменьшить движение»). */
const removeHint = (hint) => {
    if (!hint || !hint.isConnected) return;
    if (reducedMotion || !hint.animate) {
        hint.remove();
        return;
    }
    const fade = hint.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, fill: 'forwards' });
    fade.onfinish = () => hint.remove();
};

/**
 * Проверяет, что на шаге выбрано всё необходимое.
 * Шаг 0 и 2 — обязателен выбор radio; шаг 1 (слайдер) и 3 (опции)
 * всегда валидны; шаг 4 (контакты) проверяется при отправке.
 * @param {number} stepIndex
 * @returns {boolean}
 */
function validateStep(stepIndex) {
    const fieldset = steps[stepIndex];

    // Шаги «тип объекта» и «тип ремонта»: обязателен выбор radio
    if (stepIndex === 0 || stepIndex === 2) {
        const checked = fieldset.querySelector('input:checked');
        if (!checked) {
            // Повторный клик не множит подсказки: прежнюю убираем, прежде чем вставить новую
            fieldset.querySelector('.quiz-step__error')?.remove();
            fieldset
                .querySelector('.quiz-step__title')
                .insertAdjacentHTML('afterend',
                    '<p class="quiz-form__error quiz-step__error">Выберите один из вариантов, чтобы продолжить.</p>');
            // Убираем подсказку так же плавно, как она появилась
            const hint = fieldset.querySelector('.quiz-step__error');
            setTimeout(() => removeHint(hint), 3000);
            return false;
        }
        return true;
    }

    // Шаг 1 (слайдер всегда имеет значение) и шаг 3 (пустой выбор разрешён)
    return true;
}

/**
 * Валидация контактных данных. Возвращает true, если всё ок.
 */
function validateContacts() {
    let valid = true;

    const name = document.getElementById('q-name');
    const phone = document.getElementById('q-phone');
    const consent = document.getElementById('q-consent');

    if (name.value.trim().length < 2) {
        setError(name, 'Укажите имя — так мы поймём, как к вам обращаться.');
        valid = false;
    } else {
        clearError(name);
    }

    // В строке должны быть реальные цифры (10–15): регекс ниже одним
    // форматом не отсекает «----------» и «((((()))))»
    const phoneValue = phone.value.trim();
    const phoneDigits = phoneValue.replace(/\D/g, '');
    const isPhoneShape = /^\+?[\d\s()-]{10,18}$/.test(phoneValue);
    if (!isPhoneShape || phoneDigits.length < 10 || phoneDigits.length > 15) {
        setError(phone, 'Телефон в формате +7 ___ ___-__-__ — иначе мы не дозвонимся.');
        valid = false;
    } else {
        clearError(phone);
    }

    if (!consent.checked) {
        setError(consent, 'Нужно согласие на обработку персональных данных.');
        valid = false;
    } else {
        clearError(consent);
    }

    return valid;
}

// Очистка ошибок при вводе.
// Важно: инпуты лежат в fieldset'ах квиза, а не внутри скрытой формы-носителя
// #quiz-form, поэтому слушаем ввод на карточке квиза, а не на форме.
card.addEventListener('input', (e) => {
    if (e.target.matches('input')) clearError(e.target);
});

/* ---------- 4. Расчёт сметы ---------- */

/** Собирает данные текущего шага в state. */
function collectStep(stepIndex) {
    const fieldset = steps[stepIndex];

    if (stepIndex === 0) {
        const checked = fieldset.querySelector('input:checked');
        state.object = checked.value;
        state.coef = Number(checked.dataset.coef);
    }

    if (stepIndex === 2) {
        const checked = fieldset.querySelector('input:checked');
        state.renovation = checked.value;
        state.rate = Number(checked.dataset.rate);
    }

    if (stepIndex === 3) {
        state.extras = [...fieldset.querySelectorAll('input:checked')].map((el) => ({
            title: el.value,
            perM2: Number(el.dataset.perm2 || 0),
            fixed: Number(el.dataset.fixed || 0),
        }));
    }
}

const fmt = new Intl.NumberFormat('ru-RU');
const fmtMoney = (n) => `${fmt.format(Math.round(n))} ₽`;

/**
 * Считает смету по ответам квиза.
 * @returns {{base: number, min: number, max: number, monthsMin: number, monthsMax: number}}
 */
function calculate() {
    // База: площадь × ставка за м² × коэффициент объекта
    let total = state.area * state.rate * state.coef;

    // Доп. работы: за м² и фиксированные
    for (const extra of state.extras) {
        total += state.area * extra.perM2;
        total += extra.fixed;
    }

    // Точность предварительной оценки ±10%
    const min = total * 0.9;
    const max = total * 1.1;

    // Срок: условная производительность бригады по типу ремонта, м²/месяц
    const speedPerMonth =
        state.renovation === 'Косметический' ? 90 :
        state.renovation === 'Капитальный' ? 55 : 35;
    const months = Math.max(1, state.area / speedPerMonth * state.coef);

    return {
        base: total,
        min,
        max,
        monthsMin: Math.round(months * 10) / 10,
        monthsMax: Math.round((months * 1.25) * 10) / 10,
    };
}

/* ---------- 5. Отправка лида ---------- */

/** Формирует объект лида для Telegram и Google Sheets. */
function buildLead(calc) {
    return {
        sent_at: new Date().toISOString(),
        name: state.name,
        phone: state.phone,
        comment: state.comment,
        // honeypot: боты заполняют скрытое поле — люди его не видят
        website: (document.getElementById('q-website')?.value || '').trim(),
        consent: document.getElementById('q-consent').checked,
        object: state.object,
        area_m2: state.area,
        renovation: state.renovation,
        extras: state.extras.map((e) => e.title).join(', ') || '—',
        price_min: Math.round(calc.min),
        price_max: Math.round(calc.max),
        term_months: `${calc.monthsMin}–${calc.monthsMax}`,
        discount_percent: DISCOUNT_PERCENT,
        source: 'Квиз-лендинг РемонтПро',
    };
}

/**
 * Отправляет лид в Google Sheets через Apps Script.
 * no-cors + text/plain: без предварительного OPTIONS-запроса (CORS-простой режим).
 * @returns {Promise<boolean>}
 */
async function sendToSheets(lead) {
    if (!GOOGLE_SHEETS_URL) return false;
    try {
        await fetch(GOOGLE_SHEETS_URL, {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(lead),
        });
        return true; // opaque-ответ: ошибки сети поймает catch
    } catch (err) {
        console.warn('Google Sheets: не удалось отправить заявку', err);
        return false;
    }
}

/**
 * Отправляет лид на php/lead.php (Telegram).
 * @returns {Promise<boolean>}
 */
async function sendToTelegram(lead) {
    try {
        const response = await fetch(LEAD_HANDLER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(lead),
        });
        const contentType = response.headers.get('Content-Type') || '';
        if (!contentType.includes('application/json')) {
            throw new Error('no-handler'); // нет PHP (статичный хостинг)
        }
        const result = await response.json();
        return Boolean(result.ok);
    } catch (err) {
        console.warn('Telegram: не удалось отправить заявку', err);
        return false;
    }
}

/* ---------- 6. Результат ---------- */

/**
 * Показывает расчёт, отправляет лид и переключает карточку в режим результата.
 */
let isSubmitting = false;

async function finishQuiz() {
    if (isSubmitting || !validateContacts()) return;
    isSubmitting = true;
    btnSubmit.disabled = true;
    const origLabel = btnSubmit.textContent;
    btnSubmit.textContent = 'Считаю и отправляю…';

    // Сохраняем контакты в state
    state.name = document.getElementById('q-name').value.trim();
    state.phone = document.getElementById('q-phone').value.trim();
    state.comment = document.getElementById('q-comment').value.trim();

    const calc = calculate();
    const lead = buildLead(calc);

    try {
        // Отправляем параллельно: скорость важнее строгой последовательности
        const [tgOk, sheetsOk] = await Promise.all([sendToTelegram(lead), sendToSheets(lead)]);
        renderResult(calc, { tgOk, sheetsOk });
    } finally {
        isSubmitting = false;
        btnSubmit.disabled = false;
        btnSubmit.textContent = origLabel;
    }
}

/**
 * Рисует итоговый блок с расчётом и статусом отправки.
 */
function renderResult(calc, delivery) {
    // Скрываем прогресс, вопросы и навигацию
    const hideQuiz = () => {
        card.querySelector('.quiz-progress').hidden = true;
        stepLabel.hidden = true;
        steps.forEach((s) => { s.hidden = true; });
        card.querySelector('.quiz-nav').hidden = true;
    };

    const discount = calc.base * DISCOUNT_PERCENT / 100;
    const deadline = new Date(Date.now() + DISCOUNT_DAYS * 24 * 60 * 60 * 1000)
        .toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));

    const summaryRows = [
        `<strong>Объект:</strong> ${esc(state.object)}`,
        `<strong>Площадь:</strong> ${esc(state.area)} м²`,
        `<strong>Ремонт:</strong> ${esc(state.renovation)}`,
        `<strong>Доп. работы:</strong> ${esc(state.extras.map((e) => e.title).join(', ') || 'не выбраны')}`,
    ];

    const statusText = delivery.tgOk || delivery.sheetsOk
        ? 'Заявка принята — менеджер позвонит в течение рабочего дня.'
        : 'Демо-режим: заявка не отправлена. Напишите нам в Telegram — @remontpro_kazan.';

    resultBox.innerHTML = `
        <div class="result-plate">
            <p class="result-plate__label">Примерная стоимость ремонта</p>
            <p class="result-plate__price">${fmtMoney(calc.min)} – ${fmtMoney(calc.max)}</p>
            <p class="result-plate__term">
                Срок работ: примерно ${String(calc.monthsMin).replace('.', ',')}–${String(calc.monthsMax).replace('.', ',')} мес. ·
                Точная смета — после бесплатного замера
            </p>
            <p class="result-discount">
                Ваша скидка ${DISCOUNT_PERCENT}% — экономия до ${fmtMoney(discount)} (до ${deadline})
            </p>
            <div class="result-summary"><ul>${summaryRows.map((r) => `<li>${r}</li>`).join('')}</ul></div>
            <p class="result-status ${delivery.tgOk || delivery.sheetsOk ? 'is-success' : 'is-error'}">${statusText}</p>
            <button type="button" class="btn btn--outline" id="quiz-reset" style="margin-top:16px">Рассчитать другой вариант</button>
        </div>
    `;
    // Результат встаёт вместо вопросов. Прокручиваем к нему (полезно на телефоне), когда высота
    // карточки доехала: иначе цель прокрутки будет посчитана по ещё не доехавшей высоте
    swapCard(() => {
        hideQuiz();
        resultBox.hidden = false;
    }, () => resultBox.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' }));

    document.getElementById('quiz-reset')?.addEventListener('click', () => {
        swapCard(() => {
            resultBox.hidden = true;
            card.querySelector('.quiz-progress').hidden = false;
            stepLabel.hidden = false;
            card.querySelector('.quiz-nav').hidden = false;
            currentStep = 0;
            renderStepContent();
        });
    });
}

/* Кнопка «Получить расчёт»: у неё type="submit" + form="quiz-form",
   поэтому клик сам триггерит submit-событие формы. Отдельный click-листенер
   здесь НЕ нужен — иначе finishQuiz сработает дважды и лид уйдёт дважды. */

/* Enter / отправка формы контактов */
form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (currentStep === TOTAL_STEPS - 1) finishQuiz();
});

/* ---------- 7. Мобильное меню ---------- */
const burger = document.getElementById('burger');
const nav = document.getElementById('nav');

/* Всё, что остаётся под панелью, на время её открытия выпадает из фокуса и озвучки */
const menuBackground = document.querySelectorAll('main, .footer, .skip-link');

const menuIsOpen = () => Boolean(nav && nav.classList.contains('is-open'));

const closeMenu = (returnFocus = false) => {
    if (!nav || !burger || !menuIsOpen()) return;
    nav.classList.remove('is-open');
    burger.setAttribute('aria-expanded', 'false');
    burger.setAttribute('aria-label', 'Открыть меню');
    document.documentElement.classList.remove('nav-open');
    menuBackground.forEach((el) => { el.inert = false; });
    if (returnFocus) burger.focus({ preventScroll: true });
};

const openMenu = () => {
    nav.classList.add('is-open');
    burger.setAttribute('aria-expanded', 'true');
    burger.setAttribute('aria-label', 'Закрыть меню');
    // Блокируем прокрутку страницы за панелью (класс на корне, см. html.nav-open в css)
    document.documentElement.classList.add('nav-open');
    menuBackground.forEach((el) => { el.inert = true; });
    // Панель закрывает весь экран — фокус уходит внутрь неё
    const firstLink = nav.querySelector('a');
    if (firstLink) firstLink.focus({ preventScroll: true });
};

if (burger && nav) {
    burger.addEventListener('click', () => {
        if (menuIsOpen()) closeMenu();
        else openMenu();
    });

    // Клик по ссылке закрывает меню (важно на мобильных)
    nav.addEventListener('click', (e) => {
        if (e.target.closest('a')) closeMenu(true);
    });

    // Esc закрывает меню и возвращает фокус на бургер (только если оно открыто)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && menuIsOpen()) closeMenu(true);
    });

    // При ресайзе до десктопа не оставляем заблокированный скролл и открытое состояние
    window.matchMedia('(min-width: 1024px)').addEventListener('change', (e) => {
        if (e.matches) closeMenu();
    });
}

/* ---------- 8. FAQ: плавное раскрытие ---------- */
/* Штатный <details> раскрывается скачком. Клик по <summary> перехватываем и анимируем высоту:
   при открытии ответ сразу есть в разметке (иначе мигнёт), при закрытии исчезает только в конце.
   Без Web Animations API или при «уменьшить движение» остаётся штатное поведение */
const FAQ_DURATION = 360;          // = --dur-menu в style.css
const FAQ_EASING = 'ease-in-out';  // = --ease-in-out в style.css
const faqAnims = new WeakMap(); // незавершённая анимация раскрытия по элементу

/** Высота свёрнутого <details>: summary плюс рамки и внутренние отступы самого вопроса. */
const closedHeight = (item, summary) => {
    const cs = getComputedStyle(item);
    return summary.offsetHeight
        + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
        + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
};

if (Element.prototype.animate && !reducedMotion) {
    document.querySelectorAll('.faq-item').forEach((item) => {
        const summary = item.querySelector('summary');
        if (!summary) return;

        summary.addEventListener('click', (e) => {
            e.preventDefault(); // штатное мгновенное раскрытие отменяем — раскрываем сами

            // Клик во время анимации: разворачиваем её с той высоты, которая видна сейчас.
            // Блок, который ещё закрывается, снова открываем — цель противоположна прошлому клику
            const from = item.getBoundingClientRect().height;
            const running = faqAnims.get(item);
            if (running) running.anim.cancel();

            const closing = running ? !running.closing : item.open;
            let to;
            if (closing) {
                to = closedHeight(item, summary);
            } else {
                item.open = true;
                to = item.offsetHeight;
            }

            const anim = item.animate(
                [{ height: `${from}px` }, { height: `${to}px` }],
                { duration: FAQ_DURATION, easing: FAQ_EASING, fill: 'forwards' }
            );
            faqAnims.set(item, { anim, closing });
            anim.onfinish = () => {
                faqAnims.delete(item);
                // Закрытый вид держим до конца: ответ убираем из разметки только теперь
                if (closing) item.open = false;
                anim.cancel(); // снимаем фиксированную высоту — дальше блок живёт своей
            };
        });
    });
}

/* ---------- Инициализация ---------- */
renderStep();

// Год в подвале
const yearEl = document.getElementById('year');
if (yearEl) yearEl.textContent = new Date().getFullYear();

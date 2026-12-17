/* Лайтбокс «Примеров работ»: клик по фото — просмотр во весь экран,
   листание стрелками (или ←/→), закрытие по Esc, крестику или фону. */
(function () {
    'use strict';

    var grid = document.querySelector('.gallery__grid');
    if (!grid) return;

    var imgs = Array.prototype.slice.call(grid.querySelectorAll('img'));
    if (!imgs.length) return;

    var box, imgEl, numEl, textEl, current = 0;

    function build() {
        box = document.createElement('div');
        box.className = 'lightbox';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-label', 'Просмотр фотографии');
        box.innerHTML =
            '<button class="lightbox__close" type="button" aria-label="Закрыть (Esc)">&times;</button>' +
            '<button class="lightbox__nav lightbox__nav--prev" type="button" aria-label="Предыдущее фото">&#8249;</button>' +
            '<img class="lightbox__img" src="" alt="">' +
            '<button class="lightbox__nav lightbox__nav--next" type="button" aria-label="Следующее фото">&#8250;</button>' +
            '<p class="lightbox__caption"><span class="lightbox__num"></span><span class="lightbox__text"></span></p>';
        document.body.appendChild(box);
        imgEl = box.querySelector('.lightbox__img');
        numEl = box.querySelector('.lightbox__num');
        textEl = box.querySelector('.lightbox__text');

        box.querySelector('.lightbox__close').addEventListener('click', close);
        box.querySelector('.lightbox__nav--prev').addEventListener('click', function () { show(current - 1); });
        box.querySelector('.lightbox__nav--next').addEventListener('click', function () { show(current + 1); });
        box.addEventListener('click', function (e) { if (e.target === box) close(); });
        document.addEventListener('keydown', function (e) {
            if (!box.classList.contains('is-open')) return;
            if (e.key === 'Escape') close();
            else if (e.key === 'ArrowLeft') show(current - 1);
            else if (e.key === 'ArrowRight') show(current + 1);
        });
    }

    function show(i) {
        current = (i + imgs.length) % imgs.length;
        var m = imgs[current];
        imgEl.src = m.currentSrc || m.src;
        imgEl.alt = m.alt || '';
        var fig = m.closest('.gallery-item');
        var cap = fig ? fig.querySelector('figcaption') : null;
        numEl.textContent = (current + 1) + ' / ' + imgs.length;
        textEl.textContent = cap ? ' · ' + cap.textContent : '';
        // предзагрузка соседних кадров, чтобы листание было мгновенным
        [current + 1, current - 1].forEach(function (n) {
            var nb = imgs[(n + imgs.length) % imgs.length];
            var pre = new Image();
            pre.src = nb.currentSrc || nb.src;
        });
    }

    function open(i) {
        if (!box) build();
        show(i);
        box.classList.add('is-open');
        document.body.style.overflow = 'hidden';
    }

    function close() {
        box.classList.remove('is-open');
        document.body.style.overflow = '';
    }

    imgs.forEach(function (im, i) {
        // клик по всей карточке: подпись лежит поверх фото и перехватил бы клик
        var fig = im.closest('.gallery-item');
        if (fig) fig.addEventListener('click', function () { open(i); });
        im.setAttribute('tabindex', '0');
        im.setAttribute('role', 'button');
        im.setAttribute('aria-label', 'Увеличить фото: ' + (im.alt || ''));
        im.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open(i);
            }
        });
    });
})();

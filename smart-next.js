/*
 * Smart Next — плагин для Lampa (рассчитан на Samsung Tizen, работает и на других платформах).
 *
 * - Кнопка «Пропустить заставку» в начале эпизода (OK или стрелка Вправо на пульте).
 * - Кнопка «Следующая серия» в конце эпизода (OK на пульте).
 * - Автовыбор аудио: оригинальная английская дорожка без комментариев.
 * - Автовыбор субтитров: полные русские, иначе полные английские (без forced/надписей).
 * - Предзагрузка следующей серии в TorrServer (включается в Настройки → Smart Next).
 * - Для каждого сериала запоминает ручной выбор аудио, субтитров и длину прыжка через заставку.
 *
 * Код намеренно на ES5: старые Tizen (2016–2018) не понимают стрелочные функции, let/const и т.п.
 */
(function () {
    'use strict';

    if (window.smart_next_plugin_loaded) return;
    window.smart_next_plugin_loaded = true;

    var CONFIG = {
        NEXT_DEFAULT_TIME: 40,      // За сколько секунд до конца предлагать следующую серию, пока сериал не изучен (настройка)
        NEXT_MIN_TIME: 12,          // Изученное время показа не бывает меньше
        NEXT_MAX_TIME: 180,         // ...и больше
        NEXT_LEAD: 5,               // Кнопка появляется на 5 с раньше, чем ты обычно её нажимаешь
        NEXT_BACK_SHIFT: 15,        // Скрыл кнопку кнопкой Back — в следующий раз покажем на 15 с позже
        AUTO_NEXT_DEFAULT: 15,      // Обратный отсчёт до автозапуска следующей серии (0 = выключен, настройка)
        INTRO_MIN_TIME: 3,          // С какой секунды показывать «Пропустить заставку», пока сериал не изучен
        INTRO_MAX_WINDOW: 240,      // До какой секунды показывать, пока сериал не изучен
        INTRO_MARGIN: 20,           // Изученный сериал: кнопка видна за 20 с до самого раннего начала заставки и 20 с после позднего
        INTRO_LEARN_LIMIT: 420,     // Перемотки, начатые позже 7-й минуты, заставкой не считаем
        DEFAULT_INTRO_SKIP: 60,     // Прыжок через заставку, пока длина не изучена (сек)
        LEARN_MIN_JUMP: 15,         // Ручная перемотка вперёд в этом диапазоне считается пропуском заставки
        LEARN_MAX_JUMP: 150,
        CORRECTION_WINDOW: 25000,
        INTRO_AUTOHIDE: 30,         // «Пропустить заставку» сама скрывается после 30 с показа (секунды видео)
        CONTINUE_MAX_SHOWS: 15,     // Сколько сериалов помнить в «Продолжить просмотр»
        CONTINUE_DONE_PERCENT: 90,  // Серия досмотрена на 90% — «Продолжить» включит следующую   // Если в течение 25 с после пропуска ты подправил позицию — запоминаем поправку
        RESUME_THRESHOLD: 30,       // Если серия продолжается с позиции дальше этой — заставку не предлагаем
        TRACKS_DELAY: 400,          // Задержка перед автовыбором дорожек (Tizen не любит переключение сразу)
        PRELOAD_DEFAULT: true,      // Предзагрузка следующей серии в TorrServer (меняется в настройках Lampa)
        PRELOAD_DEFAULT_TIME: 180   // За сколько секунд до конца начинать предзагрузку
    };

    var SETTING_PRELOAD = 'smart_next_preload';
    var SETTING_PRELOAD_TIME = 'smart_next_preload_time';
    var SETTING_NEXT_TIME = 'smart_next_next_left';
    var SETTING_AUTO_NEXT = 'smart_next_auto_next';

    var STORAGE_KEY = 'smart_next_prefs_v2';
    var CONTINUE_KEY = 'smart_next_continue_v1';

    var KEY = {
        OK: 13,
        RIGHT: 39,
        BACK: [10009, 27, 8, 461] // Samsung Back, Esc, Backspace, LG Back
    };

    var overlayEl = null;
    var promptMode = null;          // 'intro' | 'next' | null

    var currentShowId = null;

    // Состояние текущего эпизода (сбрасывается на каждый Player 'start')
    var ep = {};

    function resetEpisode() {
        ep = {
            introDismissed: false,
            introSkipped: false,    // true = больше не предлагать и не обучаться в этом эпизоде
            nextDismissed: false,
            nextShownPos: null,
            introShownPos: null,    // позиция, когда появилась «Пропустить заставку» (для автоскрытия)     // позиция в серии, когда появилась кнопка (от неё считается отсчёт)
            preloadTriggered: false,
            lastTime: 0,
            seekFrom: null,         // позиция, с которой началась текущая серия перемоток
            seekTo: 0,              // куда пришла перемотка
            seekAt: 0,              // время последнего шага перемотки (Date.now)
            skipPress: null,        // {from, at} — когда нажали «Пропустить заставку» (для поправки)
            tracksFromPanel: false, // дорожки пришли через панель (транскодирование TorrServer)

            tracks: null,           // массив аудиодорожек из события 'tracks'
            subs: null,             // массив субтитров из события 'subs'
            audioReady: false,      // автовыбор аудио выполнен, дальше следим за ручной сменой
            subsReady: false,
            audioKey: null,         // дорожка, выбранная после автовыбора (для детекта ручной смены)
            subsKey: null,
            audioTimer: null,
            subsTimer: null
        };
    }

    resetEpisode();

    /* ---------------- Хранилище ---------------- */

    function getPrefs() {
        // Lampa.Storage.get сам делает JSON.parse для строк, начинающихся с '{',
        // поэтому здесь может прийти как объект, так и строка (старые версии/ручная запись).
        var raw;
        try {
            raw = Lampa.Storage.get(STORAGE_KEY, '{}');
        } catch (e) {
            return {};
        }
        if (raw && typeof raw === 'object') return raw;
        if (typeof raw === 'string' && raw) {
            try {
                var parsed = JSON.parse(raw);
                return parsed && typeof parsed === 'object' ? parsed : {};
            } catch (e) {}
        }
        return {};
    }

    function saveShowPref(showId, key, value) {
        if (!showId) return;
        var prefs = getPrefs();
        if (!prefs[showId] || typeof prefs[showId] !== 'object') prefs[showId] = {};
        prefs[showId][key] = value;
        try {
            Lampa.Storage.set(STORAGE_KEY, prefs);
        } catch (e) {}
    }

    function getShowPref(showId) {
        if (!showId) return {};
        var prefs = getPrefs();
        return prefs[showId] || {};
    }

    function getIntroStep() {
        var pref = getShowPref(currentShowId);
        var step = parseInt(pref.introLen || pref.introStep, 10);
        return step > 0 ? step : CONFIG.DEFAULT_INTRO_SKIP;
    }

    // Окно, в котором показывается кнопка. Пока сериал не изучен — первые 4 минуты,
    // потом — вокруг тех мест, где заставка начиналась в прошлых сериях.
    function getIntroWindow() {
        var starts = getShowPref(currentShowId).introStarts;
        if (Array.isArray(starts) && starts.length) {
            var min = Math.min.apply(null, starts);
            var max = Math.max.apply(null, starts);
            return {
                from: Math.max(CONFIG.INTRO_MIN_TIME, min - CONFIG.INTRO_MARGIN),
                to: max + CONFIG.INTRO_MARGIN
            };
        }
        return { from: CONFIG.INTRO_MIN_TIME, to: CONFIG.INTRO_MAX_WINDOW };
    }

    function addIntroStart(t) {
        if (!currentShowId || !(t >= 0)) return;
        var starts = getShowPref(currentShowId).introStarts;
        starts = Array.isArray(starts) ? starts.slice(-5) : [];
        starts.push(Math.round(t));
        saveShowPref(currentShowId, 'introStarts', starts);
    }

    function saveIntroLen(len) {
        len = Math.round(len);
        if (len >= 10 && len <= 180) saveShowPref(currentShowId, 'introLen', len);
    }

    /* ---------------- Определение сериала ---------------- */

    function resolveCard(data) {
        var card = null;
        if (data) card = data.card || data.movie || null;

        if (!card) {
            try {
                var act = Lampa.Activity && Lampa.Activity.active && Lampa.Activity.active();
                if (act) card = act.card || act.movie || null;
            } catch (e) {}
        }
        return card;
    }

    function resolveShowId(data) {
        var card = resolveCard(data);

        if (card) {
            if (card.id) return (card.name || card.original_name ? 'tv_' : 'movie_') + card.id;
            var title = card.original_name || card.original_title || card.name || card.title;
            if (title) return 'title_' + norm(title);
        }

        return null;
    }

    /* ---------------- Утилиты ---------------- */

    function norm(str) {
        return (str || '').toString().toLowerCase().trim();
    }

    function hasNextEpisode() {
        try {
            var pl = Lampa.PlayerPlaylist;
            if (!pl) return false;
            if (typeof pl.canNext === 'function') return !!pl.canNext();
            var list = pl.get();
            var pos = pl.position();
            return Array.isArray(list) && pos >= 0 && pos < list.length - 1;
        } catch (e) {
            return false;
        }
    }

    function isMenuOpen() {
        // Открыт любой Select (выбор дорожек, плейлист и т.д.)
        if (document.body.classList.contains('selectbox--open')) return true;

        // Видна панель управления плеера
        try {
            if (Lampa.PlayerPanel && typeof Lampa.PlayerPanel.visibleStatus === 'function') {
                if (Lampa.PlayerPanel.visibleStatus()) return true;
            } else {
                var panel = document.querySelector('.player-panel');
                if (panel && panel.classList.contains('panel--visible')) return true;
            }
        } catch (e) {}

        return false;
    }

    /* ---------------- Предзагрузка следующей серии (TorrServer) ---------------- */

    function readSetting(name, def) {
        try {
            var v = Lampa.Storage.get(name, String(def));
            if (v === '' || v === null || typeof v === 'undefined') return def;
            return v;
        } catch (e) {
            return def;
        }
    }

    function isPreloadEnabled() {
        var v = readSetting(SETTING_PRELOAD, CONFIG.PRELOAD_DEFAULT);
        return v === true || v === 'true';
    }

    // Когда показывать «Следующая серия»: изученное для сериала значение, иначе настройка
    function getNextTime() {
        var learned = parseInt(getShowPref(currentShowId).nextLeft, 10);
        if (learned > 0) return learned;
        var v = parseInt(readSetting(SETTING_NEXT_TIME, CONFIG.NEXT_DEFAULT_TIME), 10);
        return v > 0 ? v : CONFIG.NEXT_DEFAULT_TIME;
    }

    function getAutoNext() {
        var v = parseInt(readSetting(SETTING_AUTO_NEXT, CONFIG.AUTO_NEXT_DEFAULT), 10);
        return v >= 0 ? v : CONFIG.AUTO_NEXT_DEFAULT;
    }

    function clampNext(v) {
        return Math.round(Math.max(CONFIG.NEXT_MIN_TIME, Math.min(CONFIG.NEXT_MAX_TIME, v)));
    }

    // Нажал OK, когда до конца оставалось remaining: в следующий раз показываем чуть раньше этого момента.
    // Усредняем с прошлым значением, чтобы одна случайная серия не сбивала всё.
    function learnNextPressed(remaining) {
        if (!currentShowId || !(remaining > 0)) return;
        var target = remaining + CONFIG.NEXT_LEAD;
        var old = parseInt(getShowPref(currentShowId).nextLeft, 10);
        saveShowPref(currentShowId, 'nextLeft', clampNext(old > 0 ? (old + target) / 2 : target));
    }

    // Скрыл кнопку — значит, показали слишком рано
    function learnNextDismissed() {
        if (!currentShowId) return;
        saveShowPref(currentShowId, 'nextLeft', clampNext(getNextTime() - CONFIG.NEXT_BACK_SHIFT));
    }

    function getPreloadTime() {
        var v = parseInt(readSetting(SETTING_PRELOAD_TIME, CONFIG.PRELOAD_DEFAULT_TIME), 10);
        return v > 0 ? v : CONFIG.PRELOAD_DEFAULT_TIME;
    }

    // Ссылка TorrServer вида http://ip:8090/stream/file.mkv?link=HASH&index=2&play
    // превращается в ...&index=2&preload: сервер скачает начало файла в кеш и ответит без отдачи видео.
    function buildPreloadUrl(url) {
        if (typeof url !== 'string') return null; // у онлайн-источников url бывает функцией
        if (url.indexOf('/stream/') === -1 || url.indexOf('link=') === -1) return null; // не TorrServer
        var q = url.indexOf('?');
        if (q === -1) return null;

        var parts = url.slice(q + 1).split('&');
        var out = [];
        for (var i = 0; i < parts.length; i++) {
            var name = parts[i].split('=')[0];
            if (!parts[i] || name === 'play' || name === 'preload' || name === 'stat' || name === 'm3u') continue;
            out.push(parts[i]);
        }
        out.push('preload');
        return url.slice(0, q + 1) + out.join('&');
    }

    function triggerTorrServerPreload() {
        if (ep.preloadTriggered || !isPreloadEnabled() || !hasNextEpisode()) return;
        ep.preloadTriggered = true;
        try {
            var list = Lampa.PlayerPlaylist.get();
            var pos = Lampa.PlayerPlaylist.position();
            var nextItem = list[pos + 1];
            var preloadUrl = nextItem && buildPreloadUrl(nextItem.url);
            if (!preloadUrl) return;

            // Ответ не нужен: TorrServer держит запрос, пока качает, а потом просто закрывает его
            var xhr = new XMLHttpRequest();
            xhr.open('GET', preloadUrl, true);
            xhr.timeout = 10 * 60 * 1000;
            xhr.send();
        } catch (e) {}
    }

    function addSettings() {
        if (!Lampa.SettingsApi || typeof Lampa.SettingsApi.addParam !== 'function') return;
        try {
            Lampa.SettingsApi.addComponent({
                component: 'smart_next',
                name: 'Smart Next',
                icon: '<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M4 5v14l9-7zM13 5v14l9-7z"/></svg>'
            });
            Lampa.SettingsApi.addParam({
                component: 'smart_next',
                param: {
                    name: SETTING_NEXT_TIME,
                    type: 'select',
                    values: { '20': '20 с', '30': '30 с', '40': '40 с', '60': '1 мин', '90': '1.5 мин', '120': '2 мин' },
                    'default': String(CONFIG.NEXT_DEFAULT_TIME)
                },
                field: {
                    name: 'Кнопка «Следующая серия»',
                    description: 'За сколько до конца показывать, пока сериал не изучен. Дальше подстраивается под то, когда ты её нажимаешь'
                }
            });
            Lampa.SettingsApi.addParam({
                component: 'smart_next',
                param: {
                    name: SETTING_AUTO_NEXT,
                    type: 'select',
                    values: { '0': 'Выключен', '10': '10 с', '15': '15 с', '20': '20 с', '30': '30 с' },
                    'default': String(CONFIG.AUTO_NEXT_DEFAULT)
                },
                field: {
                    name: 'Автозапуск следующей серии',
                    description: 'Через сколько секунд после появления кнопки включить следующую серию самому. Back — отмена'
                }
            });
            Lampa.SettingsApi.addParam({
                component: 'smart_next',
                param: { name: SETTING_PRELOAD, type: 'trigger', 'default': CONFIG.PRELOAD_DEFAULT },
                field: {
                    name: 'Предзагрузка следующей серии',
                    description: 'Заранее подкачивает начало следующей серии в TorrServer, чтобы она стартовала без ожидания'
                }
            });
            Lampa.SettingsApi.addParam({
                component: 'smart_next',
                param: {
                    name: SETTING_PRELOAD_TIME,
                    type: 'select',
                    values: { '60': '1 мин', '180': '3 мин', '300': '5 мин', '600': '10 мин' },
                    'default': String(CONFIG.PRELOAD_DEFAULT_TIME)
                },
                field: {
                    name: 'Когда начинать предзагрузку',
                    description: 'За сколько минут до конца текущей серии'
                }
            });
        } catch (e) {}
    }

    /* ---------------- Оверлей ---------------- */

    var overlayLabel = null;
    var overlayHint = null;
    var overlayBar = null;

    function createOverlay() {
        if (overlayEl && document.body.contains(overlayEl)) return overlayEl;
        var el = document.createElement('div');
        el.id = 'lampa-smart-next-btn';
        // Ненавязчивый вид: полупрозрачный фон, тонкая рамка, текст помельче
        el.style.cssText = [
            'position: fixed',
            'right: 40px',
            'bottom: 72px',
            'z-index: 99999',
            'background: rgba(18, 18, 22, 0.55)',
            'border: 1px solid rgba(255, 255, 255, 0.45)',
            'border-radius: 8px',
            'padding: 8px 14px',
            'color: rgba(255, 255, 255, 0.92)',
            'font-family: sans-serif',
            'font-size: 16px',
            'font-weight: 600',
            'overflow: hidden',
            'display: none',
            'align-items: center',
            'pointer-events: auto',
            'cursor: pointer'
        ].join(';');

        // Клик мышью/тачпадом (например, с пульта на телефоне)
        el.addEventListener('click', function (ev) {
            ev.stopPropagation();
            if (promptMode === 'intro') executeSkipIntro();
            else if (promptMode === 'next') executeNextEpisode();
        });

        var label = document.createElement('span');
        var hint = document.createElement('span');
        // flex-gap не поддерживается старыми Tizen, поэтому отступ через margin
        hint.style.cssText = 'opacity:0.6;font-size:13px;margin-left:10px;';
        // Полоска обратного отсчёта по нижнему краю кнопки
        var bar = document.createElement('div');
        bar.style.cssText = 'position:absolute;left:0;bottom:0;height:3px;width:0;background:rgba(255,255,255,0.75);';
        // «Скрыть»: на пульте это Back, мышью/тачпадом — клик по крестику
        var close = document.createElement('span');
        close.textContent = 'Back ✕';
        close.style.cssText = 'opacity:0.6;font-size:13px;margin-left:12px;padding-left:12px;border-left:1px solid rgba(255,255,255,0.35);';
        close.addEventListener('click', function (ev) {
            ev.stopPropagation();
            dismissPrompt();
        });
        el.appendChild(label);
        el.appendChild(hint);
        el.appendChild(close);
        el.appendChild(bar);
        overlayLabel = label;
        overlayHint = hint;
        overlayBar = bar;

        document.body.appendChild(el);
        overlayEl = el;
        return el;
    }

    var promptShownAt = 0;

    // Страховка: кнопку обновляет каждый тик timeupdate. Если тики прекратились (пауза, смена потока,
    // выход из плеера без события) — через 3 с кнопка скрывается сама и не «зависает» на экране.
    setInterval(function () {
        if (promptMode && Date.now() - promptShownAt > 3000) hidePrompt();
    }, 1000);

    // progress: 0..1 — заполненность полоски отсчёта, null — без полоски
    function showPrompt(mode, labelText, keyHint, progress) {
        promptShownAt = Date.now();
        var el = createOverlay();
        overlayLabel.textContent = labelText;
        overlayHint.textContent = '[' + keyHint + ']';
        overlayBar.style.width = typeof progress === 'number' ? Math.round(Math.max(0, Math.min(1, progress)) * 100) + '%' : '0';
        if (el.style.display !== 'flex') el.style.display = 'flex';
        promptMode = mode;
    }

    function hidePrompt() {
        if (overlayEl) overlayEl.style.display = 'none';
        promptMode = null;
    }

    /* ---------------- Действия ---------------- */

    function getVideoEl() {
        try {
            if (Lampa.PlayerVideo && typeof Lampa.PlayerVideo.video === 'function') {
                var v = Lampa.PlayerVideo.video();
                if (v) return v;
            }
        } catch (e) {}
        return document.querySelector('.player video') || document.querySelector('video');
    }

    function seekForward(seconds) {
        var video = getVideoEl();
        var current = video && !isNaN(video.currentTime) ? video.currentTime : ep.lastTime;
        var duration = video && video.duration ? video.duration : 0;

        var target = current + seconds;
        if (duration && target > duration - 2) target = duration - 2;
        if (target < 0) target = 0;

        // Lampa.PlayerVideo.to() принимает АБСОЛЮТНУЮ позицию, а не смещение
        try {
            if (Lampa.PlayerVideo && typeof Lampa.PlayerVideo.to === 'function') {
                Lampa.PlayerVideo.to(target);
                return;
            }
        } catch (e) {}

        if (video) video.currentTime = target;
    }

    function executeSkipIntro() {
        var video = getVideoEl();
        var from = video && !isNaN(video.currentTime) ? video.currentTime : ep.lastTime;

        ep.introSkipped = true;
        ep.skipPress = { from: from, at: Date.now() };
        addIntroStart(from); // нажал — значит, заставка началась здесь
        hidePrompt();
        seekForward(getIntroStep());
    }

    // auto = true — сработал обратный отсчёт (не учимся на этом: ты ничего не нажимал)
    function executeNextEpisode(auto) {
        if (!auto) {
            var video = getVideoEl();
            // Нажал сразу, как кнопка появилась, — момент и так подходящий, не сдвигаем
            var reactedAtOnce = ep.nextShownPos !== null && video && video.currentTime - ep.nextShownPos < 2;
            if (video && video.duration && !isNaN(video.currentTime) && !reactedAtOnce) {
                learnNextPressed(video.duration - video.currentTime);
            }
        }
        ep.nextDismissed = true;
        hidePrompt();
        if (hasNextEpisode()) Lampa.PlayerPlaylist.next();
    }

    /* ---------------- Дорожки и субтитры ---------------- */

    function realSubs(subs) {
        // Панель Lampa вставляет в этот же массив псевдо-пункт «Отключено» с index -1
        var out = [];
        if (!subs) return out;
        for (var i = 0; i < subs.length; i++) {
            if (subs[i] && subs[i].index !== -1) out.push(subs[i]);
        }
        return out;
    }

    function isAudioSelected(t) {
        return t.selected === true || t.enabled === true;
    }

    function isSubSelected(s) {
        return s.selected === true || s.mode === 'showing';
    }

    function describe(list, item) {
        if (!item) return { off: true };
        return {
            pos: list.indexOf(item),
            label: norm(item.label || item.title),
            lang: norm(item.language)
        };
    }

    function descKey(d) {
        if (!d) return '';
        if (d.off) return 'off';
        return d.pos + '|' + d.label + '|' + d.lang;
    }

    function findByDesc(list, d) {
        if (!d || d.off) return null;
        var i;
        // 1) точное совпадение метки и языка — устойчиво к смене порядка дорожек между релизами
        if (d.label || d.lang) {
            for (i = 0; i < list.length; i++) {
                if (norm(list[i].label || list[i].title) === d.label && norm(list[i].language) === d.lang) return list[i];
            }
        }
        // 2) по позиции, если метки пустые
        if (!d.label && typeof d.pos === 'number' && list[d.pos]) return list[d.pos];
        // 3) хотя бы тот же язык (в другой серии описание дорожки может немного отличаться)
        if (d.lang) {
            for (i = 0; i < list.length; i++) {
                if (norm(list[i].language) === d.lang && !isCommentary(list[i]) && !isForcedSub(list[i])) return list[i];
            }
        }
        return null;
    }

    function selectedOf(list, isSel) {
        for (var i = 0; i < list.length; i++) {
            if (isSel(list[i])) return list[i];
        }
        return null;
    }

    // Переключение ровно так, как это делает меню Lampa (panel/option.js)
    function applyAudioTrack(tracks, target) {
        if (!target) return;
        try {
            for (var i = 0; i < tracks.length; i++) {
                if (tracks[i] !== target) {
                    tracks[i].enabled = false;
                    tracks[i].selected = false;
                }
            }
            target.enabled = true;
            target.selected = true;
            if (typeof target.onSelect === 'function') target.onSelect(target);
        } catch (e) {}
    }

    function applySubTrack(subs, target) {
        try {
            for (var i = 0; i < subs.length; i++) {
                if (subs[i] !== target) {
                    subs[i].mode = 'disabled';
                    subs[i].selected = false;
                }
            }
            if (target) {
                target.mode = 'showing';
                target.selected = true;
                if (typeof target.onSelect === 'function') target.onSelect(target);
            }
            if (Lampa.PlayerVideo && typeof Lampa.PlayerVideo.subsview === 'function') {
                Lampa.PlayerVideo.subsview(!!target);
            }
        } catch (e) {}
    }

    function trackText(t) {
        return norm(t.label) + ' ' + norm(t.title) + ' ' + norm(t.name) + ' ' + norm(t.language);
    }

    // При транскодировании TorrServer язык приходит уже переведённым: «Английский», «Русский»
    function isEnglish(t) {
        var lang = norm(t.language);
        var text = trackText(t);
        return lang === 'en' || lang === 'eng' || text.indexOf('eng') !== -1 || text.indexOf('англ') !== -1;
    }

    function isRussian(t) {
        var lang = norm(t.language);
        var text = trackText(t);
        return lang === 'ru' || lang === 'rus' || text.indexOf('rus') !== -1 || text.indexOf('рус') !== -1;
    }

    function isCommentary(t) {
        var text = trackText(t);
        return text.indexOf('comment') !== -1 || text.indexOf('коммент') !== -1;
    }

    function isForcedSub(t) {
        var text = trackText(t);
        return t.forced === true || text.indexOf('forced') !== -1 || text.indexOf('форс') !== -1 ||
               text.indexOf('надпис') !== -1 || text.indexOf('sign') !== -1;
    }

    function pickBestAudio(tracks) {
        if (!tracks || !tracks.length) return;

        var saved = getShowPref(currentShowId).audio;
        var savedTrack = findByDesc(tracks, saved);
        if (savedTrack) {
            applyAudioTrack(tracks, savedTrack);
            return;
        }

        for (var j = 0; j < tracks.length; j++) {
            var t = tracks[j];
            var text = trackText(t);
            var isEng = isEnglish(t) || text.indexOf('orig') !== -1 || text.indexOf('ориг') !== -1;

            if (isEng && !isCommentary(t)) {
                applyAudioTrack(tracks, t);
                return;
            }
        }
    }

    function pickBestSubs(subs) {
        var list = realSubs(subs);
        if (!list.length) return;

        var saved = getShowPref(currentShowId).subs;
        if (saved && saved.off) {
            applySubTrack(list, null);
            return;
        }
        var savedSub = findByDesc(list, saved);
        if (savedSub) {
            applySubTrack(list, savedSub);
            return;
        }

        var rusFull = null;
        var engFull = null;

        for (var j = 0; j < list.length; j++) {
            var s = list[j];
            if (isForcedSub(s)) continue;
            if (isRussian(s) && !rusFull) rusFull = s;
            if (isEnglish(s) && !engFull) engFull = s;
        }

        if (rusFull) applySubTrack(list, rusFull);
        else if (engFull) applySubTrack(list, engFull);
    }

    // Lampa не шлёт повторное событие 'tracks'/'subs' при ручной смене в меню,
    // поэтому ручной выбор отслеживаем, сравнивая текущее состояние с тем, что выставили сами.
    function watchManualTrackChanges() {
        if (!currentShowId) return;

        if (ep.audioReady && ep.tracks && ep.tracks.length) {
            var a = describe(ep.tracks, selectedOf(ep.tracks, isAudioSelected));
            var ak = descKey(a);
            if (!a.off && ak !== ep.audioKey) {
                ep.audioKey = ak;
                saveShowPref(currentShowId, 'audio', a);
            }
        }

        if (ep.subsReady && ep.subs) {
            var list = realSubs(ep.subs);
            if (list.length) {
                var s = describe(list, selectedOf(list, isSubSelected));
                var sk = descKey(s);
                if (sk !== ep.subsKey) {
                    ep.subsKey = sk;
                    saveShowPref(currentShowId, 'subs', s);
                }
            }
        }
    }

    /* ---------------- «Продолжить просмотр» ---------------- */

    function getContinueList() {
        var raw;
        try {
            raw = Lampa.Storage.get(CONTINUE_KEY, '[]');
        } catch (e) {
            return [];
        }
        if (typeof raw === 'string') {
            try {
                raw = JSON.parse(raw);
            } catch (e) {
                raw = [];
            }
        }
        return Array.isArray(raw) ? raw : [];
    }

    function saveContinueList(list) {
        try {
            Lampa.Storage.set(CONTINUE_KEY, list);
        } catch (e) {}
    }

    function isTorrentUrl(url) {
        return typeof url === 'string' && (url.indexOf('/stream/') !== -1 || url.indexOf('/gst/') !== -1);
    }

    // Из ссылки TorrServer достаём хеш торрента, номер файла и имя файла
    function parseTorrentUrl(url) {
        if (!isTorrentUrl(url)) return null;
        var m;
        var index = (m = /[?&]index=(\d+)/.exec(url)) ? parseInt(m[1], 10) : null;
        var hash = null;
        var fname = 'video';
        if ((m = /\/gst\/([^\/?]+)\//.exec(url))) hash = decodeURIComponent(m[1]);
        if ((m = /[?&]link=([^&]+)/.exec(url))) hash = decodeURIComponent(m[1]);
        if ((m = /\/stream\/([^?]+)/.exec(url))) fname = decodeURIComponent(m[1]);
        if (!hash || index === null) return null;
        return { hash: hash, index: index, fname: fname };
    }

    // Ссылку собираем заново под текущие настройки (сменился IP сервера, включили/выключили транскодирование)
    function rebuildUrl(url) {
        var t = parseTorrentUrl(url);
        try {
            if (t && Lampa.Torserver && typeof Lampa.Torserver.stream === 'function') {
                return Lampa.Torserver.stream(t.fname, t.hash, t.index);
            }
        } catch (e) {}
        return url;
    }

    function slimTimeline(tl) {
        if (!tl || !tl.hash) return undefined;
        return { hash: tl.hash, time: tl.time || 0, duration: tl.duration || 0, percent: tl.percent || 0 };
    }

    // Из элемента плейлиста оставляем только то, что можно сохранить и потом передать в плеер
    function slimItem(item) {
        var out = { title: item.title || '', url: item.url };
        var keys = ['season', 'episode', 'thumbnail', 'torrent_hash'];
        for (var i = 0; i < keys.length; i++) {
            if (item[keys[i]] !== undefined && typeof item[keys[i]] !== 'function') out[keys[i]] = item[keys[i]];
        }
        var tl = slimTimeline(item.timeline);
        if (tl) out.timeline = tl;
        return out;
    }

    function slimCard(card) {
        if (!card) return null;
        var out = {};
        var keys = ['id', 'name', 'original_name', 'title', 'original_title', 'poster_path', 'source'];
        for (var i = 0; i < keys.length; i++) {
            if (card[keys[i]] !== undefined) out[keys[i]] = card[keys[i]];
        }
        return out;
    }

    // Запоминаем, что и откуда сейчас смотрим (только торренты: у онлайн-источников ссылки одноразовые)
    function rememberContinue(data) {
        if (!data || !currentShowId || !isTorrentUrl(data.url)) return;

        var playlist = (data.playlist && data.playlist.length ? data.playlist : null) ||
                       (Lampa.PlayerPlaylist && Lampa.PlayerPlaylist.get()) || [];
        var items = [];
        var position = 0;
        for (var i = 0; i < playlist.length; i++) {
            if (!isTorrentUrl(playlist[i].url)) continue;
            if (playlist[i].url === data.url) position = items.length;
            items.push(slimItem(playlist[i]));
        }
        if (!items.length) {
            items.push(slimItem(data));
            position = 0;
        }

        var card = slimCard(resolveCard(data));
        var entry = {
            id: currentShowId,
            name: (card && (card.name || card.title)) || data.title || '',
            card: card,
            torrent_hash: data.torrent_hash,
            position: position,
            playlist: items,
            updated: Date.now()
        };

        var list = getContinueList();
        var out = [entry];
        for (var j = 0; j < list.length && out.length < CONFIG.CONTINUE_MAX_SHOWS; j++) {
            if (list[j] && list[j].id !== currentShowId) out.push(list[j]);
        }
        saveContinueList(out);
    }

    function freshTimeline(tl) {
        if (!tl || !tl.hash) return tl;
        try {
            if (Lampa.Timeline && typeof Lampa.Timeline.view === 'function') {
                var v = Lampa.Timeline.view(tl.hash);
                if (v) return { hash: tl.hash, time: v.time || 0, duration: v.duration || 0, percent: v.percent || 0 };
            }
        } catch (e) {}
        return tl;
    }

    function formatTime(sec) {
        sec = Math.round(sec || 0);
        var h = Math.floor(sec / 3600);
        var m = Math.floor((sec % 3600) / 60);
        var s = sec % 60;
        var mm = (h && m < 10 ? '0' : '') + m;
        return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' : '') + s;
    }

    // Какую серию включать: ту, на которой остановился, а если она досмотрена — следующую
    function resumeTarget(entry) {
        var pos = Math.min(entry.position || 0, entry.playlist.length - 1);
        var tl = freshTimeline(entry.playlist[pos].timeline);
        if (tl && tl.percent >= CONFIG.CONTINUE_DONE_PERCENT && pos < entry.playlist.length - 1) {
            pos++;
            tl = freshTimeline(entry.playlist[pos].timeline);
        }
        return { pos: pos, timeline: tl };
    }

    function playContinue(entry) {
        var target = resumeTarget(entry);
        var playlist = [];
        for (var i = 0; i < entry.playlist.length; i++) {
            var it = JSON.parse(JSON.stringify(entry.playlist[i]));
            it.url = rebuildUrl(it.url);
            if (it.timeline) it.timeline = freshTimeline(it.timeline);
            playlist.push(it);
        }

        var data = JSON.parse(JSON.stringify(playlist[target.pos]));
        data.playlist = playlist;
        if (entry.torrent_hash) data.torrent_hash = entry.torrent_hash;
        if (entry.card) data.card = entry.card; // чтобы плагин узнал сериал, даже если запуск не из карточки

        Lampa.Player.play(data);
        Lampa.Player.playlist(playlist);
    }

    function openContinueMenu() {
        var list = getContinueList().filter(function (e) {
            return e && e.playlist && e.playlist.length;
        });
        var enabled = Lampa.Controller.enabled().name;

        if (!list.length) {
            if (Lampa.Noty) Lampa.Noty.show('Пока нечего продолжать: начни смотреть сериал из торрента');
            return;
        }

        Lampa.Select.show({
            title: 'Продолжить просмотр',
            items: list.map(function (entry) {
                var target = resumeTarget(entry);
                var item = entry.playlist[target.pos];
                var where = item.season && item.episode ? 'S' + item.season + 'E' + item.episode : (item.title || '');
                var time = target.timeline && target.timeline.time > 5 ? ' · с ' + formatTime(target.timeline.time) : ' · с начала';
                return { title: entry.name || 'Без названия', subtitle: where + time, entry: entry };
            }),
            onSelect: function (a) {
                Lampa.Controller.toggle(enabled);
                playContinue(a.entry);
            },
            onBack: function () {
                Lampa.Controller.toggle(enabled);
            }
        });
    }

    function addContinueMenuItem() {
        var icon = '<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M8 5v14l11-7z"/></svg>';
        var title = 'Продолжить просмотр';
        try {
            // Официальный способ Lampa: пункт попадает в конец левого меню и виден редактору меню
            if (Lampa.Menu && typeof Lampa.Menu.addButton === 'function') {
                var el = Lampa.Menu.addButton(icon, title, openContinueMenu);
                if (el && el.attr) el.attr('data-action', 'smart_next_continue');
                return;
            }
        } catch (e) {}

        // Старые версии Lampa без Menu.addButton
        if (!window.$ || $('.menu [data-action="smart_next_continue"]').length) return;
        var item = $('<li class="menu__item selector" data-action="smart_next_continue">' +
            '<div class="menu__ico">' + icon + '</div><div class="menu__text">' + title + '</div></li>');
        item.on('hover:enter', openContinueMenu);
        var list = $('.menu .menu__list').eq(0);
        if (list.length) list.append(item);
    }

    /* ---------------- Пульт ---------------- */

    function dismissPrompt() {
        if (promptMode === 'intro') {
            ep.introDismissed = true;
        } else if (promptMode === 'next') {
            ep.nextDismissed = true;
            learnNextDismissed();
        }
        hidePrompt();
    }

    function onKeyDown(e) {
        if (!promptMode) return;
        if (isMenuOpen()) return; // меню плеера/выбор дорожек — пульт отдаём Лампе

        var code = e.keyCode;
        var isBack = KEY.BACK.indexOf(code) !== -1;
        var handled = false;

        if (promptMode === 'intro') {
            // OK — как «нажать на кнопку» (интуитивно), Вправо — оставлен как запасной вариант
            if (code === KEY.OK || code === KEY.RIGHT) {
                executeSkipIntro();
                handled = true;
            } else if (isBack) {
                dismissPrompt();
                handled = true;
            }
        } else if (promptMode === 'next') {
            if (code === KEY.OK) {
                executeNextEpisode();
                handled = true;
            } else if (isBack) {
                dismissPrompt();
                handled = true;
            }
        }

        if (handled) {
            e.preventDefault();
            e.stopPropagation();
            if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        }
    }

    /* ---------------- Инициализация ---------------- */

    // Завершилась серия перемоток from → to (стрелками пульта Lampa перематывает шагами,
    // поэтому шаги склеиваются в одну перемотку, пока не возобновится обычное воспроизведение).
    function finishSeek(from, to) {
        // Поправка сразу после нажатия «Пропустить заставку»: запоминаем, куда на самом деле надо было прыгать
        if (ep.skipPress && Date.now() - ep.skipPress.at < CONFIG.CORRECTION_WINDOW) {
            var len = to - ep.skipPress.from;
            if (Math.abs(len - getIntroStep()) < 1.5) return; // это наш собственный прыжок, а не поправка
            saveIntroLen(len);
            ep.skipPress = null; // учитываем только одну поправку
            return;
        }
        if (ep.introSkipped) return;

        var jump = to - from;
        if (from >= 1 && from <= CONFIG.INTRO_LEARN_LIMIT && jump >= CONFIG.LEARN_MIN_JUMP && jump <= CONFIG.LEARN_MAX_JUMP) {
            saveIntroLen(jump);
            addIntroStart(from);
            ep.introSkipped = true;
            if (promptMode === 'intro') hidePrompt();
        }
    }

    function trackSeeks(current) {
        var now = Date.now();
        var delta = current - ep.lastTime;

        if (ep.lastTime > 0 && (delta > 2.5 || delta < -1.5)) {
            if (ep.seekFrom === null) ep.seekFrom = ep.lastTime;
            ep.seekTo = current;
            ep.seekAt = now;
        } else if (ep.seekFrom !== null && now - ep.seekAt > 1500) {
            var from = ep.seekFrom;
            ep.seekFrom = null;
            finishSeek(from, ep.seekTo); // точка, куда перемотали, а не текущая (видео уже успело проиграть ~1.5 с)
        }
        ep.lastTime = current;
    }

    function onTimeUpdate(e) {
        if (!e || !e.duration || !isFinite(e.duration) || e.duration < 300) {
            if (promptMode) hidePrompt();
            return;
        }

        var current = e.current || 0;
        var duration = e.duration;
        var remaining = duration - current;

        try {
            watchManualTrackChanges();
            trackSeeks(current);
        } catch (err) {}

        // 1. Окно пропуска заставки
        var win = getIntroWindow();
        if (duration >= 600 && current >= win.from && current <= win.to &&
            !ep.introSkipped && !ep.introDismissed && ep.seekFrom === null) {
            if (ep.introShownPos === null || current < ep.introShownPos) ep.introShownPos = current;
            if (current - ep.introShownPos > CONFIG.INTRO_AUTOHIDE) {
                ep.introDismissed = true; // повисела 30 с — убираем, чтобы не мозолила глаза
            } else {
                showPrompt('intro', 'Пропустить заставку (+' + getIntroStep() + ' с)', 'OK');
                return;
            }
        }

        // Предзагрузка следующей серии — не зависит от того, показана ли кнопка
        if (remaining > 0 && remaining <= getPreloadTime()) triggerTorrServerPreload();

        // 2. Окно следующей серии
        if (remaining > 0 && remaining <= getNextTime() && !ep.nextDismissed && hasNextEpisode()) {
            if (ep.nextShownPos === null || current < ep.nextShownPos) ep.nextShownPos = current;

            var auto = getAutoNext();
            if (auto > 0) {
                // Отсчёт идёт по времени воспроизведения: на паузе он тоже стоит
                var left = auto - (current - ep.nextShownPos);
                if (left <= 0) {
                    executeNextEpisode(true);
                    return;
                }
                showPrompt('next', 'Следующая серия через ' + Math.ceil(left), 'OK', 1 - left / auto);
            } else {
                showPrompt('next', 'Следующая серия', 'OK');
            }
            return;
        }
        ep.nextShownPos = null;

        if (promptMode) hidePrompt();
    }

    function onStart(data) {
        clearTimeout(ep.audioTimer);
        clearTimeout(ep.subsTimer);
        resetEpisode();
        hidePrompt();

        currentShowId = resolveShowId(data || (Lampa.Player.playdata && Lampa.Player.playdata()));

        try {
            rememberContinue(data);
        } catch (e) {}

        // Продолжение просмотра с середины — заставку не предлагаем и прыжок восстановления не «учим»
        var tl = data && data.timeline;
        if (tl && tl.time > CONFIG.RESUME_THRESHOLD) ep.introSkipped = true;
    }

    function onTracks(e, fromPanel) {
        if (!e || !e.tracks || !e.tracks.length) return;

        // При транскодировании TorrServer реальный список дорожек Lampa кладёт прямо в панель,
        // а событие 'tracks' приносит единственную дорожку HLS-потока — её игнорируем.
        if (fromPanel) {
            ep.tracksFromPanel = true;
        } else if (ep.tracksFromPanel) {
            return;
        }
        if (e.tracks === ep.tracks) return; // тот же список пришёл и событием, и через панель

        ep.tracks = e.tracks;
        ep.audioReady = false;
        clearTimeout(ep.audioTimer);
        ep.audioTimer = setTimeout(function () {
            if (ep.tracks !== e.tracks) return;
            pickBestAudio(e.tracks);
            ep.audioKey = descKey(describe(e.tracks, selectedOf(e.tracks, isAudioSelected)));
            ep.audioReady = true;
        }, CONFIG.TRACKS_DELAY);
    }

    function onSubs(e) {
        if (!e || !e.subs || !e.subs.length) return;
        ep.subs = e.subs;
        ep.subsReady = false;
        clearTimeout(ep.subsTimer);
        ep.subsTimer = setTimeout(function () {
            if (ep.subs !== e.subs) return;
            pickBestSubs(e.subs);
            var list = realSubs(e.subs);
            ep.subsKey = descKey(describe(list, selectedOf(list, isSubSelected)));
            ep.subsReady = true;
        }, CONFIG.TRACKS_DELAY);
    }

    function onDestroy() {
        watchManualTrackChanges(); // последний шанс сохранить ручной выбор перед выходом
        clearTimeout(ep.audioTimer);
        clearTimeout(ep.subsTimer);
        hidePrompt();
    }

    function hookPanelTracks() {
        var panel = Lampa.PlayerPanel;
        if (!panel || typeof panel.setTracks !== 'function' || panel.smartNextHooked) return;
        var original = panel.setTracks;
        panel.setTracks = function (tracks) {
            var result = original.apply(this, arguments);
            try {
                if (tracks && tracks.length) onTracks({ tracks: tracks }, true);
            } catch (e) {}
            return result;
        };
        panel.smartNextHooked = true;
    }

    function initPlugin() {
        if (!window.Lampa || !Lampa.Player || !Lampa.PlayerVideo) return;

        addSettings();
        hookPanelTracks();
        addContinueMenuItem();

        // window + capture: срабатывает раньше обработчика Lampa (он висит на window без capture)
        window.addEventListener('keydown', onKeyDown, true);

        Lampa.Player.listener.follow('start', onStart);
        Lampa.Player.listener.follow('destroy', onDestroy);

        Lampa.PlayerVideo.listener.follow('timeupdate', onTimeUpdate);
        Lampa.PlayerVideo.listener.follow('tracks', onTracks);
        Lampa.PlayerVideo.listener.follow('subs', onSubs);
    }

    if (window.appready) {
        initPlugin();
    } else {
        Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') initPlugin();
        });
    }
})();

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
        NEXT_SECONDS_LEFT: 90,      // За сколько секунд до конца предлагать следующую серию
        INTRO_MIN_TIME: 3,          // С какой секунды показывать «Пропустить заставку»
        INTRO_MAX_WINDOW: 210,      // Первые 3.5 минуты серии, где активен пропуск заставки
        DEFAULT_INTRO_SKIP: 85,     // Стандартный прыжок через заставку (сек)
        LEARN_MIN_JUMP: 25,         // Ручная перемотка вперёд в этом диапазоне считается пропуском заставки
        LEARN_MAX_JUMP: 140,
        RESUME_THRESHOLD: 30,       // Если серия продолжается с позиции дальше этой — заставку не предлагаем
        TRACKS_DELAY: 400,          // Задержка перед автовыбором дорожек (Tizen не любит переключение сразу)
        PRELOAD_DEFAULT: true,      // Предзагрузка следующей серии в TorrServer (меняется в настройках Lampa)
        PRELOAD_DEFAULT_TIME: 180   // За сколько секунд до конца начинать предзагрузку
    };

    var SETTING_PRELOAD = 'smart_next_preload';
    var SETTING_PRELOAD_TIME = 'smart_next_preload_time';

    var STORAGE_KEY = 'smart_next_prefs_v2';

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
            preloadTriggered: false,
            lastTime: 0,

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
        var step = parseInt(getShowPref(currentShowId).introStep, 10);
        return step > 0 ? step : CONFIG.DEFAULT_INTRO_SKIP;
    }

    /* ---------------- Определение сериала ---------------- */

    function resolveShowId(data) {
        var card = null;
        if (data) card = data.card || data.movie || null;

        if (!card) {
            try {
                var act = Lampa.Activity && Lampa.Activity.active && Lampa.Activity.active();
                if (act) card = act.card || act.movie || null;
            } catch (e) {}
        }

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

    function createOverlay() {
        if (overlayEl && document.body.contains(overlayEl)) return overlayEl;
        var el = document.createElement('div');
        el.id = 'lampa-smart-next-btn';
        el.style.cssText = [
            'position: fixed',
            'right: 48px',
            'bottom: 84px',
            'z-index: 99999',
            'background: rgba(18, 18, 22, 0.92)',
            'border: 2px solid #ffffff',
            'border-radius: 10px',
            'padding: 14px 22px',
            'color: #ffffff',
            'font-family: sans-serif',
            'font-size: 20px',
            'font-weight: 600',
            'box-shadow: 0 8px 24px rgba(0,0,0,0.65)',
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
        hint.style.cssText = 'opacity:0.65;font-size:16px;margin-left:12px;';
        el.appendChild(label);
        el.appendChild(hint);

        document.body.appendChild(el);
        overlayEl = el;
        return el;
    }

    function showPrompt(mode, labelText, keyHint) {
        var el = createOverlay();
        el.firstChild.textContent = labelText;
        el.lastChild.textContent = '[' + keyHint + ']';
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
        ep.introSkipped = true;
        hidePrompt();
        seekForward(getIntroStep());
    }

    function executeNextEpisode() {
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
        return norm(t.label) + ' ' + norm(t.title) + ' ' + norm(t.name);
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
            var lang = norm(t.language);
            var text = trackText(t);
            var isComment = text.indexOf('comment') !== -1 || text.indexOf('коммент') !== -1;
            var isEng = lang === 'en' || lang === 'eng' || text.indexOf('eng') !== -1 ||
                        text.indexOf('orig') !== -1 || text.indexOf('ориг') !== -1;

            if (isEng && !isComment) {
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
            var lang = norm(s.language);
            var text = trackText(s);

            var isForced = s.forced === true ||
                           text.indexOf('forced') !== -1 ||
                           text.indexOf('форс') !== -1 ||
                           text.indexOf('надпис') !== -1 ||
                           text.indexOf('sign') !== -1;

            var isRus = lang === 'ru' || lang === 'rus' || text.indexOf('rus') !== -1 || text.indexOf('рус') !== -1;
            var isEng = lang === 'en' || lang === 'eng' || text.indexOf('eng') !== -1 || text.indexOf('анг') !== -1;

            if (isRus && !isForced && !rusFull) rusFull = s;
            if (isEng && !isForced && !engFull) engFull = s;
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

    /* ---------------- Пульт ---------------- */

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
                ep.introDismissed = true;
                hidePrompt();
                handled = true;
            }
        } else if (promptMode === 'next') {
            if (code === KEY.OK) {
                executeNextEpisode();
                handled = true;
            } else if (isBack) {
                ep.nextDismissed = true;
                hidePrompt();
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

    function onTimeUpdate(e) {
        if (!e || !e.duration || !isFinite(e.duration) || e.duration < 300) return;

        var current = e.current || 0;
        var duration = e.duration;
        var remaining = duration - current;

        watchManualTrackChanges();

        // Обучение: пользователь в начале серии сам перемотал вперёд на 25–140 сек.
        // lastTime >= 2 отсекает первый скачок при старте/восстановлении позиции.
        if (!ep.introSkipped && current <= CONFIG.INTRO_MAX_WINDOW + 30 && ep.lastTime >= 2) {
            var jump = current - ep.lastTime;
            if (jump >= CONFIG.LEARN_MIN_JUMP && jump <= CONFIG.LEARN_MAX_JUMP) {
                saveShowPref(currentShowId, 'introStep', Math.round(jump));
                ep.introSkipped = true;
                if (promptMode === 'intro') hidePrompt();
            }
        }
        ep.lastTime = current;

        // 1. Окно пропуска заставки
        if (duration >= 600 && current >= CONFIG.INTRO_MIN_TIME && current <= CONFIG.INTRO_MAX_WINDOW &&
            !ep.introSkipped && !ep.introDismissed) {
            showPrompt('intro', 'Пропустить заставку (+' + getIntroStep() + ' с)', 'OK');
            return;
        }

        // Предзагрузка следующей серии — не зависит от того, показана ли кнопка
        if (remaining > 0 && remaining <= getPreloadTime()) triggerTorrServerPreload();

        // 2. Окно следующей серии
        if (remaining > 0 && remaining <= CONFIG.NEXT_SECONDS_LEFT && !ep.nextDismissed && hasNextEpisode()) {
            showPrompt('next', 'Следующая серия', 'OK');
            return;
        }

        if (promptMode) hidePrompt();
    }

    function onStart(data) {
        clearTimeout(ep.audioTimer);
        clearTimeout(ep.subsTimer);
        resetEpisode();
        hidePrompt();

        currentShowId = resolveShowId(data || (Lampa.Player.playdata && Lampa.Player.playdata()));

        // Продолжение просмотра с середины — заставку не предлагаем и прыжок восстановления не «учим»
        var tl = data && data.timeline;
        if (tl && tl.time > CONFIG.RESUME_THRESHOLD) ep.introSkipped = true;
    }

    function onTracks(e) {
        if (!e || !e.tracks || !e.tracks.length) return;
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

    function initPlugin() {
        if (!window.Lampa || !Lampa.Player || !Lampa.PlayerVideo) return;

        addSettings();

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

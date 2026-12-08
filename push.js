/* TAUFIK — Web Push для клиентов: статусы заказов и броней приходят уведомлением на телефон/компьютер.
   Дополнительный канал (основной для персонала — Telegram). Ключ VAPID ниже публичный, секретный хранится в Supabase.
   iPhone/iPad: push работает только в приложении с экрана «Домой» (iOS 16.4+), поэтому в Safari показываем подсказку.
   API: TP.mount(el, {order, booking}) — кнопка «Уведомлять о статусе» в элементе; TP.link({order, booking}) — тихо
   привязать новый заказ/бронь к уже включённой подписке; TP.enable(), TP.disable(), TP.state(). */
(function () {
  "use strict";
  var VAPID = "BEm-w0UqvD9R4IGJA14wqNA7ueMavPMCHQQ3DOd0TPE56XiFdu8hm1voNwwazLjsDrRs8c-KXajtRJw35dpcdOQ";
  var CFG = window.TAUFIK_CONFIG || {};
  var ua = navigator.userAgent || "";
  var iOS = /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  var supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  var reg = null;

  function swReady() {
    if (!("serviceWorker" in navigator)) return Promise.reject(new Error("no_sw"));
    if (reg) return Promise.resolve(reg);
    return navigator.serviceWorker.register("sw.js", { scope: "./" }).then(function () { return navigator.serviceWorker.ready; })
      .then(function (r) { reg = r; return r; });
  }
  function key() {
    var s = VAPID.replace(/-/g, "+").replace(/_/g, "/"); s += "===".slice((s.length + 3) % 4);
    var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a;
  }
  function headers() {
    var h = { "Content-Type": "application/json", apikey: CFG.SUPABASE_KEY, Authorization: "Bearer " + CFG.SUPABASE_KEY };
    try { if (window.TA && TA.auth) Object.assign(h, TA.auth()); } catch (e) {}
    return h;
  }
  function save(sub, ref) {
    var j = sub.toJSON ? sub.toJSON() : sub;
    return fetch(CFG.SUPABASE_URL + "/rest/v1/rpc/push_subscribe", { method: "POST", headers: headers(), body: JSON.stringify({
      p_endpoint: j.endpoint, p_p256dh: j.keys && j.keys.p256dh, p_auth: j.keys && j.keys.auth,
      p_order_token: (ref && ref.order) || null, p_booking_token: (ref && ref.booking) || null, p_ua: ua.slice(0, 200) }) })
      .then(function (r) { return r.json(); }).then(function (d) { if (!d || !d.ok) throw new Error((d && (d.error || d.message)) || "save"); return d; });
  }
  // Состояние: unsupported | ios-install | denied | on | off
  function state() {
    if (!supported) return Promise.resolve(iOS && !standalone ? "ios-install" : "unsupported");
    if (Notification.permission === "denied") return Promise.resolve("denied");
    return swReady().then(function (r) { return r.pushManager.getSubscription(); })
      .then(function (s) { return s && Notification.permission === "granted" ? "on" : "off"; }).catch(function () { return "unsupported"; });
  }
  // Вызывать только по нажатию пользователя (Safari требует жест для запроса разрешения).
  function enable(ref) {
    if (!supported) return Promise.reject(new Error(iOS && !standalone ? "ios-install" : "unsupported"));
    return Notification.requestPermission().then(function (p) {
      if (p !== "granted") throw new Error(p === "denied" ? "denied" : "dismissed");
      return swReady();
    }).then(function (r) {
      return r.pushManager.getSubscription().then(function (s) { return s || r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key() }); });
    }).then(function (s) { return save(s, ref); });
  }
  function disable() {
    return swReady().then(function (r) { return r.pushManager.getSubscription(); }).then(function (s) {
      if (!s) return;
      var ep = s.endpoint;
      return s.unsubscribe().then(function () {
        return fetch(CFG.SUPABASE_URL + "/rest/v1/rpc/push_unsubscribe", { method: "POST", headers: headers(), body: JSON.stringify({ p_endpoint: ep }) });
      });
    });
  }
  // Выход из аккаунта: отвязать устройство от аккаунта (до signOut, пока токен действителен).
  function detach() {
    if (!supported) return Promise.resolve();
    return swReady().then(function (r) { return r.pushManager.getSubscription(); }).then(function (s) {
      if (!s) return;
      return fetch(CFG.SUPABASE_URL + "/rest/v1/rpc/push_detach", { method: "POST", headers: headers(), body: JSON.stringify({ p_endpoint: s.endpoint }) });
    }).catch(function () {});
  }
  // Подписка уже есть → привязать к ней новый заказ/бронь или аккаунт без лишних вопросов.
  function link(ref) {
    if (!supported || Notification.permission !== "granted") return Promise.resolve(false);
    return swReady().then(function (r) { return r.pushManager.getSubscription(); })
      .then(function (s) { return s ? save(s, ref).then(function () { return true; }) : false; }).catch(function () { return false; });
  }

  var CSS = ".tp{margin-top:14px;padding:14px 16px;border-radius:16px;border:1px solid #ffffff1a;background:#ffffff08;font:500 14px/1.45 Manrope,system-ui,sans-serif;color:inherit}" +
    ".tp b{display:block;font-weight:800;font-size:15px;margin-bottom:2px}.tp p{margin:0;opacity:.75}" +
    ".tp button{margin-top:10px;width:100%;min-height:46px;border:0;border-radius:12px;background:#f2792a;color:#14110f;font:800 15px Manrope,system-ui,sans-serif;cursor:pointer}" +
    ".tp button.alt{background:#ffffff12;color:inherit}.tp button[disabled]{opacity:.55;cursor:default}.tp .er{color:#ff8a7e;margin-top:8px}";
  function css() { if (document.getElementById("tp-css")) return; var s = document.createElement("style"); s.id = "tp-css"; s.textContent = CSS; document.head.appendChild(s); }
  var MSG = {
    "ios-install": ["Уведомления на iPhone", "Нажмите «Поделиться» → «На экран „Домой“», откройте TAUFIK с экрана «Домой» и включите уведомления здесь."],
    unsupported: ["Уведомления недоступны", "Этот браузер не поддерживает push-уведомления. Статус всегда виден на этой странице."],
    denied: ["Уведомления запрещены", "Разрешите уведомления для сайта в настройках браузера, затем обновите страницу."],
    on: ["Уведомления включены", "Сообщим, когда статус изменится."],
    off: ["Узнавайте о статусе сразу", "Пришлём уведомление, когда ресторан примет заказ, начнёт готовить и передаст курьеру."],
  };
  function mount(el, ref) {
    if (!el) return;
    css(); ref = ref || {};
    var off = ref.booking ? "Пришлём уведомление, когда ресторан подтвердит бронь." : MSG.off[1];
    function draw(st, err) {
      var m = MSG[st] || MSG.unsupported;
      el.innerHTML = '<div class="tp" data-tp="' + st + '"><b>🔔 ' + m[0] + "</b><p>" + (st === "off" ? off : m[1]) + "</p>" +
        (st === "off" ? '<button type="button" data-tpa="on">Включить уведомления</button>' : st === "on" ? '<button type="button" class="alt" data-tpa="off">Отключить</button>' : "") +
        (err ? '<p class="er">' + err + "</p>" : "") + "</div>";
    }
    el.onclick = function (e) {
      var b = e.target.closest("[data-tpa]"); if (!b) return;
      b.disabled = true;
      if (b.dataset.tpa === "on") enable(ref).then(function () { draw("on"); }).catch(function (x) {
        var c = x && x.message; draw(c === "denied" ? "denied" : c === "ios-install" ? "ios-install" : "off", c === "dismissed" ? "Разрешение не выдано." : c === "denied" ? "" : "Не удалось включить. Попробуйте ещё раз.");
      });
      else disable().then(function () { draw("off"); }).catch(function () { draw("on", "Не удалось отключить."); });
    };
    state().then(function (st) { draw(st); if (st === "on") link(ref); });
  }

  window.TP = { mount: mount, enable: enable, disable: disable, state: state, link: link, detach: detach, supported: supported, iOS: iOS, standalone: standalone };
  // Регистрируем service worker заранее (без запроса разрешения), чтобы клики по уведомлениям открывали сайт.
  if ("serviceWorker" in navigator) window.addEventListener("load", function () { swReady().catch(function () {}); });
})();

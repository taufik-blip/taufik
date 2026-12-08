/* TAUFIK — вход по SMS (Supabase Auth, Phone OTP) и личный кабинет клиента.
   Только publishable-ключ из config.js; секретных ключей здесь нет. Все данные клиента читаются
   через функции my_* в базе (RLS + security definer), заказы и брони создают серверные функции.
   Сайт обращается к модулю через window.TA: auth() — заголовок с токеном, gate(cb) — обязательный вход,
   fill() — подстановка имени/телефона/адреса в корзину, addrPick() — выбор сохранённого адреса. */
(function () {
  "use strict";
  var C = window.TAUFIK_CONFIG || {};
  var noop = function () {};
  if (!window.supabase || !C.SUPABASE_URL || !C.SUPABASE_KEY) {
    window.TA = { auth: function () { return {}; }, me: function () { return null; }, required: function () { return false; },
      gate: function () { return true; }, fill: noop, addrPick: function () { return ""; }, open: noop, login: noop };
    return;
  }
  var sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "taufik-customer", detectSessionInUrl: false },
  });
  var TZ = "Asia/Almaty";
  var S = { sess: null, acc: null, req: false, phoneOn: null, set: {}, addr: null, zones: null, ch: null, ready: false };
  var A = { step: "phone", ph: "", until: 0, tries: 0, cb: null, must: false, busy: 0, np: "" };
  var V = { open: false, mode: "auth", tab: "home", det: null, list: null, more: false, form: null };

  /* ---------- утилиты ---------- */
  var E = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; }); };
  var money = function (n) { return Math.round(+n || 0).toLocaleString("ru-RU") + " ₸"; };
  var dt = function (s) { try { return new Date(s).toLocaleString("ru-RU", { timeZone: TZ, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } };
  var dd = function (s) { try { return new Date(s).toLocaleDateString("ru-RU", { timeZone: TZ, day: "numeric", month: "long", year: "numeric" }); } catch (e) { return ""; } };
  var bdate = function (d) { try { return new Date(d + "T00:00:00").toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "long" }); } catch (e) { return d; } };
  function norm(v) { var d = String(v || "").replace(/\D/g, ""); if (d.length == 11 && d[0] == "8") d = "7" + d.slice(1); if (d.length == 10 && d[0] == "7") d = "7" + d; return d; }
  var valid = function (d) { return /^7\d{10}$/.test(d); };
  function fmt(v) { var d = norm(v); return valid(d) ? "+7 " + d.slice(1, 4) + " " + d.slice(4, 7) + " " + d.slice(7, 9) + " " + d.slice(9) : (d ? "+" + d : ""); }
  var plural = function (n, a, b, c) { var x = n % 10, y = n % 100; return x == 1 && y != 11 ? a : x >= 2 && x <= 4 && (y < 12 || y > 14) ? b : c; };
  var tok = function () { return S.sess && S.sess.access_token; };
  var hasProfile = function () { return !!(S.acc && S.acc.profile); };
  function aerr(e) {
    var m = String((e && (e.message || e.msg || e.error_description)) || e || "").toLowerCase(), c = e && (e.status || e.code);
    if (c == 429 || /rate limit|too many|security purposes|only request this/.test(m)) return "Слишком много попыток. Подождите минуту и попробуйте снова.";
    if (/provider|phone.*(disabled|not enabled)|unsupported phone|sms.*(disabled|not configured)|hook/.test(m)) return "Вход по SMS временно недоступен. Оформите заказ через WhatsApp или позвоните нам.";
    if (/invalid phone|phone number/.test(m)) return "Проверьте номер телефона.";
    if (/expired or is invalid|otp_expired/.test(m + " " + (e && e.code))) return "Неверный код или срок его действия истёк. Проверьте SMS или запросите новый код.";
    if (/expired/.test(m)) return "Срок действия кода истёк. Запросите новый код.";
    if (/already.*(registered|exists|used)/.test(m)) return "Этот номер уже привязан к другому аккаунту.";
    if (/invalid|token|otp/.test(m)) return "Неверный код. Проверьте SMS и попробуйте ещё раз.";
    if (/fetch|network|failed to/.test(m)) return "Нет связи с сервером. Проверьте интернет.";
    return "Не получилось. Попробуйте ещё раз.";
  }
  var tt;
  function toast(t) {
    var b = document.querySelector(".ta-toast");
    if (!b) { b = document.createElement("div"); b.className = "ta-toast"; b.setAttribute("role", "status"); document.body.appendChild(b); }
    b.textContent = t; b.classList.add("on"); clearTimeout(tt); tt = setTimeout(function () { b.classList.remove("on"); }, 3200);
  }
  function rest(q) { return fetch(C.SUPABASE_URL + q, { headers: { apikey: C.SUPABASE_KEY }, cache: "no-store" }).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); }); }

  /* ---------- статусы ---------- */
  var OST = { new: "Оформлен", confirmed: "Принят", cooking: "Готовится", ready: "Ожидает выдачи", courier_assigned: "Ожидает курьера",
    picked_up: "Курьер забрал", delivering: "Доставляется", delivered: "Доставлен", completed: "Завершён", cancelled: "Отменён" };
  var ost = function (o) { return o.status == "ready" && o.fulfillment == "delivery" ? "Ожидает курьера" : OST[o.status] || o.status; };
  var ocl = function (s) { return s == "cancelled" ? "r" : s == "completed" || s == "delivered" ? "g" : ""; };
  var OPS = { unpaid: "ожидает оплаты", check: "оплата проверяется", paid: "оплачен", rejected: "оплата не поступила", refunded: "возврат" };
  var BST = { new: "Ожидает подтверждения", confirmed: "Подтверждена", declined: "Отклонена", cancelled: "Отменена" };
  var bcl = function (s) { return s == "confirmed" ? "g" : s == "declined" || s == "cancelled" ? "r" : ""; };
  var BPS = { not_required: "без предоплаты", awaiting_payment: "ожидает оплаты", payment_processing: "оплата проверяется", paid: "предоплата получена",
    payment_failed: "оплата не прошла", payment_expired: "срок оплаты истёк", refund_pending: "ожидает возврата", refunded: "возврат выполнен" };
  var STEPS = {
    delivery: [["Оформлен", ["new"]], ["Принят", ["confirmed"]], ["Готовится", ["cooking"]], ["Ожидает курьера", ["ready", "courier_assigned"]],
      ["Курьер забрал", ["picked_up"]], ["Доставляется", ["delivering"]], ["Завершён", ["delivered", "completed"]]],
    pickup: [["Оформлен", ["new"]], ["Принят", ["confirmed"]], ["Готовится", ["cooking"]], ["Ожидает выдачи", ["ready"]], ["Завершён", ["completed", "delivered"]]],
  };

  /* ---------- фото и меню сайта ---------- */
  var key = function (n) { return String(n).replace(/;/g, ",").replace(/\|/g, "/"); };
  function photo(n) { var k = key(n), CP = window.__CP || {}, PH = window.__PH || {}; return CP[k] || PH[k] || ""; }
  function menuPrices() {
    var m = {};
    try { (window.__MENU || []).forEach(function (k) { String(k[1]).split(";").forEach(function (r) { var x = r.split("|"); if (x[0] && x[1] !== "" && x[1] != null && !isNaN(+x[1])) m[x[0]] = +x[1]; }); }); } catch (e) {}
    if (!Object.keys(m).length) { try { /* встроенное меню, если база не ответила */ K.forEach(function (c) { (c.it || []).forEach(function (it) { if (it.p) m[it.n] = +it.p; }); }); } catch (e) {} }
    return m;
  }

  /* ---------- DOM ---------- */
  var el = document.createElement("div");
  el.className = "ta"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Аккаунт TAUFIK");
  el.innerHTML = '<div class="ta-hd"><span class="ta-lg">TAUFIK</span><button class="ta-x" data-a="x" aria-label="Закрыть">×</button></div>'
    + '<nav class="ta-tabs" hidden></nav><div class="ta-bd"><div class="ta-w"></div></div>';
  document.body.appendChild(el);
  var W = el.querySelector(".ta-w"), TB = el.querySelector(".ta-tabs"), BD = el.querySelector(".ta-bd"), X = el.querySelector(".ta-x");
  var nb = document.createElement("button"); nb.id = "n3"; nb.type = "button"; nb.textContent = "Войти";
  var nv = document.querySelector(".tb .nv"); if (nv) nv.appendChild(nb);
  nb.onclick = function () { open(); };
  function navLabel() { nb.innerHTML = S.sess && hasProfile() ? "Аккаунт" : "Войти"; }

  function show() { if (!V.open) { V.open = true; el.classList.add("on"); document.documentElement.style.overflow = "hidden"; } }
  function close(force) {
    if (!force && A.must && V.mode == "auth" && S.phoneOn !== false) return;
    V.open = false; el.classList.remove("on"); document.documentElement.style.overflow = "";
  }
  function top() { BD.scrollTop = 0; }

  /* ---------- вход ---------- */
  function login(cb, must) {
    A.cb = cb || null; A.must = !!must; V.mode = "auth";
    if (S.sess && !hasProfile()) A.step = "name"; else if (A.step != "code") A.step = "phone";
    render(); show();
  }
  function authView() {
    var off = S.phoneOn === false, h = "";
    X.style.visibility = A.must && !off ? "hidden" : "visible";
    if (A.step == "phone") {
      h = '<p class="ta-ey">Вход и регистрация</p><h1 class="ta-h">Войдите <em>по номеру телефона</em></h1>'
        + '<p class="ta-p">Пришлём SMS с кодом. Пароль не нужен: если вы у нас впервые, аккаунт создастся автоматически.'
        + (A.must ? " Вход нужен, чтобы оформлять заказы и брони и видеть их статус." : "") + "</p>"
        + (off ? '<div class="ta-nt">Вход по SMS временно недоступен. Оформить заказ можно через WhatsApp или по телефону ресторана.</div>' : "")
        + '<label class="ta-f"><span>Телефон</span><input class="ta-in" id="ta-ph" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 700 123 45 67" value="' + E(A.ph ? fmt(A.ph) : "") + '"' + (off ? " disabled" : "") + "></label>"
        + '<div class="ta-er" id="ta-er" role="alert"></div>'
        + '<button class="ta-go" data-a="send"' + (off ? " disabled" : "") + ">Получить код</button>"
        + '<p class="ta-sm" style="margin-top:14px">Нажимая «Получить код», вы соглашаетесь на обработку номера телефона для входа и связи по заказам.</p>';
    } else if (A.step == "code") {
      h = '<p class="ta-ey">Подтверждение</p><h1 class="ta-h">Введите <em>код из SMS</em></h1>'
        + '<p class="ta-p">Код отправлен на ' + E(fmt(A.ph)) + ".</p>"
        + '<label class="ta-f"><span>Код</span><input class="ta-in ta-otp" id="ta-otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="••••••"' + (A.tries >= 5 ? " disabled" : "") + "></label>"
        + '<div class="ta-er" id="ta-er" role="alert">' + (A.tries >= 5 ? "Слишком много неверных попыток. Запросите новый код." : "") + "</div>"
        + '<button class="ta-go" data-a="verify"' + (A.tries >= 5 ? " disabled" : "") + ">Войти</button>"
        + '<div class="ta-row" style="justify-content:space-between"><button class="ta-lk" data-a="resend" id="ta-rs"></button><button class="ta-lk" data-a="chg" style="text-align:right">Изменить номер</button></div>';
    } else if (A.step == "name") {
      h = '<p class="ta-ey">Почти готово</p><h1 class="ta-h">Как вас <em>зовут?</em></h1>'
        + '<p class="ta-p">Имя и фамилия нужны ресторану для заказов и броней. Номер ' + E(fmt(S.acc && S.acc.phone || (S.sess && S.sess.user && S.sess.user.phone) || "")) + " подтверждён.</p>"
        + '<label class="ta-f"><span>Имя</span><input class="ta-in" id="ta-fn" autocomplete="given-name" maxlength="60"></label>'
        + '<label class="ta-f"><span>Фамилия</span><input class="ta-in" id="ta-ln" autocomplete="family-name" maxlength="60"></label>'
        + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="name">Сохранить</button>'
        + '<button class="ta-lk" data-a="out">Выйти</button>';
    } else if (A.step == "link") {
      var lg = (S.acc && S.acc.legacy) || {};
      h = '<p class="ta-ey">История</p><h1 class="ta-h">Мы нашли <em>ваши прежние заказы</em></h1>'
        + '<p class="ta-p">На подтверждённый номер ' + E(fmt(S.acc.profile.phone)) + " раньше оформлялись "
        + [lg.orders ? lg.orders + " " + plural(lg.orders, "заказ", "заказа", "заказов") : "", lg.bookings ? lg.bookings + " " + plural(lg.bookings, "бронь", "брони", "броней") : ""].filter(Boolean).join(" и ")
        + ". Добавить их в ваш аккаунт?</p>"
        + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="link">Добавить в историю</button>'
        + '<button class="ta-go alt" style="margin-top:10px" data-a="skip">Не сейчас</button>';
    }
    TB.hidden = true; W.innerHTML = h; top(); timer();
    var f = W.querySelector("#ta-ph,#ta-otp,#ta-fn");
    if (f && !("ontouchstart" in window)) setTimeout(function () { try { f.focus(); } catch (e) {} }, 80);
  }
  var tmr;
  function timer() {
    clearInterval(tmr);
    var b = W.querySelector("#ta-rs"); if (!b) return;
    var t = function () {
      var s = Math.ceil((A.until - Date.now()) / 1000);
      if (s > 0) { b.disabled = true; b.textContent = "Отправить снова через " + s + " с"; } else { b.disabled = false; b.textContent = "Отправить код снова"; clearInterval(tmr); }
    };
    t(); tmr = setInterval(t, 1000);
  }
  function err(t, ok) { var e = W.querySelector("#ta-er"); if (e) { e.textContent = t || ""; e.classList.toggle("ta-ok", !!ok); } }
  function busy(b, on, txt) { if (!b) return; if (on) { b.dataset.t = b.textContent; b.disabled = true; b.textContent = txt || "Подождите…"; } else { b.disabled = false; if (b.dataset.t) b.textContent = b.dataset.t; } }

  function sendCode(b) {
    var i = W.querySelector("#ta-ph"), d = norm(i ? i.value : A.ph);
    if (!valid(d)) { if (i) i.classList.add("er"); return err("Введите номер полностью: +7 и 10 цифр."); }
    if (Date.now() < A.until && d == A.ph) { A.step = "code"; return render(); }
    A.ph = d; busy(b, true, "Отправляем…"); err("");
    sb.auth.signInWithOtp({ phone: "+" + d }).then(function (r) {
      busy(b, false);
      if (r.error) return err(aerr(r.error));
      A.step = "code"; A.tries = 0; A.until = Date.now() + 60000; render();
    }, function (e) { busy(b, false); err(aerr(e)); });
  }
  function resend(b) {
    if (Date.now() < A.until) return;
    busy(b, true, "Отправляем…");
    sb.auth.signInWithOtp({ phone: "+" + A.ph }).then(function (r) {
      if (r.error) { busy(b, false); return err(aerr(r.error)); }
      A.tries = 0; A.until = Date.now() + 60000; render(); err("Новый код отправлен.", true);
    }, function (e) { busy(b, false); err(aerr(e)); });
  }
  function verify(b) {
    var i = W.querySelector("#ta-otp"), c = (i ? i.value : "").replace(/\D/g, "");
    if (c.length != 6) { if (i) i.classList.add("er"); return err("Введите 6 цифр из SMS."); }
    if (A.busy || A.tries >= 5) return;
    A.busy = 1; busy(b, true, "Проверяем…"); err("");
    sb.auth.verifyOtp({ phone: "+" + A.ph, token: c, type: "sms" }).then(function (r) {
      A.busy = 0;
      if (r.error) {
        busy(b, false); A.tries++;
        if (i) { i.value = ""; i.classList.add("er"); }
        if (A.tries >= 5) return render();
        return err(aerr(r.error) + (A.tries >= 3 ? " Осталось попыток: " + (5 - A.tries) + "." : ""));
      }
      S.sess = r.data.session; A.step = "phone"; A.tries = 0; A.until = 0;
      afterLogin();
    }, function (e) { A.busy = 0; busy(b, false); err(aerr(e)); });
  }
  function afterLogin() {
    W.innerHTML = '<div class="ta-ld"></div>';
    loadAcc().then(function () {
      if (!hasProfile()) { A.step = "name"; return render(); }
      var lg = S.acc.legacy || {};
      if ((lg.orders || lg.bookings) && !skipped()) { A.step = "link"; return render(); }
      done();
    }, function () { W.innerHTML = '<div class="ta-em">Не удалось загрузить аккаунт. <button class="ta-lk" data-a="retry">Повторить</button></div>'; });
  }
  function saveName(b) {
    var f = W.querySelector("#ta-fn"), l = W.querySelector("#ta-ln"), fv = (f.value || "").trim(), lv = (l.value || "").trim(), bad = /[<>{}\\]/;
    f.classList.toggle("er", !fv || bad.test(fv)); l.classList.toggle("er", !lv || bad.test(lv));
    if (!fv || !lv) return err("Укажите имя и фамилию.");
    if (bad.test(fv + lv)) return err("Уберите из имени спецсимволы.");
    busy(b, true, "Сохраняем…");
    sb.rpc("customer_save_profile", { p_first: fv, p_last: lv }).then(function (r) {
      busy(b, false);
      if (r.error || !r.data || !r.data.ok) return err(r.data && r.data.error == "name" ? "Проверьте имя и фамилию." : r.data && r.data.error == "phone" ? "Номер не подтверждён. Войдите заново." : "Не удалось сохранить. Попробуйте ещё раз.");
      afterLogin();
    }, function () { busy(b, false); err("Нет связи с сервером."); });
  }
  var skipKey = function () { return "taufik_link_skip_" + (S.sess && S.sess.user ? S.sess.user.id : ""); };
  function skipped() { try { return localStorage.getItem(skipKey()) == "1"; } catch (e) { return false; } }
  function link(b) {
    busy(b, true, "Добавляем…");
    sb.rpc("customer_link_legacy").then(function (r) {
      busy(b, false);
      if (r.error || !r.data || !r.data.ok) return err("Не удалось добавить. Попробуйте позже.");
      toast("Добавлено: заказов " + r.data.orders + ", броней " + r.data.bookings);
      loadAcc().then(done, done);
    }, function () { busy(b, false); err("Нет связи с сервером."); });
  }
  function done() {
    navLabel(); fill();
    var cb = A.cb, must = A.must; A.cb = null; A.must = false; A.step = "phone";
    if (cb) { close(true); try { cb(); } catch (e) {} return; }
    if (must && V.mode == "auth") { close(true); toast("Добро пожаловать, " + S.acc.profile.first_name + "!"); return; }
    V.mode = "acc"; V.tab = "home"; V.det = null; render();
  }
  function logout() {
    if (S.ch) { try { sb.removeChannel(S.ch); } catch (e) {} S.ch = null; }
    sb.auth.signOut().catch(noop).then(function () {
      S.sess = null; S.acc = null; S.addr = null; navLabel(); A.step = "phone"; A.ph = "";
      if (S.req && S.phoneOn) { login(null, true); } else { close(true); toast("Вы вышли из аккаунта"); }
    });
  }

  /* ---------- данные аккаунта ---------- */
  function loadAcc() {
    return sb.rpc("my_account").then(function (r) {
      if (r.error) return Promise.reject(r.error);
      S.acc = r.data && r.data.ok ? r.data : null; navLabel(); live(); return S.acc;
    });
  }
  function loadAddr() {
    return sb.from("customer_addresses").select("id,label,address,details,zone_id,is_default").order("is_default", { ascending: false }).order("created_at")
      .then(function (r) { if (r.error) return Promise.reject(r.error); S.addr = r.data || []; return S.addr; });
  }
  function loadZones() {
    if (S.zones) return Promise.resolve(S.zones);
    return rest("/rest/v1/delivery_zones?select=id,name,fee,min_order&is_active=eq.true&order=sort_order").then(function (a) { S.zones = a || []; return S.zones; }, function () { S.zones = []; return S.zones; });
  }
  /* живые статусы: строки customer_feed меняются триггером при каждом изменении заказа или брони */
  function live() {
    if (S.ch || !S.sess || !S.sess.user) return;
    S.ch = sb.channel("feed-" + S.sess.user.id).on("postgres_changes",
      { event: "*", schema: "public", table: "customer_feed", filter: "user_id=eq." + S.sess.user.id },
      function (p) {
        var n = p.new || {}, o = p.old || {};
        if (n.kind == "order" && n.status && o.status && n.status != o.status) toast("Статус заказа: " + (OST[n.status] || n.status));
        if (n.kind == "booking" && n.status && o.status && n.status != o.status) toast("Бронь: " + (BST[n.status] || n.status));
        sb.rpc("my_account").then(function (r) { if (r.data && r.data.ok) S.acc = r.data; refresh(n.kind, n.ref_id); });
      }).subscribe();
  }
  function refresh(kind, id) {
    if (!V.open || V.mode != "acc") return;
    if (V.det && V.det.id == id) return V.det.kind == "order" ? openOrder(id, true) : openBooking(id, true);
    if (!V.det && (V.tab == "home" || (V.tab == "orders" && kind == "order") || (V.tab == "bookings" && kind == "booking"))) { V.list = null; render(true); }
  }

  /* ---------- кабинет ---------- */
  var TABS = [["home", "Главная"], ["orders", "Мои заказы"], ["bookings", "Мои брони"], ["addr", "Мои адреса"], ["prof", "Личные данные"]];
  function open(tab) {
    if (!S.ready) { V.pend = tab || "home"; return; }
    if (!S.sess) return login(null, S.req);
    if (!hasProfile()) return login(null, S.req);
    V.mode = "acc"; V.tab = tab || V.tab || "home"; V.det = null; V.list = null; render(); show();
  }
  function render(keep) {
    if (V.mode == "auth") return authView();
    X.style.visibility = "visible";
    TB.hidden = false;
    TB.innerHTML = TABS.map(function (t) { return '<button type="button" data-tab="' + t[0] + '" class="' + (V.tab == t[0] && !V.det ? "on" : "") + '">' + t[1] + "</button>"; }).join("");
    if (!keep) top();
    var on = TB.querySelector(".on"); if (on) TB.scrollLeft = Math.max(0, on.offsetLeft - 14);
    if (V.det) return V.det.kind == "order" ? orderView() : bookingView();
    ({ home: homeView, orders: ordersView, bookings: bookingsView, addr: addrView, prof: profView })[V.tab]();
  }
  function orderCard(o) {
    var it = (o.items || []).map(function (i) { return i.name + (i.qty > 1 ? " × " + i.qty : ""); }).join(", ");
    return '<button type="button" class="ta-cd" data-oid="' + E(o.id) + '"><div class="ta-ct"><b>Заказ №' + E(o.number) + "</b><i>" + money(o.total) + "</i></div>"
      + '<p class="ta-cs">' + E(dt(o.created_at)) + " · " + (o.fulfillment == "delivery" ? "Доставка" : "Самовывоз") + "</p>"
      + '<p class="ta-cs">' + E(it) + "</p>"
      + '<span class="ta-chip ' + ocl(o.status) + '">' + E(ost(o)) + "</span></button>";
  }
  function bookingCard(b) {
    return '<button type="button" class="ta-cd" data-bid="' + E(b.id) + '"><div class="ta-ct"><b>Бронь ' + E(b.code) + "</b><i>" + E(b.booking_time) + "</i></div>"
      + '<p class="ta-cs">' + E(bdate(b.booking_date)) + " · " + b.guests + " " + plural(b.guests, "гость", "гостя", "гостей") + "</p>"
      + '<span class="ta-chip ' + bcl(b.status) + '">' + E(BST[b.status] || b.status) + "</span>"
      + (b.payment_status && b.payment_status != "not_required" ? '<span class="ta-chip n">' + E(BPS[b.payment_status] || b.payment_status) + "</span>" : "") + "</button>";
  }
  function homeView() {
    var a = S.acc, p = a.profile, lg = a.legacy || {};
    W.innerHTML = '<p class="ta-ey">Мой аккаунт</p><h1 class="ta-h">Здравствуйте, <em>' + E(p.first_name) + "</em></h1>"
      + '<div class="ta-st"><div><b>' + (a.orders || 0) + "</b><span>" + plural(a.orders || 0, "заказ", "заказа", "заказов") + "</span></div>"
      + "<div><b>" + (a.bookings || 0) + "</b><span>" + plural(a.bookings || 0, "бронирование", "бронирования", "бронирований") + "</span></div></div>"
      + (lg.orders || lg.bookings ? '<div class="ta-nt">На ваш номер есть ' + [lg.orders ? lg.orders + " " + plural(lg.orders, "заказ", "заказа", "заказов") : "", lg.bookings ? lg.bookings + " " + plural(lg.bookings, "бронь", "брони", "броней") : ""].filter(Boolean).join(" и ")
        + ' до регистрации. <button class="ta-lk" style="margin:6px 0 0" data-a="link2">Добавить в историю</button></div>' : "")
      + '<h2 class="ta-h2">Последний заказ</h2>'
      + (a.last_order ? orderCard(a.last_order) : '<div class="ta-em">Заказов пока нет</div>')
      + '<button class="ta-go" data-tab="orders" style="margin-top:8px">История заказов</button>'
      + '<div class="ta-row" style="margin-top:10px"><button class="ta-go alt" data-a="menu">Меню</button><button class="ta-go alt" data-a="book">Забронировать</button></div>';
  }
  function ordersView() {
    if (!V.list) {
      W.innerHTML = '<p class="ta-ey">Мои заказы</p><h1 class="ta-h">История <em>заказов</em></h1><div class="ta-ld"></div>';
      return sb.rpc("my_orders", { p_limit: 20, p_offset: 0 }).then(function (r) {
        if (V.tab != "orders" || V.det) return;
        if (r.error) { W.querySelector(".ta-ld").outerHTML = '<div class="ta-em">Не удалось загрузить заказы. <button class="ta-lk" data-tab="orders">Повторить</button></div>'; return; }
        V.list = r.data || []; V.more = V.list.length == 20; ordersView();
      });
    }
    W.innerHTML = '<p class="ta-ey">Мои заказы</p><h1 class="ta-h">История <em>заказов</em></h1>'
      + (V.list.length ? V.list.map(orderCard).join("") : '<div class="ta-em">Заказов пока нет. <button class="ta-lk" data-a="menu">Открыть меню</button></div>')
      + (V.more ? '<button class="ta-go alt" data-a="more">Показать ещё</button>' : "");
  }
  function more(b) {
    busy(b, true, "Загружаем…");
    sb.rpc("my_orders", { p_limit: 20, p_offset: V.list.length }).then(function (r) {
      if (r.error) return busy(b, false);
      V.list = V.list.concat(r.data || []); V.more = (r.data || []).length == 20; render(true);
    });
  }
  function openOrder(id, keep) {
    V.det = { kind: "order", id: id, d: keep && V.det && V.det.d };
    if (!keep) { render(); W.innerHTML = '<div class="ta-ld"></div>'; }
    sb.rpc("my_order", { p_id: id }).then(function (r) {
      if (!V.det || V.det.id != id) return;
      if (r.error || !r.data) { W.innerHTML = '<button class="ta-bk" data-a="back">← Назад</button><div class="ta-em">Заказ не найден.</div>'; return; }
      V.det.d = r.data; render(keep);
    });
  }
  function timeline(o, hist) {
    if (o.status == "cancelled") return '<div class="ta-nt">Заказ отменён' + (o.rejected_reason ? ": " + E(o.rejected_reason) : ".") + "</div>";
    var st = STEPS[o.fulfillment == "delivery" ? "delivery" : "pickup"], cur = -1;
    st.forEach(function (s, i) { if (s[1].indexOf(o.status) >= 0) cur = i; });
    var at = function (s, i) {
      if (i == 0) return o.created_at;
      var t = null; (hist || []).forEach(function (h) { if (s[1].indexOf(h.to) >= 0) t = h.at; }); return t;
    };
    return '<ol class="ta-tl">' + st.map(function (s, i) {
      var t = i <= cur ? at(s, i) : null, fin = i == st.length - 1;
      return '<li class="' + (i <= cur ? "dn" : "") + (i == cur && !fin ? " cu" : "") + '">' + E(i == 3 && o.status == "courier_assigned" ? "Курьер назначен" : s[0])
        + (t ? "<small>" + E(dt(t)) + "</small>" : "") + "</li>";
    }).join("") + "</ol>";
  }
  function itemsHtml(items) {
    return (items || []).map(function (i) {
      var im = photo(i.name);
      return '<div class="ta-it">' + (im ? '<img src="' + E(im) + '" alt="" loading="lazy" decoding="async">' : '<span class="ph"></span>')
        + "<div><b>" + E(i.name) + "</b><small>" + i.qty + " × " + (i.price != null ? money(i.price) : "—") + "</small></div><i>" + (i.price != null ? money(i.price * i.qty) : "") + "</i></div>";
    }).join("");
  }
  function orderView() {
    var d = V.det.d; if (!d) { W.innerHTML = '<div class="ta-ld"></div>'; return; }
    var o = d.order, dl = o.fulfillment == "delivery";
    W.innerHTML = '<button class="ta-bk" data-a="back">← Назад</button>'
      + '<p class="ta-ey">' + E(dt(o.created_at)) + '</p><h1 class="ta-h">Заказ <em>№' + E(o.number) + "</em></h1>"
      + '<span class="ta-chip ' + ocl(o.status) + '">' + E(ost(o)) + '</span><span class="ta-chip n">' + (o.payment_method == "kaspi" ? "Kaspi" : "Оплата при получении") + " · " + E(OPS[o.payment_status] || o.payment_status || "") + "</span>"
      + timeline(o, d.history)
      + '<h2 class="ta-h2">Состав</h2>' + itemsHtml(o.items)
      + '<div class="ta-sum"><p><span>Блюда</span><b>' + money(o.subtotal) + "</b></p>"
      + (o.pack_fee > 0 ? "<p><span>Упаковка и посуда" + (o.pack_count ? " (" + o.pack_count + ")" : "") + "</span><b>" + money(o.pack_fee) + "</b></p>" : "")
      + (dl ? "<p><span>Доставка</span><b>" + (o.delivery_fee != null ? money(o.delivery_fee) : "уточняется") + "</b></p>" : "")
      + (o.discount > 0 ? "<p><span>Скидка" + (o.promo_code ? " · " + E(o.promo_code) : "") + "</span><b>−" + money(o.discount) + "</b></p>" : "")
      + '<p class="t"><span>Итого</span><b>' + money(o.total) + "</b></p></div>"
      + '<h2 class="ta-h2">Детали</h2><ul class="ta-kv"><li><span>Получение</span><b>' + (dl ? "Доставка" : "Самовывоз") + "</b></li>"
      + (dl && o.address ? "<li><span>Адрес</span><b>" + E(o.address) + "</b></li>" : "")
      + (o.courier_name ? "<li><span>Курьер</span><b>" + E(o.courier_name) + "</b></li>" : "")
      + "<li><span>Оплата</span><b>" + (o.payment_method == "kaspi" ? "Kaspi" : "При получении") + "</b></li>"
      + "<li><span>Имя</span><b>" + E(o.customer_name) + "</b></li><li><span>Телефон</span><b>" + E(fmt(o.customer_phone) || o.customer_phone) + "</b></li>"
      + (o.comment ? "<li><span>Комментарий</span><b>" + E(o.comment) + "</b></li>" : "") + "</ul>"
      + '<div class="ta-er" id="ta-er" role="alert"></div>'
      + '<button class="ta-go" data-a="repeat" style="margin-top:6px">Повторить заказ</button>'
      + (o.tracking_token ? '<a class="ta-lk" href="order.html?t=' + encodeURIComponent(o.tracking_token) + '" target="_blank" rel="noopener">Страница отслеживания заказа</a>' : "");
  }
  /* повтор: только блюда, которые есть в меню сейчас, по текущим ценам; заказ не отправляется */
  function repeat() {
    var o = V.det.d.order, pr = menuPrices(), ok = [], miss = [], chg = 0;
    if (typeof add != "function" || typeof openSh != "function") return err("Корзина недоступна. Обновите страницу.");
    (o.items || []).forEach(function (i) {
      var k = key(i.name), p = pr[k] != null ? pr[k] : pr[i.name];
      if (p == null) miss.push(i.name); else { ok.push([pr[k] != null ? k : i.name, p, i.qty]); if (i.price != null && +i.price != p) chg++; }
    });
    if (!ok.length) return err("Этих блюд сейчас нет в меню.");
    ok.forEach(function (x) { add(x[0], x[1], x[2]); });
    close(true);
    try { openSh("c"); } catch (e) {}
    toast("В корзине: " + ok.length + " " + plural(ok.length, "позиция", "позиции", "позиций")
      + (miss.length ? ". Нет в меню: " + miss.join(", ") : "") + (chg ? ". Цены обновлены по текущему меню" : ""));
  }
  function bookingsView() {
    if (!V.list) {
      W.innerHTML = '<p class="ta-ey">Мои брони</p><h1 class="ta-h">Бронирования <em>столов</em></h1><div class="ta-ld"></div>';
      return sb.rpc("my_bookings").then(function (r) {
        if (V.tab != "bookings" || V.det) return;
        if (r.error) { W.querySelector(".ta-ld").outerHTML = '<div class="ta-em">Не удалось загрузить брони. <button class="ta-lk" data-tab="bookings">Повторить</button></div>'; return; }
        V.list = r.data || []; bookingsView();
      });
    }
    W.innerHTML = '<p class="ta-ey">Мои брони</p><h1 class="ta-h">Бронирования <em>столов</em></h1>'
      + (V.list.length ? V.list.map(bookingCard).join("") : '<div class="ta-em">Броней пока нет.</div>')
      + '<button class="ta-go" data-a="book" style="margin-top:8px">Забронировать стол</button>';
  }
  function openBooking(id, keep) {
    V.det = { kind: "booking", id: id };
    if (!keep) render();
    sb.rpc("my_bookings").then(function (r) {
      if (!V.det || V.det.id != id) return;
      var b = (r.data || []).filter(function (x) { return x.id == id; })[0];
      V.det.d = b || null; if (!b) { W.innerHTML = '<button class="ta-bk" data-a="back">← Назад</button><div class="ta-em">Бронь не найдена.</div>'; return; }
      render(keep);
    });
  }
  function canCancel(b) {
    if (["new", "confirmed"].indexOf(b.status) < 0 || b.attendance) return false;
    return new Date(b.booking_date + "T" + b.booking_time + ":00+05:00").getTime() > Date.now();
  }
  function bookingView() {
    var b = V.det.d; if (!b) { W.innerHTML = '<div class="ta-ld"></div>'; return; }
    var fh = parseInt(S.set.booking_free_cancel_hours, 10); if (isNaN(fh)) fh = 24;
    W.innerHTML = '<button class="ta-bk" data-a="back">← Назад</button>'
      + '<p class="ta-ey">Создана ' + E(dt(b.created_at)) + '</p><h1 class="ta-h">Бронь <em>' + E(b.code) + "</em></h1>"
      + '<span class="ta-chip ' + bcl(b.status) + '">' + E(BST[b.status] || b.status) + "</span>"
      + (b.attendance == "arrived" ? '<span class="ta-chip g">Вы были у нас</span>' : b.attendance == "no_show" ? '<span class="ta-chip r">Неявка</span>' : "")
      + '<ul class="ta-kv" style="margin-top:16px"><li><span>Дата</span><b>' + E(bdate(b.booking_date)) + "</b></li><li><span>Время</span><b>" + E(b.booking_time) + "</b></li>"
      + "<li><span>Гостей</span><b>" + b.guests + "</b></li>"
      + (b.comment ? "<li><span>Стол и комментарий</span><b>" + E(b.comment) + "</b></li>" : "")
      + (b.wishes ? "<li><span>Пожелания</span><b>" + E(b.wishes) + "</b></li>" : "")
      + (b.prep_time && (b.items || []).length ? "<li><span>Предзаказ к</span><b>" + E(b.prep_time) + "</b></li>" : "") + "</ul>"
      + ((b.items || []).length ? '<h2 class="ta-h2">Предзаказ</h2>' + itemsHtml(b.items)
        + '<div class="ta-sum"><p><span>Сумма предзаказа</span><b>' + money(b.subtotal) + "</b></p>"
        + (b.prepay_amount > 0 ? "<p><span>Предоплата</span><b>" + money(b.prepay_amount) + "</b></p><p><span>Остаток в ресторане</span><b>" + money(b.rest_amount) + "</b></p>" : "")
        + "<p><span>Оплата</span><b>" + E(BPS[b.payment_status] || b.payment_status || "") + "</b></p>"
        + (b.refund_amount != null && /refund/.test(b.payment_status || "") ? "<p><span>К возврату</span><b>" + money(b.refund_amount) + "</b></p>" : "") + "</div>" : "")
      + '<div class="ta-er" id="ta-er" role="alert"></div>'
      + (canCancel(b) ? '<button class="ta-go alt" data-a="bcancel">Отменить бронь</button><p class="ta-sm" style="margin-top:8px">'
        + (b.payment_status == "paid" ? "Бесплатная отмена — не позднее чем за " + fh + " ч до визита: тогда предоплата вернётся. Позже решение о возврате принимает администратор." : "Отмена бесплатна.") + "</p>" : "")
      + (b.tracking_token ? '<a class="ta-lk" href="booking-status.html?t=' + encodeURIComponent(b.tracking_token) + '" target="_blank" rel="noopener">Страница брони и оплаты</a>' : "");
  }
  function cancelBooking(btn) {
    var b = V.det.d;
    if (!confirm("Отменить бронь " + b.code + " на " + bdate(b.booking_date) + ", " + b.booking_time + "?")) return;
    busy(btn, true, "Отменяем…");
    fetch(C.SUPABASE_URL + "/functions/v1/booking-status", { method: "POST", headers: { "Content-Type": "application/json", apikey: C.SUPABASE_KEY },
      body: JSON.stringify({ token: b.tracking_token, action: "cancel" }) }).then(function (r) { return r.json(); }).then(function (j) {
      var res = j && j.result;
      if (res && res.ok) { toast("Бронь отменена"); V.list = null; return openBooking(b.id, true); }
      busy(btn, false);
      err(res && res.code == "too_late" ? "Время брони уже прошло — отменить онлайн нельзя." : res && res.code == "invalid" ? "Эту бронь уже нельзя отменить." : "Не удалось отменить. Позвоните в ресторан.");
    }, function () { busy(btn, false); err("Нет связи с сервером."); });
  }

  /* ---------- адреса ---------- */
  function addrView() {
    if (!S.addr || !S.zones) {
      W.innerHTML = '<p class="ta-ey">Мои адреса</p><h1 class="ta-h">Адреса <em>доставки</em></h1><div class="ta-ld"></div>';
      return Promise.all([loadAddr(), loadZones()]).then(function () { if (V.tab == "addr" && !V.det) addrView(); },
        function () { W.querySelector(".ta-ld").outerHTML = '<div class="ta-em">Не удалось загрузить адреса. <button class="ta-lk" data-tab="addr">Повторить</button></div>'; });
    }
    var zn = function (id) { var z = S.zones.filter(function (x) { return x.id == id; })[0]; return z ? z.name : ""; };
    var f = V.form;
    if (f) {
      W.innerHTML = '<button class="ta-bk" data-a="fcancel">← Назад</button><p class="ta-ey">Мои адреса</p><h1 class="ta-h">' + (f.id ? "Изменить" : "Новый") + " <em>адрес</em></h1>"
        + '<label class="ta-f"><span>Название (необязательно)</span><input class="ta-in" id="ta-al" maxlength="40" placeholder="Дом, Работа" value="' + E(f.label || "") + '"></label>'
        + '<label class="ta-f"><span>Адрес</span><input class="ta-in" id="ta-aa" maxlength="300" autocomplete="street-address" placeholder="Улица, дом" value="' + E(f.address || "") + '"></label>'
        + '<label class="ta-f"><span>Подъезд, этаж, квартира</span><input class="ta-in" id="ta-ad" maxlength="200" value="' + E(f.details || "") + '"></label>'
        + (S.zones.length ? '<label class="ta-f"><span>Зона доставки</span><select class="ta-in" id="ta-az"><option value="">Не выбрана</option>'
          + S.zones.map(function (z) { return '<option value="' + E(z.id) + '"' + (f.zone_id == z.id ? " selected" : "") + ">" + E(z.name) + "</option>"; }).join("") + "</select></label>" : "")
        + '<label class="ta-cb"><input type="checkbox" id="ta-adf"' + (f.is_default ? " checked" : "") + "> Адрес по умолчанию</label>"
        + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="asave">Сохранить</button>';
      return;
    }
    W.innerHTML = '<p class="ta-ey">Мои адреса</p><h1 class="ta-h">Адреса <em>доставки</em></h1>'
      + (S.addr.length ? S.addr.map(function (a) {
        return '<div class="ta-cd" style="cursor:default"><div class="ta-ad"><div><b style="font:800 15px Manrope,sans-serif">' + E(a.label || "Адрес") + "</b>"
          + (a.is_default ? '<span class="ta-chip g" style="margin:0 0 0 8px">по умолчанию</span>' : "")
          + '<p class="ta-cs" style="white-space:normal">' + E(a.address) + (a.details ? ", " + E(a.details) : "") + (zn(a.zone_id) ? " · " + E(zn(a.zone_id)) : "") + "</p></div></div>"
          + '<div class="ta-ab" style="display:flex;gap:6px;margin-top:10px">' + (a.is_default ? "" : '<button data-ad="def" data-id="' + E(a.id) + '">Сделать основным</button>')
          + '<button data-ad="edit" data-id="' + E(a.id) + '">Изменить</button><button data-ad="del" data-id="' + E(a.id) + '">Удалить</button></div></div>';
      }).join("") : '<div class="ta-em">Сохранённых адресов нет. Адрес подставится в корзину автоматически.</div>')
      + '<div class="ta-er" id="ta-er" role="alert"></div>'
      + (S.addr.length < 20 ? '<button class="ta-go" data-a="anew">Добавить адрес</button>' : "");
  }
  function addrSave(b) {
    var f = V.form, g = function (id) { var x = W.querySelector(id); return x ? x.value.trim() : ""; };
    var row = { label: g("#ta-al") || null, address: g("#ta-aa"), details: g("#ta-ad") || null, zone_id: g("#ta-az") || null, is_default: !!(W.querySelector("#ta-adf") || {}).checked };
    if (row.address.length < 5) { W.querySelector("#ta-aa").classList.add("er"); return err("Укажите адрес полностью."); }
    busy(b, true, "Сохраняем…");
    var q = f.id ? sb.from("customer_addresses").update(row).eq("id", f.id) : sb.from("customer_addresses").insert(row);
    q.then(function (r) {
      busy(b, false);
      if (r.error) return err(/limit|20/.test(r.error.message || "") ? "Можно сохранить не больше 20 адресов." : "Не удалось сохранить адрес.");
      V.form = null; loadAddr().then(function () { render(true); fill(); });
    });
  }
  function addrAct(a, id) {
    var x = (S.addr || []).filter(function (r) { return r.id == id; })[0]; if (!x) return;
    if (a == "edit") { V.form = Object.assign({}, x); return render(); }
    var q = a == "def" ? sb.from("customer_addresses").update({ is_default: true }).eq("id", id)
      : confirm("Удалить адрес «" + (x.label || x.address) + "»?") ? sb.from("customer_addresses").delete().eq("id", id) : null;
    if (!q) return;
    q.then(function (r) { if (r.error) return err("Не удалось изменить адрес."); loadAddr().then(function () { render(true); }); });
  }

  /* ---------- личные данные ---------- */
  function profView() {
    var p = S.acc.profile, f = V.form;
    if (f && f.kind == "name") {
      W.innerHTML = '<button class="ta-bk" data-a="fcancel">← Назад</button><p class="ta-ey">Личные данные</p><h1 class="ta-h">Имя и <em>фамилия</em></h1>'
        + '<label class="ta-f"><span>Имя</span><input class="ta-in" id="ta-fn" maxlength="60" autocomplete="given-name" value="' + E(p.first_name) + '"></label>'
        + '<label class="ta-f"><span>Фамилия</span><input class="ta-in" id="ta-ln" maxlength="60" autocomplete="family-name" value="' + E(p.last_name) + '"></label>'
        + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="pname">Сохранить</button>';
      return;
    }
    if (f && f.kind == "phone") {
      W.innerHTML = '<button class="ta-bk" data-a="fcancel">← Назад</button><p class="ta-ey">Личные данные</p><h1 class="ta-h">Новый <em>номер</em></h1>'
        + '<p class="ta-p">Номер меняется только после подтверждения: пришлём SMS с кодом на новый номер.</p>'
        + (f.sent ? '<label class="ta-f"><span>Код из SMS на ' + E(fmt(f.ph)) + '</span><input class="ta-in ta-otp" id="ta-otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6"></label>'
          + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="pverify">Подтвердить</button>'
          : '<label class="ta-f"><span>Новый телефон</span><input class="ta-in" id="ta-ph" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 700 123 45 67"></label>'
          + '<div class="ta-er" id="ta-er" role="alert"></div><button class="ta-go" data-a="psend">Получить код</button>');
      return;
    }
    W.innerHTML = '<p class="ta-ey">Личные данные</p><h1 class="ta-h">' + E(p.first_name) + " <em>" + E(p.last_name) + "</em></h1>"
      + '<ul class="ta-kv"><li><span>Имя</span><b>' + E(p.first_name) + "</b></li><li><span>Фамилия</span><b>" + E(p.last_name) + "</b></li>"
      + "<li><span>Телефон</span><b>" + E(fmt(p.phone)) + "</b></li><li><span>В TAUFIK с</span><b>" + E(dd(p.created_at)) + "</b></li></ul>"
      + '<div class="ta-row" style="margin-top:18px"><button class="ta-go alt" data-a="ename">Изменить имя</button><button class="ta-go alt" data-a="ephone">Сменить номер</button></div>'
      + '<button class="ta-go alt" style="margin-top:22px;color:#ff8a7e!important" data-a="out">Выйти из аккаунта</button>';
  }
  function nameSave(b) {
    var fv = W.querySelector("#ta-fn").value.trim(), lv = W.querySelector("#ta-ln").value.trim();
    if (!fv || !lv) return err("Укажите имя и фамилию.");
    if (/[<>{}\\]/.test(fv + lv)) return err("Уберите из имени спецсимволы.");
    busy(b, true, "Сохраняем…");
    sb.rpc("customer_save_profile", { p_first: fv, p_last: lv }).then(function (r) {
      busy(b, false);
      if (r.error || !r.data || !r.data.ok) return err("Не удалось сохранить.");
      V.form = null; loadAcc().then(function () { render(); fill(true); toast("Сохранено"); });
    });
  }
  function phoneSend(b) {
    var d = norm((W.querySelector("#ta-ph") || {}).value);
    if (!valid(d)) return err("Введите номер полностью: +7 и 10 цифр.");
    if (S.acc && norm(S.acc.profile.phone) == d) return err("Это ваш текущий номер.");
    busy(b, true, "Отправляем…");
    sb.auth.updateUser({ phone: "+" + d }).then(function (r) {
      busy(b, false);
      if (r.error) return err(aerr(r.error));
      V.form = { kind: "phone", ph: d, sent: 1, tries: 0 }; render();
    }, function (e) { busy(b, false); err(aerr(e)); });
  }
  function phoneVerify(b) {
    var f = V.form, c = ((W.querySelector("#ta-otp") || {}).value || "").replace(/\D/g, "");
    if (c.length != 6) return err("Введите 6 цифр из SMS.");
    if (f.tries >= 5) return err("Слишком много неверных попыток. Запросите код заново.");
    busy(b, true, "Проверяем…");
    sb.auth.verifyOtp({ phone: "+" + f.ph, token: c, type: "phone_change" }).then(function (r) {
      busy(b, false);
      if (r.error) { f.tries++; return err(aerr(r.error)); }
      if (r.data && r.data.session) S.sess = r.data.session;
      V.form = null; loadAcc().then(function () { render(); fill(true); toast("Номер изменён"); });
    }, function (e) { busy(b, false); err(aerr(e)); });
  }

  /* ---------- события ---------- */
  el.addEventListener("click", function (e) {
    var t = e.target.closest("[data-a],[data-tab],[data-oid],[data-bid],[data-ad]"); if (!t) return;
    if (t.dataset.tab) { V.tab = t.dataset.tab; V.det = null; V.list = null; V.form = null; return render(); }
    if (t.dataset.oid) return openOrder(t.dataset.oid);
    if (t.dataset.bid) return openBooking(t.dataset.bid);
    if (t.dataset.ad) return addrAct(t.dataset.ad, t.dataset.id);
    var a = t.dataset.a;
    if (a == "x") return close();
    if (a == "send") return sendCode(t);
    if (a == "verify") return verify(t);
    if (a == "resend") return resend(t);
    if (a == "chg") { A.step = "phone"; A.tries = 0; return render(); }
    if (a == "name") return saveName(t);
    if (a == "link") return link(t);
    if (a == "link2") { A.cb = null; V.mode = "auth"; A.step = "link"; return render(); }
    if (a == "skip") { try { localStorage.setItem(skipKey(), "1"); } catch (_) {} return done(); }
    if (a == "retry") return afterLogin();
    if (a == "out") return logout();
    if (a == "back") { V.det = null; return render(); }
    if (a == "more") return more(t);
    if (a == "repeat") return repeat();
    if (a == "bcancel") return cancelBooking(t);
    if (a == "menu") { close(true); try { openMenu(); } catch (_) {} return; }
    if (a == "book") { close(true); var n2 = document.getElementById("n2"); if (n2) n2.click(); return; }
    if (a == "anew") { V.form = { is_default: !(S.addr || []).length }; return render(); }
    if (a == "asave") return addrSave(t);
    if (a == "fcancel") { V.form = null; return render(); }
    if (a == "ename") { V.form = { kind: "name" }; return render(); }
    if (a == "ephone") { V.form = { kind: "phone" }; return render(); }
    if (a == "pname") return nameSave(t);
    if (a == "psend") return phoneSend(t);
    if (a == "pverify") return phoneVerify(t);
  });
  el.addEventListener("input", function (e) {
    var t = e.target; t.classList.remove("er");
    if (t.id == "ta-otp") { t.value = t.value.replace(/\D/g, "").slice(0, 6); if (t.value.length == 6 && V.mode == "auth") verify(W.querySelector('[data-a="verify"]')); }
  });
  el.addEventListener("keydown", function (e) {
    if (e.key == "Escape") return close();
    if (e.key != "Enter" || e.target.tagName != "INPUT") return;
    var b = W.querySelector(".ta-go:not([disabled])"); if (b) { e.preventDefault(); b.click(); }
  });

  /* ---------- связь с сайтом ---------- */
  function me() { return S.sess && hasProfile() ? { name: S.acc.profile.first_name + " " + S.acc.profile.last_name, first: S.acc.profile.first_name, phone: fmt(S.acc.profile.phone) } : null; }
  function defAddr() { return (S.addr || []).filter(function (a) { return a.is_default; })[0] || (S.addr || [])[0] || null; }
  function fill(force) {
    var m = me(); if (!m) return;
    try { if (force || !F.n.trim()) F.n = m.name; if (force || !F.p.trim()) F.p = m.phone; } catch (e) {}
    try { if (force || !B.n) B.n = m.name; if (force || !B.p) B.p = m.phone; } catch (e) {}
    var a = defAddr();
    try { if (a && !F.a.trim()) { F.a = a.address + (a.details ? ", " + a.details : ""); if (a.zone_id && !F.z) F.z = a.zone_id; } } catch (e) {}
  }
  function addrPick() {
    if (!S.addr || !S.addr.length) return "";
    return '<div class="ta-pk" role="group" aria-label="Мои адреса">' + S.addr.map(function (a, i) {
      return '<button type="button" onclick="TA.useAddr(' + i + ')">' + E(a.label || a.address) + "</button>";
    }).join("") + "</div>";
  }
  function useAddr(i) {
    var a = (S.addr || [])[i]; if (!a) return;
    try { F.a = a.address + (a.details ? ", " + a.details : ""); if (a.zone_id) F.z = a.zone_id; rd(); } catch (e) {}
  }
  /* обязательный вход: true — можно продолжать; false — показано окно входа, после входа вызовется cb */
  function gate(cb) {
    if (!S.req || S.phoneOn === false) return true;
    if (S.sess && hasProfile()) return true;
    login(cb, false); return false;
  }
  window.TA = {
    auth: function () { var t = tok(); return t && hasProfile() ? { Authorization: "Bearer " + t } : {}; },
    me: me, required: function () { return S.req; }, gate: gate, fill: fill, addrPick: addrPick, useAddr: useAddr,
    open: open, login: function (cb) { login(cb, false); },
  };

  /* ---------- запуск ---------- */
  sb.auth.onAuthStateChange(function (ev, s) {
    S.sess = s || null;
    if (ev == "SIGNED_OUT") { S.acc = null; S.addr = null; navLabel(); }
  });
  Promise.all([
    sb.auth.getSession().then(function (r) { S.sess = r.data && r.data.session || null; }, noop),
    rest("/rest/v1/settings?select=key,value").then(function (a) { a.forEach(function (x) { S.set[x.key] = x.value; }); S.req = S.set.customer_auth_required === "1"; }, noop),
    rest("/auth/v1/settings").then(function (j) { S.phoneOn = !!(j && j.external && j.external.phone); }, function () { S.phoneOn = null; }),
  ]).then(function () {
    if (!S.sess) return;
    return loadAcc().then(function () { if (hasProfile()) return loadAddr().catch(noop); }, function () {});
  }).then(function () {
    S.ready = true; navLabel(); fill();
    if (V.pend) { var t = V.pend; V.pend = null; return open(t); }
    /* обязательная регистрация: при первом входе на сайт сразу предлагаем войти */
    if (S.req && S.phoneOn && !(S.sess && hasProfile())) login(null, true);
  });
})();

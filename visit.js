/* TAUFIK — счётчик посещений для статистики в боте и админке. Без персональных данных:
   случайный идентификатор браузера в localStorage, IP и данные устройства не сохраняются.
   Просмотр страницы при загрузке и короткий сигнал «на сайте» раз в 2 минуты, пока вкладка открыта. */
(function () {
  "use strict";
  var CFG = window.TAUFIK_CONFIG || {};
  if (!CFG.SUPABASE_URL || !window.fetch) return;
  var vid;
  try {
    vid = localStorage.getItem("taufik_vid");
    if (!vid || !/^[A-Za-z0-9_-]{16,64}$/.test(vid)) {
      var a = new Uint8Array(18); crypto.getRandomValues(a);
      vid = btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      localStorage.setItem("taufik_vid", vid);
    }
  } catch (e) { return; }
  function send(view) {
    var h = { "Content-Type": "application/json", apikey: CFG.SUPABASE_KEY, Authorization: "Bearer " + CFG.SUPABASE_KEY };
    try { if (window.TA && TA.auth) Object.assign(h, TA.auth()); } catch (e) {}
    fetch(CFG.SUPABASE_URL + "/rest/v1/rpc/track_visit", { method: "POST", headers: h, keepalive: true,
      body: JSON.stringify({ p_vid: vid, p_view: !!view }) }).catch(function () {});
  }
  // Небольшая пауза: на главной успевает восстановиться вход клиента (посещение привяжется к аккаунту).
  setTimeout(function () { send(true); }, 1500);
  setInterval(function () { if (!document.hidden) send(false); }, 120000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) send(false); });
})();

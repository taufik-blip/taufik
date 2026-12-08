/* TAUFIK service worker: только push-уведомления о статусах заказов и броней (без кэширования страниц). */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener("push", function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data && e.data.text() }; }
  var base = self.registration.scope;
  e.waitUntil(self.registration.showNotification(d.title || "TAUFIK", {
    body: d.body || "",
    icon: base + "icons/icon-192.png",
    badge: base + "icons/badge-72.png",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || base },
  }));
});

self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url === url && "focus" in list[i]) return list[i].focus();
    }
    return self.clients.openWindow(url);
  }));
});

// Подписку сменил браузер — переподписываемся тем же ключом; сервер обновит запись по новому endpoint при следующем открытии сайта.
self.addEventListener("pushsubscriptionchange", function (e) {
  var opts = e.oldSubscription && e.oldSubscription.options;
  if (!opts) return;
  e.waitUntil(self.registration.pushManager.subscribe(opts));
});

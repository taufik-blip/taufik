import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  db, tg, edit, h, money, dt, tm, ST, BS, ROLE, ACTIVE, DELIVERY, SECRET, TOKEN,
  settings, staffOf, permsOf, miniUrl, openKb, loadOrder, orderText, orderKb, bookingText, bookingKb, loadBooking, PREP_NEXT_OF, PAY, PREP, ATT,
  refreshOrder, refreshBooking, dispatch, logAction,
} from "./lib.ts";

// Telegram-бот TAUFIK: рабочий инструмент персонала.
// Каждое действие проверяет права на сервере (функции tg_* в базе) и пишется в журнал.
// Повторно присланное Telegram обновление (тот же update_id) не обрабатывается второй раз.
const OK = () => new Response("ok");
const say = (chat: number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
const answer = (id: string, text = "", alert = false) => tg("answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });

const ACT: Record<string, { kind: "status" | "payment"; to: string; done: string }> = {
  a: { kind: "status", to: "confirmed", done: "Заказ принят" },
  c: { kind: "status", to: "cooking", done: "Готовится" },
  y: { kind: "status", to: "ready", done: "Готов к выдаче" },
  u: { kind: "status", to: "picked_up", done: "Курьер забрал заказ" },
  d: { kind: "status", to: "delivering", done: "Заказ в пути" },
  v: { kind: "status", to: "delivered", done: "Заказ доставлен" },
  f: { kind: "status", to: "completed", done: "Заказ завершён" },
  p: { kind: "payment", to: "paid", done: "Оплата отмечена" },
  n: { kind: "payment", to: "rejected", done: "Отмечено: оплата не пришла" },
};
const CODE_MSG: Record<string, string> = {
  forbidden: "Недостаточно прав для этого действия", invalid: "Действие недоступно: статус уже изменён",
  not_found: "Не найдено", same: "Уже выполнено", amount_short: "Сумма меньше ожидаемой предоплаты",
  too_early: "Отметить явку можно в день брони", too_late: "Время брони уже прошло", no_payment: "У брони нет платежа",
};
// Действия с бронью: оплата, явка, кухня.
const BACT: Record<string, { action: string; to: string; done: string }> = {
  p: { action: "payment", to: "paid", done: "Предоплата подтверждена" },
  n: { action: "payment", to: "payment_failed", done: "Отмечено: оплата не пришла" },
  R: { action: "payment", to: "refunded", done: "Возврат отмечен" },
  A: { action: "attendance", to: "arrived", done: "Гость пришёл" },
  N: { action: "attendance", to: "no_show", done: "Отмечена неявка" },
};
const histLabel = (a: string) => {
  const [k, v] = String(a).split(":");
  if (k === "payment") return "💳 " + (PAY[v] ?? v);
  if (k === "attendance") return ATT[v] ?? v;
  if (k === "prep") return "🍳 " + (PREP[v] ?? v);
  if (k === "retry") return "💳 новая попытка оплаты";
  return BS[v] ?? a;
};

// ---------- главный экран ----------
async function menu(sb: any, st: any) {
  const P = await permsOf(sb, st.chat_id);
  const { data: S } = await sb.rpc("tg_stats");
  const s = await settings(sb);
  const x = S ?? {};
  const L = [
    `<b>TAUFIK</b> · панель управления`,
    `${ROLE[st.role] ?? st.role}: ${h(st.display_name ?? "")}`,
    "",
    `🆕 Новые заказы: <b>${x.new ?? 0}</b>`,
    `✅ Принятые: <b>${x.confirmed ?? 0}</b>`,
    `🍳 Готовятся: <b>${x.cooking ?? 0}</b>`,
    `🥘 Готовы: <b>${x.ready ?? 0}</b>`,
    `🚕 В доставке: <b>${x.delivery ?? 0}</b>`,
    `🏁 Завершено сегодня: <b>${x.completed_today ?? 0}</b>`,
  ];
  if (P.has("bookings.view")) L.push(`📅 Новые брони: <b>${x.bookings_new ?? 0}</b>  ·  на сегодня: ${x.bookings_today ?? 0}`);
  if (P.has("payments") && x.pay_check) L.push(`💳 Проверить оплату броней: <b>${x.pay_check}</b>`);
  if (P.has("payments") && x.refunds) L.push(`↩️ Ожидают возврата: <b>${x.refunds}</b>`);
  if (P.has("orders.kitchen") || P.has("bookings.view")) L.push(`🍽 Предстоящие приготовления: <b>${x.prep_upcoming ?? 0}</b>`);
  if (P.has("analytics")) {
    L.push("", `Сегодня: ${x.orders_today ?? 0} заказ(ов) на ${money(x.revenue_today ?? 0)}`);
    const { data: au } = await sb.rpc("tg_audience");
    const u = au ?? {};
    L.push(`🟢 Сейчас на сайте: <b>${u.online ?? 0}</b>  ·  посетителей сегодня: <b>${u.visitors_today ?? 0}</b>`);
    L.push(`👥 Зарегистрировано: <b>${u.customers_total ?? 0}</b>${u.customers_today ? `  (+${u.customers_today} сегодня)` : ""}`);
  }
  L.push("", `<i>Обновлено ${tm(new Date().toISOString())}</i>`);
  const kb: any[][] = [];
  kb.push([{ text: `🆕 Новые (${x.new ?? 0})`, callback_data: "L|new|0" }, { text: `🔥 В работе (${(x.confirmed ?? 0) + (x.cooking ?? 0) + (x.ready ?? 0)})`, callback_data: "L|wrk|0" }]);
  const row2: any[] = [{ text: `🚕 Доставка (${x.delivery ?? 0})`, callback_data: "L|dlv|0" }];
  if (P.has("bookings.view")) row2.push({ text: `📅 Брони (${x.bookings_new ?? 0})`, callback_data: "B|new|0" });
  kb.push(row2);
  const rowP: any[] = [];
  if (P.has("payments")) rowP.push({ text: `💳 Оплаты (${(x.pay_check ?? 0) + (x.refunds ?? 0)})`, callback_data: "B|pay|0" });
  if (P.has("orders.kitchen") || P.has("bookings.view")) rowP.push({ text: `🍽 Кухня (${x.prep_upcoming ?? 0})`, callback_data: "B|prep|0" });
  if (rowP.length) kb.push(rowP);
  const row3: any[] = [];
  if (P.has("history")) row3.push({ text: "📚 История", callback_data: "L|his|0" });
  if (P.has("analytics")) row3.push({ text: "📊 Аналитика", callback_data: "A|1" });
  if (row3.length) kb.push(row3);
  kb.push([{ text: "📱 Открыть Mini App", web_app: { url: miniUrl(s) } }]);
  const row5: any[] = [];
  if (P.has("settings")) row5.push({ text: "⚙️ Настройки", callback_data: "S" });
  row5.push({ text: "🔄 Обновить", callback_data: "M" });
  kb.push(row5);
  return { text: L.join("\n"), kb: { inline_keyboard: kb } };
}

// ---------- списки ----------
const LISTS: Record<string, { title: string; st: string[]; perm: string; asc?: boolean }> = {
  new: { title: "🆕 Новые заказы", st: ["new"], perm: "orders.view", asc: true },
  wrk: { title: "🔥 Заказы в работе", st: ["confirmed", "cooking", "ready"], perm: "orders.view", asc: true },
  dlv: { title: "🚕 Доставка", st: ["ready", ...DELIVERY], perm: "orders.view", asc: true },
  his: { title: "📚 История заказов", st: ["completed", "cancelled"], perm: "history" },
};
const PAGE = 8;
async function orderList(sb: any, key: string, page: number) {
  const L = LISTS[key];
  let q = sb.from("orders").select("id,number,status,total,fulfillment,customer_name,created_at", { count: "exact" })
    .in("status", L.st).order("created_at", { ascending: !!L.asc }).range(page * PAGE, page * PAGE + PAGE - 1);
  if (key === "dlv") q = q.eq("fulfillment", "delivery");
  const { data, count } = await q;
  const rows = data ?? [];
  const lines = [`<b>${L.title}</b>${count ? ` · ${count}` : ""}`, ""];
  if (!rows.length) lines.push("Пусто — всё обработано 👌");
  for (const o of rows) lines.push(`<b>#${o.number}</b> · ${ST[o.status]} · ${money(o.total)} · ${o.fulfillment === "delivery" ? "🚕" : "🏃"} · ${dt(o.created_at)}`);
  const kb: any[][] = [];
  for (let i = 0; i < rows.length; i += 2)
    kb.push(rows.slice(i, i + 2).map((o: any) => ({ text: `#${o.number} · ${String(o.customer_name).slice(0, 14)}`, callback_data: `O|${o.id}` })));
  const nav: any[] = [];
  if (page > 0) nav.push({ text: "‹ Назад", callback_data: `L|${key}|${page - 1}` });
  if ((count ?? 0) > (page + 1) * PAGE) nav.push({ text: "Дальше ›", callback_data: `L|${key}|${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: "🔄", callback_data: `L|${key}|${page}` }, { text: "« Меню", callback_data: "M" }]);
  return { text: lines.join("\n"), kb: { inline_keyboard: kb } };
}

async function bookingList(sb: any, key: string, page: number) {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Almaty" });
  let q = sb.from("bookings").select("id,code,status,guest_name,guests,booking_date,booking_time,payment_status,prep_time,prep_status,prepay_amount", { count: "exact" });
  if (key === "new") q = q.eq("status", "new");
  else if (key === "up") q = q.eq("status", "confirmed").gte("booking_date", today);
  else if (key === "pay") q = q.in("payment_status", ["payment_processing", "refund_pending"]);
  else if (key === "prep") q = q.in("status", ["new", "confirmed"]).not("prep_time", "is", null).neq("prep_status", "ready").gte("booking_date", today);
  else q = q.in("status", ["declined", "cancelled", "confirmed"]).lt("booking_date", today);
  if (key === "prep") q = q.order("prep_time", { ascending: true });
  else q = q.order("booking_date", { ascending: key !== "old" }).order("booking_time", { ascending: key !== "old" });
  q = q.range(page * PAGE, page * PAGE + PAGE - 1);
  const { data, count } = await q;
  const T: Record<string, string> = { new: "📅 Новые брони", up: "🗓 Предстоящие брони", old: "📚 Прошедшие брони", pay: "💳 Оплаты: проверка и возвраты", prep: "🍽 Предстоящие приготовления" };
  const lines = [`<b>${T[key]}</b>${count ? ` · ${count}` : ""}`, ""];
  if (!data?.length) lines.push("Пусто 👌");
  for (const b of data ?? []) {
    const extra = key === "pay" ? ` · ${PAY[b.payment_status]} · ${money(b.prepay_amount)}` : key === "prep" ? ` · 🍳 к ${String(b.prep_time).slice(0, 5)} · ${PREP[b.prep_status]}` : "";
    lines.push(`<b>${b.code}</b> · ${new Date(b.booking_date + "T00:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "short" })} ${String(b.booking_time).slice(0, 5)} · 👥 ${b.guests} · ${BS[b.status]}${extra}`);
  }
  const kb: any[][] = [];
  for (let i = 0; i < (data ?? []).length; i += 2)
    kb.push(data.slice(i, i + 2).map((b: any) => ({ text: `${b.code} · ${String(b.guest_name).slice(0, 14)}`, callback_data: `K|${b.id}` })));
  const nav: any[] = [];
  if (page > 0) nav.push({ text: "‹ Назад", callback_data: `B|${key}|${page - 1}` });
  if ((count ?? 0) > (page + 1) * PAGE) nav.push({ text: "Дальше ›", callback_data: `B|${key}|${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push(["new", "up", "old"].filter((k) => k !== key).map((k) => ({ text: T[k].split(" ").slice(1).join(" "), callback_data: `B|${k}|0` })));
  kb.push([{ text: "« Меню", callback_data: "M" }]);
  return { text: lines.join("\n"), kb: { inline_keyboard: kb } };
}

// ---------- карточки с подробностями ----------
async function orderView(sb: any, id: string, pii: boolean) {
  const { o, items } = await loadOrder(sb, id);
  if (!o) return null;
  const { data: hs } = await sb.from("order_status_history").select("kind,to_value,actor_name,actor_type,created_at")
    .eq("order_id", id).order("created_at", { ascending: false }).limit(6);
  const hist = (hs ?? []).map((x: any) => `${tm(x.created_at)} · ${x.kind === "payment" ? "💳 " + x.to_value : ST[x.to_value] ?? x.to_value}${x.actor_name ? " · " + h(x.actor_name) : x.actor_type === "customer" ? " · клиент" : ""}`).join("\n");
  return { text: orderText(o, items, pii, hist ? "<b>История</b>\n" + hist : ""), kb: orderKb(o, { back: true, details: false }) };
}
async function bookingView(sb: any, id: string, pii: boolean) {
  const { b, items } = await loadBooking(sb, id);
  if (!b) return null;
  const { data: hs } = await sb.from("staff_actions").select("action,actor_name,at").eq("entity", "booking").eq("entity_id", id).order("at", { ascending: false }).limit(5);
  const hist = (hs ?? []).map((x: any) => `${dt(x.at)} · ${histLabel(x.action)} · ${h(x.actor_name ?? "")}`).join("\n");
  return { text: bookingText(b, items, pii, hist ? "<b>История</b>\n" + hist : ""), kb: bookingKb(b, { back: true }) };
}

// ---------- аналитика ----------
async function analytics(sb: any, days: number) {
  const now = new Date();
  const d0 = new Date(new Date(now.toLocaleString("en-US", { timeZone: "Asia/Almaty" })).setHours(0, 0, 0, 0));
  const shift = now.getTime() - new Date(now.toLocaleString("en-US", { timeZone: "Asia/Almaty" })).getTime();
  const from = new Date(d0.getTime() + shift - (days - 1) * 864e5);
  const pTo = new Date(now.getTime() + 60_000).toISOString();
  const [{ data: a }, { data: au }] = await Promise.all([
    sb.rpc("tg_analytics", { p_from: from.toISOString(), p_to: pTo }),
    sb.rpc("tg_audience", { p_from: from.toISOString(), p_to: pTo }),
  ]);
  const x = a ?? {}, u = au ?? {};
  const T: Record<number, string> = { 1: "сегодня", 7: "7 дней", 30: "30 дней" };
  const L = [
    `<b>📊 Аналитика · ${T[days]}</b>`, "",
    `Заказов: <b>${x.orders ?? 0}</b>  (отменено ${x.cancelled ?? 0})`,
    `Выручка: <b>${money(x.revenue ?? 0)}</b>`,
    `Оплачено: ${money(x.paid ?? 0)}`,
    `Средний чек: <b>${money(x.avg ?? 0)}</b>`,
    `Доставка / самовывоз: ${x.delivery ?? 0} / ${x.pickup ?? 0}`,
    `Броней: ${x.bookings ?? 0}  ·  гостей подтверждено: ${x.guests ?? 0}`,
    "",
    "<b>Сайт</b>",
    `Посетителей: <b>${u.period_visitors ?? 0}</b>  ·  просмотров: ${u.period_views ?? 0}`,
    `Сейчас на сайте: ${u.online ?? 0}`,
    `Новых регистраций: <b>${u.period_customers ?? 0}</b>  ·  всего клиентов: <b>${u.customers_total ?? 0}</b>`,
  ];
  if ((x.top ?? []).length) {
    L.push("", "<b>Популярные блюда</b>");
    (x.top as any[]).slice(0, 6).forEach((t, i) => L.push(`${i + 1}. ${h(t.name)} — ${t.qty} шт.`));
  }
  const kb = [[1, 7, 30].map((d) => ({ text: (d === days ? "• " : "") + T[d], callback_data: `A|${d}` })), [{ text: "« Меню", callback_data: "M" }]];
  return { text: L.join("\n"), kb: { inline_keyboard: kb } };
}

// ---------- настройки уведомлений ----------
const EV: [string, string][] = [["order_new", "Новые заказы"], ["order_status", "Смена статусов"], ["order_cancel", "Отмены"], ["payment", "Оплаты"], ["booking_new", "Новые брони"], ["booking_status", "Статусы броней"], ["booking_payment", "Оплаты броней"], ["booking_prep", "Готовность предзаказа"]];
async function settingsView(sb: any, st: any) {
  const s = await settings(sb);
  const on = (k: string, def = "1") => (s[k] ?? def) !== "0";
  const L = ["<b>⚙️ Уведомления</b>", "Нажмите, чтобы включить или выключить.", "",
    `Группа персонала: ${s.group_chat_id ? "подключена ✅" : "не подключена — добавьте бота в группу и отправьте там /setgroup"}`,
    `Мои личные уведомления: ${st.notify ? "включены ✅" : "выключены 🔕"}`];
  const kb: any[][] = [[{ text: "Событие", callback_data: "noop" }, { text: "Личка", callback_data: "noop" }, { text: "Группа", callback_data: "noop" }]];
  for (const [k, t] of EV) kb.push([{ text: t, callback_data: "noop" },
    { text: on("n_p_" + k) ? "✅" : "▫️", callback_data: `T|n_p_${k}` }, { text: on("n_g_" + k, "0") ? "✅" : "▫️", callback_data: `T|n_g_${k}` }]);
  kb.push([{ text: `Данные клиента в группе: ${s.group_pii !== "0" ? "да" : "нет"}`, callback_data: "T|group_pii" }]);
  kb.push([{ text: st.notify ? "🔕 Выключить мои уведомления" : "🔔 Включить мои уведомления", callback_data: "T|me" }]);
  kb.push([{ text: "📨 Тестовое сообщение", callback_data: "X" }, { text: "« Меню", callback_data: "M" }]);
  return { text: L.join("\n"), kb: { inline_keyboard: kb } };
}

// ---------- обработка кнопок ----------
async function onCallback(sb: any, q: any) {
  const data = String(q.data ?? "");
  const chat = q.message?.chat?.id, mid = q.message?.message_id;
  const st = await staffOf(sb, q.from.id);
  if (!st) return answer(q.id, "Нет доступа. Попросите владельца подключить вас.", true);
  if (data === "noop") return answer(q.id);
  const P = await permsOf(sb, st.chat_id);
  const s = await settings(sb);
  const pii = chat === Number(s.group_chat_id || 0) ? s.group_pii !== "0" : P.has("pii");
  const show = async (v: { text: string; kb: any } | null) => { if (v && chat && mid) await edit(chat, mid, v.text, v.kb); };

  if (data === "M") { await answer(q.id); return show(await menu(sb, st)); }
  let m = data.match(/^L\|(new|wrk|dlv|his)\|(\d+)$/);
  if (m) {
    if (!P.has(LISTS[m[1]].perm)) return answer(q.id, "Недостаточно прав", true);
    await answer(q.id); return show(await orderList(sb, m[1], +m[2]));
  }
  m = data.match(/^B\|(new|up|old|pay|prep)\|(\d+)$/);
  if (m) {
    const need = m[1] === "pay" ? P.has("payments") : m[1] === "prep" ? P.has("orders.kitchen") || P.has("bookings.view") : P.has("bookings.view");
    if (!need) return answer(q.id, "Недостаточно прав", true);
    await answer(q.id); return show(await bookingList(sb, m[1], +m[2]));
  }
  m = data.match(/^O\|([0-9a-f-]{36})$/);
  if (m) { await answer(q.id); return show(await orderView(sb, m[1], pii)); }
  m = data.match(/^K\|([0-9a-f-]{36})$/);
  if (m) {
    if (!P.has("bookings.view") && !P.has("orders.kitchen")) return answer(q.id, "Недостаточно прав", true);
    await answer(q.id);
    const v = await bookingView(sb, m[1], pii);
    // Из уведомления открываем отдельным сообщением, чтобы не потерять ленту.
    if (/^(📅|💳|🍳|✅|🚫) ?(Бронь|Предзаказ|Гость|Неявка)/.test(String(q.message?.text ?? ""))) return v && say(chat, v.text, { reply_markup: v.kb });
    return show(v);
  }
  m = data.match(/^A\|(1|7|30)$/);
  if (m) {
    if (!P.has("analytics")) return answer(q.id, "Недостаточно прав", true);
    await answer(q.id); return show(await analytics(sb, +m[1]));
  }
  if (data === "S") {
    if (!P.has("settings")) return answer(q.id, "Недостаточно прав", true);
    await answer(q.id); return show(await settingsView(sb, st));
  }
  m = data.match(/^T\|(n_[pg]_[a-z_]+|group_pii|me)$/);
  if (m) {
    if (m[1] === "me") {
      await sb.from("staff_telegram").update({ notify: !st.notify, updated_at: new Date().toISOString() }).eq("chat_id", st.chat_id);
      await logAction(sb, st, "bot", st.notify ? "notify_off" : "notify_on", "staff", String(st.chat_id));
      await answer(q.id, st.notify ? "Личные уведомления выключены" : "Личные уведомления включены");
      return show(await settingsView(sb, { ...st, notify: !st.notify }));
    }
    if (!P.has("settings")) return answer(q.id, "Недостаточно прав", true);
    const k = m[1];
    const def = k.startsWith("n_g_") ? "0" : "1";
    const nv = (s[k] ?? def) !== "0" ? "0" : "1";
    await sb.from("telegram_settings").upsert({ key: k, value: nv, updated_at: new Date().toISOString() });
    await logAction(sb, st, "bot", "setting", "telegram_settings", k, { value: nv });
    await answer(q.id, nv === "1" ? "Включено" : "Выключено");
    return show(await settingsView(sb, st));
  }
  if (data === "X") {
    if (!P.has("settings")) return answer(q.id, "Недостаточно прав", true);
    const text = `📨 <b>Тестовое сообщение TAUFIK</b>\nОтправил: ${h(st.display_name ?? "")}, ${dt(new Date().toISOString())}\nЕсли вы это видите — связь работает.`;
    const me = await say(st.chat_id, text);
    let gr = "группа не подключена";
    if (s.group_chat_id) { const r = await say(Number(s.group_chat_id), text); gr = r.ok ? "группа ✅" : "группа ❌ " + (r.data?.description ?? ""); }
    await logAction(sb, st, "bot", "test_message", "telegram", null, { personal: me.ok, group: gr });
    return answer(q.id, `Личка ${me.ok ? "✅" : "❌"}, ${gr}`, true);
  }

  // Действия с заказом
  m = data.match(/^o\|([0-9a-f-]{36})\|([a-z])$/);
  if (m) {
    const [, orderId, a] = m;
    if (a === "i") { await answer(q.id); const v = await orderView(sb, orderId, pii); return v && say(chat, v.text, { reply_markup: v.kb }); }
    if (a === "r" || a === "k") {
      const need = a === "r" ? "orders.manage" : "orders.delivery";
      if (!P.has(need)) return answer(q.id, CODE_MSG.forbidden, true);
      const { data: o } = await sb.from("orders").select("number,status").eq("id", orderId).maybeSingle();
      if (!o) return answer(q.id, "Заказ не найден", true);
      await answer(q.id);
      return say(chat, a === "r"
        ? `Причина отмены заказа #${o.number}: ответьте на это сообщение (или «-», если без причины).`
        : `Курьер для заказа #${o.number}: ответьте на это сообщение — имя и телефон (например «Арман +77011234567»).`,
        { reply_markup: { force_reply: true, selective: true, input_field_placeholder: a === "r" ? "Причина" : "Имя и телефон" }, reply_to_message_id: mid });
    }
    const act = ACT[a];
    if (!act) return answer(q.id);
    const { data: r } = await sb.rpc("tg_set_order_status", { p_chat: st.chat_id, p_order: orderId, p_kind: act.kind, p_to: act.to, p_reason: null, p_source: "bot" });
    const code = r?.[0]?.code ?? "error";
    await answer(q.id, code === "ok" ? act.done : CODE_MSG[code] ?? "Ошибка, попробуйте ещё раз", code !== "ok" && code !== "same");
    await dispatch(sb, { orderId });
    // Если это не отслеживаемая карточка (просмотр из меню) — перерисуем её здесь.
    const { data: tr } = await sb.from("order_tg_messages").select("chat_id").eq("order_id", orderId).eq("chat_id", chat).eq("message_id", mid).maybeSingle();
    if (!tr) await show(await orderView(sb, orderId, pii)); else await refreshOrder(sb, orderId);
    return;
  }
  // Действия с бронью
  m = data.match(/^b\|([0-9a-f-]{36})\|([cdxpnRANK])$/);
  if (m) {
    const a = m[2];
    let code = "error", done = "";
    if ("cdx".includes(a)) {
      const to = { c: "confirmed", d: "declined", x: "cancelled" }[a as "c" | "d" | "x"];
      const { data: r } = await sb.rpc("tg_set_booking_status", { p_chat: st.chat_id, p_booking: m[1], p_to: to, p_source: "bot" });
      code = r?.[0]?.code ?? "error"; done = BS[to];
    } else {
      const { b } = await loadBooking(sb, m[1]);
      if (!b) return answer(q.id, "Бронь не найдена", true);
      let act = BACT[a];
      if (a === "K") {
        const nx = PREP_NEXT_OF[b.prep_status];
        if (!nx) return answer(q.id, CODE_MSG.same);
        act = { action: "prep", to: nx[0], done: nx[1] };
      }
      // «Оплата пришла» = сотрудник сверил поступление в Kaspi на сумму предоплаты.
      const amount = a === "p" ? b.prepay_amount : null;
      const { data: r } = await sb.rpc("tg_booking_action", { p_chat: st.chat_id, p_booking: m[1], p_action: act.action, p_to: act.to,
        p_amount: amount, p_note: null, p_source: "bot" });
      code = r?.[0]?.code ?? "error"; done = act.done;
    }
    await answer(q.id, code === "ok" ? done : CODE_MSG[code] ?? "Ошибка", code !== "ok" && code !== "same");
    await dispatch(sb, { bookingId: m[1] });
    const { data: tr } = await sb.from("booking_tg_messages").select("chat_id").eq("booking_id", m[1]).eq("chat_id", chat).eq("message_id", mid).maybeSingle();
    if (!tr) await show(await bookingView(sb, m[1], pii)); else await refreshBooking(sb, m[1]);
    return;
  }
  return answer(q.id);
}

// ---------- сообщения ----------
async function onMessage(sb: any, msg: any) {
  const chatId = msg.chat.id, type = msg.chat.type, from = msg.from;
  const text = String(msg.text ?? "").trim();
  const cmd = (text.match(/^\/(\w+)(?:@\w+)?/)?.[1] ?? "").toLowerCase();

  // Ответы на запросы «причина отмены» и «курьер»
  const rp = msg.reply_to_message;
  const rr = String(rp?.text ?? "").match(/^(Причина отмены|Курьер для) заказа #(\d+)/);
  if (rp?.from?.is_bot && rr) {
    const st = await staffOf(sb, from.id);
    if (!st) return;
    const { data: o } = await sb.from("orders").select("id").eq("number", Number(rr[2])).maybeSingle();
    if (!o) return;
    let code: string;
    if (rr[1] === "Причина отмены") {
      const { data: r } = await sb.rpc("tg_set_order_status", { p_chat: st.chat_id, p_order: o.id, p_kind: "status", p_to: "cancelled", p_reason: text === "-" ? null : text.slice(0, 300), p_source: "bot" });
      code = r?.[0]?.code ?? "error";
      await say(chatId, code === "ok" || code === "same" ? `Заказ #${rr[2]} отменён.` : `Заказ #${rr[2]}: ${CODE_MSG[code] ?? "ошибка"}.`);
    } else {
      const ph = text.match(/\+?\d[\d\s()-]{6,}/)?.[0] ?? "";
      const nm = text.replace(ph, "").trim();
      const { data: r } = await sb.rpc("tg_set_courier", { p_chat: st.chat_id, p_order: o.id, p_name: nm, p_phone: ph.replace(/[^\d+]/g, ""), p_source: "bot" });
      code = r?.[0]?.code ?? "error";
      await say(chatId, code === "ok" || code === "same" ? `Заказ #${rr[2]}: курьер ${h(nm)} назначен.` : `Заказ #${rr[2]}: ${CODE_MSG[code] ?? "ошибка"}.`);
    }
    await dispatch(sb, { orderId: o.id });
    await refreshOrder(sb, o.id);
    return;
  }

  if (type === "group" || type === "supergroup") {
    if (cmd === "setgroup" || cmd === "unsetgroup") {
      const P = await permsOf(sb, from.id);
      if (!P.has("settings")) { await say(chatId, "Команду может выполнить только владелец или администратор TAUFIK."); return; }
      const st = await staffOf(sb, from.id);
      if (cmd === "setgroup") {
        await sb.from("telegram_settings").upsert({ key: "group_chat_id", value: String(chatId), updated_at: new Date().toISOString() });
        await sb.from("telegram_settings").upsert({ key: "group_title", value: String(msg.chat.title ?? "").slice(0, 200), updated_at: new Date().toISOString() });
        await logAction(sb, st, "bot", "set_group", "telegram", String(chatId), { title: msg.chat.title });
        await say(chatId, "✅ Готово: уведомления TAUFIK будут приходить в эту группу. Что именно присылать — настраивается в боте или Mini App.");
      } else {
        await sb.from("telegram_settings").upsert({ key: "group_chat_id", value: "", updated_at: new Date().toISOString() });
        await logAction(sb, st, "bot", "unset_group", "telegram", String(chatId));
        await say(chatId, "Группа отключена от уведомлений.");
      }
    }
    return;
  }
  if (type !== "private") return;

  const st = await staffOf(sb, from.id);
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || null;

  // Привязка по одноразовому коду из админ-панели
  const code = text.match(/^(?:\/start\s+)?([A-Za-z0-9]{8})$/)?.[1]?.toUpperCase();
  if (code && !st) {
    const { data: used } = await sb.from("staff_link_codes").update({ used_at: new Date().toISOString() })
      .eq("code", code).is("used_at", null).gt("expires_at", new Date().toISOString()).select("code,role");
    if (!used?.length) { await say(chatId, "Код не подходит или устарел. Попросите новый код в админ-панели."); return; }
    await sb.from("staff_telegram").upsert({ chat_id: from.id, display_name: name, username: from.username ?? null, role: used[0].role, active: true, started: true, updated_at: new Date().toISOString() });
    const nst = await staffOf(sb, from.id);
    await logAction(sb, nst, "bot", "linked", "staff", String(from.id), { role: used[0].role });
    await say(chatId, `✅ Вы подключены к TAUFIK как <b>${ROLE[used[0].role]}</b>.`);
    const s0 = await settings(sb);
    await say(chatId, "Уведомления о заказах и бронях будут приходить сюда.", { reply_markup: { inline_keyboard: [[{ text: "📱 Открыть панель", web_app: { url: miniUrl(s0) } }]] } });
    await dispatch(sb);
    return;
  }

  if (cmd === "id") { await say(chatId, `Ваш Telegram ID: <code>${from.id}</code>`); return; }
  if (!st) {
    await say(chatId, `Здравствуйте! Это рабочий бот ресторана TAUFIK.\n\nЧтобы получить доступ, отправьте одноразовый код из админ-панели или передайте владельцу ваш Telegram ID: <code>${from.id}</code>`);
    return;
  }
  // Сотрудник, добавленный по ID, впервые написал боту — теперь ему можно присылать уведомления.
  if (!st.started || st.display_name !== name || st.username !== (from.username ?? null)) {
    await sb.from("staff_telegram").update({ started: true, display_name: st.display_name ?? name, username: from.username ?? null, updated_at: new Date().toISOString() }).eq("chat_id", st.chat_id);
  }
  // Бот — только уведомления. Управление заказами и бронями — в Mini App.
  const s = await settings(sb);
  const deep = text.match(/^\/start\s+([ob])_([0-9a-f-]{36})$/);
  if (deep) {
    const kind = deep[1] as "o" | "b", id = deep[2];
    const { data: r } = kind === "o" ? await sb.from("orders").select("number").eq("id", id).maybeSingle() : await sb.from("bookings").select("code").eq("id", id).maybeSingle();
    if (!r) { await say(chatId, kind === "o" ? "Заказ не найден." : "Бронь не найдена."); return; }
    await say(chatId, kind === "o" ? `Заказ <b>#${r.number}</b>` : `Бронь <b>${h(r.code)}</b>`, { reply_markup: openKb(s, false, kind, id) });
    return;
  }
  await say(chatId, `<b>TAUFIK</b> · ${h(ROLE[st.role] ?? st.role)}\n\nСюда приходят уведомления о новых заказах и бронях. Нажмите «Открыть» под уведомлением или откройте панель кнопкой ниже.`,
    { reply_markup: { inline_keyboard: [[{ text: "📱 Открыть панель", web_app: { url: miniUrl(s) } }]] } });
}

Deno.serve(async (req: Request) => {
  if (!TOKEN || !SECRET) return new Response("not configured", { status: 503 });
  if (req.headers.get("x-telegram-bot-api-secret-token") !== SECRET) return new Response("forbidden", { status: 401 });
  let update: any;
  try { update = await req.json(); } catch { return OK(); }
  const sb = db();
  try {
    // Защита от повторной обработки: Telegram может прислать то же обновление ещё раз.
    if (typeof update?.update_id === "number") {
      const { data: fresh } = await sb.from("tg_updates").upsert({ update_id: update.update_id }, { onConflict: "update_id", ignoreDuplicates: true }).select("update_id");
      if (!fresh?.length) return OK();
    }
    if (update.callback_query) await onCallback(sb, update.callback_query);
    else if (update.message?.from && update.message?.chat) await onMessage(sb, update.message);
    else if (update.my_chat_member) {
      const c = update.my_chat_member;
      if (c.chat?.type === "private" && ["kicked"].includes(c.new_chat_member?.status))
        await sb.from("staff_telegram").update({ started: false }).eq("chat_id", c.chat.id);
      if (c.chat?.type !== "private" && ["left", "kicked"].includes(c.new_chat_member?.status)) {
        const s = await settings(sb);
        if (String(c.chat.id) === s.group_chat_id) await sb.from("telegram_settings").upsert({ key: "group_chat_id", value: "" });
      }
    }
  } catch (e) {
    console.error("webhook error", e);
  }
  // Всегда 200, чтобы Telegram не повторял обновление бесконечно.
  return OK();
});

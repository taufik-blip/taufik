// Общий код Telegram-системы TAUFIK: тексты, кнопки, права, очередь уведомлений.
// Используется функциями telegram-webhook, send-notifications, create-order и tg-app.
import { createClient } from "npm:@supabase/supabase-js@2";

export const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
export const SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";
export const SB_URL = Deno.env.get("SUPABASE_URL")!;
export const db = () =>
  createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// ---------- клиенты сайта (Supabase Auth, вход по коду из письма) ----------
// Клиент определяется только по проверенному JWT из заголовка Authorization (не по полям запроса).
export type Customer = { id: string; phone: string | null; first_name: string; last_name: string };
export async function customerOf(sb: any, req: Request): Promise<Customer | null> {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m || m[1].split(".").length !== 3) return null; // publishable-ключ — не пользователь
  const { data, error } = await sb.auth.getUser(m[1]);
  const u = data?.user;
  // Вход подтверждён кодом из письма или SMS.
  if (error || !u || !((u.email && u.email_confirmed_at) || (u.phone && u.phone_confirmed_at))) return null;
  const { data: p } = await sb.from("customer_profiles").select("first_name,last_name,phone").eq("user_id", u.id).maybeSingle();
  if (!p) return null;
  return { id: u.id, phone: p.phone ?? u.phone ?? null, first_name: p.first_name, last_name: p.last_name };
}
// Обязательный вход для заказа и брони включается настройкой customer_auth_required = 1 (админка → «Клиенты»).
export async function customerAuthRequired(sb: any): Promise<boolean> {
  const { data } = await sb.from("settings").select("value").eq("key", "customer_auth_required").maybeSingle();
  return data?.value === "1";
}

export const h = (s: unknown) =>
  String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" } as Record<string, string>)[c]);
export const money = (n: number) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " ₸";
export const TZ = "Asia/Almaty";
export const dt = (s: string) =>
  new Date(s).toLocaleString("ru-RU", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export const tm = (s: string) => new Date(s).toLocaleTimeString("ru-RU", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });

// ---------- статусы ----------
export const ST: Record<string, string> = {
  new: "🆕 Новый", confirmed: "✅ Принят", cooking: "🍳 Готовится", ready: "🥘 Готов к выдаче",
  courier_assigned: "🧑‍✈️ Курьер назначен", picked_up: "📦 Курьер забрал", delivering: "🚕 В пути",
  delivered: "📍 Доставлен", completed: "🏁 Завершён", cancelled: "❌ Отменён",
};
export const PS: Record<string, string> = {
  unpaid: "ожидает оплаты", check: "ожидает проверки", paid: "оплачен", rejected: "оплата не пришла", refunded: "возврат",
};
export const BS: Record<string, string> = { new: "🆕 Новая", confirmed: "✅ Подтверждена", declined: "⛔ Отклонена", cancelled: "❌ Отменена" };
export const PAY: Record<string, string> = {
  not_required: "без предоплаты", awaiting_payment: "⏳ ожидает оплаты", payment_processing: "🔎 гость сообщил об оплате — проверьте Kaspi",
  paid: "✅ предоплата получена", payment_failed: "⚠️ оплата не прошла", payment_expired: "⌛ срок оплаты истёк",
  refund_pending: "↩️ ожидает возврата", refunded: "↩️ возврат выполнен",
};
export const PREP: Record<string, string> = { waiting: "ожидает", prep_started: "подготовка начата", cooking: "готовится", ready: "готово ✅" };
export const ATT: Record<string, string> = { arrived: "✅ Гость пришёл", no_show: "🚫 Неявка" };
export const ROLE: Record<string, string> = { owner: "Владелец", admin: "Администратор", manager: "Менеджер", staff: "Сотрудник" };
export const ACTIVE = ["new", "confirmed", "cooking", "ready", "courier_assigned", "picked_up", "delivering", "delivered"];
export const DELIVERY = ["courier_assigned", "picked_up", "delivering", "delivered"];

// ---------- Telegram API ----------
export type TgRes = { ok: boolean; status: number; data: any; retryAfter?: number };
export async function tg(method: string, payload: Record<string, unknown>): Promise<TgRes> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(8000),
    });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok && d?.ok !== false, status: r.status, data: d, retryAfter: d?.parameters?.retry_after };
  } catch (e) {
    return { ok: false, status: 0, data: { description: String(e) } };
  }
}
// Правка сообщения: «message is not modified» — не ошибка.
export async function edit(chat: number, mid: number, text: string, kb?: unknown) {
  const r = await tg("editMessageText", { chat_id: chat, message_id: mid, text, parse_mode: "HTML", reply_markup: kb ?? { inline_keyboard: [] }, disable_web_page_preview: true });
  if (!r.ok && /not modified/i.test(r.data?.description ?? "")) return { ...r, ok: true };
  return r;
}

// ---------- настройки и сотрудники ----------
export async function settings(sb: any): Promise<Record<string, string>> {
  const { data } = await sb.from("telegram_settings").select("key,value");
  const m: Record<string, string> = {};
  for (const r of data ?? []) m[r.key] = r.value;
  return m;
}
export async function staffOf(sb: any, chat: number) {
  const { data } = await sb.from("staff_telegram").select("*").eq("chat_id", chat).eq("active", true).maybeSingle();
  return data as any;
}
export async function permsOf(sb: any, chat: number): Promise<Set<string>> {
  const { data } = await sb.rpc("tg_perms", { p_chat: chat });
  return new Set((data ?? []) as string[]);
}
export const miniUrl = (s: Record<string, string>) => s.miniapp_url || "https://taufik-blip.github.io/taufik/tg.html";

// ---------- данные ----------
export async function loadOrder(sb: any, id: string) {
  const { data: o } = await sb.from("orders").select("*").eq("id", id).maybeSingle();
  const { data: items } = await sb.from("order_items").select("item_name,qty,price").eq("order_id", id).order("item_name");
  return { o, items: items ?? [] };
}
export async function lastActor(sb: any, id: string) {
  const { data } = await sb.from("order_status_history").select("actor_name,actor_type,to_value,reason,created_at")
    .eq("order_id", id).order("created_at", { ascending: false }).limit(1).maybeSingle();
  return data as any;
}

// ---------- тексты ----------
export function orderText(o: any, items: any[], pii = true, extra = ""): string {
  const pos = items.reduce((s, i) => s + Number(i.qty || 0), 0);
  const L = [
    `${o.status === "new" ? "🛎 <b>НОВЫЙ ЗАКАЗ" : "🧾 <b>ЗАКАЗ"} #${o.number}</b>  ·  ${dt(o.created_at)}`,
    `Статус: <b>${ST[o.status] ?? o.status}</b>`,
    "",
    `👤 ${h(o.customer_name)}${pii ? `  ·  📞 ${h(o.customer_phone)}` : ""}`,
    `${o.fulfillment === "delivery" ? "🚕 Доставка" : "🏃 Самовывоз"}${o.fulfillment === "delivery" && o.address && pii ? `: ${h(o.address)}` : ""}`,
  ];
  if (o.courier_name || o.courier_phone) L.push(`🧑‍✈️ Курьер: ${h(o.courier_name ?? "")}${o.courier_phone ? " · " + h(o.courier_phone) : ""}`);
  L.push("", `<b>Состав</b> (${pos} поз.):`);
  for (const i of items) L.push(`• ${h(i.item_name)} × ${i.qty}${i.price != null ? `  —  ${money(i.price * i.qty)}` : ""}`);
  if (o.discount > 0) L.push(`🎟 Скидка${o.promo_code ? " " + h(o.promo_code) : ""}: −${money(o.discount)}`);
  if (o.pack_fee > 0) L.push(`📦 Упаковка и одноразовая посуда (${o.pack_count} бл.): ${money(o.pack_fee)}`);
  if (o.fulfillment === "delivery") L.push(`🚕 Доставка: ${o.delivery_fee != null ? money(o.delivery_fee) : "уточнить и указать стоимость"}`);
  L.push("", `💰 Итого: <b>${money(o.total)}</b>`,
    `💳 ${o.payment_method === "kaspi" ? "Kaspi" : o.payment_method ? h(o.payment_method) : "Оплата при получении"} · ${PS[o.payment_status] ?? o.payment_status}`);
  if (o.comment) L.push(`💬 ${h(o.comment)}`);
  if (o.status === "cancelled" && o.rejected_reason) L.push(`Причина отмены: ${h(o.rejected_reason)}`);
  if (extra) L.push("", extra);
  return L.join("\n");
}

export async function loadBooking(sb: any, id: string) {
  const { data: b } = await sb.from("bookings").select("*").eq("id", id).maybeSingle();
  const { data: items } = b ? await sb.from("booking_items").select("item_name,qty,price").eq("booking_id", id).order("item_name") : { data: [] };
  return { b, items: items ?? [] };
}
export function bookingText(b: any, items: any[] = [], pii = true, extra = ""): string {
  const d = new Date(b.booking_date + "T00:00:00").toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "long" });
  const L = [
    `${b.status === "new" ? "📅 <b>НОВОЕ БРОНИРОВАНИЕ" : "📅 <b>БРОНИРОВАНИЕ"} ${h(b.code)}</b>`,
    `Статус: <b>${BS[b.status] ?? b.status}</b>${b.attendance ? " · " + ATT[b.attendance] : ""}`,
    "",
    `🗓 ${d}, <b>${String(b.booking_time).slice(0, 5)}</b>  ·  👥 ${b.guests}`,
    `👤 Гость: ${h(b.guest_name)}${pii ? `  ·  📞 ${h(b.guest_phone)}` : ""}`,
  ];
  if (b.payer_name && pii) L.push(`💳 Плательщик: ${h(b.payer_name)}`);
  if (items.length) {
    L.push("", `<b>ПРЕДЗАКАЗ</b> (${items.reduce((s, i) => s + i.qty, 0)} поз.):`);
    for (const i of items) L.push(`• ${h(i.item_name)} × ${i.qty}${i.price != null ? `  —  ${money(i.price * i.qty)}` : ""}`);
    L.push("", `💰 Сумма: <b>${money(b.subtotal)}</b>`);
    if (b.prepay_amount > 0) L.push(`Предоплата ${b.prepay_percent ?? 50}%: <b>${money(b.prepay_amount)}</b>  ·  остаток: ${money(b.rest_amount)}`);
    L.push(`Оплата: ${PAY[b.payment_status] ?? b.payment_status}`);
    if (b.refund_amount != null && ["refund_pending", "refunded"].includes(b.payment_status)) L.push(`К возврату: ${money(b.refund_amount)}`);
    L.push(`🍳 Готовность к <b>${String(b.prep_time ?? b.booking_time).slice(0, 5)}</b> · кухня: ${PREP[b.prep_status] ?? b.prep_status}`);
    if (b.kitchen_comment) L.push(`👨‍🍳 ${h(b.kitchen_comment)}`);
  }
  if (b.wishes) L.push(`✨ ${h(b.wishes)}`);
  if (b.comment) L.push(`💬 ${h(b.comment)}`);
  if (b.refund_note) L.push(`📝 ${h(b.refund_note)}`);
  L.push(`<i>Заявка от ${dt(b.created_at)}</i>`);
  if (extra) L.push("", extra);
  return L.join("\n");
}

// ---------- кнопки ----------
// Кнопки зависят от статуса; сервер всё равно проверяет и права, и переход.
export function orderKb(o: any, opts: { back?: boolean; details?: boolean } = {}) {
  const b = (t: string, a: string) => ({ text: t, callback_data: `o|${o.id}|${a}` });
  const rows: any[][] = [];
  const s = o.status, dl = o.fulfillment === "delivery";
  if (s === "new") rows.push([b("✅ Принять", "a"), b("❌ Отклонить", "r")]);
  else if (s === "confirmed") rows.push([b("🍳 Готовится", "c")]);
  else if (s === "cooking") rows.push([b("🥘 Готов к выдаче", "y")]);
  else if (s === "ready") rows.push(dl ? [b("🧑‍✈️ Назначить курьера", "k"), b("🚕 Сразу в путь", "d")] : [b("🏁 Выдан гостю", "f")]);
  else if (s === "courier_assigned") rows.push([b("📦 Курьер забрал", "u"), b("✏️ Курьер", "k")]);
  else if (s === "picked_up") rows.push([b("🚕 В пути", "d")]);
  else if (s === "delivering") rows.push([b("📍 Доставлен", "v")]);
  else if (s === "delivered") rows.push([b("🏁 Завершить", "f")]);
  if (["confirmed", "cooking", "ready", "courier_assigned"].includes(s)) rows.push([b("❌ Отменить заказ", "r")]);
  if (s !== "cancelled" && ["unpaid", "check", "rejected"].includes(o.payment_status)) {
    rows.push([b("💳 Оплата получена", "p"), b("⚠️ Не пришла", "n")]);
  }
  if (opts.details !== false) rows.push([b("📋 Подробности", "i")]);
  if (opts.back) rows.push([{ text: "« Меню", callback_data: "M" }]);
  return { inline_keyboard: rows };
}
const PREP_NEXT: Record<string, [string, string]> = { waiting: ["prep_started", "🔪 Подготовка начата"], prep_started: ["cooking", "🍳 Готовится"], cooking: ["ready", "✅ Предзаказ готов"] };
export function bookingKb(b: any, opts: { back?: boolean; open?: boolean } = {}) {
  const k = (t: string, a: string) => ({ text: t, callback_data: `b|${b.id}|${a}` });
  const rows: any[][] = [];
  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  if (b.status === "new") rows.push([k("✅ Подтвердить", "c"), k("⛔ Отклонить", "d")]);
  if (["awaiting_payment", "payment_processing", "payment_failed", "payment_expired"].includes(b.payment_status) && ["new", "confirmed"].includes(b.status))
    rows.push([k(`💳 Оплата пришла · ${money(b.prepay_amount)}`, "p")].concat(b.payment_status === "payment_processing" || b.payment_status === "awaiting_payment" ? [k("⚠️ Не пришла", "n")] : []));
  if (b.payment_status === "refund_pending") rows.push([k("↩️ Возврат выполнен", "R")]);
  if (b.status === "confirmed" && !b.attendance && b.booking_date <= today) rows.push([k("🙋 Гость пришёл", "A"), k("🚫 Неявка", "N")]);
  if (b.prep_time && PREP_NEXT[b.prep_status] && ["new", "confirmed"].includes(b.status)) rows.push([k(PREP_NEXT[b.prep_status][1], "K")]);
  if (b.status === "confirmed" && !b.attendance) rows.push([k("❌ Отменить бронь", "x")]);
  else if (b.status === "declined" || b.status === "cancelled") rows.push([k("↩️ Подтвердить снова", "c")]);
  if (opts.open) rows.push([{ text: "📋 Открыть бронирование", callback_data: `K|${b.id}` }]);
  if (opts.back) rows.push([{ text: "« Брони", callback_data: "B|new|0" }, { text: "« Меню", callback_data: "M" }]);
  return { inline_keyboard: rows };
}
export const PREP_NEXT_OF = PREP_NEXT;

// ---------- обновление уже отправленных карточек ----------
export async function refreshOrder(sb: any, id: string) {
  const { o, items } = await loadOrder(sb, id);
  if (!o) return;
  const s = await settings(sb);
  const gid = Number(s.group_chat_id || 0);
  const { data: ms } = await sb.from("order_tg_messages").select("chat_id,message_id").eq("order_id", id);
  for (const m of ms ?? []) {
    const chat = Number(m.chat_id);
    const pii = chat === gid ? s.group_pii !== "0" : (await permsOf(sb, chat)).has("pii");
    await edit(chat, Number(m.message_id), orderText(o, items, pii), orderKb(o));
  }
}
export async function refreshBooking(sb: any, id: string) {
  const { b, items } = await loadBooking(sb, id);
  if (!b) return;
  const s = await settings(sb);
  const gid = Number(s.group_chat_id || 0);
  const { data: ms } = await sb.from("booking_tg_messages").select("chat_id,message_id").eq("booking_id", id);
  for (const m of ms ?? []) {
    const chat = Number(m.chat_id);
    const pii = chat === gid ? s.group_pii !== "0" : (await permsOf(sb, chat)).has("pii");
    await edit(chat, Number(m.message_id), bookingText(b, items, pii), bookingKb(b, { open: true }));
  }
}

// ---------- очередь уведомлений ----------
// Событие (chat_id пустой) раскрывается в доставки конкретным получателям по настройкам.
// Доставки отправляются с повторными попытками; уникальный индекс (parent_id, chat_id) не даёт задвоить.
const CAT: Record<string, string> = {
  order_new: "order_new", order_status: "order_status", order_cancel: "order_cancel", payment: "payment",
  booking_new: "booking_new", booking_status: "booking_status", booking_payment: "booking_payment", booking_prep: "booking_prep",
};
const NEED: Record<string, string> = {
  order_new: "orders.view", order_status: "orders.view", order_cancel: "orders.view", payment: "payments",
  booking_new: "bookings.view", booking_status: "bookings.view", booking_payment: "bookings.view", booking_prep: "orders.kitchen",
};
const MAX_ATTEMPTS = 12;
const later = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

async function recipients(sb: any, s: Record<string, string>, kind: string) {
  const out: { chat: number; target: "personal" | "group" }[] = [];
  const c = CAT[kind];
  if (!c) return { out, anyone: false };
  const { data: st } = await sb.from("staff_telegram").select("chat_id").eq("active", true).eq("notify", true).eq("started", true);
  const gid = Number(s.group_chat_id || 0);
  const anyone = (st ?? []).length > 0 || !!gid;
  if (s["n_p_" + c] !== "0") {
    for (const r of st ?? []) {
      const { data: ok } = await sb.rpc("tg_can", { p_chat: r.chat_id, p_perm: NEED[kind] });
      if (ok) out.push({ chat: Number(r.chat_id), target: "personal" });
    }
  }
  if (gid && s["n_g_" + c] === "1") out.push({ chat: gid, target: "group" });
  return { out, anyone };
}

async function render(sb: any, row: any, s: Record<string, string>) {
  const gid = Number(s.group_chat_id || 0);
  const pii = row.target === "group" ? s.group_pii !== "0" : (await permsOf(sb, Number(row.chat_id))).has("pii");
  const p = row.payload ?? {};
  if (row.order_id) {
    const { o, items } = await loadOrder(sb, row.order_id);
    if (!o) return null;
    if (row.kind === "order_new") return { text: orderText(o, items, pii), kb: orderKb(o), track: "order" };
    const a = await lastActor(sb, o.id);
    const who = a?.actor_name ? `\n<i>${a.actor_type === "admin" ? "Админ-панель" : "Сотрудник"}: ${h(a.actor_name)}</i>` : "";
    const open = { inline_keyboard: [[{ text: "📋 Открыть заказ", callback_data: `o|${o.id}|i` }]] };
    if (row.kind === "order_cancel")
      return { text: `❌ <b>Заказ #${o.number} отменён</b>${o.rejected_reason ? "\nПричина: " + h(o.rejected_reason) : ""}\n${money(o.total)} · ${h(o.customer_name)}${who}`, kb: open };
    if (row.kind === "payment")
      return { text: `💳 <b>Заказ #${o.number}</b>: ${PS[p.to] ?? p.to}\n${money(o.total)} · ${h(o.customer_name)}${who}`, kb: open };
    const cour = p.to === "courier_assigned" && o.courier_name ? `\nКурьер: ${h(o.courier_name)}${o.courier_phone && pii ? " · " + h(o.courier_phone) : ""}` : "";
    return { text: `🔄 <b>Заказ #${o.number}</b>: ${ST[p.from] ?? p.from ?? ""} → <b>${ST[p.to] ?? p.to}</b>${cour}${who}`, kb: open };
  }
  if (row.booking_id) {
    const { b, items } = await loadBooking(sb, row.booking_id);
    if (!b) return null;
    if (row.kind === "booking_new") return { text: bookingText(b, items, pii), kb: bookingKb(b, { open: true }), track: "booking" };
    const head = row.kind === "booking_payment"
      ? `💳 <b>Бронь ${h(b.code)}</b>: ${PAY[p.to] ?? p.to}${p.to === "paid" ? ` · получено ${money(p.received ?? p.amount)}` : p.to === "refund_pending" || p.to === "refunded" ? ` · ${money(p.refund ?? 0)}` : ` · ${money(p.amount)}`}${pii && b.payer_name ? `\nПлательщик: ${h(b.payer_name)}` : ""}`
      : row.kind === "booking_prep" ? `🍳 <b>Предзаказ ${h(b.code)} готов</b> · гостей ${b.guests}, стол к ${String(b.booking_time).slice(0, 5)}`
      : p.field === "attendance" ? `${ATT[p.to] ?? p.to} · <b>бронь ${h(b.code)}</b>${p.to === "no_show" && b.payment_status === "paid" ? "\nПредоплата получена — решите вопрос возврата в карточке брони." : ""}`
      : `📅 <b>Бронь ${h(b.code)}</b>: ${BS[p.to] ?? p.to}${p.by === "guest" ? " (гостем)" : ""}`;
    return {
      text: `${head}\n${h(b.guest_name)} · ${String(b.booking_time).slice(0, 5)}, ${new Date(b.booking_date + "T00:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long" })} · 👥 ${b.guests}`,
      kb: { inline_keyboard: [[{ text: "📋 Открыть бронирование", callback_data: `K|${b.id}` }]] },
    };
  }
  void gid;
  return null;
}

export async function dispatch(sb: any, only: { orderId?: string; bookingId?: string } = {}) {
  if (!TOKEN) return { error: "no_token" };
  const s = await settings(sb);
  const now = new Date().toISOString();
  let expanded = 0, sent = 0, failed = 0;

  // 1) события → получатели
  let q = sb.from("notifications_outbox").select("*").eq("status", "pending").is("chat_id", null).is("parent_id", null).order("id").limit(30);
  if (only.orderId) q = q.eq("order_id", only.orderId);
  else if (only.bookingId) q = q.eq("booking_id", only.bookingId);
  else q = q.lte("next_attempt_at", now);
  const { data: evs } = await q;
  for (const ev of evs ?? []) {
    const { out, anyone } = await recipients(sb, s, ev.kind);
    if (!out.length && !anyone && ["order_new", "booking_new"].includes(ev.kind)) {
      // Никто ещё не подключён: событие не теряем, ждём.
      await sb.from("notifications_outbox").update({ next_attempt_at: later(5), last_error: "no recipients yet" }).eq("id", ev.id).eq("status", "pending");
      continue;
    }
    // Сначала создаём доставки (повторный вызов не задвоит: уникальность parent_id + chat_id),
    // и только потом помечаем событие разобранным. Если запись доставок не удалась — событие остаётся в очереди.
    if (out.length) {
      const { error: upErr } = await sb.from("notifications_outbox").upsert(out.map((r) => ({
        parent_id: ev.id, chat_id: r.chat, target: r.target, kind: ev.kind, order_id: ev.order_id, booking_id: ev.booking_id,
        payload: ev.payload, message: "",
      })), { onConflict: "parent_id,chat_id", ignoreDuplicates: true });
      if (upErr) {
        console.error("outbox expand", upErr.message);
        await sb.from("notifications_outbox").update({ next_attempt_at: later(1), last_error: ("expand: " + upErr.message).slice(0, 300) }).eq("id", ev.id).eq("status", "pending");
        continue;
      }
    }
    const { data: claimed } = await sb.from("notifications_outbox").update({ status: out.length ? "expanded" : "skipped", sent_at: now, last_error: null })
      .eq("id", ev.id).eq("status", "pending").select("id");
    if (!claimed?.length) continue;
    expanded++;
    // Карточки, уже отправленные в Telegram, показывают актуальный статус.
    if (ev.order_id && ev.kind !== "order_new") await refreshOrder(sb, ev.order_id);
    if (ev.booking_id && ev.kind !== "booking_new") await refreshBooking(sb, ev.booking_id);
  }

  // 2) доставки
  let d = sb.from("notifications_outbox").select("*").eq("status", "pending").not("chat_id", "is", null).order("id").limit(40);
  if (only.orderId) d = d.eq("order_id", only.orderId);
  else if (only.bookingId) d = d.eq("booking_id", only.bookingId);
  else d = d.lte("next_attempt_at", new Date().toISOString()); // свежие доставки из шага 1 уходят в этом же проходе
  const { data: rows } = await d;
  for (const row of rows ?? []) {
    const { data: claimed } = await sb.from("notifications_outbox").update({ next_attempt_at: later(2) })
      .eq("id", row.id).eq("status", "pending").eq("next_attempt_at", row.next_attempt_at).select("id");
    if (!claimed?.length) continue;
    const m = await render(sb, row, s);
    if (!m) { await sb.from("notifications_outbox").update({ status: "skipped" }).eq("id", row.id); continue; }
    const r = await tg("sendMessage", { chat_id: row.chat_id, text: m.text, parse_mode: "HTML", reply_markup: m.kb, disable_web_page_preview: true });
    if (r.ok) {
      sent++;
      await sb.from("notifications_outbox").update({ status: "sent", sent_at: new Date().toISOString(), attempts: row.attempts + 1, last_error: null, message: m.text.slice(0, 4000) }).eq("id", row.id);
      const mid = r.data?.result?.message_id;
      if (m.track === "order") await sb.from("order_tg_messages").upsert({ order_id: row.order_id, chat_id: row.chat_id, message_id: mid });
      if (m.track === "booking") await sb.from("booking_tg_messages").upsert({ booking_id: row.booking_id, chat_id: row.chat_id, message_id: mid });
      continue;
    }
    failed++;
    const attempts = row.attempts + 1;
    const desc = `${r.status} ${r.data?.description ?? ""}`.trim().slice(0, 300);
    // 400/403 — получатель недоступен (заблокировал бота, группа удалена): повторять бессмысленно.
    const permanent = r.status === 403 || r.status === 400;
    if (r.status === 403 && row.target === "personal") await sb.from("staff_telegram").update({ started: false }).eq("chat_id", row.chat_id);
    await sb.from("notifications_outbox").update({
      attempts, last_error: desc,
      status: permanent || attempts >= MAX_ATTEMPTS ? "failed" : "pending",
      next_attempt_at: r.retryAfter ? new Date(Date.now() + (r.retryAfter + 1) * 1000).toISOString() : later(Math.min(2 ** attempts, 30)),
    }).eq("id", row.id);
  }
  return { expanded, sent, failed };
}

// Журнал действий из бота/Mini App, не связанных со статусами (настройки, сотрудники).
export async function logAction(sb: any, st: any, source: "bot" | "miniapp", action: string, entity: string, entityId: string | null, details: unknown = null) {
  await sb.from("staff_actions").insert({
    chat_id: st?.chat_id ?? null, actor_name: st?.display_name ?? null, actor_role: st?.role ?? null,
    source, action, entity, entity_id: entityId, details,
  });
}

// Регистрация webhook, команд и кнопки Mini App. Вызывается из send-notifications раз в час.
export async function ensureSetup(sb: any, force = false) {
  const s = await settings(sb);
  const last = Number(s.setup_checked_at || 0);
  if (!force && Date.now() - last < 3600_000) return null;
  await sb.from("telegram_settings").upsert({ key: "setup_checked_at", value: String(Date.now()), updated_at: new Date().toISOString() });
  const url = `${SB_URL}/functions/v1/telegram-webhook`;
  const info = await tg("getWebhookInfo", {});
  const cur = info.data?.result ?? {};
  const want = ["message", "callback_query", "my_chat_member"];
  let set: TgRes | null = null;
  if (cur.url !== url || !want.every((u) => (cur.allowed_updates ?? ["message", "callback_query"]).includes(u))) {
    set = await tg("setWebhook", { url, secret_token: SECRET, allowed_updates: want });
  }
  await tg("setMyCommands", { commands: [
    { command: "menu", description: "Панель управления" },
    { command: "new", description: "Новые заказы" },
    { command: "work", description: "Заказы в работе" },
    { command: "bookings", description: "Бронирования" },
    { command: "id", description: "Мой Telegram ID" },
  ] });
  await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "TAUFIK", web_app: { url: miniUrl(s) } } });
  const me = await tg("getMe", {});
  if (me.ok) await sb.from("telegram_settings").upsert({ key: "bot_username", value: me.data.result.username, updated_at: new Date().toISOString() });
  return { webhook: cur.url === url ? "ok" : set?.ok ? "set" : "error", last_error: cur.last_error_message ?? null, bot: me.data?.result?.username ?? null };
}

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
// Бот только уведомляет: у каждого сообщения одна кнопка «Открыть» — Mini App сразу на этом заказе или брони.
export function openKb(s: Record<string, string>, group: boolean, kind: "o" | "b", id: string) {
  const text = kind === "o" ? "📱 Открыть заказ" : "📱 Открыть бронь";
  const u = miniUrl(s), url = u + (u.includes("?") ? "&" : "?") + kind + "=" + id;
  if (!group) return { inline_keyboard: [[{ text, web_app: { url } }]] };
  return s.bot_username ? { inline_keyboard: [[{ text, url: `https://t.me/${s.bot_username}?start=${kind}_${id}` }]] } : { inline_keyboard: [] };
}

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
    await edit(chat, Number(m.message_id), orderText(o, items, pii), openKb(s, chat === gid, "o", o.id));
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
    await edit(chat, Number(m.message_id), bookingText(b, items, pii), openKb(s, chat === gid, "b", b.id));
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
    const ok = openKb(s, row.target === "group", "o", o.id);
    if (row.kind === "order_new") return { text: orderText(o, items, pii), kb: ok, track: "order" };
    const a = await lastActor(sb, o.id);
    const who = a?.actor_name ? `\n<i>${a.actor_type === "admin" ? "Админ-панель" : "Сотрудник"}: ${h(a.actor_name)}</i>` : "";
    const open = ok;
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
    const bk = openKb(s, row.target === "group", "b", b.id);
    if (row.kind === "booking_new") return { text: bookingText(b, items, pii), kb: bk, track: "booking" };
    const head = row.kind === "booking_payment"
      ? `💳 <b>Бронь ${h(b.code)}</b>: ${PAY[p.to] ?? p.to}${p.to === "paid" ? ` · получено ${money(p.received ?? p.amount)}` : p.to === "refund_pending" || p.to === "refunded" ? ` · ${money(p.refund ?? 0)}` : ` · ${money(p.amount)}`}${pii && b.payer_name ? `\nПлательщик: ${h(b.payer_name)}` : ""}`
      : row.kind === "booking_prep" ? `🍳 <b>Предзаказ ${h(b.code)} готов</b> · гостей ${b.guests}, стол к ${String(b.booking_time).slice(0, 5)}`
      : p.field === "attendance" ? `${ATT[p.to] ?? p.to} · <b>бронь ${h(b.code)}</b>${p.to === "no_show" && b.payment_status === "paid" ? "\nПредоплата получена — решите вопрос возврата в карточке брони." : ""}`
      : `📅 <b>Бронь ${h(b.code)}</b>: ${BS[p.to] ?? p.to}${p.by === "guest" ? " (гостем)" : ""}`;
    return {
      text: `${head}\n${h(b.guest_name)} · ${String(b.booking_time).slice(0, 5)}, ${new Date(b.booking_date + "T00:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long" })} · 👥 ${b.guests}`,
      kb: bk,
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
  // 3) Web Push клиентам (дополнительный канал; ошибка здесь не мешает Telegram).
  let push: unknown = null;
  try { push = await sendPushes(sb, only); } catch (e) { console.error("push", e); push = { error: String(e).slice(0, 200) }; }
  return { expanded, sent, failed, push };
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
    { command: "app", description: "Открыть панель TAUFIK" },
    { command: "id", description: "Мой Telegram ID" },
  ] });
  await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "TAUFIK", web_app: { url: miniUrl(s) } } });
  const me = await tg("getMe", {});
  if (me.ok) await sb.from("telegram_settings").upsert({ key: "bot_username", value: me.data.result.username, updated_at: new Date().toISOString() });
  return { webhook: cur.url === url ? "ok" : set?.ok ? "set" : "error", last_error: cur.last_error_message ?? null, bot: me.data?.result?.username ?? null };
}

// ---------- Web Push для клиентов (RFC 8291 aes128gcm + VAPID RFC 8292, только WebCrypto) ----------
// Дополнительный канал: клиент получает статусы своих заказов и броней. Очередь push_queue
// заполняется триггером при смене статуса; отправка — из dispatch(), с повторами.
const VAPID_PUB = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const VAPID_PRIV = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const VAPID_SUB = Deno.env.get("VAPID_SUBJECT") ?? "https://taufik-blip.github.io/taufik/";
const SITE = (Deno.env.get("SITE_URL") ?? "https://taufik-blip.github.io/taufik/").replace(/\/?$/, "/");
const b64u = {
  enc: (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
const cat = (...a: Uint8Array[]) => { const r = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of a) { r.set(x, o); o += x.length; } return r; };
const utf = (s: string) => new TextEncoder().encode(s);
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}
let vapidKey: CryptoKey | null = null;
async function vapidAuth(endpoint: string) {
  if (!vapidKey) {
    const p = b64u.dec(VAPID_PUB);
    vapidKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: VAPID_PRIV, x: b64u.enc(p.slice(1, 33)), y: b64u.enc(p.slice(33, 65)), ext: true },
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  }
  const head = b64u.enc(utf(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u.enc(utf(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUB })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapidKey, utf(head + "." + body));
  return `vapid t=${head}.${body}.${b64u.enc(sig)}, k=${VAPID_PUB}`;
}
// Шифрование содержимого для конкретной подписки (aes128gcm, одна запись).
export async function encryptPush(p256dh: string, auth: string, payload: Uint8Array) {
  const ua = b64u.dec(p256dh), secret = b64u.dec(auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const as = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(secret, shared, cat(utf("WebPush: info\0"), ua, as), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(payload, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([as.length]), as, ct);
}
export async function webPush(sub: { endpoint: string; p256dh: string; auth: string }, data: unknown, ttl = 86400) {
  const body = await encryptPush(sub.p256dh, sub.auth, utf(JSON.stringify(data)));
  const r = await fetch(sub.endpoint, {
    method: "POST", body,
    headers: { Authorization: await vapidAuth(sub.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "high" },
  }).catch((e) => ({ ok: false, status: 0, text: () => Promise.resolve(String(e)) } as any));
  return { ok: r.ok, status: r.status, text: r.ok ? "" : String(await r.text().catch(() => "")).slice(0, 200) };
}

const PUSH_ORDER: Record<string, [string, string]> = {
  confirmed: ["Заказ принят", "Ресторан подтвердил ваш заказ."],
  cooking: ["Готовим ваш заказ", "Повара уже приступили."],
  ready: ["Заказ готов", "Заказ собран и ждёт выдачи."],
  courier_assigned: ["Курьер назначен", "Скоро курьер заберёт заказ."],
  delivering: ["Заказ в пути", "Курьер везёт ваш заказ."],
  delivered: ["Заказ доставлен", "Приятного аппетита!"],
  completed: ["Заказ завершён", "Спасибо, что выбрали TAUFIK!"],
  cancelled: ["Заказ отменён", "Если это ошибка — позвоните нам."],
};
const PUSH_BOOKING: Record<string, [string, string]> = {
  confirmed: ["Бронь подтверждена", "Ждём вас!"],
  declined: ["Бронь отклонена", "К сожалению, на это время мест нет."],
  cancelled: ["Бронь отменена", "Бронирование отменено."],
};

export async function sendPushes(sb: any, only: { orderId?: string; bookingId?: string } = {}) {
  if (!VAPID_PUB || !VAPID_PRIV) return { error: "no_vapid" };
  let q = sb.from("push_queue").select("*").eq("state", "pending").order("id").limit(30);
  if (only.orderId) q = q.eq("kind", "order").eq("ref_id", only.orderId);
  else if (only.bookingId) q = q.eq("kind", "booking").eq("ref_id", only.bookingId);
  else q = q.lte("next_attempt_at", new Date().toISOString());
  const { data: evs } = await q;
  let sent = 0;
  for (const ev of evs ?? []) {
    // Забираем событие атомарно, чтобы параллельный вызов не отправил его второй раз.
    const { data: got } = await sb.from("push_queue").update({ next_attempt_at: later(2), attempts: ev.attempts + 1 })
      .eq("id", ev.id).eq("state", "pending").eq("attempts", ev.attempts).select("id");
    if (!got?.length) continue;
    const tbl = ev.kind === "order" ? "orders" : "bookings";
    const { data: x } = await sb.from(tbl).select(ev.kind === "order" ? "id,number,status,user_id,tracking_token,fulfillment" : "id,code,status,user_id,tracking_token,booking_date,booking_time").eq("id", ev.ref_id).maybeSingle();
    // Статус успел смениться дальше — устаревший пуш не шлём (клиент получит актуальный).
    if (!x || x.status !== ev.status) { await sb.from("push_queue").update({ state: "skipped", done_at: new Date().toISOString() }).eq("id", ev.id); continue; }
    const col = ev.kind === "order" ? "order_ids" : "booking_ids";
    let sq = sb.from("push_subscriptions").select("id,endpoint,p256dh,auth,failures");
    sq = x.user_id ? sq.or(`user_id.eq.${x.user_id},${col}.cs.{${x.id}}`) : sq.contains(col, [x.id]);
    const { data: subs } = await sq.limit(20);
    if (!subs?.length) { await sb.from("push_queue").update({ state: "skipped", done_at: new Date().toISOString(), last_error: "no subscriptions" }).eq("id", ev.id); continue; }
    const [title, text] = (ev.kind === "order" ? PUSH_ORDER : PUSH_BOOKING)[ev.status] ?? ["TAUFIK", ev.status];
    const isPickupReady = ev.kind === "order" && ev.status === "ready" && x.fulfillment === "pickup";
    const data = ev.kind === "order"
      ? { title: `${title} · №${x.number}`, body: isPickupReady ? "Можно забирать — ждём вас в ресторане." : text, url: `${SITE}order.html?t=${x.tracking_token}`, tag: `order-${x.id}` }
      : { title: `${title} · ${x.code}`, body: `${text} ${new Date(x.booking_date + "T00:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long" })}, ${String(x.booking_time).slice(0, 5)}`, url: `${SITE}booking-status.html?t=${x.tracking_token}`, tag: `booking-${x.id}` };
    let ok = 0, retry = false, err = "";
    for (const s of subs) {
      const r = await webPush(s, data);
      if (r.ok) { ok++; await sb.from("push_subscriptions").update({ last_sent_at: new Date().toISOString(), failures: 0 }).eq("id", s.id); continue; }
      err = `${r.status} ${r.text}`.trim();
      // 404/410 — подписка больше не действует (браузер отписался): удаляем.
      if (r.status === 404 || r.status === 410) await sb.from("push_subscriptions").delete().eq("id", s.id);
      else if (r.status === 0 || r.status === 429 || r.status >= 500) retry = true;
      else await sb.from("push_subscriptions").update({ failures: (s.failures ?? 0) + 1 }).eq("id", s.id);
    }
    sent += ok;
    const final = !retry || ev.attempts + 1 >= 6;
    await sb.from("push_queue").update({
      sent: (ev.sent ?? 0) + ok, last_error: err ? err.slice(0, 300) : null,
      ...(final ? { state: ok || !err ? "sent" : "failed", done_at: new Date().toISOString() } : { next_attempt_at: later(Math.min(2 ** (ev.attempts + 1), 30)) }),
    }).eq("id", ev.id);
  }
  return { sent };
}

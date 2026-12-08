import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { db, tg, h, dt, TOKEN, ROLE, ACTIVE, DELIVERY, settings, staffOf, permsOf, dispatch, refreshOrder, refreshBooking, logAction } from "./lib.ts";

// API для Telegram Mini App TAUFIK.
// Каждый запрос несёт initData от Telegram; подпись проверяется ключом бота (HMAC-SHA256),
// затем по Telegram ID находится сотрудник и проверяются его права. Секреты в браузер не попадают.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const J = (s: number, b: unknown) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(key: ArrayBuffer | Uint8Array, data: string) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
async function verify(initData: string): Promise<any | null> {
  if (!initData || initData.length > 4096) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), TOKEN);
  const calc = hex(await hmac(secret, check));
  if (calc.length !== hash.length) return null;
  let diff = 0;
  for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff) return null;
  const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
  if (!(age < 86400)) return null; // сессия Mini App старше суток — открыть заново
  try { return JSON.parse(p.get("user") ?? "null"); } catch { return null; }
}

const PERMS = ["orders.view", "orders.manage", "orders.kitchen", "orders.delivery", "payments", "pii",
  "bookings.view", "bookings.manage", "history", "analytics", "settings", "staff"];
const ROLES = ["owner", "admin", "manager", "staff"];
const EVENTS = ["order_new", "order_status", "order_cancel", "payment", "booking_new", "booking_status", "booking_payment", "booking_prep"];
const GROUPS: Record<string, string[]> = {
  new: ["new"], work: ["confirmed", "cooking", "ready"], delivery: DELIVERY, active: ACTIVE,
  done: ["completed"], cancelled: ["cancelled"], all: [],
};
const uuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/.test(s) ? s : null;
const safeQ = (s: unknown) => String(s ?? "").replace(/[,()%*\\]/g, " ").trim().slice(0, 60);
const day = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return J(405, { error: "method" });
  if (!TOKEN) return J(503, { error: "not_configured" });
  let b: any;
  try { b = await req.json(); } catch { return J(400, { error: "bad_json" }); }
  const user = await verify(String(b?.initData ?? ""));
  if (!user?.id) return J(401, { error: "auth" });
  const sb = db();
  const st = await staffOf(sb, Number(user.id));
  if (!st) return J(403, { error: "not_staff", telegram_id: user.id });
  const P = await permsOf(sb, st.chat_id);
  const need = (p: string) => { if (!P.has(p)) throw new Forbidden(); };
  const a = String(b?.action ?? "");
  try {
    const r = await handle(sb, st, P, need, a, b ?? {});
    return J(200, r);
  } catch (e) {
    if (e instanceof Forbidden) return J(403, { error: "forbidden" });
    if (e instanceof Bad) return J(422, { error: e.message });
    console.error("tg-app", a, e);
    return J(500, { error: "server" });
  }
});
class Forbidden extends Error {}
class Bad extends Error {}

const piiMask = (o: any, pii: boolean) => pii ? o : { ...o, customer_phone: null, address: o.address ? "скрыто" : null, guest_phone: null, payer_name: o.payer_name ? "скрыто" : null };
// Настройки бизнеса, которые можно менять из Mini App: ключ → проверка значения.
const int = (lo: number, hi: number) => (v: string) => /^\d+$/.test(v) && +v >= lo && +v <= hi;
const BIZ: Record<string, (v: string) => boolean> = {
  prepay_percent: int(0, 100), booking_preorder_required: int(0, 1), booking_payment_minutes: int(10, 1440),
  booking_free_cancel_hours: int(0, 168), booking_min_lead_minutes: int(0, 2880), booking_max_days: int(1, 365),
  booking_slot_minutes: int(15, 120), pack_fee_enabled: int(0, 1),
  pack_fee_tiers: (v) => /^\d{1,6}(,\d{1,6}){0,29}$/.test(v) && v.split(",").map(Number).every((x, i, a) => i === 0 || x >= a[i - 1]),
  booking_terms: (v) => v.trim().length >= 20 && v.length <= 4000,
  kaspi_pay_url: (v) => /^https:\/\/(pay\.)?kaspi\.kz\/\S+$/.test(v),
};
const BOOKING_COLS = "id,code,guest_name,guest_phone,payer_name,booking_date,booking_time,guests,comment,wishes,kitchen_comment,status,created_at,subtotal,prepay_amount,rest_amount,payment_status,payment_due_at,prep_time,prep_status,attendance,refund_amount,refund_note,cancelled_by";

async function handle(sb: any, st: any, P: Set<string>, need: (p: string) => void, a: string, b: any): Promise<unknown> {
  const pii = P.has("pii");
  switch (a) {
    case "me": {
      const s = await settings(sb);
      return { me: { id: st.chat_id, name: st.display_name, username: st.username, role: st.role, role_name: ROLE[st.role], notify: st.notify },
        perms: [...P], bot: s.bot_username ?? null };
    }
    case "stats": {
      need("orders.view");
      const { data } = await sb.rpc("tg_stats");
      const x = data ?? {};
      if (!P.has("analytics")) { delete x.revenue_today; }
      else {
        // Для карточки «Аналитика» на главной: аудитория сайта и выручка по дням за последние 7 дней.
        // 14 дней: текущая неделя для графика и предыдущая — для динамики.
        const wk = new Date(Date.now() + 5 * 3600e3 - 13 * 864e5).toISOString().slice(0, 10) + "T00:00:00+05:00";
        const [{ data: au }, { data: an }] = await Promise.all([sb.rpc("tg_audience"), sb.rpc("tg_analytics", { p_from: wk, p_to: new Date(Date.now() + 60_000).toISOString() })]);
        x.audience = au ?? null; x.week = an?.days ?? [];
      }
      if (!P.has("bookings.view")) { delete x.bookings_new; delete x.bookings_today; }
      if (!P.has("payments")) { delete x.pay_check; delete x.refunds; }
      const { data: recent } = await sb.from("orders").select("id,number,status,total,fulfillment,customer_name,created_at,payment_status")
        .in("status", ACTIVE).order("created_at", { ascending: true }).limit(8);
      // Новые события для подсветки карточек: ключи реальных записей. Панель помнит, какие уже просмотрены.
      // Ключ доставки включает статус: каждый новый этап доставки — отдельное событие.
      const k8 = (id: string) => String(id).slice(0, 8);
      const canBk = P.has("bookings.view"), canKt = P.has("orders.kitchen") || canBk;
      const tday = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Almaty" });
      const tmr = new Date(Date.parse(tday + "T12:00:00Z") + 864e5).toISOString().slice(0, 10);
      const none = Promise.resolve({ data: [] as any[] });
      const [eo, ed, eb, ep, ek] = await Promise.all([
        sb.from("orders").select("id").eq("status", "new").order("created_at", { ascending: false }).limit(40),
        sb.from("orders").select("id,status").in("status", ["courier_assigned", "picked_up", "delivering", "delivered"]).order("updated_at", { ascending: false }).limit(40),
        canBk ? sb.from("bookings").select("id").eq("status", "new").order("created_at", { ascending: false }).limit(40) : none,
        P.has("payments") ? sb.from("bookings").select("id").eq("payment_status", "payment_processing").limit(40) : none,
        canKt ? sb.from("bookings").select("id,booking_items!inner(booking_id)").in("status", ["new", "confirmed"]).eq("prep_status", "waiting")
          .gte("booking_date", tday).lte("booking_date", tmr).limit(40) : none,
      ]);
      const ev: Record<string, string[]> = {
        or: (eo.data ?? []).map((r: any) => k8(r.id)),
        dl: (ed.data ?? []).map((r: any) => k8(r.id) + ":" + r.status.slice(0, 3)),
      };
      if (canBk) ev.bk = (eb.data ?? []).map((r: any) => k8(r.id));
      if (P.has("payments")) ev.pay = (ep.data ?? []).map((r: any) => k8(r.id));
      if (canKt) ev.kt = [...new Set<string>((ek.data ?? []).map((r: any) => k8(r.id)))];
      return { stats: x, recent: recent ?? [], ev };
    }
    case "orders": {
      need("orders.view");
      const g = GROUPS[b.group] ? b.group : "active";
      if ((g === "done" || g === "cancelled" || g === "all") && !P.has("history")) need("history");
      const page = Math.max(0, Math.min(200, Number(b.page) || 0)), size = 30;
      let q = sb.from("orders").select("id,number,status,total,fulfillment,customer_name,customer_phone,address,created_at,payment_status,payment_method,courier_name", { count: "exact" });
      if (GROUPS[g].length) q = q.in("status", GROUPS[g]);
      if (b.fulfillment === "delivery" || b.fulfillment === "pickup") q = q.eq("fulfillment", b.fulfillment);
      const s = safeQ(b.q);
      if (s) {
        const n = s.replace(/^#/, "");
        q = /^\d{1,7}$/.test(n) ? q.or(`number.eq.${n},customer_phone.ilike.%${n}%`) : q.ilike("customer_name", `%${s}%`);
      }
      const from = day(b.from), to = day(b.to);
      if (from) q = q.gte("created_at", from + "T00:00:00+05:00");
      if (to) q = q.lte("created_at", to + "T23:59:59+05:00");
      q = q.order("created_at", { ascending: g !== "done" && g !== "cancelled" && g !== "all" }).range(page * size, page * size + size - 1);
      const { data, count, error } = await q;
      if (error) throw error;
      return { items: (data ?? []).map((o: any) => piiMask(o, pii)), total: count ?? 0, page, size };
    }
    case "order": {
      need("orders.view");
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const { data: o } = await sb.from("orders").select("*").eq("id", id).maybeSingle();
      if (!o) throw new Bad("not_found");
      const { data: items } = await sb.from("order_items").select("item_name,qty,price").eq("order_id", id).order("item_name");
      const { data: hist } = await sb.from("order_status_history").select("kind,from_value,to_value,actor_type,actor_name,reason,created_at")
        .eq("order_id", id).order("created_at", { ascending: true });
      delete o.tracking_token;
      return { order: piiMask(o, pii), items: items ?? [], history: hist ?? [] };
    }
    case "order_status": {
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const kind = b.kind === "payment" ? "payment" : "status";
      const to = String(b.to ?? "").slice(0, 30);
      const { data: r, error } = await sb.rpc("tg_set_order_status", { p_chat: st.chat_id, p_order: id, p_kind: kind, p_to: to,
        p_reason: b.reason ? String(b.reason).slice(0, 300) : null, p_source: "miniapp" });
      if (error) throw error;
      const res = r?.[0] ?? { ok: false, code: "error" };
      if (res.ok) { await dispatch(sb, { orderId: id }); await refreshOrder(sb, id); }
      return res;
    }
    case "courier": {
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const name = String(b.name ?? "").trim().slice(0, 80), phone = String(b.phone ?? "").replace(/[^\d+]/g, "").slice(0, 20);
      if (!name) throw new Bad("name");
      const { data: r, error } = await sb.rpc("tg_set_courier", { p_chat: st.chat_id, p_order: id, p_name: name, p_phone: phone, p_source: "miniapp" });
      if (error) throw error;
      const res = r?.[0] ?? { ok: false, code: "error" };
      if (res.ok) { await dispatch(sb, { orderId: id }); await refreshOrder(sb, id); }
      return res;
    }
    case "bookings": {
      need("bookings.view");
      const from = day(b.from), to = day(b.to);
      let q = sb.from("bookings").select(BOOKING_COLS);
      if (from) q = q.gte("booking_date", from);
      if (to) q = q.lte("booking_date", to);
      if (["new", "confirmed", "declined", "cancelled"].includes(b.status)) q = q.eq("status", b.status);
      if (b.payment === "check") q = q.in("payment_status", ["payment_processing", "refund_pending"]);
      const { data, error } = await q.order("booking_date").order("booking_time").limit(300);
      if (error) throw error;
      return { items: (data ?? []).map((x: any) => piiMask(x, pii)) };
    }
    case "booking": {
      if (!P.has("bookings.view") && !P.has("orders.kitchen")) throw new Forbidden();
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const { data: bk } = await sb.from("bookings").select(BOOKING_COLS).eq("id", id).maybeSingle();
      if (!bk) throw new Bad("not_found");
      const { data: items } = await sb.from("booking_items").select("item_name,qty,price").eq("booking_id", id).order("item_name");
      const { data: pays } = P.has("payments") || P.has("bookings.view")
        ? await sb.from("payments").select("ref,amount,status,received_amount,refund_amount,claimed_at,confirmed_at,confirmed_by,expires_at,note,created_at")
          .eq("booking_id", id).order("created_at") : { data: [] };
      const { data: hist } = await sb.from("staff_actions").select("at,actor_name,source,action").eq("entity", "booking").eq("entity_id", id).order("at");
      return { booking: piiMask(bk, pii), items: items ?? [], payments: pays ?? [], history: hist ?? [] };
    }
    case "booking_action": {
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const act = String(b.op ?? "");
      if (!["payment", "retry", "attendance", "prep"].includes(act)) throw new Bad("op");
      const amount = b.amount == null || b.amount === "" ? null : Math.floor(Number(b.amount));
      if (amount != null && !(amount >= 0 && amount <= 10_000_000)) throw new Bad("amount");
      const { data: r, error } = await sb.rpc("tg_booking_action", { p_chat: st.chat_id, p_booking: id, p_action: act,
        p_to: String(b.to ?? "").slice(0, 30), p_amount: amount, p_note: b.note ? String(b.note).slice(0, 300) : null, p_source: "miniapp" });
      if (error) throw error;
      const res = r?.[0] ?? { ok: false, code: "error" };
      if (res.ok) { await dispatch(sb, { bookingId: id }); await refreshBooking(sb, id); }
      return res;
    }
    case "kitchen": {
      if (!P.has("orders.kitchen") && !P.has("bookings.view")) throw new Forbidden();
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Almaty" });
      const { data: bs } = await sb.from("bookings").select("id,code,guest_name,guests,booking_date,booking_time,prep_time,prep_status,kitchen_comment,status,payment_status")
        .in("status", ["new", "confirmed"]).not("prep_time", "is", null).gte("booking_date", today).order("booking_date").order("prep_time").limit(100);
      const ids = (bs ?? []).map((x: any) => x.id);
      const { data: its } = ids.length ? await sb.from("booking_items").select("booking_id,item_name,qty").in("booking_id", ids) : { data: [] };
      const by: Record<string, any[]> = {};
      for (const i of its ?? []) (by[i.booking_id] ??= []).push({ item_name: i.item_name, qty: i.qty });
      return { items: (bs ?? []).map((x: any) => ({ ...x, dishes: by[x.id] ?? [] })) };
    }
    case "delivery_fee": {
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const fee = Math.floor(Number(b.fee));
      if (!(fee >= 0 && fee <= 100000)) throw new Bad("fee");
      const { data: r, error } = await sb.rpc("tg_set_delivery_fee", { p_chat: st.chat_id, p_order: id, p_fee: fee, p_source: "miniapp" });
      if (error) throw error;
      const res = r?.[0] ?? { ok: false, code: "error" };
      if (res.ok) await refreshOrder(sb, id);
      return res;
    }
    case "biz_settings": {
      need("settings");
      const { data } = await sb.from("settings").select("key,value").in("key", Object.keys(BIZ));
      return { values: Object.fromEntries((data ?? []).map((x: any) => [x.key, x.value])) };
    }
    case "biz_settings_set": {
      need("settings");
      const key = String(b.key ?? ""), value = String(b.value ?? "").trim();
      if (!BIZ[key] || !BIZ[key](value)) throw new Bad("value");
      await sb.from("settings").upsert({ key, value });
      // Новый текст условий предоплаты → новая версия: у каждой брони хранится версия, с которой согласился гость.
      if (key === "booking_terms") await sb.from("settings").upsert({ key: "booking_terms_version", value: new Date().toISOString().slice(0, 16).replace("T", " ") });
      await logAction(sb, st, "miniapp", "setting", "settings", key, { value: value.slice(0, 200) });
      return { ok: true };
    }
    case "booking_status": {
      const id = uuid(b.id); if (!id) throw new Bad("id");
      const { data: r, error } = await sb.rpc("tg_set_booking_status", { p_chat: st.chat_id, p_booking: id, p_to: String(b.to ?? ""), p_source: "miniapp" });
      if (error) throw error;
      const res = r?.[0] ?? { ok: false, code: "error" };
      if (res.ok) { await dispatch(sb, { bookingId: id }); await refreshBooking(sb, id); }
      return res;
    }
    case "log": {
      need("history");
      const page = Math.max(0, Math.min(200, Number(b.page) || 0)), size = 40;
      let q = sb.from("staff_actions").select("id,at,actor_name,actor_role,source,action,entity,entity_id,details").order("at", { ascending: false });
      if (b.entity === "order" || b.entity === "booking" || b.entity === "staff" || b.entity === "telegram_settings") q = q.eq("entity", b.entity);
      const { data } = await q.range(page * size, page * size + size - 1);
      // Номера заказов для читаемости журнала
      const ids = [...new Set((data ?? []).filter((x: any) => x.entity === "order").map((x: any) => x.entity_id))];
      const { data: os } = ids.length ? await sb.from("orders").select("id,number").in("id", ids) : { data: [] };
      const num = Object.fromEntries((os ?? []).map((o: any) => [o.id, o.number]));
      const bids = [...new Set((data ?? []).filter((x: any) => x.entity === "booking").map((x: any) => x.entity_id))];
      const { data: bs } = bids.length ? await sb.from("bookings").select("id,code").in("id", bids) : { data: [] };
      const code = Object.fromEntries((bs ?? []).map((o: any) => [o.id, o.code]));
      return { items: (data ?? []).map((x: any) => ({ ...x, ref: x.entity === "order" ? num[x.entity_id] : x.entity === "booking" ? code[x.entity_id] : null })), page, size };
    }
    case "analytics": {
      need("analytics");
      const from = day(b.from), to = day(b.to);
      if (!from || !to) throw new Bad("dates");
      const pf = from + "T00:00:00+05:00", pt = to + "T23:59:59.999+05:00";
      const [{ data }, { data: au }, { data: mo }] = await Promise.all([sb.rpc("tg_analytics", { p_from: pf, p_to: pt }),
        sb.rpc("tg_audience", { p_from: pf, p_to: pt }), sb.rpc("tg_analytics_more", { p_from: pf, p_to: pt })]);
      return { data: data ? { ...data, audience: au ?? null, more: mo ?? null } : data };
    }
    case "settings": {
      need("settings");
      const s = await settings(sb);
      const ev: Record<string, { personal: boolean; group: boolean }> = {};
      for (const e of EVENTS) ev[e] = { personal: (s["n_p_" + e] ?? "1") !== "0", group: (s["n_g_" + e] ?? "0") === "1" };
      return { events: ev, group: { id: s.group_chat_id || null, title: s.group_title || null, pii: s.group_pii !== "0" },
        bot: s.bot_username ?? null, miniapp_url: s.miniapp_url ?? null };
    }
    case "settings_set": {
      need("settings");
      let key: string | null = null, value: string | null = null;
      if (EVENTS.includes(b.event) && (b.target === "personal" || b.target === "group")) {
        key = (b.target === "personal" ? "n_p_" : "n_g_") + b.event; value = b.value ? "1" : "0";
      } else if (b.key === "group_pii") { key = "group_pii"; value = b.value ? "1" : "0"; }
      else if (b.key === "group_unlink") { key = "group_chat_id"; value = ""; }
      if (!key) throw new Bad("key");
      await sb.from("telegram_settings").upsert({ key, value, updated_at: new Date().toISOString() });
      await logAction(sb, st, "miniapp", "setting", "telegram_settings", key, { value });
      return { ok: true };
    }
    case "my_notify": {
      const v = !!b.value;
      await sb.from("staff_telegram").update({ notify: v, updated_at: new Date().toISOString() }).eq("chat_id", st.chat_id);
      await logAction(sb, st, "miniapp", v ? "notify_on" : "notify_off", "staff", String(st.chat_id));
      return { ok: true };
    }
    case "test": {
      need("settings");
      const s = await settings(sb);
      const text = `📨 <b>Тестовое сообщение TAUFIK</b>\nОтправил: ${h(st.display_name ?? "")} (Mini App), ${dt(new Date().toISOString())}\nЕсли вы это видите — связь работает.`;
      const me = await tg("sendMessage", { chat_id: st.chat_id, text, parse_mode: "HTML" });
      let group: string = "not_linked";
      if (s.group_chat_id) {
        const r = await tg("sendMessage", { chat_id: Number(s.group_chat_id), text, parse_mode: "HTML" });
        group = r.ok ? "ok" : String(r.data?.description ?? "error");
      }
      await logAction(sb, st, "miniapp", "test_message", "telegram", null, { personal: me.ok, group });
      return { personal: me.ok ? "ok" : String(me.data?.description ?? "error"), group };
    }
    case "staff": {
      need("staff");
      const { data } = await sb.from("staff_telegram").select("chat_id,display_name,username,role,permissions,active,notify,started,created_at")
        .order("created_at");
      const out = [];
      for (const x of data ?? []) {
        const { data: ps } = await sb.rpc("tg_perms", { p_chat: x.chat_id });
        out.push({ ...x, effective: x.active ? ps ?? [] : [] });
      }
      return { items: out, roles: ROLES.map((r) => ({ id: r, name: ROLE[r] })), perms: PERMS };
    }
    case "staff_save": {
      need("staff");
      const id = Math.floor(Number(b.chat_id));
      if (!(id > 0 && id < 1e13)) throw new Bad("telegram_id");
      const role = ROLES.includes(b.role) ? b.role : "staff";
      const perms: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(b.permissions ?? {})) if (PERMS.includes(k) && typeof v === "boolean") perms[k] = v;
      const { data: cur } = await sb.from("staff_telegram").select("role,active").eq("chat_id", id).maybeSingle();
      // Назначать и менять владельцев может только владелец.
      if ((role === "owner" || cur?.role === "owner") && st.role !== "owner") throw new Forbidden();
      if (id === st.chat_id && role !== st.role) throw new Bad("self_role");
      if (id === st.chat_id && perms.staff === false) throw new Bad("self_role");
      const name = String(b.name ?? "").trim().slice(0, 80) || null;
      const row: Record<string, unknown> = { chat_id: id, role, permissions: perms, active: true, updated_at: new Date().toISOString() };
      if (name || !cur) row.display_name = name;
      if (!cur) row.started = false; // напишет боту — начнёт получать уведомления
      await sb.from("staff_telegram").upsert(row);
      await logAction(sb, st, "miniapp", cur ? (cur.active ? "staff_update" : "staff_restore") : "staff_add", "staff", String(id), { role, permissions: perms });
      return { ok: true };
    }
    case "staff_remove": {
      need("staff");
      const id = Math.floor(Number(b.chat_id));
      if (id === st.chat_id) throw new Bad("self");
      const { data: cur } = await sb.from("staff_telegram").select("role").eq("chat_id", id).maybeSingle();
      if (!cur) throw new Bad("not_found");
      if (cur.role === "owner" && st.role !== "owner") throw new Forbidden();
      await sb.from("staff_telegram").update({ active: false, updated_at: new Date().toISOString() }).eq("chat_id", id);
      await logAction(sb, st, "miniapp", "staff_remove", "staff", String(id));
      return { ok: true };
    }
    default:
      throw new Bad("action");
  }
}

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { customerAuthRequired, customerOf, db, dispatch } from "./lib.ts";

// Публичная точка: гость создаёт бронь (с предзаказом блюд).
// Если гость вошёл в аккаунт (JWT в Authorization), бронь привязывается к его user_id;
// при customer_auth_required = 1 бронировать без входа нельзя.
// Цены, сумма предзаказа и предоплата считаются в базе (create_booking_preorder), суммам из браузера не доверяем.
// Повтор запроса с тем же client_request_id возвращает ту же бронь, а не создаёт вторую.
const ALLOWED_ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";
const cors = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: cors });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });
  let b: Record<string, any>;
  try { b = await req.json(); } catch { return reply(400, { error: "bad_json" }); }

  // Ловушка для ботов: скрытое поле заполняют только они.
  if (typeof b.website === "string" && b.website.trim() !== "") return reply(200, { ok: true, code: "XXXXXX" });

  const phone = String(b.phone ?? "").replace(/[^\d+]/g, "");
  const items = Array.isArray(b.items) ? b.items.slice(0, 40).map((i: any) => ({ name: String(i?.name ?? "").slice(0, 120), qty: Math.floor(Number(i?.qty)) || 0 })) : [];
  if (items.some((i: any) => i.qty < 1 || i.qty > 99)) return reply(400, { error: "items" });
  const req_id = typeof b.client_request_id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(b.client_request_id) ? b.client_request_id : null;

  const sb = db();
  const me = await customerOf(sb, req);
  if (!me && await customerAuthRequired(sb)) return reply(401, { error: "auth" });
  // Антиспам по самой таблице броней (повтор того же запроса лимитом не считается).
  if (!req_id || !(await sb.from("bookings").select("id").eq("client_request_id", req_id).maybeSingle()).data) {
    const hourAgo = new Date(Date.now() - 3600_000).toISOString(), minAgo = new Date(Date.now() - 60_000).toISOString();
    const [perPhone, global] = await Promise.all([
      sb.from("bookings").select("id", { count: "exact", head: true }).eq("guest_phone", phone).gte("created_at", hourAgo),
      sb.from("bookings").select("id", { count: "exact", head: true }).gte("created_at", minAgo),
    ]);
    if ((perPhone.count ?? 0) >= 3 || (global.count ?? 0) >= 30) return reply(429, { error: "too_many_requests" });
  }

  const s = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
  const { data, error } = await sb.rpc("create_booking_preorder", { p: {
    name: s(b.name, 80), phone, payer_name: s(b.payer_name, 80), date: s(b.date, 10), time: s(b.time, 5),
    guests: Number(b.guests), items, prep_time: s(b.prep_time, 5), kitchen_comment: s(b.kitchen_comment, 500),
    wishes: s(b.wishes, 500), comment: s(b.comment, 500), terms_accepted: b.terms_accepted === true,
    terms_version: s(b.terms_version, 40), client_request_id: req_id,
  } });
  if (error || !data) { console.error("create_booking_preorder", error?.message); return reply(500, { error: "save_failed" }); }
  if (!data.ok) return reply(400, { error: data.error, item: data.item ?? undefined });

  if (me && data.token) await sb.from("bookings").update({ user_id: me.id }).eq("tracking_token", data.token).is("user_id", null);
  // Уведомление поставлено в очередь триггером; отправляем сразу, при сбое Telegram повторит минутная задача.
  if (!data.repeat) {
    const { data: bk } = await sb.from("bookings").select("id").eq("tracking_token", data.token).maybeSingle();
    if (bk) {
      const p = dispatch(sb, { bookingId: bk.id }).catch((e) => console.error("dispatch", e));
      try { (globalThis as any).EdgeRuntime.waitUntil(p); } catch { await p; }
    }
  }
  return reply(200, { ok: true, code: data.code, token: data.token, subtotal: data.subtotal, prepay: data.prepay, rest: data.rest, due_at: data.due_at });
});

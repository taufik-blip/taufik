import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { db, dispatch } from "./lib.ts";

// Публичная точка для гостя:
//  • {token}            — страница брони по личной ссылке (бронь, предзаказ, оплата, условия);
//  • {token, action}    — «Я оплатил» (claim), новая попытка оплаты (retry), отмена (cancel);
//  • {code, phone}      — старый поиск по коду и телефону (ответ одинаковый, если не совпало).
// «Я оплатил» только переводит платёж в «проверяется»: оплату подтверждает сотрудник, сверив поступление в Kaspi.
const ALLOWED_ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";
const cors = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: cors });
const NF = () => reply(404, { error: "not_found" });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return reply(405, { error: "method_not_allowed" });
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return reply(400, { error: "bad_json" }); }
  const sb = db();

  const token = String(b.token ?? "");
  if (!token) {
    const code = String(b.code ?? "").trim().toUpperCase();
    const digits = String(b.phone ?? "").replace(/\D/g, "");
    if (!/^[A-Z0-9]{6}$/.test(code) || digits.length < 10) return NF();
    const { data } = await sb.from("bookings").select("guest_phone,booking_date,booking_time,guests,status,payment_status,tracking_token").eq("code", code).maybeSingle();
    const tail = (s: string) => s.replace(/\D/g, "").slice(-10);
    if (!data || tail(data.guest_phone) !== digits.slice(-10)) return NF();
    return reply(200, { status: data.status, date: data.booking_date, time: String(data.booking_time).slice(0, 5), guests: data.guests,
      payment_status: data.payment_status, token: data.tracking_token });
  }
  if (!/^[0-9a-f]{32,64}$/.test(token)) return NF();

  const { data: bk } = await sb.from("bookings").select("id").eq("tracking_token", token).maybeSingle();
  if (!bk) return NF();
  const action = String(b.action ?? "");
  let result: unknown = null;
  if (action) {
    if (!["claim", "retry", "cancel"].includes(action)) return reply(400, { error: "action" });
    const { data: r, error } = await sb.rpc("guest_booking_action", { p_token: token, p_action: action });
    if (error) { console.error("guest_booking_action", error.message); return reply(500, { error: "server" }); }
    result = r?.[0] ?? { ok: false, code: "error" };
    if ((result as any).ok) {
      const p = dispatch(sb, { bookingId: bk.id }).catch((e) => console.error("dispatch", e));
      try { (globalThis as any).EdgeRuntime.waitUntil(p); } catch { await p; }
    }
  }

  const { data: x } = await sb.from("bookings").select("code,guest_name,payer_name,booking_date,booking_time,guests,status,prep_time,kitchen_comment,wishes,comment,subtotal,prepay_percent,prepay_amount,rest_amount,payment_status,payment_due_at,terms_version,terms_accepted_at,attendance,refund_amount,refund_note,cancelled_by,created_at")
    .eq("id", bk.id).single();
  const { data: items } = await sb.from("booking_items").select("item_name,qty,price").eq("booking_id", bk.id).order("item_name");
  const { data: pay } = await sb.from("payments").select("ref,amount,status,expires_at,claimed_at,confirmed_at").eq("booking_id", bk.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
  const { data: st } = await sb.from("settings").select("key,value").in("key", ["kaspi_pay_url", "booking_terms", "booking_free_cancel_hours", "phone"]);
  const S = Object.fromEntries((st ?? []).map((r: any) => [r.key, r.value]));
  return reply(200, {
    result, booking: { ...x, booking_time: String(x.booking_time).slice(0, 5), prep_time: x.prep_time ? String(x.prep_time).slice(0, 5) : null },
    items: items ?? [], payment: pay ?? null,
    pay_url: S.kaspi_pay_url || null, terms: S.booking_terms || null, free_cancel_hours: Number(S.booking_free_cancel_hours || 24), phone: S.phone || null,
  });
});

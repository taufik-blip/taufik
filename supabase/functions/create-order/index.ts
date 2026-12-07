import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { db, dispatch } from "./lib.ts";

// Creates an order from the website. Prices are taken from the database, never from the browser.
// Optional: `promo` (code) applies a discount; `preview: true` only calculates the total without creating anything.
// After the order is saved, an "order_new" event is queued and delivered to Telegram right away;
// if Telegram is unavailable, the minute job retries it.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const J = (s: number, b: unknown) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return J(405, { error: "method" });
  let b: any;
  try { b = await req.json(); } catch { return J(400, { error: "bad_json" }); }

  const preview = b?.preview === true;
  const promoCode = String(b?.promo ?? "").trim().slice(0, 30);
  const name = String(b?.name ?? "").trim().slice(0, 80);
  const phone = String(b?.phone ?? "").trim().slice(0, 30);
  const fulfillment = b?.fulfillment === "delivery" ? "delivery" : "pickup";
  const address = String(b?.address ?? "").trim().slice(0, 300);
  const comment = String(b?.comment ?? "").trim().slice(0, 500);
  const pm = String(b?.payment_method ?? "").trim().slice(0, 30) || null;
  if (!preview) {
    if (!name || phone.replace(/\D/g, "").length < 7) return J(422, { error: "contact" });
    if (fulfillment === "delivery" && address.length < 5) return J(422, { error: "address" });
  }

  const raw = Array.isArray(b?.items) ? b.items : [];
  if (!raw.length || raw.length > 40) return J(422, { error: "items" });
  const qtys = new Map<string, number>();
  for (const it of raw) {
    const n = String(it?.name ?? "").trim();
    const q = Math.floor(Number(it?.qty));
    if (!n || !(q >= 1 && q <= 99)) return J(422, { error: "items" });
    qtys.set(n, Math.min(99, (qtys.get(n) ?? 0) + q));
  }

  const sb = db();
  if (!preview) {
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const { count } = await sb.from("orders").select("id", { count: "exact", head: true })
      .eq("customer_phone", phone).gte("created_at", since);
    if ((count ?? 0) >= 5) return J(429, { error: "rate" });
  }

  const names = [...qtys.keys()];
  const { data: menu, error: me } = await sb.from("menu_items")
    .select("name,price,menu_categories!inner(is_visible)")
    .eq("status", "visible").eq("menu_categories.is_visible", true).in("name", names);
  if (me) return J(500, { error: "menu" });
  const price = new Map<string, number | null>();
  for (const m of menu ?? []) if (!price.has(m.name)) price.set(m.name, m.price);
  const missing = names.filter((n) => !price.has(n));
  if (missing.length) return J(422, { error: "unavailable", items: missing });

  let total = 0;
  const rows = names.map((n) => {
    const p = price.get(n) ?? null;
    const q = qtys.get(n)!;
    if (p != null) total += p * q;
    return { item_name: n, price: p, qty: q };
  });

  // Promo code: validated on the server only. Preview does not use up the code.
  let discount = 0;
  let applied: string | null = null;
  if (promoCode) {
    const { data: pr, error: pe } = await sb.rpc("apply_promo", { p_code: promoCode, p_subtotal: total, p_commit: !preview });
    const r = Array.isArray(pr) ? pr[0] : pr;
    if (pe || !r) return J(500, { error: "promo" });
    if (!r.valid) return J(422, { error: "promo", reason: r.reason });
    discount = Number(r.discount) || 0;
    applied = r.applied_code ?? null;
  }
  if (preview) return J(200, { ok: true, preview: true, subtotal: total, discount, total: total - discount, promo: applied });

  const undoPromo = async () => {
    if (!applied) return;
    const { data: c } = await sb.from("promo_codes").select("used_count").eq("code", applied).maybeSingle();
    if (c) await sb.from("promo_codes").update({ used_count: Math.max(0, c.used_count - 1) }).eq("code", applied);
  };

  const { data: o, error: oe } = await sb.from("orders").insert({
    customer_name: name, customer_phone: phone, fulfillment,
    address: fulfillment === "delivery" ? address : null,
    comment: comment || null, total: total - discount, payment_method: pm,
    payment_status: pm === "kaspi" ? "check" : "unpaid",
    promo_code: applied, discount,
  }).select("id,number,tracking_token").single();
  if (oe || !o) { await undoPromo(); return J(500, { error: "create" }); }

  const { error: ie } = await sb.from("order_items").insert(rows.map((r) => ({ ...r, order_id: o.id })));
  if (ie) {
    await sb.from("orders").delete().eq("id", o.id);
    await undoPromo();
    return J(500, { error: "create" });
  }
  await sb.from("order_status_history").insert({ order_id: o.id, kind: "status", from_value: null, to_value: "new", actor_type: "customer" });

  // Событие «новый заказ» в очередь и сразу отправка (не задерживает ответ клиенту).
  await sb.from("notifications_outbox").insert({ order_id: o.id, kind: "order_new", message: "" });
  await sb.from("orders").update({ notified_at: new Date().toISOString() }).eq("id", o.id);
  const p = dispatch(sb, { orderId: o.id }).catch((e) => console.error("dispatch", e));
  try { (globalThis as any).EdgeRuntime.waitUntil(p); } catch { await p; }

  // The tracking token goes only to the customer, never to Telegram.
  return J(200, { ok: true, number: o.number, tracking_token: o.tracking_token, total: total - discount, discount });
});

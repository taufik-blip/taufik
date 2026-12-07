import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Public order tracking. Access is by a long random token only; no personal data is returned.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const J = (s: number, b: unknown) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  let t = new URL(req.url).searchParams.get("t");
  if (!t && req.method === "POST") { try { t = (await req.json())?.t; } catch { /* ignore */ } }
  if (!t || !/^[0-9a-f]{64}$/.test(t)) return J(404, { error: "not_found" });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: o } = await sb.from("orders")
    .select("id,number,status,payment_status,fulfillment,total,subtotal,discount,pack_fee,pack_count,delivery_fee,courier_name,rejected_reason,created_at,updated_at,order_items(item_name,qty,price)")
    .eq("tracking_token", t).maybeSingle();
  if (!o) return J(404, { error: "not_found" });
  const { data: hs } = await sb.from("order_status_history").select("kind,to_value,created_at").eq("order_id", o.id).order("created_at");
  const { id: _id, ...pub } = o as any;
  // Имя курьера показываем гостю только когда он назначен (без телефона).
  return J(200, { ...pub, history: hs ?? [] });
});

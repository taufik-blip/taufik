import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Webhook } from "npm:standardwebhooks@1.0.0";
import { createClient } from "npm:@supabase/supabase-js@2";

// Хук Supabase Auth «Send SMS»: отправляет одноразовый код входа через казахстанского SMS-провайдера.
// Подключается в Dashboard → Authentication → Hooks → Send SMS → HTTPS → URL этой функции.
// Нужен, если встроенные провайдеры Supabase (Twilio, MessageBird, Vonage, Textlocal) не подходят.
//
// Секреты (Dashboard → Edge Functions → Secrets), в коде их нет:
//   SEND_SMS_HOOK_SECRET   — секрет хука из Dashboard (вида v1,whsec_…)
//   SMS_PROVIDER           — mobizon | smsc
//   MOBIZON_API_KEY        — для Mobizon (mobizon.kz)
//   SMSC_LOGIN, SMSC_PASSWORD — для SMSC (smsc.kz)
//   SMS_SENDER             — необязательно: согласованное имя отправителя (например TAUFIK)
//   SMS_MAX_PER_HOUR       — необязательно: максимум SMS на один номер в час (по умолчанию 5)
//
// Код никогда не пишется в журнал и не возвращается в ответе.

const J = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (code: number, message: string) => J(code, { error: { http_code: code, message } });

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return fail(405, "method");
  const secret = (Deno.env.get("SEND_SMS_HOOK_SECRET") ?? "").replace(/^v1,whsec_/, "");
  if (!secret) return fail(500, "SMS hook is not configured");

  const raw = await req.text();
  let p: any;
  try {
    p = new Webhook(secret).verify(raw, Object.fromEntries(req.headers));
  } catch {
    return fail(401, "invalid signature");
  }
  const phone = String(p?.user?.phone ?? "").replace(/\D/g, "");
  const otp = String(p?.sms?.otp ?? "");
  if (!/^\d{11,15}$/.test(phone) || !/^\d{4,10}$/.test(otp)) return fail(400, "bad payload");

  // Ограничение частоты на номер (дополнительно к лимитам самого Supabase Auth).
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const maxHour = Number(Deno.env.get("SMS_MAX_PER_HOUR") ?? 5) || 5;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { data: recent } = await sb.from("auth_sms_log").select("sent_at").eq("phone", phone).gte("sent_at", since)
    .order("sent_at", { ascending: false });
  if ((recent?.length ?? 0) >= maxHour) return fail(429, "Слишком много SMS на этот номер. Попробуйте через час.");
  if (recent?.[0] && Date.now() - new Date(recent[0].sent_at).getTime() < 45_000) return fail(429, "Подождите минуту перед повторной отправкой.");

  const text = `TAUFIK: код входа ${otp}. Никому его не сообщайте.`;
  const sender = Deno.env.get("SMS_SENDER") ?? "";
  const provider = (Deno.env.get("SMS_PROVIDER") ?? "").toLowerCase();
  let ok = false, why = "";
  try {
    if (provider === "mobizon") {
      const key = Deno.env.get("MOBIZON_API_KEY") ?? "";
      if (!key) return fail(500, "MOBIZON_API_KEY is not set");
      const u = new URL("https://api.mobizon.kz/service/message/sendsmsmessage");
      u.search = new URLSearchParams({ output: "json", api: "v1", apiKey: key, recipient: phone, text, ...(sender ? { from: sender } : {}) }).toString();
      const r = await fetch(u, { method: "POST" });
      const j = await r.json().catch(() => null);
      ok = r.ok && j?.code === 0;
      why = ok ? "" : `mobizon ${r.status} ${j?.code ?? ""} ${j?.message ?? ""}`;
    } else if (provider === "smsc") {
      const login = Deno.env.get("SMSC_LOGIN") ?? "", psw = Deno.env.get("SMSC_PASSWORD") ?? "";
      if (!login || !psw) return fail(500, "SMSC_LOGIN / SMSC_PASSWORD are not set");
      const body = new URLSearchParams({ login, psw, phones: phone, mes: text, fmt: "3", charset: "utf-8", ...(sender ? { sender } : {}) });
      const r = await fetch("https://smsc.kz/sys/send.php", { method: "POST", body });
      const j = await r.json().catch(() => null);
      ok = r.ok && !!j && !j.error && j.id != null;
      why = ok ? "" : `smsc ${r.status} ${j?.error_code ?? ""} ${j?.error ?? ""}`;
    } else {
      return fail(500, "SMS_PROVIDER is not set (mobizon | smsc)");
    }
  } catch (e) {
    why = "network " + String((e as Error)?.message ?? e);
  }
  await sb.from("auth_sms_log").insert({ phone, ok });
  if (!ok) {
    console.error("sms-send failed:", why); // без кода и без полного номера
    return fail(502, "Не удалось отправить SMS. Попробуйте позже.");
  }
  return J(200, {});
});

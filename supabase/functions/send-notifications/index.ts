import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { db, dispatch, ensureSetup } from "./lib.ts";

// Раз в минуту (pg_cron): разбирает очередь уведомлений — события раскладываются по получателям
// (личка сотрудников и группа персонала по настройкам), доставки отправляются с повторными попытками.
// Раз в час проверяет, что webhook, команды и кнопка Mini App бота настроены.
// Вызов безопасен в любой момент: каждая запись забирается атомарно и не отправляется дважды.
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (_req: Request) => {
  const sb = db();
  let setup: unknown = null;
  try { setup = await ensureSetup(sb); } catch (e) { setup = { error: String(e).slice(0, 200) }; }
  try {
    const r = await dispatch(sb);
    return json(200, { ...r, setup });
  } catch (e) {
    console.error("dispatch error", e);
    return json(500, { error: String(e).slice(0, 300), setup });
  }
});

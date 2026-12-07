-- TAUFIK: бронирование с предзаказом и предоплатой, сервисный сбор за упаковку, зоны доставки, кухня.
-- Только добавления: существующие таблицы, данные и статусы не удаляются.

-- 1. Настройки (публичные, без секретов; меняются в админке) ------------------------------------
insert into public.settings(key, value) values
  ('prepay_percent', '50'),
  ('booking_preorder_required', '1'),
  ('booking_payment_minutes', '60'),
  ('booking_free_cancel_hours', '24'),
  ('booking_min_lead_minutes', '60'),
  ('booking_max_days', '60'),
  ('booking_slot_minutes', '30'),
  ('booking_terms_version', '2026-12-08'),
  ('booking_terms', 'Для подтверждения бронирования необходимо внести предоплату в размере 50% от стоимости предварительного заказа. Предоплата засчитывается в счёт заказа, остаток оплачивается в ресторане.
Бесплатная отмена — не позднее чем за 24 часа до визита: предоплата возвращается полностью.
При более поздней отмене или неявке ресторан вправе удержать из предоплаты только фактически понесённые расходы на приготовление предзаказа; оставшаяся сумма возвращается.
Решение о возврате принимает администратор. Возврат выполняется тем же способом, которым была внесена оплата.'),
  ('pack_fee_enabled', '1'),
  ('pack_fee_tiers', '100,250,450,700,1000,1350,1750,2200,2700,3250'),
  ('kaspi_pay_url', 'https://pay.kaspi.kz/pay/mfz1vrbk')
on conflict (key) do nothing;

insert into public.telegram_settings(key, value) values
  ('n_p_booking_payment', '1'), ('n_g_booking_payment', '1'),
  ('n_p_booking_prep', '0'), ('n_g_booking_prep', '1')
on conflict (key) do nothing;

-- 2. Какие позиции считаются «блюдом» для сбора за упаковку -------------------------------------
alter table public.menu_categories add column if not exists pack_counts boolean not null default true;
alter table public.menu_items add column if not exists pack_exempt boolean not null default false;

-- Сбор по количеству блюд. После последнего уровня сетка продолжается: каждый шаг на 50 ₸ больше предыдущего.
create or replace function public.pack_fee_for(p_count int) returns int
language plpgsql stable security definer set search_path to '' as $$
declare t int[]; v int; d int; i int;
begin
  if p_count is null or p_count <= 0 then return 0; end if;
  if coalesce((select value from public.settings where key = 'pack_fee_enabled'), '1') <> '1' then return 0; end if;
  select array_agg(x::int order by o) into t
    from unnest(string_to_array(regexp_replace(coalesce((select value from public.settings where key = 'pack_fee_tiers'), ''), '\s', '', 'g'), ','))
    with ordinality as u(x, o) where x ~ '^\d{1,6}$';
  if t is null then return 0; end if;
  if p_count <= array_length(t, 1) then return t[p_count]; end if;
  v := t[array_length(t, 1)];
  d := case when array_length(t, 1) > 1 then t[array_length(t, 1)] - t[array_length(t, 1) - 1] else 50 end;
  for i in array_length(t, 1) + 1 .. least(p_count, 200) loop d := d + 50; v := v + d; end loop;
  return v;
end $$;
grant execute on function public.pack_fee_for(int) to anon, authenticated, service_role;

-- 3. Заказы: разбивка суммы, зона доставки, защита от двойной отправки ---------------------------
alter table public.orders
  add column if not exists subtotal int,
  add column if not exists pack_fee int not null default 0,
  add column if not exists pack_count int not null default 0,
  add column if not exists delivery_fee int,
  add column if not exists delivery_zone_id uuid references public.delivery_zones(id) on delete set null,
  add column if not exists client_request_id text;
create unique index if not exists orders_client_request on public.orders(client_request_id) where client_request_id is not null;

-- Зоны доставки видны сайту (только активные; цена берётся сервером, не из браузера).
drop policy if exists "delivery_zones public read" on public.delivery_zones;
create policy "delivery_zones public read" on public.delivery_zones for select to anon, authenticated using (is_active);

-- Стоимость доставки, если её уточняет администратор (например, такси по факту).
create or replace function public.order_set_delivery_fee(p_order uuid, p_fee int)
returns table(ok boolean, code text, total int)
language plpgsql security definer set search_path to '' as $$
declare o public.orders;
begin
  if p_fee is null or p_fee < 0 or p_fee > 100000 then return query select false, 'invalid', null::int; return; end if;
  select * into o from public.orders where id = p_order for update;
  if o.id is null then return query select false, 'not_found', null::int; return; end if;
  if o.fulfillment <> 'delivery' or o.status in ('completed','cancelled') then return query select false, 'invalid', o.total; return; end if;
  update public.orders set total = o.total - coalesce(o.delivery_fee, 0) + p_fee, delivery_fee = p_fee where id = p_order;
  return query select true, 'ok', o.total - coalesce(o.delivery_fee, 0) + p_fee;
end $$;
create or replace function public.admin_set_delivery_fee(p_order uuid, p_fee int)
returns table(ok boolean, code text, total int)
language plpgsql security definer set search_path to '' as $$
begin
  if not (public.is_admin() or public.has_role(array['owner','admin','manager'])) then
    return query select false, 'forbidden', null::int; return; end if;
  return query select * from public.order_set_delivery_fee(p_order, p_fee);
end $$;

-- 4. Бронирование: предзаказ, плательщик, предоплата, кухня, явка -------------------------------
alter table public.bookings
  add column if not exists payer_name text check (payer_name is null or char_length(payer_name) <= 80),
  add column if not exists wishes text check (wishes is null or char_length(wishes) <= 500),
  add column if not exists kitchen_comment text check (kitchen_comment is null or char_length(kitchen_comment) <= 500),
  add column if not exists prep_time time,
  add column if not exists prep_status text not null default 'waiting' check (prep_status in ('waiting','prep_started','cooking','ready')),
  add column if not exists subtotal int not null default 0,
  add column if not exists prepay_percent int,
  add column if not exists prepay_amount int not null default 0,
  add column if not exists rest_amount int not null default 0,
  add column if not exists payment_status text not null default 'not_required' check (payment_status in
    ('not_required','awaiting_payment','payment_processing','paid','payment_failed','payment_expired','refund_pending','refunded')),
  add column if not exists payment_due_at timestamptz,
  add column if not exists terms_version text,
  add column if not exists terms_accepted_at timestamptz,
  add column if not exists attendance text check (attendance in ('arrived','no_show')),
  add column if not exists refund_amount int,
  add column if not exists refund_note text check (refund_note is null or char_length(refund_note) <= 500),
  add column if not exists cancelled_by text check (cancelled_by in ('guest','staff')),
  add column if not exists tracking_token text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  add column if not exists client_request_id text;
create unique index if not exists bookings_tracking_token on public.bookings(tracking_token);
create unique index if not exists bookings_client_request on public.bookings(client_request_id) where client_request_id is not null;

create table if not exists public.booking_items (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  item_name text not null,
  price int,
  qty int not null check (qty between 1 and 99));
create index if not exists booking_items_booking on public.booking_items(booking_id);
alter table public.booking_items enable row level security;
drop policy if exists "booking_items admin read" on public.booking_items;
create policy "booking_items admin read" on public.booking_items for select to authenticated using (public.is_admin());

-- 5. Платежи по броням: каждая попытка — отдельная запись с уникальным номером ---------------
create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  booking_id uuid references public.bookings(id) on delete cascade,
  provider text not null default 'kaspi_link',
  amount int not null check (amount > 0),
  status text not null default 'awaiting_payment' check (status in
    ('awaiting_payment','payment_processing','paid','payment_failed','payment_expired','refund_pending','refunded')),
  payer_name text,
  received_amount int,
  refund_amount int,
  claimed_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by text,
  expires_at timestamptz,
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now());
create index if not exists payments_booking on public.payments(booking_id, created_at desc);
-- Одновременно у брони может быть только одна незавершённая попытка оплаты.
create unique index if not exists payments_one_open on public.payments(booking_id)
  where status in ('awaiting_payment','payment_processing');
alter table public.payments enable row level security;
drop policy if exists "payments admin read" on public.payments;
create policy "payments admin read" on public.payments for select to authenticated using (public.is_admin());
drop trigger if exists payments_touch on public.payments;
create trigger payments_touch before update on public.payments for each row execute function public.touch_updated_at();
drop trigger if exists audit_row_trg on public.payments;
create trigger audit_row_trg after insert or update or delete on public.payments for each row execute function public.audit_row();

alter table public.notifications_outbox drop constraint notifications_outbox_kind_check;
alter table public.notifications_outbox add constraint notifications_outbox_kind_check check (kind = any (array[
  'booking_new','booking_status','booking_payment','booking_prep','order_new','order_status','order_cancel','payment','test']));

-- Смена статуса платежа (единая точка: гость, админка, бот, Mini App, автоистечение).
create or replace function public.payment_apply(p_booking uuid, p_to text, p_received int, p_note text, p_actor text)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare p public.payments; b public.bookings; allowed text[];
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  select * into p from public.payments where booking_id = p_booking order by created_at desc limit 1 for update;
  if p.id is null then return query select false, 'no_payment', null::text; return; end if;
  if p.status = p_to then return query select true, 'same', p.status; return; end if;
  allowed := case p.status
    when 'awaiting_payment'   then array['payment_processing','paid','payment_failed','payment_expired']
    when 'payment_processing' then array['paid','payment_failed']
    when 'payment_failed'     then array['paid']
    when 'payment_expired'    then array['paid']
    when 'paid'               then array['refund_pending']
    when 'refund_pending'     then array['refunded','paid']
    else array[]::text[] end;
  if not (p_to = any(allowed)) then return query select false, 'invalid', p.status; return; end if;
  if p_to = 'paid' then
    -- Сумму, которая реально пришла, вводит человек, сверивший платёж в Kaspi.
    if coalesce(p_received, 0) < p.amount then return query select false, 'amount_short', p.status; return; end if;
    update public.payments set status = 'paid', received_amount = p_received, confirmed_at = now(), confirmed_by = p_actor,
      note = coalesce(p_note, note) where id = p.id;
  elsif p_to = 'refund_pending' then
    if p_received is null or p_received < 0 or p_received > coalesce(p.received_amount, p.amount) then
      return query select false, 'invalid_amount', p.status; return; end if;
    update public.payments set status = p_to, refund_amount = p_received, note = coalesce(p_note, note) where id = p.id;
    update public.bookings set refund_amount = p_received, refund_note = coalesce(p_note, refund_note) where id = p_booking;
  elsif p_to = 'payment_processing' then
    update public.payments set status = p_to, claimed_at = now() where id = p.id;
  else
    update public.payments set status = p_to, note = coalesce(p_note, note),
      confirmed_by = case when p_to in ('refunded','payment_failed') then p_actor else confirmed_by end where id = p.id;
  end if;
  update public.bookings set payment_status = p_to where id = p_booking;
  -- Оплата подтверждена → бронь подтверждается автоматически.
  if p_to = 'paid' and b.status = 'new' then update public.bookings set status = 'confirmed' where id = p_booking; end if;
  return query select true, 'ok', p_to;
end $$;

-- Новая попытка оплаты после истечения срока или неудачи.
create or replace function public.payment_retry(p_booking uuid)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare b public.bookings; p public.payments; n int; mins int;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  if b.status not in ('new','confirmed') or b.prepay_amount <= 0 then return query select false, 'invalid', b.payment_status; return; end if;
  select * into p from public.payments where booking_id = p_booking order by created_at desc limit 1;
  if p.id is not null and p.status not in ('payment_failed','payment_expired') then return query select false, 'invalid', p.status; return; end if;
  if (b.booking_date + b.booking_time) at time zone 'Asia/Almaty' < now() then return query select false, 'too_late', b.payment_status; return; end if;
  select count(*) + 1 into n from public.payments where booking_id = p_booking;
  mins := coalesce(nullif((select value from public.settings where key = 'booking_payment_minutes'), '')::int, 60);
  insert into public.payments(ref, booking_id, amount, payer_name, expires_at)
    values (b.code || '-' || n, b.id, b.prepay_amount, b.payer_name, now() + make_interval(mins => mins));
  update public.bookings set payment_status = 'awaiting_payment', payment_due_at = now() + make_interval(mins => mins) where id = p_booking;
  return query select true, 'ok', 'awaiting_payment'::text;
end $$;

-- Явка и неявка гостя
create or replace function public.booking_set_attendance(p_booking uuid, p_to text)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  if p_to not in ('arrived','no_show') or b.status <> 'confirmed' then return query select false, 'invalid', b.attendance; return; end if;
  if b.booking_date > (now() at time zone 'Asia/Almaty')::date then return query select false, 'too_early', b.attendance; return; end if;
  if b.attendance = p_to then return query select true, 'same', p_to; return; end if;
  update public.bookings set attendance = p_to where id = p_booking;
  return query select true, 'ok', p_to;
end $$;

-- Статус приготовления предзаказа
create or replace function public.booking_set_prep(p_booking uuid, p_to text)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  if p_to not in ('waiting','prep_started','cooking','ready') or b.status in ('declined','cancelled') then
    return query select false, 'invalid', b.prep_status; return; end if;
  if b.prep_status = p_to then return query select true, 'same', p_to; return; end if;
  update public.bookings set prep_status = p_to where id = p_booking;
  return query select true, 'ok', p_to;
end $$;

-- Обёртки для админ-панели (вход по почте). Действия пишутся в audit_log триггерами.
create or replace function public.admin_booking_action(p_booking uuid, p_action text, p_to text, p_amount int default null, p_note text default null)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare em text := coalesce(auth.jwt() ->> 'email', 'admin');
begin
  if auth.uid() is null or not (public.is_admin() or public.has_role(array['owner','admin','manager','kitchen'])) then
    return query select false, 'forbidden', null::text; return; end if;
  if p_action = 'prep' then return query select * from public.booking_set_prep(p_booking, p_to); return; end if;
  if not (public.is_admin() or public.has_role(array['owner','admin','manager'])) then
    return query select false, 'forbidden', null::text; return; end if;
  if p_action = 'payment' then return query select * from public.payment_apply(p_booking, p_to, p_amount, p_note, em);
  elsif p_action = 'retry' then return query select * from public.payment_retry(p_booking);
  elsif p_action = 'attendance' then return query select * from public.booking_set_attendance(p_booking, p_to);
  else return query select false, 'invalid', null::text; end if;
end $$;

-- Обёртка для бота и Mini App: права сотрудника проверяются здесь, действие пишется в журнал.
create or replace function public.tg_booking_action(p_chat bigint, p_booking uuid, p_action text, p_to text,
  p_amount int default null, p_note text default null, p_source text default 'bot')
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare s public.staff_telegram; need text; r record;
begin
  s := public.tg_actor(p_chat);
  need := case p_action when 'payment' then 'payments' when 'retry' then 'payments' when 'attendance' then 'bookings.manage'
                        when 'prep' then 'orders.kitchen' else '__none__' end;
  if s.chat_id is null or not public.tg_can(p_chat, need) then return query select false, 'forbidden', null::text; return; end if;
  if p_action = 'payment' then select * into r from public.payment_apply(p_booking, p_to, p_amount, p_note, coalesce(s.display_name, 'Telegram ' || p_chat));
  elsif p_action = 'retry' then select * into r from public.payment_retry(p_booking);
  elsif p_action = 'attendance' then select * into r from public.booking_set_attendance(p_booking, p_to);
  else select * into r from public.booking_set_prep(p_booking, p_to); end if;
  if r.ok and r.code = 'ok' then
    insert into public.staff_actions(chat_id, actor_name, actor_role, source, action, entity, entity_id, details)
      values (p_chat, s.display_name, s.role, p_source, p_action || ':' || p_to, 'booking', p_booking::text,
              jsonb_strip_nulls(jsonb_build_object('amount', p_amount, 'note', p_note)));
  end if;
  return query select r.ok, r.code, r.status;
end $$;

create or replace function public.tg_set_delivery_fee(p_chat bigint, p_order uuid, p_fee int, p_source text default 'bot')
returns table(ok boolean, code text, total int)
language plpgsql security definer set search_path to '' as $$
declare s public.staff_telegram; r record;
begin
  s := public.tg_actor(p_chat);
  if s.chat_id is null or not (public.tg_can(p_chat, 'orders.manage') or public.tg_can(p_chat, 'orders.delivery')) then
    return query select false, 'forbidden', null::int; return; end if;
  select * into r from public.order_set_delivery_fee(p_order, p_fee);
  if r.ok then insert into public.staff_actions(chat_id, actor_name, actor_role, source, action, entity, entity_id, details)
    values (p_chat, s.display_name, s.role, p_source, 'delivery_fee', 'order', p_order::text, jsonb_build_object('fee', p_fee)); end if;
  return query select r.ok, r.code, r.total;
end $$;

-- Действия гостя по ссылке из брони (вызывается только сервером).
create or replace function public.guest_booking_action(p_token text, p_action text)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare b public.bookings; free_h int; r record;
begin
  select * into b from public.bookings where tracking_token = p_token for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  if p_action = 'claim' then
    if b.payment_status <> 'awaiting_payment' then return query select false, 'invalid', b.payment_status; return; end if;
    return query select * from public.payment_apply(b.id, 'payment_processing', null, null, 'guest'); return;
  elsif p_action = 'retry' then
    return query select * from public.payment_retry(b.id); return;
  elsif p_action = 'cancel' then
    if b.status not in ('new','confirmed') then return query select false, 'invalid', b.status; return; end if;
    if (b.booking_date + b.booking_time) at time zone 'Asia/Almaty' < now() then return query select false, 'too_late', b.status; return; end if;
    update public.bookings set status = 'cancelled', cancelled_by = 'guest' where id = b.id;
    if b.payment_status = 'awaiting_payment' then
      perform public.payment_apply(b.id, 'payment_failed', null, 'Бронь отменена гостем', 'guest');
    elsif b.payment_status = 'paid' then
      free_h := coalesce(nullif((select value from public.settings where key = 'booking_free_cancel_hours'), '')::int, 24);
      -- В срок бесплатной отмены — сразу в очередь на полный возврат; позже — решение администратора.
      if (b.booking_date + b.booking_time) at time zone 'Asia/Almaty' - make_interval(hours => free_h) >= now() then
        select * into r from public.payment_apply(b.id, 'refund_pending',
          (select coalesce(received_amount, amount) from public.payments where booking_id = b.id order by created_at desc limit 1),
          'Отмена гостем в срок бесплатной отмены', 'guest');
      else
        update public.bookings set refund_note = 'Поздняя отмена гостем: требуется решение администратора' where id = b.id;
      end if;
    end if;
    return query select true, 'ok', 'cancelled'::text; return;
  end if;
  return query select false, 'invalid', null::text;
end $$;

-- Создание брони с предзаказом одной транзакцией: проверка даты, времени, цен меню, сумм.
create or replace function public.create_booking_preorder(p jsonb)
returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  v_name text := btrim(coalesce(p->>'name', ''));
  v_phone text := regexp_replace(coalesce(p->>'phone', ''), '[^\d+]', '', 'g');
  v_payer text := nullif(btrim(coalesce(p->>'payer_name', '')), '');
  v_date date; v_time time; v_prep time; v_guests int;
  v_req text := nullif(left(coalesce(p->>'client_request_id', ''), 64), '');
  today date := (now() at time zone 'Asia/Almaty')::date;
  s jsonb; hrs text; t_open time := '11:00'; t_close time := '23:00'; m text[];
  slot int; lead int; maxd int; pct int; mins int; req_items boolean;
  it record; sub int := 0; prepay int := 0; b public.bookings; nitems int := 0; ex public.bookings;
begin
  if v_req is not null then
    select * into ex from public.bookings where client_request_id = v_req;
    if ex.id is not null then
      return jsonb_build_object('ok', true, 'code', ex.code, 'token', ex.tracking_token, 'subtotal', ex.subtotal,
        'prepay', ex.prepay_amount, 'rest', ex.rest_amount, 'due_at', ex.payment_due_at, 'repeat', true);
    end if;
  end if;
  select jsonb_object_agg(key, value) into s from public.settings;
  slot := coalesce(nullif(s->>'booking_slot_minutes', '')::int, 30);
  lead := coalesce(nullif(s->>'booking_min_lead_minutes', '')::int, 60);
  maxd := coalesce(nullif(s->>'booking_max_days', '')::int, 60);
  pct := least(100, greatest(0, coalesce(nullif(s->>'prepay_percent', '')::int, 50)));
  mins := coalesce(nullif(s->>'booking_payment_minutes', '')::int, 60);
  req_items := coalesce(s->>'booking_preorder_required', '1') = '1';

  if char_length(v_name) not between 2 and 80 then return jsonb_build_object('ok', false, 'error', 'invalid_name'); end if;
  if length(regexp_replace(v_phone, '\D', '', 'g')) not between 10 and 15 then return jsonb_build_object('ok', false, 'error', 'invalid_phone'); end if;
  begin v_date := (p->>'date')::date; v_time := (p->>'time')::time; v_guests := (p->>'guests')::int;
        v_prep := coalesce(nullif(p->>'prep_time', '')::time, v_time);
  exception when others then return jsonb_build_object('ok', false, 'error', 'invalid_date'); end;
  if v_date < today or v_date > today + maxd then return jsonb_build_object('ok', false, 'error', 'date_out_of_range'); end if;
  if v_guests is null or v_guests not between 1 and 50 then return jsonb_build_object('ok', false, 'error', 'invalid_guests'); end if;
  -- Часы работы на этот день недели (раздел «График работы»), иначе 11:00–23:00.
  hrs := s->>('hours_' || extract(isodow from v_date)::int);
  if hrs is not null and hrs ~* 'выходн' then return jsonb_build_object('ok', false, 'error', 'day_off'); end if;
  m := regexp_match(coalesce(hrs, ''), '(\d{1,2}):(\d{2})\D+(\d{1,2}):(\d{2})');
  if m is not null then t_open := make_time(m[1]::int, m[2]::int, 0); t_close := make_time(least(m[3]::int, 23), m[4]::int, 0); end if;
  if v_time < greatest(t_open, '11:00') or v_time > least(t_close - interval '30 minutes', '22:30')
     or (extract(hour from v_time) * 60 + extract(minute from v_time))::int % slot <> 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_time'); end if;
  if (v_date + v_time) at time zone 'Asia/Almaty' < now() + make_interval(mins => lead) then
    return jsonb_build_object('ok', false, 'error', 'too_soon'); end if;
  if v_prep < v_time - interval '1 hour' or v_prep > v_time + interval '3 hours' then
    return jsonb_build_object('ok', false, 'error', 'invalid_prep_time'); end if;

  -- Позиции: только видимые блюда, цена — из базы.
  drop table if exists pg_temp._bi;
  create temp table _bi on commit drop as
    select btrim(x->>'name') as name, least(99, sum(greatest(0, (x->>'qty')::int)))::int as qty
    from jsonb_array_elements(coalesce(p->'items', '[]'::jsonb)) x
    where btrim(coalesce(x->>'name', '')) <> '' group by 1;
  delete from pg_temp._bi where qty <= 0;
  if (select count(*) from pg_temp._bi) > 40 then return jsonb_build_object('ok', false, 'error', 'items'); end if;
  for it in select bi.name, bi.qty, mi.price from pg_temp._bi bi
      left join lateral (select i.price from public.menu_items i join public.menu_categories c on c.id = i.category_id
                         where i.name = bi.name and i.status = 'visible' and c.is_visible and i.price is not null limit 1) mi on true loop
    if it.price is null then return jsonb_build_object('ok', false, 'error', 'unavailable', 'item', it.name); end if;
    sub := sub + it.price * least(it.qty, 99); nitems := nitems + 1;
  end loop;
  if req_items and nitems = 0 then return jsonb_build_object('ok', false, 'error', 'items_required'); end if;
  prepay := round(sub * pct / 100.0)::int;
  if prepay > 0 then
    if v_payer is null or char_length(v_payer) not between 3 and 80 then return jsonb_build_object('ok', false, 'error', 'invalid_payer'); end if;
    if coalesce((p->>'terms_accepted')::boolean, false) is not true or p->>'terms_version' is distinct from s->>'booking_terms_version' then
      return jsonb_build_object('ok', false, 'error', 'terms'); end if;
  end if;

  insert into public.bookings(guest_name, guest_phone, booking_date, booking_time, guests, comment, wishes, kitchen_comment,
      payer_name, prep_time, subtotal, prepay_percent, prepay_amount, rest_amount, payment_status, payment_due_at,
      terms_version, terms_accepted_at, client_request_id)
  values (v_name, v_phone, v_date, v_time, v_guests, nullif(left(btrim(coalesce(p->>'comment', '')), 500), ''),
      nullif(left(btrim(coalesce(p->>'wishes', '')), 500), ''), nullif(left(btrim(coalesce(p->>'kitchen_comment', '')), 500), ''),
      v_payer, case when nitems > 0 then v_prep end, sub, case when prepay > 0 then pct end, prepay, sub - prepay,
      case when prepay > 0 then 'awaiting_payment' else 'not_required' end,
      case when prepay > 0 then now() + make_interval(mins => mins) end,
      case when prepay > 0 then s->>'booking_terms_version' end, case when prepay > 0 then now() end, v_req)
  returning * into b;
  insert into public.booking_items(booking_id, item_name, price, qty)
    select b.id, bi.name, (select i.price from public.menu_items i join public.menu_categories c on c.id = i.category_id
                            where i.name = bi.name and i.status = 'visible' and c.is_visible and i.price is not null limit 1), bi.qty
    from pg_temp._bi bi;
  if prepay > 0 then
    insert into public.payments(ref, booking_id, amount, payer_name, expires_at)
      values (b.code || '-1', b.id, prepay, v_payer, b.payment_due_at);
  end if;
  return jsonb_build_object('ok', true, 'code', b.code, 'token', b.tracking_token, 'subtotal', sub, 'prepay', prepay,
    'rest', sub - prepay, 'due_at', b.payment_due_at);
end $$;

-- 6. Уведомления ---------------------------------------------------------------------------------
create or replace function public.enqueue_booking_notification() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if tg_op = 'INSERT' then
    insert into public.notifications_outbox (booking_id, kind, message) values (new.id, 'booking_new', '');
  elsif tg_op = 'UPDATE' then
    if new.status is distinct from old.status then
      insert into public.notifications_outbox (booking_id, kind, message, payload)
        values (new.id, 'booking_status', '', jsonb_build_object('from', old.status, 'to', new.status, 'by', new.cancelled_by));
    end if;
    if new.attendance is distinct from old.attendance and new.attendance is not null then
      insert into public.notifications_outbox (booking_id, kind, message, payload)
        values (new.id, 'booking_status', '', jsonb_build_object('field', 'attendance', 'to', new.attendance));
    end if;
    if new.prep_status is distinct from old.prep_status and new.prep_status = 'ready' then
      insert into public.notifications_outbox (booking_id, kind, message, payload)
        values (new.id, 'booking_prep', '', jsonb_build_object('to', new.prep_status));
    end if;
  end if;
  return new;
end $$;

create or replace function public.enqueue_payment_notification() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if new.status is distinct from old.status and new.booking_id is not null then
    insert into public.notifications_outbox (booking_id, kind, message, payload)
      values (new.booking_id, 'booking_payment', '', jsonb_build_object('from', old.status, 'to', new.status,
        'amount', new.amount, 'received', new.received_amount, 'refund', new.refund_amount, 'ref', new.ref));
  end if;
  return new;
end $$;
drop trigger if exists payments_notify_upd on public.payments;
create trigger payments_notify_upd after update on public.payments for each row execute function public.enqueue_payment_notification();

-- Истечение срока оплаты: проверка каждые 5 минут.
create or replace function public.expire_booking_payments() returns int
language plpgsql security definer set search_path to '' as $$
declare r record; n int := 0;
begin
  for r in select booking_id from public.payments where status = 'awaiting_payment' and expires_at < now() loop
    perform public.payment_apply(r.booking_id, 'payment_expired', null, null, 'system'); n := n + 1;
  end loop;
  return n;
end $$;
select cron.schedule('taufik-expire-payments', '*/5 * * * *', $$select public.expire_booking_payments()$$);

-- 7. Сводка для бота и Mini App ------------------------------------------------------------------
create or replace function public.tg_stats() returns jsonb
language sql stable security definer set search_path to '' as $$
  with t as (select (date_trunc('day', now() at time zone 'Asia/Almaty')) at time zone 'Asia/Almaty' as d0,
                    (now() at time zone 'Asia/Almaty')::date as dd)
  select jsonb_build_object(
    'new',        (select count(*) from public.orders where status = 'new'),
    'confirmed',  (select count(*) from public.orders where status = 'confirmed'),
    'cooking',    (select count(*) from public.orders where status = 'cooking'),
    'ready',      (select count(*) from public.orders where status = 'ready'),
    'delivery',   (select count(*) from public.orders where status in ('courier_assigned','picked_up','delivering','delivered')),
    'completed_today', (select count(*) from public.orders, t where status = 'completed' and updated_at >= t.d0),
    'cancelled_today', (select count(*) from public.orders, t where status = 'cancelled' and updated_at >= t.d0),
    'orders_today',    (select count(*) from public.orders, t where created_at >= t.d0),
    'revenue_today',   (select coalesce(sum(total),0) from public.orders, t where created_at >= t.d0 and status <> 'cancelled'),
    'bookings_new',    (select count(*) from public.bookings where status = 'new'),
    'bookings_today',  (select count(*) from public.bookings, t where booking_date = t.dd and status in ('new','confirmed')),
    'pay_check',       (select count(*) from public.bookings where payment_status = 'payment_processing'),
    'refunds',         (select count(*) from public.bookings where payment_status = 'refund_pending'),
    'prep_upcoming',   (select count(*) from public.bookings b, t where b.booking_date between t.dd and t.dd + 1
                          and b.status in ('new','confirmed') and b.prep_status <> 'ready'
                          and exists (select 1 from public.booking_items i where i.booking_id = b.id))
  ) $$;

revoke all on function public.create_booking_preorder(jsonb), public.guest_booking_action(text,text),
  public.payment_apply(uuid,text,int,text,text), public.payment_retry(uuid), public.booking_set_attendance(uuid,text),
  public.booking_set_prep(uuid,text), public.order_set_delivery_fee(uuid,int), public.expire_booking_payments(),
  public.tg_booking_action(bigint,uuid,text,text,int,text,text), public.tg_set_delivery_fee(bigint,uuid,int,text)
  from public, anon, authenticated;
grant execute on function public.create_booking_preorder(jsonb), public.guest_booking_action(text,text),
  public.tg_booking_action(bigint,uuid,text,text,int,text,text), public.tg_set_delivery_fee(bigint,uuid,int,text),
  public.payment_apply(uuid,text,int,text,text), public.expire_booking_payments()
  to service_role;
revoke all on function public.admin_booking_action(uuid,text,text,int,text), public.admin_set_delivery_fee(uuid,int) from public, anon;
grant execute on function public.admin_booking_action(uuid,text,text,int,text), public.admin_set_delivery_fee(uuid,int) to authenticated;

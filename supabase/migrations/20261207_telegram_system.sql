-- TAUFIK Telegram-система: статусы доставки, роли сотрудников Telegram, настройки уведомлений,
-- очередь событий для лички и группы, защита от повторной обработки, журнал действий.
-- Ничего не удаляет: только добавляет столбцы, значения и функции.

-- 1. Заказы: этапы доставки и курьер ------------------------------------------------------------
alter table public.orders drop constraint orders_status_check;
alter table public.orders add constraint orders_status_check check (status = any (array[
  'new','confirmed','cooking','ready','courier_assigned','picked_up','delivering','delivered','completed','cancelled']));
alter table public.orders
  add column if not exists courier_name text check (courier_name is null or char_length(courier_name) <= 80),
  add column if not exists courier_phone text check (courier_phone is null or char_length(courier_phone) <= 30);

-- Переходы статусов. Старые переходы сохранены (ready→delivering, delivering→completed).
create or replace function public.set_order_status(p_order uuid, p_kind text, p_to text, p_actor_type text default 'system',
  p_actor_chat bigint default null, p_actor_name text default null, p_reason text default null)
returns table(ok boolean, code text, order_status text, payment_status text)
language plpgsql security definer set search_path to 'public' as $$
declare o public.orders%rowtype; allowed text[]; cur text;
begin
  select * into o from public.orders where id = p_order for update;
  if not found then return query select false, 'not_found', null::text, null::text; return; end if;
  if p_kind = 'status' then
    cur := o.status;
    allowed := case cur
      when 'new' then array['confirmed','cancelled']
      when 'confirmed' then array['cooking','cancelled']
      when 'cooking' then array['ready','cancelled']
      when 'ready' then case when o.fulfillment = 'delivery'
                             then array['courier_assigned','delivering','cancelled']
                             else array['completed','cancelled'] end
      when 'courier_assigned' then array['picked_up','delivering','cancelled']
      when 'picked_up' then array['delivering','delivered']
      when 'delivering' then array['delivered','completed']
      when 'delivered' then array['completed']
      else array[]::text[] end;
  elsif p_kind = 'payment' then
    cur := o.payment_status;
    allowed := case cur
      when 'unpaid' then array['check','paid','rejected']
      when 'check' then array['paid','rejected']
      when 'rejected' then array['check','paid']
      when 'paid' then array['refunded']
      else array[]::text[] end;
  else
    return query select false, 'bad_kind', o.status, o.payment_status; return;
  end if;
  if cur = p_to then return query select true, 'same', o.status, o.payment_status; return; end if;
  if not (p_to = any(allowed)) then return query select false, 'invalid', o.status, o.payment_status; return; end if;
  if p_kind = 'status' then
    update public.orders set status = p_to,
      rejected_reason = case when p_to = 'cancelled' then left(p_reason, 300) else rejected_reason end
      where id = p_order;
  else
    update public.orders set payment_status = p_to where id = p_order;
  end if;
  insert into public.order_status_history(order_id, kind, from_value, to_value, actor_type, actor_chat_id, actor_name, reason)
    values (p_order, p_kind, cur, p_to, p_actor_type, p_actor_chat, p_actor_name, left(p_reason, 300));
  select * into o from public.orders where id = p_order;
  return query select true, 'ok', o.status, o.payment_status;
end $$;

-- 2. Сотрудники Telegram: роль, личные права, личные уведомления ---------------------------------
alter table public.staff_telegram
  add column if not exists role text not null default 'admin' check (role in ('owner','admin','manager','staff')),
  add column if not exists permissions jsonb not null default '{}'::jsonb,
  add column if not exists username text,
  add column if not exists notify boolean not null default true,
  add column if not exists started boolean not null default true,
  add column if not exists updated_at timestamptz not null default now();
alter table public.staff_link_codes
  add column if not exists role text not null default 'admin' check (role in ('owner','admin','manager','staff'));

-- Права по ролям. Личные права в permissions ({"bookings.manage": false}) имеют приоритет.
create or replace function public.tg_role_perms(p_role text) returns text[] language sql immutable as $$
  select case p_role
    when 'owner'   then array['orders.view','orders.manage','orders.kitchen','orders.delivery','payments','pii',
                              'bookings.view','bookings.manage','history','analytics','settings','staff']
    when 'admin'   then array['orders.view','orders.manage','orders.kitchen','orders.delivery','payments','pii',
                              'bookings.view','bookings.manage','history','analytics','settings']
    when 'manager' then array['orders.view','orders.manage','orders.kitchen','orders.delivery','payments','pii','history']
    else                array['orders.view','orders.kitchen']
  end $$;

create or replace function public.tg_can(p_chat bigint, p_perm text) returns boolean
language sql stable security definer set search_path to '' as $$
  select coalesce((select coalesce((s.permissions ->> p_perm)::boolean, p_perm = any(public.tg_role_perms(s.role)))
                   from public.staff_telegram s where s.chat_id = p_chat and s.active), false) $$;

create or replace function public.tg_perms(p_chat bigint) returns text[]
language sql stable security definer set search_path to '' as $$
  select coalesce(array_agg(p), '{}') from unnest(array['orders.view','orders.manage','orders.kitchen','orders.delivery','payments','pii',
    'bookings.view','bookings.manage','history','analytics','settings','staff']) p where public.tg_can(p_chat, p) $$;

-- 3. Журнал действий сотрудников (бот и Mini App) -------------------------------------------------
create table if not exists public.staff_actions (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  chat_id bigint,
  actor_name text,
  actor_role text,
  source text not null check (source in ('bot','miniapp','system')),
  action text not null,
  entity text not null,
  entity_id text,
  details jsonb
);
create index if not exists staff_actions_at on public.staff_actions(at desc);
create index if not exists staff_actions_entity on public.staff_actions(entity, entity_id);
alter table public.staff_actions enable row level security;
create policy "staff_actions admin read" on public.staff_actions for select to authenticated using (public.is_admin());

-- 4. Защита от повторной обработки обновлений Telegram ---------------------------------------------
create table if not exists public.tg_updates (update_id bigint primary key, received_at timestamptz not null default now());
alter table public.tg_updates enable row level security;

-- 5. Сообщения о бронях, которые бот обновляет при смене статуса -----------------------------------
create table if not exists public.booking_tg_messages (
  booking_id uuid not null references public.bookings(id) on delete cascade,
  chat_id bigint not null,
  message_id bigint not null,
  primary key (booking_id, chat_id));
alter table public.booking_tg_messages enable row level security;

-- 6. Очередь уведомлений: события (chat_id пустой) и доставки конкретным получателям ---------------
alter table public.notifications_outbox drop constraint notifications_outbox_kind_check;
alter table public.notifications_outbox add constraint notifications_outbox_kind_check check (kind = any (array[
  'booking_new','booking_status','order_new','order_status','order_cancel','payment','test']));
alter table public.notifications_outbox drop constraint notifications_outbox_status_check;
alter table public.notifications_outbox add constraint notifications_outbox_status_check check (status = any (array[
  'pending','sent','failed','expanded','skipped']));
alter table public.notifications_outbox
  add column if not exists order_id uuid references public.orders(id) on delete cascade,
  add column if not exists parent_id bigint references public.notifications_outbox(id) on delete cascade,
  add column if not exists chat_id bigint,
  add column if not exists target text check (target in ('personal','group')),
  add column if not exists payload jsonb;
alter table public.notifications_outbox alter column message set default '';
create unique index if not exists outbox_parent_chat on public.notifications_outbox(parent_id, chat_id) where parent_id is not null;
create index if not exists outbox_due on public.notifications_outbox(status, next_attempt_at) where status = 'pending';

-- События броней: текст собирается при отправке, с учётом получателя.
create or replace function public.enqueue_booking_notification() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if tg_op = 'INSERT' then
    insert into public.notifications_outbox (booking_id, kind, message) values (new.id, 'booking_new', '');
  elsif tg_op = 'UPDATE' and new.status is distinct from old.status then
    insert into public.notifications_outbox (booking_id, kind, message, payload)
      values (new.id, 'booking_status', '', jsonb_build_object('from', old.status, 'to', new.status));
  end if;
  return new;
end $$;

-- События заказов: смена статуса, отмена, оплата. Новый заказ ставит в очередь create-order.
create or replace function public.enqueue_order_notification() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if new.status is distinct from old.status then
    insert into public.notifications_outbox (order_id, kind, message, payload)
      values (new.id, case when new.status = 'cancelled' then 'order_cancel' else 'order_status' end, '',
              jsonb_build_object('from', old.status, 'to', new.status));
  end if;
  if new.payment_status is distinct from old.payment_status then
    insert into public.notifications_outbox (order_id, kind, message, payload)
      values (new.id, 'payment', '', jsonb_build_object('from', old.payment_status, 'to', new.payment_status));
  end if;
  return new;
end $$;
drop trigger if exists orders_notify_upd on public.orders;
create trigger orders_notify_upd after update on public.orders for each row execute function public.enqueue_order_notification();

-- 7. Настройки уведомлений по умолчанию (p = личный Telegram, g = группа) ---------------------------
insert into public.telegram_settings(key, value) values
  ('n_p_order_new','1'),('n_g_order_new','1'),
  ('n_p_order_status','0'),('n_g_order_status','1'),
  ('n_p_order_cancel','1'),('n_g_order_cancel','1'),
  ('n_p_payment','1'),('n_g_payment','0'),
  ('n_p_booking_new','1'),('n_g_booking_new','1'),
  ('n_p_booking_status','0'),('n_g_booking_status','1'),
  ('group_pii','1'),
  ('miniapp_url','https://taufik-blip.github.io/taufik/tg.html')
on conflict (key) do nothing;

-- 8. Действия сотрудников: проверка прав на сервере + журнал ----------------------------------------
create or replace function public.tg_actor(p_chat bigint) returns public.staff_telegram
language sql stable security definer set search_path to '' as $$
  select * from public.staff_telegram where chat_id = p_chat and active $$;

create or replace function public.tg_set_order_status(p_chat bigint, p_order uuid, p_kind text, p_to text,
  p_reason text default null, p_source text default 'bot')
returns table(ok boolean, code text, order_status text, payment_status text)
language plpgsql security definer set search_path to '' as $$
declare s public.staff_telegram; need text[]; r record; fl text;
begin
  s := public.tg_actor(p_chat);
  if s.chat_id is null then return query select false, 'forbidden', null::text, null::text; return; end if;
  select fulfillment into fl from public.orders where id = p_order;
  need := case
    when p_kind = 'payment' then array['payments']
    when p_to in ('confirmed','cancelled') then array['orders.manage']
    when p_to in ('cooking','ready') then array['orders.kitchen','orders.manage']
    when p_to in ('courier_assigned','picked_up','delivering','delivered') then array['orders.delivery']
    when p_to = 'completed' then case when fl = 'pickup' then array['orders.manage','orders.kitchen','orders.delivery']
                                      else array['orders.manage','orders.delivery'] end
    else array['__none__'] end;
  if not exists (select 1 from unnest(need) n where public.tg_can(p_chat, n)) then
    return query select false, 'forbidden', null::text, null::text; return;
  end if;
  select * into r from public.set_order_status(p_order, p_kind, p_to, 'telegram', p_chat, s.display_name, p_reason);
  if r.ok and r.code = 'ok' then
    insert into public.staff_actions(chat_id, actor_name, actor_role, source, action, entity, entity_id, details)
      values (p_chat, s.display_name, s.role, p_source, p_kind || ':' || p_to, 'order', p_order::text,
              jsonb_build_object('reason', p_reason));
  end if;
  return query select r.ok, r.code, r.order_status, r.payment_status;
end $$;

create or replace function public.tg_set_courier(p_chat bigint, p_order uuid, p_name text, p_phone text, p_source text default 'bot')
returns table(ok boolean, code text, order_status text, payment_status text)
language plpgsql security definer set search_path to '' as $$
declare s public.staff_telegram; o public.orders; r record;
begin
  s := public.tg_actor(p_chat);
  if s.chat_id is null or not public.tg_can(p_chat, 'orders.delivery') then
    return query select false, 'forbidden', null::text, null::text; return; end if;
  select * into o from public.orders where id = p_order;
  if o.id is null then return query select false, 'not_found', null::text, null::text; return; end if;
  if o.fulfillment <> 'delivery' or o.status in ('completed','cancelled','delivered') then
    return query select false, 'invalid', o.status, o.payment_status; return; end if;
  update public.orders set courier_name = nullif(left(trim(p_name), 80), ''), courier_phone = nullif(left(trim(p_phone), 30), '')
    where id = p_order;
  insert into public.staff_actions(chat_id, actor_name, actor_role, source, action, entity, entity_id, details)
    values (p_chat, s.display_name, s.role, p_source, 'courier', 'order', p_order::text,
            jsonb_build_object('name', p_name, 'phone', p_phone));
  if o.status = 'ready' then
    select * into r from public.set_order_status(p_order, 'status', 'courier_assigned', 'telegram', p_chat, s.display_name, null);
    return query select r.ok, r.code, r.order_status, r.payment_status; return;
  end if;
  return query select true, 'ok', o.status, o.payment_status;
end $$;

create or replace function public.tg_set_booking_status(p_chat bigint, p_booking uuid, p_to text, p_source text default 'bot')
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare s public.staff_telegram; b public.bookings; allowed text[];
begin
  s := public.tg_actor(p_chat);
  if s.chat_id is null or not public.tg_can(p_chat, 'bookings.manage') then
    return query select false, 'forbidden', null::text; return; end if;
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  if b.status = p_to then return query select true, 'same', b.status; return; end if;
  allowed := case b.status
    when 'new' then array['confirmed','declined']
    when 'confirmed' then array['cancelled']
    when 'declined' then array['confirmed']
    when 'cancelled' then array['confirmed']
    else array[]::text[] end;
  if not (p_to = any(allowed)) then return query select false, 'invalid', b.status; return; end if;
  update public.bookings set status = p_to where id = p_booking;
  insert into public.staff_actions(chat_id, actor_name, actor_role, source, action, entity, entity_id, details)
    values (p_chat, s.display_name, s.role, p_source, 'status:' || p_to, 'booking', p_booking::text,
            jsonb_build_object('from', b.status, 'code', b.code));
  return query select true, 'ok', p_to;
end $$;

-- 9. Сводка для главного экрана и аналитика (время — Алматы) ----------------------------------------
create or replace function public.tg_stats() returns jsonb
language sql stable security definer set search_path to '' as $$
  with t as (select (date_trunc('day', now() at time zone 'Asia/Almaty')) at time zone 'Asia/Almaty' as d0)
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
    'bookings_today',  (select count(*) from public.bookings
                         where booking_date = (now() at time zone 'Asia/Almaty')::date and status in ('new','confirmed'))
  ) $$;

create or replace function public.tg_analytics(p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path to '' as $$
  with o as (select * from public.orders where created_at >= p_from and created_at < p_to),
       ok as (select * from o where status <> 'cancelled')
  select jsonb_build_object(
    'orders', (select count(*) from ok),
    'cancelled', (select count(*) from o where status = 'cancelled'),
    'revenue', (select coalesce(sum(total),0) from ok),
    'paid', (select coalesce(sum(total),0) from ok where payment_status = 'paid'),
    'avg', (select coalesce(round(avg(total)),0) from ok),
    'delivery', (select count(*) from ok where fulfillment = 'delivery'),
    'pickup', (select count(*) from ok where fulfillment = 'pickup'),
    'bookings', (select count(*) from public.bookings where created_at >= p_from and created_at < p_to),
    'guests', (select coalesce(sum(guests),0) from public.bookings where created_at >= p_from and created_at < p_to and status = 'confirmed'),
    'top', (select coalesce(jsonb_agg(x order by x.qty desc), '[]') from (
              select i.item_name as name, sum(i.qty)::int as qty, sum(coalesce(i.price,0) * i.qty)::int as sum
              from public.order_items i join ok on ok.id = i.order_id group by i.item_name order by 2 desc limit 8) x),
    'days', (select coalesce(jsonb_agg(d order by d.day), '[]') from (
              select to_char(created_at at time zone 'Asia/Almaty', 'YYYY-MM-DD') as day, count(*)::int as n, sum(total)::int as sum
              from ok group by 1) d)
  ) $$;

-- Эти функции вызываются только сервером (бот, Mini App) с service_role.
revoke all on function public.tg_can(bigint,text), public.tg_perms(bigint), public.tg_actor(bigint),
  public.tg_set_order_status(bigint,uuid,text,text,text,text), public.tg_set_courier(bigint,uuid,text,text,text),
  public.tg_set_booking_status(bigint,uuid,text,text), public.tg_stats(), public.tg_analytics(timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.tg_can(bigint,text), public.tg_perms(bigint), public.tg_actor(bigint),
  public.tg_set_order_status(bigint,uuid,text,text,text,text), public.tg_set_courier(bigint,uuid,text,text,text),
  public.tg_set_booking_status(bigint,uuid,text,text), public.tg_stats(), public.tg_analytics(timestamptz,timestamptz)
  to service_role;

-- Чистка старых update_id раз в сутки.
select cron.schedule('taufik-tg-updates-cleanup', '17 3 * * *',
  $$delete from public.tg_updates where received_at < now() - interval '3 days'$$);

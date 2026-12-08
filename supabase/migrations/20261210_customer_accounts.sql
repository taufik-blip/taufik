-- Аккаунты клиентов: вход по SMS (Supabase Auth Phone OTP), профиль, адреса, история заказов и броней.
-- Миграция только добавляет таблицы, поля, функции и политики. Существующие данные не меняются.
-- Заказы и брони остаются в тех же таблицах (orders, bookings): к ним добавлено поле user_id.
-- Клиент не получает прямого чтения orders/bookings (там служебные поля): он читает свои данные
-- через функции my_* (security definer), которые проверяют auth.uid() и отдают только безопасные поля.

-- ───────────── Нормализация телефона (Казахстан: 8XXXXXXXXXX и +7XXXXXXXXXX → 7XXXXXXXXXX)
create or replace function public.phone_norm(p text)
returns text language sql immutable set search_path to '' as $$
  select case
    when d ~ '^8\d{10}$' then '7' || substr(d, 2)
    when d ~ '^7\d{9}$' then '7' || d
    else d end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') d) x;
$$;

-- ───────────── Профиль клиента
create table if not exists public.customer_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  first_name text not null check (char_length(btrim(first_name)) between 1 and 60),
  last_name text not null check (char_length(btrim(last_name)) between 1 and 60),
  phone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz
);
create index if not exists customer_profiles_phone_idx on public.customer_profiles (phone);
alter table public.customer_profiles enable row level security;
revoke all on public.customer_profiles from anon, authenticated;
grant select on public.customer_profiles to authenticated;
drop policy if exists "profile own read" on public.customer_profiles;
create policy "profile own read" on public.customer_profiles for select to authenticated
  using (user_id = (select auth.uid()));
drop trigger if exists customer_profiles_touch on public.customer_profiles;
create trigger customer_profiles_touch before update on public.customer_profiles
  for each row execute function public.touch_updated_at();

-- Телефон в профиле всегда берётся из auth.users (подтверждённый по SMS), клиент его не пишет.
create or replace function public.customer_sync_phone()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if new.phone is distinct from old.phone then
    update public.customer_profiles set phone = public.phone_norm(new.phone) where user_id = new.id;
  end if;
  return new;
end $$;
revoke all on function public.customer_sync_phone() from public, anon, authenticated;
drop trigger if exists customer_sync_phone on auth.users;
create trigger customer_sync_phone after update of phone on auth.users
  for each row execute function public.customer_sync_phone();

-- ───────────── Адреса доставки
create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  label text check (label is null or char_length(label) <= 40),
  address text not null check (char_length(btrim(address)) between 5 and 300),
  details text check (details is null or char_length(details) <= 200),
  zone_id uuid references public.delivery_zones(id) on delete set null,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists customer_addresses_user_idx on public.customer_addresses (user_id);
create unique index if not exists customer_addresses_one_default on public.customer_addresses (user_id) where is_default;
alter table public.customer_addresses enable row level security;
revoke all on public.customer_addresses from anon, authenticated;
grant select, insert, update, delete on public.customer_addresses to authenticated;
drop policy if exists "addresses own" on public.customer_addresses;
create policy "addresses own" on public.customer_addresses for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create or replace function public.customer_address_guard()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if tg_op = 'UPDATE' and new.user_id <> old.user_id then raise exception 'owner_change'; end if;
  if tg_op = 'INSERT' and (select count(*) from public.customer_addresses where user_id = new.user_id) >= 20 then
    raise exception 'too_many_addresses';
  end if;
  if new.is_default then
    update public.customer_addresses set is_default = false where user_id = new.user_id and id <> new.id and is_default;
  elsif tg_op = 'INSERT' and not exists (select 1 from public.customer_addresses where user_id = new.user_id) then
    new.is_default := true; -- первый адрес становится основным
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function public.customer_address_guard() from public, anon, authenticated;
drop trigger if exists customer_address_guard on public.customer_addresses;
create trigger customer_address_guard before insert or update on public.customer_addresses
  for each row execute function public.customer_address_guard();

-- ───────────── Связь заказов и броней с аккаунтом
alter table public.orders add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.bookings add column if not exists user_id uuid references auth.users(id) on delete set null;
create index if not exists orders_user_idx on public.orders (user_id, created_at desc) where user_id is not null;
create index if not exists bookings_user_idx on public.bookings (user_id, booking_date desc) where user_id is not null;

insert into public.settings(key, value) values ('customer_auth_required', '0') on conflict (key) do nothing;

-- ───────────── Мгновенные обновления статуса для клиента (Supabase Realtime, postgres_changes)
-- Клиент не читает orders/bookings напрямую, поэтому для Realtime есть отдельная лента customer_feed:
-- в ней только статусы и суммы (без служебных заметок и телефона курьера), читать можно только свои строки.
create table if not exists public.customer_feed (
  kind text not null check (kind in ('order', 'booking')),
  ref_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null,
  payment_status text,
  total integer,
  delivery_fee integer,
  updated_at timestamptz not null default now(),
  primary key (kind, ref_id)
);
create index if not exists customer_feed_user_idx on public.customer_feed (user_id);
alter table public.customer_feed enable row level security;
alter table public.customer_feed replica identity full;
revoke all on public.customer_feed from anon, authenticated;
grant select on public.customer_feed to authenticated;
drop policy if exists "feed own read" on public.customer_feed;
create policy "feed own read" on public.customer_feed for select to authenticated using (user_id = (select auth.uid()));
do $p$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'customer_feed') then
    alter publication supabase_realtime add table public.customer_feed;
  end if;
end $p$;

create or replace function public.customer_push()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if tg_op = 'UPDATE' and old.user_id is not null and new.user_id is distinct from old.user_id then
    delete from public.customer_feed where kind = left(tg_table_name, -1) and ref_id = new.id;
  end if;
  if new.user_id is null then return new; end if;
  if tg_table_name = 'orders' then
    insert into public.customer_feed(kind, ref_id, user_id, status, payment_status, total, delivery_fee, updated_at)
      values ('order', new.id, new.user_id, new.status, new.payment_status, new.total, new.delivery_fee, now())
      on conflict (kind, ref_id) do update set user_id = excluded.user_id, status = excluded.status,
        payment_status = excluded.payment_status, total = excluded.total, delivery_fee = excluded.delivery_fee, updated_at = now()
      where (public.customer_feed.status, public.customer_feed.payment_status, public.customer_feed.total, public.customer_feed.delivery_fee, public.customer_feed.user_id)
        is distinct from (excluded.status, excluded.payment_status, excluded.total, excluded.delivery_fee, excluded.user_id);
  else
    insert into public.customer_feed(kind, ref_id, user_id, status, payment_status, total, updated_at)
      values ('booking', new.id, new.user_id, new.status, new.payment_status, new.prepay_amount, now())
      on conflict (kind, ref_id) do update set user_id = excluded.user_id, status = excluded.status,
        payment_status = excluded.payment_status, total = excluded.total, updated_at = now()
      where (public.customer_feed.status, public.customer_feed.payment_status, public.customer_feed.total, public.customer_feed.user_id)
        is distinct from (excluded.status, excluded.payment_status, excluded.total, excluded.user_id);
  end if;
  return new;
exception when others then
  raise warning 'customer_push: %', sqlerrm; -- лента не должна мешать смене статуса
  return new;
end $$;
revoke all on function public.customer_push() from public, anon, authenticated;
drop trigger if exists orders_customer_push on public.orders;
create trigger orders_customer_push after insert or update on public.orders for each row execute function public.customer_push();
drop trigger if exists bookings_customer_push on public.bookings;
create trigger bookings_customer_push after insert or update on public.bookings for each row execute function public.customer_push();

-- ───────────── Функции для клиента
create or replace function public.customer_save_profile(p_first text, p_last text)
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); u auth.users; f text := btrim(coalesce(p_first, '')); l text := btrim(coalesce(p_last, ''));
begin
  if uid is null then return json_build_object('ok', false, 'error', 'auth'); end if;
  select * into u from auth.users where id = uid;
  if u.phone is null or u.phone_confirmed_at is null then return json_build_object('ok', false, 'error', 'phone'); end if;
  if char_length(f) not between 1 and 60 or char_length(l) not between 1 and 60
     or f ~ '[<>{}\\]' or l ~ '[<>{}\\]' then return json_build_object('ok', false, 'error', 'name'); end if;
  insert into public.customer_profiles(user_id, first_name, last_name, phone, last_seen_at)
    values (uid, f, l, public.phone_norm(u.phone), now())
    on conflict (user_id) do update set first_name = excluded.first_name, last_name = excluded.last_name;
  return json_build_object('ok', true);
end $$;

-- Прежние заказы и брони без аккаунта на тот же номер. Номер подтверждён SMS-кодом,
-- а привязка выполняется только по явному согласию клиента (customer_link_legacy).
create or replace function public.customer_legacy_scope()
returns table(kind text, id uuid) language sql stable security definer set search_path to '' as $$
  with me as (select public.phone_norm(u.phone) ph from auth.users u
              where u.id = auth.uid() and u.phone is not null and u.phone_confirmed_at is not null)
  select 'order', o.id from public.orders o, me
    where o.user_id is null and char_length(me.ph) >= 11 and public.phone_norm(o.customer_phone) = me.ph
  union all
  select 'booking', b.id from public.bookings b, me
    where b.user_id is null and char_length(me.ph) >= 11 and public.phone_norm(b.guest_phone) = me.ph;
$$;
revoke all on function public.customer_legacy_scope() from public, anon, authenticated;

create or replace function public.customer_link_legacy()
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); n_o int; n_b int;
begin
  if uid is null or not exists (select 1 from public.customer_profiles where user_id = uid) then
    return json_build_object('ok', false, 'error', 'auth'); end if;
  update public.orders set user_id = uid where id in (select id from public.customer_legacy_scope() where kind = 'order') and user_id is null;
  get diagnostics n_o = row_count;
  update public.bookings set user_id = uid where id in (select id from public.customer_legacy_scope() where kind = 'booking') and user_id is null;
  get diagnostics n_b = row_count;
  if n_o + n_b > 0 then
    insert into public.audit_log(actor_id, actor_role, action, entity, entity_id, summary)
      values (uid, 'customer', 'update', 'customer_profiles', uid::text,
              'Клиент привязал прежние заказы по подтверждённому номеру: заказов ' || n_o || ', броней ' || n_b);
  end if;
  return json_build_object('ok', true, 'orders', n_o, 'bookings', n_b);
end $$;

create or replace function public.my_order_json(o public.orders)
returns json language sql stable security definer set search_path to '' as $$
  select json_build_object('id', o.id, 'number', o.number, 'created_at', o.created_at, 'status', o.status,
    'payment_status', o.payment_status, 'payment_method', o.payment_method, 'fulfillment', o.fulfillment,
    'address', o.address, 'comment', o.comment, 'customer_name', o.customer_name, 'customer_phone', o.customer_phone,
    'subtotal', o.subtotal, 'pack_fee', o.pack_fee, 'pack_count', o.pack_count, 'delivery_fee', o.delivery_fee,
    'discount', o.discount, 'promo_code', o.promo_code, 'total', o.total, 'rejected_reason', o.rejected_reason,
    'courier_name', case when o.status in ('courier_assigned','picked_up','delivering','delivered') then o.courier_name end,
    'tracking_token', o.tracking_token,
    'items', coalesce((select json_agg(json_build_object('name', i.item_name, 'qty', i.qty, 'price', i.price) order by i.item_name)
                       from public.order_items i where i.order_id = o.id), '[]'::json));
$$;
revoke all on function public.my_order_json(public.orders) from public, anon, authenticated;

create or replace function public.my_booking_json(b public.bookings)
returns json language sql stable security definer set search_path to '' as $$
  select json_build_object('id', b.id, 'code', b.code, 'booking_date', b.booking_date, 'booking_time', to_char(b.booking_time, 'HH24:MI'),
    'guests', b.guests, 'comment', b.comment, 'wishes', b.wishes, 'status', b.status, 'payment_status', b.payment_status,
    'subtotal', b.subtotal, 'prepay_amount', b.prepay_amount, 'rest_amount', b.rest_amount, 'refund_amount', b.refund_amount,
    'prep_time', to_char(b.prep_time, 'HH24:MI'), 'attendance', b.attendance, 'cancelled_by', b.cancelled_by,
    'created_at', b.created_at, 'tracking_token', b.tracking_token,
    'items', coalesce((select json_agg(json_build_object('name', i.item_name, 'qty', i.qty, 'price', i.price) order by i.item_name)
                       from public.booking_items i where i.booking_id = b.id), '[]'::json));
$$;
revoke all on function public.my_booking_json(public.bookings) from public, anon, authenticated;

create or replace function public.my_account()
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); p public.customer_profiles; u auth.users; lo public.orders;
begin
  if uid is null then return json_build_object('ok', false, 'error', 'auth'); end if;
  select * into u from auth.users where id = uid;
  select * into p from public.customer_profiles where user_id = uid;
  if p.user_id is null then
    return json_build_object('ok', true, 'profile', null, 'phone', u.phone); end if;
  update public.customer_profiles set last_seen_at = now() where user_id = uid
    and (last_seen_at is null or last_seen_at < now() - interval '10 minutes');
  select * into lo from public.orders where user_id = uid order by created_at desc limit 1;
  return json_build_object('ok', true,
    'profile', json_build_object('first_name', p.first_name, 'last_name', p.last_name, 'phone', u.phone, 'created_at', p.created_at),
    'orders', (select count(*) from public.orders where user_id = uid),
    'bookings', (select count(*) from public.bookings where user_id = uid),
    'last_order', case when lo.id is null then null else public.my_order_json(lo) end,
    'legacy', json_build_object('orders', (select count(*) from public.customer_legacy_scope() where kind = 'order'),
                                'bookings', (select count(*) from public.customer_legacy_scope() where kind = 'booking')));
end $$;

create or replace function public.my_orders(p_limit int default 50, p_offset int default 0)
returns json language sql stable security definer set search_path to '' as $$
  select coalesce(json_agg(public.my_order_json(o) order by o.created_at desc), '[]'::json)
  from (select * from public.orders where user_id = auth.uid() and auth.uid() is not null
        order by created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 100) offset greatest(coalesce(p_offset, 0), 0)) o;
$$;

create or replace function public.my_order(p_id uuid)
returns json language sql stable security definer set search_path to '' as $$
  select json_build_object('order', public.my_order_json(o),
    'history', coalesce((select json_agg(json_build_object('to', h.to_value, 'at', h.created_at) order by h.created_at)
                         from public.order_status_history h where h.order_id = o.id and h.kind = 'status'), '[]'::json))
  from public.orders o where o.id = p_id and o.user_id = auth.uid() and auth.uid() is not null;
$$;

create or replace function public.my_bookings()
returns json language sql stable security definer set search_path to '' as $$
  select coalesce(json_agg(public.my_booking_json(b) order by b.booking_date desc, b.booking_time desc), '[]'::json)
  from public.bookings b where b.user_id = auth.uid() and auth.uid() is not null;
$$;

revoke all on function public.customer_save_profile(text, text), public.customer_link_legacy(), public.my_account(),
  public.my_orders(int, int), public.my_order(uuid), public.my_bookings() from public, anon;
grant execute on function public.customer_save_profile(text, text), public.customer_link_legacy(), public.my_account(),
  public.my_orders(int, int), public.my_order(uuid), public.my_bookings() to authenticated;

-- ───────────── Админ-панель: раздел «Клиенты»
-- Видят владелец, администратор и менеджер. Кухня — нет. Админы без роли в staff_roles — как раньше (полный доступ).
create or replace function public.can_view_customers()
returns boolean language sql stable security definer set search_path to '' as $$
  select public.has_role(array['owner','admin','manager'])
      or (public.is_admin() and not exists (select 1 from public.staff_roles s where s.user_id = auth.uid()));
$$;

-- Выручка клиента: заказы, кроме отменённых.
create or replace function public.admin_customers(p_q text default '', p_limit int default 50, p_offset int default 0)
returns json language plpgsql stable security definer set search_path to '' as $$
declare q text := btrim(coalesce(p_q, '')); qd text := regexp_replace(coalesce(p_q, ''), '\D', '', 'g'); r json;
begin
  if not public.can_view_customers() then raise exception 'forbidden' using errcode = '42501'; end if;
  with base as (
    select p.user_id, p.first_name, p.last_name, coalesce(public.phone_norm(u.phone), p.phone) phone, p.created_at, p.last_seen_at
    from public.customer_profiles p join auth.users u on u.id = p.user_id
    where q = '' or (p.first_name || ' ' || p.last_name) ilike '%' || q || '%' or (p.last_name || ' ' || p.first_name) ilike '%' || q || '%'
       or (char_length(qd) >= 3 and coalesce(u.phone, p.phone) like '%' || qd || '%')
  ), st as (
    select b.*,
      (select count(*) from public.orders o where o.user_id = b.user_id) orders,
      (select coalesce(sum(o.total), 0) from public.orders o where o.user_id = b.user_id and o.status <> 'cancelled') spent,
      (select count(*) from public.bookings k where k.user_id = b.user_id) bookings,
      (select max(o.created_at) from public.orders o where o.user_id = b.user_id) last_order_at
    from base b
  )
  select json_build_object('total', (select count(*) from base),
    'rows', coalesce((select json_agg(row_to_json(x)) from (select * from st order by coalesce(last_order_at, created_at) desc
      limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)) x), '[]'::json)) into r;
  return r;
end $$;

create or replace function public.admin_customer(p_user uuid)
returns json language plpgsql stable security definer set search_path to '' as $$
declare p public.customer_profiles; u auth.users;
begin
  if not public.can_view_customers() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into p from public.customer_profiles where user_id = p_user;
  if p.user_id is null then return null; end if;
  select * into u from auth.users where id = p_user;
  return json_build_object(
    'profile', json_build_object('user_id', p.user_id, 'first_name', p.first_name, 'last_name', p.last_name,
      'phone', coalesce(public.phone_norm(u.phone), p.phone), 'created_at', p.created_at, 'last_seen_at', p.last_seen_at,
      'last_sign_in_at', u.last_sign_in_at),
    'orders', coalesce((select json_agg(json_build_object('id', o.id, 'number', o.number, 'created_at', o.created_at, 'status', o.status,
        'payment_status', o.payment_status, 'payment_method', o.payment_method, 'fulfillment', o.fulfillment, 'address', o.address,
        'comment', o.comment, 'subtotal', o.subtotal, 'pack_fee', o.pack_fee, 'delivery_fee', o.delivery_fee, 'discount', o.discount,
        'promo_code', o.promo_code, 'total', o.total, 'admin_note', o.admin_note, 'customer_name', o.customer_name, 'customer_phone', o.customer_phone,
        'items', coalesce((select json_agg(json_build_object('name', i.item_name, 'qty', i.qty, 'price', i.price)) from public.order_items i where i.order_id = o.id), '[]'::json))
      order by o.created_at desc) from public.orders o where o.user_id = p_user), '[]'::json),
    'bookings', coalesce((select json_agg(json_build_object('id', b.id, 'code', b.code, 'booking_date', b.booking_date,
        'booking_time', to_char(b.booking_time, 'HH24:MI'), 'guests', b.guests, 'status', b.status, 'payment_status', b.payment_status,
        'subtotal', b.subtotal, 'prepay_amount', b.prepay_amount, 'wishes', b.wishes, 'comment', b.comment, 'attendance', b.attendance)
      order by b.booking_date desc, b.booking_time desc) from public.bookings b where b.user_id = p_user), '[]'::json),
    'spent', (select coalesce(sum(total), 0) from public.orders where user_id = p_user and status <> 'cancelled'),
    'last_activity', greatest(p.last_seen_at, u.last_sign_in_at, (select max(created_at) from public.orders where user_id = p_user),
      (select max(created_at) from public.bookings where user_id = p_user)));
end $$;

revoke all on function public.can_view_customers(), public.admin_customers(text, int, int), public.admin_customer(uuid) from public, anon;
grant execute on function public.can_view_customers(), public.admin_customers(text, int, int), public.admin_customer(uuid) to authenticated;
revoke all on function public.phone_norm(text) from public, anon, authenticated;

-- Служебные триггерные функции не должны вызываться напрямую через API (раньше были доступны anon).
revoke execute on function public.enqueue_order_notification(), public.enqueue_payment_notification() from public, anon, authenticated;

-- ───────────── Ограничение частоты SMS (используется хуком отправки SMS, см. функцию sms-send)
create table if not exists public.auth_sms_log (
  id bigint generated always as identity primary key,
  phone text not null,
  sent_at timestamptz not null default now(),
  ok boolean not null default true
);
create index if not exists auth_sms_log_phone_idx on public.auth_sms_log (phone, sent_at desc);
alter table public.auth_sms_log enable row level security;
revoke all on public.auth_sms_log from anon, authenticated;

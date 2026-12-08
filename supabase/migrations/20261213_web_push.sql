-- Web Push для клиентов: подписки браузера и очередь пуш-уведомлений о статусах заказов и броней.
-- Только добавочные изменения. Таблицы закрыты RLS без политик: доступ только через функции ниже
-- и Edge Functions (service role). Telegram остаётся основным каналом для персонала.

create table if not exists public.push_subscriptions (
  id bigint generated always as identity primary key,
  endpoint text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) between 80 and 100),
  auth text not null check (char_length(auth) between 16 and 32),
  user_id uuid references auth.users(id) on delete cascade,
  order_ids uuid[] not null default '{}',
  booking_ids uuid[] not null default '{}',
  ua text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_sent_at timestamptz,
  failures int not null default 0
);
create index if not exists push_subs_user on public.push_subscriptions(user_id) where user_id is not null;
create index if not exists push_subs_orders on public.push_subscriptions using gin(order_ids);
create index if not exists push_subs_bookings on public.push_subscriptions using gin(booking_ids);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;

create table if not exists public.push_queue (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('order', 'booking')),
  ref_id uuid not null,
  status text not null,
  state text not null default 'pending' check (state in ('pending', 'sent', 'skipped', 'failed')),
  attempts int not null default 0,
  sent int not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (kind, ref_id, status)
);
create index if not exists push_queue_pending on public.push_queue(next_attempt_at) where state = 'pending';
alter table public.push_queue enable row level security;
revoke all on public.push_queue from anon, authenticated;

-- Подписка: браузер присылает endpoint и ключи. Вошедший клиент получает пуши по всем своим заказам и броням;
-- гость — по заказу/брони, ссылку на которые знает (секретный tracking_token).
create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text,
  p_order_token text default null, p_booking_token text default null, p_ua text default null)
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); oid uuid; bid uuid;
begin
  if p_endpoint is null or p_endpoint !~ '^https://' or char_length(p_endpoint) > 1000
     or char_length(coalesce(p_p256dh, '')) not between 80 and 100 or char_length(coalesce(p_auth, '')) not between 16 and 32 then
    return json_build_object('ok', false, 'error', 'bad_subscription');
  end if;
  if uid is not null and not exists (select 1 from public.customer_profiles where user_id = uid) then uid := null; end if;
  if p_order_token ~ '^[0-9a-f]{32,64}$' then select id into oid from public.orders where tracking_token = p_order_token; end if;
  if p_booking_token ~ '^[0-9a-f]{32,64}$' then select id into bid from public.bookings where tracking_token = p_booking_token; end if;
  insert into public.push_subscriptions(endpoint, p256dh, auth, user_id, order_ids, booking_ids, ua)
    values (p_endpoint, p_p256dh, p_auth, uid,
      case when oid is null then '{}' else array[oid] end, case when bid is null then '{}' else array[bid] end, left(p_ua, 200))
  on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth,
    user_id = coalesce(uid, public.push_subscriptions.user_id),
    order_ids = (select coalesce(array_agg(x), '{}') from (select distinct x from unnest(public.push_subscriptions.order_ids || excluded.order_ids) x limit 30) s),
    booking_ids = (select coalesce(array_agg(x), '{}') from (select distinct x from unnest(public.push_subscriptions.booking_ids || excluded.booking_ids) x limit 30) s),
    ua = coalesce(excluded.ua, public.push_subscriptions.ua), failures = 0, updated_at = now();
  return json_build_object('ok', true, 'linked', json_build_object('account', uid is not null, 'order', oid is not null, 'booking', bid is not null));
end $$;
revoke all on function public.push_subscribe(text, text, text, text, text, text) from public;
grant execute on function public.push_subscribe(text, text, text, text, text, text) to anon, authenticated;

create or replace function public.push_unsubscribe(p_endpoint text)
returns json language sql security definer set search_path to '' as $$
  with d as (delete from public.push_subscriptions where endpoint = p_endpoint returning 1)
  select json_build_object('ok', true, 'removed', (select count(*) from d));
$$;
revoke all on function public.push_unsubscribe(text) from public;
grant execute on function public.push_unsubscribe(text) to anon, authenticated;

-- Изменение статуса → событие в очереди (одно на статус: повтор того же статуса не задвоит пуш).
create or replace function public.enqueue_customer_push()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if new.status is not distinct from old.status then return new; end if;
  if (tg_table_name = 'orders' and new.status in ('confirmed','cooking','ready','courier_assigned','delivering','delivered','completed','cancelled'))
     or (tg_table_name = 'bookings' and new.status in ('confirmed','declined','cancelled')) then
    insert into public.push_queue(kind, ref_id, status) values (left(tg_table_name, -1), new.id, new.status)
      on conflict (kind, ref_id, status) do nothing;
  end if;
  return new;
exception when others then
  raise warning 'enqueue_customer_push: %', sqlerrm;
  return new;
end $$;
revoke all on function public.enqueue_customer_push() from public, anon, authenticated;

drop trigger if exists orders_web_push on public.orders;
create trigger orders_web_push after update of status on public.orders for each row execute function public.enqueue_customer_push();
drop trigger if exists bookings_web_push on public.bookings;
create trigger bookings_web_push after update of status on public.bookings for each row execute function public.enqueue_customer_push();

-- Выход из аккаунта: устройство перестаёт получать пуши по заказам аккаунта (гостевые привязки остаются).
create or replace function public.push_detach(p_endpoint text)
returns json language sql security definer set search_path to '' as $$
  with u as (update public.push_subscriptions set user_id = null, updated_at = now()
    where endpoint = p_endpoint and user_id = auth.uid() returning 1)
  select json_build_object('ok', true, 'detached', (select count(*) from u));
$$;
revoke all on function public.push_detach(text) from public, anon;
grant execute on function public.push_detach(text) to authenticated;

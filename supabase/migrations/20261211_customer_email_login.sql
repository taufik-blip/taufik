-- Вход клиентов по коду из письма (Supabase Auth Email OTP) вместо SMS — без расходов на SMS.
-- Только добавочные изменения: поле phone_verified в профиле, телефон для связи вводит сам клиент.
-- Привязка прежних заказов по номеру остаётся только для номеров, подтверждённых по SMS
-- (customer_legacy_scope требует phone_confirmed_at): номер, введённый вручную, чужие заказы не открывает.

alter table public.customer_profiles add column if not exists phone_verified boolean not null default false;
update public.customer_profiles p set phone_verified = true
  from auth.users u where u.id = p.user_id and u.phone is not null and u.phone_confirmed_at is not null and not p.phone_verified;

create or replace function public.customer_sync_phone()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  if new.phone is not null and new.phone is distinct from old.phone then
    update public.customer_profiles set phone = public.phone_norm(new.phone), phone_verified = new.phone_confirmed_at is not null
      where user_id = new.id;
  end if;
  return new;
end $$;
revoke all on function public.customer_sync_phone() from public, anon, authenticated;

-- Профиль: вход подтверждён почтой или SMS. При входе по почте телефон для связи обязателен (формат +7XXXXXXXXXX).
drop function if exists public.customer_save_profile(text, text);
create or replace function public.customer_save_profile(p_first text, p_last text, p_phone text default null)
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); u auth.users; f text := btrim(coalesce(p_first, '')); l text := btrim(coalesce(p_last, ''));
  ph text; ver boolean;
begin
  if uid is null then return json_build_object('ok', false, 'error', 'auth'); end if;
  select * into u from auth.users where id = uid;
  if not ((u.phone is not null and u.phone_confirmed_at is not null) or (u.email is not null and u.email_confirmed_at is not null)) then
    return json_build_object('ok', false, 'error', 'auth'); end if;
  if char_length(f) not between 1 and 60 or char_length(l) not between 1 and 60
     or f ~ '[<>{}\\]' or l ~ '[<>{}\\]' then return json_build_object('ok', false, 'error', 'name'); end if;
  if u.phone is not null and u.phone_confirmed_at is not null then
    ph := public.phone_norm(u.phone); ver := true;
  else
    ph := public.phone_norm(p_phone); ver := false;
    if ph is null or ph !~ '^7\d{10}$' then
      ph := (select phone from public.customer_profiles where user_id = uid);
      if ph is null or p_phone is not null then return json_build_object('ok', false, 'error', 'phone_format'); end if;
    end if;
  end if;
  insert into public.customer_profiles(user_id, first_name, last_name, phone, phone_verified, last_seen_at)
    values (uid, f, l, ph, ver, now())
    on conflict (user_id) do update set first_name = excluded.first_name, last_name = excluded.last_name,
      phone = excluded.phone, phone_verified = excluded.phone_verified;
  return json_build_object('ok', true);
end $$;
revoke all on function public.customer_save_profile(text, text, text) from public, anon;
grant execute on function public.customer_save_profile(text, text, text) to authenticated;

create or replace function public.my_account()
returns json language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid(); p public.customer_profiles; u auth.users; lo public.orders;
begin
  if uid is null then return json_build_object('ok', false, 'error', 'auth'); end if;
  select * into u from auth.users where id = uid;
  select * into p from public.customer_profiles where user_id = uid;
  if p.user_id is null then
    return json_build_object('ok', true, 'profile', null, 'phone', u.phone, 'email', u.email); end if;
  update public.customer_profiles set last_seen_at = now() where user_id = uid
    and (last_seen_at is null or last_seen_at < now() - interval '10 minutes');
  select * into lo from public.orders where user_id = uid order by created_at desc limit 1;
  return json_build_object('ok', true,
    'profile', json_build_object('first_name', p.first_name, 'last_name', p.last_name, 'phone', coalesce(public.phone_norm(u.phone), p.phone),
      'email', u.email, 'phone_verified', p.phone_verified, 'created_at', p.created_at),
    'orders', (select count(*) from public.orders where user_id = uid),
    'bookings', (select count(*) from public.bookings where user_id = uid),
    'last_order', case when lo.id is null then null else public.my_order_json(lo) end,
    'legacy', json_build_object('orders', (select count(*) from public.customer_legacy_scope() where kind = 'order'),
                                'bookings', (select count(*) from public.customer_legacy_scope() where kind = 'booking')));
end $$;

create or replace function public.admin_customers(p_q text default '', p_limit int default 50, p_offset int default 0)
returns json language plpgsql stable security definer set search_path to '' as $$
declare q text := btrim(coalesce(p_q, '')); qd text := regexp_replace(coalesce(p_q, ''), '\D', '', 'g'); r json;
begin
  if not public.can_view_customers() then raise exception 'forbidden' using errcode = '42501'; end if;
  with base as (
    select p.user_id, p.first_name, p.last_name, coalesce(public.phone_norm(u.phone), p.phone) phone, u.email, p.created_at, p.last_seen_at
    from public.customer_profiles p join auth.users u on u.id = p.user_id
    where q = '' or (p.first_name || ' ' || p.last_name) ilike '%' || q || '%' or (p.last_name || ' ' || p.first_name) ilike '%' || q || '%'
       or (char_length(qd) >= 3 and coalesce(u.phone, p.phone) like '%' || qd || '%')
       or (position('@' in q) > 0 and u.email ilike '%' || q || '%')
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
      'phone', coalesce(public.phone_norm(u.phone), p.phone), 'email', u.email, 'phone_verified', p.phone_verified, 'created_at', p.created_at, 'last_seen_at', p.last_seen_at,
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

-- Пустой телефон → null (иначе coalesce(phone_norm(u.phone), p.phone) терял телефон из профиля у клиентов, вошедших по почте).
create or replace function public.phone_norm(p text)
returns text language sql immutable set search_path to '' as $$
  select case
    when d = '' then null
    when d ~ '^8\d{10}$' then '7' || substr(d, 2)
    when d ~ '^7\d{9}$' then '7' || d
    else d end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') d) x;
$$;
revoke all on function public.phone_norm(text) from public, anon, authenticated;

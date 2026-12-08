-- Аналитика для админ-панели на реальных данных. Только добавочные изменения.
-- Выручка = сумма total завершённых продаж (status delivered/completed, без возвратов) по ценам,
-- зафиксированным в заказе в момент оформления (orders.total, order_items.price). Это выручка, не прибыль.
-- Период — даты в часовом поясе ресторана (Asia/Almaty), обе границы включительно.
-- Предыдущий период той же длины — для динамики. Доступ: владелец, администратор, менеджер.

create or replace function public.admin_analytics(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  tz constant text := 'Asia/Almaty';
  f timestamptz; t timestamptz; pf timestamptz; len int; r jsonb;
begin
  if not (public.has_role(array['owner','admin','manager'])
          or (public.is_admin() and not exists (select 1 from public.staff_roles s where s.user_id = auth.uid()))) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 731 then
    raise exception 'bad_period' using errcode = '22023';
  end if;
  len := p_to - p_from + 1;
  f := p_from::timestamp at time zone tz;
  t := (p_to + 1)::timestamp at time zone tz;
  pf := (p_from - len)::timestamp at time zone tz;

  with
  allo as (select o.*, coalesce(o.user_id::text, public.phone_norm(o.customer_phone)) ck,
             (o.status in ('delivered','completed') and o.payment_status <> 'refunded') sale
           from public.orders o where o.created_at >= pf and o.created_at < t),
  cur as (select * from allo where created_at >= f),
  s as (select * from cur where sale),
  ps as (select * from allo where created_at < f and sale),
  it as (select i.item_name, i.qty, coalesce(i.price, 0) price, s.created_at from public.order_items i join s on s.id = i.order_id),
  cust as (select s.ck, min(s.created_at) first_here,
             exists (select 1 from public.orders o2 where o2.status in ('delivered','completed') and o2.payment_status <> 'refunded'
                     and o2.created_at < f and coalesce(o2.user_id::text, public.phone_norm(o2.customer_phone)) = s.ck) seen_before,
             count(*) n
           from s where s.ck is not null group by s.ck),
  bk as (select * from public.bookings b where b.booking_date between p_from and p_to),
  days as (select d::date as day from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') d)
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to, 'days', len, 'prev_from', p_from - len, 'prev_to', p_from - 1),
    'summary', jsonb_build_object(
      'revenue', (select coalesce(sum(total), 0) from s),
      'orders', (select count(*) from s),
      'avg', (select coalesce(round(avg(total)), 0) from s),
      'items_sold', (select coalesce(sum(qty), 0) from it),
      'items_revenue', (select coalesce(sum(qty * price), 0) from it),
      'delivery_fees', (select coalesce(sum(delivery_fee), 0) from s),
      'pack_fees', (select coalesce(sum(pack_fee), 0) from s),
      'discounts', (select coalesce(sum(discount), 0) from s),
      'cancelled', (select count(*) from cur where status = 'cancelled'),
      'refunded', (select count(*) from cur where payment_status = 'refunded'),
      'in_progress', (select count(*) from cur where not sale and status not in ('cancelled','delivered','completed')),
      'all_orders', (select count(*) from cur)),
    'prev', jsonb_build_object(
      'revenue', (select coalesce(sum(total), 0) from ps),
      'orders', (select count(*) from ps),
      'avg', (select coalesce(round(avg(total)), 0) from ps)),
    'customers', jsonb_build_object(
      'total', (select count(*) from cust),
      'new', (select count(*) from cust where not seen_before),
      'repeat', (select count(*) from cust where seen_before or n > 1),
      'accounts', (select count(*) from public.customer_profiles p where p.created_at >= f and p.created_at < t)),
    'fulfillment', (select coalesce(jsonb_object_agg(x.fulfillment, jsonb_build_object('orders', x.n, 'revenue', x.rev)), '{}') from (
        select fulfillment, count(*) n, sum(total) rev from s group by fulfillment) x),
    'days', (select jsonb_agg(jsonb_build_object('day', d.day, 'orders', coalesce(x.n, 0), 'revenue', coalesce(x.rev, 0)) order by d.day)
        from days d left join (select (created_at at time zone tz)::date as day, count(*) n, sum(total) rev from s group by 1) x on x.day = d.day),
    'months', (select coalesce(jsonb_agg(jsonb_build_object('month', x.m, 'orders', x.n, 'revenue', x.rev) order by x.m), '[]') from (
        select to_char(created_at at time zone tz, 'YYYY-MM') m, count(*) n, sum(total) rev from s group by 1) x),
    'hours', (select jsonb_agg(jsonb_build_object('hour', h, 'orders', coalesce(x.n, 0), 'revenue', coalesce(x.rev, 0)) order by h)
        from generate_series(0, 23) h left join (select extract(hour from created_at at time zone tz)::int hr, count(*) n, sum(total) rev from s group by 1) x on x.hr = h),
    'weekdays', (select jsonb_agg(jsonb_build_object('dow', w, 'orders', coalesce(x.n, 0), 'revenue', coalesce(x.rev, 0)) order by w)
        from generate_series(1, 7) w left join (select extract(isodow from created_at at time zone tz)::int dw, count(*) n, sum(total) rev from s group by 1) x on x.dw = w),
    'top', (select coalesce(jsonb_agg(x order by x.qty desc, x.revenue desc), '[]') from (
        select item_name name, sum(qty)::int qty, sum(qty * price)::bigint revenue from it group by item_name order by 2 desc, 3 desc limit 10) x),
    -- Наименее популярные: блюда меню, которые сейчас продаются, включая не заказанные ни разу за период.
    'bottom', (select coalesce(jsonb_agg(x order by x.qty, x.name), '[]') from (
        select m.name, coalesce(sum(it.qty), 0)::int qty, coalesce(sum(it.qty * it.price), 0)::bigint revenue
        from public.menu_items m left join it on it.item_name = m.name
        where m.status = 'visible' and m.price is not null
        group by m.name order by 2, 1 limit 10) x),
    'bookings', jsonb_build_object(
      'total', (select count(*) from bk),
      'confirmed', (select count(*) from bk where status = 'confirmed'),
      'new', (select count(*) from bk where status = 'new'),
      'declined', (select count(*) from bk where status = 'declined'),
      'cancelled', (select count(*) from bk where status = 'cancelled'),
      'guests', (select coalesce(sum(guests), 0) from bk where status = 'confirmed'),
      'came', (select count(*) from bk where attendance = 'arrived'),
      'no_show', (select count(*) from bk where attendance = 'no_show'),
      'prepaid', (select coalesce(sum(prepay_amount), 0) from bk where payment_status = 'paid'))
  ) into r;
  return r;
end $$;
revoke all on function public.admin_analytics(date, date) from public, anon;
grant execute on function public.admin_analytics(date, date) to authenticated;

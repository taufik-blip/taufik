-- Разделы аналитики в Mini App: блюда, сайт по дням, заказы по часам. Только добавочные изменения, без новых таблиц.
-- Доступ только service role (Edge Function tg-app проверяет право analytics).
create or replace function public.tg_analytics_more(p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path to '' as $$
  with ok as (select id, created_at from public.orders where created_at >= p_from and created_at < p_to and status <> 'cancelled'),
       it as (select i.item_name, i.qty, coalesce(i.price, 0) price from public.order_items i join ok on ok.id = i.order_id)
  select jsonb_build_object(
    'items_sold', (select coalesce(sum(qty), 0) from it),
    'dishes_sold', (select count(distinct item_name) from it),
    'top', (select coalesce(jsonb_agg(x order by x.qty desc, x.sum desc), '[]') from (
        select item_name name, sum(qty)::int qty, sum(qty * price)::bigint sum from it group by 1 order by 2 desc, 3 desc limit 10) x),
    -- Наименее популярные среди блюд, которые сейчас продаются (включая не заказанные ни разу).
    'bottom', (select coalesce(jsonb_agg(x order by x.qty, x.name), '[]') from (
        select m.name, coalesce(sum(it.qty), 0)::int qty, coalesce(sum(it.qty * it.price), 0)::bigint sum
        from public.menu_items m left join it on it.item_name = m.name
        where m.status = 'visible' and m.price is not null group by m.name order by 2, 1 limit 8) x),
    'hours', (select jsonb_agg(jsonb_build_object('h', h, 'n', coalesce(x.n, 0)) order by h)
        from generate_series(0, 23) h left join (select extract(hour from created_at at time zone 'Asia/Almaty')::int hr, count(*) n from ok group by 1) x on x.hr = h),
    'site_days', (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'visitors', n, 'views', v) order by day), '[]') from (
        select day, count(*) n, sum(views) v from public.site_visits
        where day between (p_from at time zone 'Asia/Almaty')::date and (p_to at time zone 'Asia/Almaty')::date group by day) s)
  ) $$;
revoke all on function public.tg_analytics_more(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.tg_analytics_more(timestamptz, timestamptz) to service_role;

-- Посещаемость сайта и число зарегистрированных клиентов — для бота и аналитики. Только добавочные изменения.
-- Без персональных данных: браузер хранит случайный идентификатор (localStorage), IP и user-agent не сохраняются.
-- Одна строка на посетителя в день; «сейчас на сайте» — активность за последние 5 минут.

create table if not exists public.site_visits (
  day date not null,
  vid text not null,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  views int not null default 0,
  user_id uuid references auth.users(id) on delete set null,
  primary key (day, vid)
);
create index if not exists site_visits_last on public.site_visits(last_at);
alter table public.site_visits enable row level security;
revoke all on public.site_visits from anon, authenticated;

create or replace function public.track_visit(p_vid text, p_view boolean default true)
returns void language plpgsql security definer set search_path to '' as $$
declare uid uuid := auth.uid();
begin
  if p_vid is null or p_vid !~ '^[A-Za-z0-9_-]{16,64}$' then return; end if;
  if uid is not null and not exists (select 1 from public.customer_profiles where user_id = uid) then uid := null; end if;
  insert into public.site_visits(day, vid, views, user_id)
    values ((now() at time zone 'Asia/Almaty')::date, p_vid, case when p_view then 1 else 0 end, uid)
  on conflict (day, vid) do update set last_at = now(),
    views = least(public.site_visits.views + case when p_view then 1 else 0 end, 1000),
    user_id = coalesce(excluded.user_id, public.site_visits.user_id);
end $$;
revoke all on function public.track_visit(text, boolean) from public;
grant execute on function public.track_visit(text, boolean) to anon, authenticated;

-- Аудитория для бота (service role). Период — для экрана аналитики.
create or replace function public.tg_audience(p_from timestamptz default null, p_to timestamptz default null)
returns jsonb language sql stable security definer set search_path to '' as $$
  with t as (select (now() at time zone 'Asia/Almaty')::date d,
                    (date_trunc('day', now() at time zone 'Asia/Almaty')) at time zone 'Asia/Almaty' d0)
  select jsonb_build_object(
    'online', (select count(*) from public.site_visits where last_at > now() - interval '5 minutes'),
    'visitors_today', (select count(*) from public.site_visits, t where day = t.d),
    'views_today', (select coalesce(sum(views), 0) from public.site_visits, t where day = t.d),
    'logged_today', (select count(*) from public.site_visits, t where day = t.d and user_id is not null),
    'visitors_7d', (select count(distinct vid) from public.site_visits, t where day > t.d - 7),
    'visitors_30d', (select count(distinct vid) from public.site_visits, t where day > t.d - 30),
    'customers_total', (select count(*) from public.customer_profiles),
    'customers_today', (select count(*) from public.customer_profiles, t where created_at >= t.d0),
    'customers_7d', (select count(*) from public.customer_profiles where created_at >= now() - interval '7 days'),
    'period_visitors', case when p_from is null then null else (select count(distinct vid) from public.site_visits
        where day between (p_from at time zone 'Asia/Almaty')::date and (p_to at time zone 'Asia/Almaty')::date) end,
    'period_views', case when p_from is null then null else (select coalesce(sum(views), 0) from public.site_visits
        where day between (p_from at time zone 'Asia/Almaty')::date and (p_to at time zone 'Asia/Almaty')::date) end,
    'period_customers', case when p_from is null then null else (select count(*) from public.customer_profiles
        where created_at >= p_from and created_at < p_to) end
  ) $$;
revoke all on function public.tg_audience(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.tg_audience(timestamptz, timestamptz) to service_role;

-- Для админки: та же аудитория за период (владелец, администратор, менеджер).
create or replace function public.admin_audience(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if not public.can_view_customers() then raise exception 'forbidden' using errcode = '42501'; end if;
  return public.tg_audience(p_from::timestamp at time zone 'Asia/Almaty', (p_to + 1)::timestamp at time zone 'Asia/Almaty')
    || jsonb_build_object('days', (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'visitors', n, 'views', v) order by day), '[]')
         from (select day, count(*) n, sum(views) v from public.site_visits where day between p_from and p_to group by day) x));
end $$;
revoke all on function public.admin_audience(date, date) from public, anon;
grant execute on function public.admin_audience(date, date) to authenticated;

-- Хранить не дольше 400 дней.
select cron.schedule('taufik-site-visits-cleanup', '41 3 * * *', $$delete from public.site_visits where day < current_date - 400$$)
where not exists (select 1 from cron.job where jobname = 'taufik-site-visits-cleanup');

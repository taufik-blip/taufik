-- Текущая попытка оплаты брони: сначала незавершённая (ожидает/проверяется), затем самая новая.
-- Раньше при двух попытках, созданных в одну и ту же секунду, могла выбираться устаревшая.
create or replace function public.payment_apply(p_booking uuid, p_to text, p_received int, p_note text, p_actor text)
returns table(ok boolean, code text, status text)
language plpgsql security definer set search_path to '' as $$
declare p public.payments; b public.bookings; allowed text[];
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then return query select false, 'not_found', null::text; return; end if;
  select * into p from public.payments x where x.booking_id = p_booking order by (x.status in ('awaiting_payment','payment_processing')) desc, x.created_at desc, x.id desc limit 1 for update;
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
  select * into p from public.payments x where x.booking_id = p_booking order by (x.status in ('awaiting_payment','payment_processing')) desc, x.created_at desc, x.id desc limit 1;
  if p.id is not null and p.status not in ('payment_failed','payment_expired') then return query select false, 'invalid', p.status; return; end if;
  if (b.booking_date + b.booking_time) at time zone 'Asia/Almaty' < now() then return query select false, 'too_late', b.payment_status; return; end if;
  select count(*) + 1 into n from public.payments where booking_id = p_booking;
  mins := coalesce(nullif((select value from public.settings where key = 'booking_payment_minutes'), '')::int, 60);
  insert into public.payments(ref, booking_id, amount, payer_name, expires_at)
    values (b.code || '-' || n, b.id, b.prepay_amount, b.payer_name, now() + make_interval(mins => mins));
  update public.bookings set payment_status = 'awaiting_payment', payment_due_at = now() + make_interval(mins => mins) where id = p_booking;
  return query select true, 'ok', 'awaiting_payment'::text;
end $$;

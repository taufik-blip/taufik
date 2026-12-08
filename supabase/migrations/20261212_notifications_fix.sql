-- Исправление очереди уведомлений: upsert доставок с onConflict (parent_id, chat_id) не находил
-- частичный индекс (where parent_id is not null), поэтому строки доставки не создавались.
-- Добавляем обычное уникальное ограничение. У событий parent_id = null — они между собой не конфликтуют.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'outbox_parent_chat_uq') then
    alter table public.notifications_outbox add constraint outbox_parent_chat_uq unique (parent_id, chat_id);
  end if;
end $$;

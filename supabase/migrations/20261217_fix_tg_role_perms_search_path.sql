-- Безопасность: фиксируем search_path у функции tg_role_perms (замечание Supabase «Function Search Path Mutable»).
-- Поведение функции не меняется: она и так работает со схемой public.
alter function public.tg_role_perms(text) set search_path = public, pg_temp;

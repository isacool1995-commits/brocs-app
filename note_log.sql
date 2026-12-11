-- Журнал примечаний сделок для аналитики: каждое новое примечание (в том числе системное — смена этапа, ответственного)
-- база сама копирует в маленькую таблицу note_log. Отчёты читают её, а не перебирают примечания внутри тысяч сделок.
create table if not exists public.note_log (
  id bigserial primary key, deal text not null, at text not null, by text not null default '', sys boolean not null default false,
  kind text not null default '', text text not null default '', pipeline text not null default 'main');
create unique index if not exists note_log_uniq on public.note_log (deal, at, by, md5(text));
create index if not exists note_log_at on public.note_log (at);
create index if not exists note_log_by_at on public.note_log (by, at);
create index if not exists note_log_deal_at on public.note_log (deal, at);
alter table public.note_log enable row level security;
revoke all on public.note_log from anon, authenticated;

-- Новые примечания: что есть в новой версии сделки и не было в старой. Примечания дописываются в конец (а заявки с сайта — в начало),
-- поэтому сверяем только первые 3 и последние 30.
create or replace function public.note_log_trg() returns trigger language plpgsql security definer set search_path = public as $$
declare
  nn jsonb := case when jsonb_typeof(new.data->'notes') = 'array' then new.data->'notes' else '[]'::jsonb end;
  oo jsonb := case when tg_op = 'UPDATE' and jsonb_typeof(old.data->'notes') = 'array' then old.data->'notes' else '[]'::jsonb end;
  len int := jsonb_array_length(nn);
begin
  if nn = oo then return null; end if;
  insert into public.note_log (deal, at, by, sys, kind, text, pipeline)
  select new.id, x->>'at', coalesce(x->>'by', ''), coalesce(x->>'sys', '') = 'true', coalesce(x->>'kind', ''), left(coalesce(x->>'text', ''), 500),
    coalesce(nullif(new.data->>'pipeline', ''), 'main')
  from jsonb_array_elements(nn) with ordinality e(x, i)
  where (i <= 3 or i > len - 30) and coalesce(x->>'at', '') <> '' and not (oo @> jsonb_build_array(x))
  on conflict do nothing;
  return null;
end $$;
drop trigger if exists note_log_trg on public.docs;
create trigger note_log_trg after insert or update of data on public.docs for each row when (new.col = 'deals') execute function public.note_log_trg();

-- Сделки в работе по ответственным без чтения самих сделок
-- отдельно, без блокировки записи: create index concurrently if not exists docs_deals_open_owner on public.docs ((data->>'owner'), (nullif(data->>'budget', '')::numeric))
--   where col = 'deals' and coalesce(data->>'stage', '') not in ('won', 'lost', 'cold');
select 'ok' as result;

-- Заполнение прошлым (запускается частями по id сделок):
-- insert into public.note_log (deal, at, by, sys, kind, text, pipeline)
-- select d.id, x->>'at', coalesce(x->>'by',''), coalesce(x->>'sys','')='true', coalesce(x->>'kind',''), left(coalesce(x->>'text',''),500), coalesce(nullif(d.data->>'pipeline',''),'main')
-- from public.docs d, jsonb_array_elements(case when jsonb_typeof(d.data->'notes')='array' then d.data->'notes' else '[]'::jsonb end) x
-- where d.col='deals' and d.id >= :a and d.id < :b and (x->>'at') >= '2026-09-01' on conflict do nothing;

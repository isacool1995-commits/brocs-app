-- Брокс CRM: схема базы. Запускается один раз в Supabase → SQL Editor.

create table if not exists public.docs (
  col text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);
alter table public.docs enable row level security;

create or replace function public.docs_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists docs_touch on public.docs;
create trigger docs_touch before update on public.docs for each row execute function public.docs_touch();

-- Карточка текущего сотрудника
create or replace function public.me() returns jsonb
language sql stable security definer set search_path = public as $$
  select data from docs where col = 'members' and id = auth.uid()::text
$$;

-- Профиль доступа текущего сотрудника; null — нет доступа (не в команде или заблокирован)
create or replace function public.my_role() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare m jsonb; r jsonb; rid text;
begin
  m := public.me();
  if m is null or coalesce((m->>'blocked')::boolean, false) then return null; end if;
  rid := coalesce(nullif(m->>'access', ''), case when m->>'role' = 'Руководитель' then 'r_admin' else 'r_manager' end);
  if rid = 'r_admin' then return '{"manage": true}'::jsonb; end if;
  select data into r from docs where col = 'roles' and id = rid;
  if r is null then select data into r from docs where col = 'roles' and id = 'r_manager'; end if;
  return coalesce(r, '{}'::jsonb);
end $$;

create or replace function public.is_active() returns boolean
language sql stable security definer set search_path = public as $$
  select public.my_role() is not null
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((public.my_role()->>'manage')::boolean, false)
$$;

-- Может ли текущий сотрудник выполнить действие act над записью d из коллекции c
create or replace function public.can_do(c text, act text, d jsonb) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lvl text; mydept text; odept text; pid text;
begin
  r := public.my_role();
  if r is null then return false; end if;
  if coalesce((r->>'manage')::boolean, false) then return true; end if;
  -- участник сделки видит её (и через неё — переписку), даже если сделка чужая
  if c = 'deals' and act = 'view' and jsonb_typeof(d->'parts') = 'array' and d->'parts' ? auth.uid()::text then return true; end if;
  if c = 'deals' and jsonb_typeof(r->'pipes') = 'array' then
    pid := coalesce(nullif(d->>'pipeline', ''), 'main');
    if not (r->'pipes' ? pid) then return false; end if;
  end if;
  lvl := coalesce(r->'perms'->c->>act, 'none');
  if lvl = 'all' then return true; end if;
  if lvl = 'none' then return false; end if;
  if act = 'create' then return true; end if;
  if d->>'owner' = auth.uid()::text then return true; end if;
  if lvl = 'dept' then
    mydept := public.me()->>'dept';
    select data->>'dept' into odept from docs where col = 'members' and id = d->>'owner';
    return coalesce(mydept, '') <> '' and mydept = odept;
  end if;
  return false;
end $$;

drop policy if exists docs_select on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;

create policy docs_select on public.docs for select to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_active()
       else public.can_do(col, 'view', data) end);

create policy docs_insert on public.docs for insert to authenticated with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       else public.can_do(col, 'create', data) end);

create policy docs_update on public.docs for update to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       else public.can_do(col, 'edit', data) end)
  with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       else public.is_active() end);

create policy docs_delete on public.docs for delete to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       else public.can_do(col, 'del', data) end);

grant select, insert, update, delete on public.docs to authenticated;
revoke all on public.docs from anon;

-- Живые обновления у всех открытых вкладок
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- Начальные профили доступа и отделы
insert into public.docs (col, id, data) values
('roles','r_admin','{"name":"Администратор","manage":true,"reports":true,"pipes":"all","order":0,"perms":{"deals":{"create":"all","view":"all","edit":"all","del":"all"},"contacts":{"create":"all","view":"all","edit":"all","del":"all"},"companies":{"create":"all","view":"all","edit":"all","del":"all"},"tasks":{"create":"all","view":"all","edit":"all","del":"all"}}}'),
('roles','r_manager','{"name":"Менеджер","manage":false,"reports":false,"pipes":"all","order":1,"perms":{"deals":{"create":"all","view":"dept","edit":"own","del":"none"},"contacts":{"create":"all","view":"all","edit":"own","del":"none"},"companies":{"create":"all","view":"all","edit":"own","del":"none"},"tasks":{"create":"all","view":"own","edit":"own","del":"own"}}}'),
('roles','r_intern','{"name":"Стажёр","manage":false,"reports":false,"pipes":"all","order":2,"perms":{"deals":{"create":"all","view":"own","edit":"own","del":"none"},"contacts":{"create":"all","view":"own","edit":"own","del":"none"},"companies":{"create":"all","view":"own","edit":"own","del":"none"},"tasks":{"create":"all","view":"own","edit":"own","del":"none"}}}'),
('depts','d_sales','{"name":"Отдел продаж","order":0}'),
('depts','d_reg','{"name":"Отдел регистрации","order":1}'),
('depts','d_tech','{"name":"Техобслуживание","order":2}')
on conflict (col, id) do nothing;
-- Безопасность: белый список IP проверяется на сервере. Администратор под ограничение не попадает.
create or replace function public.client_ip() returns text
language sql stable as $$
  select nullif(trim(split_part(coalesce(
    current_setting('request.headers', true)::json->>'x-forwarded-for',
    current_setting('request.headers', true)::json->>'cf-connecting-ip', ''), ',', 1)), '')
$$;

create or replace function public.my_role() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare m jsonb; r jsonb; rid text; sec jsonb; ip text;
begin
  m := public.me();
  if m is null or coalesce((m->>'blocked')::boolean, false) then return null; end if;
  rid := coalesce(nullif(m->>'access', ''), case when m->>'role' = 'Руководитель' then 'r_admin' else 'r_manager' end);
  if rid = 'r_admin' then return '{"manage": true}'::jsonb; end if;
  select data into sec from docs where col = 'config' and id = 'security';
  if coalesce((sec->>'ipEnabled')::boolean, false) then
    ip := public.client_ip();
    if ip is null or not (coalesce(sec->'ips', '[]'::jsonb) ? ip) then return null; end if;
  end if;
  select data into r from docs where col = 'roles' and id = rid;
  if r is null then select data into r from docs where col = 'roles' and id = 'r_manager'; end if;
  return coalesce(r, '{}'::jsonb);
end $$;
-- Почта: подключённые ящики (только для сервера) и права на письма
create table if not exists public.mail_accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text,
  imap_host text not null,
  imap_port int not null default 993,
  smtp_host text not null,
  smtp_port int not null default 465,
  login text not null,
  pass_enc text not null,
  last_uid bigint not null default 0,
  uidvalidity bigint,
  created_at timestamptz not null default now()
);
alter table public.mail_accounts enable row level security;
revoke all on public.mail_accounts from anon, authenticated;

create or replace function public.can_mail() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((public.my_role()->>'manage')::boolean, false) or coalesce((public.my_role()->>'mail')::boolean, false)
$$;

drop policy if exists docs_select on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;

create policy docs_select on public.docs for select to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_active()
       when col = 'mail' then public.can_mail()
       else public.can_do(col, 'view', data) end);

create policy docs_insert on public.docs for insert to authenticated with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       else public.can_do(col, 'create', data) end);

create policy docs_update on public.docs for update to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       else public.can_do(col, 'edit', data) end)
  with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       else public.is_active() end);

create policy docs_delete on public.docs for delete to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.is_admin()
       else public.can_do(col, 'del', data) end);

-- Переписка из мессенджеров: видна тем, кто видит сделку. Пишет только сервер.
create or replace function public.can_see_chat(d jsonb) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from docs x where x.col = 'deals' and x.id = d->>'deal' and public.can_do('deals', 'view', x.data))
$$;

drop policy if exists docs_select on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;

create policy docs_select on public.docs for select to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_active()
       when col = 'mail' then public.can_mail()
       when col = 'chat' then public.can_see_chat(data)
       when col = 'imsg' then data->>'to' = auth.uid()::text or data->>'by' = auth.uid()::text
       else public.can_do(col, 'view', data) end);

create policy docs_insert on public.docs for insert to authenticated with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       when col = 'chat' then public.is_admin()
       else public.can_do(col, 'create', data) end);

create policy docs_update on public.docs for update to authenticated using (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       when col = 'chat' then public.is_admin()
       else public.can_do(col, 'edit', data) end)
  with check (
  case when col in ('members','pipelines','depts','roles','config') then public.is_admin()
       when col = 'mail' then public.can_mail()
       when col = 'chat' then public.is_admin()
       else public.is_active() end);

create policy docs_delete on public.docs for delete to authenticated using (
  case when col in ('members','pipelines','depts','roles','config','mail','chat') then public.is_admin()
       else public.can_do(col, 'del', data) end);

-- Сделка из воронки Brocs, переведённая в «Успешно реализовано», сама появляется в «Рег Отдел» → «Неразобранное».
-- Работает в базе, поэтому срабатывает при любом способе смены этапа. Повторно не создаёт: id новой сделки — reg_<id исходной>.
create or replace function public.auto_reg_deal() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  st text; nid text; ts text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  -- Сделки, перенесённые из amoCRM (есть amoId), не копируем: в amoCRM у них уже есть свои сделки в «Рег Отделе».
  if new.data ? 'amoId' then return new; end if;
  if new.col <> 'deals' or coalesce(new.data->>'pipeline', 'main') <> 'main' or new.data->>'stage' <> 'won' then return new; end if;
  if tg_op = 'UPDATE' and old.data->>'stage' = 'won' then return new; end if;
  select coalesce(
    (select s->>'id' from docs p, jsonb_array_elements(p.data->'stages') s
      where p.col = 'pipelines' and p.id = 'p_reg' and lower(s->>'name') = 'неразобранное' limit 1),
    (select p.data->'stages'->0->>'id' from docs p where p.col = 'pipelines' and p.id = 'p_reg')) into st;
  if st is null then return new; end if;
  nid := 'reg_' || new.id;
  if not exists (select 1 from docs where col = 'deals' and id = nid) then
    insert into docs (col, id, data) values ('deals', nid, jsonb_build_object(
      'title', coalesce(new.data->>'title', 'Без названия'),
      'budget', coalesce(new.data->'budget', '0'::jsonb),
      'pipeline', 'p_reg', 'stage', st, 'owner', '',
      'contact', coalesce(new.data->>'contact', ''), 'company', coalesce(new.data->>'company', ''),
      'tags', coalesce(new.data->'tags', '[]'::jsonb), 'f', coalesce(new.data->'f', '{}'::jsonb),
      'fromDeal', new.id, 'createdAt', ts, 'updatedAt', ts,
      'notes', jsonb_build_array(jsonb_build_object('sys', true, 'by', '', 'at', ts,
        'text', 'Сделка создана автоматически: «' || coalesce(new.data->>'title', '') || '» успешно реализована в воронке Brocs'))));
    new.data := jsonb_set(new.data || jsonb_build_object('regDeal', nid), '{notes}',
      coalesce(new.data->'notes', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('sys', true, 'by', '', 'at', ts,
        'text', 'Сделка передана в «Рег Отдел» → «Неразобранное»')));
  end if;
  return new;
end $$;

drop trigger if exists docs_auto_reg on public.docs;
create trigger docs_auto_reg before insert or update on public.docs
  for each row when (new.col = 'deals') execute function public.auto_reg_deal();

select 'ok' as result;

-- Теги сделки меняет только администратор. Изменение тегов от сотрудника база молча отбрасывает,
-- остальные поля сделки сохраняются. Серверные функции (вебхук мессенджеров) работают без пользователя и не ограничены.
create or replace function public.lock_deal_tags() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin()
     and coalesce(new.data->'tags', '[]'::jsonb) is distinct from coalesce(old.data->'tags', '[]'::jsonb) then
    new.data := jsonb_set(new.data, '{tags}', coalesce(old.data->'tags', '[]'::jsonb));
  end if;
  return new;
end $$;

drop trigger if exists docs_lock_tags on public.docs;
create trigger docs_lock_tags before update on public.docs
  for each row when (new.col = 'deals') execute function public.lock_deal_tags();

select 'ok' as result;
-- Облегчённая загрузка «Брокс» на больших объёмах (после переноса из amoCRM).
-- docs_page: страница коллекции после p_after. mode: lite — сделки без примечаний (закрытые и без полей), контакты без доп. полей;
-- open — только невыполненные задачи; recent — сообщения и звонки с даты p_since. Права проверяются так же, как в политике docs_select.
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '')
returns table(id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.id,
    case
      when p_mode = 'lite' and d.col = 'deals' then
        (d.data - array['notes','extra'] - (case when d.data->>'stage' in ('won','lost','cold') then array['f'] else array[]::text[] end)) || '{"_lite":true}'::jsonb
      when p_mode = 'lite' and d.col = 'contacts' then
        jsonb_strip_nulls(jsonb_build_object('name', d.data->'name', 'phone', d.data->'phone', 'phoneNorm', d.data->'phoneNorm', 'email', d.data->'email',
          'company', d.data->'company', 'owner', d.data->'owner', 'position', d.data->'position', 'createdAt', d.data->'createdAt', 'amoId', d.data->'amoId')) || '{"_lite":true}'::jsonb
      else d.data end
  from public.docs d
  where d.col = p_col and d.id > coalesce(p_after, '')
    and (p_mode <> 'open' or coalesce(d.data->>'done', 'false') <> 'true')
    and (p_mode <> 'recent' or coalesce(d.data->>'at', '') >= p_since)
    and (case when p_col in ('members','pipelines','depts','roles','config') then public.is_active()
              when p_col = 'mail' then public.can_mail()
              when p_col = 'chat' then public.can_see_chat(d.data)
              else public.can_do(p_col, 'view', d.data) end)
  order by d.id
  limit least(greatest(p_limit, 1), 2000)
$$;

-- Всё по одной сделке: полная сделка, её сообщения и звонки, все задачи (включая выполненные).
create or replace function public.deal_bundle(p_deal text)
returns table(col text, id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.col, d.id, d.data from public.docs d
  where ((d.col = 'deals' and d.id = p_deal) or (d.col in ('chat','tasks') and d.data->>'deal' = p_deal))
    and (case when d.col = 'chat' then public.can_see_chat(d.data) else public.can_do(d.col, 'view', d.data) end)
$$;

create index if not exists docs_deal_ref on public.docs ((data->>'deal')) where col in ('chat','tasks');

revoke all on function public.docs_page(text, text, int, text, text) from public, anon;
revoke all on function public.deal_bundle(text) from public, anon;
grant execute on function public.docs_page(text, text, int, text, text) to authenticated;
grant execute on function public.deal_bundle(text) to authenticated;

select 'ok' as result;
-- docs_page v2: сначала дешёвый отбор страницы по ключу и условиям режима, потом проверка прав только на отобранных строках.
-- Последняя строка ответа — служебная (id = null, last_id = последний просмотренный id): по ней клиент продолжает,
-- даже если права отсеяли всю страницу. last_id = null — записей больше нет.
drop function if exists public.docs_page(text, text, int, text, text);
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '')
returns table(id text, data jsonb, last_id text)
language sql stable security definer set search_path = public as $$
  with s as (
    select d.id, d.col, d.data from public.docs d
    where d.col = p_col and d.id > coalesce(p_after, '')
      and (p_mode <> 'open' or coalesce(d.data->>'done', 'false') <> 'true')
      and (p_mode <> 'recent' or coalesce(d.data->>'at', '') >= p_since)
    order by d.id
    limit least(greatest(p_limit, 1), 2000)
  )
  select s.id,
    case
      when p_mode = 'lite' and s.col = 'deals' then
        (s.data - array['notes','extra'] - (case when s.data->>'stage' in ('won','lost','cold') then array['f'] else array[]::text[] end)) || '{"_lite":true}'::jsonb
      when p_mode = 'lite' and s.col = 'contacts' then
        jsonb_strip_nulls(jsonb_build_object('name', s.data->'name', 'phone', s.data->'phone', 'phoneNorm', s.data->'phoneNorm', 'email', s.data->'email',
          'company', s.data->'company', 'owner', s.data->'owner', 'position', s.data->'position', 'createdAt', s.data->'createdAt', 'amoId', s.data->'amoId')) || '{"_lite":true}'::jsonb
      else s.data end,
    null::text
  from s
  where (case when p_col in ('members','pipelines','depts','roles','config') then public.is_active()
              when p_col = 'mail' then public.can_mail()
              when p_col = 'chat' then public.can_see_chat(s.data)
              else public.can_do(p_col, 'view', s.data) end)
  union all
  select null, null, (select max(s.id) from s)
$$;
revoke all on function public.docs_page(text, text, int, text, text) from public, anon;
grant execute on function public.docs_page(text, text, int, text, text) to authenticated;

-- Отбор открытых задач и свежих сообщений без чтения всех строк
create index if not exists docs_tasks_open on public.docs (id) where col = 'tasks' and coalesce(data->>'done', 'false') <> 'true';
create index if not exists docs_chat_at on public.docs ((data->>'at'), id) where col = 'chat';

select 'ok' as result;
-- docs_page v3: для каждого режима свой запрос с буквальными условиями, чтобы база брала частичные индексы
-- (docs_tasks_open для открытых задач, docs_chat_at для свежих сообщений). Формат ответа как в v2.
create or replace function public.docs_lite(p_col text, p_mode text, d_data jsonb) returns jsonb
language sql immutable as $$
  select case
    when p_mode = 'lite' and p_col = 'deals' then
      (d_data - array['notes','extra'] - (case when d_data->>'stage' in ('won','lost','cold') then array['f'] else array[]::text[] end)) || '{"_lite":true}'::jsonb
    when p_mode = 'lite' and p_col = 'contacts' then
      jsonb_strip_nulls(jsonb_build_object('name', d_data->'name', 'phone', d_data->'phone', 'phoneNorm', d_data->'phoneNorm', 'email', d_data->'email',
        'company', d_data->'company', 'owner', d_data->'owner', 'position', d_data->'position', 'createdAt', d_data->'createdAt', 'amoId', d_data->'amoId')) || '{"_lite":true}'::jsonb
    else d_data end
$$;
create or replace function public.docs_can_view(p_col text, d_data jsonb) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_col in ('members','pipelines','depts','roles','config') then public.is_active()
              when p_col = 'mail' then public.can_mail()
              when p_col = 'chat' then public.can_see_chat(d_data)
              else public.can_do(p_col, 'view', d_data) end
$$;
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '')
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); ids text[]; datas jsonb[];
begin
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select y.id, y.data from (select d.id, d.data from public.docs d
      where d.col = 'chat' and (d.data->>'at') >= p_since) y where y.id > aft order by y.id limit lim) x;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, p_mode, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;
revoke all on function public.docs_page(text, text, int, text, text) from public, anon;
grant execute on function public.docs_page(text, text, int, text, text) to authenticated;
revoke all on function public.docs_can_view(text, jsonb) from public, anon;
select 'ok' as result;

-- Итоговые версии (последние применённые): администратор видит всё без проверки по каждой записи;
-- свежие сообщения сначала отбираются по индексу дат, потом читаются по ключу.
create or replace function public.docs_can_view(p_col text, d_data jsonb) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_col = 'imsg' then d_data->>'to' = auth.uid()::text or d_data->>'by' = auth.uid()::text
              when public.is_admin() then true
              when p_col in ('members','pipelines','depts','roles','config') then public.is_active()
              when p_col = 'mail' then public.can_mail()
              when p_col = 'chat' then public.can_see_chat(d_data)
              else public.can_do(p_col, 'view', d_data) end
$$;
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '')
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); ids text[]; datas jsonb[];
begin
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    -- дата подставляется в запрос буквально: так база всегда берёт индекс дат docs_chat_at (через API без этого — таймаут)
    execute format('select array_agg(q.id order by q.id) from (select d.id from public.docs d where d.col = %L and (d.data->>%L) >= %L and d.id > %L order by d.id limit %s) q', 'chat', 'at', coalesce(p_since, ''), aft, lim) into ids;
    if ids is not null then
      select array_agg(d.data order by d.id) into datas from public.docs d where d.col = 'chat' and d.id = any(ids);
    end if;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, p_mode, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;

-- Загрузка диапазонами для параллельных потоков: p_before (верхняя граница id) и docs_bounds (границы равных частей).
-- После массового переноса обязательно: vacuum (analyze) public.docs; — иначе база берёт медленные планы.
create or replace function public.docs_bounds(p_col text, p_parts int default 8) returns text[]
language sql stable security definer set search_path = public as $$
  select case when public.is_active() then (select array_agg(m order by m) from (select min(id) m from (select id, ntile(greatest(least(p_parts, 32), 1)) over (order by id) t from public.docs where col = p_col) x group by t) y) end
$$;
-- Рабочие сделки для входа: открытые и закрытые после p_since (облегчённые). Режим 'active' в docs_page.
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '', p_before text default null)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); bef text := coalesce(p_before, chr(1114111)); ids text[]; datas jsonb[];
begin
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    execute format('select array_agg(q.id order by q.id) from (select z.id from (select d.id from public.docs d where d.col = %L and (d.data->>%L) >= %L offset 0) z where z.id > %L and z.id < %L order by z.id limit %s) q', 'chat', 'at', coalesce(p_since, ''), aft, bef, lim) into ids;
    if ids is not null then
      select array_agg(d.data order by d.id) into datas from public.docs d where d.col = 'chat' and d.id = any(ids);
    end if;
  elsif p_mode = 'active' and p_col = 'deals' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'deals' and d.id > aft and d.id < bef
        and (coalesce(d.data->>'stage', '') not in ('won','lost','cold') or coalesce(d.data->>'closedAt', d.data->>'updatedAt', '') >= coalesce(p_since, ''))
      order by d.id limit lim) x;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft and d.id < bef order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, case when p_mode = 'active' then 'lite' else p_mode end, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;

-- Записи по списку id (контакты и компании рабочих сделок), облегчённые.
create or replace function public.docs_by_ids(p_col text, p_ids text[])
returns table(id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.id, public.docs_lite(p_col, 'lite', d.data) from public.docs d
  where d.col = p_col and d.id = any(p_ids[1:1000]) and public.docs_can_view(p_col, d.data)
$$;

-- Поиск по всей базе. Сделки: по словам названия (в любом порядке), номеру сделки, имени и телефону контакта.
-- Контакты: по имени, почте, телефону (8… и +7… — один номер). До 100 результатов, облегчённые.
-- Каждая ветка идёт по своему индексу (триграммы по самому длинному слову, номер, контакт), иначе перебор 43 тыс. сделок.
create or replace function public.docs_search(p_col text, p_q text)
returns table(id text, data jsonb)
language plpgsql stable security definer set search_path = public, extensions as $$
declare
  t text := trim(coalesce(p_q, ''));
  dg text := regexp_replace(coalesce(p_q, ''), '\D', '', 'g');
  ph text;
  ws text[] := array_remove(regexp_split_to_array(lower(trim(coalesce(p_q, ''))), '\s+'), '');
  lw text;
  ids text[] := '{}';
  cids text[] := '{}';
begin
  if length(t) < 2 then return; end if;
  ph := case when length(dg) = 11 and left(dg, 1) = '8' then '7' || substr(dg, 2) else dg end;
  select w into lw from unnest(ws) w order by length(w) desc limit 1;
  if p_col in ('deals', 'contacts') then
    -- контакты: по телефону или по всем словам имени
    if length(ph) >= 5 then
      cids := cids || array(select c.id from docs c where c.col = 'contacts' and (c.data->>'phoneNorm') like '%' || ph || '%' limit 300);
    end if;
    if dg = '' and length(lw) >= 2 then
      cids := cids || array(select c.id from docs c where c.col = 'contacts' and (c.data->>'name') ilike '%' || lw || '%'
        and not exists (select 1 from unnest(ws) w where (c.data->>'name') not ilike '%' || w || '%') limit 300);
    end if;
  end if;
  if p_col = 'deals' then
    if length(lw) >= 2 then
      ids := ids || array(select d.id from docs d where d.col = 'deals' and (d.data->>'title') ilike '%' || lw || '%'
        and not exists (select 1 from unnest(ws) w where (d.data->>'title') not ilike '%' || w || '%') limit 300);
    end if;
    if dg <> '' then ids := ids || ('a' || dg); end if;
    if array_length(cids, 1) > 0 then
      ids := ids || array(select d.id from docs d where d.col = 'deals' and (d.data->>'contact') = any(cids) limit 300);
    end if;
  elsif p_col = 'contacts' then
    ids := cids || array(select c.id from docs c where c.col = 'contacts' and (c.data->>'email') ilike '%' || t || '%' limit 100);
  elsif p_col = 'companies' then
    ids := array(select c.id from docs c where c.col = 'companies' and (c.data->>'name') ilike '%' || t || '%' limit 300);
  end if;
  return query select d.id, public.docs_lite(p_col, 'lite', d.data) from docs d
    where d.col = p_col and d.id = any(ids) and public.docs_can_view(p_col, d.data)
    order by d.data->>'updatedAt' desc nulls last limit 100;
end $$;

revoke all on function public.docs_by_ids(text, text[]) from public, anon;
revoke all on function public.docs_search(text, text) from public, anon;
grant execute on function public.docs_by_ids(text, text[]) to authenticated;
grant execute on function public.docs_search(text, text) to authenticated;
select 'ok' as result;

-- Быстрый поиск по подстроке (триграммы) для docs_search
create extension if not exists pg_trgm with schema extensions;
create index if not exists docs_deals_title_trgm on public.docs using gin ((data->>'title') extensions.gin_trgm_ops) where col = 'deals';
create index if not exists docs_contacts_name_trgm on public.docs using gin ((data->>'name') extensions.gin_trgm_ops) where col = 'contacts';
create index if not exists docs_contacts_phone_trgm on public.docs using gin ((data->>'phoneNorm') extensions.gin_trgm_ops) where col = 'contacts';
create index if not exists docs_contacts_email_trgm on public.docs using gin ((data->>'email') extensions.gin_trgm_ops) where col = 'contacts';
create index if not exists docs_companies_name_trgm on public.docs using gin ((data->>'name') extensions.gin_trgm_ops) where col = 'companies';
alter function public.docs_search(text, text) set search_path = public, extensions;

-- Изменения коллекции после p_since — для кэша данных в браузере («Брокс» при входе берёт кэш и дозапрашивает только изменения).
create index if not exists docs_col_updated on public.docs (col, updated_at);
create or replace function public.docs_changed(p_col text, p_since timestamptz)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
begin
  return query select d.id, public.docs_lite(p_col, case when p_col in ('deals','contacts') then 'lite' else '' end, d.data), null::text
    from public.docs d where d.col = p_col and d.updated_at > p_since and public.docs_can_view(p_col, d.data)
    order by d.updated_at limit 900;
  return query select null::text, null::jsonb, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
end $$;

-- Поиск контакта и сделки по телефону / чату для вебхуков мессенджеров и телефонии; статусы сообщений по msgId
create index if not exists docs_contacts_phonenorm on public.docs ((data->>'phoneNorm')) where col = 'contacts';
create index if not exists docs_contacts_phone on public.docs ((data->>'phone')) where col = 'contacts';
create index if not exists docs_contacts_chatwa on public.docs ((data->>'chat_whatsapp')) where col = 'contacts';
create index if not exists docs_deals_contact on public.docs ((data->>'contact')) where col = 'deals';
create index if not exists docs_chat_msgid on public.docs ((data->>'msgId')) where col = 'chat';

-- Файлы шаблонов сообщений: открытое чтение по ссылке (Wazzup забирает файл по ней), загрузка и удаление — только администратор.
insert into storage.buckets (id, name, public, file_size_limit) values ('templates', 'templates', true, 52428800) on conflict (id) do update set public = true, file_size_limit = 52428800;
drop policy if exists templates_admin_insert on storage.objects;
drop policy if exists templates_admin_update on storage.objects;
drop policy if exists templates_admin_delete on storage.objects;
create policy templates_admin_insert on storage.objects for insert to authenticated with check (bucket_id = 'templates' and public.is_admin());
create policy templates_admin_update on storage.objects for update to authenticated using (bucket_id = 'templates' and public.is_admin());
create policy templates_admin_delete on storage.objects for delete to authenticated using (bucket_id = 'templates' and public.is_admin());

-- Переписка, перенесённая из amoCRM (source = 'amo'), не рассылается браузерам как «изменения»:
-- её тысячи, она нужна только в открытой сделке, а туда её приносит deal_bundle.
create or replace function public.docs_changed(p_col text, p_since timestamptz)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
begin
  return query select d.id, public.docs_lite(p_col, case when p_col in ('deals','contacts') then 'lite' else '' end, d.data), null::text
    from public.docs d where d.col = p_col and d.updated_at > p_since and public.docs_can_view(p_col, d.data)
      and not (p_col = 'chat' and d.data->>'source' = 'amo')
    order by d.updated_at limit 900;
  return query select null::text, null::jsonb, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
end $$;

-- Перенесённая из amoCRM переписка помечена imp = true (а не source = 'amo': так помечены и живые сообщения Wazzup, отправленные из amoCRM).
create or replace function public.docs_changed(p_col text, p_since timestamptz)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
begin
  return query select d.id, public.docs_lite(p_col, case when p_col in ('deals','contacts') then 'lite' else '' end, d.data), null::text
    from public.docs d where d.col = p_col and d.updated_at > p_since and public.docs_can_view(p_col, d.data)
      and not (p_col = 'chat' and d.data->>'imp' = 'true')
    order by d.updated_at limit 900;
  return query select null::text, null::jsonb, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
end $$;
update public.docs set data = data || '{"imp":true}'::jsonb where col = 'chat' and id like 'c\_amo\_%' and not (data ? 'imp');

-- Push-уведомления: подписки устройств (col='push') и журнал отправленного (col='pushlog') пишет только сервер.
-- Напоминания о задачах раз в 5 минут: pg_cron вызывает /api/push?a=tick. Адрес с подписью передаёт сам сервер
-- (действие cronsetup у администратора), поэтому секрет не проходит через браузер.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create index if not exists docs_tasks_due on public.docs ((data->>'due')) where col = 'tasks';
create or replace function public.push_cron_setup(p_url text) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_url !~ '^https://[a-z0-9.-]+/api/push\?a=tick&k=[0-9a-f]+$' then raise exception 'bad url'; end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'broks-push-tick';
  perform cron.schedule('broks-push-tick', '*/5 * * * *', format('select net.http_get(%L)', p_url));
  return 'ok';
end $$;
revoke all on function public.push_cron_setup(text) from public, anon, authenticated;

-- Перенос переписки из amoCRM без открытой CRM: раз в минуту продолжаем оборвавшуюся цепочку (POST /api/amo?a=pins-cronsetup)
create or replace function public.amo_cron_setup(p_url text) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_url !~ '^https://[a-z0-9.-]+/api/amo\?a=pins-cron&k=[0-9a-f]+$' then raise exception 'bad url'; end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'broks-amo-pins';
  perform cron.schedule('broks-amo-pins', '* * * * *', format('select net.http_get(%L, timeout_milliseconds := 60000)', p_url));
  return 'ok';
end $$;
revoke all on function public.amo_cron_setup(text) from public, anon, authenticated;

-- Быстрый вход сотрудников: сделки и задачи сразу отбираются по ответственному (индекс), а не перебором всех 43 тыс. записей.
-- docs_visible_owners: чьи записи коллекции видит текущий сотрудник; null — все (администратор или право «все»).
create index if not exists docs_deals_owner on public.docs ((data->>'owner'), id) where col = 'deals';
create index if not exists docs_tasks_owner on public.docs ((data->>'owner'), id) where col = 'tasks';
create or replace function public.docs_visible_owners(p_col text) returns text[]
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lvl text; mydept text; o text[];
begin
  if p_col not in ('deals', 'tasks') then return null; end if;
  r := public.my_role();
  if r is null then return '{}'; end if;
  if coalesce((r->>'manage')::boolean, false) then return null; end if;
  lvl := coalesce(r->'perms'->p_col->>'view', 'none');
  if lvl = 'all' then return null; end if;
  if lvl = 'own' then return array[auth.uid()::text]; end if;
  if lvl = 'dept' then
    mydept := public.me()->>'dept';
    if coalesce(mydept, '') <> '' then select array_agg(d.id) into o from docs d where d.col = 'members' and d.data->>'dept' = mydept; end if;
    return coalesce(o, '{}') || auth.uid()::text;
  end if;
  return '{}';
end $$;
revoke all on function public.docs_visible_owners(text) from public, anon;

create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '', p_before text default null)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); bef text := coalesce(p_before, chr(1114111)); ids text[]; datas jsonb[];
  own text[] := public.docs_visible_owners(p_col);
begin
  if own is not null and cardinality(own) = 0 then return query select null::text, null::jsonb, null::text; return; end if;
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    execute format('select array_agg(q.id order by q.id) from (select z.id from (select d.id from public.docs d where d.col = %L and (d.data->>%L) >= %L offset 0) z where z.id > %L and z.id < %L order by z.id limit %s) q', 'chat', 'at', coalesce(p_since, ''), aft, bef, lim) into ids;
    if ids is not null then
      select array_agg(d.data order by d.id) into datas from public.docs d where d.col = 'chat' and d.id = any(ids);
    end if;
  elsif p_mode = 'active' and p_col = 'deals' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'deals' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own))
        and (coalesce(d.data->>'stage', '') not in ('won','lost','cold') or coalesce(d.data->>'closedAt', d.data->>'updatedAt', '') >= coalesce(p_since, ''))
      order by d.id limit lim) x;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft and d.id < bef and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, case when p_mode = 'active' then 'lite' else p_mode end, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;
analyze public.docs;
select 'ok' as result;

-- Переписка за 30 дней при входе: страницы по индексу дат (дата, id) — каждая читает только свои строки.
-- Раньше каждая страница отбирала все сообщения периода (60+ тыс.) и сортировала их по id — и падала по таймауту.
-- Курсор для 'recent' — «дата|id» (клиент передаёт last_id обратно как есть).
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '', p_before text default null)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); bef text := coalesce(p_before, chr(1114111)); ids text[]; datas jsonb[]; ks text[];
  own text[] := public.docs_visible_owners(p_col); cat text := ''; cid text := ''; nxt text;
begin
  if own is not null and cardinality(own) = 0 then return query select null::text, null::jsonb, null::text; return; end if;
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    if position('|' in aft) > 0 then cat := split_part(aft, '|', 1); cid := substr(aft, length(cat) + 2); end if;
    execute format('select array_agg(q.id order by q.k, q.id), array_agg(q.k order by q.k, q.id) from (select d.id, (d.data->>%L) k from public.docs d where d.col = %L and (d.data->>%L) >= %L and ((d.data->>%L), d.id) > (%L, %L) order by (d.data->>%L), d.id limit %s) q',
      'at', 'chat', 'at', coalesce(p_since, ''), 'at', cat, cid, 'at', lim) into ids, ks;
    if ids is not null then
      nxt := ks[array_length(ks, 1)] || '|' || ids[array_length(ids, 1)];
      select array_agg(d.id order by array_position(ids, d.id)), array_agg(d.data order by array_position(ids, d.id)) into ids, datas
        from public.docs d where d.col = 'chat' and d.id = any(ids);
    end if;
  elsif p_mode = 'active' and p_col = 'deals' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'deals' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own))
        and (coalesce(d.data->>'stage', '') not in ('won','lost','cold') or coalesce(d.data->>'closedAt', d.data->>'updatedAt', '') >= coalesce(p_since, ''))
      order by d.id limit lim) x;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft and d.id < bef and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, case when p_mode = 'active' then 'lite' else p_mode end, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null when nxt is not null then nxt else ids[array_length(ids, 1)] end);
end $$;
select 'ok' as result;

-- Исправление: одна нижняя граница (дата|id) — с двумя база читала индекс с начала, через все 800 тыс. сообщений.

-- Переписка за 30 дней при входе: страницы по индексу дат (дата, id) — каждая читает только свои строки.
-- Раньше каждая страница отбирала все сообщения периода (60+ тыс.) и сортировала их по id — и падала по таймауту.
-- Курсор для 'recent' — «дата|id» (клиент передаёт last_id обратно как есть).
create or replace function public.docs_page(p_col text, p_after text default '', p_limit int default 1000, p_mode text default '', p_since text default '', p_before text default null)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); bef text := coalesce(p_before, chr(1114111)); ids text[]; datas jsonb[]; ks text[];
  own text[] := public.docs_visible_owners(p_col); cat text := coalesce(p_since, ''); cid text := ''; nxt text;
begin
  if own is not null and cardinality(own) = 0 then return query select null::text, null::jsonb, null::text; return; end if;
  if p_mode = 'open' and p_col = 'tasks' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  elsif p_mode = 'recent' and p_col = 'chat' then
    if position('|' in aft) > 0 then cat := split_part(aft, '|', 1); cid := substr(aft, length(cat) + 2); end if;
    execute format('select array_agg(q.id order by q.k, q.id), array_agg(q.k order by q.k, q.id) from (select d.id, (d.data->>%L) k from public.docs d where d.col = %L and ((d.data->>%L), d.id) > (%L, %L) order by (d.data->>%L), d.id limit %s) q',
      'at', 'chat', 'at', cat, cid, 'at', lim) into ids, ks;
    if ids is not null then
      nxt := ks[array_length(ks, 1)] || '|' || ids[array_length(ids, 1)];
      select array_agg(d.id order by array_position(ids, d.id)), array_agg(d.data order by array_position(ids, d.id)) into ids, datas
        from public.docs d where d.col = 'chat' and d.id = any(ids);
    end if;
  elsif p_mode = 'active' and p_col = 'deals' then
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = 'deals' and d.id > aft and d.id < bef
        and (own is null or d.data->>'owner' = any(own))
        and (coalesce(d.data->>'stage', '') not in ('won','lost','cold') or coalesce(d.data->>'closedAt', d.data->>'updatedAt', '') >= coalesce(p_since, ''))
      order by d.id limit lim) x;
  else
    select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
      where d.col = p_col and d.id > aft and d.id < bef and (own is null or d.data->>'owner' = any(own)) order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select u.i, public.docs_lite(p_col, case when p_mode = 'active' then 'lite' else p_mode end, u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view(p_col, u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null when nxt is not null then nxt else ids[array_length(ids, 1)] end);
end $$;
select 'ok' as result;

-- Удалённые записи: кэш в браузере берёт только изменения (docs_changed) и не узнаёт об удалениях.
-- Триггер оставляет метку col='gone' (id «коллекция:id»), docs_gone отдаёт удалённое с момента p_since.
-- Сделки, объединённые с amoCRM (col='merged'), тоже считаются удалёнными.
create or replace function public.docs_gone_log() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.col in ('deals', 'tasks', 'contacts', 'chat', 'companies') then
    insert into public.docs(col, id, data) values ('gone', old.col || ':' || old.id, '{}'::jsonb)
      on conflict (col, id) do update set data = excluded.data;
  end if;
  return old;
end $$;
drop trigger if exists docs_gone_log on public.docs;
create trigger docs_gone_log after delete on public.docs for each row execute function public.docs_gone_log();
create or replace function public.docs_gone(p_since timestamptz) returns table(gcol text, gid text)
language sql stable security definer set search_path = public as $$
  select 'deals'::text, m.id from public.docs m where m.col = 'merged' and m.updated_at > p_since
  union all
  select split_part(g.id, ':', 1), substr(g.id, strpos(g.id, ':') + 1) from public.docs g where g.col = 'gone' and g.updated_at > p_since
$$;
grant execute on function public.docs_gone(timestamptz) to authenticated;

-- Выполненные задачи для фильтра «Задачи» (при входе они не грузятся): по сроку, новые сначала, до 1000.
-- Функция, а не запрос к таблице: под правами строк условия по data->> не доходят до индекса docs_tasks_due и база перебирает все задачи.
-- Файлы, которые сотрудники отправляют клиентам в WhatsApp (Wazzup забирает их по открытой ссылке): каждый пишет только в свою папку
insert into storage.buckets (id, name, public, file_size_limit) values ('outgoing', 'outgoing', true, 10485760) on conflict (id) do update set public = true, file_size_limit = 10485760;
drop policy if exists outgoing_insert on storage.objects;
create policy outgoing_insert on storage.objects for insert to authenticated with check (bucket_id = 'outgoing' and (storage.foldername(name))[1] = auth.uid()::text and public.is_active());

-- Сделки, где сотрудник — участник (при входе грузятся вдобавок к своим)
create index if not exists docs_deals_parts on public.docs using gin ((data->'parts')) where col = 'deals';
create or replace function public.deals_shared()
returns table(id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.id, public.docs_lite('deals', 'lite', d.data) from public.docs d
  where d.col = 'deals' and d.data->'parts' ? auth.uid()::text
  limit 2000
$$;
revoke all on function public.deals_shared() from public, anon;
grant execute on function public.deals_shared() to authenticated;

-- Массовые действия «Брокс» (сделки, задачи): p_rows = [{id, set:{…}, add_notes:[…]}]. Права проверяются как в can_do('…','edit'),
-- но роль и отдел вычисляются один раз на весь запрос. Возвращает {ok, skip}.
create or replace function public.docs_bulk(p_col text, p_rows jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare r jsonb := public.my_role(); uid text := auth.uid()::text; manage boolean; lvl text; pipes jsonb; own text[]; n int;
begin
  if r is null then raise exception 'Нет доступа'; end if;
  if p_col not in ('deals', 'tasks') then raise exception 'Нельзя менять оптом: %', p_col; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'До 500 записей за раз'; end if;
  manage := coalesce((r->>'manage')::boolean, false);
  lvl := coalesce(r->'perms'->p_col->>'edit', 'none');
  pipes := case when p_col = 'deals' and jsonb_typeof(r->'pipes') = 'array' then r->'pipes' else null end;
  if not manage and lvl = 'dept' then
    own := array(select m.id from docs m where m.col = 'members' and coalesce(m.data->>'dept', '') <> '' and m.data->>'dept' = (public.me()->>'dept'));
  end if;
  with v as (select x->>'id' as id, coalesce(x->'set', '{}'::jsonb) as st, coalesce(x->'add_notes', '[]'::jsonb) as an from jsonb_array_elements(p_rows) x),
  u as (
    update docs d set data = case when jsonb_array_length(v.an) > 0
        then (d.data || v.st) || jsonb_build_object('notes', coalesce(d.data->'notes', '[]'::jsonb) || v.an)
        else d.data || v.st end
    from v
    where d.col = p_col and d.id = v.id
      and (
        -- обычная правка: свои записи (или все/отдел — по роли)
        ((manage or lvl = 'all' or d.data->>'owner' = uid or (lvl = 'dept' and d.data->>'owner' = any(own)))
          and (pipes is null or manage or (pipes ? coalesce(nullif(d.data->>'pipeline', ''), 'main') and pipes ? coalesce(nullif(v.st->>'pipeline', ''), nullif(d.data->>'pipeline', ''), 'main'))))
        -- передача задачи другому сотруднику: любому, кто видит задачу (меняется только ответственный)
        or (p_col = 'tasks' and jsonb_array_length(v.an) = 0 and (v.st - array['owner','movedBy','movedAt']) = '{}'::jsonb and v.st ? 'owner' and public.can_do('tasks', 'view', d.data))
      )
    returning 1)
  select count(*) into n from u;
  return jsonb_build_object('ok', n, 'skip', jsonb_array_length(p_rows) - n);
end $$;
revoke all on function public.docs_bulk(text, jsonb) from public, anon;
grant execute on function public.docs_bulk(text, jsonb) to authenticated;

create or replace function public.tasks_done(p_from text default null, p_to text default null, p_owners text[] default null)
returns table(id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.id, d.data from public.docs d
  where d.col = 'tasks' and d.data->>'done' = 'true'
    and (p_from is null or d.data->>'due' >= p_from) and (p_to is null or d.data->>'due' < p_to)
    and (p_owners is null or d.data->>'owner' = any(p_owners))
    and public.docs_can_view('tasks', d.data)
  order by d.data->>'due' desc
  limit 1000
$$;
revoke all on function public.tasks_done(text, text, text[]) from public, anon;
grant execute on function public.tasks_done(text, text, text[]) to authenticated;
create index if not exists docs_deals_contacts on public.docs using gin ((data->'contacts')) where col = 'deals';
create index if not exists docs_deals_company on public.docs ((data->>'company')) where col = 'deals';

-- Контакт или компания сделки: менять может тот, кто может менять саму сделку (ответственный, руководитель по иерархии роли)
create or replace function public.linked_deal_edit(p_col text, p_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from docs d where d.col = 'deals'
    and (case when p_col = 'companies' then d.data->>'company' = p_id
              else d.data->>'contact' = p_id or d.data->'contacts' ? p_id end)
    and public.can_do('deals', 'edit', d.data))
$$;
revoke all on function public.linked_deal_edit(text, text) from public, anon;
grant execute on function public.linked_deal_edit(text, text) to authenticated;

create or replace function public.docs_bulk(p_col text, p_rows jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare r jsonb := public.my_role(); uid text := auth.uid()::text; manage boolean; lvl text; pipes jsonb; own text[]; n int;
begin
  if r is null then raise exception 'Нет доступа'; end if;
  if p_col not in ('deals', 'tasks', 'contacts', 'companies') then raise exception 'Нельзя менять оптом: %', p_col; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'До 500 записей за раз'; end if;
  manage := coalesce((r->>'manage')::boolean, false);
  lvl := coalesce(r->'perms'->p_col->>'edit', 'none');
  pipes := case when p_col = 'deals' and jsonb_typeof(r->'pipes') = 'array' then r->'pipes' else null end;
  if not manage and lvl = 'dept' then
    own := array(select m.id from docs m where m.col = 'members' and coalesce(m.data->>'dept', '') <> '' and m.data->>'dept' = (public.me()->>'dept'));
  end if;
  with v as (select x->>'id' as id, coalesce(x->'set', '{}'::jsonb) as st, coalesce(x->'add_notes', '[]'::jsonb) as an from jsonb_array_elements(p_rows) x),
  u as (
    update docs d set data = case when jsonb_array_length(v.an) > 0
        then (d.data || v.st) || jsonb_build_object('notes', coalesce(d.data->'notes', '[]'::jsonb) || v.an)
        else d.data || v.st end
    from v
    where d.col = p_col and d.id = v.id
      and (
        -- обычная правка: свои записи (или все/отдел — по роли)
        ((manage or lvl = 'all' or d.data->>'owner' = uid or (lvl = 'dept' and d.data->>'owner' = any(own)))
          and (pipes is null or manage or (pipes ? coalesce(nullif(d.data->>'pipeline', ''), 'main') and pipes ? coalesce(nullif(v.st->>'pipeline', ''), nullif(d.data->>'pipeline', ''), 'main'))))
        -- передача задачи другому сотруднику: любому, кто видит задачу (меняется только ответственный)
        or (p_col = 'tasks' and jsonb_array_length(v.an) = 0 and (v.st - array['owner','movedBy','movedAt']) = '{}'::jsonb and v.st ? 'owner' and public.can_do('tasks', 'view', d.data))
        -- контакт или компания сделки, которую сотрудник может менять (ответственного контакта не меняем)
        or (p_col in ('contacts', 'companies') and coalesce(v.st->>'owner', d.data->>'owner', '') = coalesce(d.data->>'owner', '') and public.linked_deal_edit(p_col, d.id))
      )
    returning 1)
  select count(*) into n from u;
  return jsonb_build_object('ok', n, 'skip', jsonb_array_length(p_rows) - n);
end $$;
-- Участник сам отписывается от сделки (как «Отписаться» в amoCRM)
create or replace function public.deal_part_leave(p_deal text) returns boolean
language plpgsql volatile security definer set search_path = public as $$
declare uid text := auth.uid()::text; n int;
begin
  if public.my_role() is null then raise exception 'Нет доступа'; end if;
  update docs set data = data
      || jsonb_build_object('parts', (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(data->'parts') e where e #>> '{}' <> uid))
      || jsonb_build_object('notes', coalesce(data->'notes', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('sys', true, 'by', uid,
           'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'text', 'Отписался от сделки: ' || coalesce(public.me()->>'name', 'сотрудник'))))
    where col = 'deals' and id = p_deal and jsonb_typeof(data->'parts') = 'array' and data->'parts' ? uid;
  get diagnostics n = row_count;
  return n > 0;
end $$;
revoke all on function public.deal_part_leave(text) from public, anon;
grant execute on function public.deal_part_leave(text) to authenticated;
-- Закреплённое в сделке: изменить текст, файлы или удалить может любой, кто видит сделку. p_text = null — удалить.
-- p_files (массив {url,type,name}, до 10) — новые файлы закреплённого; p_amo_del — убрать файл из amoCRM.
drop function if exists public.deal_pin(text, int, text, text);
create or replace function public.deal_pin(p_deal text, p_idx int, p_at text, p_text text, p_files jsonb default null, p_amo_del boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare d jsonb; pin jsonb; uid text := auth.uid()::text; fs jsonb;
begin
  if public.my_role() is null then raise exception 'Нет доступа'; end if;
  select data into d from docs where col = 'deals' and id = p_deal for update;
  if d is null or not public.can_do('deals', 'view', d) then raise exception 'Нет доступа к этой сделке'; end if;
  pin := d->'pinned'->p_idx;
  if pin is null or coalesce(pin->>'at', '') <> coalesce(p_at, '') then raise exception 'Закреплённое уже изменилось — обновите страницу'; end if;
  if p_text is null then
    d := jsonb_set(d, '{pinned}', (d->'pinned') - p_idx);
    -- удалённое из amoCRM не вернётся при повторной загрузке
    if pin ? 'note' then d := jsonb_set(d, '{pinsDel}', coalesce(d->'pinsDel', '[]'::jsonb) || jsonb_build_array(pin->'note')); end if;
  else
    pin := pin || jsonb_build_object('text', left(p_text, 8000), 'editBy', uid,
      'editAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
    if p_files is not null then
      if jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) > 10 then raise exception 'В закреплённом — до 10 файлов'; end if;
      select coalesce(jsonb_agg(jsonb_build_object('url', f->>'url', 'type', coalesce(f->>'type', ''), 'name', left(coalesce(f->>'name', 'Файл'), 200))), '[]'::jsonb) into fs
        from jsonb_array_elements(p_files) f where jsonb_typeof(f) = 'object' and coalesce(f->>'url', '') ~ '^https://';
      pin := (pin - 'media') || jsonb_build_object('files', fs);
    end if;
    if p_amo_del then pin := pin - 'file'; end if;
    d := jsonb_set(d, array['pinned', p_idx::text], pin);
  end if;
  update docs set data = d where col = 'deals' and id = p_deal;
  return d->'pinned';
end $$;
revoke all on function public.deal_pin(text, int, text, text, jsonb, boolean) from public, anon;
grant execute on function public.deal_pin(text, int, text, text, jsonb, boolean) to authenticated;

-- Участник сделки = права ответственного
create or replace function public.can_do(c text, act text, d jsonb) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lvl text; mydept text; odept text; pid text;
begin
  r := public.my_role();
  if r is null then return false; end if;
  if coalesce((r->>'manage')::boolean, false) then return true; end if;
  -- участник сделки видит её (и через неё — переписку), даже если сделка чужая
  -- участник сделки работает с ней как ответственный: видит и меняет её (удалять не может), меняет задачи этой сделки
  if c = 'deals' and act in ('view', 'edit') and jsonb_typeof(d->'parts') = 'array' and d->'parts' ? auth.uid()::text then return true; end if;
  if c = 'tasks' and act = 'edit' and coalesce(d->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d->>'deal' and jsonb_typeof(x.data->'parts') = 'array' and x.data->'parts' ? auth.uid()::text) then return true; end if;
  if c = 'deals' and jsonb_typeof(r->'pipes') = 'array' then
    pid := coalesce(nullif(d->>'pipeline', ''), 'main');
    if not (r->'pipes' ? pid) then return false; end if;
  end if;
  lvl := coalesce(r->'perms'->c->>act, 'none');
  if lvl = 'all' then return true; end if;
  if lvl = 'none' then return false; end if;
  if act = 'create' then return true; end if;
  if d->>'owner' = auth.uid()::text then return true; end if;
  if lvl = 'dept' then
    mydept := public.me()->>'dept';
    select data->>'dept' into odept from docs where col = 'members' and id = d->>'owner';
    return coalesce(mydept, '') <> '' and mydept = odept;
  end if;
  return false;
end $$;

create or replace function public.docs_bulk(p_col text, p_rows jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare r jsonb := public.my_role(); uid text := auth.uid()::text; manage boolean; lvl text; pipes jsonb; own text[]; n int;
begin
  if r is null then raise exception 'Нет доступа'; end if;
  if p_col not in ('deals', 'tasks', 'contacts', 'companies') then raise exception 'Нельзя менять оптом: %', p_col; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'До 500 записей за раз'; end if;
  manage := coalesce((r->>'manage')::boolean, false);
  lvl := coalesce(r->'perms'->p_col->>'edit', 'none');
  pipes := case when p_col = 'deals' and jsonb_typeof(r->'pipes') = 'array' then r->'pipes' else null end;
  if not manage and lvl = 'dept' then
    own := array(select m.id from docs m where m.col = 'members' and coalesce(m.data->>'dept', '') <> '' and m.data->>'dept' = (public.me()->>'dept'));
  end if;
  with v as (select x->>'id' as id, coalesce(x->'set', '{}'::jsonb) as st, coalesce(x->'add_notes', '[]'::jsonb) as an from jsonb_array_elements(p_rows) x),
  u as (
    update docs d set data = case when jsonb_array_length(v.an) > 0
        then (d.data || v.st) || jsonb_build_object('notes', coalesce(d.data->'notes', '[]'::jsonb) || v.an)
        else d.data || v.st end
    from v
    where d.col = p_col and d.id = v.id
      and (
        -- обычная правка: свои записи (или все/отдел — по роли)
        ((manage or lvl = 'all' or d.data->>'owner' = uid or (lvl = 'dept' and d.data->>'owner' = any(own)))
          and (pipes is null or manage or (pipes ? coalesce(nullif(d.data->>'pipeline', ''), 'main') and pipes ? coalesce(nullif(v.st->>'pipeline', ''), nullif(d.data->>'pipeline', ''), 'main'))))
        -- передача задачи другому сотруднику: любому, кто видит задачу (меняется только ответственный)
        or (p_col = 'tasks' and jsonb_array_length(v.an) = 0 and (v.st - array['owner','movedBy','movedAt']) = '{}'::jsonb and v.st ? 'owner' and public.can_do('tasks', 'view', d.data))
        -- участник сделки — как ответственный: сама сделка и её задачи
        or (p_col = 'deals' and jsonb_typeof(d.data->'parts') = 'array' and d.data->'parts' ? uid)
        or (p_col = 'tasks' and coalesce(d.data->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d.data->>'deal' and jsonb_typeof(x.data->'parts') = 'array' and x.data->'parts' ? uid))
        -- контакт или компания сделки, которую сотрудник может менять (ответственного контакта не меняем)
        or (p_col in ('contacts', 'companies') and coalesce(v.st->>'owner', d.data->>'owner', '') = coalesce(d.data->>'owner', '') and public.linked_deal_edit(p_col, d.id))
      )
    returning 1)
  select count(*) into n from u;
  return jsonb_build_object('ok', n, 'skip', jsonb_array_length(p_rows) - n);
end $$;
-- Контакты и компания сделки видны всем, кто видит саму сделку (иначе у менеджера «Загружаем…» вместо второго и третьего контакта)
create or replace function public.linked_deal_view(p_col text, p_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from docs d where d.col = 'deals'
    and (case when p_col = 'companies' then d.data->>'company' = p_id
              else d.data->>'contact' = p_id or d.data->'contacts' ? p_id end)
    and public.can_do('deals', 'view', d.data))
$$;
revoke all on function public.linked_deal_view(text, text) from public, anon;
grant execute on function public.linked_deal_view(text, text) to authenticated;

create or replace function public.docs_by_ids(p_col text, p_ids text[])
returns table(id text, data jsonb)
language sql stable security definer set search_path = public as $$
  select d.id, public.docs_lite(p_col, 'lite', d.data) from public.docs d
  where d.col = p_col and d.id = any(p_ids[1:1000])
    and (public.docs_can_view(p_col, d.data) or (p_col in ('contacts', 'companies') and public.linked_deal_view(p_col, d.id)))
$$;
-- Сделки и задачи, изменённые с p_since, которые сотруднику больше не видны (передали другому, убрали из участников).
-- Браузер убирает их из своей копии: живая подписка о таких изменениях не сообщает.
create or replace function public.docs_lost(p_col text, p_since timestamptz)
returns table(id text)
language sql stable security definer set search_path = public as $$
  select d.id from public.docs d
  where p_col in ('deals', 'tasks') and d.col = p_col and d.updated_at > p_since
    and not public.docs_can_view(p_col, d.data)
  order by d.updated_at desc limit 5000
$$;
revoke all on function public.docs_lost(text, timestamptz) from public, anon;
grant execute on function public.docs_lost(text, timestamptz) to authenticated;

-- Задачи сделки меняет тот, кто может менять саму сделку (ответственный, участник, руководитель по иерархии)
create or replace function public.can_do(c text, act text, d jsonb) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lvl text; mydept text; odept text; pid text;
begin
  r := public.my_role();
  if r is null then return false; end if;
  if coalesce((r->>'manage')::boolean, false) then return true; end if;
  -- участник сделки видит её (и через неё — переписку), даже если сделка чужая
  -- участник сделки работает с ней как ответственный: видит и меняет её (удалять не может), меняет задачи этой сделки
  if c = 'deals' and act in ('view', 'edit') and jsonb_typeof(d->'parts') = 'array' and d->'parts' ? auth.uid()::text then return true; end if;
  if c = 'tasks' and act = 'edit' and coalesce(d->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d->>'deal' and public.can_do('deals', 'edit', x.data)) then return true; end if;
  if c = 'deals' and jsonb_typeof(r->'pipes') = 'array' then
    pid := coalesce(nullif(d->>'pipeline', ''), 'main');
    if not (r->'pipes' ? pid) then return false; end if;
  end if;
  lvl := coalesce(r->'perms'->c->>act, 'none');
  if lvl = 'all' then return true; end if;
  if lvl = 'none' then return false; end if;
  if act = 'create' then return true; end if;
  if d->>'owner' = auth.uid()::text then return true; end if;
  if lvl = 'dept' then
    mydept := public.me()->>'dept';
    select data->>'dept' into odept from docs where col = 'members' and id = d->>'owner';
    return coalesce(mydept, '') <> '' and mydept = odept;
  end if;
  return false;
end $$;

create or replace function public.docs_bulk(p_col text, p_rows jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare r jsonb := public.my_role(); uid text := auth.uid()::text; manage boolean; lvl text; pipes jsonb; own text[]; n int;
begin
  if r is null then raise exception 'Нет доступа'; end if;
  if p_col not in ('deals', 'tasks', 'contacts', 'companies') then raise exception 'Нельзя менять оптом: %', p_col; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'До 500 записей за раз'; end if;
  manage := coalesce((r->>'manage')::boolean, false);
  lvl := coalesce(r->'perms'->p_col->>'edit', 'none');
  pipes := case when p_col = 'deals' and jsonb_typeof(r->'pipes') = 'array' then r->'pipes' else null end;
  if not manage and lvl = 'dept' then
    own := array(select m.id from docs m where m.col = 'members' and coalesce(m.data->>'dept', '') <> '' and m.data->>'dept' = (public.me()->>'dept'));
  end if;
  with v as (select x->>'id' as id, coalesce(x->'set', '{}'::jsonb) as st, coalesce(x->'add_notes', '[]'::jsonb) as an from jsonb_array_elements(p_rows) x),
  u as (
    update docs d set data = case when jsonb_array_length(v.an) > 0
        then (d.data || v.st) || jsonb_build_object('notes', coalesce(d.data->'notes', '[]'::jsonb) || v.an)
        else d.data || v.st end
    from v
    where d.col = p_col and d.id = v.id
      and (
        -- обычная правка: свои записи (или все/отдел — по роли)
        ((manage or lvl = 'all' or d.data->>'owner' = uid or (lvl = 'dept' and d.data->>'owner' = any(own)))
          and (pipes is null or manage or (pipes ? coalesce(nullif(d.data->>'pipeline', ''), 'main') and pipes ? coalesce(nullif(v.st->>'pipeline', ''), nullif(d.data->>'pipeline', ''), 'main'))))
        -- передача задачи другому сотруднику: любому, кто видит задачу (меняется только ответственный)
        or (p_col = 'tasks' and jsonb_array_length(v.an) = 0 and (v.st - array['owner','movedBy','movedAt']) = '{}'::jsonb and v.st ? 'owner' and public.can_do('tasks', 'view', d.data))
        -- участник сделки — как ответственный: сама сделка и её задачи
        or (p_col = 'deals' and jsonb_typeof(d.data->'parts') = 'array' and d.data->'parts' ? uid)
        or (p_col = 'tasks' and coalesce(d.data->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d.data->>'deal' and public.can_do('deals', 'edit', x.data)))
        -- контакт или компания сделки, которую сотрудник может менять (ответственного контакта не меняем)
        or (p_col in ('contacts', 'companies') and coalesce(v.st->>'owner', d.data->>'owner', '') = coalesce(d.data->>'owner', '') and public.linked_deal_edit(p_col, d.id))
      )
    returning 1)
  select count(*) into n from u;
  return jsonb_build_object('ok', n, 'skip', jsonb_array_length(p_rows) - n);
end $$;

-- Записи из копии браузера, которые сотруднику больше не видны (передали другому, удалили): браузер убирает их у себя
drop function if exists public.docs_lost(text, timestamptz);
create or replace function public.docs_lost(p_col text, p_ids text[])
returns table(id text)
language sql stable security definer set search_path = public as $$
  select x.id from unnest(p_ids[1:3000]) as x(id)
  where p_col in ('deals', 'tasks')
    and not exists (select 1 from public.docs d where d.col = p_col and d.id = x.id and public.docs_can_view(p_col, d.data))
$$;
revoke all on function public.docs_lost(text, text[]) from public, anon;
grant execute on function public.docs_lost(text, text[]) to authenticated;

-- Задачи сделки видны всем, кто видит сделку (в карточке сделки), и не считаются «потерянными»
create or replace function public.deal_bundle(p_deal text)
returns table(col text, id text, data jsonb)
language sql stable security definer set search_path = public as $$
  with dv as (select coalesce((select public.can_do('deals', 'view', x.data) from public.docs x where x.col = 'deals' and x.id = p_deal), false) v)
  select d.col, d.id, d.data from public.docs d, dv
  where ((d.col = 'deals' and d.id = p_deal) or (d.col in ('chat','tasks') and d.data->>'deal' = p_deal))
    and (case when d.col = 'chat' then public.can_see_chat(d.data)
              when d.col = 'tasks' then dv.v or public.can_do('tasks', 'view', d.data)
              else public.can_do(d.col, 'view', d.data) end)
$$;
create or replace function public.docs_lost(p_col text, p_ids text[])
returns table(id text)
language sql stable security definer set search_path = public as $$
  select x.id from unnest(p_ids[1:3000]) as x(id)
  where p_col in ('deals', 'tasks')
    and not exists (select 1 from public.docs d where d.col = p_col and d.id = x.id and (public.docs_can_view(p_col, d.data)
      or (p_col = 'tasks' and exists (select 1 from public.docs s where s.col = 'deals' and s.id = d.data->>'deal' and public.can_do('deals', 'view', s.data)))))
$$;

-- Автор задачи (кто её поставил) видит её и может менять, в том числе передать другому
create or replace function public.can_do(c text, act text, d jsonb) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r jsonb; lvl text; mydept text; odept text; pid text;
begin
  r := public.my_role();
  if r is null then return false; end if;
  if coalesce((r->>'manage')::boolean, false) then return true; end if;
  -- участник сделки видит её (и через неё — переписку), даже если сделка чужая
  -- участник сделки работает с ней как ответственный: видит и меняет её (удалять не может), меняет задачи этой сделки
  if c = 'deals' and act in ('view', 'edit') and jsonb_typeof(d->'parts') = 'array' and d->'parts' ? auth.uid()::text then return true; end if;
  if c = 'tasks' and act in ('view', 'edit') and d->>'by' = auth.uid()::text then return true; end if;
  if c = 'tasks' and act = 'edit' and coalesce(d->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d->>'deal' and public.can_do('deals', 'edit', x.data)) then return true; end if;
  if c = 'deals' and jsonb_typeof(r->'pipes') = 'array' then
    pid := coalesce(nullif(d->>'pipeline', ''), 'main');
    if not (r->'pipes' ? pid) then return false; end if;
  end if;
  lvl := coalesce(r->'perms'->c->>act, 'none');
  if lvl = 'all' then return true; end if;
  if lvl = 'none' then return false; end if;
  if act = 'create' then return true; end if;
  if d->>'owner' = auth.uid()::text then return true; end if;
  if lvl = 'dept' then
    mydept := public.me()->>'dept';
    select data->>'dept' into odept from docs where col = 'members' and id = d->>'owner';
    return coalesce(mydept, '') <> '' and mydept = odept;
  end if;
  return false;
end $$;

create or replace function public.docs_bulk(p_col text, p_rows jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare r jsonb := public.my_role(); uid text := auth.uid()::text; manage boolean; lvl text; pipes jsonb; own text[]; n int;
begin
  if r is null then raise exception 'Нет доступа'; end if;
  if p_col not in ('deals', 'tasks', 'contacts', 'companies') then raise exception 'Нельзя менять оптом: %', p_col; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'До 500 записей за раз'; end if;
  manage := coalesce((r->>'manage')::boolean, false);
  lvl := coalesce(r->'perms'->p_col->>'edit', 'none');
  pipes := case when p_col = 'deals' and jsonb_typeof(r->'pipes') = 'array' then r->'pipes' else null end;
  if not manage and lvl = 'dept' then
    own := array(select m.id from docs m where m.col = 'members' and coalesce(m.data->>'dept', '') <> '' and m.data->>'dept' = (public.me()->>'dept'));
  end if;
  with v as (select x->>'id' as id, coalesce(x->'set', '{}'::jsonb) as st, coalesce(x->'add_notes', '[]'::jsonb) as an from jsonb_array_elements(p_rows) x),
  u as (
    update docs d set data = case when jsonb_array_length(v.an) > 0
        then (d.data || v.st) || jsonb_build_object('notes', coalesce(d.data->'notes', '[]'::jsonb) || v.an)
        else d.data || v.st end
    from v
    where d.col = p_col and d.id = v.id
      and (
        -- обычная правка: свои записи (или все/отдел — по роли)
        ((manage or lvl = 'all' or d.data->>'owner' = uid or (lvl = 'dept' and d.data->>'owner' = any(own)))
          and (pipes is null or manage or (pipes ? coalesce(nullif(d.data->>'pipeline', ''), 'main') and pipes ? coalesce(nullif(v.st->>'pipeline', ''), nullif(d.data->>'pipeline', ''), 'main'))))
        -- передача задачи другому сотруднику: любому, кто видит задачу (меняется только ответственный)
        or (p_col = 'tasks' and jsonb_array_length(v.an) = 0 and (v.st - array['owner','movedBy','movedAt']) = '{}'::jsonb and v.st ? 'owner' and public.can_do('tasks', 'view', d.data))
        -- участник сделки — как ответственный: сама сделка и её задачи
        or (p_col = 'deals' and jsonb_typeof(d.data->'parts') = 'array' and d.data->'parts' ? uid)
        or (p_col = 'tasks' and d.data->>'by' = uid)
        or (p_col = 'tasks' and coalesce(d.data->>'deal', '') <> '' and exists (select 1 from docs x where x.col = 'deals' and x.id = d.data->>'deal' and public.can_do('deals', 'edit', x.data)))
        -- контакт или компания сделки, которую сотрудник может менять (ответственного контакта не меняем)
        or (p_col in ('contacts', 'companies') and coalesce(v.st->>'owner', d.data->>'owner', '') = coalesce(d.data->>'owner', '') and public.linked_deal_edit(p_col, d.id))
      )
    returning 1)
  select count(*) into n from u;
  return jsonb_build_object('ok', n, 'skip', jsonb_array_length(p_rows) - n);
end $$;

-- 14.12: автокопия в «Рег Отдел» при «Успешно реализовано» отключена по решению руководителя — менеджеры сами переводят сделку в «Рег Отдел»
drop trigger if exists docs_auto_reg on public.docs;

-- Ответственный сам передал свою сделку другому — остаётся участником (выйти может сам, «Отписаться»). Передача администратором/руководителем — без этого.
create or replace function public.keep_prev_owner() returns trigger
language plpgsql security definer set search_path = public as $$
declare prev text := old.data->>'owner'; nxt text := new.data->>'owner'; uid text := auth.uid()::text;
  ts text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  if new.col <> 'deals' or uid is null or coalesce(prev, '') = '' or prev is not distinct from nxt or uid <> prev then return new; end if;
  if jsonb_typeof(new.data->'parts') = 'array' and new.data->'parts' ? prev then return new; end if;
  new.data := jsonb_set(new.data, '{parts}', (case when jsonb_typeof(new.data->'parts') = 'array' then new.data->'parts' else '[]'::jsonb end) || to_jsonb(prev));
  new.data := jsonb_set(new.data, '{notes}', coalesce(new.data->'notes', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('sys', true, 'by', prev, 'at', ts,
    'text', 'Прежний ответственный остался участником: ' || coalesce((select m.data->>'name' from docs m where m.col = 'members' and m.id = prev), ''))));
  return new;
end $$;
drop trigger if exists docs_keep_prev_owner on public.docs;
create trigger docs_keep_prev_owner before update on public.docs for each row when (new.col = 'deals') execute function public.keep_prev_owner();

-- Цифровая воронка (как в amoCRM): триггеры этапов из config/automations. При создании сделки или переходе на этап
-- база ставит задания (col='autojob'), сервер выполняет их раз в минуту (pg_cron → /api/wz?a=autorun).
create index if not exists docs_autojob_due on public.docs ((data->>'runAt')) where col = 'autojob' and data->>'status' = 'wait';

create or replace function public.auto_enqueue() returns trigger
language plpgsql security definer set search_path = public as $$
declare cfg jsonb; t jsonb; ev text; pid text := coalesce(nullif(new.data->>'pipeline', ''), 'main'); st text := new.data->>'stage'; n int;
begin
  if new.col <> 'deals' then return new; end if;
  if tg_op = 'UPDATE' and coalesce(old.data->>'stage', '') = coalesce(st, '') and coalesce(nullif(old.data->>'pipeline', ''), 'main') = pid then return new; end if;
  select data->'list' into cfg from docs where col = 'config' and id = 'automations';
  if cfg is null or jsonb_typeof(cfg) <> 'array' then return new; end if;
  ev := case when tg_op = 'INSERT' then 'create' else 'move' end;
  -- защита от зацикливания (триггер переводит в этап, где другой триггер переводит обратно): не больше 30 заданий на сделку за час
  select count(*) into n from docs where col = 'autojob' and data->>'deal' = new.id and updated_at > now() - interval '1 hour';
  if n >= 30 then return new; end if;
  for t in select * from jsonb_array_elements(cfg) loop
    if coalesce((t->>'on')::boolean, true) and t->>'pipe' = pid and t->>'stage' = st and (t->>'when' = 'both' or t->>'when' = ev) then
      insert into docs (col, id, data) values ('autojob', 'aj_' || md5(random()::text || clock_timestamp()::text || new.id || (t->>'id')),
        jsonb_build_object('deal', new.id, 'trig', t->>'id', 'pipe', pid, 'stage', st, 'step', 0, 'status', 'wait', 'event', ev,
          'runAt', to_char((now() + make_interval(mins => coalesce((t->>'delay')::int, 0))) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
    end if;
  end loop;
  return new;
end $$;
drop trigger if exists docs_auto_enqueue on public.docs;
create trigger docs_auto_enqueue after insert or update on public.docs for each row when (new.col = 'deals') execute function public.auto_enqueue();

-- Раз в минуту — выполнение заданий (адрес с подписью передаёт сервер, секрет не проходит через браузер)
create or replace function public.auto_cron_setup(p_url text) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_url !~ '^https://[a-z0-9.-]+/api/wz\?a=autorun&k=[0-9a-f]{40}$' then raise exception 'bad url'; end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'broks-auto';
  perform cron.schedule('broks-auto', '* * * * *', format('select net.http_get(%L, timeout_milliseconds := 55000)', p_url));
  return 'ok';
end $$;
revoke all on function public.auto_cron_setup(text) from public, anon, authenticated;

-- Закрытые сделки одной воронки (успешные, отказ, холодные) за всё время, облегчённые, страницами по id.
-- При входе грузятся только закрытые за 180 дней; этот запрос догружает остальные, когда в фильтре выбраны закрытые этапы.
create or replace function public.deals_closed_page(p_pipe text, p_stages text[], p_after text default '', p_limit int default 900)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public as $$
declare lim int := least(greatest(p_limit, 1), 900); aft text := coalesce(p_after, ''); ids text[]; datas jsonb[];
  own text[] := public.docs_visible_owners('deals');
begin
  if own is not null and cardinality(own) = 0 then return query select null::text, null::jsonb, null::text; return; end if;
  select array_agg(x.id order by x.id), array_agg(x.data order by x.id) into ids, datas from (select d.id, d.data from public.docs d
    where d.col = 'deals' and d.id > aft
      and d.data->>'stage' in ('won','lost','cold') and d.data->>'stage' = any(p_stages)
      and coalesce(nullif(d.data->>'pipeline', ''), 'main') = coalesce(p_pipe, 'main')
      and (own is null or d.data->>'owner' = any(own))
    order by d.id limit lim) x;
  if ids is not null then
    return query select u.i, public.docs_lite('deals', 'lite', u.dd), null::text
      from unnest(ids, datas) as u(i, dd) where public.docs_can_view('deals', u.dd);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;
revoke all on function public.deals_closed_page(text, text[], text, int) from public, anon;
grant execute on function public.deals_closed_page(text, text[], text, int) to authenticated;

-- Удалили сделку — удаляем и её задачи (как в amoCRM). Объединение сделок (amo.js mergeInto) переносит задачи
-- в другую сделку до удаления копии, поэтому их это не касается. Удалённые задачи попадают в 'gone' (docs_gone_log).
create or replace function public.docs_deal_tasks_del() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.col = 'deals' then
    delete from public.docs where col = 'tasks' and data->>'deal' = old.id;
  end if;
  return old;
end $$;
drop trigger if exists docs_deal_tasks_del on public.docs;
create trigger docs_deal_tasks_del after delete on public.docs for each row when (old.col = 'deals') execute function public.docs_deal_tasks_del();

-- 2026-12-24: открытые задачи при входе руководителя (docs_page p_mode=open без отбора по ответственному): из 128 тыс. задач
-- почти все выполненные, без этого индекса база перебирала их все и обрывала запрос по таймауту. Выполнять отдельно (concurrently).
create index concurrently if not exists docs_tasks_open on public.docs (id) where col = 'tasks' and coalesce(data->>'done', 'false') <> 'true';
-- Внутри plpgsql база строила общий план (docs_pkey с фильтром) и не брала индекс выше — план под конкретные параметры:
alter function public.docs_page(text, text, int, text, text, text) set plan_cache_mode = force_custom_plan;
analyze public.docs;

-- 2026-12-24 (вечер): открытые задачи при входе — отдельная функция. В docs_page база при «почти все задачи открыты» (оценка ~270 тыс.)
-- шла по docs_pkey и перебирала все 260 тыс. задач (19 с, таймаут). Здесь номера берутся из частичного индекса docs_tasks_open.
-- docs_tasks_done — статистика по полю «выполнена» (оказалась бесполезной для частичного индекса, но не мешает).
create index concurrently if not exists docs_tasks_done on public.docs ((coalesce(data->>'done', 'false'))) where col = 'tasks';
create or replace function public.docs_open_tasks(p_after text default '', p_limit int default 900, p_before text default null)
returns table(id text, data jsonb, last_id text)
language plpgsql stable security definer set search_path = public set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
declare lim int := least(greatest(p_limit, 1), 2000); aft text := coalesce(p_after, ''); bef text := coalesce(p_before, chr(1114111)); ids text[];
  own text[] := public.docs_visible_owners('tasks');
begin
  if own is not null and cardinality(own) = 0 then return query select null::text, null::jsonb, null::text; return; end if;
  if own is null then
    select array_agg(x.id order by x.id) into ids from (select d.id from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef order by d.id limit lim) x;
  else
    select array_agg(x.id order by x.id) into ids from (select d.id from public.docs d
      where d.col = 'tasks' and coalesce(d.data->>'done', 'false') <> 'true' and d.id > aft and d.id < bef
        and d.data->>'owner' = any(own) order by d.id limit lim) x;
  end if;
  if ids is not null then
    return query select d.id, public.docs_lite('tasks', 'open', d.data), null::text
      from public.docs d where d.col = 'tasks' and d.id = any(ids) and public.docs_can_view('tasks', d.data);
  end if;
  return query select null::text, null::jsonb, (case when ids is null then null else ids[array_length(ids, 1)] end);
end $$;
grant execute on function public.docs_open_tasks(text, int, text) to authenticated;

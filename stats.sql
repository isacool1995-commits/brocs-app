-- Аналитика как в amoCRM: анализ продаж, сводный отчёт, отчёт по сотрудникам, список событий, звонки.
-- Всё считается в базе одной функцией stats_report; результат кэшируется в stat_cache (таблица вне realtime),
-- период ограничен, чтобы отчёт укладывался в таймаут запроса (8 с) и не грузил базу в рабочее время.

create table if not exists public.stat_cache (k text primary key, v jsonb not null, at timestamptz not null default now());
alter table public.stat_cache enable row level security;
revoke all on public.stat_cache from anon, authenticated;

-- Звонки за период: частичный индекс по дате только для звонков (сообщений в 4 раза больше)
-- создаётся отдельно: create index concurrently if not exists docs_calls_at on public.docs ((data->>'at')) where col = 'chat' and data->>'type' = 'call';
-- и так же: docs_deals_created ((data->>'createdAt')) where col = 'deals';
--           docs_deals_closed ((data->>'closedAt')) where col = 'deals' and data->>'stage' in ('won', 'lost');
--           docs_deals_open_owner (note_log.sql). Примечания читаются из журнала note_log (note_log.sql).

-- Аналитику видят руководители и те, кому в меню роли открыта «Аналитика»
create or replace function public.can_reports() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or coalesce(public.my_role()->'menu' ? 'reports', false) or coalesce((public.my_role()->>'reports')::boolean, false)
$$;

create or replace function public.stats_report(p_kind text, p_from timestamptz, p_to timestamptz, p_arg text default '', p_opt text default '')
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  f text := to_char(p_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS');
  t text := to_char(p_to at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS');
  ck text; r jsonb; ttl interval;
  u text := case when p_opt in ('day', 'week', 'month') then p_opt else 'week' end;
begin
  if not public.can_reports() then raise exception 'Нет доступа к аналитике'; end if;
  if p_to <= p_from then raise exception 'Неверный период'; end if;
  if p_kind = 'events' and p_to - p_from > interval '8 days' then raise exception 'Список событий: выберите период до 7 дней'; end if;
  if p_kind in ('calls', 'staff', 'person', 'sales') and p_to - p_from > interval '93 days' then raise exception 'Выберите период до 3 месяцев'; end if;
  ttl := case p_kind when 'summary' then interval '30 minutes' when 'events' then interval '1 minute' else interval '5 minutes' end;
  ck := md5(p_kind || '|' || f || '|' || t || '|' || coalesce(p_arg, '') || '|' || coalesce(p_opt, ''));
  select v into r from public.stat_cache where k = ck and at > now() - ttl;
  if r is not null then return r; end if;

  if p_kind = 'calls' then
    with mem as (select id, data->>'ext' ext from docs where col = 'members' and coalesce(data->>'ext', '') <> ''),
    c as (
      select d.id, d.data x, coalesce(nullif(d.data->>'by', ''), (select m.id from mem m where m.ext = d.data->'call'->>'ext' limit 1), '') who
      from docs d where d.col = 'chat' and d.data->>'type' = 'call' and (d.data->>'at') >= f and (d.data->>'at') < t)
    select jsonb_build_object(
      'by', coalesce((select jsonb_agg(q) from (
        select who, count(*) filter (where x->>'dir' = 'in') "in", count(*) filter (where x->>'dir' = 'out') "out",
          coalesce(sum(nullif(x->'call'->>'talk', '')::numeric), 0) talk,
          count(*) filter (where coalesce(x->'call'->>'missed', '') = 'true') missed,
          count(*) filter (where coalesce(nullif(x->'call'->>'talk', '')::numeric, 0) > 0) answered
        from c group by who) q), '[]'::jsonb),
      'recent', coalesce((select jsonb_agg(q) from (
        select c.id, x->>'at' as at, x->>'dir' dir, who, nullif(x->'call'->>'talk', '')::numeric talk, coalesce(x->'call'->>'missed', '') = 'true' missed,
          x->'call'->>'phone' phone, x->>'deal' deal, (select dd.data->>'title' from docs dd where dd.col = 'deals' and dd.id = x->>'deal') title
        from c where (coalesce(p_arg, '') = '' or who = p_arg) and (coalesce(p_opt, '') = '' or x->>'dir' = p_opt)
        order by x->>'at' desc limit 200) q), '[]'::jsonb)) into r;

  elsif p_kind = 'staff' then
    with mem as (select id, data->>'ext' ext from docs where col = 'members' and coalesce(data->>'ext', '') <> ''),
    od as (select data->>'owner' o, count(*) n, coalesce(sum(nullif(data->>'budget', '')::numeric), 0) v from docs
      where col = 'deals' and coalesce(data->>'stage', '') not in ('won', 'lost', 'cold') group by 1),
    won as (select data->>'owner' o, count(*) n, coalesce(sum(nullif(data->>'budget', '')::numeric), 0) v from docs
      where col = 'deals' and data->>'stage' in ('won', 'lost') and data->>'stage' = 'won' and (data->>'closedAt') >= f and (data->>'closedAt') < t group by 1),
    nt as (select by o, count(*) n from note_log where at >= f and at < t and not sys and by <> '' group by 1),
    ot as (select data->>'owner' o, count(*) n from docs where col = 'tasks' and coalesce(data->>'done', 'false') <> 'true' group by 1),
    cl as (select coalesce(nullif(d.data->>'by', ''), (select m.id from mem m where m.ext = d.data->'call'->>'ext' limit 1), '') o,
        count(*) filter (where d.data->>'dir' = 'in') ci, count(*) filter (where d.data->>'dir' = 'out') co,
        coalesce(sum(nullif(d.data->'call'->>'talk', '')::numeric), 0) talk
      from docs d where d.col = 'chat' and d.data->>'type' = 'call' and (d.data->>'at') >= f and (d.data->>'at') < t group by 1)
    select coalesce(jsonb_object_agg(m.id, jsonb_build_object(
      'open', coalesce(od.n, 0), 'openSum', coalesce(od.v, 0), 'notes', coalesce(nt.n, 0), 'tasks', coalesce(ot.n, 0),
      'won', coalesce(won.n, 0), 'wonSum', coalesce(won.v, 0), 'callsIn', coalesce(cl.ci, 0), 'callsOut', coalesce(cl.co, 0), 'talk', coalesce(cl.talk, 0))), '{}'::jsonb) into r
    from docs m left join od on od.o = m.id left join won on won.o = m.id left join nt on nt.o = m.id left join ot on ot.o = m.id left join cl on cl.o = m.id
    where m.col = 'members';

  elsif p_kind = 'person' then
    -- Подробный отчёт по одному сотруднику (p_arg — id сотрудника)
    with mem as (select id, data->>'ext' ext from docs where col = 'members' and coalesce(data->>'ext', '') <> ''),
    my as (select id, data from docs where col = 'deals' and data->>'owner' = p_arg),
    nn as (select sys, text from note_log where by = p_arg and at >= f and at < t),
    tk as (select data from docs where col = 'tasks' and data->>'owner' = p_arg and (coalesce(data->>'done', 'false') <> 'true' or updated_at >= p_from)),
    cl as (select d.data x from docs d where d.col = 'chat' and d.data->>'type' = 'call' and (d.data->>'at') >= f and (d.data->>'at') < t
      and coalesce(nullif(d.data->>'by', ''), (select m.id from mem m where m.ext = d.data->'call'->>'ext' limit 1), '') = p_arg)
    select jsonb_build_object(
      'open', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from my where coalesce(data->>'stage', '') not in ('won', 'lost', 'cold')),
      'new', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from my where (data->>'createdAt') >= f and (data->>'createdAt') < t),
      'lost', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from my where data->>'stage' = 'lost' and (data->>'closedAt') >= f and (data->>'closedAt') < t),
      'won', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from my where data->>'stage' = 'won' and (data->>'closedAt') >= f and (data->>'closedAt') < t),
      'tasks', coalesce((select jsonb_agg(q) from (select coalesce(nullif(data->>'type', ''), 'Связаться') as type,
          count(*) filter (where coalesce(data->>'done', 'false') <> 'true') as open,
          count(*) filter (where (data->>'createdAt') >= f and (data->>'createdAt') < t) as new,
          count(*) filter (where coalesce(data->>'done', 'false') <> 'true' and (data->>'due') < to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')) overdue,
          count(*) filter (where data->>'done' = 'true' and coalesce(data->>'doneAt', '') >= f and coalesce(data->>'doneAt', '') < t) done
        from tk group by 1 order by 2 desc) q), '[]'::jsonb),
      'contacts', (select jsonb_build_object('n', count(*), 'new', count(*) filter (where (data->>'createdAt') >= f and (data->>'createdAt') < t)) from docs where col = 'contacts' and data->>'owner' = p_arg),
      'ev', jsonb_build_object(
        'deals', (select count(*) from nn where sys and text like 'Сделка создана%'),
        'stages', (select count(*) from nn where sys and text like 'Этап:%'),
        'notes', (select count(*) from nn where not sys and text not like '📎%'),
        'files', (select count(*) from nn where text like '📎%'),
        'tasksDone', (select count(*) from tk where data->>'done' = 'true' and coalesce(data->>'doneAt', '') >= f and coalesce(data->>'doneAt', '') < t),
        'callsIn', (select count(*) from cl where x->>'dir' = 'in'), 'callsOut', (select count(*) from cl where x->>'dir' = 'out'),
        'talk', (select coalesce(sum(nullif(x->'call'->>'talk', '')::numeric), 0) from cl),
        'msgsOut', (select count(*) from docs where col = 'chat' and data->>'type' <> 'call' and data->>'by' = p_arg and (data->>'at') >= f and (data->>'at') < t))
    ) into r;

  elsif p_kind = 'sales' then
    -- Анализ продаж по воронке p_arg: этапы сейчас, перешли в этап и потеряны с этапа за период, воронка новых сделок
    with nd as (select id, data from docs where col = 'deals' and (data->>'createdAt') >= f and (data->>'createdAt') < t and coalesce(nullif(data->>'pipeline', ''), 'main') = p_arg),
    cd as (select id, data from docs where col = 'deals' and data->>'stage' in ('won', 'lost') and (data->>'closedAt') >= f and (data->>'closedAt') < t and coalesce(nullif(data->>'pipeline', ''), 'main') = p_arg),
    sn as (select distinct deal, substring(text from ' → (.+)$') s from note_log where pipeline = p_arg and sys and text like 'Этап: % → %' and at >= f and at < t),
    src as (select l.deal, substring(l.text from '^Этап: (.+) → ') s from (select deal, max(at) mat from note_log where sys and text like 'Этап: % → %'
        and deal in (select id from cd where data->>'stage' = 'lost' union select id from nd where data->>'stage' in ('lost', 'cold')) group by 1) m
      join note_log l on l.deal = m.deal and l.at = m.mat and l.sys and l.text like 'Этап: % → %')
    select jsonb_build_object(
      'now', coalesce((select jsonb_object_agg(s, jsonb_build_object('n', n, 'v', v)) from (select data->>'stage' s, count(*) n, coalesce(sum(nullif(data->>'budget', '')::numeric), 0) v
        from docs where col = 'deals' and coalesce(data->>'stage', '') not in ('won', 'lost', 'cold') and coalesce(nullif(data->>'pipeline', ''), 'main') = p_arg group by 1) q), '{}'::jsonb),
      'moved', coalesce((select jsonb_object_agg(s, jsonb_build_object('n', n, 'v', v)) from (select sn.s, count(*) n, coalesce(sum(nullif(d.data->>'budget', '')::numeric), 0) v
        from sn left join docs d on d.col = 'deals' and d.id = sn.deal group by 1) q), '{}'::jsonb),
      'lostFrom', coalesce((select jsonb_object_agg(s, jsonb_build_object('n', n, 'v', v)) from (select coalesce(src.s, '') s, count(*) n, coalesce(sum(nullif(cd.data->>'budget', '')::numeric), 0) v
        from cd left join src on src.deal = cd.id where cd.data->>'stage' = 'lost' group by 1) q), '{}'::jsonb),
      'new', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from nd),
      'won', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0),
        'days', round(avg(extract(epoch from ((data->>'closedAt')::timestamptz - (data->>'createdAt')::timestamptz)) / 86400) filter (where (data->>'createdAt') ~ '^\d{4}-')::numeric, 1))
        from cd where data->>'stage' = 'won'),
      'lost', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(nullif(data->>'budget', '')::numeric), 0)) from cd where data->>'stage' = 'lost'),
      'cohort', coalesce((select jsonb_agg(jsonb_build_array(nd.data->>'stage', src.s)) from nd left join src on src.deal = nd.id), '[]'::jsonb)
    ) into r;

  elsif p_kind = 'summary' then
    -- Сводный отчёт: за всё время (кэш 30 мин) + график новых и успешных сделок за период по дням/неделям/месяцам (p_opt)
    with dl as (select data->>'pipeline' p, data->>'stage' s, data->>'owner' o, nullif(data->>'budget', '')::numeric b,
        case when (data->>'createdAt') ~ '^\d{4}-\d{2}-\d{2}' then left(data->>'createdAt', 10)::date end c,
        case when data->>'stage' = 'won' and (data->>'closedAt') ~ '^\d{4}-\d{2}-\d{2}' then left(data->>'closedAt', 10)::date end w
      from docs where col = 'deals'),
    tk as (select data->>'type' ty, data->>'owner' o from docs where col = 'tasks' and coalesce(data->>'done', 'false') <> 'true')
    select jsonb_build_object(
      'deals', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(b), 0)) from dl),
      'stages', coalesce((select jsonb_agg(q) from (select coalesce(nullif(p, ''), 'main') p, s, count(*) n, coalesce(sum(b), 0) v from dl group by 1, 2 order by 3 desc) q), '[]'::jsonb),
      'owners', coalesce((select jsonb_agg(q) from (select coalesce(o, '') o, count(*) n, coalesce(sum(b), 0) v from dl group by 1 order by 2 desc) q), '[]'::jsonb),
      'contacts', (select jsonb_build_object('n', count(*)) from docs where col = 'contacts'),
      'companies', (select count(*) from docs where col = 'companies'),
      'contactOwners', coalesce((select jsonb_agg(q) from (select coalesce(data->>'owner', '') o, count(*) n from docs where col = 'contacts' group by 1 order by 2 desc) q), '[]'::jsonb),
      'tasks', (select count(*) from tk),
      'taskTypes', coalesce((select jsonb_agg(q) from (select coalesce(nullif(ty, ''), 'Связаться') ty, count(*) n from tk group by 1 order by 2 desc) q), '[]'::jsonb),
      'taskOwners', coalesce((select jsonb_agg(q) from (select coalesce(o, '') o, count(*) n from tk group by 1 order by 2 desc) q), '[]'::jsonb),
      'chart', coalesce((select jsonb_agg(jsonb_build_object('d', to_char(g, 'YYYY-MM-DD'), 'n', coalesce(a.n, 0), 'won', coalesce(b.n, 0)) order by g)
        from generate_series(date_trunc(u, p_from::timestamp), (p_to - interval '1 second')::timestamp, ('1 ' || u)::interval) g
        left join (select date_trunc(u, c::timestamp) k, count(*) n from dl where c is not null group by 1) a on a.k = g
        left join (select date_trunc(u, w::timestamp) k, count(*) n from dl where w is not null group by 1) b on b.k = g), '[]'::jsonb)
    ) into r;

  elsif p_kind = 'events' then
    -- Список событий за период (до 7 дней): сообщения и звонки, примечания и смена этапов, задачи. p_arg — автор, p_opt — тип.
    with mem as (select id, data->>'ext' ext from docs where col = 'members' and coalesce(data->>'ext', '') <> ''),
    ch as (select d.id, d.data x from docs d where d.col = 'chat' and (d.data->>'at') >= f and (d.data->>'at') < t
      and (coalesce(p_opt, '') = '' or (p_opt = 'call' and d.data->>'type' = 'call') or (p_opt = 'msg' and d.data->>'type' <> 'call'))
      and (coalesce(p_arg, '') = '' or d.data->>'by' = p_arg or (d.data->>'type' = 'call' and exists (select 1 from mem m where m.id = p_arg and m.ext = d.data->'call'->>'ext')))
      order by d.data->>'at' desc limit 500),
    e1 as (select x->>'at' as at,
        case when x->>'type' = 'call' then coalesce(nullif(x->>'by', ''), (select m.id from mem m where m.ext = x->'call'->>'ext' limit 1), '') else coalesce(x->>'by', '') end who,
        case when x->>'type' = 'call' then 'call' else 'msg' end kind, x->>'deal' deal,
        case when x->>'type' = 'call' then (case when x->>'dir' = 'in' then 'Входящий звонок' else 'Исходящий звонок' end)
          else (case when x->>'dir' = 'in' then 'Входящее сообщение' else 'Исходящее сообщение' end) end ev,
        '' bef,
        case when x->>'type' = 'call' then (case when coalesce(x->'call'->>'missed', '') = 'true' then 'Пропущен' when coalesce(nullif(x->'call'->>'talk', '')::numeric, 0) > 0 then 'Разговор ' || to_char(make_interval(secs => nullif(x->'call'->>'talk', '')::numeric), 'HH24:MI:SS') else 'Не дозвонился' end)
          else left(coalesce(nullif(x->>'text', ''), case x->>'type' when 'voice' then 'Голосовое сообщение' when 'image' then 'Изображение' when 'document' then 'Файл' when 'video' then 'Видео' else '' end), 300) end aft,
        coalesce(x->>'channel', '') chan
      from ch),
    e2 as (select at, by who,
        case when sys and text like 'Этап: % → %' then 'stage' when sys or kind = 'owner' then 'deal' else 'note' end kind, deal,
        case when sys and text like 'Этап: % → %' then 'Изменение этапа продажи' when sys and text like 'Сделка создана%' then 'Новая сделка'
          when kind = 'owner' then 'Смена ответственного' when text like '📎%' then 'Прикреплён файл' when sys then 'Изменение сделки' else 'Добавлено примечание' end ev,
        case when sys and text like 'Этап: % → %' then substring(text from '^Этап: (.+) → ') else '' end bef,
        case when sys and text like 'Этап: % → %' then substring(text from ' → (.+)
    e2f as (select * from e2 where coalesce(p_opt, '') = '' or kind = p_opt order by at desc limit 500),
    e3 as (select z.* from docs d, lateral (values
        (d.data->>'createdAt', coalesce(nullif(d.data->>'by', ''), d.data->>'owner', ''), 'task', d.data->>'deal', 'Новая задача', '', left(coalesce(d.data->>'type', '') || ': ' || coalesce(d.data->>'text', ''), 300), ''),
        (case when d.data->>'done' = 'true' then d.data->>'doneAt' end, coalesce(d.data->>'owner', ''), 'task', d.data->>'deal', 'Завершение задачи', '', left(coalesce(d.data->>'result', d.data->>'text', ''), 300), '')
      ) z(at, who, kind, deal, ev, bef, aft, chan)
      where d.col = 'tasks' and d.updated_at >= p_from and (coalesce(p_opt, '') = '' or p_opt = 'task') and z.at >= f and z.at < t and (coalesce(p_arg, '') = '' or z.who = p_arg)),
    al as (select * from e1 union all select * from e2f union all select * from e3 order by at desc limit 500)
    select jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('at', al.at, 'who', al.who, 'kind', al.kind, 'deal', al.deal, 'ev', al.ev, 'bef', al.bef, 'aft', al.aft, 'chan', al.chan,
      'title', (select dd.data->>'title' from docs dd where dd.col = 'deals' and dd.id = al.deal)) order by al.at desc), '[]'::jsonb)) into r from al;

  else raise exception 'Неизвестный отчёт: %', p_kind;
  end if;

  insert into public.stat_cache(k, v, at) values (ck, r, now()) on conflict (k) do update set v = excluded.v, at = excluded.at;
  delete from public.stat_cache where at < now() - interval '1 day';
  return r;
end $$;
revoke all on function public.stats_report(text, timestamptz, timestamptz, text, text) from public, anon;
grant execute on function public.stats_report(text, timestamptz, timestamptz, text, text) to authenticated;
grant execute on function public.can_reports() to authenticated;
select 'ok' as result;
) else left(text, 300) end aft,
        '' chan
      from note_log where at >= f and at < t and (coalesce(p_arg, '') = '' or by = p_arg) and (coalesce(p_opt, '') = '' or p_opt in ('stage', 'note', 'deal'))),
    e2f as (select * from e2 where coalesce(p_opt, '') = '' or kind = p_opt order by at desc limit 500),
    e3 as (select z.* from docs d, lateral (values
        (d.data->>'createdAt', coalesce(nullif(d.data->>'by', ''), d.data->>'owner', ''), 'task', d.data->>'deal', 'Новая задача', '', left(coalesce(d.data->>'type', '') || ': ' || coalesce(d.data->>'text', ''), 300), ''),
        (case when d.data->>'done' = 'true' then d.data->>'doneAt' end, coalesce(d.data->>'owner', ''), 'task', d.data->>'deal', 'Завершение задачи', '', left(coalesce(d.data->>'result', d.data->>'text', ''), 300), '')
      ) z(at, who, kind, deal, ev, bef, aft, chan)
      where d.col = 'tasks' and d.updated_at >= p_from and (coalesce(p_opt, '') = '' or p_opt = 'task') and z.at >= f and z.at < t and (coalesce(p_arg, '') = '' or z.who = p_arg)),
    al as (select * from e1 union all select * from e2f union all select * from e3 order by at desc limit 500)
    select jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object('at', al.at, 'who', al.who, 'kind', al.kind, 'deal', al.deal, 'ev', al.ev, 'bef', al.bef, 'aft', al.aft, 'chan', al.chan,
      'title', (select dd.data->>'title' from docs dd where dd.col = 'deals' and dd.id = al.deal)) order by al.at desc), '[]'::jsonb)) into r from al;

  else raise exception 'Неизвестный отчёт: %', p_kind;
  end if;

  insert into public.stat_cache(k, v, at) values (ck, r, now()) on conflict (k) do update set v = excluded.v, at = excluded.at;
  delete from public.stat_cache where at < now() - interval '1 day';
  return r;
end $$;
revoke all on function public.stats_report(text, timestamptz, timestamptz, text, text) from public, anon;
grant execute on function public.stats_report(text, timestamptz, timestamptz, text, text) to authenticated;
grant execute on function public.can_reports() to authenticated;
select 'ok' as result;

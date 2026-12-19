-- Ecrici AI assistant v304: cost log + adjustable limits + admin usage view.
-- Paste in Supabase > SQL Editor > Run (once). Safe to run again.
-- Needs upgrade-v297-assistant-ai.sql (assistant_usage, ai_take) to have been run first.

-- 1) limits you can change any time (no code change): see the UPDATE lines at the bottom
create table if not exists public.assistant_config (key text primary key, val numeric not null);
alter table public.assistant_config enable row level security;   -- no policies: only the functions below read it
insert into public.assistant_config(key, val) values
  ('q_max', 20),          -- AI questions per shop per day
  ('calls_max', 80),      -- model calls per shop per day (one question can take 1 to 4)
  ('budget_usd', 0.30)    -- estimated spend per shop per day, in US dollars (safety ceiling)
on conflict (key) do nothing;

-- 2) cost per call (written by the assistant function, from the token counts Anthropic returns)
create table if not exists public.assistant_log (
  id bigserial primary key,
  shop_id uuid not null,
  at timestamptz not null default now(),
  model text,
  new_q boolean not null default false,   -- true for the first call of a question
  in_tok int not null default 0,
  out_tok int not null default 0,
  cache_read int not null default 0,
  cache_write int not null default 0,
  cost_usd numeric(10,6) not null default 0,
  status text not null default 'ok'       -- ok | error
);
create index if not exists assistant_log_at on public.assistant_log (at desc);
create index if not exists assistant_log_shop on public.assistant_log (shop_id, at desc);
alter table public.assistant_log enable row level security;
alter table public.assistant_usage add column if not exists cost numeric(10,6) not null default 0;

-- 3) the limit check now reads the limits above and also stops a shop that reaches its daily budget
create or replace function public.ai_take(p_new boolean default true, p_qmax int default null, p_cmax int default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare u uuid := auth.uid(); on_ boolean; r public.assistant_usage; qm int; cm int; bd numeric;
begin
  if u is null then return jsonb_build_object('ok', false, 'reason', 'auth'); end if;
  select coalesce(assistant, false) into on_ from public.shops where id = u;
  if not coalesce(on_, false) then return jsonb_build_object('ok', false, 'reason', 'off'); end if;
  select coalesce((select val from public.assistant_config where key = 'q_max'), 20)::int,
         coalesce((select val from public.assistant_config where key = 'calls_max'), 80)::int,
         coalesce((select val from public.assistant_config where key = 'budget_usd'), 0.30)
    into qm, cm, bd;
  qm := coalesce(p_qmax, qm); cm := coalesce(p_cmax, cm);
  insert into public.assistant_usage(shop_id, day) values (u, current_date) on conflict do nothing;
  select * into r from public.assistant_usage where shop_id = u and day = current_date for update;
  if (p_new and r.q >= qm) or r.calls >= cm or (bd > 0 and r.cost >= bd) then
    return jsonb_build_object('ok', false, 'reason', 'limit', 'left', 0);
  end if;
  update public.assistant_usage set q = q + (case when p_new then 1 else 0 end), calls = calls + 1
    where shop_id = u and day = current_date returning * into r;
  return jsonb_build_object('ok', true, 'left', greatest(0, qm - r.q));
end $$;
revoke all on function public.ai_take(boolean, int, int) from public, anon;
grant execute on function public.ai_take(boolean, int, int) to authenticated;

-- 4) the assistant function reports each call's cost here (as the signed-in shop; only counts after ai_take allowed a call)
create or replace function public.ai_log(p_model text, p_in int, p_out int, p_cr int, p_cw int, p_cost numeric, p_new boolean, p_status text default 'ok')
returns void language plpgsql security definer set search_path = public as $$
declare u uuid := auth.uid(); n int;
begin
  if u is null then return; end if;
  select calls into n from public.assistant_usage where shop_id = u and day = current_date;
  if coalesce(n, 0) = 0 then return; end if;
  p_cost := least(greatest(coalesce(p_cost, 0), 0), 1);
  insert into public.assistant_log(shop_id, model, new_q, in_tok, out_tok, cache_read, cache_write, cost_usd, status)
    values (u, left(coalesce(p_model, ''), 60), coalesce(p_new, false), greatest(coalesce(p_in, 0), 0), greatest(coalesce(p_out, 0), 0),
            greatest(coalesce(p_cr, 0), 0), greatest(coalesce(p_cw, 0), 0), p_cost, case when p_status = 'error' then 'error' else 'ok' end);
  update public.assistant_usage set cost = cost + p_cost where shop_id = u and day = current_date;
end $$;
revoke all on function public.ai_log(text, int, int, int, int, numeric, boolean, text) from public, anon;
grant execute on function public.ai_log(text, int, int, int, int, numeric, boolean, text) to authenticated;

-- 5) admin only: usage and cost, by day and by shop (last N days)
create or replace function public.admin_ai_usage(p_days int default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare d int := least(greatest(coalesce(p_days, 30), 1), 365); res jsonb;
begin
  if not coalesce(public.is_admin(), false) then return null; end if;
  select jsonb_build_object(
    'days', d,
    'total', (select jsonb_build_object('calls', count(*), 'questions', count(*) filter (where new_q), 'cost', coalesce(sum(cost_usd), 0),
               'errors', count(*) filter (where status = 'error')) from public.assistant_log where at >= now() - make_interval(days => d)),
    'by_day', coalesce((select jsonb_agg(x order by x->>'day' desc) from (
        select jsonb_build_object('day', (at at time zone 'utc')::date, 'questions', count(*) filter (where new_q), 'calls', count(*), 'cost', sum(cost_usd)) x
        from public.assistant_log where at >= now() - make_interval(days => d) group by (at at time zone 'utc')::date) t), '[]'::jsonb),
    'by_shop', coalesce((select jsonb_agg(x order by (x->>'cost')::numeric desc) from (
        select jsonb_build_object('shop_id', l.shop_id, 'name', s.name, 'questions', count(*) filter (where l.new_q), 'calls', count(*), 'cost', sum(l.cost_usd)) x
        from public.assistant_log l left join public.shops s on s.id = l.shop_id
        where l.at >= now() - make_interval(days => d) group by l.shop_id, s.name order by sum(l.cost_usd) desc limit 30) t), '[]'::jsonb),
    'by_model', coalesce((select jsonb_agg(x) from (
        select jsonb_build_object('model', model, 'calls', count(*), 'cost', sum(cost_usd)) x from public.assistant_log
        where at >= now() - make_interval(days => d) group by model) t), '[]'::jsonb)
  ) into res;
  return res;
end $$;
revoke all on function public.admin_ai_usage(int) from public, anon;
grant execute on function public.admin_ai_usage(int) to authenticated;

-- To change limits later (examples, run only the ones you want):
--   update public.assistant_config set val = 30   where key = 'q_max';        -- 30 AI questions per shop per day
--   update public.assistant_config set val = 0.10 where key = 'budget_usd';   -- stop a shop at about $0.10 per day (0 = no cost limit)

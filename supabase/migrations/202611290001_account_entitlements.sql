-- Staging foundation. The service role alone may call the RPC; clients never
-- choose a plan, owner ID, clock, allowance, or paid entitlement.
begin;
create schema if not exists editing_helper_private;
revoke all on schema editing_helper_private from public, anon, authenticated, service_role;

create table editing_helper_private.accounts (
    user_id uuid primary key references auth.users(id) on delete cascade,
    trial_started_at timestamptz,
    paid_until timestamptz, -- Reserved for verified billing integration; no client write path.
    suspended boolean not null default false
);
create table editing_helper_private.usage (
    user_id uuid not null references editing_helper_private.accounts(user_id) on delete cascade,
    bucket text not null,
    text_used integer not null default 0 check (text_used >= 0),
    video_used integer not null default 0 check (video_used >= 0),
    primary key (user_id, bucket)
);
alter table editing_helper_private.accounts enable row level security;
alter table editing_helper_private.usage enable row level security;
revoke all on all tables in schema editing_helper_private from public, anon, authenticated, service_role;

create function public.editing_helper_account_action(p_user_id uuid, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    at_time timestamptz := pg_catalog.now();
    month_start timestamp := pg_catalog.date_trunc('month', at_time at time zone 'UTC');
    month_end timestamptz := (month_start + interval '1 month') at time zone 'UTC';
    trial_end timestamptz;
    period_end timestamptz;
    account editing_helper_private.accounts%rowtype;
    counters editing_helper_private.usage%rowtype;
    plan_name text;
    usage_bucket text;
    text_limit integer;
    video_limit integer;
begin
    if p_action is null or p_action not in
        ('status', 'start_trial', 'check_text', 'check_video', 'charge_text', 'charge_video') then
        raise exception 'Invalid account action' using errcode = '22023';
    end if;
    if p_user_id is null or not exists (
        select 1 from auth.users u where u.id = p_user_id
        and u.email_confirmed_at is not null
        and (u.banned_until is null or u.banned_until <= at_time)
    ) then
        return pg_catalog.jsonb_build_object('error', 'forbidden');
    end if;

    insert into editing_helper_private.accounts(user_id) values (p_user_id)
    on conflict (user_id) do nothing;
    -- A single per-account row lock serializes trial activation, checks and charges.
    select * into strict account from editing_helper_private.accounts
    where user_id = p_user_id for update;
    if account.suspended then
        return pg_catalog.jsonb_build_object('error', 'forbidden');
    end if;
    if p_action = 'start_trial' and account.trial_started_at is null
        and account.paid_until is null then
        update editing_helper_private.accounts set trial_started_at = at_time
        where user_id = p_user_id returning * into account;
    end if;

    trial_end := account.trial_started_at + interval '168 hours';
    if account.paid_until > at_time then
        plan_name := 'pro';
        usage_bucket := 'pro:' || pg_catalog.to_char(month_start, 'YYYY-MM');
        text_limit := 500;
        video_limit := 50;
        period_end := least(month_end, account.paid_until);
    elsif trial_end > at_time then
        plan_name := 'pro_trial';
        usage_bucket := 'trial';
        text_limit := 50;
        video_limit := 5;
        period_end := trial_end;
    else
        plan_name := 'free';
        usage_bucket := 'free:' || pg_catalog.to_char(month_start, 'YYYY-MM');
        text_limit := 30;
        video_limit := 3;
        period_end := month_end;
    end if;

    insert into editing_helper_private.usage(user_id, bucket) values (p_user_id, usage_bucket)
    on conflict (user_id, bucket) do nothing;
    select * into strict counters from editing_helper_private.usage
    where user_id = p_user_id and bucket = usage_bucket;
    if (p_action in ('check_text', 'charge_text') and counters.text_used >= text_limit)
        or (p_action in ('check_video', 'charge_video') and counters.video_used >= video_limit) then
        return pg_catalog.jsonb_build_object('error', 'quota');
    end if;
    if p_action = 'charge_text' then
        update editing_helper_private.usage set text_used = text_used + 1
        where user_id = p_user_id and bucket = usage_bucket returning * into counters;
    elsif p_action = 'charge_video' then
        update editing_helper_private.usage set video_used = video_used + 1
        where user_id = p_user_id and bucket = usage_bucket returning * into counters;
    end if;

    return pg_catalog.jsonb_build_object(
        'plan', plan_name,
        'trial_available', account.trial_started_at is null and account.paid_until is null,
        'trial_ends_at', trial_end,
        'period_ends_at', period_end,
        'text_remaining', text_limit - counters.text_used,
        'video_remaining', video_limit - counters.video_used
    );
end;
$$;
revoke all on function public.editing_helper_account_action(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.editing_helper_account_action(uuid, text) to service_role;
commit;

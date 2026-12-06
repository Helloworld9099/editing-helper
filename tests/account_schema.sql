-- Run ONLY against the ephemeral CI PostgreSQL service, never a real project.
\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema auth;
create table auth.users (
    id uuid primary key,
    email_confirmed_at timestamptz,
    banned_until timestamptz
);
insert into auth.users values
    ('00000000-0000-4000-8000-000000000001', now(), null),
    ('00000000-0000-4000-8000-000000000002', now(), null),
    ('00000000-0000-4000-8000-000000000003', null, null),
    ('00000000-0000-4000-8000-000000000004', now(), now() + interval '1 day');
\ir ../supabase/migrations/202611290001_account_entitlements.sql

do $$
begin
    if has_function_privilege('anon', 'public.editing_helper_account_action(uuid,text)', 'EXECUTE')
        or has_function_privilege('authenticated', 'public.editing_helper_account_action(uuid,text)', 'EXECUTE')
        or not has_function_privilege('service_role', 'public.editing_helper_account_action(uuid,text)', 'EXECUTE')
        or has_schema_privilege('authenticated', 'editing_helper_private', 'USAGE')
        or has_schema_privilege('service_role', 'editing_helper_private', 'USAGE') then
        raise exception 'Unsafe RPC or table permissions';
    end if;
end $$;

set role service_role;
do $$
declare
    a uuid := '00000000-0000-4000-8000-000000000001';
    b uuid := '00000000-0000-4000-8000-000000000002';
    state jsonb;
    first_trial jsonb;
begin
    state := public.editing_helper_account_action(a, 'status');
    if state->>'plan' is distinct from 'free'
        or state->>'text_remaining' is distinct from '30'
        or state->>'video_remaining' is distinct from '3' then
        raise exception 'New account is not permanent Free';
    end if;
    state := public.editing_helper_account_action(a, 'charge_text');
    if state->>'text_remaining' is distinct from '29' then
        raise exception 'Text allowance was not charged';
    end if;
    first_trial := public.editing_helper_account_action(a, 'start_trial');
    if first_trial->>'plan' is distinct from 'pro_trial'
        or first_trial->>'text_remaining' is distinct from '50'
        or first_trial->>'trial_available' is distinct from 'false'
        or (first_trial->>'trial_ends_at')::timestamptz - now() is distinct from interval '168 hours' then
        raise exception 'Trial is not exactly seven days';
    end if;
    state := public.editing_helper_account_action(a, 'charge_video');
    if state->>'video_remaining' is distinct from '4' then
        raise exception 'Video allowance was not charged';
    end if;
    state := public.editing_helper_account_action(a, 'start_trial');
    if state->>'trial_ends_at' is distinct from first_trial->>'trial_ends_at'
        or state->>'video_remaining' is distinct from '4' then
        raise exception 'Trial was restarted';
    end if;
    if public.editing_helper_account_action(b, 'status')->>'plan' is distinct from 'free'
        or public.editing_helper_account_action(b, 'status')->>'text_remaining' is distinct from '30' then
        raise exception 'Users share entitlement state';
    end if;
    if public.editing_helper_account_action('00000000-0000-4000-8000-000000000003', 'status')->>'error'
            is distinct from 'forbidden'
        or public.editing_helper_account_action('00000000-0000-4000-8000-000000000004', 'start_trial')->>'error'
            is distinct from 'forbidden' then
        raise exception 'Unverified or banned account accepted';
    end if;
end $$;
reset role;

-- Simulate elapsed time using the database administrator, not client input.
update editing_helper_private.accounts set trial_started_at = now() - interval '8 days'
where user_id = '00000000-0000-4000-8000-000000000001';
do $$
declare
    a uuid := '00000000-0000-4000-8000-000000000001';
    state jsonb;
begin
    state := public.editing_helper_account_action(a, 'start_trial');
    if state->>'plan' is distinct from 'free'
        or state->>'text_remaining' is distinct from '29'
        or state->>'trial_available' is distinct from 'false' then
        raise exception 'Expired trial did not restore Free, or reset';
    end if;
    for i in 1..29 loop
        state := public.editing_helper_account_action(a, 'charge_text');
    end loop;
    if state->>'text_remaining' is distinct from '0'
        or public.editing_helper_account_action(a, 'check_text')->>'error' is distinct from 'quota'
        or public.editing_helper_account_action(a, 'charge_text')->>'error' is distinct from 'quota' then
        raise exception 'Free quota not enforced';
    end if;
    -- Only a trusted backend/admin can set paid_until. Billing is not implemented yet.
    update editing_helper_private.accounts set paid_until = now() + interval '1 day' where user_id = a;
    state := public.editing_helper_account_action(a, 'status');
    if state->>'plan' is distinct from 'pro' or state->>'text_remaining' is distinct from '500' then
        raise exception 'Server-owned paid entitlement not respected';
    end if;
    update editing_helper_private.accounts set paid_until = now() - interval '1 second' where user_id = a;
    if public.editing_helper_account_action(a, 'status')->>'plan' is distinct from 'free' then
        raise exception 'Expired paid access remained active';
    end if;
    update editing_helper_private.accounts set suspended = true where user_id = a;
    if public.editing_helper_account_action(a, 'charge_video')->>'error' is distinct from 'forbidden' then
        raise exception 'Suspended account still has access';
    end if;
end $$;

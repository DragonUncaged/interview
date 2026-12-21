-- ============================================================================
-- PARALLEL · join hardening
--
-- 1. Someone who picked "join as interviewer" without an invite was given the
--    single candidate seat, so the real candidate then got "seat taken". The
--    caller can now say it expects an interviewer seat (p_as_interviewer). The
--    function then refuses with not_invited unless the caller already holds an
--    interviewer seat, is the creator, or has a confirmed, non-anonymous email
--    on the invite list. The flag only ever makes the function refuse: the role
--    is still derived in the same order, and a rejoin keeps its role.
-- 2. pl_join_session could be called straight through PostgREST, past the
--    per-IP limit on /api/join, so keys could be guessed without limit. Wrong
--    keys are now counted per user in pl_join_failures, and past the limit the
--    function refuses with too_many_attempts before it looks the key up.
--    An exception would roll back the call's own failure record, so a wrong key
--    returns {"error": "invalid_key"} instead of raising. Every refusal returns
--    {"error": <code>}; success still returns {"session_id", "role"}.
-- 3. Rooms never expired. A new seat is now refused with session_expired when
--    the room is still scheduled 30 days after it was created, or live 24 hours
--    after it started. Participants already seated can still rejoin.
--
-- The new third parameter replaces the two-parameter function, which is dropped
-- so PostgREST sees exactly one pl_join_session. Re-running 0001 brings the old
-- signature back; re-run this file after it.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. failed key attempts, one row per wrong key (written only by the function)
-- ---------------------------------------------------------------------------
create table if not exists public.pl_join_failures (
  id         bigint generated always as identity primary key,
  user_id    uuid        not null references auth.users(id) on delete cascade,
  failed_at  timestamptz not null default now()
);

create index if not exists pl_join_failures_user_idx on public.pl_join_failures (user_id, failed_at);

-- RLS on with no policies, and no table grants: clients can neither read nor
-- write it. pl_join_session runs as the table owner, which bypasses RLS.
alter table public.pl_join_failures enable row level security;
revoke all on public.pl_join_failures from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. the join function
-- ---------------------------------------------------------------------------
drop function if exists public.pl_join_session(text, text);

-- Role derivation, in order (unchanged from 0001):
--   1. creator of the session          -> interviewer
--   2. confirmed email on the invite   -> interviewer
--   3. anyone else                     -> candidate (single seat)
-- A rejoin returns the previously assigned role and never re-derives it.
--
-- Refusals return {"error": code}: too_many_attempts, invalid_key,
-- session_completed, not_invited, session_expired, seat_taken. Only a signed-out
-- caller raises (not_authenticated), because there is no user to count against.
create or replace function public.pl_join_session(
  p_key text,
  p_display_name text default null,
  p_as_interviewer boolean default false
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  -- Limits. Change them here.
  c_max_failures   constant int      := 10;                    -- wrong keys allowed per window
  c_failure_window constant interval := interval '10 minutes';
  c_scheduled_ttl  constant interval := interval '30 days';    -- from created_at while scheduled
  c_live_ttl       constant interval := interval '24 hours';   -- from started_at while live

  v_uid uuid := auth.uid();
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_is_anon boolean := coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false);
  v_email_confirmed boolean;
  v_session public.pl_sessions%rowtype;
  v_existing public.pl_session_participants%rowtype;
  v_role text;
  v_name text;
  v_color text;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  -- One join at a time per user, so parallel calls cannot all pass the
  -- failure count below. Released when the call's transaction ends.
  perform pg_advisory_xact_lock(hashtextextended('pl_join_session:' || v_uid::text, 0));

  if (
    select count(*) from public.pl_join_failures
    where user_id = v_uid and failed_at > now() - c_failure_window
  ) >= c_max_failures then
    return jsonb_build_object('error', 'too_many_attempts');
  end if;

  select * into v_session
  from public.pl_sessions
  where upper(room_key) = upper(trim(p_key));

  if not found then
    -- Returning (not raising) keeps this row: an exception would roll it back.
    delete from public.pl_join_failures
    where user_id = v_uid and failed_at <= now() - c_failure_window;
    insert into public.pl_join_failures (user_id) values (v_uid);
    return jsonb_build_object('error', 'invalid_key');
  end if;

  if v_session.status = 'completed' then
    return jsonb_build_object('error', 'session_completed');
  end if;

  -- rejoin: keep the previously assigned role, never re-derive it
  select * into v_existing
  from public.pl_session_participants
  where session_id = v_session.id and user_id = v_uid;

  if found then
    if p_as_interviewer and v_existing.role <> 'interviewer' then
      return jsonb_build_object('error', 'not_invited');
    end if;
    return jsonb_build_object('session_id', v_session.id, 'role', v_existing.role);
  end if;

  -- Expiry applies to new seats only.
  if (v_session.status = 'scheduled' and v_session.created_at < now() - c_scheduled_ttl)
     or (v_session.status = 'live'
         and coalesce(v_session.started_at, v_session.created_at) < now() - c_live_ttl) then
    return jsonb_build_object('error', 'session_expired');
  end if;

  select (email_confirmed_at is not null) into v_email_confirmed
  from auth.users where id = v_uid;

  if v_uid = v_session.created_by then
    v_role := 'interviewer';
  elsif (not v_is_anon) and coalesce(v_email_confirmed, false) and v_email <> '' and exists (
    select 1 from public.pl_session_invites
    where session_id = v_session.id and lower(email) = v_email
  ) then
    v_role := 'interviewer';
  else
    v_role := 'candidate';
  end if;

  -- The caller expected an interviewer seat and would get the candidate one:
  -- refuse and seat nobody, so the real candidate keeps the seat.
  if p_as_interviewer and v_role <> 'interviewer' then
    return jsonb_build_object('error', 'not_invited');
  end if;

  if v_role = 'candidate' and exists (
    select 1 from public.pl_session_participants
    where session_id = v_session.id and role = 'candidate' and user_id <> v_uid
  ) then
    return jsonb_build_object('error', 'seat_taken');
  end if;

  if v_role = 'candidate' then
    v_name := coalesce(nullif(trim(p_display_name), ''), v_session.candidate_name);
    v_color := '#5b8cff';
  else
    select coalesce(nullif(trim(p_display_name), ''), display_name, 'Interviewer')
      into v_name from public.pl_profiles where id = v_uid;
    v_name := coalesce(v_name, 'Interviewer');
    v_color := '#3ddc97';
  end if;

  insert into public.pl_session_participants (session_id, user_id, role, display_name, color)
  values (v_session.id, v_uid, v_role, v_name, v_color)
  on conflict (session_id, user_id) do nothing;

  return jsonb_build_object('session_id', v_session.id, 'role', v_role);
end;
$$;

-- ---------------------------------------------------------------------------
-- grants: signed-in users only
-- ---------------------------------------------------------------------------
revoke all on function public.pl_join_session(text, text, boolean) from public, anon;
grant execute on function public.pl_join_session(text, text, boolean) to authenticated, service_role;

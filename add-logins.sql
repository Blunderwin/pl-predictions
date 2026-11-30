-- ============================================================
-- PINS
--
-- A four-digit code per player, so one device is one predictor and
-- nobody can tap someone else's name and see or change their calls.
--
-- The codes are checked in the database, never in the page. anon
-- loses SELECT on pl_players entirely and reads the roster through a
-- view that exposes id and name only — so the PINs cannot be pulled
-- off the REST endpoint, which is what would happen if the app
-- compared them client-side.
--
-- What this is not: real authentication. The anon key is public, the
-- login function is callable by anyone, and there are only 10,000
-- codes. pl_pin_ok below makes every guess at one player's code wait
-- its turn and costs a wrong one a second, so trying them all takes
-- hours rather than seconds, however many requests arrive at once.
-- That's the right amount of effort for a game between friends. If you
-- ever want it properly locked down that's Supabase Auth, not this.
--
-- Run after schema.sql and fix-write-path.sql. Safe to re-run.
-- ============================================================

alter table pl_players add column if not exists pin      text;
alter table pl_players add column if not exists is_admin boolean not null default false;


-- ---------- Bootstrap: make yourself the admin ----------
-- Choose your own four digits and change them here before running.
-- This is the only place a code is typed by hand; everyone else's is
-- generated below. Only ever sets a code that isn't set yet, so a
-- re-run can't put the admin back on these four digits.
insert into pl_players (name, pin, is_admin)
select 'Toby', '1234', true
 where not exists (select 1 from pl_players where norm_name = 'toby');
update pl_players set pin = '1234', is_admin = true
 where name = 'Toby' and pin is null;


-- ---------- Checking a code ----------
-- Every function that takes a code checks it here. The advisory lock
-- queues guesses at one player's code behind each other, and a wrong
-- one holds the queue for a second. Without the lock, a hundred
-- guesses sent at once would all serve their pause in parallel.
create or replace function pl_pin_ok(p_player uuid, p_pin text, p_admin boolean default false)
returns boolean
language plpgsql security definer set search_path = public as $fn$
begin
  perform pg_advisory_xact_lock(hashtext('pl_pin'), hashtext(coalesce(p_player::text, '')));
  if exists (select 1 from pl_players p
              where p.id = p_player and p.pin = trim(p_pin)
                and (p.is_admin or not p_admin)) then
    return true;
  end if;
  perform pg_sleep(1);
  return false;
end;
$fn$;

revoke all on function pl_pin_ok(uuid, text, boolean) from public, anon, authenticated;


-- ---------- Roster: names only ----------
drop policy if exists "anon read players" on pl_players;
drop policy if exists "anon add players"  on pl_players;
revoke select, insert, update, delete on pl_players from anon, authenticated;

create or replace view pl_players_public
with (security_invoker = off) as
  select id, name from pl_players order by name;

grant select on pl_players_public to anon, authenticated;


-- ---------- Log in ----------
-- Returns the player on a match, nothing on a miss. The name becomes an
-- id first, so a guess here queues behind guesses made through every
-- other function that takes a code.
create or replace function pl_login(p_name text, p_pin text)
returns table (id uuid, name text, is_admin boolean)
language plpgsql security definer set search_path = public as $fn$
declare v_id uuid;
begin
  select p.id into v_id from pl_players p
   where lower(trim(p.name)) = lower(trim(p_name));
  if v_id is null then
    perform pg_sleep(1);
    return;
  end if;
  if not pl_pin_ok(v_id, p_pin) then
    return;
  end if;
  return query
    select p.id, p.name, p.is_admin
      from pl_players p
     where p.id = v_id;
end;
$fn$;

revoke all on function pl_login(text, text) from public;
grant execute on function pl_login(text, text) to anon, authenticated;


-- ---------- Predict, now carrying the code ----------
-- Knowing a player's id is not enough: ids are visible in the picks
-- view, so without this check anyone could write as anyone.
drop function if exists pl_predict_batch(uuid, jsonb);
drop function if exists pl_predict_batch(uuid, text, jsonb);

create function pl_predict_batch(p_player uuid, p_pin text, p_picks jsonb)
returns table (fid bigint, ok boolean, why text)
language plpgsql security definer set search_path = public as $fn$
declare
  v_item jsonb;
  v_fid  bigint;
  v_pick text;
begin
if not pl_pin_ok(p_player, p_pin) then
  raise exception 'wrong code' using errcode = 'P0003';
end if;

for v_item in select * from jsonb_array_elements(p_picks) loop
    v_fid  := (v_item->>'fixture_id')::bigint;
    v_pick := upper(v_item->>'pick');

    if v_pick is null or v_pick not in ('H','A','D') then
      fid := v_fid; ok := false; why := 'not H, A or D'; return next; continue;
    end if;

    if not exists (select 1 from pl_fixtures where id = v_fid) then
      fid := v_fid; ok := false; why := 'no such fixture'; return next; continue;
    end if;

    if not pl_still_open(v_fid) then
      fid := v_fid; ok := false; why := 'kicked off'; return next; continue;
    end if;

    insert into pl_predictions (player_id, fixture_id, pick)
    values (p_player, v_fid, v_pick::char(1))
    on conflict (player_id, fixture_id)
      do update set pick = excluded.pick, updated_at = now();

    fid := v_fid; ok := true; why := null; return next;
  end loop;
end;
$fn$;

revoke all on function pl_predict_batch(uuid, text, jsonb) from public;
grant execute on function pl_predict_batch(uuid, text, jsonb) to anon, authenticated;


-- ---------- Admin: add a player, get their code ----------
-- Generates the code rather than taking one, so nobody ends up with
-- 0000. Returned once; pl_roster can read it back later.
create or replace function pl_create_player(p_admin uuid, p_admin_pin text, p_name text)
returns table (id uuid, name text, pin text)
language plpgsql security definer set search_path = public as $fn$
declare
  v_pin  text;
  v_name text := trim(p_name);
begin
  if not pl_pin_ok(p_admin, p_admin_pin, true) then
    raise exception 'not an admin' using errcode = 'P0003';
  end if;
  if v_name = '' then
    raise exception 'name required' using errcode = 'P0004';
  end if;
  if exists (select 1 from pl_players p where lower(trim(p.name)) = lower(v_name)) then
    raise exception 'that name is taken' using errcode = 'P0004';
  end if;

  v_pin := lpad((floor(random() * 10000))::int::text, 4, '0');

  return query
    insert into pl_players (name, pin, is_admin)
    values (v_name, v_pin, false)
    returning pl_players.id, pl_players.name, pl_players.pin;
end;
$fn$;

revoke all on function pl_create_player(uuid, text, text) from public;
grant execute on function pl_create_player(uuid, text, text) to anon, authenticated;


-- ---------- Admin: read the codes back ----------
-- For when someone forgets theirs.
create or replace function pl_roster(p_admin uuid, p_admin_pin text)
returns table (name text, pin text)
language plpgsql security definer set search_path = public as $fn$
begin
  if not pl_pin_ok(p_admin, p_admin_pin, true) then
    raise exception 'not an admin' using errcode = 'P0003';
  end if;
  return query select p.name, p.pin from pl_players p order by p.name;
end;
$fn$;

revoke all on function pl_roster(uuid, text) from public;
grant execute on function pl_roster(uuid, text) to anon, authenticated;

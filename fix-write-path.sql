-- ============================================================
-- FIX: write predictions through a function, not through the table
--
-- The original design had anon INSERT/UPDATE policies on
-- pl_predictions and no SELECT policy, so that nobody could read a
-- pick before kick-off. That reading rule is right, but it makes the
-- write fragile: an upsert on a table you have no SELECT policy for
-- runs into several separate PostgreSQL restrictions depending on how
-- PostgREST phrases the statement, and the failure surfaces as a bare
-- permission error with no useful detail.
--
-- So: no anon write policies at all. One security-definer function is
-- the only way in. It checks the deadline itself and reports per-row
-- what it accepted, which also means the app can say exactly which
-- fixture was refused and why.
--
-- Run this in the Supabase SQL editor after schema.sql. Safe to re-run.
-- ============================================================

-- ---------- 1. Diagnose first (optional, tells us what broke) ----------
-- Reproduces the app's write exactly as the anon role and rolls it
-- back. Whatever error this raises is the one the app was hitting.
--
--   begin;
--     set local role anon;
--     insert into pl_predictions (player_id, fixture_id, pick)
--     select p.id, f.id, 'H'
--       from pl_players p,
--            lateral (select id from pl_fixtures
--                      where kickoff_utc > now()
--                      order by kickoff_utc limit 1) f
--      where p.name = 'Toby'
--     on conflict (player_id, fixture_id) do update set pick = excluded.pick;
--   rollback;


-- ---------- 2. Close the direct write path ----------
drop policy if exists "anon predict before kickoff" on pl_predictions;
drop policy if exists "anon amend before kickoff"   on pl_predictions;
revoke insert, update, delete on pl_predictions from anon, authenticated;

-- pl_predictions now has RLS on and no policies whatsoever, which is
-- the strongest possible statement: no anon read, no anon write, ever.
-- Reads go through pl_picks_public, writes through pl_predict_batch.


-- ---------- 3. The one way in ----------
-- pl_predict_batch, carrying the player's code, is defined in
-- add-logins.sql. The code-less version that used to live here let
-- anyone write as anyone, so a re-run only makes sure it's gone.
drop function if exists pl_predict_batch(uuid, jsonb);

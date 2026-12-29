-- 056: make the stored-transcript correction backfill safe to run.
--
-- On 2026-12-17, 49 rules saved in three minutes queued 49 backfills; each one
-- regex-scanned every KPFK transcript once per pending rule, timed out midway,
-- stamped nothing, and was repeated by the next job and by every worker restart
-- until the database stopped answering. lib/transcription/repair.ts now reads
-- each transcript once per pass in small, throttled keyset batches and keeps its
-- place here, so a crash, timeout or pause resumes where it stopped instead of
-- starting over. See CLAUDE.md "Transcript corrections".
--
-- Idempotent: safe to re-run.

-- 1. One row per station while a backfill pass is in progress (deleted when the
--    pass completes). Worker bookkeeping, written once per batch by the service
--    role only — deliberately NOT in the audit_row_change() trigger loop (that
--    would add hundreds of permanent audit rows per pass); the job-level
--    corrections.backfill audit event records what changed.
create table if not exists public.corrections_backfill_progress (
  station_id        uuid primary key references public.stations(id) on delete cascade,
  -- The pass's rule snapshot: [{id, wrong, correct, isRegex, caseSensitive,
  -- showKey, episodeId}]. A rule edited since the pass began no longer matches
  -- its snapshot, drops out of the pass and stays pending for a full pass later.
  rules             jsonb not null default '[]'::jsonb,
  -- Last episode id whose batch completed; the pass resumes after it.
  cursor_episode_id bigint not null default 0,
  episodes_scanned  integer not null default 0,
  episodes_changed  integer not null default 0,
  pass_started_at   timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Service role only: RLS on with no policies, and no grants to API roles.
alter table public.corrections_backfill_progress enable row level security;
revoke all on table public.corrections_backfill_progress from anon, authenticated;

-- 2. The backfill controls are super-admin only, like the pause flag and spend
--    caps (054): the switch, the rule allowlist and the throttle decide how hard
--    the backfill reads the shared database. Mirrors
--    lib/settings.ts#SUPER_ADMIN_STATION_KEYS.
drop policy if exists station_settings_write on public.station_settings;
create policy station_settings_write on public.station_settings for all
  using (
    public.user_has_station_role(station_id, 'editor')
    and (key not in (
          'pipeline_paused', 'spend_limit_monthly', 'spend_limit_quarterly',
          'corrections_backfill_enabled', 'corrections_backfill_rule_ids',
          'corrections_backfill_batch_size', 'corrections_backfill_batch_delay_ms'
        ) or public.is_super_admin())
  )
  with check (
    public.user_has_station_role(station_id, 'editor')
    and (key not in (
          'pipeline_paused', 'spend_limit_monthly', 'spend_limit_quarterly',
          'corrections_backfill_enabled', 'corrections_backfill_rule_ids',
          'corrections_backfill_batch_size', 'corrections_backfill_batch_delay_ms'
        ) or public.is_super_admin())
  );

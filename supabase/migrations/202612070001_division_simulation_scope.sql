-- Persist the inventory scope chosen for each saved property division.
-- Empty is kept as a valid value so a simulation can intentionally start blank.
alter table public.division_simulations
  add column if not exists included_unit_ids jsonb not null default '[]'::jsonb;

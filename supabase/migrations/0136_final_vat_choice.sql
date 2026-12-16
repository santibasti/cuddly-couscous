-- The Owner can add or remove VAT on a job's FINAL bill (quotation + additional work). Unset = as quoted.
-- Nothing else changes: the quotation and the client's signed documents are never edited.
alter table public.jobs add column if not exists final_vat text check (final_vat is null or final_vat in ('with', 'without'));

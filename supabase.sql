-- Run once in Supabase SQL editor.
create table if not exists public.pdf_forms (
  id text primary key,
  owner_token text not null,
  status text not null default 'sent',        -- sent | opened | completed
  title text,
  to_phone text,
  to_email text,
  sender_name text,
  pack jsonb not null,                        -- app pack incl. pdfBase64 + fields (sender side filled)
  signed_pack jsonb,
  signed_pdf_base64 text,
  created_at timestamptz not null default now(),
  opened_at timestamptz,
  completed_at timestamptz
);
-- Server uses the service-role key (bypasses RLS). Keep RLS on with no
-- public policies so the anon key cannot read forms.
alter table public.pdf_forms enable row level security;

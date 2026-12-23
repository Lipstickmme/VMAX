-- Quotations: priced offers written at the desk and sent on company letterhead.
--
-- A quotation is composed under Quotations at /admin, saved here as a draft,
-- and sent from POST /api/quotations/send, which renders the letterhead and
-- hands it to Resend. The row is the record of what was quoted and when, so a
-- sent quotation can be reopened, re-read and re-sent unchanged.
--
-- Optional: the site works fine without any of this. Skip it if nobody quotes
-- from the desk.
--
-- Safe to run more than once. Requires 0001_init.sql (item_status, is_admin).

-- ---------------------------------------------------------------------------
-- Quotation numbers
-- ---------------------------------------------------------------------------

-- A sequence rather than count(*) + 1: two people composing at once would
-- otherwise be handed the same number.
create sequence if not exists public.quote_number_seq as bigint start with 1;

create or replace function public.next_quote_number()
returns text
language sql
volatile
set search_path = public
as $$
  select 'VMX-Q' || to_char(now(), 'YYMM') || '-'
      || lpad(nextval('public.quote_number_seq')::text, 4, '0');
$$;

-- ---------------------------------------------------------------------------
-- Quotations
-- ---------------------------------------------------------------------------

create table if not exists public.quotations (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  quote_number  text not null unique default public.next_quote_number(),

  -- Who it is for. Free text rather than a customer table: a quotation is
  -- often the first thing a new buyer ever gets from us.
  customer_name    text not null,
  customer_email   text not null,
  customer_company text,
  customer_address text,

  -- What it says.
  subject       text not null default 'Quotation',
  intro         text,
  -- [{ description, detail, quantity, unit_price }]. Priced in `currency`;
  -- the money columns below are what the server computed from these, kept so
  -- a sent quotation still reads as sent even if rounding ever changes.
  line_items    jsonb not null default '[]'::jsonb,
  currency      text not null default 'GBP',
  -- Percent, e.g. 20 for UK VAT. Null or 0 prints no tax line at all.
  tax_rate      numeric(6, 3) not null default 0,
  subtotal      numeric(14, 2) not null default 0,
  tax_amount    numeric(14, 2) not null default 0,
  total         numeric(14, 2) not null default 0,

  -- Terms printed under the table, and how long the prices hold.
  terms         text,
  validity_days integer not null default 30,
  notes         text,

  -- Where it came from and where it went.
  enquiry_id    uuid references public.enquiries (id) on delete set null,
  thread_id     uuid,
  sent_at       timestamptz,
  sent_to       text,
  message_id    text,
  status        public.item_status not null default 'new'
);

create index if not exists quotations_created_at_idx
  on public.quotations (created_at desc);

create index if not exists quotations_customer_idx
  on public.quotations (lower(customer_email));

-- An existing install created before this column arrived.
alter table public.quotations add column if not exists notes text;

-- ---------------------------------------------------------------------------
-- Letterhead details
-- ---------------------------------------------------------------------------

-- Deliberately not in site_settings: that row is served publicly by
-- GET /api/site, and a bank account number must not be. This one is read
-- server-side by the quotation route and is readable only by staff.
create table if not exists public.quote_settings (
  id             text primary key default 'default',
  updated_at     timestamptz not null default now(),
  legal_name     text,
  reg_number     text,
  vat_number     text,
  bank_details   text,
  default_terms  text,
  default_tax_rate numeric(6, 3) not null default 0,
  default_currency text not null default 'GBP',
  signature_name text,
  signature_role text
);

insert into public.quote_settings (id) values ('default')
    on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

alter table public.quotations enable row level security;
alter table public.quote_settings enable row level security;

-- Staff only, in both directions. Nothing here is ever public: a customer
-- receives their quotation as mail, not by reading this table.
drop policy if exists "admins read quotations" on public.quotations;
create policy "admins read quotations"
  on public.quotations for select to authenticated using (public.is_admin());

drop policy if exists "admins write quotations" on public.quotations;
create policy "admins write quotations"
  on public.quotations for insert to authenticated with check (public.is_admin());

drop policy if exists "admins update quotations" on public.quotations;
create policy "admins update quotations"
  on public.quotations for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admins delete quotations" on public.quotations;
create policy "admins delete quotations"
  on public.quotations for delete to authenticated using (public.is_admin());

drop policy if exists "admins read quote settings" on public.quote_settings;
create policy "admins read quote settings"
  on public.quote_settings for select to authenticated using (public.is_admin());

drop policy if exists "admins update quote settings" on public.quote_settings;
create policy "admins update quote settings"
  on public.quote_settings for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ---------------------------------------------------------------------------
-- Housekeeping
-- ---------------------------------------------------------------------------

create or replace function public.touch_quotation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists quotations_touch on public.quotations;
create trigger quotations_touch
  before update on public.quotations
  for each row execute function public.touch_quotation();

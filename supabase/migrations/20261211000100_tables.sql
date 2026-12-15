-- =====================================================================
-- MKM FINANCE MVP 1.0 — 1/3 : tables, index, données initiales
-- Montants en NUMERIC (jamais FLOAT). Aucun solde interne : on suit des demandes.
-- =====================================================================

create table public.profiles (
  id             uuid primary key references auth.users(id) on delete cascade,
  full_name      text,
  email          text,
  phone          text,
  role           text not null default 'client' check (role in ('super_admin', 'admin', 'client')),
  account_status text not null default 'active' check (account_status in ('active', 'suspended')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table public.crypto_networks (
  id                     uuid primary key default gen_random_uuid(),
  asset_code             text not null,
  network_name           text not null,
  chain_id               text,
  contract_address       text,
  decimals               int  not null default 8,
  confirmations_required int  not null default 1 check (confirmations_required >= 0),
  address_pattern        text,                     -- regex de validation d'adresse
  is_testnet             boolean not null default true,
  is_active              boolean not null default true,
  unique (asset_code, network_name)
);

create table public.services (
  id                   uuid primary key default gen_random_uuid(),
  name                 text not null,
  slug                 text not null unique,
  category             text not null check (category in ('wallet', 'broker', 'bank', 'crypto', 'other')),
  description          text,
  supported_operations text[] not null default '{}'
    check (supported_operations <@ array['deposit', 'recharge', 'transfer', 'withdrawal', 'conversion']::text[]),
  supported_currencies text[] not null default '{}',
  processing_mode      text not null default 'manual' check (processing_mode in ('api', 'manual', 'hybrid')),
  crypto_network_id    uuid references public.crypto_networks(id),
  is_active            boolean not null default true,
  min_amount           numeric(20,2) check (min_amount >= 0),   -- en USD équivalent (null = minimum global)
  max_amount           numeric(20,2) check (max_amount > 0),    -- en USD équivalent (null = pas de maximum)
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table public.payment_methods (
  id           uuid primary key default gen_random_uuid(),
  service_id   uuid not null references public.services(id),
  method_name  text not null,
  currency     text not null,
  instructions text,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now()
);

create table public.transactions (
  id                       uuid primary key default gen_random_uuid(),
  reference                text not null unique,
  user_id                  uuid not null references public.profiles(id),
  service_id               uuid not null references public.services(id),
  payment_method_id        uuid references public.payment_methods(id),
  transaction_type         text not null check (transaction_type in ('deposit', 'recharge', 'transfer', 'withdrawal', 'conversion')),
  amount                   numeric(28,8) not null check (amount > 0),
  currency                 text not null,
  target_currency          text,                                  -- conversion uniquement
  exchange_rate            numeric(28,8),                         -- HTG pour 1 unité de "currency"
  exchange_rate_at         timestamptz,                           -- horodatage du taux utilisé
  fee_amount               numeric(28,8) not null default 0,      -- frais MKM
  external_fee_amount      numeric(28,8) not null default 0,      -- frais réseau / prestataire connus
  external_fee_absorbed    boolean not null default false,        -- coût externe supporté par MKM
  fee_exempt               boolean not null default false,        -- exemption Super Admin
  net_amount               numeric(28,8) not null,
  recipient_identifier     text,
  recipient_name           text,
  blockchain_network       text,
  blockchain_address       text,
  client_reference         text,
  status                   text not null default 'PENDING' check (status in
    ('PENDING', 'UNDER_REVIEW', 'PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED', 'CANCELLED', 'EXPIRED')),
  processing_mode          text not null,
  description              text,
  rejection_reason         text,
  provider_reference       text,
  idempotency_key          uuid not null,
  deadline_at              timestamptz not null,
  processing_started_at    timestamptz,
  completed_at             timestamptz,
  near_deadline_alerted_at timestamptz,
  overdue_alerted_at       timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (user_id, idempotency_key)                               -- anti double soumission
);

create table public.transaction_proofs (
  id             uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references public.transactions(id),
  uploaded_by    uuid not null references public.profiles(id),
  storage_path   text not null unique,
  file_type      text,
  kind           text not null default 'payment' check (kind in ('payment', 'confirmation')),
  created_at     timestamptz not null default now()
);

create table public.fee_settings (
  id               uuid primary key default gen_random_uuid(),
  service_id       uuid references public.services(id),           -- null = tous les services
  transaction_type text check (transaction_type in ('deposit', 'recharge', 'transfer', 'withdrawal', 'conversion')), -- null = tous
  percentage_fee   numeric(6,3)  not null default 0 check (percentage_fee between 0 and 100),
  fixed_fee        numeric(20,8) not null default 0 check (fixed_fee >= 0),
  external_fee     numeric(20,8) not null default 0 check (external_fee >= 0),
  currency         text not null default 'USD',                   -- devise de fixed_fee et external_fee
  is_active        boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table public.transaction_logs (
  id             uuid primary key default gen_random_uuid(),
  transaction_id uuid references public.transactions(id),        -- null = action de configuration
  actor_id       uuid references public.profiles(id),            -- null = système / fournisseur
  action         text not null,
  old_status     text,
  new_status     text,
  description    text,
  metadata       jsonb not null default '{}',
  created_at     timestamptz not null default now()
);

create table public.provider_events (
  id                 uuid primary key default gen_random_uuid(),
  provider           text not null,
  provider_event_id  text not null,
  event_type         text not null,
  transaction_id     uuid references public.transactions(id),
  signature_verified boolean not null default false,
  processing_status  text not null default 'received' check (processing_status in ('received', 'processed', 'ignored', 'error')),
  payload_reference  text,
  payload            jsonb,
  error              text,
  received_at        timestamptz not null default now(),
  processed_at       timestamptz,
  unique (provider, provider_event_id)                            -- un webhook n'est traité qu'une fois
);

create table public.admin_settings (
  id            uuid primary key default gen_random_uuid(),
  setting_key   text not null unique,
  setting_value jsonb not null,
  updated_by    uuid references public.profiles(id),
  updated_at    timestamptz not null default now()
);

create index transactions_user_idx       on public.transactions(user_id);
create index transactions_status_idx     on public.transactions(status);
create index transactions_service_idx    on public.transactions(service_id);
create index transactions_created_idx    on public.transactions(created_at desc);
create index transaction_logs_tx_idx     on public.transaction_logs(transaction_id, created_at);
create index transaction_proofs_tx_idx   on public.transaction_proofs(transaction_id);
create index payment_methods_service_idx on public.payment_methods(service_id);

-- ---------------------------------------------------------------------
-- Données initiales (modifiables dans le panneau Admin)
-- ---------------------------------------------------------------------
insert into public.admin_settings (setting_key, setting_value) values
  ('min_amount_usd', '10'),
  ('deadline_hours', '12'),
  ('alert_before_minutes', '120'),
  ('super_admin_absorbs_external_fees', 'false'),
  -- TAUX D'EXEMPLE À METTRE À JOUR : HTG pour 1 unité
  ('exchange_rates', '{"HTG":1,"USD":131,"EUR":152,"USDT":131,"USDC":131,"BTC":12000000,"ETH":420000}');

-- Réseaux crypto : TESTNETS uniquement. Contrats à renseigner depuis les sources officielles.
insert into public.crypto_networks (asset_code, network_name, chain_id, decimals, confirmations_required, address_pattern, is_testnet) values
  ('BTC',  'Bitcoin Testnet',  null,       8,  3,  '^(tb1[a-z0-9]{20,80}|[mn2][a-km-zA-HJ-NP-Z1-9]{25,39})$', true),
  ('ETH',  'Ethereum Sepolia', '11155111', 18, 12, '^0x[a-fA-F0-9]{40}$', true),
  ('USDT', 'TRC20 (Tron Nile)', null,      6,  20, '^T[1-9A-HJ-NP-Za-km-z]{33}$', true),
  ('USDT', 'ERC20 (Sepolia)',  '11155111', 6,  12, '^0x[a-fA-F0-9]{40}$', true),
  ('USDC', 'ERC20 (Sepolia)',  '11155111', 6,  12, '^0x[a-fA-F0-9]{40}$', true);

insert into public.services (name, slug, category, description, supported_operations, supported_currencies, crypto_network_id) values
  ('Wise',   'wise',   'wallet', 'Compte et carte Wise', '{deposit,recharge,withdrawal,transfer}', '{USD,EUR}', null),
  ('Meru',   'meru',   'wallet', 'Compte Meru',          '{deposit,recharge,withdrawal}',          '{USD}',     null),
  ('Broker', 'broker', 'broker', 'Compte de broker compatible', '{recharge,withdrawal}',          '{USD}',     null),
  ('Banque', 'banque', 'bank',   'Virement bancaire',    '{deposit,withdrawal,transfer}',          '{HTG,USD}', null),
  ('Bitcoin',    'bitcoin',    'crypto', 'BTC (testnet)', '{deposit,withdrawal}', '{BTC}',
     (select id from public.crypto_networks where asset_code = 'BTC')),
  ('Ethereum',   'ethereum',   'crypto', 'ETH (Sepolia)', '{deposit,withdrawal}', '{ETH}',
     (select id from public.crypto_networks where asset_code = 'ETH')),
  ('USDT TRC20', 'usdt-trc20', 'crypto', 'USDT sur Tron (testnet)', '{deposit,withdrawal}', '{USDT}',
     (select id from public.crypto_networks where asset_code = 'USDT' and network_name like 'TRC20%')),
  ('USDT ERC20', 'usdt-erc20', 'crypto', 'USDT sur Ethereum (testnet)', '{deposit,withdrawal}', '{USDT}',
     (select id from public.crypto_networks where asset_code = 'USDT' and network_name like 'ERC20%')),
  ('USDC',       'usdc',       'crypto', 'USDC sur Ethereum (testnet)', '{deposit,withdrawal}', '{USDC}',
     (select id from public.crypto_networks where asset_code = 'USDC'));

-- Règle de frais globale par défaut : 2 % (modifiable)
insert into public.fee_settings (percentage_fee, fixed_fee, external_fee, currency) values (2, 0, 0, 'USD');

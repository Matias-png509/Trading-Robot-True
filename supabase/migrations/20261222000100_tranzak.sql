-- =====================================================================
-- MKM FINANCE — 5 : dépôts via Tranzak (MonCash / NatCash)
-- Tranzak est un service d'encaissement : le client paie MKM via MonCash ou NatCash.
-- Le paiement est créé par l'Edge Function execute-transaction (clé API côté serveur) ;
-- il n'est confirmé QUE par un webhook signé ou une vérification API, jamais par la redirection.
-- =====================================================================

-- Lien de paiement Tranzak renvoyé à la création (le client y est redirigé)
alter table public.transactions
  add column if not exists payment_url text check (payment_url is null or payment_url like 'https://%');

-- Service et moyens de paiement (Tranzak n'accepte que HTG et USD ; MonCash/NatCash facturent en HTG)
insert into public.services (name, slug, category, description, supported_operations, supported_currencies, processing_mode)
values ('MonCash / NatCash', 'tranzak', 'wallet', 'Dépôt par MonCash ou NatCash (via Tranzak)', '{deposit}', '{HTG,USD}', 'hybrid')
on conflict (slug) do nothing;

insert into public.payment_methods (service_id, method_name, currency, instructions)
select s.id, m.name, m.cur, m.txt
  from public.services s,
       (values ('MonCash', 'HTG', 'Vous serez redirigé vers MonCash pour payer. Le dépôt est confirmé automatiquement après le paiement.'),
               ('NatCash', 'HTG', 'Vous serez redirigé vers NatCash pour payer. Le dépôt est confirmé automatiquement après le paiement.'),
               ('MonCash', 'USD', 'Montant converti en gourdes au taux Tranzak, puis paiement sur MonCash.'),
               ('NatCash', 'USD', 'Montant converti en gourdes au taux Tranzak, puis paiement sur NatCash.')) as m(name, cur, txt)
 where s.slug = 'tranzak'
   and not exists (select 1 from public.payment_methods p where p.service_id = s.id and p.method_name = m.name and p.currency = m.cur);

-- record_auto_result : ajout du lien de paiement (même logique qu'avant, un paramètre de plus)
drop function if exists public.record_auto_result(uuid, text, text, text, text, text);
create or replace function public.record_auto_result(
  p_id uuid, p_outcome text, p_provider text,
  p_provider_reference text default null, p_status text default null, p_error text default null,
  p_payment_url text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare t transactions;
begin
  if p_outcome not in ('submitted', 'not_configured', 'skipped', 'error') then raise exception 'Résultat invalide'; end if;
  if p_payment_url is not null and p_payment_url not like 'https://%' then raise exception 'Lien de paiement invalide'; end if;
  select * into t from transactions where id = p_id for update;
  if not found then raise exception 'Transaction introuvable'; end if;

  update transactions
     set auto_status = p_outcome, auto_error = nullif(trim(p_error), ''),
         payment_url = coalesce(p_payment_url, payment_url)
   where id = p_id;

  if p_outcome = 'submitted' then
    if nullif(trim(p_provider_reference), '') is null then raise exception 'Référence fournisseur obligatoire'; end if;
    if t.status = 'PENDING' then
      perform _transition(t, 'PROCESSING', null, 'auto.submitted', 'Exécutée automatiquement via ' || p_provider,
                          p_provider_reference, jsonb_build_object('provider', p_provider));
      select * into t from transactions where id = p_id;
    end if;
    -- Confirmation immédiate seulement si le fournisseur l'a déclarée (sinon elle arrivera par webhook)
    if p_status = 'COMPLETED' and t.status = 'PROCESSING' then
      perform _transition(t, 'COMPLETED', null, 'auto.completed', 'Confirmée par ' || p_provider,
                          p_provider_reference, jsonb_build_object('provider', p_provider));
    end if;
  else
    insert into transaction_logs (transaction_id, action, old_status, new_status, description, metadata)
    values (p_id, 'auto.' || p_outcome, t.status, t.status,
            case p_outcome
              when 'not_configured' then 'API ' || p_provider || ' non configurée : traitement manuel'
              when 'skipped' then coalesce(nullif(trim(p_error), ''), 'Aucune exécution automatique pour ce type d''opération')
              else 'Échec de l''exécution automatique : traitement manuel' end,
            jsonb_strip_nulls(jsonb_build_object('provider', p_provider, 'erreur', nullif(trim(p_error), ''))));
  end if;
end $$;

revoke execute on function public.record_auto_result(uuid, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_auto_result(uuid, text, text, text, text, text, text) to service_role;

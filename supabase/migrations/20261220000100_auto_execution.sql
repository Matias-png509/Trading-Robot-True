-- =====================================================================
-- MKM FINANCE — 4 : exécution automatique des opérations
-- Dès sa création, une opération est envoyée à l'API du fournisseur (Edge Function
-- execute-transaction). Si l'API n'est pas encore configurée ou échoue, l'opération
-- reste en attente et bascule en traitement manuel : rien n'est jamais simulé.
-- =====================================================================

alter table public.transactions
  add column if not exists auto_status text
    check (auto_status in ('processing', 'submitted', 'not_configured', 'skipped', 'error')),
  add column if not exists auto_attempts int not null default 0,
  add column if not exists auto_last_attempt_at timestamptz,
  add column if not exists auto_error text;

insert into public.admin_settings (setting_key, setting_value)
values ('auto_execution_enabled', 'true')
on conflict (setting_key) do nothing;

-- Tous les services tentent l'API puis basculent en manuel si elle n'est pas disponible
update public.services set processing_mode = 'hybrid' where processing_mode = 'manual';

-- ---------- Verrou d'exécution : une seule tentative à la fois, jamais deux paiements ----------
-- Renvoie la transaction à exécuter, ou null s'il ne faut rien faire.
-- Une tentative bloquée (plantage) peut être reprise après 10 minutes ; les adaptateurs
-- transmettent l'id de la transaction comme clé d'idempotence au fournisseur, pour qu'une
-- reprise ne crée jamais un second paiement.
create or replace function public.claim_auto_execution(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t transactions;
begin
  select * into t from transactions where id = p_id for update;
  if not found then raise exception 'Transaction introuvable'; end if;
  if not coalesce((setting('auto_execution_enabled'))::boolean, true) then return null; end if;
  if t.status <> 'PENDING' or t.processing_mode = 'manual' then return null; end if;
  if t.auto_status = 'submitted' then return null; end if;
  if t.auto_status = 'processing' and t.auto_last_attempt_at > now() - interval '10 minutes' then return null; end if;

  update transactions
     set auto_status = 'processing', auto_attempts = auto_attempts + 1,
         auto_last_attempt_at = now(), auto_error = null
   where id = p_id
  returning * into t;

  insert into transaction_logs (transaction_id, action, old_status, new_status, description, metadata)
  values (p_id, 'auto.start', t.status, t.status, 'Exécution automatique lancée',
          jsonb_build_object('tentative', t.auto_attempts));
  return to_jsonb(t);
end $$;

-- ---------- Résultat renvoyé par l'adaptateur du fournisseur ----------
create or replace function public.record_auto_result(
  p_id uuid, p_outcome text, p_provider text,
  p_provider_reference text default null, p_status text default null, p_error text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare t transactions;
begin
  if p_outcome not in ('submitted', 'not_configured', 'skipped', 'error') then raise exception 'Résultat invalide'; end if;
  select * into t from transactions where id = p_id for update;
  if not found then raise exception 'Transaction introuvable'; end if;

  update transactions set auto_status = p_outcome, auto_error = nullif(trim(p_error), '') where id = p_id;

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

-- Réservées à l'Edge Function (clé service_role) : jamais appelables depuis le navigateur
revoke execute on function public.claim_auto_execution(uuid) from public, anon, authenticated;
revoke execute on function public.record_auto_result(uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.claim_auto_execution(uuid) to service_role;
grant execute on function public.record_auto_result(uuid, text, text, text, text, text) to service_role;

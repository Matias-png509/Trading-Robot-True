-- MKM FINANCE — aucune opération ne reste en traitement manuel.
-- Si l'exécution automatique échoue, ou si un paiement n'est pas fait dans les 30 minutes,
-- l'opération passe en ÉCHEC avec un message clair : le client doit la recommencer.
-- Un paiement réellement confirmé par le fournisseur (webhook signé + vérification API)
-- après un échec réactive l'opération : un montant reçu n'est jamais perdu.

-- 1. Transitions : ÉCHEC possible dès l'attente ; ÉCHEC → TERMINÉE uniquement sur confirmation fournisseur
create or replace function public._transition(
  p_tx transactions, p_new text, p_actor uuid, p_action text, p_note text, p_provider_ref text, p_meta jsonb
) returns void
language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
  v_ok := case p_tx.status
    when 'PENDING'      then p_new in ('UNDER_REVIEW', 'PROCESSING', 'REJECTED', 'CANCELLED', 'EXPIRED', 'FAILED')
    when 'UNDER_REVIEW' then p_new in ('PROCESSING', 'REJECTED', 'EXPIRED', 'FAILED')
    when 'PROCESSING'   then p_new in ('COMPLETED', 'FAILED')
    when 'FAILED'       then p_new = 'COMPLETED' and p_action = 'provider.status'
    else false end;
  if not v_ok then raise exception 'Transition interdite : % → %', p_tx.status, p_new; end if;

  if p_new in ('REJECTED', 'FAILED', 'EXPIRED') and coalesce(trim(p_note), '') = '' then
    raise exception 'Motif obligatoire';
  end if;
  -- COMPLETED exige une trace justificative vérifiable
  if p_new = 'COMPLETED'
     and coalesce(nullif(trim(p_provider_ref), ''), p_tx.provider_reference) is null
     and not exists (select 1 from transaction_proofs where transaction_id = p_tx.id and kind = 'confirmation') then
    raise exception 'Impossible de terminer sans référence externe ou preuve de confirmation';
  end if;

  update transactions set
    status                = p_new,
    rejection_reason      = case when p_new in ('REJECTED', 'FAILED', 'EXPIRED') then p_note
                                 when p_new = 'COMPLETED' then null else rejection_reason end,
    provider_reference    = coalesce(nullif(trim(p_provider_ref), ''), provider_reference),
    processing_started_at = case when p_new = 'PROCESSING' then now() else processing_started_at end,
    completed_at          = case when p_new in ('COMPLETED', 'REJECTED', 'FAILED', 'CANCELLED', 'EXPIRED') then now() else completed_at end
  where id = p_tx.id;

  insert into transaction_logs (transaction_id, actor_id, action, old_status, new_status, description, metadata)
  values (p_tx.id, p_actor, p_action, p_tx.status, p_new, nullif(trim(p_note), ''),
          coalesce(p_meta, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('provider_reference', nullif(trim(p_provider_ref), ''))));
end $$;

-- 2. Résultat de l'exécution automatique : tout ce qui n'est pas « envoyé » devient un ÉCHEC clair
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
  elsif t.status in ('PENDING', 'UNDER_REVIEW', 'PROCESSING') then
    -- Message destiné au client ; le détail technique reste dans auto_error et le journal (Admin)
    perform _transition(t, 'FAILED', null, 'auto.failed',
      case when p_outcome = 'error'
           then 'L''opération n''a pas pu être lancée auprès de ' || p_provider || '. Aucun montant n''a été débité. Veuillez recommencer l''opération.'
           else 'Ce service n''est pas disponible pour le moment. Aucun montant n''a été débité. Veuillez recommencer avec un autre service ou plus tard.' end,
      null, jsonb_strip_nulls(jsonb_build_object('provider', p_provider, 'resultat', p_outcome, 'erreur', nullif(trim(p_error), ''))));
  end if;
end $$;

revoke execute on function public.record_auto_result(uuid, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_auto_result(uuid, text, text, text, text, text, text) to service_role;

-- 3. Expiration automatique (toutes les 5 minutes)
create or replace function public.expire_unpaid_transactions() returns int
language plpgsql security definer set search_path = public as $$
declare
  v_count int := 0;
  r transactions;
begin
  for r in
    select * from transactions
     where (status = 'PROCESSING' and payment_url is not null and processing_started_at < now() - interval '30 minutes')
        or (status in ('PENDING', 'UNDER_REVIEW') and created_at < now() - interval '30 minutes')
     for update skip locked
  loop
    begin
      perform _transition(r, 'FAILED', null, 'auto.expired',
        case when r.status = 'PROCESSING'
             then 'Paiement non reçu dans les 30 minutes. Aucun montant n''a été débité. Veuillez recommencer l''opération.'
             else 'L''opération n''a pas pu être exécutée automatiquement. Aucun montant n''a été débité. Veuillez recommencer l''opération.' end,
        null, '{}'::jsonb);
      v_count := v_count + 1;
    exception when others then
      raise warning 'expire_unpaid_transactions % : %', r.reference, sqlerrm;
    end;
  end loop;
  return v_count;
end $$;

revoke execute on function public.expire_unpaid_transactions() from public, anon, authenticated;

do $$
begin
  perform cron.unschedule('mkm-expire-unpaid') where exists (select 1 from cron.job where jobname = 'mkm-expire-unpaid');
  perform cron.schedule('mkm-expire-unpaid', '*/5 * * * *', 'select public.expire_unpaid_transactions()');
end $$;

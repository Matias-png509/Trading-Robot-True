-- MKM FINANCE — expiration à 30 minutes : critère « paiement MonCash/NatCash (Tranzak) en cours »
-- au lieu de « lien de paiement présent ». En mode Test, le lien MonCash simulé par Tranzak n'est pas
-- enregistré (il ne mène nulle part) : l'opération doit malgré tout expirer si elle n'est pas confirmée.
create or replace function public.expire_unpaid_transactions() returns int
language plpgsql security definer set search_path = public as $$
declare
  v_count int := 0;
  r transactions;
begin
  for r in
    select t.* from transactions t
     where (t.status = 'PROCESSING' and t.processing_started_at < now() - interval '30 minutes'
            and (t.payment_url is not null
                 or exists (select 1 from services s where s.id = t.service_id and s.slug = 'tranzak')))
        or (t.status in ('PENDING', 'UNDER_REVIEW') and t.created_at < now() - interval '30 minutes')
     for update of t skip locked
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

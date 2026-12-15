-- =====================================================================
-- MKM FINANCE MVP 1.0 — 3/3 : sécurité (RLS, droits, stockage, temps réel, cron)
-- Principe : le navigateur LIT ce qui le concerne ; il n'ÉCRIT jamais
-- directement une transaction. Les écritures passent par les fonctions.
-- =====================================================================

alter table public.profiles           enable row level security;
alter table public.crypto_networks    enable row level security;
alter table public.services           enable row level security;
alter table public.payment_methods    enable row level security;
alter table public.transactions       enable row level security;
alter table public.transaction_proofs enable row level security;
alter table public.fee_settings       enable row level security;
alter table public.transaction_logs   enable row level security;
alter table public.provider_events    enable row level security;
alter table public.admin_settings     enable row level security;

-- Aucun accès anonyme aux données ; aucune suppression depuis le site
revoke all on all tables in schema public from anon;
revoke delete, truncate on all tables in schema public from authenticated;

-- ---------- profiles : chacun voit le sien ; modifie seulement nom et téléphone ----------
create policy profiles_select on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_staff());
create policy profiles_update_self on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
revoke insert, update on public.profiles from authenticated;
grant update (full_name, phone) on public.profiles to authenticated;   -- jamais role / account_status

-- ---------- transactions, preuves, journaux : lecture seule ----------
revoke insert, update on public.transactions, public.transaction_proofs, public.transaction_logs, public.provider_events
  from authenticated;

create policy transactions_select on public.transactions for select to authenticated
  using (user_id = auth.uid() or public.is_staff());

create policy proofs_select on public.transaction_proofs for select to authenticated
  using (public.is_staff() or exists (select 1 from public.transactions t
                                      where t.id = transaction_id and t.user_id = auth.uid()));

create policy logs_select on public.transaction_logs for select to authenticated
  using (public.is_staff() or exists (select 1 from public.transactions t
                                      where t.id = transaction_id and t.user_id = auth.uid()));

create policy provider_events_select on public.provider_events for select to authenticated
  using (public.is_staff());

-- ---------- Configuration : lecture selon besoin, écriture Super Admin ----------
create policy services_select on public.services for select to authenticated using (is_active or public.is_staff());
create policy services_insert on public.services for insert to authenticated with check (public.is_super_admin());
create policy services_update on public.services for update to authenticated using (public.is_super_admin()) with check (public.is_super_admin());

create policy methods_select on public.payment_methods for select to authenticated using (is_active or public.is_staff());
create policy methods_insert on public.payment_methods for insert to authenticated with check (public.is_super_admin());
create policy methods_update on public.payment_methods for update to authenticated using (public.is_super_admin()) with check (public.is_super_admin());

create policy networks_select on public.crypto_networks for select to authenticated using (is_active or public.is_staff());
create policy networks_insert on public.crypto_networks for insert to authenticated with check (public.is_super_admin());
create policy networks_update on public.crypto_networks for update to authenticated using (public.is_super_admin()) with check (public.is_super_admin());

create policy fees_select on public.fee_settings for select to authenticated using (public.is_staff());
create policy fees_insert on public.fee_settings for insert to authenticated with check (public.is_super_admin());
create policy fees_update on public.fee_settings for update to authenticated using (public.is_super_admin()) with check (public.is_super_admin());

-- Paramètres non secrets (minimum, délai, taux). Ne JAMAIS y stocker de secret.
create policy settings_select on public.admin_settings for select to authenticated using (true);
create policy settings_insert on public.admin_settings for insert to authenticated with check (public.is_super_admin());
create policy settings_update on public.admin_settings for update to authenticated using (public.is_super_admin()) with check (public.is_super_admin());

-- ---------- Droits d'exécution des fonctions ----------
revoke execute on all functions in schema public from public, anon;
revoke execute on function
  public.setting, public.htg_rate, public._transition, public.record_provider_event,
  public.check_transaction_deadlines, public.promote_super_admin, public.handle_new_user,
  public.audit_config_change, public.set_updated_at
  from authenticated;
grant execute on function public.record_provider_event to service_role;
grant execute on function
  public.is_staff, public.is_super_admin, public.currency_decimals, public.calculate_fees,
  public.create_transaction, public.cancel_transaction, public.add_transaction_proof,
  public.admin_update_transaction, public.admin_set_user
  to authenticated;

-- ---------- Stockage privé des preuves ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('proofs', 'proofs', false, 10485760, array['image/png', 'image/jpeg', 'image/webp', 'application/pdf'])
on conflict (id) do nothing;

-- Envoi : uniquement dans son propre dossier <uid>/...
create policy mkm_proofs_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'proofs' and (storage.foldername(name))[1] = auth.uid()::text);

-- Lecture : ses fichiers, les preuves de ses transactions, ou Admin (URL signées temporaires)
create policy mkm_proofs_select on storage.objects for select to authenticated
  using (bucket_id = 'proofs' and (
    (storage.foldername(name))[1] = auth.uid()::text
    or public.is_staff()
    or exists (select 1 from public.transaction_proofs p
               join public.transactions t on t.id = p.transaction_id
               where p.storage_path = storage.objects.name and t.user_id = auth.uid())));

-- ---------- Temps réel (respecte les règles RLS) ----------
do $$ begin
  alter publication supabase_realtime add table public.transactions;
exception when others then raise notice 'Realtime : %', sqlerrm;
end $$;

-- ---------- Vérification des échéances toutes les 10 minutes ----------
do $$ begin
  create extension if not exists pg_cron;
  perform cron.schedule('mkm-check-deadlines', '*/10 * * * *', 'select public.check_transaction_deadlines()');
exception when others then
  raise notice 'pg_cron indisponible (%). Activez-le dans Database > Extensions puis relancez ce bloc.', sqlerrm;
end $$;

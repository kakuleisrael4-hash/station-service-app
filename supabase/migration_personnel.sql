-- =====================================================================
--  PERSONNEL : fiches, avances sur salaire, manquants, pièces d'identité
--  À exécuter UNE fois dans Supabase > SQL Editor. Ré-exécutable sans risque.
--  Ne supprime et ne modifie AUCUNE donnée existante.
--  * Tous les travailleurs (policier, nettoyage, caissier…), pas seulement
--    les pompistes.
--  * Une avance accordée sort de la caisse et sera retenue sur le salaire.
--  * Photos, pièces d'identité et date de naissance : administrateur SEUL.
-- =====================================================================
begin;

-- 1) La fiche existante sert à tout le personnel.
alter table public.pompiste_profiles
  add column if not exists poste text not null default 'Pompiste',
  add column if not exists cumul_avances_fc numeric(14,2) not null default 0,
  add column if not exists cumul_avances_usd numeric(14,2) not null default 0;

alter table public.salary_payments
  add column if not exists avance_retenue_fc numeric(16,2) not null default 0,
  add column if not exists avance_retenue_usd numeric(16,2) not null default 0,
  add column if not exists avance_reportee_fc numeric(16,2) not null default 0,
  add column if not exists avance_reportee_usd numeric(16,2) not null default 0;

-- 2) Informations personnelles, dans une table à part : l'auditeur et les
--    pompistes lisent des fiches, jamais ces informations.
create table if not exists public.staff_details (
  staff_id uuid primary key references public.pompiste_profiles (id) on delete cascade,
  birth_date date,
  birth_place text not null default '',
  sex text not null default '' check (sex in ('', 'M', 'F')),
  marital_status text not null default '',
  address text not null default '',
  id_type text not null default '',
  id_number text not null default '',
  hire_date date,
  emergency_name text not null default '',
  emergency_phone text not null default '',
  note text not null default '',
  photo_path text,
  id_front_path text,
  id_back_path text,
  doc_path text,
  updated_at timestamptz not null default now()
);
alter table public.staff_details enable row level security;
revoke all on public.staff_details from anon;
grant select, insert, update, delete on public.staff_details to authenticated, service_role;
drop policy if exists staff_details_admin on public.staff_details;
create policy staff_details_admin on public.staff_details for all
  using (public.is_admin()) with check (public.is_admin());

-- 3) Fichiers PRIVÉS (pas de lien public), administrateur seul, 10 Mo maximum.
insert into storage.buckets (id, name, public, file_size_limit)
  values ('personnel', 'personnel', false, 10485760)
  on conflict (id) do update set public = false;
drop policy if exists "personnel admin" on storage.objects;
create policy "personnel admin" on storage.objects for all
  using (bucket_id = 'personnel' and public.is_admin())
  with check (bucket_id = 'personnel' and public.is_admin());

-- 4) Opérations du personnel. « caisse » : effet sur la caisse (−1 sort,
--    0 aucun, 1 entre). Écriture uniquement par les fonctions ci-dessous.
create table if not exists public.staff_operations (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid references public.pompiste_profiles (id) on delete set null,
  staff_name text not null,
  kind text not null check (kind in ('avance', 'manquant', 'remb_avance', 'remb_manquant')),
  currency public.currency not null default 'FC',
  amount numeric(14,2) not null check (amount > 0),
  caisse smallint not null check (caisse in (-1, 0, 1)),
  date date not null default current_date,
  motif text not null default '',
  status text not null default 'accordee' check (status in ('en_attente', 'accordee', 'refusee')),
  created_by uuid references public.users (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists idx_staff_operations_staff on public.staff_operations (staff_id);
alter table public.staff_operations enable row level security;
revoke all on public.staff_operations from anon, authenticated;
grant select on public.staff_operations to authenticated;
grant all on public.staff_operations to service_role;
drop policy if exists staff_operations_read on public.staff_operations;
create policy staff_operations_read on public.staff_operations for select
  using (public.is_staff() or staff_id = public.my_pompiste_id());

-- 5) Effet d'une opération sur ce que doit l'employé (interne).
create or replace function public.staff_operation_effect(op public.staff_operations, p_undo boolean)
returns void language plpgsql security definer set search_path = public as $$
declare
  pp record; v numeric; v_solde numeric; v_montant text := trim_scale(op.amount) || ' ' || op.currency;
begin
  select * into pp from public.pompiste_profiles where id = op.staff_id for update;
  if not found then
    raise exception 'Cet employé n''existe plus : l''opération est conservée pour que la caisse reste exacte.';
  end if;
  v := case when op.kind in ('avance', 'manquant') then op.amount else -op.amount end;
  if p_undo then v := -v; end if;
  v_solde := v + case when op.kind in ('manquant', 'remb_manquant') then pp.cumul_manquants_mois
                      when op.currency = 'USD' then pp.cumul_avances_usd else pp.cumul_avances_fc end;
  if v_solde < 0 and p_undo then
    raise exception 'Suppression impossible : ce montant a déjà été retenu sur un salaire ou remboursé.';
  elsif v_solde < 0 then
    raise exception 'Le remboursement dépasse ce que doit % (% %).', pp.display_name, trim_scale(v_solde - v), op.currency;
  end if;
  if op.kind in ('manquant', 'remb_manquant') then
    update public.pompiste_profiles set cumul_manquants_mois = v_solde where id = pp.id;
  elsif op.currency = 'USD' then
    update public.pompiste_profiles set cumul_avances_usd = v_solde where id = pp.id;
  else
    update public.pompiste_profiles set cumul_avances_fc = v_solde where id = pp.id;
  end if;
  if pp.user_id is not null and not p_undo then
    insert into public.notifications (user_id, type, title, body, meta) values (pp.user_id,
      case when op.kind = 'manquant' then 'manquant' else 'info' end::notif_type,
      case op.kind when 'avance' then 'Avance sur salaire accordée' when 'manquant' then 'Manquant imputé' else 'Remboursement enregistré' end,
      case op.kind when 'avance' then 'Une avance de ' || v_montant || ' vous a été remise. Elle sera retenue sur votre salaire.'
                   when 'manquant' then 'Un manquant de ' || v_montant || ' a été enregistré. Il sera retenu sur votre salaire.'
                   else 'Votre remboursement de ' || v_montant || ' a été enregistré.' end
        || case when op.motif <> '' then ' Motif : ' || op.motif || '.' else '' end,
      jsonb_build_object('operation_id', op.id, 'amount', op.amount, 'currency', op.currency));
  end if;
end $$;
revoke execute on function public.staff_operation_effect(public.staff_operations, boolean) from public, anon, authenticated;

create or replace function public.add_staff_operation(
  p_staff_id uuid, p_kind text, p_currency text, p_amount numeric, p_date date, p_motif text,
  p_pending boolean, p_from_cash boolean
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_name text; op public.staff_operations;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select display_name into v_name from public.pompiste_profiles where id = p_staff_id;
  if not found then raise exception 'Employé introuvable.'; end if;
  if coalesce(round(p_amount, 2), 0) <= 0 then raise exception 'Indiquez un montant supérieur à 0.'; end if;
  if p_kind in ('manquant', 'remb_manquant') and p_currency <> 'FC' then
    raise exception 'Un manquant s''enregistre en FC.';
  end if;
  insert into public.staff_operations (staff_id, staff_name, kind, currency, amount, caisse, date, motif, status)
    values (p_staff_id, v_name, p_kind, p_currency::public.currency, round(p_amount, 2),
            case when p_kind = 'avance' then -1
                 when p_kind = 'manquant' then case when coalesce(p_from_cash, false) then -1 else 0 end
                 else 1 end,
            coalesce(p_date, current_date), trim(coalesce(p_motif, '')),
            case when p_kind = 'avance' and coalesce(p_pending, false) then 'en_attente' else 'accordee' end)
    returning * into op;
  if op.status = 'accordee' then perform public.staff_operation_effect(op, false); end if;
  return op.id;
end $$;

-- Réponse à une demande d'avance : l'argent sort de la caisse à cette date.
create or replace function public.decide_staff_operation(p_id uuid, p_accept boolean, p_date date)
returns void language plpgsql security definer set search_path = public as $$
declare op public.staff_operations;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  update public.staff_operations
    set status = case when p_accept then 'accordee' else 'refusee' end,
        date = case when p_accept then coalesce(p_date, current_date) else date end
    where id = p_id and status = 'en_attente' returning * into op;
  if not found then raise exception 'Cette demande a déjà été traitée.'; end if;
  if p_accept then
    perform public.staff_operation_effect(op, false);
  else
    insert into public.notifications (user_id, type, title, body, meta)
      select user_id, 'info', 'Demande d''avance refusée',
             'Votre demande d''avance de ' || trim_scale(op.amount) || ' ' || op.currency || ' n''a pas été accordée.',
             jsonb_build_object('operation_id', op.id)
      from public.pompiste_profiles where id = op.staff_id and user_id is not null;
  end if;
end $$;

create or replace function public.delete_staff_operation(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare op public.staff_operations;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  delete from public.staff_operations where id = p_id returning * into op;
  if not found then raise exception 'Opération introuvable.'; end if;
  if op.status = 'accordee' then perform public.staff_operation_effect(op, true); end if;
end $$;

-- 6) Paie : les avances sont retenues comme les manquants. Chaque devise est
--    retenue d'abord sur sa part de salaire, le surplus sur l'autre part au
--    taux du jour, et ce qui dépasse le salaire est reporté.
create or replace function public.pay_salary(
  p_pompiste_id uuid, p_mois text, p_date date, p_temps numeric, p_unite text, p_fc numeric, p_usd numeric
) returns void language plpgsql security definer set search_path = public as $$
declare
  pp record; v_taux numeric; x numeric;
  v_fc numeric := round(coalesce(p_fc, 0), 2);
  v_usd numeric := round(coalesce(p_usd, 0), 2);
  k_fc numeric; k_usd numeric;             -- retenu sur chaque part du salaire
  v_m numeric; v_af numeric; v_au numeric; -- manquant et avances restant dus
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into pp from public.pompiste_profiles where id = p_pompiste_id for update;
  if not found then raise exception 'Employé introuvable.'; end if;
  select coalesce(taux_journalier, 0) into v_taux from public.settings limit 1;
  v_taux := coalesce(v_taux, 0);

  -- Retenue réelle = salaire de base − montant versé. Le reste est reporté.
  k_fc := greatest(pp.base_salary - v_fc, 0);
  k_usd := greatest(pp.base_salary_usd - v_usd, 0);
  v_m := pp.cumul_manquants_mois; v_af := pp.cumul_avances_fc; v_au := pp.cumul_avances_usd;
  x := least(v_au, k_usd); v_au := v_au - x; k_usd := k_usd - x;
  x := least(v_m, k_fc);   v_m := v_m - x;   k_fc := k_fc - x;
  x := least(v_af, k_fc);  v_af := v_af - x; k_fc := k_fc - x;
  if v_taux > 0 then
    x := least(v_m, k_usd * v_taux);  v_m := v_m - x;   k_usd := k_usd - x / v_taux;
    x := least(v_af, k_usd * v_taux); v_af := v_af - x; k_usd := k_usd - x / v_taux;
    x := least(v_au, k_fc / v_taux);  v_au := v_au - x;
  end if;
  v_m := round(v_m, 2); v_af := round(v_af, 2); v_au := round(v_au, 2);
  -- Montant versé en USD : l'arrondi au centime ne crée pas de faux report.
  if v_usd > 0 and v_m <= v_taux * 0.01 then v_m := 0; end if;
  if v_usd > 0 and v_af <= v_taux * 0.01 then v_af := 0; end if;

  insert into public.salary_payments(pompiste_id, mois_concerne, date_paiement, temps_travail, temps_unite, montant_paye_fc, montant_paye_usd,
      manquant_reporte_fc, avance_retenue_fc, avance_retenue_usd, avance_reportee_fc, avance_reportee_usd, valide_par)
    values (p_pompiste_id, p_mois, coalesce(p_date, current_date), coalesce(p_temps, 0),
            coalesce(p_unite, 'jours'), v_fc, v_usd,
            v_m, pp.cumul_avances_fc - v_af, pp.cumul_avances_usd - v_au, v_af, v_au, auth.uid());
  update public.pompiste_profiles
    set cumul_manquants_mois = v_m, cumul_avances_fc = v_af, cumul_avances_usd = v_au where id = p_pompiste_id;
  if pp.user_id is not null then
    insert into public.notifications(user_id, type, title, body, meta)
    values (pp.user_id, 'info', '💰 Salaire versé',
      'Votre salaire pour le mois de ' || p_mois || ' a été versé le ' || coalesce(p_date, current_date)
        || '. Temps enregistré : ' || coalesce(p_temps, 0) || ' ' || coalesce(p_unite, 'jours') || '.'
        || case when v_m > 0 then ' Manquant reporté au mois suivant : ' || trim_scale(v_m) || ' FC.' else '' end
        || case when v_af > 0 then ' Avance reportée : ' || trim_scale(v_af) || ' FC.' else '' end
        || case when v_au > 0 then ' Avance reportée : ' || trim_scale(v_au) || ' USD.' else '' end,
      jsonb_build_object('fc', v_fc, 'usd', v_usd, 'mois', p_mois, 'reporte', v_m, 'avance_reportee_fc', v_af, 'avance_reportee_usd', v_au));
  end if;
  perform public.snapshot_capital();
end $$;

-- 7) Caisse et capital : avances versées et remboursements reçus.
create or replace function public.snapshot_capital() returns void language plpgsql set search_path = public as $$
declare v_taux numeric; v_fc numeric; v_usd numeric; v_caisse numeric; v_stock numeric; v_debts numeric; v_orders numeric;
        v_exch_fc numeric; v_exch_usd numeric; v_essence_buy numeric; v_gasoil_buy numeric;
begin
  select taux_journalier, essence_buy_price, gasoil_buy_price into v_taux, v_essence_buy, v_gasoil_buy from public.settings limit 1;
  v_taux := coalesce(v_taux, 0);
  v_essence_buy := coalesce(v_essence_buy, 0);
  v_gasoil_buy := coalesce(v_gasoil_buy, 0);
  -- Bureau de change : USD->FC retire des USD et ajoute des FC (et inversement).
  v_exch_fc := coalesce((select sum(amount_to) from public.currency_exchanges where direction='usd_to_fc'),0)
             - coalesce((select sum(amount) from public.currency_exchanges where direction='fc_to_usd'),0);
  v_exch_usd := coalesce((select sum(amount_to) from public.currency_exchanges where direction='fc_to_usd'),0)
              - coalesce((select sum(amount) from public.currency_exchanges where direction='usd_to_fc'),0);
  -- Caisse à double compartiment (FC + USD physiques)
  v_fc := coalesce((select sum(total_billetage_fc) from public.reports where status='valide' and closed),0)
        + coalesce((select sum(amount) from public.debt_payments where currency='FC'),0)
        + coalesce((select sum(amount) from public.cash_entries where currency='FC'),0)
        + coalesce((select sum(amount * caisse) from public.staff_operations where status='accordee' and currency='FC'),0)
        + v_exch_fc
        - coalesce((select sum(amount) from public.expenses where report_id is null),0)
        - coalesce((select sum(montant_paye_fc) from public.salary_payments),0)
        - coalesce((select sum(case when status in ('livre','partielle') then purchase_price else deposit end) from public.supplier_orders),0);
  v_usd := coalesce((select sum(total_usd) from public.reports where status='valide' and closed),0)
        + coalesce((select sum(amount) from public.debt_payments where currency='USD'),0)
        + coalesce((select sum(amount) from public.cash_entries where currency='USD'),0)
        + coalesce((select sum(amount * caisse) from public.staff_operations where status='accordee' and currency='USD'),0)
        + v_exch_usd
        - coalesce((select sum(amount_usd) from public.expenses where report_id is null),0)
        - coalesce((select sum(montant_paye_usd) from public.salary_payments),0);
  v_caisse := v_fc + v_usd * v_taux;
  -- Stock valorisé au prix d'ACHAT (pas le prix de vente).
  v_stock := coalesce((select sum(current_l * (case when fuel='gasoil' then v_gasoil_buy else v_essence_buy end)) from public.cisterns),0);
  -- Dettes recouvrables : gardées pour l'historique, EXCLUES de `capital`.
  v_debts := coalesce((select sum((total_amount - coalesce((select sum(amount) from public.debt_payments p where p.debt_id=d.id),0))
                       * (case when d.currency='USD' then v_taux else 1 end))
                       from public.debts d where d.status='en_attente'),0);
  -- Montants déjà payés sur les commandes non livrées.
  v_orders := coalesce((select sum(deposit) from public.supplier_orders where status='en_cours'),0);
  insert into public.capital_history(date,caisse,stock_value,debts,orders_value,capital)
    values (current_date,v_caisse,v_stock,v_debts,v_orders,v_caisse+v_stock+v_orders)
    on conflict (date) do update set caisse=excluded.caisse, stock_value=excluded.stock_value,
      debts=excluded.debts, orders_value=excluded.orders_value, capital=excluded.capital;
end $$;
drop trigger if exists trg_cap_staff on public.staff_operations;
create trigger trg_cap_staff after insert or update or delete on public.staff_operations
  for each statement execute function public.trg_snapshot_capital();

-- 8) Le bouton « Réinitialiser les données » vide aussi ces opérations
--    (les fiches et les documents du personnel sont conservés).
create or replace function public.reset_station_data() returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;

  -- `where true` : ce projet Supabase impose une clause WHERE sur tout
  -- DELETE/UPDATE, même dans une fonction.
  delete from public.reports where true;          -- cascade : relevés, dépenses et dettes des rapports
  delete from public.expenses where true;
  delete from public.debts where true;
  delete from public.supplier_orders where true;
  delete from public.cash_entries where true;
  delete from public.currency_exchanges where true;
  delete from public.daily_closings where true;
  delete from public.capital_history where true;
  delete from public.stock_logs where true;
  delete from public.fuel_movements where true;
  delete from public.announcements where true;
  delete from public.notifications where true;
  delete from public.salary_payments where true;
  delete from public.salary_history where true;
  delete from public.staff_operations where true;

  update public.cisterns set current_l = 0, updated_at = now() where true;
  update public.pompiste_profiles set cumul_manquants_mois = 0, cumul_avances_fc = 0, cumul_avances_usd = 0 where true;

  perform public.snapshot_capital();
end $$;

-- 9) Aucune de ces fonctions n'est appelable sans connexion.
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('add_staff_operation', 'decide_staff_operation', 'delete_staff_operation',
                        'pay_salary', 'snapshot_capital', 'reset_station_data')
  loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';

-- CONTRÔLE (lecture seule)
select 'Employés enregistrés' as controle, count(*) as nombre from public.pompiste_profiles
union all
select 'Dossier privé du personnel (doit être 1)', count(*) from storage.buckets where id = 'personnel' and not public
union all
select 'Tables du personnel protégées (doit être 2)', count(*) from pg_class
  where relnamespace = 'public'::regnamespace and relname in ('staff_details', 'staff_operations') and relrowsecurity;

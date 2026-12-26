-- =====================================================================
--  STATION KKC OIL — Migration : durcissement sécurité + capital exact
--  À exécuter UNE FOIS dans le SQL Editor. Idempotent, ne supprime aucune
--  donnée. Tout s'applique ou rien (transaction).
-- =====================================================================
begin;

-- 1) CRITIQUE — v_payroll contournait la RLS : noms et salaires lisibles
--    sans connexion. La vue applique désormais les droits de l'appelant.
alter view public.v_payroll set (security_invoker = on);

-- 2) CRITIQUE — tout nouvel inscrit devenait « viewer » (lecture de toutes les
--    finances). Nouveau défaut : « pompiste » sans fiche = aucune donnée.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.users (id, email, full_name, role)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)), 'pompiste')
  on conflict (id) do nothing;
  return new;
end $$;

-- 3) Un compte connecté mais inconnu de la station ne lit ni les
--    communiqués ni les réglages (prix d'achat).
drop policy if exists ann_read on public.announcements;
create policy ann_read on public.announcements for select
  using ((select public.is_staff()) or (select public.my_pompiste_id()) is not null);
drop policy if exists set_read on public.settings;
create policy set_read on public.settings for select
  using ((select public.is_staff()) or (select public.my_pompiste_id()) is not null);

-- 4) Le visiteur anonyme n'a besoin que du contenu de la vitrine : deuxième
--    barrière, indépendante de la RLS (vues et tables futures comprises).
revoke all on all tables in schema public from anon;
grant select on public.landing_page_content to anon;
alter default privileges in schema public revoke all on tables from anon;

-- 5) Prix de VENTE publics (la vitrine affichait des prix par défaut : la
--    table settings n'est pas lisible sans connexion, et doit le rester).
create or replace function public.public_prices() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('essence_price', essence_price, 'gasoil_price', gasoil_price)
  from public.settings limit 1
$$;
grant execute on function public.public_prices() to anon, authenticated;

-- 6) Fichiers : l'inventaire des buckets était public. Les liens directs
--    (getPublicUrl) continuent de fonctionner sans ces politiques.
drop policy if exists "landing public read" on storage.objects;
drop policy if exists "media public read" on storage.objects;

-- 7) Clôture journalière atomique : auparavant deux requêtes séparées, une
--    coupure entre les deux clôturait les rapports sans créer la clôture.
create or replace function public.close_day(p_report_ids uuid[]) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_ids uuid[]; v_id uuid;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select array_agg(id) into v_ids from (
    select id from public.reports
    where id = any(p_report_ids) and status = 'valide' and not closed
    order by id for update
  ) r;
  if v_ids is null then raise exception 'Ces rapports sont déjà clôturés.'; end if;
  insert into public.daily_closings (report_ids, report_count, total_super_l, total_gasoil_l,
                                     total_volume_l, total_encaisse, total_benefice, closed_by)
    select to_jsonb(v_ids), count(*), sum(essence_litrage), sum(gasoil_litrage),
           sum(essence_litrage + gasoil_litrage), sum(total_encaisse), sum(benefice), auth.uid()
    from public.reports where id = any(v_ids)
    returning id into v_id;
  update public.reports set closed = true where id = any(v_ids);
  return v_id;
end $$;

-- 8) Courbe du capital : la part USD des dépenses n'était jamais déduite
--    (currency vaut toujours 'FC' depuis les dépenses mixtes).
create or replace function public.snapshot_capital() returns void language plpgsql as $$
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
        + v_exch_fc
        - coalesce((select sum(amount) from public.expenses where report_id is null),0)
        - coalesce((select sum(montant_paye_fc) from public.salary_payments),0)
        - coalesce((select sum(case when status in ('livre','partielle') then purchase_price else deposit end) from public.supplier_orders),0);
  v_usd := coalesce((select sum(total_usd) from public.reports where status='valide' and closed),0)
        + coalesce((select sum(amount) from public.debt_payments where currency='USD'),0)
        + coalesce((select sum(amount) from public.cash_entries where currency='USD'),0)
        + v_exch_usd
        - coalesce((select sum(amount_usd) from public.expenses where report_id is null),0)
        - coalesce((select sum(montant_paye_usd) from public.salary_payments),0);
  v_caisse := v_fc + v_usd * v_taux;
  -- Stock valorisé au prix d'ACHAT (pas le prix de vente) : le Capital ne
  -- doit pas compter la marge non réalisée sur du carburant pas encore vendu.
  v_stock := coalesce((select sum(current_l * (case when fuel='gasoil' then v_gasoil_buy else v_essence_buy end)) from public.cisterns),0);
  -- Dettes recouvrables converties en FC (×taux si la dette est en USD) —
  -- calculées/stockées pour historique, mais EXCLUES de la somme `capital`.
  v_debts := coalesce((select sum((total_amount - coalesce((select sum(amount) from public.debt_payments p where p.debt_id=d.id),0))
                       * (case when d.currency='USD' then v_taux else 1 end))
                       from public.debts d where d.status='en_attente'),0);
  -- Acomptes versés (PAS le prix total) : tant que la commande n'est pas
  -- livrée, seul l'acompte a réellement quitté la caisse (cf. v_fc plus haut,
  -- décaissement = deposit pour les commandes en_cours). Compter le prix
  -- total ici gonflerait le Capital de la part non encore payée.
  v_orders := coalesce((select sum(deposit) from public.supplier_orders where status='en_cours'),0);
  insert into public.capital_history(date,caisse,stock_value,debts,orders_value,capital)
    values (current_date,v_caisse,v_stock,v_debts,v_orders,v_caisse+v_stock+v_orders)
    on conflict (date) do update set caisse=excluded.caisse, stock_value=excluded.stock_value,
      debts=excluded.debts, orders_value=excluded.orders_value, capital=excluded.capital;
end $$;

-- 9) Fonctions privilégiées : plus appelables sans connexion. Toutes les
--    fonctions de l'application ont un search_path fixe.
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, p.proconfig
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    if f.proconfig is null then
      execute format('alter function %s set search_path = public', f.sig);
    end if;
    if f.proname in ('close_day','delete_report','delete_closing','delete_order','deliver_order',
                     'quick_delivery','pay_salary','reset_station_data','snapshot_capital') then
      execute format('revoke execute on function %s from public, anon', f.sig);
      execute format('grant execute on function %s to authenticated, service_role', f.sig);
    end if;
  end loop;
end $$;

-- 10) Index sur les clés utilisées par les triggers et les suppressions.
create index if not exists idx_debts_report on public.debts (report_id);
create index if not exists idx_debt_payments_debt on public.debt_payments (debt_id);
create index if not exists idx_movements_ref on public.fuel_movements (ref_id);
create index if not exists idx_notifications_user on public.notifications (user_id, created_at desc);

select public.snapshot_capital();
commit;

-- À LIRE après exécution : la liste des comptes et de leurs rôles.
-- Tout « viewer » ou « admin » que vous ne reconnaissez pas est un intrus.
select u.email, u.role, a.created_at, a.last_sign_in_at
from public.users u join auth.users a on a.id = u.id
order by u.role, a.created_at;

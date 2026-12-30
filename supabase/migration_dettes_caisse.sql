-- =====================================================================
--  DETTES : argent prélevé dans la caisse (FC et/ou USD)
--  À exécuter UNE fois dans Supabase > SQL Editor. Ré-exécutable sans risque.
--  Ne supprime et ne modifie AUCUNE dette existante : elles restent des
--  dettes de carburant.
--  * L'argent prêté sort de la caisse, dans sa devise.
--  * Chaque remboursement y revient (comme pour les autres dettes).
-- =====================================================================
begin;

-- 1) Origine de la dette. Une dette de caisse n'a pas de carburant.
alter table public.debts
  add column if not exists nature text not null default 'carburant',
  add column if not exists motif text not null default '';
alter table public.debts alter column fuel drop not null;
alter table public.debts drop constraint if exists debts_nature_ok;
alter table public.debts add constraint debts_nature_ok check (
  case nature
    when 'carburant' then fuel is not null
    when 'caisse' then fuel is null and liters = 0 and report_id is null and total_amount > 0
    else false
  end);

-- 2) Caisse et capital : l'argent prêté est déduit.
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
        - coalesce((select sum(total_amount) from public.debts where nature='caisse' and currency='FC'),0)
        + coalesce((select sum(amount) from public.cash_entries where currency='FC'),0)
        + coalesce((select sum(amount * caisse) from public.staff_operations where status='accordee' and currency='FC'),0)
        + v_exch_fc
        - coalesce((select sum(amount) from public.expenses where report_id is null),0)
        - coalesce((select sum(montant_paye_fc) from public.salary_payments),0)
        - coalesce((select sum(case when status in ('livre','partielle') then purchase_price else deposit end) from public.supplier_orders),0);
  v_usd := coalesce((select sum(total_usd) from public.reports where status='valide' and closed),0)
        + coalesce((select sum(amount) from public.debt_payments where currency='USD'),0)
        - coalesce((select sum(total_amount) from public.debts where nature='caisse' and currency='USD'),0)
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

-- 3) La courbe du capital suit aussi l'ajout et la suppression d'une dette.
drop trigger if exists trg_cap_debts on public.debts;
create trigger trg_cap_debts after insert or update or delete on public.debts
  for each statement execute function public.trg_snapshot_capital();

commit;

notify pgrst, 'reload schema';

-- CONTRÔLE (lecture seule)
select 'Dettes de carburant (inchangées)' as controle, count(*) as nombre from public.debts where nature = 'carburant'
union all
select 'Dettes de caisse', count(*) from public.debts where nature = 'caisse'
union all
select 'Mise à jour en place (doit être 1)', count(*) from pg_trigger where tgname = 'trg_cap_debts';

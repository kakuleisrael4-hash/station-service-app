-- =====================================================================
--  FIABILITÉ DES CALCULS  —  à exécuter UNE fois dans Supabase > SQL Editor
--  Ré-exécutable sans risque. Ne supprime et ne modifie AUCUNE donnée
--  existante : seules les règles de calcul des PROCHAINES opérations changent.
--  Le tableau affiché à la fin est un simple contrôle (lecture seule).
-- =====================================================================
begin;

-- 1) Relevé de pompe : prix de vente des RÉGLAGES (le même que l'écran),
--    figé à la saisie.
create or replace function public.readings_recompute() returns trigger language plpgsql as $$
declare f fuel_type; cid text; price numeric;
begin
  select p.fuel, p.cistern_id into f, cid from public.pumps p where p.id = new.pump_id;
  if tg_op = 'UPDATE' and new.pump_id = old.pump_id then
    price := old.unit_price;
  else
    select case when f = 'gasoil' then gasoil_price else essence_price end into price
      from public.settings limit 1;
  end if;
  new.fuel := f; new.cistern_id := cid; new.unit_price := coalesce(price,0);
  new.litrage := greatest(new.index_close - new.index_open - greatest(coalesce(new.rc_liters,0),0), 0);
  new.montant := new.litrage * new.unit_price;
  return new;
end $$;

-- 2) Dépense en USD : convertie au taux DU RAPPORT (sinon au taux du jour),
--    puis figée tant que ses montants ne changent pas.
create or replace function public.expense_to_fc() returns trigger language plpgsql as $$
declare t numeric;
begin
  if tg_op = 'UPDATE'
     and new.amount is not distinct from old.amount
     and new.amount_usd is not distinct from old.amount_usd
     and new.report_id is not distinct from old.report_id then
    new.amount_fc := old.amount_fc;
    return new;
  end if;
  if new.report_id is not null then
    select taux_journalier into t from public.reports where id = new.report_id;
  end if;
  if coalesce(t, 0) = 0 then
    select taux_journalier into t from public.settings limit 1;
  end if;
  new.amount_fc := coalesce(new.amount, 0) + coalesce(new.amount_usd, 0) * coalesce(t, 0);
  return new;
end $$;

-- 3) Bénéfice d'un rapport : calculé à la saisie, puis figé. Un changement de
--    prix ne modifie plus les bénéfices passés.
create or replace function public.reports_recompute() returns trigger language plpgsql as $$
declare v_es numeric; v_gs numeric; v_eb numeric; v_gb numeric;
begin
  new.total_a_remettre := new.essence_montant + new.gasoil_montant - new.total_depenses - new.total_dettes - new.manquant;
  new.total_billetage_fc := public.billetage_sum_fc(new.billetage);
  new.total_usd_fc := new.total_usd * new.taux_journalier;
  new.total_encaisse := new.total_billetage_fc + new.total_usd_fc;
  new.ecart := new.total_encaisse - new.total_a_remettre;
  new.auto_score := null;
  if tg_op = 'UPDATE'
     and new.essence_litrage is not distinct from old.essence_litrage
     and new.gasoil_litrage is not distinct from old.gasoil_litrage then
    new.benefice := old.benefice;
  else
    select essence_price, gasoil_price, essence_buy_price, gasoil_buy_price
      into v_es, v_gs, v_eb, v_gb from public.settings limit 1;
    new.benefice := new.essence_litrage * (coalesce(v_es,0) - coalesce(v_eb,0))
                  + new.gasoil_litrage  * (coalesce(v_gs,0) - coalesce(v_gb,0));
  end if;
  return new;
end $$;

-- 4) Clôture : le mouvement enregistre le volume RÉELLEMENT retiré de la
--    citerne (elle ne descend pas sous 0), pour une annulation exacte.
create or replace function public.on_report_closed() returns trigger language plpgsql as $$
declare rd record; puser uuid; v_cur numeric; v_out numeric;
begin
  if new.closed and (old.closed is distinct from true) then
    new.closed_at := now();
    for rd in select * from public.report_pump_readings where report_id=new.id and litrage>0 loop
      select current_l into v_cur from public.cisterns where id=rd.cistern_id for update;
      v_out := least(rd.litrage, greatest(coalesce(v_cur,0),0));
      update public.cisterns set current_l=current_l-v_out, updated_at=now() where id=rd.cistern_id;
      insert into public.fuel_movements(cistern_id,kind,volume_l,source,ref_id,label)
        values (rd.cistern_id,'sortie',v_out,'rapport',new.id,
                'Clôture rapport '||new.report_date
                || case when v_out < rd.litrage then ' — stock insuffisant (vendu : '||rd.litrage||' L)' else '' end);
    end loop;
    if new.manquant>0 then
      update public.pompiste_profiles set cumul_manquants_mois=cumul_manquants_mois+new.manquant
        where id=new.pompiste_id returning user_id into puser;
      if puser is not null then
        insert into public.notifications(user_id,type,title,body,meta)
        values (puser,'manquant','Manquant imputé','Un manquant de '||new.manquant||' FC sur votre rapport du '||new.report_date||'.',
                jsonb_build_object('amount',new.manquant,'report_id',new.id));
      end if;
    end if;
  end if;
  return new;
end $$;

-- 5) Annulation des effets d'un rapport clôturé (usage interne uniquement).
create or replace function public.rollback_report_impacts(p_report_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r record; rd record;
begin
  select * into r from public.reports where id = p_report_id and closed;
  if not found then return; end if;
  if exists (select 1 from public.fuel_movements where ref_id = p_report_id and source = 'rapport') then
    for rd in select cistern_id, sum(volume_l) as vol from public.fuel_movements
              where ref_id = p_report_id and source = 'rapport' group by cistern_id loop
      update public.cisterns set current_l = least(capacity_l, current_l + rd.vol), updated_at = now() where id = rd.cistern_id;
    end loop;
  else -- anciens rapports sans mouvement enregistré
    for rd in select cistern_id, sum(litrage) as vol from public.report_pump_readings
              where report_id = p_report_id and litrage > 0 group by cistern_id loop
      update public.cisterns set current_l = least(capacity_l, current_l + rd.vol), updated_at = now() where id = rd.cistern_id;
    end loop;
  end if;
  delete from public.fuel_movements where ref_id = p_report_id and source = 'rapport';
  if r.manquant > 0 then
    update public.pompiste_profiles set cumul_manquants_mois = greatest(0, cumul_manquants_mois - r.manquant)
      where id = r.pompiste_id;
  end if;
end $$;
revoke execute on function public.rollback_report_impacts(uuid) from public, anon, authenticated;

create or replace function public.delete_report(p_report_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare d record; ids uuid[];
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  perform 1 from public.reports where id = p_report_id for update;
  if not found then return; end if;
  perform public.rollback_report_impacts(p_report_id);

  for d in select * from public.daily_closings where report_ids ? p_report_id::text loop
    ids := array(select jsonb_array_elements_text(d.report_ids))::uuid[];
    ids := array_remove(ids, p_report_id);
    if coalesce(array_length(ids, 1), 0) = 0 then
      delete from public.daily_closings where id = d.id;
    else
      update public.daily_closings set
        report_ids    = to_jsonb(ids),
        report_count  = array_length(ids, 1),
        total_super_l = coalesce((select sum(essence_litrage) from public.reports where id = any(ids)), 0),
        total_gasoil_l= coalesce((select sum(gasoil_litrage)  from public.reports where id = any(ids)), 0),
        total_volume_l= coalesce((select sum(essence_litrage + gasoil_litrage) from public.reports where id = any(ids)), 0),
        total_encaisse= coalesce((select sum(total_encaisse)  from public.reports where id = any(ids)), 0),
        total_benefice= coalesce((select sum(benefice)        from public.reports where id = any(ids)), 0)
        where id = d.id;
    end if;
  end loop;

  delete from public.reports where id = p_report_id;
  perform public.snapshot_capital();
end $$;

create or replace function public.delete_closing(p_closing_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare d record; rid uuid;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into d from public.daily_closings where id = p_closing_id for update;
  if not found then return; end if;
  for rid in select (jsonb_array_elements_text(d.report_ids))::uuid loop
    perform public.rollback_report_impacts(rid);
    update public.reports set closed = false, closed_at = null where id = rid and closed;
  end loop;
  delete from public.daily_closings where id = p_closing_id;
  perform public.snapshot_capital();
end $$;

-- 6) Suppression d'une commande : une livraison PARTIELLE rend aussi son stock.
create or replace function public.delete_order(p_order_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare o record;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into o from public.supplier_orders where id = p_order_id for update;
  if not found then return; end if;
  if o.status in ('livre','partielle') then
    update public.cisterns set current_l = greatest(0, current_l - o.volume_l), updated_at = now()
      where id = o.cistern_id;
    delete from public.fuel_movements where ref_id = p_order_id and source = 'livraison';
  end if;
  delete from public.supplier_orders where id = p_order_id;
  perform public.snapshot_capital();
end $$;

-- 7) Livraison partielle avec reliquat : la part de l'acompte qui dépasse la
--    valeur livrée reste versée au fournisseur ; elle suit le reliquat.
create or replace function public.deliver_order(
  p_order_id uuid, p_delivered_volume numeric, p_keep_residual boolean default false
) returns void language plpgsql security definer set search_path = public as $$
declare o record; v_unit_price numeric; v_delivered_price numeric; v_full boolean; v_status text;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into o from public.supplier_orders where id = p_order_id for update;
  if not found then raise exception 'Commande introuvable.'; end if;
  if o.status <> 'en_cours' then raise exception 'Cette commande a déjà été traitée.'; end if;
  if p_delivered_volume is null or p_delivered_volume <= 0 then raise exception 'Quantité livrée invalide.'; end if;
  if p_delivered_volume > o.volume_l then raise exception 'La quantité livrée (% L) ne peut pas dépasser la quantité commandée (% L).', p_delivered_volume, o.volume_l; end if;

  v_unit_price := case when o.volume_l > 0 then o.purchase_price / o.volume_l else 0 end;
  v_delivered_price := round((v_unit_price * p_delivered_volume)::numeric, 2);
  v_full := p_delivered_volume >= o.volume_l;
  v_status := case when v_full then 'livre' when p_keep_residual then 'partielle' else 'livre' end;

  update public.supplier_orders
    set volume_l = p_delivered_volume, purchase_price = v_delivered_price,
        deposit = case when v_status = 'partielle' then least(o.deposit, v_delivered_price) else o.deposit end,
        delivered_volume_l = p_delivered_volume, status = v_status
    where id = p_order_id;

  if not v_full and p_keep_residual then
    insert into public.supplier_orders
      (supplier_name, fuel, cistern_id, volume_l, purchase_price, deposit, status, order_date, parent_order_id)
    values
      (o.supplier_name, o.fuel, o.cistern_id, o.volume_l - p_delivered_volume,
       o.purchase_price - v_delivered_price, greatest(o.deposit - v_delivered_price, 0),
       'en_cours', current_date, o.id);
  end if;

  perform public.snapshot_capital();
end $$;

-- 8) La courbe du capital suit aussi les jauges, les prix, le taux et les suppressions.
drop trigger if exists trg_cap_cisterns on public.cisterns;
create trigger trg_cap_cisterns after insert or update on public.cisterns
  for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_settings on public.settings;
create trigger trg_cap_settings after insert or update on public.settings
  for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_orders on public.supplier_orders;
create trigger trg_cap_orders after insert or update or delete on public.supplier_orders
  for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_payments on public.debt_payments;
create trigger trg_cap_payments after insert or update or delete on public.debt_payments
  for each statement execute function public.trg_snapshot_capital();

commit;

-- CONTRÔLE (lecture seule) : anciennes données à vérifier par vous-même.
select 'Rapports en double (même pompiste, mêmes chiffres, enregistrés à moins d''une minute)' as controle,
       count(*) as nombre
  from public.reports a join public.reports b
    on a.id < b.id and a.pompiste_id = b.pompiste_id and a.report_date = b.report_date
   and a.essence_litrage = b.essence_litrage and a.gasoil_litrage = b.gasoil_litrage
   and a.total_encaisse = b.total_encaisse
   and abs(extract(epoch from a.created_at - b.created_at)) < 60
union all
select 'Relevés avec index d''ouverture à 0 alors que la pompe avait déjà servi', count(*)
  from public.report_pump_readings x join public.reports r on r.id = x.report_id
  where x.index_open = 0 and x.litrage > 0 and exists (
    select 1 from public.report_pump_readings y join public.reports s on s.id = y.report_id
    where y.pump_id = x.pump_id and y.index_close > 0 and s.created_at < r.created_at)
union all
select 'Clôtures dont le bénéfice a changé après coup', count(*)
  from public.daily_closings d
  where abs(d.total_benefice - coalesce((select sum(r.benefice) from public.reports r
        where d.report_ids ? r.id::text), 0)) > 1
union all
select 'Rapports dont les dépenses USD n''utilisent pas le taux du rapport', count(distinct r.id)
  from public.expenses e join public.reports r on r.id = e.report_id
  where e.amount_usd > 0 and abs(e.amount_fc - (e.amount + e.amount_usd * r.taux_journalier)) > 1
union all
select 'Livraisons partielles dont l''acompte dépassait la valeur livrée', count(*)
  from public.supplier_orders where status = 'partielle' and deposit > purchase_price;

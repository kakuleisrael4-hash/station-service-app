-- =====================================================================
--  FOND DE CUVE, DATE DE CLÔTURE ET COHÉRENCE DES CALCULS
--  À exécuter UNE fois dans Supabase > SQL Editor. Ré-exécutable sans risque.
--  Ne supprime et ne modifie AUCUNE donnée existante (rapports, clôtures,
--  stocks, caisse) : seules les PROCHAINES opérations suivent ces règles.
--  * Fond de cuve par citerne ; à la clôture, la vente continue sur l'autre
--    citerne du même carburant si l'administrateur l'accepte.
--  * Date de clôture choisie.
--  * Prix de vente propre à un rapport (rapport saisi après un changement).
--  * Rapport enregistré en une seule fois : jamais incomplet ni en double.
--  * Annuler puis refaire une clôture rend exactement le même stock.
-- =====================================================================
begin;

-- 1) Nouvelles informations.
alter table public.cisterns add column if not exists fond_l numeric(14,2) not null default 0;
alter table public.cisterns drop constraint if exists cisterns_fond_ok;
alter table public.cisterns add constraint cisterns_fond_ok check (fond_l >= 0);
-- Pompes changées de citerne par la clôture : permet de l'annuler exactement.
alter table public.daily_closings add column if not exists bascule jsonb not null default '[]'::jsonb;

-- 2) Relevé de pompe : prix fourni par le rapport, sinon prix des réglages ;
--    figé ensuite. La citerne d'un relevé enregistré ne change plus.
create or replace function public.readings_recompute() returns trigger language plpgsql as $$
declare f fuel_type; cid text; price numeric;
begin
  if tg_op = 'UPDATE' and new.pump_id = old.pump_id then
    f := old.fuel; cid := old.cistern_id; price := old.unit_price;
  else
    select p.fuel, p.cistern_id into f, cid from public.pumps p where p.id = new.pump_id;
    price := nullif(greatest(coalesce(new.unit_price, 0), 0), 0);
    if price is null then
      select case when f = 'gasoil' then gasoil_price else essence_price end into price from public.settings limit 1;
    end if;
  end if;
  new.fuel := f; new.cistern_id := cid; new.unit_price := coalesce(price, 0);
  -- Le retour en citerne ne peut pas dépasser ce qui est sorti.
  new.rc_liters := least(greatest(coalesce(new.rc_liters, 0), 0), greatest(new.index_close - new.index_open, 0));
  new.litrage := greatest(new.index_close - new.index_open - new.rc_liters, 0);
  new.montant := new.litrage * new.unit_price;
  return new;
end $$;

-- 3) Bénéfice = ventes du rapport − coût d'achat, avec SES prix de vente.
create or replace function public.reports_recompute() returns trigger language plpgsql as $$
declare v_eb numeric; v_gb numeric;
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
    select essence_buy_price, gasoil_buy_price into v_eb, v_gb from public.settings limit 1;
    new.benefice := new.essence_montant - new.essence_litrage * coalesce(v_eb, 0)
                  + new.gasoil_montant - new.gasoil_litrage * coalesce(v_gb, 0);
  end if;
  return new;
end $$;

-- 4) Clôture d'un rapport : sortie des citernes. Avec le relais (accepté à
--    l'écran), la vente s'arrête au fond de cuve et continue sur l'autre
--    citerne du même carburant ; si aucune n'a plus rien au-dessus de son
--    fond, elle puise dessous. Miroir de src/lib/stock.ts.
create or replace function public.on_report_closed() returns trigger language plpgsql as $$
declare rd record; puser uuid; ids text[]; noms text[]; niv numeric[]; fond numeric[]; sortie numeric[];
        reste numeric; q numeric; i int; v_relais boolean := coalesce(current_setting('app.relais', true), '') = '1';
begin
  if new.closed and (old.closed is distinct from true) then
    new.closed_at := now();
    for rd in select * from public.report_pump_readings where report_id = new.id and litrage > 0 order by pump_id loop
      select array_agg(c.id order by c.k, c.id), array_agg(c.name order by c.k, c.id),
             array_agg(c.current_l order by c.k, c.id), array_agg(c.fond_l order by c.k, c.id)
        into ids, noms, niv, fond
        from (select id, name, current_l, case when v_relais then fond_l else 0 end as fond_l, (id <> rd.cistern_id)::int as k
              from public.cisterns where id = rd.cistern_id or (v_relais and fuel = rd.fuel) for update) c;
      sortie := array_fill(0::numeric, array[array_length(ids, 1)]);
      reste := rd.litrage;
      for i in 1 .. array_length(ids, 1) loop
        q := least(reste, greatest(niv[i] - fond[i], 0));
        sortie[i] := q; reste := reste - q;
      end loop;
      for i in 1 .. array_length(ids, 1) loop
        q := least(reste, greatest(niv[i] - sortie[i], 0));
        sortie[i] := sortie[i] + q; reste := reste - q;
      end loop;
      for i in 1 .. array_length(ids, 1) loop
        continue when sortie[i] = 0 and not (i = 1 and reste > 0);
        update public.cisterns set current_l = current_l - sortie[i], updated_at = now() where id = ids[i];
        insert into public.fuel_movements(cistern_id, kind, volume_l, source, ref_id, label)
          values (ids[i], 'sortie', sortie[i], 'rapport', new.id,
                  'Clôture rapport ' || new.report_date
                  || case when i > 1 then ' — suite de ' || noms[1] || ' (fond de cuve)' else '' end
                  || case when i = 1 and reste > 0 then ' — stock insuffisant (vendu : ' || rd.litrage || ' L)' else '' end);
      end loop;
    end loop;
    if new.manquant > 0 then
      update public.pompiste_profiles set cumul_manquants_mois = cumul_manquants_mois + new.manquant
        where id = new.pompiste_id returning user_id into puser;
      if puser is not null then
        insert into public.notifications(user_id, type, title, body, meta)
        values (puser, 'manquant', 'Manquant imputé', 'Un manquant de ' || new.manquant || ' FC sur votre rapport du ' || new.report_date || '.',
                jsonb_build_object('amount', new.manquant, 'report_id', new.id));
      end if;
    end if;
  end if;
  return new;
end $$;

-- 5) Annulation EXACTE : tout le volume sorti revient, même si une livraison a
--    rempli la citerne entre-temps. Le plafonner perdait des litres dès que la
--    clôture était refaite.
create or replace function public.rollback_report_impacts(p_report_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r record; rd record;
begin
  select * into r from public.reports where id = p_report_id and closed;
  if not found then return; end if;
  if exists (select 1 from public.fuel_movements where ref_id = p_report_id and source = 'rapport') then
    for rd in select cistern_id, sum(volume_l) as vol from public.fuel_movements
              where ref_id = p_report_id and source = 'rapport' group by cistern_id loop
      update public.cisterns set current_l = current_l + rd.vol, updated_at = now() where id = rd.cistern_id;
    end loop;
  else -- anciens rapports sans mouvement enregistré
    for rd in select cistern_id, sum(litrage) as vol from public.report_pump_readings
              where report_id = p_report_id and litrage > 0 group by cistern_id loop
      update public.cisterns set current_l = current_l + rd.vol, updated_at = now() where id = rd.cistern_id;
    end loop;
  end if;
  delete from public.fuel_movements where ref_id = p_report_id and source = 'rapport';
  if r.manquant > 0 then
    update public.pompiste_profiles set cumul_manquants_mois = greatest(0, cumul_manquants_mois - r.manquant)
      where id = r.pompiste_id;
  end if;
end $$;

-- Rebranche les pompes que cette clôture avait changées de citerne.
create or replace function public.undo_bascule(p_bascule jsonb) returns void
language sql security definer set search_path = public as $$
  update public.pumps p set cistern_id = b->>'from'
  from jsonb_array_elements(coalesce(p_bascule, '[]'::jsonb)) b
  where p.id = b->>'pump_id' and p.cistern_id = b->>'to';
$$;

-- 6) Clôture journalière : date choisie, rapports pris dans l'ordre des jours,
--    relais entre citernes, puis pompes branchées sur la citerne qui continue.
drop function if exists public.close_day(uuid[]);
create or replace function public.close_day(p_report_ids uuid[], p_date date default null, p_relais boolean default false)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_ids uuid[]; v_id uuid; rid uuid; pu record; v_to text; v_bascule jsonb := '[]'::jsonb;
        v_today date := (now() at time zone 'Africa/Lubumbashi')::date;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  if p_date > v_today then raise exception 'La date de clôture ne peut pas être dans le futur.'; end if;
  select array_agg(id order by report_date, created_at, id) into v_ids from (
    select id, report_date, created_at from public.reports
    where id = any(p_report_ids) and status = 'valide' and not closed
    order by id for update
  ) r;
  if v_ids is null then raise exception 'Ces rapports sont déjà clôturés.'; end if;
  insert into public.daily_closings (date, report_ids, report_count, total_super_l, total_gasoil_l,
                                     total_volume_l, total_encaisse, total_benefice, closed_by)
    select coalesce(p_date, v_today), to_jsonb(v_ids), count(*), sum(essence_litrage), sum(gasoil_litrage),
           sum(essence_litrage + gasoil_litrage), sum(total_encaisse), sum(benefice), auth.uid()
    from public.reports where id = any(v_ids)
    returning id into v_id;

  perform set_config('app.relais', case when p_relais then '1' else '' end, true);
  foreach rid in array v_ids loop
    update public.reports set closed = true where id = rid;
  end loop;
  perform set_config('app.relais', '', true);

  if p_relais then
    for pu in select p.id, p.cistern_id, c.fuel from public.pumps p join public.cisterns c on c.id = p.cistern_id
              where c.current_l <= c.fond_l
                and exists (select 1 from public.report_pump_readings x
                            where x.report_id = any(v_ids) and x.litrage > 0 and x.cistern_id = c.id)
              order by p.id loop
      select id into v_to from public.cisterns
        where fuel = pu.fuel and id <> pu.cistern_id and current_l > fond_l
        order by current_l - fond_l desc, id limit 1;
      if v_to is not null then
        update public.pumps set cistern_id = v_to where id = pu.id;
        v_bascule := v_bascule || jsonb_build_object('pump_id', pu.id, 'from', pu.cistern_id, 'to', v_to);
      end if;
    end loop;
    update public.daily_closings set bascule = v_bascule where id = v_id;
  end if;
  return v_id;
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
  perform public.undo_bascule(d.bascule);
  delete from public.daily_closings where id = p_closing_id;
  perform public.snapshot_capital();
end $$;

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
      perform public.undo_bascule(d.bascule);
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

-- 7) Enregistrement d'un rapport en UNE opération : tout ou rien, et le même
--    envoi répété (connexion coupée) ne crée pas de second rapport.
create or replace function public.create_report(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid := (p->>'id')::uuid; v_date date := (p->>'report_date')::date;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  if exists (select 1 from public.reports where id = v_id) then return v_id; end if;
  if v_date is null then raise exception 'Indiquez la date du rapport.'; end if;
  if coalesce((p->>'manquant')::numeric, 0) < 0 or coalesce((p->>'total_usd')::numeric, 0) < 0 then
    raise exception 'Un montant ne peut pas être négatif.';
  end if;
  insert into public.reports (id, pompiste_id, author_id, report_date, manquant, taux_journalier, total_usd, billetage, status)
    values (v_id, (p->>'pompiste_id')::uuid, auth.uid(), v_date, coalesce((p->>'manquant')::numeric, 0),
            coalesce((p->>'taux_journalier')::numeric, 0), coalesce((p->>'total_usd')::numeric, 0),
            coalesce(p->'billetage', '{}'::jsonb), 'brouillon');
  insert into public.report_pump_readings (report_id, pump_id, index_open, index_close, rc_liters, unit_price)
    select v_id, x.pump_id, x.index_open, x.index_close, coalesce(x.rc_liters, 0), coalesce((p->'prices'->>pm.fuel::text)::numeric, 0)
    from jsonb_to_recordset(p->'pumps') x(pump_id text, index_open numeric, index_close numeric, rc_liters numeric)
    left join public.pumps pm on pm.id = x.pump_id;
  insert into public.expenses (report_id, category_id, description, amount, amount_usd, currency, date)
    select v_id, x.category_id, coalesce(x.description, ''), coalesce(x.amount, 0), coalesce(x.amount_usd, 0), 'FC', v_date
    from jsonb_to_recordset(p->'expenses') x(category_id uuid, description text, amount numeric, amount_usd numeric);
  insert into public.debts (report_id, client_name, phone, fuel, liters, total_amount, currency, date)
    select v_id, x.client_name, x.phone, x.fuel, coalesce(x.liters, 0), x.total_amount, x.currency, v_date
    from jsonb_to_recordset(p->'debts') x(client_name text, phone text, fuel fuel_type, liters numeric, total_amount numeric, currency currency);
  update public.reports set status = 'valide', final_stars = (p->>'final_stars')::smallint, admin_comment = p->>'admin_comment',
      montant_ecart = coalesce((p->>'montant_ecart')::numeric, 0), decision_imputation = coalesce(p->>'decision_imputation', 'aucun')
    where id = v_id;
  return v_id;
end $$;

-- 8) Droits : rien n'est appelable sans connexion ; les deux fonctions
--    internes ne le sont par personne.
do $$
declare f regprocedure; n text;
begin
  for f, n in select p.oid::regprocedure, p.proname from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('close_day', 'delete_closing', 'delete_report', 'create_report', 'rollback_report_impacts', 'undo_bascule')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    if n not in ('rollback_report_impacts', 'undo_bascule') then
      execute format('grant execute on function %s to authenticated, service_role', f);
    end if;
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';

-- CONTRÔLE (lecture seule)
select 'Citernes prêtes pour le fond de cuve (doit être 3)' as controle, count(*) as nombre from public.cisterns where fond_l >= 0
union all
select 'Fonctions installées (doit être 2)', count(*) from pg_proc
  where pronamespace = 'public'::regnamespace and proname in ('create_report', 'close_day')
union all
select 'Rapports (inchangés)', count(*) from public.reports
union all
select 'Clôtures (inchangées)', count(*) from public.daily_closings;

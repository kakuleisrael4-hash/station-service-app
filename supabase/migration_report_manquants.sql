-- =====================================================================
--  REPORT DES MANQUANTS  —  à exécuter UNE fois dans Supabase > SQL Editor
--  Ré-exécutable sans risque. Ne supprime et ne modifie AUCUNE donnée
--  existante. Au paiement d'un salaire, la part du manquant qui dépasse le
--  salaire n'est plus effacée : elle est reportée au mois suivant.
-- =====================================================================
begin;

-- Trace du montant reporté, visible dans l'historique des paies.
alter table public.salary_payments
  add column if not exists manquant_reporte_fc numeric(16,2) not null default 0;

create or replace function public.pay_salary(
  p_pompiste_id uuid, p_mois text, p_date date, p_temps numeric, p_unite text, p_fc numeric, p_usd numeric
) returns void language plpgsql security definer set search_path = public as $$
declare
  pp record; v_taux numeric; v_retenu numeric; v_reste numeric;
  v_fc numeric := round(coalesce(p_fc, 0), 2);
  v_usd numeric := round(coalesce(p_usd, 0), 2);
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into pp from public.pompiste_profiles where id = p_pompiste_id for update;
  if not found then raise exception 'Pompiste introuvable.'; end if;
  select coalesce(taux_journalier, 0) into v_taux from public.settings limit 1;
  v_taux := coalesce(v_taux, 0);

  -- Retenue réelle = salaire de base − montant versé. Le reste est reporté.
  v_retenu := greatest(pp.base_salary - v_fc, 0) + greatest(pp.base_salary_usd - v_usd, 0) * v_taux;
  v_reste := round(greatest(pp.cumul_manquants_mois - v_retenu, 0), 2);
  -- Montant versé en USD : l'arrondi au centime ne crée pas de faux report.
  if v_usd > 0 and v_reste <= v_taux * 0.01 then v_reste := 0; end if;

  insert into public.salary_payments(pompiste_id, mois_concerne, date_paiement, temps_travail, temps_unite, montant_paye_fc, montant_paye_usd, manquant_reporte_fc, valide_par)
    values (p_pompiste_id, p_mois, coalesce(p_date, current_date), coalesce(p_temps, 0),
            coalesce(p_unite, 'jours'), v_fc, v_usd, v_reste, auth.uid());
  update public.pompiste_profiles set cumul_manquants_mois = v_reste where id = p_pompiste_id;
  if pp.user_id is not null then
    insert into public.notifications(user_id, type, title, body, meta)
    values (pp.user_id, 'info', '💰 Salaire versé',
      'Votre salaire pour le mois de ' || p_mois || ' a été versé le ' || coalesce(p_date, current_date)
        || '. Temps enregistré : ' || coalesce(p_temps, 0) || ' ' || coalesce(p_unite, 'jours') || '.'
        || case when v_reste > 0 then ' Manquant reporté au mois suivant : ' || v_reste || ' FC.' else '' end,
      jsonb_build_object('fc', v_fc, 'usd', v_usd, 'mois', p_mois, 'reporte', v_reste));
  end if;
  perform public.snapshot_capital();
end $$;
revoke execute on function public.pay_salary(uuid, text, date, numeric, text, numeric, numeric) from public, anon;
grant execute on function public.pay_salary(uuid, text, date, numeric, text, numeric, numeric) to authenticated, service_role;

commit;

select 'OK : le manquant qui dépasse le salaire est reporté au mois suivant' as resultat;

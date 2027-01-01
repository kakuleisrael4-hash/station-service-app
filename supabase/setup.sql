-- STATION KKC OIL — SETUP COMPLET (nouveau projet uniquement)
-- schema + rls + seed + suppressions + réinitialisation + durcissement

-- ###### schema.sql ######
-- =====================================================================
--  STATION KKC OIL — Schéma BD v2 (PostgreSQL / Supabase)
--  Architecture physique (3 citernes / 4 pompes) + finance avancée.
--  Exécuter dans le SQL Editor, puis rls.sql, puis seed.sql.
--  La logique métier vit dans des TRIGGERS (= src/lib/calc.ts + selectors.ts).
-- =====================================================================

create extension if not exists "pgcrypto";

-- ----------------------------- ENUMS ---------------------------------
do $$ begin create type user_role     as enum ('admin','pompiste','viewer'); exception when duplicate_object then null; end $$;
do $$ begin create type report_status as enum ('brouillon','valide');        exception when duplicate_object then null; end $$;
do $$ begin create type fuel_type     as enum ('super','gasoil');            exception when duplicate_object then null; end $$;
do $$ begin create type notif_type    as enum ('manquant','augmentation_salaire','rapport_valide','info'); exception when duplicate_object then null; end $$;
do $$ begin create type movement_kind as enum ('entree','sortie');          exception when duplicate_object then null; end $$;
do $$ begin create type movement_src  as enum ('livraison','rapport','ajustement'); exception when duplicate_object then null; end $$;
do $$ begin create type debt_status   as enum ('en_attente','soldee');      exception when duplicate_object then null; end $$;
do $$ begin create type order_status  as enum ('en_cours','livre');         exception when duplicate_object then null; end $$;
do $$ begin create type currency      as enum ('FC','USD');                 exception when duplicate_object then null; end $$;

-- ----------------------- UTILISATEURS / RH ---------------------------
create table if not exists public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  email text unique not null, full_name text not null,
  role user_role not null default 'viewer', avatar_url text,
  created_at timestamptz not null default now()
);

create table if not exists public.pompiste_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references public.users (id) on delete set null,
  display_name text not null, phone text, photo_url text,
  base_salary numeric(14,2) not null default 0,        -- part FC
  base_salary_usd numeric(14,2) not null default 0,    -- part USD
  cumul_manquants_mois numeric(14,2) not null default 0,  -- toujours en FC
  current_period text not null default to_char(now(),'YYYY-MM'),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.salary_history (
  id uuid primary key default gen_random_uuid(),
  pompiste_id uuid not null references public.pompiste_profiles (id) on delete cascade,
  old_salary numeric(14,2) not null, new_salary numeric(14,2) not null,
  old_salary_usd numeric(14,2) not null default 0, new_salary_usd numeric(14,2) not null default 0,
  changed_by uuid references public.users (id), reason text,
  changed_at timestamptz not null default now()
);

-- ---------------- INFRASTRUCTURE : CITERNES & POMPES -----------------
create table if not exists public.cisterns (
  id text primary key,                          -- cit-gasoil / cit-super1 / cit-super2
  name text not null, fuel fuel_type not null,
  capacity_l numeric(14,2) not null,
  current_l numeric(14,2) not null,
  sale_price_fc numeric(10,2) not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.pumps (
  id text primary key,                          -- p1..p4
  label text not null, fuel fuel_type not null,
  cistern_id text not null references public.cisterns (id)
);

create table if not exists public.fuel_movements (
  id uuid primary key default gen_random_uuid(),
  cistern_id text not null references public.cisterns (id),
  kind movement_kind not null, volume_l numeric(14,2) not null,
  source movement_src not null, ref_id uuid, label text,
  created_at timestamptz not null default now()
);

-- ------------------------ DÉPENSES / CATÉGORIES ----------------------
create table if not exists public.expense_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null, color text not null default '#10b981'
);

-- --------------------------- RAPPORTS --------------------------------
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  -- nullable + ON DELETE SET NULL : si un pompiste est supprimé, ses rapports
  -- restent (historique des ventes / capital préservé), juste détachés.
  pompiste_id uuid references public.pompiste_profiles (id) on delete set null,
  author_id uuid references public.users (id),
  report_date date not null default current_date,
  manquant numeric(14,2) not null default 0,
  taux_journalier numeric(10,2) not null default 0,
  total_usd numeric(14,2) not null default 0,
  billetage jsonb not null default '{}'::jsonb,
  auto_score smallint, final_stars smallint check (final_stars between 1 and 5),
  admin_comment text,
  -- agrégats dérivés (maintenus par triggers ; "essence" == Super)
  essence_litrage numeric(14,2) not null default 0,
  essence_montant numeric(16,2) not null default 0,
  gasoil_litrage  numeric(14,2) not null default 0,
  gasoil_montant  numeric(16,2) not null default 0,
  total_depenses  numeric(14,2) not null default 0,
  total_dettes    numeric(14,2) not null default 0,  -- créances clients saisies avec le rapport (crédit non encaissé)
  total_a_remettre numeric(16,2) not null default 0,
  total_billetage_fc numeric(16,2) not null default 0,
  total_usd_fc numeric(16,2) not null default 0,
  total_encaisse numeric(16,2) not null default 0,
  ecart numeric(16,2) not null default 0,
  montant_ecart numeric(16,2) not null default 0,                 -- écart constaté X − Y (− = déficit, + = surplus)
  decision_imputation text not null default 'aucun'
    check (decision_imputation in ('aucun','tolere','debit_salaire')),
  benefice numeric(16,2) not null default 0,   -- marge nette du rapport (FC)
  status report_status not null default 'brouillon',
  closed boolean not null default false,        -- clôturé (reconnu financièrement à la clôture journalière)
  closed_at timestamptz,
  validated_at timestamptz, created_at timestamptz not null default now()
  -- Pas de contrainte d'équilibre : la validation forcée (écart imputé en
  -- manquant, ou surplus assumé) est une règle métier ; l'écart est tracé.
  -- Pas d'unicité (pompiste_id, report_date) : un pompiste peut avoir plusieurs
  -- rapports/shifts le même jour. Différenciés par created_at (heure d'insertion).
);

-- Relevés d'index par pompe (4 par rapport)
create table if not exists public.report_pump_readings (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.reports (id) on delete cascade,
  pump_id text not null references public.pumps (id),
  cistern_id text references public.cisterns (id),
  fuel fuel_type,
  index_open numeric(14,2) not null default 0,
  index_close numeric(14,2) not null default 0,
  rc_liters numeric(14,2) not null default 0,  -- Retour Citerne : litres sortis puis restitués (jamais vendus/décrémentés)
  litrage numeric(14,2) not null default 0,    -- NET = (index_close-index_open) − rc_liters
  unit_price numeric(10,2) not null default 0,
  montant numeric(16,2) not null default 0,
  constraint readings_chk check (index_close >= index_open),
  unique (report_id, pump_id)
);

-- Dépenses : liées à un rapport (report_id) ou hors-rapport (null), catégorisées
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  report_id uuid references public.reports (id) on delete cascade,
  category_id uuid references public.expense_categories (id),
  description text not null, amount numeric(14,2) not null default 0,   -- part FC
  amount_usd numeric(14,2) not null default 0,   -- part USD (dépense mixte)
  currency currency not null default 'FC',        -- legacy (conservé)
  amount_fc numeric(16,2) not null default 0,    -- total consolidé (rempli par trigger)
  date date not null default current_date,
  created_at timestamptz not null default now()
);

-- ----------------------------- DETTES --------------------------------
create table if not exists public.debts (
  id uuid primary key default gen_random_uuid(),
  client_name text not null, phone text, fuel fuel_type not null,
  liters numeric(14,2) not null default 0, total_amount numeric(16,2) not null,
  currency currency not null default 'FC',          -- devise de suivi de la dette
  date date not null default current_date, status debt_status not null default 'en_attente',
  created_at timestamptz not null default now(),
  -- Dette créée depuis l'élaboration d'un rapport (crédit non encaissé sur le
  -- shift) : traçabilité + suppression en cascade si le rapport est supprimé.
  -- NULL = dette saisie indépendamment (onglet Dettes clients), comportement inchangé.
  report_id uuid references public.reports (id) on delete cascade
);
create table if not exists public.debt_payments (
  id uuid primary key default gen_random_uuid(),
  debt_id uuid not null references public.debts (id) on delete cascade,
  amount numeric(16,2) not null, currency currency not null default 'FC',
  date date not null default current_date
);

-- ----------------------- COMMANDES FOURNISSEURS ----------------------
-- status: 'en_cours' | 'livre' | 'partielle' (text+check plutôt qu'enum, cf.
-- migration_partial_delivery.sql pour la conversion de la colonne existante).
create table if not exists public.supplier_orders (
  id uuid primary key default gen_random_uuid(),
  supplier_name text not null, fuel fuel_type not null default 'super',
  cistern_id text not null references public.cisterns (id),
  volume_l numeric(14,2) not null, purchase_price numeric(16,2) not null default 0,
  deposit numeric(16,2) not null default 0,
  status text not null default 'en_cours' check (status in ('en_cours','livre','partielle')),
  order_date date not null default current_date, delivered_at timestamptz,
  -- Livraison partielle : volume réellement déchargé (peut différer de volume_l
  -- une fois la commande close/pro-ratée) + commande d'origine si reliquat.
  delivered_volume_l numeric(14,2) not null default 0,
  parent_order_id uuid references public.supplier_orders (id) on delete set null
);

-- -------------------- CLÔTURES JOURNALIÈRES --------------------------
create table if not exists public.daily_closings (
  id uuid primary key default gen_random_uuid(),
  date date not null default current_date,
  report_ids jsonb not null default '[]'::jsonb,
  report_count int not null default 0,
  total_super_l numeric(16,2) not null default 0,
  total_gasoil_l numeric(16,2) not null default 0,
  total_volume_l numeric(16,2) not null default 0,
  total_encaisse numeric(18,2) not null default 0,
  total_benefice numeric(18,2) not null default 0,
  closed_by uuid references public.users (id),
  closed_at timestamptz not null default now()
);

-- ----------------- APPORTS DE FONDS (entrées hors rapport) -----------
create table if not exists public.cash_entries (
  id uuid primary key default gen_random_uuid(),
  currency currency not null default 'FC',
  amount numeric(16,2) not null,
  motif text not null,                       -- origine des fonds (obligatoire)
  date date not null default current_date,
  created_by uuid references public.users (id),
  created_at timestamptz not null default now()
);

-- -------------------- BUREAU DE CHANGE (USD ⇄ FC) ---------------------
-- Transfère de l'argent entre les compartiments FC/USD de la caisse.
-- amount = devise SOURCE ; amount_to = devise CIBLE (= amount*rate ou /rate).
create table if not exists public.currency_exchanges (
  id uuid primary key default gen_random_uuid(),
  direction text not null check (direction in ('usd_to_fc','fc_to_usd')),
  amount numeric(16,2) not null,
  amount_to numeric(16,2) not null,
  rate numeric(12,2) not null,
  motif text,
  date date not null default current_date,
  created_by uuid references public.users (id),
  created_at timestamptz not null default now()
);

-- ------------------------ HISTORIQUE CAPITAL -------------------------
create table if not exists public.capital_history (
  date date primary key,
  caisse numeric(18,2) not null, stock_value numeric(18,2) not null,
  debts numeric(18,2) not null, orders_value numeric(18,2) not null default 0,
  capital numeric(18,2) not null
);

-- --------------- DOUBLE SÉCURISATION DU STOCK (audit) ----------------
create table if not exists public.stock_logs (
  id uuid primary key default gen_random_uuid(),
  cistern_id text not null references public.cisterns (id),
  theoretical_l numeric(14,2) not null,
  physical_l numeric(14,2) not null,
  ecart numeric(14,2) not null,            -- physical - theoretical
  note text, created_by uuid references public.users (id),
  created_at timestamptz not null default now()
);

-- ------------------------- COMMUNIQUÉS -------------------------------
create table if not exists public.announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null, body text not null,
  author_id uuid references public.users (id),
  attachments jsonb not null default '[]'::jsonb,   -- [{ file_url, file_name, file_type }]
  created_at timestamptz not null default now()
);

-- Paiements de salaire (clôture RH d'une période)
create table if not exists public.salary_payments (
  id uuid primary key default gen_random_uuid(),
  pompiste_id uuid references public.pompiste_profiles (id) on delete set null,
  mois_concerne text not null,                 -- période "YYYY-MM"
  date_paiement date not null default current_date,
  temps_travail numeric(10,2) not null default 0,
  temps_unite text not null default 'jours' check (temps_unite in ('jours','heures')),
  montant_paye_fc numeric(16,2) not null default 0,
  montant_paye_usd numeric(16,2) not null default 0,
  valide_par uuid references public.users (id),
  created_at timestamptz not null default now()
);

-- -------------------- PARAMÈTRES GLOBAUX (singleton) -----------------
create table if not exists public.settings (
  id boolean primary key default true,     -- une seule ligne (id = true)
  essence_price numeric(10,2) not null default 2440,        -- prix de vente Super
  gasoil_price  numeric(10,2) not null default 2430,        -- prix de vente Gasoil
  essence_buy_price numeric(10,2) not null default 2200,    -- prix d'achat Super
  gasoil_buy_price  numeric(10,2) not null default 2200,    -- prix d'achat Gasoil
  taux_journalier numeric(10,2) not null default 2850,
  updated_at timestamptz not null default now(),
  constraint settings_singleton check (id)
);
insert into public.settings (id) values (true) on conflict (id) do nothing;

-- --------------- CMS : CONTENU DE LA VITRINE (singleton) -------------
-- Les images sont téléversées dans un bucket Supabase Storage public
-- (ex: « landing »), et SEULES LES URLS publiques sont stockées ici.
--   Création du bucket (Dashboard > Storage, ou) :
--   insert into storage.buckets (id, name, public) values ('landing','landing',true);
--   -- policy lecture publique + écriture admin sur storage.objects (bucket_id='landing').
create table if not exists public.landing_page_content (
  id boolean primary key default true,
  hero_title  text not null default 'Le carburant de qualité, la gestion moderne.',
  hero_slogan text,
  hero_bg_url text,
  logo_url    text,
  about_text  text,
  gallery     jsonb not null default '[]'::jsonb,   -- [{id,url,caption}]
  hours       text default '24h/24 — 7j/7',
  phones      text,
  address     text,
  social      jsonb not null default '{}'::jsonb,    -- {facebook,instagram,whatsapp,tiktok}
  -- CMS avancé : agencement, promo, statut ouvert/fermé, modes du Hero
  sections    jsonb not null default '[{"id":"hero","visible":true},{"id":"tarifs","visible":true},{"id":"features","visible":true},{"id":"apropos","visible":true},{"id":"infos","visible":true},{"id":"cta","visible":true}]'::jsonb,
  promo_text  text not null default '',
  hero_mode   text not null default 'image' check (hero_mode in ('image','video','neon')),
  hero_video_url text not null default '',
  open_mode   text not null default 'auto' check (open_mode in ('auto','force_closed')),
  closed_reason text not null default '',
  open_from   text not null default '',              -- "HH:MM" ('' = 24h/24)
  open_to     text not null default '',
  updated_at  timestamptz not null default now(),
  constraint landing_singleton check (id)
);
insert into public.landing_page_content (id) values (true) on conflict (id) do nothing;

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users (id) on delete cascade,
  type notif_type not null default 'info', title text not null, body text,
  meta jsonb not null default '{}'::jsonb, read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_reports_pompiste on public.reports (pompiste_id, report_date desc);
create index if not exists idx_readings_report  on public.report_pump_readings (report_id);
create index if not exists idx_expenses_report  on public.expenses (report_id);
create index if not exists idx_movements_cistern on public.fuel_movements (cistern_id, created_at desc);

-- =====================================================================
--  TRIGGERS — LOGIQUE MÉTIER
-- =====================================================================
create or replace function public.billetage_sum_fc(b jsonb)
returns numeric language sql immutable as $$
  select coalesce(sum((key)::numeric*(value)::numeric),0) from jsonb_each_text(coalesce(b,'{}'::jsonb))
$$;

-- 1) Relevé pompe : déduit fuel/citerne/prix puis litrage & montant
create or replace function public.readings_recompute() returns trigger language plpgsql as $$
declare f fuel_type; cid text; price numeric;
begin
  select p.fuel, p.cistern_id, c.sale_price_fc into f, cid, price
    from public.pumps p join public.cisterns c on c.id = p.cistern_id where p.id = new.pump_id;
  new.fuel := f; new.cistern_id := cid; new.unit_price := coalesce(price,0);
  -- RC (Retour Citerne) plafonné au litrage brut : le surplus retourné n'a
  -- jamais quitté la citerne, donc jamais vendu ni décrémenté à la clôture.
  new.litrage := greatest(new.index_close - new.index_open - greatest(coalesce(new.rc_liters,0),0), 0);
  new.montant := new.litrage * new.unit_price;
  return new;
end $$;
drop trigger if exists trg_readings_recompute on public.report_pump_readings;
create trigger trg_readings_recompute before insert or update on public.report_pump_readings
  for each row execute function public.readings_recompute();

-- 2) Synchronise les agrégats du rapport (somme par carburant)
create or replace function public.readings_sync() returns trigger language plpgsql as $$
declare rid uuid;
begin
  rid := coalesce(new.report_id, old.report_id);
  update public.reports r set
    essence_litrage = (select coalesce(sum(litrage),0) from public.report_pump_readings where report_id=rid and fuel='super'),
    essence_montant = (select coalesce(sum(montant),0) from public.report_pump_readings where report_id=rid and fuel='super'),
    gasoil_litrage  = (select coalesce(sum(litrage),0) from public.report_pump_readings where report_id=rid and fuel='gasoil'),
    gasoil_montant  = (select coalesce(sum(montant),0) from public.report_pump_readings where report_id=rid and fuel='gasoil')
  where r.id = rid;     -- déclenche reports_recompute
  return coalesce(new, old);
end $$;
drop trigger if exists trg_readings_sync on public.report_pump_readings;
create trigger trg_readings_sync after insert or update or delete on public.report_pump_readings
  for each row execute function public.readings_sync();

-- 3a) Total consolidé -> amount_fc = part FC + part USD × taux du jour
create or replace function public.expense_to_fc() returns trigger language plpgsql as $$
declare t numeric;
begin
  select taux_journalier into t from public.settings limit 1;
  new.amount_fc := coalesce(new.amount, 0) + coalesce(new.amount_usd, 0) * coalesce(t, 0);
  return new;
end $$;
drop trigger if exists trg_expense_fc on public.expenses;
create trigger trg_expense_fc before insert or update on public.expenses
  for each row execute function public.expense_to_fc();

-- 3b) Dépenses d'un rapport -> total_depenses (somme des montants CONVERTIS en FC)
create or replace function public.expenses_sync() returns trigger language plpgsql as $$
declare rid uuid;
begin
  rid := coalesce(new.report_id, old.report_id);
  if rid is not null then
    update public.reports r set total_depenses =
      (select coalesce(sum(amount_fc),0) from public.expenses where report_id=rid) where r.id=rid;
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists trg_expenses_sync on public.expenses;
create trigger trg_expenses_sync after insert or update or delete on public.expenses
  for each row execute function public.expenses_sync();

-- 3c) Créances (dettes) d'un rapport -> total_dettes (converties en FC au
--     taux du jour DU RAPPORT, pas le taux courant des réglages).
create or replace function public.debts_sync() returns trigger language plpgsql as $$
declare rid uuid; v_taux numeric;
begin
  rid := coalesce(new.report_id, old.report_id);
  if rid is not null then
    select taux_journalier into v_taux from public.reports where id = rid;
    update public.reports r set total_dettes =
      (select coalesce(sum(case when d.currency='USD' then d.total_amount*coalesce(v_taux,0) else d.total_amount end),0)
       from public.debts d where d.report_id = rid)
      where r.id = rid;
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists trg_debts_sync on public.debts;
create trigger trg_debts_sync after insert or update or delete on public.debts
  for each row execute function public.debts_sync();

-- 4) Recalcul du rapport (Y, X, écart, note, bénéfice via marges)
create or replace function public.reports_recompute() returns trigger language plpgsql as $$
declare v_es numeric; v_gs numeric; v_eb numeric; v_gb numeric;
begin
  new.total_a_remettre := new.essence_montant + new.gasoil_montant - new.total_depenses - new.total_dettes - new.manquant;
  new.total_billetage_fc := public.billetage_sum_fc(new.billetage);
  new.total_usd_fc := new.total_usd * new.taux_journalier;
  new.total_encaisse := new.total_billetage_fc + new.total_usd_fc;
  new.ecart := new.total_encaisse - new.total_a_remettre;
  -- Notation automatique SUPPRIMÉE : l'évaluation est 100 % à la discrétion
  -- de l'admin (final_stars 1-5). auto_score n'est plus calculé.
  new.auto_score := null;
  -- Bénéfice = litrage * (prix de vente - prix d'achat), par carburant.
  select essence_price, gasoil_price, essence_buy_price, gasoil_buy_price
    into v_es, v_gs, v_eb, v_gb from public.settings limit 1;
  new.benefice := new.essence_litrage * (coalesce(v_es,0) - coalesce(v_eb,0))
                + new.gasoil_litrage  * (coalesce(v_gs,0) - coalesce(v_gb,0));
  return new;
end $$;
drop trigger if exists trg_reports_recompute on public.reports;
create trigger trg_reports_recompute before insert or update on public.reports
  for each row execute function public.reports_recompute();

-- 5) Enregistrement : la validation ne fait QUE dater (aucun impact stock/RH/caisse).
--    Toute la consolidation a lieu à la CLÔTURE journalière (closed false -> true).
create or replace function public.on_report_validated() returns trigger language plpgsql as $$
begin
  if new.status='valide' and (old.status is distinct from 'valide') then
    new.validated_at := now();
  end if;
  return new;
end $$;

-- 5b) Clôture d'un rapport : décrément citernes (par pompe) + mouvements + RH.
create or replace function public.on_report_closed() returns trigger language plpgsql as $$
declare rd record; puser uuid;
begin
  if new.closed and (old.closed is distinct from true) then
    new.closed_at := now();
    for rd in select * from public.report_pump_readings where report_id=new.id and litrage>0 loop
      update public.cisterns set current_l=greatest(current_l-rd.litrage,0), updated_at=now() where id=rd.cistern_id;
      insert into public.fuel_movements(cistern_id,kind,volume_l,source,ref_id,label)
        values (rd.cistern_id,'sortie',rd.litrage,'rapport',new.id,'Clôture rapport '||new.report_date);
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
drop trigger if exists trg_report_closed on public.reports;
create trigger trg_report_closed before update on public.reports
  for each row execute function public.on_report_closed();
drop trigger if exists trg_report_validated on public.reports;
create trigger trg_report_validated before update on public.reports
  for each row execute function public.on_report_validated();

-- 6) Commande livrée (totale OU partielle) -> incrémente la citerne du
--    volume RÉELLEMENT déchargé (new.volume_l, déjà réduit par deliver_order
--    au moment de cet UPDATE) + mouvement d'entrée.
create or replace function public.on_order_delivered() returns trigger language plpgsql as $$
declare cur numeric; cap numeric; nom text; cfuel fuel_type;
begin
  if new.status in ('livre','partielle') and old.status = 'en_cours' then
    select current_l, capacity_l, name, fuel into cur, cap, nom, cfuel from public.cisterns where id=new.cistern_id;
    -- La citerne de déchargement doit correspondre au type de carburant de l'arrivage.
    if cfuel <> new.fuel then
      raise exception 'Citerne % (%) incompatible avec le carburant de l''arrivage (%)', nom, cfuel, new.fuel;
    end if;
    -- Empêche une livraison qui dépasserait la capacité physique de la citerne
    -- (vérifiée sur le volume réellement déchargé, pas le volume commandé).
    if cur + new.volume_l > cap then
      raise exception 'Livraison impossible : dépasse la capacité de % (dispo: % L, déchargé: % L)', nom, (cap-cur), new.volume_l;
    end if;
    new.delivered_at := now();
    update public.cisterns set current_l=current_l+new.volume_l, updated_at=now() where id=new.cistern_id;
    insert into public.fuel_movements(cistern_id,kind,volume_l,source,ref_id,label)
      values (new.cistern_id,'entree',new.volume_l,'livraison',new.id,'Livraison '||new.supplier_name);
  end if;
  return new;
end $$;
drop trigger if exists trg_order_delivered on public.supplier_orders;
create trigger trg_order_delivered before update on public.supplier_orders
  for each row execute function public.on_order_delivered();

-- 7) Dette soldée automatiquement quand totalement payée
create or replace function public.on_debt_payment() returns trigger language plpgsql as $$
declare paid numeric; tot numeric;
begin
  select coalesce(sum(amount),0) into paid from public.debt_payments where debt_id=new.debt_id;
  select total_amount into tot from public.debts where id=new.debt_id;
  if paid >= tot then update public.debts set status='soldee' where id=new.debt_id; end if;
  return new;
end $$;
drop trigger if exists trg_debt_payment on public.debt_payments;
create trigger trg_debt_payment after insert on public.debt_payments
  for each row execute function public.on_debt_payment();

-- 8) Augmentation de salaire : historique + notif
create or replace function public.on_salary_change() returns trigger language plpgsql as $$
begin
  if new.base_salary is distinct from old.base_salary or new.base_salary_usd is distinct from old.base_salary_usd then
    insert into public.salary_history(pompiste_id,old_salary,new_salary,old_salary_usd,new_salary_usd,changed_by)
      values (new.id,old.base_salary,new.base_salary,old.base_salary_usd,new.base_salary_usd,auth.uid());
    if (new.base_salary>old.base_salary or new.base_salary_usd>old.base_salary_usd) and new.user_id is not null then
      insert into public.notifications(user_id,type,title,body,meta)
      values (new.user_id,'augmentation_salaire','🎉 Salaire augmenté !',
              'Votre salaire de base : '||new.base_salary||' FC + '||new.base_salary_usd||' USD.',
              jsonb_build_object('fc',new.base_salary,'usd',new.base_salary_usd));
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_salary_change on public.pompiste_profiles;
create trigger trg_salary_change before update on public.pompiste_profiles
  for each row execute function public.on_salary_change();

-- 9) CAPITAL = Caisse + Valeur Stock + Dettes recouvrables (snapshot du jour)
-- Capital = Argent en Caisse + Valeur Stock + Commandes en cours (les dettes
-- clients NE sont PLUS incluses — ce sont des créances, pas de l'argent réel ;
-- `debts` reste calculé/stocké pour historique mais exclu de la somme `capital`).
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

create or replace function public.trg_snapshot_capital() returns trigger language plpgsql as $$
begin perform public.snapshot_capital(); return null; end $$;
drop trigger if exists trg_cap_reports on public.reports;
create trigger trg_cap_reports after insert or update on public.reports for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_orders on public.supplier_orders;
create trigger trg_cap_orders after insert or update on public.supplier_orders for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_expenses on public.expenses;
create trigger trg_cap_expenses after insert or update or delete on public.expenses for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_payments on public.debt_payments;
create trigger trg_cap_payments after insert on public.debt_payments for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_cash on public.cash_entries;
create trigger trg_cap_cash after insert or update or delete on public.cash_entries for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_exchanges on public.currency_exchanges;
create trigger trg_cap_exchanges after insert or update or delete on public.currency_exchanges for each statement execute function public.trg_snapshot_capital();
drop trigger if exists trg_cap_salary on public.salary_payments;
create trigger trg_cap_salary after insert or update or delete on public.salary_payments for each statement execute function public.trg_snapshot_capital();

-- RPC : suppression d'une commande fournisseur (rollback stock si livrée)
create or replace function public.delete_order(p_order_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare o record;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into o from public.supplier_orders where id = p_order_id;
  if not found then return; end if;
  if o.status = 'livre' then
    update public.cisterns set current_l = greatest(0, current_l - o.volume_l), updated_at = now()
      where id = o.cistern_id;
    delete from public.fuel_movements where ref_id = p_order_id and source = 'livraison';
  end if;
  delete from public.supplier_orders where id = p_order_id;
  perform public.snapshot_capital();
end $$;

-- RPC : livraison (totale ou PARTIELLE) d'une commande fournisseur (réservé Admin)
-- p_delivered_volume : quantité réellement déchargée (<= volume_l commandé).
--   - Si = volume_l           -> livraison complète, statut 'livre'.
--   - Si < volume_l ET p_keep_residual=false -> le reste est ANNULÉ ; la
--     commande (réduite au volume livré, prix pro-raté) passe 'livre'/clôturée.
--   - Si < volume_l ET p_keep_residual=true  -> la commande d'origine (réduite
--     au volume livré, prix pro-raté) passe 'partielle' ; une NOUVELLE commande
--     'en_cours' est créée pour le reliquat (volume + prix restants).
-- Le trigger on_order_delivered() incrémente la citerne du volume RÉELLEMENT
-- déchargé (new.volume_l après réduction, dans le même UPDATE).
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

  -- Réduit la commande au volume réellement livré (déclenche on_order_delivered
  -- avec new.volume_l déjà égal à p_delivered_volume) et pro-rate son prix.
  update public.supplier_orders
    set volume_l = p_delivered_volume, purchase_price = v_delivered_price,
        delivered_volume_l = p_delivered_volume, status = v_status
    where id = p_order_id;

  -- Reliquat conservé : nouvelle commande 'en_cours' pour le volume restant.
  if not v_full and p_keep_residual then
    insert into public.supplier_orders
      (supplier_name, fuel, cistern_id, volume_l, purchase_price, deposit, status, order_date, parent_order_id)
    values
      (o.supplier_name, o.fuel, o.cistern_id, o.volume_l - p_delivered_volume,
       o.purchase_price - v_delivered_price, 0, 'en_cours', current_date, o.id);
  end if;

  perform public.snapshot_capital();
end $$;

-- RPC : petite livraison express (réservé Admin) — injecte directement du
-- carburant dans une citerne, sans bookkeeping fournisseur/commande.
create or replace function public.quick_delivery(
  p_cistern_id text, p_volume numeric, p_motif text default ''
) returns void language plpgsql security definer set search_path = public as $$
declare cit record; v_label text;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  if p_volume is null or p_volume <= 0 then raise exception 'Volume invalide.'; end if;
  select * into cit from public.cisterns where id = p_cistern_id;
  if not found then raise exception 'Citerne introuvable.'; end if;
  if cit.current_l + p_volume > cit.capacity_l then
    raise exception 'Livraison impossible : dépasse la capacité de % (dispo: % L, livraison: % L)', cit.name, (cit.capacity_l - cit.current_l), p_volume;
  end if;

  update public.cisterns set current_l = current_l + p_volume, updated_at = now() where id = p_cistern_id;
  v_label := case when coalesce(trim(p_motif), '') <> '' then 'Livraison express — ' || trim(p_motif) else 'Livraison express' end;
  insert into public.fuel_movements(cistern_id, kind, volume_l, source, ref_id, label)
    values (p_cistern_id, 'entree', p_volume, 'livraison', null, v_label);

  perform public.snapshot_capital();
end $$;

-- RPC : paiement officiel d'un salaire (réservé Admin)
create or replace function public.pay_salary(
  p_pompiste_id uuid, p_mois text, p_date date, p_temps numeric, p_unite text, p_fc numeric, p_usd numeric
) returns void language plpgsql security definer set search_path = public as $$
declare puser uuid;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  insert into public.salary_payments(pompiste_id, mois_concerne, date_paiement, temps_travail, temps_unite, montant_paye_fc, montant_paye_usd, valide_par)
    values (p_pompiste_id, p_mois, coalesce(p_date, current_date), coalesce(p_temps, 0),
            coalesce(p_unite, 'jours'), coalesce(p_fc, 0), coalesce(p_usd, 0), auth.uid());
  update public.pompiste_profiles set cumul_manquants_mois = 0 where id = p_pompiste_id returning user_id into puser;
  if puser is not null then
    insert into public.notifications(user_id, type, title, body, meta)
    values (puser, 'info', '💰 Salaire versé',
      'Votre salaire pour le mois de ' || p_mois || ' a été versé le ' || coalesce(p_date, current_date)
        || '. Temps enregistré : ' || coalesce(p_temps, 0) || ' ' || coalesce(p_unite, 'jours') || '.',
      jsonb_build_object('fc', p_fc, 'usd', p_usd, 'mois', p_mois));
  end if;
  perform public.snapshot_capital();
end $$;

-- Vue paie : net = base - cumul manquants
create or replace view public.v_payroll with (security_invoker = on) as
  select id, display_name, base_salary, cumul_manquants_mois,
         (base_salary - cumul_manquants_mois) as net_a_payer
  from public.pompiste_profiles where active;

-- 10) Auto-création du profil à chaque inscription Supabase Auth. Rôle le moins
--     privilégié : sans fiche liée, un « pompiste » ne lit aucune donnée.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.users (id, email, full_name, role)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)), 'pompiste')
  on conflict (id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();


-- ###### rls.sql ######
-- =====================================================================
--  STATION KKC OIL — Row-Level Security v2
--  Pompiste = HERMÉTIQUE aux menus financiers (ne voit que SES rapports).
--  À exécuter APRÈS schema.sql.
-- =====================================================================

create or replace function public.current_role() returns user_role
language sql stable security definer set search_path=public as $$ select role from public.users where id=auth.uid() $$;
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path=public as $$ select coalesce((select role='admin' from public.users where id=auth.uid()),false) $$;
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path=public as $$ select coalesce((select role in ('admin','viewer') from public.users where id=auth.uid()),false) $$;
create or replace function public.my_pompiste_id() returns uuid
language sql stable security definer set search_path=public as $$ select id from public.pompiste_profiles where user_id=auth.uid() $$;

alter table public.users               enable row level security;
alter table public.pompiste_profiles   enable row level security;
alter table public.salary_history      enable row level security;
alter table public.salary_payments     enable row level security;
alter table public.cisterns            enable row level security;
alter table public.pumps               enable row level security;
alter table public.fuel_movements      enable row level security;
alter table public.expense_categories  enable row level security;
alter table public.reports             enable row level security;
alter table public.report_pump_readings enable row level security;
alter table public.expenses            enable row level security;
alter table public.debts               enable row level security;
alter table public.debt_payments       enable row level security;
alter table public.supplier_orders     enable row level security;
alter table public.cash_entries        enable row level security;
alter table public.currency_exchanges  enable row level security;
alter table public.daily_closings      enable row level security;
alter table public.capital_history     enable row level security;
alter table public.stock_logs          enable row level security;
alter table public.announcements       enable row level security;
alter table public.settings            enable row level security;
alter table public.landing_page_content enable row level security;
alter table public.notifications       enable row level security;

-- users / RH
create policy users_read on public.users for select using (id=auth.uid() or public.is_staff());
create policy users_admin on public.users for all using (public.is_admin()) with check (public.is_admin());
create policy pp_read on public.pompiste_profiles for select using (public.is_staff() or user_id=auth.uid());
create policy pp_admin on public.pompiste_profiles for all using (public.is_admin()) with check (public.is_admin());
create policy sh_read on public.salary_history for select using (public.is_staff() or pompiste_id=public.my_pompiste_id());
create policy sh_admin on public.salary_history for all using (public.is_admin()) with check (public.is_admin());
-- PAIES : staff (admin+viewer) + le pompiste concerné en lecture ; admin en écriture
create policy salpay_read on public.salary_payments for select using (public.is_staff() or pompiste_id=public.my_pompiste_id());
create policy salpay_admin on public.salary_payments for all using (public.is_admin()) with check (public.is_admin());

-- INFRASTRUCTURE : admin + viewer en lecture, admin en écriture (pompiste = AUCUN accès)
create policy cist_read on public.cisterns for select using (public.is_staff());
create policy cist_admin on public.cisterns for all using (public.is_admin()) with check (public.is_admin());
create policy pump_read on public.pumps for select using (public.is_staff());
create policy pump_admin on public.pumps for all using (public.is_admin()) with check (public.is_admin());
create policy mov_read on public.fuel_movements for select using (public.is_staff());
create policy mov_admin on public.fuel_movements for all using (public.is_admin()) with check (public.is_admin());

-- CAISSE & DÉPENSES : admin écrit · viewer (auditeur) lit dépenses+catégories · pompiste aucun accès
create policy cat_admin on public.expense_categories for all using (public.is_admin()) with check (public.is_admin());
create policy cat_read on public.expense_categories for select using (public.is_staff());
create policy exp_admin on public.expenses for all using (public.is_admin()) with check (public.is_admin());
create policy exp_read on public.expenses for select using (public.is_staff());
create policy cash_admin on public.cash_entries for all using (public.is_admin()) with check (public.is_admin());
create policy cash_read on public.cash_entries for select using (public.is_staff());
create policy exchange_admin on public.currency_exchanges for all using (public.is_admin()) with check (public.is_admin());
create policy exchange_read on public.currency_exchanges for select using (public.is_staff());
-- CLÔTURES : admin écrit, admin+viewer lisent
create policy closing_read on public.daily_closings for select using (public.is_staff());
create policy closing_admin on public.daily_closings for all using (public.is_admin()) with check (public.is_admin());

-- RAPPORTS : admin (tout) · viewer (lecture) · pompiste (SES rapports validés)
create policy reports_read on public.reports for select
  using (public.is_staff() or (pompiste_id=public.my_pompiste_id() and status='valide'));
create policy reports_admin on public.reports for all using (public.is_admin()) with check (public.is_admin());
create policy readings_read on public.report_pump_readings for select
  using (exists (select 1 from public.reports r where r.id=report_id
                 and (public.is_staff() or (r.pompiste_id=public.my_pompiste_id() and r.status='valide'))));
create policy readings_admin on public.report_pump_readings for all using (public.is_admin()) with check (public.is_admin());

-- DETTES & COMMANDES : admin écrit · viewer (auditeur) lit (nécessaire pour
-- que son Capital — composant partagé avec l'admin — calcule la même chose)
create policy debts_admin on public.debts for all using (public.is_admin()) with check (public.is_admin());
create policy debts_read on public.debts for select using (public.is_staff());
create policy dpay_admin on public.debt_payments for all using (public.is_admin()) with check (public.is_admin());
create policy dpay_read on public.debt_payments for select using (public.is_staff());
create policy orders_admin on public.supplier_orders for all using (public.is_admin()) with check (public.is_admin());
create policy orders_read on public.supplier_orders for select using (public.is_staff());

-- CAPITAL : admin + viewer en lecture, admin en écriture (via triggers)
create policy cap_read on public.capital_history for select using (public.is_staff());
create policy cap_admin on public.capital_history for all using (public.is_admin()) with check (public.is_admin());

-- DOUBLE SÉCURISATION STOCK : admin + viewer lecture, admin écriture
create policy stocklog_read on public.stock_logs for select using (public.is_staff());
create policy stocklog_admin on public.stock_logs for all using (public.is_admin()) with check (public.is_admin());

-- COMMUNIQUÉS : lecture TOUS les rôles connectés, écriture admin
create policy ann_read on public.announcements for select using (auth.uid() is not null);
create policy ann_admin on public.announcements for all using (public.is_admin()) with check (public.is_admin());

-- PARAMÈTRES : lecture tous connectés (prix), écriture admin
create policy set_read on public.settings for select using (auth.uid() is not null);
create policy set_admin on public.settings for all using (public.is_admin()) with check (public.is_admin());

-- CMS VITRINE : lecture PUBLIQUE (visiteurs anonymes), écriture admin
create policy land_read on public.landing_page_content for select using (true);
create policy land_admin on public.landing_page_content for all using (public.is_admin()) with check (public.is_admin());

-- NOTIFICATIONS
create policy notif_read on public.notifications for select using (user_id=auth.uid() or public.is_admin());
create policy notif_update on public.notifications for update using (user_id=auth.uid());
create policy notif_insert on public.notifications for insert with check (public.is_admin() or user_id=auth.uid());

-- STORAGE : bucket « landing » (images du CMS vitrine)
insert into storage.buckets (id, name, public) values ('landing','landing',true)
  on conflict (id) do nothing;
drop policy if exists "landing public read" on storage.objects;
create policy "landing public read" on storage.objects for select using (bucket_id='landing');
drop policy if exists "landing admin write" on storage.objects;
create policy "landing admin write" on storage.objects for all
  using (bucket_id='landing' and public.is_admin())
  with check (bucket_id='landing' and public.is_admin());

-- STORAGE : bucket « station-media-attachments » (pièces jointes des communiqués)
insert into storage.buckets (id, name, public, file_size_limit)
  values ('station-media-attachments','station-media-attachments',true,52428800)
  on conflict (id) do update set public=true, file_size_limit=52428800;
drop policy if exists "media public read" on storage.objects;
create policy "media public read" on storage.objects for select using (bucket_id='station-media-attachments');
drop policy if exists "media admin write" on storage.objects;
create policy "media admin write" on storage.objects for all
  using (bucket_id='station-media-attachments' and public.is_admin())
  with check (bucket_id='station-media-attachments' and public.is_admin());

-- REALTIME
do $$ begin
  alter publication supabase_realtime add table public.reports, public.cisterns,
    public.pompiste_profiles, public.debts, public.supplier_orders,
    public.capital_history, public.fuel_movements, public.notifications,
    public.announcements, public.stock_logs, public.settings, public.landing_page_content,
    public.cash_entries, public.currency_exchanges, public.daily_closings, public.salary_payments;
exception when others then null; end $$;


-- ###### seed.sql ######
-- =====================================================================
--  STATION KKC OIL — Données de référence (à exécuter après rls.sql)
--  DÉPART PROPRE : infrastructure (3 citernes VIDES + 4 pompes) +
--  catégories de dépenses + 1 fiche pompiste de départ. Aucune donnée de démo.
--  L'admin saisit ensuite le stock réel, les pompistes, les rapports, etc.
-- =====================================================================

-- Citernes vides : niveau réel à enregistrer via relevé physique ou 1re livraison.
insert into public.cisterns (id, name, fuel, capacity_l, current_l, sale_price_fc) values
  ('cit-gasoil', 'Citerne Gasoil',  'gasoil', 30000, 0, 2430),
  ('cit-super1', 'Citerne Super 1', 'super',  30000, 0, 2440),
  ('cit-super2', 'Citerne Super 2', 'super',  30000, 0, 2440)
on conflict (id) do nothing;

insert into public.pumps (id, label, fuel, cistern_id) values
  ('p1', 'Pompe 1 — Gasoil', 'gasoil', 'cit-gasoil'),
  ('p2', 'Pompe 2 — Super',  'super',  'cit-super1'),
  ('p3', 'Pompe 3 — Super',  'super',  'cit-super1'),
  ('p4', 'Pompe 4 — Super',  'super',  'cit-super2')
on conflict (id) do nothing;

insert into public.expense_categories (name, color) values
  ('Transport', '#22c55e'),
  ('Consommation Groupe', '#14b8a6'),
  ('RH / Primes', '#10b981'),
  ('Maintenance Pompes', '#f59e0b'),
  ('Taxes & Impôts', '#fb7185'),
  ('Factures Électricité', '#38bdf8'),
  ('Divers', '#a78bfa')
on conflict do nothing;

-- Une fiche pompiste de départ (reliée plus tard au compte « jean@kkc.cd » via auth_link.sql).
-- L'admin ajoute/renomme les autres dans Paramètres → Fiches employés.
insert into public.pompiste_profiles (display_name, base_salary, cumul_manquants_mois, phone)
values ('Pompiste 1', 0, 0, '')
on conflict do nothing;


-- ###### migration_delete_rollback.sql ######
-- =====================================================================
--  STATION KKC OIL — Migration : suppression rapport/clôture + rollback
--  Fonctions RPC transactionnelles (réservées Admin) qui ANNULENT les
--  impacts d'un rapport clôturé : ré-injection du stock, annulation du
--  manquant RH, détachement/recalcul des clôtures, recalcul du capital.
--  À exécuter UNE FOIS dans le SQL Editor. Idempotent.
-- =====================================================================

-- 1) SUPPRESSION D'UN RAPPORT (avec rollback en cascade) ---------------
create or replace function public.delete_report(p_report_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r record; rd record; d record; ids uuid[];
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into r from public.reports where id = p_report_id;
  if not found then return; end if;

  -- Si le rapport était clôturé : on annule ses impacts physiques/RH.
  if r.closed then
    for rd in select cistern_id, sum(litrage) as vol from public.report_pump_readings
              where report_id = p_report_id and litrage > 0 group by cistern_id loop
      update public.cisterns set current_l = least(capacity_l, current_l + rd.vol), updated_at = now()
        where id = rd.cistern_id;
    end loop;
    delete from public.fuel_movements where ref_id = p_report_id and source = 'rapport';
    if r.manquant > 0 then
      update public.pompiste_profiles
        set cumul_manquants_mois = greatest(0, cumul_manquants_mois - r.manquant)
        where id = r.pompiste_id;
    end if;
  end if;

  -- Détache le rapport des clôtures qui le contenaient (recalcule leurs totaux).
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

  -- Supprime le rapport (cascade : report_pump_readings + expenses liées).
  delete from public.reports where id = p_report_id;
  perform public.snapshot_capital();
end $$;

-- 2) SUPPRESSION D'UNE CLÔTURE (ré-ouvre ses rapports) ----------------
create or replace function public.delete_closing(p_closing_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare d record; rid uuid; r record; rd record;
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;
  select * into d from public.daily_closings where id = p_closing_id;
  if not found then return; end if;

  for rid in select (jsonb_array_elements_text(d.report_ids))::uuid loop
    select * into r from public.reports where id = rid and closed;
    if found then
      for rd in select cistern_id, sum(litrage) as vol from public.report_pump_readings
                where report_id = rid and litrage > 0 group by cistern_id loop
        update public.cisterns set current_l = least(capacity_l, current_l + rd.vol), updated_at = now()
          where id = rd.cistern_id;
      end loop;
      delete from public.fuel_movements where ref_id = rid and source = 'rapport';
      if r.manquant > 0 then
        update public.pompiste_profiles
          set cumul_manquants_mois = greatest(0, cumul_manquants_mois - r.manquant)
          where id = r.pompiste_id;
      end if;
      update public.reports set closed = false, closed_at = null where id = rid; -- repasse « en cours »
    end if;
  end loop;

  delete from public.daily_closings where id = p_closing_id;
  perform public.snapshot_capital();
end $$;


-- ###### migration_reset_data.sql ######
-- =====================================================================
--  STATION KKC OIL — Migration : Réinitialisation des données (Admin)
--
--  Nouvelle fonction RPC `reset_station_data()` (bouton dans Paramètres) :
--  vide TOUT l'historique transactionnel et remet les citernes à 0L.
--
--  CONSERVE : comptes (users/pompiste_profiles — juste le cumul manquants
--  remis à 0), pompes/citernes (définitions), prix/réglages (settings),
--  catégories de dépenses, contenu du site vitrine (landing_page_content).
--
--  Réservé Admin (même garde `is_admin()` que delete_report/delete_order).
--  Action IRRÉVERSIBLE — confirmée côté UI avant l'appel (Paramètres).
--
--  NOTE : comme delete_report/delete_closing/delete_order/quick_delivery,
--  cette fonction vit uniquement ici (pas dans schema.sql) — gap connu du
--  schéma "fresh install", déjà signalé pour une passe de nettoyage future.
--
--  À exécuter UNE FOIS dans le SQL Editor. Idempotent (create or replace).
-- =====================================================================

create or replace function public.reset_station_data() returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Action réservée à l''administrateur.'; end if;

  -- `where true` : ce projet Supabase impose une clause WHERE sur tout
  -- DELETE/UPDATE (garde anti-suppression-massive, active même dans une
  -- fonction) — where true ne filtre rien, juste satisfait la garde.
  delete from public.reports where true;          -- cascade : report_pump_readings, expenses(report_id), debts(report_id->debt_payments)
  delete from public.expenses where true;         -- dépenses hors-rapport restantes
  delete from public.debts where true;            -- dettes hors-rapport restantes (cascade debt_payments)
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

  update public.cisterns set current_l = 0, updated_at = now() where true;
  update public.pompiste_profiles set cumul_manquants_mois = 0 where true;

  perform public.snapshot_capital();
end $$;


-- ###### migration_security_hardening.sql ######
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


-- =====================================================================
--  FOURNISSEURS + COMMANDES PAYÉES À LA COMMANDE
--  À exécuter UNE fois dans Supabase > SQL Editor. Ré-exécutable sans risque.
--  * Une nouvelle commande sort aussitôt son prix TOTAL de la caisse.
--  * Répertoire des fournisseurs avec note de 1 à 5 étoiles, rempli avec les
--    fournisseurs de vos commandes existantes.
--  Les montants des commandes déjà enregistrées ne sont PAS modifiés.
-- =====================================================================
begin;

-- 1) Répertoire des fournisseurs (note 0 = pas encore noté).
create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (trim(name) <> ''),
  phone text not null default '',
  address text not null default '',
  note text not null default '',
  rating smallint not null default 0 check (rating between 0 and 5),
  created_at timestamptz not null default now()
);
create unique index if not exists suppliers_name_key on public.suppliers (lower(trim(name)));

alter table public.suppliers enable row level security;
revoke all on public.suppliers from anon;
grant select, insert, update, delete on public.suppliers to authenticated, service_role;
drop policy if exists suppliers_admin on public.suppliers;
create policy suppliers_admin on public.suppliers for all using (public.is_admin()) with check (public.is_admin());
drop policy if exists suppliers_read on public.suppliers;
create policy suppliers_read on public.suppliers for select using (public.is_staff());

-- 2) Lien commande -> fournisseur. Le répertoire n'est pré-rempli qu'à la
--    première exécution (un fournisseur supprimé ensuite ne revient pas).
do $$ begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'supplier_orders' and column_name = 'supplier_id') then
    alter table public.supplier_orders
      add column supplier_id uuid references public.suppliers (id) on delete set null;
    insert into public.suppliers (name)
      select distinct on (lower(trim(supplier_name))) trim(supplier_name)
      from public.supplier_orders where trim(supplier_name) <> ''
      order by lower(trim(supplier_name)), order_date desc
      on conflict do nothing;
    update public.supplier_orders o set supplier_id = s.id
      from public.suppliers s where lower(trim(s.name)) = lower(trim(o.supplier_name));
  end if;
end $$;
create index if not exists idx_orders_supplier on public.supplier_orders (supplier_id);

-- 3) Nouvelle commande : payée en totalité, fournisseur ajouté au répertoire
--    s'il est nouveau. Un reliquat hérite de sa commande d'origine.
create or replace function public.on_order_created() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.parent_order_id is not null then
    select supplier_id into new.supplier_id from public.supplier_orders where id = new.parent_order_id;
    return new;
  end if;
  new.supplier_name := trim(new.supplier_name);
  if new.supplier_name = '' then raise exception 'Indiquez le nom du fournisseur.'; end if;
  if coalesce(new.purchase_price, 0) <= 0 then
    raise exception 'Indiquez le prix d''achat total : il est déduit de la caisse dès la commande.';
  end if;
  new.deposit := new.purchase_price;
  insert into public.suppliers (name) values (new.supplier_name) on conflict do nothing;
  select id, name into new.supplier_id, new.supplier_name
    from public.suppliers where lower(trim(name)) = lower(new.supplier_name);
  return new;
end $$;
drop trigger if exists trg_order_created on public.supplier_orders;
create trigger trg_order_created before insert on public.supplier_orders
  for each row execute function public.on_order_created();

-- 4) Fournisseur renommé : ses commandes suivent.
create or replace function public.on_supplier_renamed() returns trigger
language plpgsql set search_path = public as $$
begin
  update public.supplier_orders set supplier_name = new.name where supplier_id = new.id;
  return null;
end $$;
drop trigger if exists trg_supplier_renamed on public.suppliers;
create trigger trg_supplier_renamed after update of name on public.suppliers
  for each row when (old.name is distinct from new.name) execute function public.on_supplier_renamed();

commit;

-- CONTRÔLE (lecture seule)
select 'Fournisseurs dans le répertoire' as controle, count(*) as nombre from public.suppliers
union all
select 'Anciennes commandes en cours non payées en totalité (le reste sortira à la livraison)', count(*)
  from public.supplier_orders where status = 'en_cours' and deposit < purchase_price;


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

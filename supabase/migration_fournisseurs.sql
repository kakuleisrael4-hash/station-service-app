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

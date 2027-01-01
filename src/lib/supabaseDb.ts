// =====================================================================
//  Adaptateur Supabase (Postgres + Realtime + RLS).
//  Activé quand VITE_SUPABASE_URL/ANON_KEY sont définis. La logique métier
//  (totaux, décrément/incrément citernes, cumul RH, capital) vit dans les
//  triggers SQL ; ici on orchestre les écritures.
// =====================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppUser, PumpReading, Report } from '@/types';
import type { NewCashDebtInput, NewDebtInput, NewExpenseInput, NewOrderInput, StationDB, StationData } from './db';
import { getSupabase } from './supabaseClient';
import { DEFAULT_LANDING, normalizeLanding } from '@/constants';
import { fileToBlob } from './files';
import { todayISO } from './format';

const n = (v: unknown) => (v == null ? 0 : Number(v));

const TIMEOUT_MS = 20_000;

/** Supabase renvoie ses erreurs au lieu de les lever : à appliquer à toute écriture. */
function must<T extends { error: { message: string } | null }>(res: T): T {
  if (res.error) throw new Error(res.error.message);
  return res;
}

/** Lecture avec délai maximal. Les nouvelles tentatives sont déjà faites par
 *  postgrest-js (lectures seulement : rejouer une écriture la doublerait). */
const read = <T,>(query: (signal: AbortSignal) => PromiseLike<T>): PromiseLike<T> => query(AbortSignal.timeout(TIMEOUT_MS));

function mapReport(row: any, readings: any[], expenses: any[]): Report {
  return {
    id: row.id,
    pompiste_id: row.pompiste_id,
    author_id: row.author_id,
    report_date: row.report_date,
    pump_readings: readings
      .filter((r) => r.report_id === row.id)
      .map((r): PumpReading => ({
        pump_id: r.pump_id, fuel: r.fuel, cistern_id: r.cistern_id,
        index_open: n(r.index_open), index_close: n(r.index_close),
        litrage: n(r.litrage), unit_price: n(r.unit_price), montant: n(r.montant),
        rc_liters: n(r.rc_liters),
      })),
    manquant: n(row.manquant),
    taux_journalier: n(row.taux_journalier),
    total_usd: n(row.total_usd),
    billetage: row.billetage ?? {},
    expenses: expenses
      .filter((e) => e.report_id === row.id)
      .map((e) => ({ id: e.id, category_id: e.category_id, description: e.description, amount: n(e.amount), amount_usd: n(e.amount_usd), currency: e.currency ?? 'FC', amount_fc: n(e.amount_fc ?? e.amount), date: e.date, report_id: e.report_id })),
    auto_score: row.auto_score,
    final_stars: row.final_stars,
    admin_comment: row.admin_comment,
    essence_litrage: n(row.essence_litrage),
    essence_montant: n(row.essence_montant),
    gasoil_litrage: n(row.gasoil_litrage),
    gasoil_montant: n(row.gasoil_montant),
    total_depenses: n(row.total_depenses),
    total_dettes: n(row.total_dettes),
    total_a_remettre: n(row.total_a_remettre),
    total_billetage_fc: n(row.total_billetage_fc),
    total_usd_fc: n(row.total_usd_fc),
    total_encaisse: n(row.total_encaisse),
    ecart: n(row.ecart),
    montant_ecart: n(row.montant_ecart ?? row.ecart),
    decision_imputation: row.decision_imputation ?? 'aucun',
    benefice: n(row.benefice),
    status: row.status,
    closed: !!row.closed,
    closed_at: row.closed_at,
    validated_at: row.validated_at,
    created_at: row.created_at,
  };
}

export function createSupabaseDb(url: string, key: string): StationDB {
  const sb: SupabaseClient = getSupabase(url, key);

  async function fetchProfile(id: string, email: string): Promise<AppUser> {
    const { data } = await sb.from('users').select('*').eq('id', id).single();
    const { data: pp } = await sb.from('pompiste_profiles').select('id').eq('user_id', id).maybeSingle();
    return { id, email: data?.email ?? email, full_name: data?.full_name ?? email, role: data?.role ?? 'pompiste', avatar_url: data?.avatar_url, pompiste_id: pp?.id ?? null };
  }

  return {
    isMock: false,

    async getSession() {
      const { data: { session } } = await sb.auth.getSession();
      if (!session) return null;
      const { data, error } = await sb.auth.getUser();
      // Réseau coupé : la session locale suffit à garder l'écran ouvert, les
      // données restent protégées par la RLS côté serveur.
      const user = data.user ?? (error?.name === 'AuthRetryableFetchError' ? session.user : null);
      return user ? fetchProfile(user.id, user.email ?? '') : null;
    },
    async signIn(email, password) {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error || !data.user) throw new Error(error?.message ?? 'Connexion impossible.');
      return fetchProfile(data.user.id, data.user.email ?? email);
    },
    async signOut() { await sb.auth.signOut(); },

    async loadAll(opts): Promise<StationData> {
      // PostgREST plafonne chaque réponse (1000 lignes) : on enchaîne les pages
      // jusqu'au total annoncé. La clé unique en dernier tri évite doublons et trous.
      const all = async (table: string, order: [string, boolean][] = [], key = 'id'): Promise<{ data: any[] }> => {
        const rows: any[] = [];
        let total = 0;
        for (;;) {
          const { data, error, count } = await read((signal) => {
            let q = sb.from(table).select('*', rows.length ? undefined : { count: 'exact' });
            for (const [col, ascending] of order) q = q.order(col, { ascending });
            return q.order(key).range(rows.length, rows.length + 999).abortSignal(signal);
          });
          if (error) {
            if (opts?.strict) throw new Error(`Lecture de « ${table} » impossible : ${error.message}`);
            return { data: rows };
          }
          rows.push(...(data ?? []));
          if (count != null) total = count;
          if (!data?.length || rows.length >= total) return { data: rows };
        }
      };
      // Visiteur non connecté : seuls la vitrine et les prix de vente lui sont
      // accessibles, inutile d'interroger les tables protégées.
      const { data: { session } } = await sb.auth.getSession();
      const none = Promise.resolve({ data: [] as any[] });
      const guarded: typeof all = session ? all : () => none;
      const [users, pompistes, reports, readings, expenses, cisterns, pumps, movements, cats, debts, payments, orders, suppliers, cash, exch, closings, capital, stockLogs, announcements, settingsRow, notifs, salary, salaryPays, landingRow, staffOps, staffDetails] =
        await Promise.all([
          guarded('users'),
          guarded('pompiste_profiles', [['display_name', true]]),
          guarded('reports', [['report_date', false]]),
          guarded('report_pump_readings'),
          guarded('expenses', [['date', false]]),
          guarded('cisterns', [['name', true]]),
          guarded('pumps', [['label', true]]),
          guarded('fuel_movements', [['created_at', false]]),
          guarded('expense_categories', [['name', true]]),
          guarded('debts', [['date', false]]),
          guarded('debt_payments'),
          guarded('supplier_orders', [['order_date', false]]),
          guarded('suppliers', [['name', true]]),
          guarded('cash_entries', [['date', false]]),
          guarded('currency_exchanges', [['date', false]]),
          guarded('daily_closings', [['date', false], ['closed_at', false]]),
          guarded('capital_history', [], 'date'),
          guarded('stock_logs', [['created_at', false]]),
          guarded('announcements', [['created_at', false]]),
          read<any>((signal) => (session ? sb.from('settings').select('*').limit(1).abortSignal(signal).maybeSingle() : sb.rpc('public_prices').abortSignal(signal))),
          guarded('notifications', [['created_at', false]]),
          guarded('salary_history', [['changed_at', false]]),
          guarded('salary_payments', [['date_paiement', false]]),
          read<any>((signal) => sb.from('landing_page_content').select('*').limit(1).abortSignal(signal).maybeSingle()),
          // Tables absentes tant que migration_personnel.sql n'est pas passée :
          // le reste de l'application doit continuer à se charger.
          ...[guarded('staff_operations', [['date', false], ['created_at', false]]), guarded('staff_details', [], 'staff_id')].map((q) =>
            q.catch((e: Error) => {
              if (/could not find the table|does not exist/i.test(e.message)) return { data: [] as any[], missing: true };
              throw e;
            })),
        ]);
      if (opts?.strict && landingRow.error) throw new Error(`Lecture de la vitrine impossible : ${landingRow.error.message}`);
      if (opts?.strict && session && settingsRow.error) throw new Error(`Lecture des paramètres impossible : ${settingsRow.error.message}`);
      const s = settingsRow.data as any;
      const l = landingRow.data as any;
      return {
        users: (users.data ?? []) as any,
        pompistes: (pompistes.data ?? []).map((p: any) => ({ ...p, base_salary: n(p.base_salary), base_salary_usd: n(p.base_salary_usd), cumul_manquants_mois: n(p.cumul_manquants_mois), cumul_avances_fc: n(p.cumul_avances_fc), cumul_avances_usd: n(p.cumul_avances_usd), poste: p.poste ?? 'Pompiste' })) as any,
        reports: (reports.data ?? []).map((r: any) => mapReport(r, readings.data ?? [], expenses.data ?? [])),
        cisterns: (cisterns.data ?? []).map((c: any) => ({ ...c, capacity_l: n(c.capacity_l), current_l: n(c.current_l), fond_l: n(c.fond_l), sale_price_fc: n(c.sale_price_fc) })) as any,
        pumps: (pumps.data ?? []) as any,
        fuelMovements: (movements.data ?? []).map((m: any) => ({ ...m, volume_l: n(m.volume_l) })) as any,
        expenseCategories: (cats.data ?? []) as any,
        expenses: (expenses.data ?? []).map((e: any) => ({ ...e, amount: n(e.amount), amount_usd: n(e.amount_usd), amount_fc: n(e.amount_fc ?? e.amount), currency: e.currency ?? 'FC' })) as any,
        debts: (debts.data ?? []).map((d: any) => ({ ...d, liters: n(d.liters), total_amount: n(d.total_amount), currency: d.currency ?? 'FC' })) as any,
        debtPayments: (payments.data ?? []).map((p: any) => ({ ...p, amount: n(p.amount), currency: p.currency ?? 'FC' })) as any,
        supplierOrders: (orders.data ?? []).map((o: any) => ({ ...o, volume_l: n(o.volume_l), purchase_price: n(o.purchase_price), deposit: n(o.deposit) })) as any,
        suppliers: (suppliers.data ?? []).map((s: any) => ({ ...s, rating: n(s.rating) })) as any,
        cashEntries: (cash.data ?? []).map((c: any) => ({ ...c, amount: n(c.amount) })) as any,
        currencyExchanges: (exch.data ?? []).map((e: any) => ({ ...e, amount: n(e.amount), amount_to: n(e.amount_to), rate: n(e.rate) })) as any,
        dailyClosings: (closings.data ?? []).map((d: any) => ({ ...d, report_ids: d.report_ids ?? [], report_count: n(d.report_count), total_super_l: n(d.total_super_l), total_gasoil_l: n(d.total_gasoil_l), total_volume_l: n(d.total_volume_l), total_encaisse: n(d.total_encaisse), total_benefice: n(d.total_benefice) })) as any,
        capitalHistory: (capital.data ?? []).map((c: any) => ({ ...c, caisse: n(c.caisse), stock_value: n(c.stock_value), orders_value: n(c.orders_value), capital: n(c.capital) })) as any,
        stockLogs: (stockLogs.data ?? []).map((l: any) => ({ ...l, theoretical_l: n(l.theoretical_l), physical_l: n(l.physical_l), ecart: n(l.ecart) })) as any,
        announcements: (announcements.data ?? []) as any,
        settings: {
          essence_price: n(s?.essence_price) || 2440,
          gasoil_price: n(s?.gasoil_price) || 2430,
          essence_buy_price: n(s?.essence_buy_price) || 2200,
          gasoil_buy_price: n(s?.gasoil_buy_price) || 2200,
          taux_journalier: n(s?.taux_journalier) || 2850,
          updated_at: s?.updated_at ?? new Date().toISOString(),
        },
        landing: l ? normalizeLanding({
          hero_title: l.hero_title ?? DEFAULT_LANDING.hero_title,
          hero_slogan: l.hero_slogan ?? DEFAULT_LANDING.hero_slogan,
          hero_bg_url: l.hero_bg_url ?? '',
          logo_url: l.logo_url ?? '',
          about_text: l.about_text ?? DEFAULT_LANDING.about_text,
          gallery: l.gallery ?? [],
          hours: l.hours ?? DEFAULT_LANDING.hours,
          phones: l.phones ?? DEFAULT_LANDING.phones,
          address: l.address ?? DEFAULT_LANDING.address,
          social: l.social ?? {},
          sections: l.sections ?? undefined,
          promo_text: l.promo_text ?? '',
          hero_mode: l.hero_mode ?? 'image',
          hero_video_url: l.hero_video_url ?? '',
          open_mode: l.open_mode ?? 'auto',
          closed_reason: l.closed_reason ?? '',
          open_from: l.open_from ?? '',
          open_to: l.open_to ?? '',
          updated_at: l.updated_at ?? new Date().toISOString(),
        }) : DEFAULT_LANDING,
        notifications: (notifs.data ?? []) as any,
        salaryHistory: (salary.data ?? []) as any,
        salaryPayments: (salaryPays.data ?? []).map((p: any) => ({ ...p, temps_travail: n(p.temps_travail), montant_paye_fc: n(p.montant_paye_fc), montant_paye_usd: n(p.montant_paye_usd), manquant_reporte_fc: n(p.manquant_reporte_fc), avance_retenue_fc: n(p.avance_retenue_fc), avance_retenue_usd: n(p.avance_retenue_usd), avance_reportee_fc: n(p.avance_reportee_fc), avance_reportee_usd: n(p.avance_reportee_usd) })) as any,
        staffOperations: staffOps.data.map((o: any) => ({ ...o, amount: n(o.amount) })) as any,
        staffDetails: staffDetails.data as any,
        fondReady: !cisterns.data?.length || 'fond_l' in cisterns.data[0],
        staffReady: !('missing' in staffOps),
      };
    },

    async createReport(draft, author): Promise<Report> {
      const debtsToInsert = draft.debts.filter((d) => d.total_amount > 0);
      // Une seule opération en base : tout est enregistré, ou rien.
      const rpc = await sb.rpc('create_report', { p: { ...draft, debts: debtsToInsert } });
      if (rpc.error?.code !== 'PGRST202') {
        must(rpc);
        const saved = await this.fetchReport(draft.id);
        if (!saved) throw new Error('Rapport enregistré, mais illisible : actualisez la page.');
        return saved;
      }
      // Repli tant que migration_fond_de_cuve.sql n'est pas passée.
      const { data: ins, error } = await sb.from('reports').insert({
        pompiste_id: draft.pompiste_id, author_id: author.id, report_date: draft.report_date,
        manquant: draft.manquant, taux_journalier: draft.taux_journalier, total_usd: draft.total_usd,
        billetage: draft.billetage, status: 'brouillon',
      }).select().single();
      if (error || !ins) throw new Error(error?.message ?? 'Création du rapport impossible.');

      try {
      must(await sb.from('report_pump_readings').insert(
        draft.pumps.map((p) => ({ report_id: ins.id, pump_id: p.pump_id, index_open: p.index_open, index_close: p.index_close, rc_liters: p.rc_liters || 0 })),
      ));
      if (draft.expenses.length) {
        must(await sb.from('expenses').insert(draft.expenses.map((e) => ({ report_id: ins.id, category_id: e.category_id, description: e.description, amount: e.amount || 0, amount_usd: e.amount_usd || 0, currency: 'FC', date: draft.report_date }))));
      }
      if (debtsToInsert.length) {
        must(await sb.from('debts').insert(debtsToInsert.map((d) => ({
          report_id: ins.id, client_name: d.client_name, phone: d.phone, fuel: d.fuel,
          liters: d.liters || 0, total_amount: d.total_amount, currency: d.currency, date: draft.report_date,
        }))));
      }
      const { data: upd, error: upErr } = await sb.from('reports')
        .update({
          status: 'valide', final_stars: draft.final_stars, admin_comment: draft.admin_comment,
          montant_ecart: draft.montant_ecart ?? 0, decision_imputation: draft.decision_imputation ?? 'aucun',
        })
        .eq('id', ins.id).select().single();
      if (upErr || !upd) throw new Error(upErr?.message ?? 'Validation refusée (billetage ≠ total ?).');

      const { data: readings } = await sb.from('report_pump_readings').select('*').eq('report_id', ins.id);
      const { data: exps } = await sb.from('expenses').select('*').eq('report_id', ins.id);
      return mapReport(upd, readings ?? [], exps ?? []);
      } catch (e) {
        // Un rapport incomplet (sans index ou sans dépenses) fausserait les
        // totaux : on retire le brouillon, l'admin peut réessayer.
        await sb.from('reports').delete().eq('id', ins.id).eq('status', 'brouillon');
        throw e;
      }
    },

    async closeDay(reportIds, date, relay) {
      if (!reportIds.length) return;
      const rpc = await sb.rpc('close_day', { p_report_ids: reportIds, p_date: date, p_relais: relay });
      if (rpc.error?.code !== 'PGRST202') { must(rpc); return; }
      // Repli tant que migration_fond_de_cuve.sql n'est pas passée.
      const { data: id } = must(await sb.rpc('close_day', { p_report_ids: reportIds }));
      must(await sb.from('daily_closings').update({ date }).eq('id', id));
    },
    async setClosingDate(closingId, date) {
      must(await sb.from('daily_closings').update({ date }).eq('id', closingId));
    },
    async deleteOrder(orderId) {
      // Fonction SQL transactionnelle : rollback stock si livrée + snapshot capital.
      const { error } = await sb.rpc('delete_order', { p_order_id: orderId });
      if (error) throw new Error(error.message);
    },
    async resetData() {
      // Fonction SQL transactionnelle : vide l'historique transactionnel,
      // remet les citernes à 0L, garde comptes/réglages/catégories/vitrine.
      const { error } = await sb.rpc('reset_station_data');
      if (error) throw new Error(error.message);
    },

    // ---- Lectures FRAÎCHES pour les exports PDF (jointures complètes au clic) ----
    async fetchReport(reportId) {
      const [{ data: row }, { data: readings }, { data: exps }] = await Promise.all([
        sb.from('reports').select('*').eq('id', reportId).maybeSingle(),
        sb.from('report_pump_readings').select('*').eq('report_id', reportId),
        sb.from('expenses').select('*').eq('report_id', reportId),
      ]);
      return row ? mapReport(row, readings ?? [], exps ?? []) : null;
    },
    async fetchReportsByIds(reportIds) {
      if (!reportIds.length) return [];
      const [{ data: rows }, { data: readings }, { data: exps }] = await Promise.all([
        sb.from('reports').select('*').in('id', reportIds),
        sb.from('report_pump_readings').select('*').in('report_id', reportIds),
        sb.from('expenses').select('*').in('report_id', reportIds),
      ]);
      return (rows ?? []).map((r: any) => mapReport(r, readings ?? [], exps ?? []));
    },

    async deleteReport(reportId) {
      // Fonction SQL transactionnelle : rollback stock + manquant RH + clôtures + capital.
      const { error } = await sb.rpc('delete_report', { p_report_id: reportId });
      if (error) throw new Error(error.message);
    },
    async deleteClosing(closingId) {
      const { error } = await sb.rpc('delete_closing', { p_closing_id: closingId });
      if (error) throw new Error(error.message);
    },
    async updateSalary(pompisteId, salary) {
      const { error } = await sb.from('pompiste_profiles').update({ base_salary: salary.base_salary, base_salary_usd: salary.base_salary_usd }).eq('id', pompisteId);
      if (error) throw new Error(error.message);
    },
    async paySalary(input) {
      // Fonction SQL transactionnelle : insert paie + solde/report du manquant + notif + snapshot capital.
      const { error } = await sb.rpc('pay_salary', {
        p_pompiste_id: input.pompiste_id, p_mois: input.mois_concerne, p_date: input.date_paiement,
        p_temps: input.temps_travail, p_unite: input.temps_unite,
        p_fc: input.montant_paye_fc, p_usd: input.montant_paye_usd,
      });
      if (error) throw new Error(error.message);
    },
    async addExpenseCategory(name, color) {
      const { error } = await sb.from('expense_categories').insert({ name, color });
      if (error) throw new Error(error.message);
    },
    async deleteExpenseCategory(id) {
      // Dé-catégorise les dépenses liées, puis supprime la catégorie.
      must(await sb.from('expenses').update({ category_id: null }).eq('category_id', id));
      const { error } = await sb.from('expense_categories').delete().eq('id', id);
      if (error) throw new Error(error.message);
    },
    async addExpense(input: NewExpenseInput) {
      // Dépense mixte : part FC (amount) + part USD (amount_usd). Le trigger calcule amount_fc.
      const { error } = await sb.from('expenses').insert({ category_id: input.category_id, description: input.description, amount: input.amount || 0, amount_usd: input.amount_usd || 0, currency: 'FC', date: input.date });
      if (error) throw new Error(error.message);
    },
    async deleteExpense(id) {
      // Garde-fou : seules les dépenses HORS-RAPPORT sont supprimables ici
      // (celles d'un rapport font partie de son équilibre X=Y -> rollback via delete_report).
      const { error } = await sb.from('expenses').delete().eq('id', id).is('report_id', null);
      if (error) throw new Error(error.message);
    },
    async addCashEntry(input) {
      const { error } = await sb.from('cash_entries').insert({ currency: input.currency, amount: input.amount, motif: input.motif, date: input.date });
      if (error) throw new Error(error.message);
    },
    async deleteCashEntry(id) {
      const { error } = await sb.from('cash_entries').delete().eq('id', id);
      if (error) throw new Error(error.message);
    },
    async addCurrencyExchange(input) {
      if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Montant invalide.');
      if (!Number.isFinite(input.rate) || input.rate <= 0) throw new Error('Taux invalide.');
      const amount_to = input.direction === 'usd_to_fc' ? input.amount * input.rate : input.amount / input.rate;
      const { error } = await sb.from('currency_exchanges').insert({ direction: input.direction, amount: input.amount, amount_to, rate: input.rate, motif: input.motif, date: input.date });
      if (error) throw new Error(error.message);
    },
    async deleteCurrencyExchange(id) {
      const { error } = await sb.from('currency_exchanges').delete().eq('id', id);
      if (error) throw new Error(error.message);
    },
    async addDebt(input: NewDebtInput) {
      const { error } = await sb.from('debts').insert({ ...input, status: 'en_attente' });
      if (error) throw new Error(error.message);
    },
    async addCashDebt({ amount_fc, amount_usd, ...rest }: NewCashDebtInput) {
      const row = { ...rest, nature: 'caisse', status: 'en_attente' };
      const rows = [{ ...row, currency: 'FC', total_amount: amount_fc }, { ...row, currency: 'USD', total_amount: amount_usd }].filter((r) => r.total_amount > 0);
      const { error } = await sb.from('debts').insert(rows); // un seul envoi : tout ou rien
      if (error) throw new Error(/'(nature|motif)' column/.test(error.message) ? "Cette fonction sera active après la mise à jour de la base (migration_dettes_caisse.sql)." : error.message);
    },
    async deleteCashDebt(id) {
      const { error } = await sb.from('debts').delete().eq('id', id).eq('nature', 'caisse');
      if (error) throw new Error(error.message);
    },
    async addDebtPayment(debtId, amount, date) {
      const { data: d } = await sb.from('debts').select('currency').eq('id', debtId).single();
      const { error } = await sb.from('debt_payments').insert({ debt_id: debtId, amount, currency: d?.currency ?? 'FC', date });
      if (error) throw new Error(error.message);
    },
    async createSupplierOrder(input: NewOrderInput) {
      const { error } = await sb.from('supplier_orders').insert({ ...input, deposit: input.purchase_price, status: 'en_cours' });
      if (error) throw new Error(error.message);
    },
    async saveSupplier(input, id) {
      const { error } = id ? await sb.from('suppliers').update(input).eq('id', id) : await sb.from('suppliers').insert(input);
      if (error) throw new Error(error.code === '23505' ? `« ${input.name} » est déjà dans le répertoire.` : error.message);
    },
    async deleteSupplier(id) {
      const { error } = await sb.from('suppliers').delete().eq('id', id);
      if (error) throw new Error(error.message);
    },
    async setOrderStatus(orderId, status) {
      const { error } = await sb.from('supplier_orders').update({ status }).eq('id', orderId);
      if (error) throw new Error(error.message);
    },
    async deliverOrder(orderId, deliveredVolume, keepResidual) {
      const { error } = await sb.rpc('deliver_order', { p_order_id: orderId, p_delivered_volume: deliveredVolume, p_keep_residual: keepResidual });
      if (error) throw new Error(error.message);
    },
    async quickDelivery(cisternId, volumeL, motif) {
      const { error } = await sb.rpc('quick_delivery', { p_cistern_id: cisternId, p_volume: volumeL, p_motif: motif });
      if (error) throw new Error(error.message);
    },
    async addStockLog(cisternId, physicalL, note, adjust) {
      const { data: cit } = must(await sb.from('cisterns').select('current_l').eq('id', cisternId).single());
      const theoretical = n(cit?.current_l);
      const ecart = physicalL - theoretical;
      must(await sb.from('stock_logs').insert({ cistern_id: cisternId, theoretical_l: theoretical, physical_l: physicalL, ecart, note }));
      if (adjust && ecart !== 0) {
        must(await sb.from('cisterns').update({ current_l: physicalL, updated_at: new Date().toISOString() }).eq('id', cisternId));
        must(await sb.from('fuel_movements').insert({ cistern_id: cisternId, kind: ecart > 0 ? 'entree' : 'sortie', volume_l: Math.abs(ecart), source: 'ajustement', label: 'Ajustement au relevé physique' }));
      }
    },
    async addAnnouncement(title, body, author, attachments = []) {
      const { error } = await sb.from('announcements').insert({ title, body, author_id: author.id, attachments });
      if (error) throw new Error(error.message);
    },
    async deleteAnnouncement(id) {
      must(await sb.from('announcements').delete().eq('id', id));
    },
    async updateSettings(patch) {
      const { data: cur } = await sb.from('settings').select('id').limit(1).maybeSingle();
      if (cur?.id) must(await sb.from('settings').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', cur.id));
      else must(await sb.from('settings').insert({ ...patch }));
      // synchronise les prix de vente des citernes
      if (patch.gasoil_price != null) must(await sb.from('cisterns').update({ sale_price_fc: patch.gasoil_price }).eq('fuel', 'gasoil'));
      if (patch.essence_price != null) must(await sb.from('cisterns').update({ sale_price_fc: patch.essence_price }).eq('fuel', 'super'));
    },
    async updatePump(pumpId, patch) {
      must(await sb.from('pumps').update(patch).eq('id', pumpId));
    },
    async updateCisternCapacity(cisternId, capacityL) {
      const { error } = await sb.from('cisterns').update({ capacity_l: capacityL, updated_at: new Date().toISOString() }).eq('id', cisternId);
      if (error) throw new Error(error.message);
    },
    async updateCisternFond(cisternId, fondL) {
      must(await sb.from('cisterns').update({ fond_l: fondL }).eq('id', cisternId));
    },
    async addPompiste(input) {
      // Création du compte via la fonction backend sécurisée (auth.admin.createUser
      // côté serveur, clé service_role) : l'admin garde sa session, pas de signUp client.
      const { data: { session } } = await sb.auth.getSession();
      const res = await fetch('/.netlify/functions/create-pompiste', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token ?? ''}` },
        body: JSON.stringify({
          email: input.email, password: input.password, display_name: input.display_name,
          phone: input.phone, base_salary: input.base_salary, base_salary_usd: input.base_salary_usd,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || (out as any)?.error) {
        throw new Error((out as any)?.error || `Création du compte impossible (HTTP ${res.status}). La variable SUPABASE_SERVICE_ROLE_KEY est-elle définie sur Netlify ?`);
      }
      const { data } = must(await sb.from('pompiste_profiles').select('id').eq('user_id', (out as any).user_id).single());
      return data!.id as string;
    },
    async saveStaff(id, { profile, details, files }) {
      const bucket = sb.storage.from('personnel');
      const old = must(await sb.from('staff_details').select('*').eq('staff_id', id).maybeSingle()).data as any;
      const added: string[] = [];
      const paths: Record<string, string | null> = {};
      try {
        for (const [slot, file] of Object.entries(files)) {
          if (!file) { paths[slot] = null; continue; }
          const blob = await fileToBlob(file);
          const path = `${id}/${crypto.randomUUID()}.${blob.type === 'image/png' ? 'png' : 'jpg'}`;
          must(await bucket.upload(path, blob, { contentType: blob.type, upsert: false }));
          added.push(path);
          paths[slot] = path;
        }
        must(await sb.from('pompiste_profiles').upsert({ id, ...profile }));
        must(await sb.from('staff_details').upsert({ staff_id: id, ...details, ...paths, updated_at: new Date().toISOString() }));
      } catch (e) {
        if (added.length) await bucket.remove(added);
        throw e;
      }
      // Anciennes photos remplacées ou retirées : on ne garde pas de pièce d'identité inutile.
      const gone = Object.keys(paths).map((slot) => old?.[slot]).filter(Boolean);
      if (gone.length) await bucket.remove(gone);
    },
    async addStaffOperation(i) {
      must(await sb.rpc('add_staff_operation', { p_staff_id: i.staff_id, p_kind: i.kind, p_currency: i.currency, p_amount: i.amount, p_date: i.date, p_motif: i.motif, p_pending: i.pending, p_from_cash: i.from_cash }));
    },
    async decideStaffOperation(id, accept) {
      must(await sb.rpc('decide_staff_operation', { p_id: id, p_accept: accept, p_date: todayISO() }));
    },
    async deleteStaffOperation(id) {
      must(await sb.rpc('delete_staff_operation', { p_id: id }));
    },
    async staffFileUrls(paths) {
      const { data } = must(await sb.storage.from('personnel').createSignedUrls(paths, 3600));
      return Object.fromEntries((data ?? []).flatMap((f) => (f.path && f.signedUrl ? [[f.path, f.signedUrl]] : [])));
    },
    async deletePompiste(pompisteId) {
      const { data: files } = await sb.from('staff_details').select('photo_path,id_front_path,id_back_path,doc_path').eq('staff_id', pompisteId).maybeSingle();
      const { data: { session } } = await sb.auth.getSession();
      const res = await fetch('/.netlify/functions/delete-pompiste', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token ?? ''}` },
        body: JSON.stringify({ pompiste_id: pompisteId }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || (out as any)?.error) throw new Error((out as any)?.error || `Suppression impossible (HTTP ${res.status}).`);
      const paths = Object.values(files ?? {}).filter(Boolean) as string[];
      if (paths.length) await sb.storage.from('personnel').remove(paths);
    },
    async updatePompiste(id, patch) {
      must(await sb.from('pompiste_profiles').update(patch).eq('id', id));
    },
    async updateUserRole(userId, role) {
      must(await sb.from('users').update({ role }).eq('id', userId));
    },
    async updateLanding(content) {
      // Singleton (id=true). En prod, les images sont d'abord téléversées vers
      // Storage et `content` ne contient que des URLs publiques.
      const { data: cur } = await sb.from('landing_page_content').select('id').limit(1).maybeSingle();
      const payload = { ...content, updated_at: new Date().toISOString() };
      if (cur?.id != null) must(await sb.from('landing_page_content').update(payload).eq('id', cur.id));
      else must(await sb.from('landing_page_content').insert({ ...payload, id: true }));
    },
    async uploadImage(file) {
      // Compresse puis téléverse vers le bucket Storage public « landing ».
      const blob = await fileToBlob(file);
      const ext = blob.type === 'image/png' ? 'png' : 'jpg';
      const path = `${Date.now()}-${crypto.randomUUID()}.${ext}`;
      const { error } = await sb.storage.from('landing').upload(path, blob, { contentType: blob.type, upsert: false });
      if (error) throw new Error("Upload impossible. Le bucket « landing » existe-t-il ? Exécutez supabase/storage.sql. (" + error.message + ')');
      return sb.storage.from('landing').getPublicUrl(path).data.publicUrl;
    },

    async uploadAttachment(file) {
      // Téléverse le fichier BRUT (images non recompressées, vidéos/docs tels quels)
      // vers le bucket « station-media-attachments », en préservant le nom & le type.
      const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
      const path = `${Date.now()}-${crypto.randomUUID()}.${ext}`;
      const contentType = file.type || 'application/octet-stream';
      const { error } = await sb.storage.from('station-media-attachments').upload(path, file, { contentType, upsert: false });
      if (error) throw new Error("Téléversement impossible. Le bucket « station-media-attachments » existe-t-il ? Exécutez supabase/migration_announcements_media.sql. (" + error.message + ')');
      const file_url = sb.storage.from('station-media-attachments').getPublicUrl(path).data.publicUrl;
      return { file_url, file_name: file.name, file_type: contentType };
    },

    async markNotificationRead(id) {
      must(await sb.from('notifications').update({ read: true }).eq('id', id));
    },

    subscribe(cb) {
      const channel = sb.channel('station-realtime')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'reports' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'cisterns' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'pompiste_profiles' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'debts' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'supplier_orders' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'capital_history' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'currency_exchanges' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'salary_payments' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'announcements' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'landing_page_content' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'stock_logs' }, cb)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'notifications' }, cb)
        .subscribe();
      return () => { sb.removeChannel(channel); };
    },
  };
}

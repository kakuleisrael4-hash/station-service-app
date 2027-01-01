// =====================================================================
//  Magasin local TEMPS RÉEL (par défaut, sans Supabase).
//  Persisté dans localStorage, re-semé si absent. Réplique des triggers SQL.
//  SEED DE PRODUCTION : départ PROPRE (aucune donnée de démo). Seules
//  l'infrastructure (3 citernes / 4 pompes), les catégories de dépenses et
//  les comptes de connexion sont créés. L'admin saisit le reste.
// =====================================================================
import type {
  AppUser, CapitalPoint, Cistern, DailyClosing, LandingContent, Notification, PompisteProfile,
  Report, Role, Settings, StaffOperation,
} from '@/types';
import { computeReport, expenseFC } from './calc';
import { computeCapital, findSupplier, resteApresPaie } from './selectors';
import { planClosing } from './stock';
import { fileToDataUrl, fileToRawDataUrl } from './files';
import { currentPeriod, monthLabel, todayISO } from './format';
import { CISTERNS_DEF, DEFAULT_EXPENSE_CATEGORIES, DEFAULT_LANDING, DEFAULT_SETTINGS, PUMPS } from '@/constants';
import type { NewCashDebtInput, NewCashInput, NewDebtInput, NewExchangeInput, NewExpenseInput, NewOrderInput, NewPompisteInput, SalaryPaymentInput, StationDB, StationData } from './db';

const STORE_KEY = 'kkcoil.store.v13';
const SESSION_KEY = 'kkcoil.session.v11';
const PW_KEY = 'kkcoil.pw.v11';
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2));
const DEMO_PASSWORD = '1234';

// Mots de passe des comptes créés par l'admin (mode démo local uniquement).
const loadPw = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(PW_KEY) || '{}'); } catch { return {}; } };
const savePw = (m: Record<string, string>) => localStorage.setItem(PW_KEY, JSON.stringify(m));

// --------------------------- SEED DE PRODUCTION ----------------------
function seed(): StationData {
  const now = new Date().toISOString();
  const adminId = 'u-admin', jeanUserId = 'u-jean', viewerId = 'u-viewer';
  const pJean = 'pp-jean';

  // Comptes de connexion (en mode local ; en prod Supabase = vrais comptes Auth).
  const users: AppUser[] = [
    { id: adminId, email: 'admin@kkc.cd', full_name: 'Administrateur', role: 'admin' },
    { id: jeanUserId, email: 'jean@kkc.cd', full_name: 'Pompiste', role: 'pompiste', pompiste_id: pJean },
    { id: viewerId, email: 'audit@kkc.cd', full_name: 'Gérant / Auditeur', role: 'viewer' },
  ];

  // Roster minimal : un pompiste relié au compte de connexion. L'admin ajoute
  // les autres dans Paramètres → Fiches employés (bouton « Ajouter un pompiste »).
  const pompistes: PompisteProfile[] = [
    { id: pJean, user_id: jeanUserId, display_name: 'Pompiste 1', phone: '', photo_url: null, base_salary: 0, base_salary_usd: 0, cumul_manquants_mois: 0, cumul_avances_fc: 0, cumul_avances_usd: 0, poste: 'Pompiste', current_period: currentPeriod(), active: true },
  ];

  const pumps = PUMPS.map((p) => ({ ...p }));
  // Citernes VIDES au départ : l'admin enregistre le niveau réel (relevé physique
  // avec « ajuster », ou première livraison fournisseur). Capacités dans Paramètres.
  const cisterns: Cistern[] = CISTERNS_DEF.map((c) => ({ ...c, current_l: 0, fond_l: 0, updated_at: now }));

  const expenseCategories = DEFAULT_EXPENSE_CATEGORIES.map((c) => ({ ...c }));
  const settings: Settings = { ...DEFAULT_SETTINGS, updated_at: now };
  const landing: LandingContent = { ...DEFAULT_LANDING, gallery: [], updated_at: now };
  const notifications: Notification[] = [];

  return {
    users, pompistes, reports: [], cisterns, pumps, fuelMovements: [],
    expenseCategories, expenses: [], debts: [], debtPayments: [], supplierOrders: [], suppliers: [],
    cashEntries: [], currencyExchanges: [], dailyClosings: [], capitalHistory: [], stockLogs: [], announcements: [], settings, landing,
    notifications, salaryHistory: [], salaryPayments: [], staffOperations: [], staffDetails: [], fondReady: true, staffReady: true,
  };
}

// ----------------------------- ÉTAT ---------------------------------
// Champs requis : si un store persisté (ex: HMR partiel) en manque, on re-sème.
const REQUIRED_KEYS: (keyof StationData)[] = [
  'users', 'pompistes', 'reports', 'cisterns', 'pumps', 'fuelMovements',
  'expenseCategories', 'expenses', 'debts', 'debtPayments', 'supplierOrders',
  'cashEntries', 'currencyExchanges', 'dailyClosings', 'capitalHistory', 'stockLogs', 'announcements', 'settings', 'landing', 'notifications', 'salaryHistory', 'salaryPayments',
];

function load(): StationData {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StationData;
      const complete = REQUIRED_KEYS.every((k) => parsed[k] != null);
      if (complete) return {
        ...parsed, suppliers: parsed.suppliers ?? [], staffOperations: parsed.staffOperations ?? [], staffDetails: parsed.staffDetails ?? [], fondReady: true, staffReady: true,
        cisterns: parsed.cisterns.map((c) => ({ ...c, fond_l: c.fond_l ?? 0 })),
        pompistes: parsed.pompistes.map((p) => ({ ...p, poste: p.poste ?? 'Pompiste', cumul_avances_fc: p.cumul_avances_fc ?? 0, cumul_avances_usd: p.cumul_avances_usd ?? 0 })),
        salaryPayments: parsed.salaryPayments.map((p) => ({ ...p, avance_retenue_fc: p.avance_retenue_fc ?? 0, avance_retenue_usd: p.avance_retenue_usd ?? 0, avance_reportee_fc: p.avance_reportee_fc ?? 0, avance_reportee_usd: p.avance_reportee_usd ?? 0 })),
      };
    }
  } catch { /* ignore */ }
  const fresh = seed();
  localStorage.setItem(STORE_KEY, JSON.stringify(fresh));
  return fresh;
}

let store: StationData = load();
const listeners = new Set<() => void>();
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
function emit() { localStorage.setItem(STORE_KEY, JSON.stringify(store)); listeners.forEach((l) => l()); }

/**
 * Annule les impacts d'un rapport CLÔTURÉ (rollback) :
 *   1. ré-injecte le carburant faussement sorti dans les citernes,
 *   2. supprime les mouvements de sortie liés au rapport,
 *   3. décrémente le cumul des manquants du pompiste (si imputé).
 * (La caisse/capital se recalculent ensuite via snapshotCapital, car le rapport
 *  supprimé/ré-ouvert ne compte plus dans computeCaisse.)
 */
function rollbackReportImpacts(r: Report) {
  const now = new Date().toISOString();
  // Volume réellement sorti à la clôture (cf. rollback_report_impacts en SQL).
  const byCistern = new Map<string, number>();
  store.fuelMovements.filter((m) => m.ref_id === r.id && m.source === 'rapport')
    .forEach((m) => byCistern.set(m.cistern_id, (byCistern.get(m.cistern_id) ?? 0) + m.volume_l));
  byCistern.forEach((vol, cid) => {
    const cit = store.cisterns.find((c) => c.id === cid);
    if (cit && vol > 0) { cit.current_l += vol; cit.updated_at = now; }
  });
  store.fuelMovements = store.fuelMovements.filter((m) => !(m.ref_id === r.id && m.source === 'rapport'));
  if (r.manquant > 0) {
    const pp = store.pompistes.find((p) => p.id === r.pompiste_id);
    if (pp) pp.cumul_manquants_mois = Math.max(0, pp.cumul_manquants_mois - r.manquant);
  }
}

function closingTotals(reps: Report[]) {
  const sum = (f: (r: Report) => number) => reps.reduce((s, r) => s + f(r), 0);
  return {
    report_ids: reps.map((r) => r.id), report_count: reps.length,
    total_super_l: sum((r) => r.essence_litrage), total_gasoil_l: sum((r) => r.gasoil_litrage), total_volume_l: sum((r) => r.essence_litrage + r.gasoil_litrage),
    total_encaisse: sum((r) => r.total_encaisse), total_benefice: sum((r) => r.benefice),
  };
}

/** Rebranche les pompes que cette clôture avait changées de citerne. */
function undoSwitches(d: DailyClosing) {
  store.pumps.forEach((p) => { const b = d.bascule?.find((x) => x.pump_id === p.id && x.to === p.cistern_id); if (b) p.cistern_id = b.from; });
}

/** Recalcule et upsert le point de capital du jour. */
function snapshotCapital() {
  const buyPrices = { super: store.settings.essence_buy_price, gasoil: store.settings.gasoil_buy_price };
  const b = computeCapital(store.reports, store.cisterns, store.expenses, store.debtPayments, store.supplierOrders, store.settings.taux_journalier, buyPrices, store.cashEntries, store.salaryPayments, store.currencyExchanges, store.staffOperations, store.debts);
  const date = todayISO();
  const point: CapitalPoint = { date, ...b };
  const idx = store.capitalHistory.findIndex((p) => p.date === date);
  if (idx >= 0) store.capitalHistory[idx] = point;
  else store.capitalHistory = [...store.capitalHistory, point];
}

/** Effet d'une opération sur ce que doit l'employé (cf. staff_operation_effect en SQL). */
function staffOperationEffect(op: StaffOperation, undo = false) {
  const p = store.pompistes.find((x) => x.id === op.staff_id);
  if (!p) throw new Error("Cet employé n'existe plus : l'opération est conservée pour que la caisse reste exacte.");
  const col = op.kind === 'manquant' || op.kind === 'remb_manquant' ? 'cumul_manquants_mois' : op.currency === 'USD' ? 'cumul_avances_usd' : 'cumul_avances_fc';
  const sign = (op.kind === 'avance' || op.kind === 'manquant' ? 1 : -1) * (undo ? -1 : 1);
  const solde = Math.round((p[col] + sign * op.amount) * 100) / 100;
  if (solde < 0) throw new Error(undo ? 'Suppression impossible : ce montant a déjà été retenu sur un salaire ou remboursé.' : `Le remboursement dépasse ce que doit ${p.display_name} (${p[col]} ${op.currency}).`);
  p[col] = solde;
  if (p.user_id && !undo) store.notifications = [{
    id: uid(), user_id: p.user_id, type: op.kind === 'manquant' ? 'manquant' : 'info',
    title: op.kind === 'avance' ? 'Avance sur salaire accordée' : op.kind === 'manquant' ? 'Manquant imputé' : 'Remboursement enregistré',
    body: `${op.amount.toLocaleString('fr-FR')} ${op.currency}${op.kind === 'avance' || op.kind === 'manquant' ? ' : sera retenu sur votre salaire.' : '.'}${op.motif ? ` Motif : ${op.motif}.` : ''}`,
    meta: { operation_id: op.id }, read: false, created_at: new Date().toISOString(),
  }, ...store.notifications];
}

// --------------------------- IMPLÉMENTATION --------------------------
export const mockDb: StationDB = {
  isMock: true,

  async getSession() {
    const id = localStorage.getItem(SESSION_KEY);
    return id ? store.users.find((u) => u.id === id) ?? null : null;
  },
  async signIn(email, password) {
    const acc = store.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());
    const custom = acc ? loadPw()[acc.id] : undefined;
    const ok = acc && (password === DEMO_PASSWORD || password === custom);
    if (!ok) throw new Error('Identifiants incorrects. (Comptes de démo : mot de passe « 1234 »)');
    localStorage.setItem(SESSION_KEY, acc!.id);
    return acc!;
  },
  async signInDemo(role: Role) {
    const u = store.users.find((x) => x.role === role);
    if (!u) throw new Error('Compte de démo introuvable.');
    localStorage.setItem(SESSION_KEY, u.id);
    return u;
  },
  async signOut() { localStorage.removeItem(SESSION_KEY); },

  async loadAll() { return clone(store); },

  async createReport(draft, author) {
    const known = store.reports.find((r) => r.id === draft.id);
    if (known) return clone(known);
    const c = computeReport(draft, {
      pumps: store.pumps,
      prices: draft.prices ?? { super: store.settings.essence_price, gasoil: store.settings.gasoil_price },
      buyPrices: { super: store.settings.essence_buy_price, gasoil: store.settings.gasoil_buy_price },
    });
    const report: Report = {
      id: draft.id, pompiste_id: draft.pompiste_id, author_id: author.id, report_date: draft.report_date,
      pump_readings: c.pumps, manquant: draft.manquant, taux_journalier: draft.taux_journalier,
      total_usd: draft.total_usd, billetage: draft.billetage,
      expenses: draft.expenses.map((e) => ({ ...e, amount_fc: expenseFC(e, draft.taux_journalier) })),
      auto_score: c.auto_score, final_stars: draft.final_stars, admin_comment: draft.admin_comment,
      essence_litrage: c.essence_litrage, essence_montant: c.essence_montant,
      gasoil_litrage: c.gasoil_litrage, gasoil_montant: c.gasoil_montant,
      total_depenses: c.total_depenses, total_dettes: c.total_dettes, total_a_remettre: c.total_a_remettre,
      total_billetage_fc: c.total_billetage_fc, total_usd_fc: c.total_usd_fc,
      total_encaisse: c.total_encaisse, ecart: c.ecart,
      montant_ecart: draft.montant_ecart ?? c.ecart, decision_imputation: draft.decision_imputation ?? 'aucun',
      benefice: c.benefice,
      status: 'valide', closed: false, closed_at: null, validated_at: new Date().toISOString(), created_at: new Date().toISOString(),
    };
    store.reports = [report, ...store.reports];

    // Dépenses du rapport -> journal central (avec report_id)
    if (draft.expenses.length) {
      store.expenses = [
        ...draft.expenses.map((e) => ({ ...e, amount_fc: expenseFC(e, draft.taux_journalier), report_id: report.id, date: draft.report_date, created_at: new Date().toISOString() })),
        ...store.expenses,
      ];
    }
    // Créances (dettes) saisies avec le rapport -> registre des dettes clients
    // (crédit non encaissé, traçable jusqu'au rapport, suivi dans l'onglet Dettes).
    if (draft.debts.length) {
      store.debts = [
        ...draft.debts
          .filter((d) => d.total_amount > 0)
          .map((d) => ({
            id: uid(), client_name: d.client_name, phone: d.phone, fuel: d.fuel, liters: d.liters,
            total_amount: d.total_amount, currency: d.currency, date: draft.report_date,
            status: 'en_attente' as const, created_at: new Date().toISOString(), report_id: report.id,
          })),
        ...store.debts,
      ];
    }
    // ENREGISTREMENT SEUL : aucun impact stock/RH/caisse/capital ici.
    // Tout est consolidé à la CLÔTURE journalière (closeDay).
    emit();
    return clone(report);
  },

  async closeDay(reportIds, date, relay) {
    if (date > todayISO()) throw new Error('La date de clôture ne peut pas être dans le futur.');
    const ids = new Set(reportIds);
    const targets = store.reports.filter((r) => ids.has(r.id) && r.status === 'valide' && !r.closed)
      .sort((a, b) => a.report_date.localeCompare(b.report_date) || a.created_at.localeCompare(b.created_at));
    if (targets.length === 0) return;
    const now = new Date().toISOString();
    const nameOf = (id: string) => store.cisterns.find((c) => c.id === id)?.name ?? id;
    const plan = planClosing(targets, store.cisterns, store.pumps, relay);
    const moves = plan.exits.map((e) => ({
      id: uid(), cistern_id: e.cistern_id, kind: 'sortie' as const, volume_l: e.volume, source: 'rapport' as const, ref_id: e.report_id,
      label: `Clôture rapport ${targets.find((r) => r.id === e.report_id)!.report_date}${e.cistern_id !== e.from ? ` — suite de ${nameOf(e.from)} (fond de cuve)` : ''}${e.missing > 0 ? ` — stock insuffisant (vendu : ${e.sold} L)` : ''}`,
      created_at: now,
    }));
    store.fuelMovements = [...moves.reverse(), ...store.fuelMovements];
    store.cisterns.forEach((c) => { if (c.current_l !== plan.levels[c.id]) { c.current_l = plan.levels[c.id]; c.updated_at = now; } });
    store.pumps.forEach((p) => { p.cistern_id = plan.switches.find((s) => s.pump_id === p.id)?.to ?? p.cistern_id; });
    for (const report of targets) {
      // Impact RH (manquant)
      if (report.manquant > 0) {
        const pp = store.pompistes.find((p) => p.id === report.pompiste_id);
        if (pp) {
          pp.cumul_manquants_mois += report.manquant;
          if (pp.user_id) store.notifications = [{ id: uid(), user_id: pp.user_id, type: 'manquant', title: 'Manquant imputé', body: `Un manquant de ${report.manquant.toLocaleString('fr-FR')} FC a été enregistré sur votre rapport du ${report.report_date}.`, meta: { amount: report.manquant }, read: false, created_at: now }, ...store.notifications];
        }
      }
      report.closed = true;
      report.closed_at = now;
    }
    store.dailyClosings = [{ id: uid(), date, closed_by: 'u-admin', closed_at: now, bascule: plan.switches, ...closingTotals(targets) }, ...store.dailyClosings]
      .sort((a, b) => b.date.localeCompare(a.date) || b.closed_at.localeCompare(a.closed_at));
    snapshotCapital();
    emit();
  },

  async setClosingDate(closingId, date) {
    store.dailyClosings = store.dailyClosings.map((d) => (d.id === closingId ? { ...d, date } : d));
    emit();
  },

  async deleteReport(reportId) {
    const r = store.reports.find((x) => x.id === reportId);
    if (!r) return;
    if (r.closed) rollbackReportImpacts(r); // ré-injecte stock + annule manquant RH
    // Détache le rapport des clôtures qui le contenaient (recalcule leurs totaux).
    store.dailyClosings = store.dailyClosings
      .map((d) => {
        if (!d.report_ids.includes(reportId)) return d;
        const ids = d.report_ids.filter((x) => x !== reportId);
        if (ids.length === 0) { undoSwitches(d); return null; } // clôture vide -> supprimée
        return { ...d, ...closingTotals(store.reports.filter((x) => ids.includes(x.id))) };
      })
      .filter(Boolean) as typeof store.dailyClosings;
    store.expenses = store.expenses.filter((e) => e.report_id !== reportId); // dépenses du rapport
    // Créances liées au rapport supprimé (+ leurs paiements éventuels).
    const linkedDebtIds = store.debts.filter((d) => d.report_id === reportId).map((d) => d.id);
    store.debtPayments = store.debtPayments.filter((p) => !linkedDebtIds.includes(p.debt_id));
    store.debts = store.debts.filter((d) => d.report_id !== reportId);
    store.reports = store.reports.filter((x) => x.id !== reportId);
    snapshotCapital();
    emit();
  },

  async deleteClosing(closingId) {
    const d = store.dailyClosings.find((x) => x.id === closingId);
    if (!d) return;
    // Ré-ouvre chaque rapport de la clôture et annule ses impacts (stock + manquant RH).
    d.report_ids.forEach((rid) => {
      const r = store.reports.find((x) => x.id === rid);
      if (r && r.closed) { rollbackReportImpacts(r); r.closed = false; r.closed_at = null; }
    });
    undoSwitches(d);
    store.dailyClosings = store.dailyClosings.filter((x) => x.id !== closingId);
    snapshotCapital();
    emit();
  },

  async updateSalary(pompisteId, salary, changedBy) {
    const pp = store.pompistes.find((p) => p.id === pompisteId);
    if (!pp) return;
    const oldFc = pp.base_salary, oldUsd = pp.base_salary_usd;
    if (oldFc === salary.base_salary && oldUsd === salary.base_salary_usd) return;
    store.salaryHistory = [{ id: uid(), pompiste_id: pompisteId, old_salary: oldFc, new_salary: salary.base_salary, old_salary_usd: oldUsd, new_salary_usd: salary.base_salary_usd, changed_by: changedBy.id, changed_at: new Date().toISOString() }, ...store.salaryHistory];
    pp.base_salary = salary.base_salary;
    pp.base_salary_usd = salary.base_salary_usd;
    const increased = salary.base_salary > oldFc || salary.base_salary_usd > oldUsd;
    if (increased && pp.user_id) store.notifications = [{ id: uid(), user_id: pp.user_id, type: 'augmentation_salaire', title: '🎉 Salaire augmenté !', body: `Votre salaire de base est mis à jour : ${salary.base_salary.toLocaleString('fr-FR')} FC + ${salary.base_salary_usd.toLocaleString('fr-FR')} USD. Félicitations !`, meta: { oldFc, oldUsd, newFc: salary.base_salary, newUsd: salary.base_salary_usd }, read: false, created_at: new Date().toISOString() }, ...store.notifications];
    emit();
  },

  async paySalary(input: SalaryPaymentInput, paidBy) {
    const pp = store.pompistes.find((p) => p.id === input.pompiste_id);
    if (!pp) return;
    const paidFc = Math.round(input.montant_paye_fc * 100) / 100, paidUsd = Math.round(input.montant_paye_usd * 100) / 100;
    // Ce qui dépasse le salaire (manquants, avances) est reporté au mois suivant.
    const du = resteApresPaie(pp, paidFc, paidUsd, store.settings.taux_journalier), reste = du.manquant;
    store.salaryPayments = [{
      id: uid(), pompiste_id: input.pompiste_id, mois_concerne: input.mois_concerne,
      date_paiement: input.date_paiement, temps_travail: input.temps_travail, temps_unite: input.temps_unite,
      montant_paye_fc: paidFc, montant_paye_usd: paidUsd, manquant_reporte_fc: reste,
      avance_retenue_fc: Math.round((pp.cumul_avances_fc - du.avance_fc) * 100) / 100, avance_retenue_usd: Math.round((pp.cumul_avances_usd - du.avance_usd) * 100) / 100,
      avance_reportee_fc: du.avance_fc, avance_reportee_usd: du.avance_usd,
      valide_par: paidBy.id, created_at: new Date().toISOString(),
    }, ...store.salaryPayments];
    Object.assign(pp, { cumul_manquants_mois: reste, cumul_avances_fc: du.avance_fc, cumul_avances_usd: du.avance_usd });
    // Notification au pompiste.
    if (pp.user_id) {
      const label = monthLabel(input.mois_concerne);
      store.notifications = [{
        id: uid(), user_id: pp.user_id, type: 'info', title: '💰 Salaire versé',
        body: `Votre salaire pour le mois de ${label} a été versé le ${input.date_paiement}. Temps enregistré : ${input.temps_travail} ${input.temps_unite}.${reste > 0 ? ` Manquant reporté au mois suivant : ${reste.toLocaleString('fr-FR')} FC.` : ''}`,
        meta: { fc: paidFc, usd: paidUsd, mois: input.mois_concerne, reporte: reste }, read: false, created_at: new Date().toISOString(),
      }, ...store.notifications];
    }
    snapshotCapital(); // décaissement -> caisse/capital à jour
    emit();
  },

  async addExpenseCategory(name, color) {
    store.expenseCategories = [...store.expenseCategories, { id: uid(), name, color }];
    emit();
  },
  async deleteExpenseCategory(id) {
    store.expenseCategories = store.expenseCategories.filter((c) => c.id !== id);
    // Dépenses liées : dé-catégorisées (montants inchangés -> caisse/capital intacts).
    store.expenses = store.expenses.map((e) => (e.category_id === id ? { ...e, category_id: null } : e));
    emit();
  },
  async addExpense(input: NewExpenseInput) {
    const amount_fc = (input.amount || 0) + (input.amount_usd || 0) * store.settings.taux_journalier;
    store.expenses = [{ id: uid(), category_id: input.category_id, description: input.description, amount: input.amount || 0, amount_usd: input.amount_usd || 0, currency: 'FC', amount_fc, date: input.date, report_id: null, created_at: new Date().toISOString() }, ...store.expenses];
    snapshotCapital();
    emit();
  },
  async deleteExpense(id) {
    const e = store.expenses.find((x) => x.id === id);
    if (!e) return;
    // Garde-fou : une dépense de rapport fait partie de l'équilibre X=Y du
    // rapport — elle ne s'annule qu'en supprimant le rapport (rollback complet).
    if (e.report_id) throw new Error('Dépense liée à un rapport : supprimez le rapport (Historique) pour l\'annuler proprement.');
    store.expenses = store.expenses.filter((x) => x.id !== id);
    snapshotCapital(); // réajuste caisse + capital
    emit();
  },
  async addCashEntry(input: NewCashInput) {
    store.cashEntries = [{ id: uid(), currency: input.currency, amount: input.amount, motif: input.motif, date: input.date, created_by: 'u-admin', created_at: new Date().toISOString() }, ...store.cashEntries];
    snapshotCapital();
    emit();
  },
  async deleteCashEntry(id) {
    store.cashEntries = store.cashEntries.filter((c) => c.id !== id);
    snapshotCapital(); // rollback : retire l'apport de la caisse + recalcule le capital
    emit();
  },
  async addCurrencyExchange(input: NewExchangeInput) {
    if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Montant invalide.');
    if (!Number.isFinite(input.rate) || input.rate <= 0) throw new Error('Taux invalide.');
    const amount_to = input.direction === 'usd_to_fc' ? input.amount * input.rate : input.amount / input.rate;
    store.currencyExchanges = [{ id: uid(), direction: input.direction, amount: input.amount, amount_to, rate: input.rate, motif: input.motif, date: input.date, created_by: 'u-admin', created_at: new Date().toISOString() }, ...store.currencyExchanges];
    snapshotCapital();
    emit();
  },
  async deleteCurrencyExchange(id) {
    store.currencyExchanges = store.currencyExchanges.filter((e) => e.id !== id);
    snapshotCapital(); // rollback : annule le transfert entre compartiments
    emit();
  },
  async addDebt(input: NewDebtInput) {
    store.debts = [{ id: uid(), client_name: input.client_name, phone: input.phone, fuel: input.fuel, liters: input.liters, total_amount: input.total_amount, currency: input.currency, date: input.date, status: 'en_attente', created_at: new Date().toISOString() }, ...store.debts];
    snapshotCapital();
    emit();
  },
  async addCashDebt({ amount_fc, amount_usd, ...rest }: NewCashDebtInput) {
    const rows = ([['FC', amount_fc], ['USD', amount_usd]] as const).filter(([, a]) => a > 0);
    store.debts = [...rows.map(([currency, total_amount]) => ({ id: uid(), ...rest, nature: 'caisse' as const, fuel: null, liters: 0, total_amount, currency, status: 'en_attente' as const, created_at: new Date().toISOString() })), ...store.debts];
    snapshotCapital();
    emit();
  },
  async deleteCashDebt(id) {
    if (store.debts.find((d) => d.id === id)?.nature !== 'caisse') return;
    store.debts = store.debts.filter((d) => d.id !== id);
    store.debtPayments = store.debtPayments.filter((p) => p.debt_id !== id);
    snapshotCapital();
    emit();
  },
  async addDebtPayment(debtId, amount, date) {
    const debt = store.debts.find((d) => d.id === debtId);
    const currency = debt?.currency ?? 'FC';
    store.debtPayments = [{ id: uid(), debt_id: debtId, amount, currency, date }, ...store.debtPayments];
    if (debt) {
      const paid = store.debtPayments.filter((p) => p.debt_id === debtId).reduce((s, p) => s + p.amount, 0);
      if (paid >= debt.total_amount) debt.status = 'soldee';
    }
    snapshotCapital();
    emit();
  },
  async createSupplierOrder(input: NewOrderInput) {
    if (!(input.purchase_price > 0)) throw new Error("Indiquez le prix d'achat total : il est déduit de la caisse dès la commande.");
    let sup = findSupplier(store.suppliers, input.supplier_name);
    if (!sup) {
      sup = { id: uid(), name: input.supplier_name.trim(), phone: '', address: '', note: '', rating: 0, created_at: new Date().toISOString() };
      store.suppliers = [...store.suppliers, sup];
    }
    store.supplierOrders = [{ id: uid(), supplier_name: sup.name, supplier_id: sup.id, fuel: input.fuel, cistern_id: input.cistern_id, volume_l: input.volume_l, purchase_price: input.purchase_price, deposit: input.purchase_price, status: 'en_cours', order_date: input.order_date, delivered_at: null }, ...store.supplierOrders];
    snapshotCapital();
    emit();
  },
  async saveSupplier(input, id) {
    const twin = findSupplier(store.suppliers, input.name);
    if (twin && twin.id !== id) throw new Error(`« ${input.name} » est déjà dans le répertoire.`);
    if (id) {
      store.suppliers = store.suppliers.map((s) => (s.id === id ? { ...s, ...input } : s));
      store.supplierOrders = store.supplierOrders.map((o) => (o.supplier_id === id ? { ...o, supplier_name: input.name } : o));
    } else store.suppliers = [...store.suppliers, { ...input, id: uid(), created_at: new Date().toISOString() }];
    emit();
  },
  async deleteSupplier(id) {
    store.suppliers = store.suppliers.filter((s) => s.id !== id);
    store.supplierOrders = store.supplierOrders.map((o) => (o.supplier_id === id ? { ...o, supplier_id: null } : o));
    emit();
  },
  async setOrderStatus(orderId, status) {
    const o = store.supplierOrders.find((x) => x.id === orderId);
    if (!o || o.status === status) return;
    if (status === 'livre') {
      const cit = store.cisterns.find((x) => x.id === o.cistern_id);
      // Empêche une livraison qui dépasserait la capacité physique de la citerne.
      if (cit && cit.current_l + o.volume_l > cit.capacity_l) {
        const dispo = Math.max(cit.capacity_l - cit.current_l, 0);
        throw new Error(`Livraison impossible : dépasse la capacité de ${cit.name}. Espace disponible : ${Math.round(dispo).toLocaleString('fr-FR')} L (commande : ${o.volume_l.toLocaleString('fr-FR')} L).`);
      }
      o.status = status;
      o.delivered_at = new Date().toISOString();
      if (cit) {
        cit.current_l = cit.current_l + o.volume_l;
        cit.updated_at = new Date().toISOString();
        store.fuelMovements = [{ id: uid(), cistern_id: o.cistern_id, kind: 'entree', volume_l: o.volume_l, source: 'livraison', ref_id: o.id, label: `Livraison ${o.supplier_name}`, created_at: new Date().toISOString() }, ...store.fuelMovements];
      }
    } else {
      o.status = status;
    }
    snapshotCapital();
    emit();
  },

  async deliverOrder(orderId, deliveredVolume, keepResidual) {
    const o = store.supplierOrders.find((x) => x.id === orderId);
    if (!o) throw new Error('Commande introuvable.');
    if (o.status !== 'en_cours') throw new Error('Cette commande a déjà été traitée.');
    if (!Number.isFinite(deliveredVolume) || deliveredVolume <= 0) throw new Error('Quantité livrée invalide.');
    if (deliveredVolume > o.volume_l) throw new Error(`La quantité livrée (${deliveredVolume.toLocaleString('fr-FR')} L) ne peut pas dépasser la quantité commandée (${o.volume_l.toLocaleString('fr-FR')} L).`);

    const cit = store.cisterns.find((x) => x.id === o.cistern_id);
    if (cit && cit.current_l + deliveredVolume > cit.capacity_l) {
      const dispo = Math.max(cit.capacity_l - cit.current_l, 0);
      throw new Error(`Livraison impossible : dépasse la capacité de ${cit.name}. Espace disponible : ${Math.round(dispo).toLocaleString('fr-FR')} L (déchargé : ${deliveredVolume.toLocaleString('fr-FR')} L).`);
    }

    const unitPrice = o.volume_l > 0 ? o.purchase_price / o.volume_l : 0;
    const deliveredPrice = Math.round(unitPrice * deliveredVolume * 100) / 100;
    const full = deliveredVolume >= o.volume_l;
    const remainingVolume = o.volume_l - deliveredVolume;
    const remainingPrice = o.purchase_price - deliveredPrice;
    const residualDeposit = Math.max(o.deposit - deliveredPrice, 0); // l'acompte non consommé suit le reliquat

    // Réduit la commande au volume réellement livré + pro-rate son prix.
    o.volume_l = deliveredVolume;
    o.purchase_price = deliveredPrice;
    if (!full && keepResidual) o.deposit -= residualDeposit;
    o.delivered_volume_l = deliveredVolume;
    o.status = full ? 'livre' : keepResidual ? 'partielle' : 'livre';
    o.delivered_at = new Date().toISOString();

    if (cit) {
      cit.current_l = cit.current_l + deliveredVolume;
      cit.updated_at = new Date().toISOString();
      store.fuelMovements = [{ id: uid(), cistern_id: o.cistern_id, kind: 'entree', volume_l: deliveredVolume, source: 'livraison', ref_id: o.id, label: `Livraison ${o.supplier_name}`, created_at: new Date().toISOString() }, ...store.fuelMovements];
    }

    // Reliquat conservé : nouvelle commande 'en_cours' pour le volume restant.
    if (!full && keepResidual) {
      store.supplierOrders = [{ id: uid(), supplier_name: o.supplier_name, supplier_id: o.supplier_id, fuel: o.fuel, cistern_id: o.cistern_id, volume_l: remainingVolume, purchase_price: remainingPrice, deposit: residualDeposit, status: 'en_cours', order_date: todayISO(), delivered_at: null, delivered_volume_l: 0, parent_order_id: o.id }, ...store.supplierOrders];
    }

    snapshotCapital();
    emit();
  },

  async quickDelivery(cisternId, volumeL, motif) {
    if (!Number.isFinite(volumeL) || volumeL <= 0) throw new Error('Volume invalide.');
    const cit = store.cisterns.find((x) => x.id === cisternId);
    if (!cit) throw new Error('Citerne introuvable.');
    if (cit.current_l + volumeL > cit.capacity_l) {
      const dispo = Math.max(cit.capacity_l - cit.current_l, 0);
      throw new Error(`Livraison impossible : dépasse la capacité de ${cit.name}. Espace disponible : ${Math.round(dispo).toLocaleString('fr-FR')} L (livraison : ${volumeL.toLocaleString('fr-FR')} L).`);
    }
    cit.current_l = cit.current_l + volumeL;
    cit.updated_at = new Date().toISOString();
    const label = motif.trim() ? `Livraison express — ${motif.trim()}` : 'Livraison express';
    store.fuelMovements = [{ id: uid(), cistern_id: cisternId, kind: 'entree', volume_l: volumeL, source: 'livraison', ref_id: null, label, created_at: new Date().toISOString() }, ...store.fuelMovements];
    snapshotCapital();
    emit();
  },

  async deleteOrder(orderId) {
    const o = store.supplierOrders.find((x) => x.id === orderId);
    if (!o) return;
    // Rollback stock : une commande LIVRÉE (totale ou partielle) avait injecté
    // son volume dans la citerne -> on le soustrait et on retire le mouvement.
    if (o.status === 'livre' || o.status === 'partielle') {
      const cit = store.cisterns.find((c) => c.id === o.cistern_id);
      if (cit) {
        cit.current_l = Math.max(0, cit.current_l - o.volume_l);
        cit.updated_at = new Date().toISOString();
      }
      store.fuelMovements = store.fuelMovements.filter((m) => !(m.ref_id === orderId && m.source === 'livraison'));
    }
    store.supplierOrders = store.supplierOrders.filter((x) => x.id !== orderId);
    snapshotCapital(); // retire la valeur comptable (acompte/prix) du capital
    emit();
  },

  async fetchReport(reportId) {
    const r = store.reports.find((x) => x.id === reportId);
    return r ? clone(r) : null;
  },
  async fetchReportsByIds(reportIds) {
    const ids = new Set(reportIds);
    return clone(store.reports.filter((r) => ids.has(r.id)));
  },

  async addStockLog(cisternId, physicalL, note, adjust) {
    const cit = store.cisterns.find((c) => c.id === cisternId);
    if (!cit) return;
    const theoretical = cit.current_l;
    const ecart = physicalL - theoretical;
    store.stockLogs = [
      { id: uid(), cistern_id: cisternId, theoretical_l: theoretical, physical_l: physicalL, ecart, note: note || null, created_by: 'u-admin', created_at: new Date().toISOString() },
      ...store.stockLogs,
    ];
    if (adjust && ecart !== 0) {
      cit.current_l = physicalL;
      cit.updated_at = new Date().toISOString();
      store.fuelMovements = [
        { id: uid(), cistern_id: cisternId, kind: ecart > 0 ? 'entree' : 'sortie', volume_l: Math.abs(ecart), source: 'ajustement', label: `Ajustement au relevé physique (${ecart > 0 ? '+' : ''}${ecart} L)`, created_at: new Date().toISOString() },
        ...store.fuelMovements,
      ];
      snapshotCapital();
    }
    emit();
  },

  async addAnnouncement(title, body, author, attachments = []) {
    store.announcements = [{ id: uid(), title, body, author_id: author.id, attachments, created_at: new Date().toISOString() }, ...store.announcements];
    try { emit(); } catch { throw new Error('Stockage local saturé : en mode démo, les pièces jointes volumineuses (vidéos) dépassent la capacité du navigateur. En production (Supabase Storage), aucune limite de ce type.'); }
  },
  async deleteAnnouncement(id) {
    store.announcements = store.announcements.filter((a) => a.id !== id);
    emit();
  },
  async updateSettings(patch) {
    store.settings = { ...store.settings, ...patch, updated_at: new Date().toISOString() };
    // Synchronise les prix de vente des citernes (utilisés pour la valeur du stock)
    store.cisterns.forEach((c) => {
      c.sale_price_fc = c.fuel === 'gasoil' ? store.settings.gasoil_price : store.settings.essence_price;
    });
    snapshotCapital();
    emit();
  },
  async updatePump(pumpId, patch) {
    const p = store.pumps.find((x) => x.id === pumpId);
    if (p) { Object.assign(p, patch); emit(); }
  },
  async updateCisternFond(cisternId, fondL) {
    store.cisterns = store.cisterns.map((c) => (c.id === cisternId ? { ...c, fond_l: fondL } : c));
    emit();
  },
  async updateCisternCapacity(cisternId, capacityL) {
    const cit = store.cisterns.find((c) => c.id === cisternId);
    if (cit && capacityL > 0) {
      cit.capacity_l = capacityL;
      if (cit.current_l > capacityL) cit.current_l = capacityL; // borne le niveau
      cit.updated_at = new Date().toISOString();
      snapshotCapital();
      emit();
    }
  },
  async addPompiste(input: NewPompisteInput) {
    // Crée un vrai compte de connexion + sa fiche RH liée (équiv. de l'Edge Function en prod).
    const email = input.email.trim().toLowerCase();
    if (store.users.some((u) => u.email.toLowerCase() === email)) throw new Error('Cet e-mail est déjà utilisé.');
    const userId = uid(), profileId = uid();
    store.users = [...store.users, { id: userId, email, full_name: input.display_name, role: 'pompiste', pompiste_id: profileId }];
    store.pompistes = [...store.pompistes, {
      id: profileId, user_id: userId, display_name: input.display_name, phone: input.phone || null,
      photo_url: null, base_salary: input.base_salary || 0, base_salary_usd: input.base_salary_usd || 0,
      cumul_manquants_mois: 0, cumul_avances_fc: 0, cumul_avances_usd: 0, poste: 'Pompiste', current_period: currentPeriod(), active: true,
    }];
    const pw = loadPw(); pw[userId] = input.password || DEMO_PASSWORD; savePw(pw);
    emit();
    return profileId;
  },
  async saveStaff(id, { profile, details, files }) {
    const old = store.staffDetails.find((d) => d.staff_id === id);
    const paths = { photo_path: old?.photo_path ?? null, id_front_path: old?.id_front_path ?? null, id_back_path: old?.id_back_path ?? null, doc_path: old?.doc_path ?? null };
    for (const [slot, file] of Object.entries(files)) paths[slot as keyof typeof paths] = file ? await fileToDataUrl(file, { maxDim: 900 }) : null;
    const p = store.pompistes.find((x) => x.id === id);
    if (p) {
      if (p.base_salary !== profile.base_salary || p.base_salary_usd !== profile.base_salary_usd) await mockDb.updateSalary(id, profile, { id: localStorage.getItem(SESSION_KEY) ?? '' } as AppUser);
      Object.assign(p, profile);
    } else {
      store.pompistes = [...store.pompistes, { id, user_id: null, photo_url: null, cumul_manquants_mois: 0, cumul_avances_fc: 0, cumul_avances_usd: 0, current_period: currentPeriod(), ...profile }];
    }
    store.staffDetails = [...store.staffDetails.filter((d) => d.staff_id !== id), { staff_id: id, ...details, ...paths }];
    emit();
  },
  async addStaffOperation(i) {
    const p = store.pompistes.find((x) => x.id === i.staff_id);
    if (!p) throw new Error('Employé introuvable.');
    const amount = Math.round(i.amount * 100) / 100;
    if (!(amount > 0)) throw new Error('Indiquez un montant supérieur à 0.');
    const op: StaffOperation = {
      id: uid(), staff_id: p.id, staff_name: p.display_name, kind: i.kind, currency: i.currency, amount,
      caisse: i.kind === 'avance' ? -1 : i.kind === 'manquant' ? (i.from_cash ? -1 : 0) : 1,
      date: i.date, motif: i.motif, status: i.kind === 'avance' && i.pending ? 'en_attente' : 'accordee', created_at: new Date().toISOString(),
    };
    if (op.status === 'accordee') staffOperationEffect(op);
    store.staffOperations = [op, ...store.staffOperations];
    snapshotCapital();
    emit();
  },
  async decideStaffOperation(id, accept) {
    const op = store.staffOperations.find((o) => o.id === id && o.status === 'en_attente');
    if (!op) throw new Error('Cette demande a déjà été traitée.');
    if (accept) { staffOperationEffect(op); op.date = todayISO(); }
    op.status = accept ? 'accordee' : 'refusee';
    snapshotCapital();
    emit();
  },
  async deleteStaffOperation(id) {
    const op = store.staffOperations.find((o) => o.id === id);
    if (!op) throw new Error('Opération introuvable.');
    if (op.status === 'accordee') staffOperationEffect(op, true);
    store.staffOperations = store.staffOperations.filter((o) => o.id !== id);
    snapshotCapital();
    emit();
  },
  async staffFileUrls(paths) { return Object.fromEntries(paths.map((p) => [p, p])); },
  async deletePompiste(pompisteId) {
    const p = store.pompistes.find((x) => x.id === pompisteId);
    if (!p) return;
    // Conserve l'historique des ventes/capital : on délie les rapports (pompiste_id null).
    store.reports = store.reports.map((r) => (r.pompiste_id === pompisteId ? { ...r, pompiste_id: null as any } : r));
    store.salaryHistory = store.salaryHistory.filter((h) => h.pompiste_id !== pompisteId);
    store.pompistes = store.pompistes.filter((x) => x.id !== pompisteId);
    store.staffDetails = store.staffDetails.filter((x) => x.staff_id !== pompisteId);
    store.staffOperations = store.staffOperations.map((o) => (o.staff_id === pompisteId ? { ...o, staff_id: null } : o));
    // Supprime le compte de connexion lié + son mot de passe.
    if (p.user_id) {
      store.users = store.users.filter((u) => u.id !== p.user_id);
      const pw = loadPw(); delete pw[p.user_id]; savePw(pw);
    }
    emit();
  },
  async updatePompiste(id, patch: Partial<PompisteProfile>) {
    const p = store.pompistes.find((x) => x.id === id);
    if (p) { Object.assign(p, patch); emit(); }
  },
  async updateUserRole(userId, role) {
    const u = store.users.find((x) => x.id === userId);
    if (u) { u.role = role; emit(); }
  },

  async updateLanding(content) {
    store.landing = { ...content, updated_at: new Date().toISOString() };
    try {
      emit();
    } catch {
      throw new Error("Stockage local saturé : réduisez le nombre/poids des images de la galerie.");
    }
  },

  async uploadImage(file) {
    // Mode démo : image compressée stockée en data-URL dans le contenu.
    return fileToDataUrl(file);
  },

  async uploadAttachment(file) {
    // Mode démo : data-URL brute (images compressées, autres fichiers tels quels).
    const url = file.type.startsWith('image/') ? await fileToDataUrl(file) : await fileToRawDataUrl(file);
    return { file_url: url, file_name: file.name, file_type: file.type || 'application/octet-stream' };
  },

  async markNotificationRead(id) {
    const n = store.notifications.find((x) => x.id === id);
    if (n && !n.read) { n.read = true; emit(); }
  },

  /**
   * Réinitialise toutes les données TRANSACTIONNELLES (rapports, caisse,
   * dettes, commandes, salaires versés, historique capital, stock/mouvements,
   * notifications, communiqués) et remet les citernes à 0L.
   * CONSERVE : comptes (users/pompistes — juste le cumul manquants remis à 0),
   * pompes/citernes (définitions), prix/réglages, catégories de dépenses,
   * site vitrine. Action irréversible — confirmée côté UI avant l'appel.
   */
  async resetData() {
    const now = new Date().toISOString();
    store.reports = [];
    store.expenses = [];
    store.debts = [];
    store.debtPayments = [];
    store.supplierOrders = [];
    store.cashEntries = [];
    store.currencyExchanges = [];
    store.dailyClosings = [];
    store.capitalHistory = [];
    store.stockLogs = [];
    store.fuelMovements = [];
    store.announcements = [];
    store.notifications = [];
    store.salaryPayments = [];
    store.salaryHistory = [];
    store.staffOperations = [];
    store.cisterns = store.cisterns.map((c) => ({ ...c, current_l: 0, updated_at: now }));
    store.pompistes = store.pompistes.map((p) => ({ ...p, cumul_manquants_mois: 0, cumul_avances_fc: 0, cumul_avances_usd: 0 }));
    emit();
  },

  subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
};

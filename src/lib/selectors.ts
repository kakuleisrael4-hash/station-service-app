// =====================================================================
//  Sélecteurs / agrégations dérivées (purs, testables).
// =====================================================================
import type {
  CashEntry, Cistern, CurrencyExchange, Debt, DebtPayment, Expense, ExpenseCategory, PompisteProfile, Report, SalaryPayment, StaffOperation, Supplier, SupplierOrder,
} from '@/types';
import { FUEL_LABEL } from '@/constants';
import { currentPeriod } from './format';

const inPeriod = (r: Report, period: string) => r.report_date.startsWith(period) && r.status === 'valide';

export interface ChampionRow {
  pompiste: PompisteProfile;
  volume: number; // litres essence + gasoil
  avgStars: number;
  reports: number;
  points: number; // score composite volume + notation
}

/** Classement des champions du mois : 60% volume vendu, 40% notation. */
export function leaderboard(
  reports: Report[],
  pompistes: PompisteProfile[],
  period = currentPeriod(),
): ChampionRow[] {
  const rows: ChampionRow[] = pompistes
    .filter((p) => p.active && isPompiste(p))
    .map((pompiste) => {
      const rs = reports.filter((r) => r.pompiste_id === pompiste.id && inPeriod(r, period));
      const volume = rs.reduce((s, r) => s + r.essence_litrage + r.gasoil_litrage, 0);
      const stars = rs.map((r) => r.final_stars ?? 0).filter((x) => x > 0);
      const avgStars = stars.length ? stars.reduce((a, b) => a + b, 0) / stars.length : 0;
      return { pompiste, volume, avgStars, reports: rs.length, points: 0 };
    });

  const maxVol = Math.max(1, ...rows.map((r) => r.volume));
  for (const r of rows) {
    r.points = Math.round((r.volume / maxVol) * 60 + (r.avgStars / 5) * 40);
  }
  return rows.sort((a, b) => b.points - a.points || b.volume - a.volume);
}

export interface DailyVolume {
  date: string;
  essence: number;
  gasoil: number;
  total: number;
}

/** Série quotidienne de QUANTITÉS (litres) pour un pompiste — jamais de montants. */
export function pompisteDaily(reports: Report[], pompisteId: string, period = currentPeriod()): DailyVolume[] {
  const map = new Map<string, DailyVolume>();
  reports
    .filter((r) => r.pompiste_id === pompisteId && inPeriod(r, period))
    .forEach((r) => {
      const e = map.get(r.report_date) ?? { date: r.report_date, essence: 0, gasoil: 0, total: 0 };
      e.essence += r.essence_litrage;
      e.gasoil += r.gasoil_litrage;
      e.total = e.essence + e.gasoil;
      map.set(r.report_date, e);
    });
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Série quotidienne globale de la station (tous pompistes). */
export function globalDaily(reports: Report[], period = currentPeriod()): DailyVolume[] {
  const map = new Map<string, DailyVolume>();
  reports
    .filter((r) => inPeriod(r, period))
    .forEach((r) => {
      const e = map.get(r.report_date) ?? { date: r.report_date, essence: 0, gasoil: 0, total: 0 };
      e.essence += r.essence_litrage;
      e.gasoil += r.gasoil_litrage;
      e.total = e.essence + e.gasoil;
      map.set(r.report_date, e);
    });
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export interface ShareRow {
  name: string;
  value: number;
}

/** Parts de volume vendu par pompiste (pour le camembert viewer). */
export function volumeShare(reports: Report[], pompistes: PompisteProfile[], period = currentPeriod()): ShareRow[] {
  const volume = (rs: Report[]) => rs.reduce((s, r) => s + r.essence_litrage + r.gasoil_litrage, 0);
  const month = reports.filter((r) => inPeriod(r, period));
  // Les ventes d'un employé parti restent comptées : les parts font bien 100 %.
  return [
    ...pompistes.map((p) => ({ name: p.display_name, value: volume(month.filter((r) => r.pompiste_id === p.id)) })),
    { name: 'Anciens employés', value: volume(month.filter((r) => !pompistes.some((p) => p.id === r.pompiste_id))) },
  ].filter((row) => row.value > 0);
}

export interface PayrollBreakdown {
  base_fc: number;
  base_usd: number;
  retenue_fc: number; // manquant déduit de la part FC
  retenue_usd: number; // manquant déduit de la part USD (converti au taux)
  avance_fc: number; // avances déduites de la part FC
  avance_usd: number; // avances déduites de la part USD
  net_fc: number;
  net_usd: number;
  reste_fc: number; // manquant dépassant tout le salaire : reporté au mois suivant
  reste_avance_fc: number; // avances dépassant tout le salaire : reportées
  reste_avance_usd: number;
  net_total_fc: number; // net consolidé en FC (net_fc + net_usd * taux)
}

const cents = (x: number) => Math.max(0, Math.round(x * 100) / 100);

/**
 * Répartit ce que doit l'employé sur les sommes retenues (miroir de pay_salary
 * en SQL). Chaque devise est retenue d'abord sur sa part de salaire (manquants
 * avant avances), puis le surplus sur l'autre part au taux du jour.
 */
function settle(p: PompisteProfile, keptFc: number, keptUsd: number, taux: number) {
  let fc = keptFc, usd = keptUsd;
  let m = p.cumul_manquants_mois, af = p.cumul_avances_fc, au = p.cumul_avances_usd;
  const t = { retenue_fc: 0, retenue_usd: 0, avance_fc: 0, avance_usd: 0 };
  let x = Math.min(au, usd); au -= x; usd -= x; t.avance_usd += x;
  x = Math.min(m, fc); m -= x; fc -= x; t.retenue_fc += x;
  x = Math.min(af, fc); af -= x; fc -= x; t.avance_fc += x;
  if (taux > 0) {
    x = Math.min(m, usd * taux); m -= x; usd -= x / taux; t.retenue_usd += x / taux;
    x = Math.min(af, usd * taux); af -= x; usd -= x / taux; t.avance_usd += x / taux;
    x = Math.min(au, fc / taux); au -= x; fc -= x * taux; t.avance_fc += x * taux;
  }
  return { ...t, fc: Math.max(0, fc), usd: Math.max(0, usd), m: cents(m), af: cents(af), au: cents(au) };
}

/**
 * Salaire net bi-devise : salaire de base − manquants − avances. Ce qui dépasse
 * le salaire entier est reporté au mois suivant : le net n'est jamais négatif.
 */
export function payrollOf(p: PompisteProfile, taux: number): PayrollBreakdown {
  const s = settle(p, p.base_salary, p.base_salary_usd, taux);
  return {
    base_fc: p.base_salary, base_usd: p.base_salary_usd,
    retenue_fc: s.retenue_fc, retenue_usd: s.retenue_usd, avance_fc: s.avance_fc, avance_usd: s.avance_usd,
    net_fc: s.fc, net_usd: s.usd, reste_fc: s.m, reste_avance_fc: s.af, reste_avance_usd: s.au,
    net_total_fc: s.fc + s.usd * taux,
  };
}

/**
 * Ce que l'employé doit encore après un paiement (miroir de pay_salary en SQL) :
 * seul ce qui a réellement été retenu (salaire de base − montant versé) est soldé.
 */
export function resteApresPaie(p: PompisteProfile, paidFc: number, paidUsd: number, taux: number) {
  const s = settle(p, Math.max(0, p.base_salary - paidFc), Math.max(0, p.base_salary_usd - paidUsd), taux);
  // Arrondi au centime du montant USD : pas de faux report.
  const z = (x: number) => (paidUsd > 0 && x <= taux * 0.01 ? 0 : x);
  return { manquant: z(s.m), avance_fc: z(s.af), avance_usd: s.au };
}

/** Seuls les pompistes font des rapports et entrent au classement. */
export const isPompiste = (p: PompisteProfile) => /pompiste/i.test(p.poste);

export interface PayrollRow {
  pompiste: PompisteProfile;
  b: PayrollBreakdown;
}

export function payroll(pompistes: PompisteProfile[], taux: number): PayrollRow[] {
  return pompistes.filter((p) => p.active).map((p) => ({ pompiste: p, b: payrollOf(p, taux) }));
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byDay = (a: Report, b: Report) => order(a.report_date, b.report_date) || order(a.created_at, b.created_at);
/** Une pompe non utilisée enregistrée 0 → 0 ne dit rien de son compteur. */
const known = (p: Report['pump_readings'][number]) => p.index_open > 0 || p.index_close > 0;

/**
 * Continuité des index pour un rapport daté `day` : pour chaque pompe, la
 * fermeture du rapport qui PRÉCÈDE cette date (proposée en ouverture) et
 * l'ouverture du premier rapport qui la SUIT (rapport saisi en retard).
 */
export function indexAround(reports: Report[], day: string) {
  const before: Record<string, number> = {}, after: Record<string, { index: number; date: string }> = {};
  for (const r of reports.filter((x) => x.status === 'valide').sort(byDay)) {
    for (const p of r.pump_readings.filter(known)) {
      if (r.report_date <= day) before[p.pump_id] = p.index_close;
      else after[p.pump_id] ??= { index: p.index_open, date: r.report_date };
    }
  }
  return { before, after };
}

/** Ruptures d'index entre deux rapports qui se suivent sur la même pompe. */
export function indexGaps(reports: Report[]) {
  const last: Record<string, { index: number; report: Report }> = {};
  const out: { pump_id: string; prev: Report; report: Report; gap: number }[] = [];
  for (const r of reports.filter((x) => x.status === 'valide').sort(byDay)) {
    for (const p of r.pump_readings.filter(known)) {
      const l = last[p.pump_id], gap = l ? Math.round((p.index_open - l.index) * 100) / 100 : 0;
      if (l && gap) out.push({ pump_id: p.pump_id, prev: l.report, report: r, gap });
      last[p.pump_id] = { index: p.index_close, report: r };
    }
  }
  return out;
}

export function stationRH(pompistes: PompisteProfile[], taux: number) {
  const active = pompistes.filter((p) => p.active);
  const masseSalariale = active.reduce((s, p) => s + p.base_salary + p.base_salary_usd * taux, 0);
  const totalManquants = active.reduce((s, p) => s + p.cumul_manquants_mois, 0);
  const totalAvances = active.reduce((s, p) => s + p.cumul_avances_fc + p.cumul_avances_usd * taux, 0);
  const netGlobal = active.reduce((s, p) => s + payrollOf(p, taux).net_total_fc, 0);
  return { masseSalariale, totalManquants, totalAvances, netGlobal, headcount: active.length };
}

// ===================== FINANCE : CAISSE / CAPITAL ====================

/** Montant déjà remboursé sur une dette. */
export function debtPaid(debt: Debt, payments: DebtPayment[]): number {
  return payments.filter((p) => p.debt_id === debt.id).reduce((s, p) => s + p.amount, 0);
}

/** Origine d'une dette, en clair. */
export const debtOrigin = (d: Debt) => (d.nature === 'caisse' ? 'Argent de caisse' : d.fuel ? FUEL_LABEL[d.fuel] : '');

/** Reste dû sur une dette. */
export function debtRemaining(debt: Debt, payments: DebtPayment[]): number {
  return Math.max(debt.total_amount - debtPaid(debt, payments), 0);
}

/** Décaissement réel d'une commande fournisseur : montant versé à la commande
 *  (prix total ; simple acompte sur les anciennes commandes), ou prix pro-raté
 *  au volume livré si livrée totalement ou partiellement. */
export function orderCashOut(o: SupplierOrder): number {
  return o.status === 'livre' || o.status === 'partielle' ? o.purchase_price : o.deposit;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const findSupplier = (suppliers: Supplier[], name: string) => suppliers.find((s) => sameName(s.name, name));

/** Activité d'un fournisseur, calculée sur ses commandes. */
export function supplierStats(s: Supplier, orders: SupplierOrder[]) {
  const mine = orders.filter((o) => (o.supplier_id ? o.supplier_id === s.id : sameName(o.supplier_name, s.name)));
  const done = mine.filter((o) => o.status !== 'en_cours');
  return {
    count: mine.filter((o) => !o.parent_order_id).length, // un reliquat n'est pas une nouvelle commande
    pending: mine.length - done.length,
    delivered: done.reduce((t, o) => t + o.volume_l, 0),
    paid: mine.reduce((t, o) => t + orderCashOut(o), 0),
    last: mine.reduce((d, o) => (o.order_date > d ? o.order_date : d), ''),
  };
}

export interface CaisseBalance {
  fc: number; // solde en Francs
  usd: number; // solde en Dollars (physiques)
  total_fc: number; // FC + USD * taux
}

/**
 * Caisse à DOUBLE COMPARTIMENT (FC + USD).
 *   - FC : billets FC des ventes + remboursements FC + change reçu − dépenses FC hors-rapport − fournisseurs
 *   - USD : dollars encaissés au billetage + remboursements USD + change reçu − dépenses USD hors-rapport
 *   Les dettes de caisse (argent prêté) sortent du compartiment de leur devise.
 *   Total_Caisse_FC = Solde_FC + Solde_USD × Taux_du_jour.
 * (Les dépenses d'un rapport sont déjà déduites dans son billetage / total_a_remettre.
 *  Le bureau de change TRANSFÈRE entre compartiments — neutre sur total_fc au taux
 *  du jour, sauf écart si le taux de l'opération diffère du taux courant.)
 */
export function computeCaisse(
  reports: Report[],
  expenses: Expense[],
  debtPayments: DebtPayment[],
  orders: SupplierOrder[],
  taux: number,
  cashEntries: CashEntry[],
  salaryPayments: SalaryPayment[],
  exchanges: CurrencyExchange[],
  staffOps: StaffOperation[],
  debts: Debt[],
): CaisseBalance {
  // Caisse = uniquement les rapports CLÔTURÉS (reconnaissance financière à la clôture).
  const valides = reports.filter((r) => r.status === 'valide' && r.closed);
  const salesFC = valides.reduce((s, r) => s + r.total_billetage_fc, 0);
  const salesUSD = valides.reduce((s, r) => s + r.total_usd, 0);
  const payFC = debtPayments.filter((p) => p.currency === 'FC').reduce((s, p) => s + p.amount, 0);
  const payUSD = debtPayments.filter((p) => p.currency === 'USD').reduce((s, p) => s + p.amount, 0);
  const stand = expenses.filter((e) => !e.report_id);
  // Dépenses mixtes : la part FC sort du compartiment FC, la part USD du compartiment USD.
  const expFC = stand.reduce((s, e) => s + (e.amount || 0), 0);
  const expUSD = stand.reduce((s, e) => s + (e.amount_usd || 0), 0);
  const fournisseurs = orders.reduce((s, o) => s + orderCashOut(o), 0); // décaissements en FC
  const apportFC = cashEntries.filter((c) => c.currency === 'FC').reduce((s, c) => s + c.amount, 0);
  const apportUSD = cashEntries.filter((c) => c.currency === 'USD').reduce((s, c) => s + c.amount, 0);
  // Salaires versés = décaissements de la caisse (par devise).
  const salaireFC = salaryPayments.reduce((s, p) => s + p.montant_paye_fc, 0);
  const salaireUSD = salaryPayments.reduce((s, p) => s + p.montant_paye_usd, 0);
  // Bureau de change : USD->FC retire des USD et ajoute des FC (et inversement).
  const usdToFc = exchanges.filter((e) => e.direction === 'usd_to_fc');
  const fcToUsd = exchanges.filter((e) => e.direction === 'fc_to_usd');
  const exchFcDelta = usdToFc.reduce((s, e) => s + e.amount_to, 0) - fcToUsd.reduce((s, e) => s + e.amount, 0);
  const exchUsdDelta = fcToUsd.reduce((s, e) => s + e.amount_to, 0) - usdToFc.reduce((s, e) => s + e.amount, 0);
  // Personnel : avances versées (−) et remboursements reçus (+). Une demande en attente ne compte pas.
  const perso = (c: string) => staffOps.filter((o) => o.status === 'accordee' && o.currency === c).reduce((s, o) => s + o.amount * o.caisse, 0);
  // Dettes de caisse : l'argent prêté est sorti ; ses remboursements sont dans payFC / payUSD.
  const prete = (c: string) => debts.filter((d) => d.nature === 'caisse' && d.currency === c).reduce((s, d) => s + d.total_amount, 0);
  const fc = salesFC + payFC + apportFC + exchFcDelta + perso('FC') - prete('FC') - expFC - fournisseurs - salaireFC;
  const usd = salesUSD + payUSD + apportUSD + exchUsdDelta + perso('USD') - prete('USD') - expUSD - salaireUSD;
  return { fc, usd, total_fc: fc + usd * taux };
}

/** Citernes à surveiller : sous 15 % de leur capacité, ou au fond de cuve. */
export const lowCisterns = (cisterns: Cistern[]) => cisterns.filter((c) => c.capacity_l > 0 && (c.current_l < c.capacity_l * 0.15 || (c.fond_l > 0 && c.current_l <= c.fond_l)));

/** Valeur du stock carburant = Σ (litres restants × prix d'ACHAT/coût), PAS
 *  le prix de vente — sinon le Capital compterait la marge non réalisée
 *  (bénéfice potentiel sur du carburant pas encore vendu) comme de l'argent
 *  réel. Cohérent avec pendingOrdersValue (déjà valorisée au prix d'achat). */
export function stockValue(cisterns: Cistern[], buyPrices: { super: number; gasoil: number }): number {
  return cisterns.reduce((s, c) => s + c.current_l * (c.fuel === 'gasoil' ? buyPrices.gasoil : buyPrices.super), 0);
}

/** Dettes recouvrables converties en FC = Σ restes dus (×taux si la dette est en USD). */
export function recoverableDebtsFC(debts: Debt[], payments: DebtPayment[], taux: number): number {
  return debts
    .filter((d) => d.status === 'en_attente')
    .reduce((s, d) => s + debtRemaining(d, payments) * (d.currency === 'USD' ? taux : 1), 0);
}

/** Valeur des commandes fournisseurs « en cours » = Σ ACOMPTES versés
 *  (PAS le prix total). Tant qu'une commande n'est pas livrée, seul
 *  l'acompte a réellement quitté la caisse (cf. orderCashOut) — compter le
 *  prix total ici gonflerait le Capital de la part non encore payée
 *  (un simple contrat non exécuté n'est pas un actif réel). Une fois livrée,
 *  la commande sort de ce calcul et sa valeur apparaît dans stockValue. */
export function pendingOrdersValue(orders: SupplierOrder[]): number {
  return orders.filter((o) => o.status === 'en_cours').reduce((s, o) => s + o.deposit, 0);
}

/** Valeur TOTALE (coût d'achat complet, pas juste l'acompte) des commandes
 *  « en cours » — purement INFORMATIF (ex: carte « valeur des commandes en
 *  transit »). NE PAS additionner au Capital : la part non encore payée au
 *  fournisseur n'est pas de l'argent réel tant que la commande n'est pas
 *  réglée (cf. pendingOrdersValue, qui reste la seule valeur comptée dans le
 *  Capital). Une fois livrée (statut 'livre'/'partielle'), la commande sort
 *  naturellement de ce total (filtre 'en_cours') et sa valeur réapparaît
 *  dans stockValue via le volume désormais en citerne. */
export function pendingOrdersFullCost(orders: SupplierOrder[]): number {
  return orders.filter((o) => o.status === 'en_cours').reduce((s, o) => s + o.purchase_price, 0);
}

export interface CapitalBreakdown {
  caisse: number;
  stock_value: number;
  orders_value: number;
  orders_full_cost: number; // informatif uniquement (cf. pendingOrdersFullCost)
  capital: number;
}

/**
 * Capital (FC) = Argent en Caisse (FC + USD convertis) + Valeur du Stock
 *              Carburant + Acomptes versés sur Commandes Fournisseurs en cours.
 * Les dettes clients ne sont PAS incluses : ce sont des créances (pas encore
 * de l'argent réel) — elles sont suivies séparément dans l'onglet Dettes.
 * (orders_value = Σ acomptes, pas le prix total — cf. pendingOrdersValue.)
 */
export function computeCapital(
  reports: Report[],
  cisterns: Cistern[],
  expenses: Expense[],
  debtPayments: DebtPayment[],
  orders: SupplierOrder[],
  taux: number,
  buyPrices: { super: number; gasoil: number },
  cashEntries: CashEntry[],
  salaryPayments: SalaryPayment[],
  exchanges: CurrencyExchange[],
  staffOps: StaffOperation[],
  debts: Debt[],
): CapitalBreakdown {
  const caisse = computeCaisse(reports, expenses, debtPayments, orders, taux, cashEntries, salaryPayments, exchanges, staffOps, debts).total_fc;
  const sv = stockValue(cisterns, buyPrices);
  const ov = pendingOrdersValue(orders);
  const ofc = pendingOrdersFullCost(orders);
  return { caisse, stock_value: sv, orders_value: ov, orders_full_cost: ofc, capital: caisse + sv + ov };
}

// =================== VENTES PAR CARBURANT (clôturées) ===============
export interface FuelSales {
  superVol: number;
  superMontant: number;
  gasoilVol: number;
  gasoilMontant: number;
}

/** Détail des ventes Super vs Gasoil (volume + montant) sur les rapports clôturés. */
export function salesByFuel(reports: Report[]): FuelSales {
  const closed = reports.filter((r) => r.status === 'valide' && r.closed);
  return {
    superVol: closed.reduce((s, r) => s + r.essence_litrage, 0),
    superMontant: closed.reduce((s, r) => s + r.essence_montant, 0),
    gasoilVol: closed.reduce((s, r) => s + r.gasoil_litrage, 0),
    gasoilMontant: closed.reduce((s, r) => s + r.gasoil_montant, 0),
  };
}

// =================== CAPITAL VENTILÉ PAR DEVISE =====================
export interface CapitalByCurrency {
  usd: { caisse: number; total: number }; // natif USD
  fc: { caisse: number; stock: number; orders: number; total: number }; // natif FC
  taux: number;
  usdInFc: number; // total USD converti au taux
  grandTotalFc: number; // FC + USD*taux (== computeCapital.capital)
}

/**
 * Ventile le capital (Caisse + Stock + Acomptes commandes — SANS les
 * dettes, cf. computeCapital) par devise d'origine :
 *   • Bloc USD (natif) : caisse USD.
 *   • Bloc FC (natif)  : caisse FC + valeur stock + acomptes commandes en cours.
 *   • Grand Total FC   : Bloc FC + Bloc USD × taux.
 * (Stock & commandes fournisseurs sont libellés en FC dans le modèle de données.)
 */
export function capitalByCurrency(
  reports: Report[],
  cisterns: Cistern[],
  expenses: Expense[],
  debtPayments: DebtPayment[],
  orders: SupplierOrder[],
  taux: number,
  buyPrices: { super: number; gasoil: number },
  cashEntries: CashEntry[],
  salaryPayments: SalaryPayment[],
  exchanges: CurrencyExchange[],
  staffOps: StaffOperation[],
  debts: Debt[],
): CapitalByCurrency {
  const caisse = computeCaisse(reports, expenses, debtPayments, orders, taux, cashEntries, salaryPayments, exchanges, staffOps, debts);
  const stock = stockValue(cisterns, buyPrices);
  const orders_ = pendingOrdersValue(orders);
  const usdTotal = caisse.usd;
  const fcTotal = caisse.fc + stock + orders_;
  const usdInFc = usdTotal * taux;
  return {
    usd: { caisse: caisse.usd, total: usdTotal },
    fc: { caisse: caisse.fc, stock, orders: orders_, total: fcTotal },
    taux,
    usdInFc,
    grandTotalFc: fcTotal + usdInFc,
  };
}

export interface CategorySpend {
  category: ExpenseCategory;
  total: number;
}

// =================== RENTABILITÉ : BÉNÉFICES vs DÉPENSES =============
export interface ProfitExpensePoint {
  date: string;
  benefices: number; // marge nette carburant
  depenses: number; // toutes dépenses (FC)
}
export interface ProfitVsExpenses {
  series: ProfitExpensePoint[];
  totalBenefices: number;
  totalDepenses: number;
  resultat: number; // bénéfices - dépenses
  deficit: boolean; // dépenses > bénéfices sur la période
}

/** Croise bénéfices carburant et dépenses par jour sur une période. */
export function profitVsExpenses(reports: Report[], expenses: Expense[], period = currentPeriod()): ProfitVsExpenses {
  const map = new Map<string, ProfitExpensePoint>();
  const get = (d: string) => {
    let e = map.get(d);
    if (!e) { e = { date: d, benefices: 0, depenses: 0 }; map.set(d, e); }
    return e;
  };
  reports
    .filter((r) => r.status === 'valide' && r.closed && r.report_date.startsWith(period))
    .forEach((r) => { get(r.report_date).benefices += r.benefice || 0; });
  // Même règle que les bénéfices : un rapport non clôturé ne compte pas encore.
  const pending = new Set(reports.filter((r) => !r.closed).map((r) => r.id));
  expenses
    .filter((e) => e.date.startsWith(period) && !(e.report_id && pending.has(e.report_id)))
    .forEach((ex) => { get(ex.date).depenses += ex.amount_fc || 0; });
  const series = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  const totalBenefices = series.reduce((s, p) => s + p.benefices, 0);
  const totalDepenses = series.reduce((s, p) => s + p.depenses, 0);
  return { series, totalBenefices, totalDepenses, resultat: totalBenefices - totalDepenses, deficit: totalDepenses > totalBenefices };
}

/** Bénéfice cumulé total (tous rapports validés). */
export function totalBenefice(reports: Report[]): number {
  return reports.filter((r) => r.status === 'valide' && r.closed).reduce((s, r) => s + (r.benefice || 0), 0);
}

/** Dépenses agrégées par catégorie (pour le camembert analytique). */
export function expensesByCategory(
  expenses: Expense[],
  categories: ExpenseCategory[],
  period?: string,
): CategorySpend[] {
  const filtered = period ? expenses.filter((e) => e.date.startsWith(period)) : expenses;
  return categories
    .map((category) => ({
      category,
      total: filtered.filter((e) => e.category_id === category.id).reduce((s, e) => s + e.amount_fc, 0),
    }))
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total);
}

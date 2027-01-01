// =====================================================================
//  Moteur de calcul TEMPS RÉEL — source de vérité côté client.
//  Calcule par POMPE (4) puis agrège par carburant (Super / Gasoil).
//  Réplique des triggers SQL (public.reports_recompute).
// =====================================================================
import type { Billetage, ComputedReport, DebtDraft, Expense, FuelType, Pump, PumpReading, ReportDraft } from '@/types';
import { todayISO } from './format';
import { BALANCE_TOLERANCE, BILLETS_FC, BUY_PRICE_BY_FUEL, PRICE_BY_FUEL, PUMPS, pumpById } from '@/constants';

/** Contexte de calcul : config pompes + prix courants (défaut = constantes). */
export interface CalcContext {
  pumps?: Pump[];
  prices?: Record<FuelType, number>; // prix de vente
  buyPrices?: Record<FuelType, number>; // prix d'achat (pour la marge)
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

/** Au centime, comme les colonnes de la base. */
export const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Litrage = Fermeture - Ouverture (jamais négatif). */
export function litrage(open: number, close: number): number {
  return r2(Math.max(num(close) - num(open), 0));
}

export function sumBilletageFC(b: Billetage): number {
  return BILLETS_FC.reduce((acc, coupure) => acc + coupure * num(b[String(coupure)]), 0);
}

/** Coût total d'une dépense en FC : part FC + part USD convertie au taux du jour. */
export function expenseFC(e: Expense, taux: number): number {
  return r2(num(e.amount) + num(e.amount_usd) * num(taux));
}

export function sumExpensesFC(expenses: Expense[], taux: number): number {
  return expenses.reduce((acc, e) => acc + expenseFC(e, taux), 0);
}

/** Coût total d'une créance client en FC (conversion USD -> FC au taux du jour). */
export function debtFC(d: DebtDraft, taux: number): number {
  return r2(d.currency === 'USD' ? num(d.total_amount) * num(taux) : num(d.total_amount));
}

export function sumDebtsFC(debts: DebtDraft[], taux: number): number {
  return debts.reduce((acc, d) => acc + debtFC(d, taux), 0);
}

/** Construit les relevés de pompe (litrage + montant par pompe). */
export function buildPumpReadings(draft: ReportDraft, ctx: CalcContext = {}): PumpReading[] {
  const pumpsCfg = ctx.pumps ?? PUMPS;
  const prices = ctx.prices ?? PRICE_BY_FUEL;
  const find = (id: string) => pumpsCfg.find((p) => p.id === id) ?? pumpById(id);
  return draft.pumps.map((pd) => {
    const pump = find(pd.pump_id);
    const fuel = pump?.fuel ?? 'super';
    const unit_price = prices[fuel];
    const brut = litrage(pd.index_open, pd.index_close);
    // RC (Retour Citerne) : ne peut excéder le litrage sorti — le surplus retourné
    // n'a jamais quitté la citerne, donc jamais vendu ni décrémenté (cf. closeDay).
    const rc = Math.min(Math.max(num(pd.rc_liters), 0), brut);
    const l = r2(brut - rc);
    return {
      pump_id: pd.pump_id,
      fuel,
      cistern_id: pump?.cistern_id ?? '',
      index_open: num(pd.index_open),
      index_close: num(pd.index_close),
      litrage: l,
      unit_price,
      montant: r2(l * unit_price),
      rc_liters: rc,
    };
  });
}

export function computeReport(d: ReportDraft, ctx: CalcContext = {}): ComputedReport {
  const pumps = buildPumpReadings(d, ctx);

  const essence_litrage = pumps.filter((p) => p.fuel === 'super').reduce((s, p) => s + p.litrage, 0);
  const gasoil_litrage = pumps.filter((p) => p.fuel === 'gasoil').reduce((s, p) => s + p.litrage, 0);
  const essence_montant = pumps.filter((p) => p.fuel === 'super').reduce((s, p) => s + p.montant, 0);
  const gasoil_montant = pumps.filter((p) => p.fuel === 'gasoil').reduce((s, p) => s + p.montant, 0);

  const total_depenses = sumExpensesFC(d.expenses, d.taux_journalier);
  const total_dettes = sumDebtsFC(d.debts, d.taux_journalier);
  const manquant = num(d.manquant);

  const total_a_remettre = r2(essence_montant + gasoil_montant - total_depenses - total_dettes - manquant);

  const total_billetage_fc = sumBilletageFC(d.billetage);
  const total_usd_fc = r2(num(d.total_usd) * num(d.taux_journalier));
  const total_encaisse = total_billetage_fc + total_usd_fc;

  const ecart = r2(total_encaisse - total_a_remettre);
  const is_balanced = Math.abs(ecart) <= BALANCE_TOLERANCE;

  // Marge bénéficiaire (Prix de Vente - Prix d'Achat) et bénéfice du rapport.
  const sale = ctx.prices ?? PRICE_BY_FUEL;
  const buy = ctx.buyPrices ?? BUY_PRICE_BY_FUEL;
  const marge_super = num(sale.super) - num(buy.super);
  const marge_gasoil = num(sale.gasoil) - num(buy.gasoil);
  const benefice = r2(essence_montant - essence_litrage * num(buy.super) + gasoil_montant - gasoil_litrage * num(buy.gasoil));

  return {
    pumps,
    essence_litrage,
    essence_montant,
    gasoil_litrage,
    gasoil_montant,
    total_depenses,
    total_dettes,
    total_a_remettre,
    total_billetage_fc,
    total_usd_fc,
    total_encaisse,
    ecart,
    is_balanced,
    auto_score: null, // notation automatique supprimée : l'admin note librement (étoiles)
    marge_super,
    marge_gasoil,
    benefice,
  } as ComputedReport;
}

export function validateDraft(d: ReportDraft, c: ComputedReport): string[] {
  const errors: string[] = [];
  if (!d.pompiste_id) errors.push('Sélectionnez un pompiste.');
  if (!d.report_date) errors.push('Indiquez la date du rapport.');
  else if (d.report_date > todayISO()) errors.push('La date du rapport ne peut pas être dans le futur.');
  d.pumps.forEach((p) => {
    const nom = pumpById(p.pump_id)?.label ?? p.pump_id;
    if (p.index_open < 0 || p.index_close < 0 || p.rc_liters < 0) errors.push(`${nom} : un index ou un retour ne peut pas être négatif.`);
    else if (p.index_close < p.index_open) errors.push(`${nom} : l'index de fermeture ne peut pas être inférieur à l'ouverture (${p.index_open.toLocaleString('fr-FR')}).`);
    else if (p.rc_liters > litrage(p.index_open, p.index_close)) errors.push(`${nom} : le retour citerne (${p.rc_liters.toLocaleString('fr-FR')} L) dépasse les litres sortis.`);
  });
  if (d.prices && !(d.prices.super > 0 && d.prices.gasoil > 0)) errors.push('Indiquez le prix de vente du Super et du Gasoil.');
  if (num(d.manquant) < 0 || num(d.total_usd) < 0 || Object.values(d.billetage).some((q) => num(q) < 0)
    || d.expenses.some((e) => num(e.amount) < 0 || num(e.amount_usd) < 0) || d.debts.some((x) => num(x.total_amount) < 0 || num(x.liters) < 0))
    errors.push('Un montant ou une quantité ne peut pas être négatif.');
  if (Object.values(d.billetage).some((q) => !Number.isInteger(num(q)))) errors.push('Le nombre de billets doit être un nombre entier.');
  if (d.expenses.some((e) => (num(e.amount) > 0 || num(e.amount_usd) > 0) && !e.category_id))
    errors.push('Chaque dépense doit avoir une catégorie.');
  d.debts.forEach((x) => {
    const named = x.client_name.trim();
    if (num(x.total_amount) > 0 && !named) errors.push('Chaque créance (dette) doit avoir un nom de client.');
    // Une dette sans montant disparaissait sans avertissement à l'enregistrement.
    if (num(x.total_amount) === 0 && (named || num(x.liters) > 0)) errors.push(`La dette${named ? ` de ${named}` : ''} n'a pas de montant.`);
  });
  const hasUsdExpense = d.expenses.some((e) => num(e.amount_usd) > 0);
  const hasUsdDebt = d.debts.some((x) => x.currency === 'USD' && num(x.total_amount) > 0);
  if ((num(d.total_usd) > 0 || hasUsdExpense || hasUsdDebt) && num(d.taux_journalier) <= 0)
    errors.push('Renseignez le taux journalier pour convertir les USD.');
  // NB : un écart X ≠ Y ne bloque PLUS la validation. Il est confirmé par
  // l'admin (pop-up) puis imputé comme manquant officiel (voir NewReportForm).
  return errors;
}

/** Montant d'un crédit = litres × prix, dans sa devise. */
export function debtAmount(d: Pick<DebtDraft, 'fuel' | 'liters' | 'currency'>, prices: Record<FuelType, number>, taux: number): number {
  const total = num(d.liters) * num(prices[d.fuel]);
  return d.currency === 'USD' ? (num(taux) > 0 ? r2(total / num(taux)) : 0) : r2(total);
}


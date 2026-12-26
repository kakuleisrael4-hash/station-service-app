// =====================================================================
//  Moteur de calcul TEMPS RÉEL — source de vérité côté client.
//  Calcule par POMPE (4) puis agrège par carburant (Super / Gasoil).
//  Réplique des triggers SQL (public.reports_recompute).
// =====================================================================
import type { Billetage, ComputedReport, DebtDraft, Expense, FuelType, Pump, PumpReading, ReportDraft } from '@/types';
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

/** Litrage = Fermeture - Ouverture (jamais négatif). */
export function litrage(open: number, close: number): number {
  return Math.max(num(close) - num(open), 0);
}

export function sumBilletageFC(b: Billetage): number {
  return BILLETS_FC.reduce((acc, coupure) => acc + coupure * num(b[String(coupure)]), 0);
}

/** Coût total d'une dépense en FC : part FC + part USD convertie au taux du jour. */
export function expenseFC(e: Expense, taux: number): number {
  return num(e.amount) + num(e.amount_usd) * num(taux);
}

export function sumExpensesFC(expenses: Expense[], taux: number): number {
  return expenses.reduce((acc, e) => acc + expenseFC(e, taux), 0);
}

/** Coût total d'une créance client en FC (conversion USD -> FC au taux du jour). */
export function debtFC(d: DebtDraft, taux: number): number {
  return d.currency === 'USD' ? num(d.total_amount) * num(taux) : num(d.total_amount);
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
    const l = brut - rc;
    return {
      pump_id: pd.pump_id,
      fuel,
      cistern_id: pump?.cistern_id ?? '',
      index_open: num(pd.index_open),
      index_close: num(pd.index_close),
      litrage: l,
      unit_price,
      montant: l * unit_price,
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

  const total_a_remettre = essence_montant + gasoil_montant - total_depenses - total_dettes - manquant;

  const total_billetage_fc = sumBilletageFC(d.billetage);
  const total_usd_fc = num(d.total_usd) * num(d.taux_journalier);
  const total_encaisse = total_billetage_fc + total_usd_fc;

  const ecart = total_encaisse - total_a_remettre;
  const is_balanced = Math.abs(ecart) <= BALANCE_TOLERANCE;

  // Marge bénéficiaire (Prix de Vente - Prix d'Achat) et bénéfice du rapport.
  const sale = ctx.prices ?? PRICE_BY_FUEL;
  const buy = ctx.buyPrices ?? BUY_PRICE_BY_FUEL;
  const marge_super = num(sale.super) - num(buy.super);
  const marge_gasoil = num(sale.gasoil) - num(buy.gasoil);
  const benefice = essence_litrage * marge_super + gasoil_litrage * marge_gasoil;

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
  c.pumps.forEach((p) => {
    if (p.index_close < p.index_open) {
      const pump = pumpById(p.pump_id);
      errors.push(`${pump?.label ?? p.pump_id} : l'index de fermeture ne peut pas être inférieur à l'ouverture (${p.index_open.toLocaleString('fr-FR')}).`);
    }
  });
  if (d.expenses.some((e) => (num(e.amount) > 0 || num(e.amount_usd) > 0) && !e.category_id))
    errors.push('Chaque dépense doit avoir une catégorie.');
  if (d.debts.some((deb) => num(deb.total_amount) > 0 && !deb.client_name.trim()))
    errors.push('Chaque créance (dette) doit avoir un nom de client.');
  const hasUsdExpense = d.expenses.some((e) => num(e.amount_usd) > 0);
  const hasUsdDebt = d.debts.some((x) => x.currency === 'USD' && num(x.total_amount) > 0);
  if ((num(d.total_usd) > 0 || hasUsdExpense || hasUsdDebt) && num(d.taux_journalier) <= 0)
    errors.push('Renseignez le taux journalier pour convertir les USD.');
  // NB : un écart X ≠ Y ne bloque PLUS la validation. Il est confirmé par
  // l'admin (pop-up) puis imputé comme manquant officiel (voir NewReportForm).
  return errors;
}

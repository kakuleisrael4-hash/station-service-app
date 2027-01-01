// =====================================================================
//  Incohérences possibles d'un rapport en cours de saisie. Elles n'empêchent
//  pas d'enregistrer : elles disent ce qui ne colle pas, et de combien.
// =====================================================================
import type { Cistern, ComputedReport, FuelType, Report, ReportDraft } from '@/types';
import { FUEL_LABEL } from '@/constants';
import { debtAmount, r2 } from './calc';
import { indexAround } from './selectors';
import { pendingExit } from './stock';
import { liters, money, shortDate } from './format';

const nb = (n: number) => n.toLocaleString('fr-FR');

export function reportHints(d: ReportDraft, c: ComputedReport, reports: Report[], cisterns: Cistern[], prices: Record<FuelType, number>) {
  const pumps: Record<string, string[]> = {}, general: string[] = [];
  const { before, after } = indexAround(reports, d.report_date);

  for (const p of c.pumps) {
    const out: string[] = [], prev = before[p.pump_id], next = after[p.pump_id];
    const gap = prev == null ? 0 : r2(p.index_open - prev);
    if (gap > 0) out.push(`Dernière fermeture : ${nb(prev)}. ${liters(gap)} ne sont dans aucun rapport.`);
    if (gap < 0) out.push(`Dernière fermeture : ${nb(prev)}. ${liters(-gap)} sont déjà comptés dans un autre rapport.`);
    if (next && p.index_close > p.index_open && p.index_close !== next.index) {
      const diff = r2(p.index_close - next.index);
      out.push(`Le rapport du ${shortDate(next.date)} commence à ${nb(next.index)} : ${liters(Math.abs(diff))} ${diff > 0 ? 'seraient comptés deux fois' : 'ne seraient dans aucun rapport'}.`);
    }
    if (out.length) pumps[p.pump_id] = out;
  }

  for (const fuel of ['super', 'gasoil'] as FuelType[]) {
    const sold = fuel === 'super' ? c.essence_litrage : c.gasoil_litrage;
    const credit = r2(d.debts.filter((x) => x.fuel === fuel).reduce((s, x) => s + x.liters, 0));
    if (credit > sold) general.push(`${FUEL_LABEL[fuel]} : ${liters(credit)} donnés à crédit, mais ${liters(sold)} vendus.`);
    const other = reports.filter((r) => r.report_date === d.report_date).flatMap((r) => r.pump_readings)
      .find((p) => p.fuel === fuel && p.litrage > 0 && p.unit_price !== prices[fuel]);
    if (other && sold > 0) general.push(`Un autre rapport du même jour compte le ${FUEL_LABEL[fuel]} à ${nb(other.unit_price)} FC le litre, ici ${nb(prices[fuel])} FC.`);
  }
  for (const x of d.debts) {
    const due = debtAmount(x, prices, d.taux_journalier);
    if (due > 0 && x.total_amount > 0 && Math.abs(x.total_amount - due) > due * 0.02)
      general.push(`Dette de ${x.client_name.trim() || 'client'} : ${liters(x.liters)} valent ${money(due, x.currency)}, montant saisi ${money(x.total_amount, x.currency)}.`);
  }
  if (c.total_a_remettre < 0) general.push('Les dépenses, dettes et manquants dépassent les ventes.');

  for (const cit of cisterns) {
    const sold = r2(c.pumps.filter((p) => p.cistern_id === cit.id).reduce((s, p) => s + p.litrage, 0));
    const left = r2(cit.current_l - pendingExit(reports, cit.id) - sold);
    if (!sold || left > cit.fond_l) continue;
    const next = cisterns.find((o) => o.fuel === cit.fuel && o.id !== cit.id && o.current_l - pendingExit(reports, o.id) > o.fond_l);
    const what = cit.fond_l > 0 ? `arrive au fond de cuve (${liters(cit.fond_l)})` : 'sera vide';
    general.push(`${cit.name} ${what}. ${next ? `À la clôture, l'application proposera de continuer sur ${next.name}.` : 'Vérifiez qu\'une livraison n\'a pas été oubliée.'}`);
  }
  return { pumps, general };
}

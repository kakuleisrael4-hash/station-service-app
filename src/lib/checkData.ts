// =====================================================================
//  Contrôle des données : recompte tout à partir des saisies et signale ce
//  qui ne colle pas. Lecture seule, aucune correction automatique.
// =====================================================================
import type { StationData } from './db';
import type { Report } from '@/types';
import { FUEL_LABEL } from '@/constants';
import { computeCaisse, computeCapital, debtPaid, indexGaps, orderCashOut } from './selectors';
import { sumBilletageFC } from './calc';
import { fc, liters, localISO, money, shortDate, todayISO, usd } from './format';

export interface Anomaly {
  level: 'erreur' | 'verifier'; // erreur = chiffres contradictoires ; verifier = inhabituel
  text: string;
  tab: string; // section où corriger
}
export interface CheckGroup { title: string; what: string; checked: number; anomalies: Anomaly[] }

const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;
const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
const byKey = <T,>(xs: T[], key: (x: T) => string | null | undefined) => {
  const m = new Map<string, T[]>();
  for (const x of xs) { const k = key(x); if (k) { const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); } }
  return m;
};
const nb = (n: number) => n.toLocaleString('fr-FR', { maximumFractionDigits: 2 });

export function checkData(d: StationData): CheckGroup[] {
  const names = new Map(d.pompistes.map((p) => [p.id, p.display_name]));
  const nameOf = (id: string | null | undefined) => names.get(id ?? '') ?? 'employé supprimé';
  const reportById = new Map(d.reports.map((r) => [r.id, r]));
  const expensesOf = byKey(d.expenses, (e) => e.report_id), debtsOf = byKey(d.debts, (x) => x.report_id), paymentsOf = byKey(d.debtPayments, (p) => p.debt_id);
  const pumpOf = (id: string) => d.pumps.find((p) => p.id === id)?.label ?? id;
  const citOf = (id: string) => d.cisterns.find((c) => c.id === id)?.name ?? id;
  const rep = (r: Report) => `Rapport de ${nameOf(r.pompiste_id)} du ${shortDate(r.report_date)}`;
  const valid = d.reports.filter((r) => r.status === 'valide');
  const today = todayISO();
  const ago = (days: number) => { const x = new Date(); x.setDate(x.getDate() - days); return localISO(x); };
  const groups: CheckGroup[] = [];
  const group = (title: string, what: string, checked: number, fill: (add: (level: Anomaly['level'], tab: string, text: string) => void) => void) => {
    const anomalies: Anomaly[] = [];
    fill((level, tab, text) => anomalies.push({ level, tab, text }));
    groups.push({ title, what, checked, anomalies: anomalies.sort((a, b) => a.level.localeCompare(b.level)) });
  };

  group('Calculs des rapports', 'Litres, montants, total à remettre, caisse comptée et écart recomptés un par un', d.reports.length, (add) => {
    for (const r of d.reports) {
      const bad = (text: string, tab = 'historique') => add('erreur', tab, `${rep(r)} : ${text}`);
      if (r.status !== 'valide') { bad('enregistrement incomplet (connexion coupée). À supprimer puis ressaisir.'); continue; }
      for (const p of r.pump_readings) {
        const l = Math.max(p.index_close - p.index_open - p.rc_liters, 0);
        if (!near(l, p.litrage, 0.02)) bad(`${pumpOf(p.pump_id)}, ${liters(p.litrage)} enregistrés, les index donnent ${liters(l)}.`);
        if (!near(p.litrage * p.unit_price, p.montant)) bad(`${pumpOf(p.pump_id)}, ${fc(p.montant)} enregistrés, ${liters(p.litrage)} × ${nb(p.unit_price)} font ${fc(p.litrage * p.unit_price)}.`);
        if (p.litrage > 0 && !p.unit_price) bad(`${pumpOf(p.pump_id)}, vente sans prix.`);
      }
      for (const fuel of ['super', 'gasoil'] as const) {
        const ps = r.pump_readings.filter((p) => p.fuel === fuel);
        const [l, m] = fuel === 'super' ? [r.essence_litrage, r.essence_montant] : [r.gasoil_litrage, r.gasoil_montant];
        if (!near(sum(ps, (p) => p.litrage), l, 0.05)) bad(`total ${FUEL_LABEL[fuel]} ${liters(l)}, les pompes donnent ${liters(sum(ps, (p) => p.litrage))}.`);
        if (!near(sum(ps, (p) => p.montant), m)) bad(`ventes ${FUEL_LABEL[fuel]} ${fc(m)}, les pompes donnent ${fc(sum(ps, (p) => p.montant))}.`);
      }
      const dep = sum(expensesOf.get(r.id) ?? [], (e) => e.amount_fc);
      if (!near(dep, r.total_depenses)) bad(`dépenses ${fc(r.total_depenses)}, le détail donne ${fc(dep)}.`, 'caisse');
      const det = sum(debtsOf.get(r.id) ?? [], (x) => x.total_amount * (x.currency === 'USD' ? r.taux_journalier : 1));
      if (!near(det, r.total_dettes)) bad(`dettes ${fc(r.total_dettes)}, le registre donne ${fc(det)}.`, 'dettes');
      const y = r.essence_montant + r.gasoil_montant - r.total_depenses - r.total_dettes - r.manquant;
      if (!near(y, r.total_a_remettre)) bad(`à remettre ${fc(r.total_a_remettre)}, le calcul donne ${fc(y)}.`);
      const x = sumBilletageFC(r.billetage) + r.total_usd * r.taux_journalier;
      if (!near(x, r.total_encaisse)) bad(`encaissé ${fc(r.total_encaisse)}, les billets comptés donnent ${fc(x)}.`);
      if (!near(r.total_encaisse - r.total_a_remettre, r.ecart)) bad(`écart ${fc(r.ecart)}, le calcul donne ${fc(r.total_encaisse - r.total_a_remettre)}.`);
      if (r.manquant < 0 || r.total_usd < 0) bad('montant négatif.');
      if (r.report_date > today) bad('date dans le futur.');
      const ventes = r.essence_montant + r.gasoil_montant;
      if (ventes > 0 && (r.benefice <= 0 || r.benefice >= ventes)) add('verifier', 'parametres', `${rep(r)} : bénéfice ${fc(r.benefice)} pour ${fc(ventes)} de ventes. Vérifiez le prix d'achat.`);
    }
  });

  group('Index des pompes', "L'ouverture d'un rapport doit être la fermeture du rapport précédent", sum(valid, (r) => r.pump_readings.length), (add) => {
    for (const g of indexGaps(d.reports)) {
      const where = `${pumpOf(g.pump_id)}, entre ${nameOf(g.prev.pompiste_id)} (${shortDate(g.prev.report_date)}) et ${nameOf(g.report.pompiste_id)} (${shortDate(g.report.report_date)})`;
      add(g.gap < 0 ? 'erreur' : 'verifier', 'historique', g.gap > 0 ? `${where} : ${liters(g.gap)} ne sont dans aucun rapport.` : `${where} : ${liters(-g.gap)} comptés deux fois, ou compteur remis à zéro.`);
    }
    const seen = new Map<string, Report>();
    for (const r of valid) {
      const used = r.pump_readings.filter((p) => p.litrage > 0);
      if (!used.length) continue;
      const key = used.map((p) => `${p.pump_id}:${p.index_open}-${p.index_close}`).sort().join('|');
      const twin = seen.get(key);
      if (twin) add('erreur', 'historique', `${rep(r)} : mêmes index que celui de ${nameOf(twin.pompiste_id)} (${shortDate(twin.report_date)}). Rapport en double ?`);
      else seen.set(key, r);
    }
  });

  group('Prix de vente', 'Un seul prix par carburant et par jour', valid.length, (add) => {
    const byDay = new Map<string, Set<number>>();
    for (const r of valid) for (const p of r.pump_readings) {
      if (!p.litrage) continue;
      const k = `${r.report_date}|${p.fuel}`;
      byDay.set(k, (byDay.get(k) ?? new Set()).add(p.unit_price));
    }
    byDay.forEach((prices, k) => {
      const [date, fuel] = k.split('|');
      if (prices.size > 1) add('verifier', 'historique', `${FUEL_LABEL[fuel as 'super']} du ${shortDate(date)} vendu à ${[...prices].map(nb).join(' et ')} FC le litre.`);
    });
  });

  group('Clôtures', 'Totaux de chaque clôture comparés à ses rapports', d.dailyClosings.length, (add) => {
    const inClosing = new Map<string, number>();
    for (const c of d.dailyClosings) {
      const rs = c.report_ids.flatMap((id) => reportById.get(id) ?? []);
      const bad = (text: string) => add('erreur', 'cloture', `Clôture du ${shortDate(c.date)} : ${text}`);
      c.report_ids.forEach((id) => inClosing.set(id, (inClosing.get(id) ?? 0) + 1));
      if (rs.length !== c.report_ids.length) bad(`${c.report_ids.length - rs.length} rapport introuvable.`);
      if (rs.some((r) => !r.closed)) bad('contient un rapport encore « En cours ».');
      const pairs: [string, number, number, (n: number) => string][] = [
        ['Super', c.total_super_l, sum(rs, (r) => r.essence_litrage), liters], ['Gasoil', c.total_gasoil_l, sum(rs, (r) => r.gasoil_litrage), liters],
        ['encaissé', c.total_encaisse, sum(rs, (r) => r.total_encaisse), fc], ['bénéfice', c.total_benefice, sum(rs, (r) => r.benefice), fc],
      ];
      for (const [what, a, b, show] of pairs) if (!near(a, b)) bad(`${what} ${show(a)}, ses rapports donnent ${show(b)}.`);
      if (c.date > today) bad('date dans le futur.');
    }
    for (const r of valid) {
      const n = inClosing.get(r.id) ?? 0;
      if (r.closed && !n) add('erreur', 'historique', `${rep(r)} : clôturé, mais dans aucune clôture.`);
      if (n > 1) add('erreur', 'cloture', `${rep(r)} : présent dans ${n} clôtures.`);
      if (!r.closed && r.report_date < ago(3)) add('verifier', 'cloture', `${rep(r)} : pas encore clôturé, ${fc(r.total_encaisse)} absents de la caisse.`);
    }
  });

  group('Stock des citernes', 'Niveaux, sorties de chaque rapport et livraisons', d.cisterns.length + d.fuelMovements.length, (add) => {
    const moved = new Map<string, number>();
    d.fuelMovements.forEach((m) => { if (m.ref_id) moved.set(m.ref_id, (moved.get(m.ref_id) ?? 0) + m.volume_l); });
    for (const c of d.cisterns) {
      const level = sum(d.fuelMovements.filter((m) => m.cistern_id === c.id), (m) => (m.kind === 'entree' ? m.volume_l : -m.volume_l));
      if (!near(level, c.current_l)) add('verifier', 'carburant', `${c.name} : niveau ${liters(c.current_l)}, l'historique des flux donne ${liters(level)}. Mesurez la citerne et enregistrez le relevé avec « Ajuster ».`);
      if (c.current_l < 0) add('erreur', 'carburant', `${c.name} : niveau négatif.`);
      if (c.current_l > c.capacity_l) add('erreur', 'carburant', `${c.name} : ${liters(c.current_l)} pour une capacité de ${liters(c.capacity_l)}.`);
      if (c.fond_l >= c.capacity_l) add('erreur', 'carburant', `${c.name} : fond de cuve supérieur à la capacité.`);
    }
    for (const p of d.pumps) {
      if (d.cisterns.find((c) => c.id === p.cistern_id)?.fuel !== p.fuel) add('erreur', 'parametres', `${p.label} : branchée sur une citerne d'un autre carburant.`);
    }
    for (const r of valid.filter((x) => x.closed)) {
      const sold = r.essence_litrage + r.gasoil_litrage, left = moved.get(r.id) ?? 0;
      if (sold > 0 && !near(sold, left, 0.1)) add('verifier', 'carburant', `${rep(r)} : ${liters(sold)} vendus, ${liters(left)} sortis des citernes. Livraison oubliée ?`);
    }
    for (const o of d.supplierOrders) {
      if (o.status === 'en_cours' ? moved.has(o.id) : !near(moved.get(o.id) ?? 0, o.volume_l, 0.1))
        add('erreur', 'commandes', `Commande ${o.supplier_name} du ${shortDate(o.order_date)} (${citOf(o.cistern_id)}) : ${liters(o.volume_l)}, entrés en citerne ${liters(moved.get(o.id) ?? 0)}.`);
    }
  });

  group('Dettes', 'Remboursements et statut de chaque dette', d.debts.length, (add) => {
    for (const x of d.debts) {
      const payments = paymentsOf.get(x.id) ?? [], paid = debtPaid(x, payments);
      const bad = (text: string) => add('erreur', 'dettes', `Dette de ${x.client_name} du ${shortDate(x.date)} : ${text}`);
      if (paid > x.total_amount + 0.01) bad(`${money(paid, x.currency)} remboursés pour ${money(x.total_amount, x.currency)} dus.`);
      else if (x.status === 'soldee' && paid < x.total_amount - 0.01) bad(`notée soldée, il reste ${money(x.total_amount - paid, x.currency)}.`);
      else if (x.status === 'en_attente' && paid >= x.total_amount) bad('entièrement remboursée, mais encore en attente.');
      if (payments.some((p) => p.currency !== x.currency)) bad('remboursement dans une autre devise.');
    }
  });

  group('Caisse et dépenses', 'Solde en FC et en USD, dépenses, change et fournisseurs', d.expenses.length + d.cashEntries.length + d.currencyExchanges.length + d.supplierOrders.length, (add) => {
    const s = d.settings;
    const caisse = computeCaisse(d.reports, d.expenses, d.debtPayments, d.supplierOrders, s.taux_journalier, d.cashEntries, d.salaryPayments, d.currencyExchanges, d.staffOperations, d.debts);
    if (caisse.fc < -1) add('erreur', 'caisse', `La caisse en francs est négative (${fc(caisse.fc)}). Il manque un apport, une clôture ou un change.`);
    if (caisse.usd < -0.01) add('erreur', 'change', `La caisse en dollars est négative (${usd(caisse.usd)}). Il manque un apport ou un change.`);
    const last = [...d.capitalHistory].sort((a, b) => b.date.localeCompare(a.date))[0];
    const cap = computeCapital(d.reports, d.cisterns, d.expenses, d.debtPayments, d.supplierOrders, s.taux_journalier, { super: s.essence_buy_price, gasoil: s.gasoil_buy_price }, d.cashEntries, d.salaryPayments, d.currencyExchanges, d.staffOperations, d.debts);
    if (last && !near(last.capital, cap.capital, 10)) add('erreur', 'capital', `Capital affiché ${fc(cap.capital)}, dernier point de la courbe ${fc(last.capital)}.`);
    const seen = new Set<string>();
    for (const e of d.expenses) {
      const nom = `Dépense « ${e.description || 'sans description'} » du ${shortDate(e.date)}`;
      if (!e.category_id) add('verifier', 'caisse', `${nom} : sans catégorie.`);
      if (e.amount_fc <= 0) add('erreur', 'caisse', `${nom} : montant nul ou négatif.`);
      const key = [e.date, e.category_id, (e.description ?? '').trim().toLowerCase(), e.amount, e.amount_usd].join('|');
      if (seen.has(key)) add('verifier', 'caisse', `${nom} : ${fc(e.amount_fc)} enregistrés deux fois ?`);
      seen.add(key);
    }
    for (const x of d.currencyExchanges) {
      const toFc = x.direction === 'usd_to_fc';
      if (!near(toFc ? x.amount * x.rate : x.amount / x.rate, x.amount_to, toFc ? 1 : 0.01)) add('erreur', 'change', `Change du ${shortDate(x.date)} : montant reçu différent du taux indiqué.`);
    }
    for (const o of d.supplierOrders) if (orderCashOut(o) < o.purchase_price - 1) add('verifier', 'commandes', `Commande ${o.supplier_name} du ${shortDate(o.order_date)} : ${fc(orderCashOut(o))} payés sur ${fc(o.purchase_price)}.`);
  });

  group('Personnel et paie', 'Salaires, avances et manquants', d.pompistes.length + d.salaryPayments.length, (add) => {
    for (const p of d.pompistes) if (Math.min(p.cumul_manquants_mois, p.cumul_avances_fc, p.cumul_avances_usd) < 0) add('erreur', 'personnel', `${p.display_name} : manquant ou avance négatif.`);
    const seen = new Set<string>();
    for (const p of d.salaryPayments) {
      const key = `${p.pompiste_id}|${p.mois_concerne}`;
      if (seen.has(key)) add('verifier', 'salaires', `${nameOf(p.pompiste_id)} : plusieurs paiements de salaire pour ${p.mois_concerne}.`);
      seen.add(key);
    }
  });
  return groups;
}

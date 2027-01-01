// =====================================================================
//  Sortie des citernes à la clôture, avec relais au fond de cuve.
//  Miroir de on_report_closed() et close_day() en SQL.
// =====================================================================
import type { Cistern, Pump, Report } from '@/types';

export interface StockExit { report_id: string; cistern_id: string; from: string; volume: number; missing: number; sold: number }
export interface Relay { from: string; to: string; volume: number }
export interface PumpSwitch { pump_id: string; from: string; to: string }
export interface StockPlan {
  exits: StockExit[];
  levels: Record<string, number>; // niveau de chaque citerne après la clôture
  relays: Relay[]; // litres pris sur une autre citerne que celle de la pompe
  switches: PumpSwitch[]; // pompes à brancher sur la citerne qui continue
  missing: Record<string, number>; // litres vendus qu'aucune citerne ne contenait
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `relay` = l'administrateur accepte de continuer sur l'autre citerne du même
 * carburant. Chaque vente prend d'abord dans la citerne de sa pompe jusqu'au
 * fond de cuve, puis dans l'autre ; quand toutes sont au fond, elle puise dessous.
 */
export function planClosing(reports: Report[], cisterns: Cistern[], pumps: Pump[], relay: boolean): StockPlan {
  const levels = Object.fromEntries(cisterns.map((c) => [c.id, c.current_l]));
  const exits: StockExit[] = [], relays: Relay[] = [], missing: Record<string, number> = {};
  const used = new Set<string>();
  const ordered = [...reports].sort((a, b) => cmp(a.report_date, b.report_date) || cmp(a.created_at, b.created_at) || cmp(a.id, b.id));
  for (const r of ordered) {
    for (const p of [...r.pump_readings].filter((x) => x.litrage > 0).sort((a, b) => cmp(a.pump_id, b.pump_id))) {
      const own = cisterns.find((c) => c.id === p.cistern_id);
      if (!own) continue;
      used.add(own.id);
      const chain = relay ? [own, ...cisterns.filter((c) => c.fuel === p.fuel && c.id !== own.id).sort((a, b) => cmp(a.id, b.id))] : [own];
      const out = chain.map(() => 0);
      let rest = r2(p.litrage);
      for (const floor of relay ? [true, false] : [false]) {
        chain.forEach((c, i) => {
          const q = Math.min(rest, Math.max(0, r2(levels[c.id] - out[i] - (floor ? c.fond_l : 0))));
          out[i] = r2(out[i] + q); rest = r2(rest - q);
        });
      }
      chain.forEach((c, i) => {
        const miss = i === 0 ? rest : 0;
        if (!out[i] && !miss) return;
        levels[c.id] = r2(levels[c.id] - out[i]);
        exits.push({ report_id: r.id, cistern_id: c.id, from: own.id, volume: out[i], missing: miss, sold: p.litrage });
        if (i > 0) {
          const known = relays.find((x) => x.from === own.id && x.to === c.id);
          if (known) known.volume = r2(known.volume + out[i]); else relays.push({ from: own.id, to: c.id, volume: out[i] });
        }
      });
      if (rest > 0) missing[own.id] = r2((missing[own.id] ?? 0) + rest);
    }
  }
  const room = (c: Cistern) => r2(levels[c.id] - c.fond_l);
  const switches = !relay ? [] : [...pumps].sort((a, b) => cmp(a.id, b.id)).flatMap((p) => {
    const own = cisterns.find((c) => c.id === p.cistern_id);
    if (!own || !used.has(own.id) || room(own) > 0) return [];
    const to = cisterns.filter((c) => c.fuel === own.fuel && c.id !== own.id && room(c) > 0).sort((a, b) => room(b) - room(a) || cmp(a.id, b.id))[0];
    return to ? [{ pump_id: p.id, from: own.id, to: to.id }] : [];
  });
  return { exits, levels, relays, switches, missing };
}

/** Litres vendus dans des rapports pas encore clôturés, donc pas encore déduits de la citerne. */
export function pendingExit(reports: Report[], cisternId: string): number {
  return r2(reports.filter((r) => r.status === 'valide' && !r.closed).reduce((s, r) => s + r.pump_readings.filter((p) => p.cistern_id === cisternId).reduce((a, p) => a + p.litrage, 0), 0));
}

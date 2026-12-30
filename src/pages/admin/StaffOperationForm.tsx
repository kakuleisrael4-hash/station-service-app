import { useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { STAFF_OP } from '@/constants';
import { computeCaisse, payrollOf } from '@/lib/selectors';
import { fc, money, moneyPair, todayISO, usd } from '@/lib/format';
import type { Currency, StaffOpKind } from '@/types';

/** Avance, manquant ou remboursement d'un employé. */
export default function StaffOperationForm({ staffId, onDone }: { staffId?: string; onDone: () => void }) {
  const { pompistes, settings, reports, expenses, debts, debtPayments, supplierOrders, cashEntries, salaryPayments, currencyExchanges, staffOperations, addStaffOperation } = useData();
  const taux = settings.taux_journalier;
  const [f, setF] = useState({ staff_id: staffId ?? '', kind: 'avance' as StaffOpKind, currency: 'FC' as Currency, amount: '', date: todayISO(), motif: '', pending: false, from_cash: false });
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));

  const p = pompistes.find((x) => x.id === f.staff_id);
  const short = f.kind === 'manquant' || f.kind === 'remb_manquant'; // toujours en FC
  const currency: Currency = short ? 'FC' : f.currency;
  const amount = parseFloat(f.amount) || 0;
  const pending = f.kind === 'avance' && f.pending;
  const owed = !p ? 0 : short ? p.cumul_manquants_mois : currency === 'USD' ? p.cumul_avances_usd : p.cumul_avances_fc;
  const caisse = computeCaisse(reports, expenses, debtPayments, supplierOrders, taux, cashEntries, salaryPayments, currencyExchanges, staffOperations, debts);
  const out = (f.kind === 'avance' && !pending) || (f.kind === 'manquant' && f.from_cash);
  const available = currency === 'USD' ? caisse.usd : caisse.fc;
  const net = p ? payrollOf(p, taux) : null;

  async function submit() {
    if (busy) return;
    if (!p) return toast('error', "Choisissez l'employé.");
    if (amount <= 0) return toast('error', 'Indiquez un montant supérieur à 0.');
    if (f.kind.startsWith('remb') && amount > owed) return toast('error', `${p.display_name} ne doit que ${money(owed, currency)}.`);
    if (out && amount > available && !window.confirm(`La caisse n'a que ${money(available, currency)}. Enregistrer quand même ${money(amount, currency)} ?`)) return;
    setBusy(true);
    try {
      await addStaffOperation({ staff_id: p.id, kind: f.kind, currency, amount, date: f.date || todayISO(), motif: f.motif.trim(), pending, from_cash: f.kind === 'manquant' && f.from_cash });
      onDone();
    } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }

  const effect = pending ? "La demande attend votre accord. Rien ne sort de la caisse pour l'instant."
    : f.kind === 'avance' ? "L'argent sort de la caisse maintenant et sera retenu sur le prochain salaire."
    : f.kind === 'manquant' ? (f.from_cash ? 'La caisse baisse de ce montant, qui sera retenu sur le prochain salaire.' : 'Ce montant sera retenu sur le prochain salaire. La caisse ne change pas.')
    : "L'argent entre dans la caisse et la dette de l'employé diminue.";

  return (
    <div className="space-y-3">
      <div>
        <label className="label" htmlFor="op-staff">Employé *</label>
        <select id="op-staff" className="field" value={f.staff_id} onChange={(e) => set({ staff_id: e.target.value })}>
          <option value="" disabled>Choisir…</option>
          {pompistes.filter((x) => x.active || x.id === f.staff_id).map((x) => <option key={x.id} value={x.id}>{x.display_name} — {x.poste}</option>)}
        </select>
      </div>
      <div>
        <span className="label">Type d'opération *</span>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Type d'opération">
          {(Object.keys(STAFF_OP) as StaffOpKind[]).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={f.kind === k} onClick={() => set({ kind: k })}
              className={`${f.kind === k ? 'btn-primary' : 'btn-ghost'} min-h-[44px] !px-3 !py-2 leading-tight`}>{STAFF_OP[k].label}</button>
          ))}
        </div>
      </div>
      {p && net && (
        <dl className="grid grid-cols-2 gap-2 rounded-xl bg-white/[0.03] p-3 text-xs ring-1 ring-white/10">
          <div><dt className="text-slate-500">Avances en cours</dt><dd className="font-semibold tabular-nums">{moneyPair(p.cumul_avances_fc, p.cumul_avances_usd)}</dd></div>
          <div><dt className="text-slate-500">Manquants en cours</dt><dd className="font-semibold tabular-nums">{fc(p.cumul_manquants_mois)}</dd></div>
          <div className="col-span-2"><dt className="text-slate-500">Reste à toucher sur son salaire</dt><dd className="font-semibold tabular-nums text-energy-300">{moneyPair(net.net_fc, net.net_usd)}</dd></div>
        </dl>
      )}
      <div className={`grid gap-3 ${short ? '' : 'grid-cols-[1fr_auto]'}`}>
        <div><label className="label" htmlFor="op-amount">Montant ({currency}) *</label><input id="op-amount" type="number" min={0} className="field" value={f.amount} onChange={(e) => set({ amount: e.target.value })} /></div>
        {!short && (
          <div><label className="label" htmlFor="op-cur">Devise</label><select id="op-cur" className="field" value={f.currency} onChange={(e) => set({ currency: e.target.value as Currency })}><option>FC</option><option>USD</option></select></div>
        )}
      </div>
      <div><label className="label" htmlFor="op-date">Date *</label><input id="op-date" type="date" max={todayISO()} className="field" value={f.date} onChange={(e) => set({ date: e.target.value })} /></div>
      <div><label className="label" htmlFor="op-motif">Motif</label><input id="op-motif" className="field" placeholder={f.kind === 'avance' ? 'Ex : frais scolaires' : ''} value={f.motif} onChange={(e) => set({ motif: e.target.value })} /></div>
      {f.kind === 'avance' && (
        <label className="flex items-center gap-3 text-sm"><input type="checkbox" className="h-5 w-5 shrink-0 accent-energy-500" checked={f.pending} onChange={(e) => set({ pending: e.target.checked })} /> C'est une demande : je répondrai plus tard</label>
      )}
      {f.kind === 'manquant' && (<>
        <label className="flex items-center gap-3 text-sm"><input type="checkbox" className="h-5 w-5 shrink-0 accent-energy-500" checked={f.from_cash} onChange={(e) => set({ from_cash: e.target.checked })} /> Cet argent manque dans la caisse : la baisser aussi</label>
        <p className="rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-200 ring-1 ring-amber-400/30">Les manquants des rapports s'ajoutent déjà tout seuls à la clôture. N'enregistrez ici que les autres.</p>
      </>)}
      {f.kind === 'avance' && net && amount > (currency === 'USD' ? net.net_usd + net.net_fc / (taux || 1) : net.net_fc + net.net_usd * taux) && (
        <p className="rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-200 ring-1 ring-amber-400/30">Cette avance dépasse ce qui lui reste à toucher : le surplus sera reporté sur les salaires suivants.</p>
      )}
      <p className="text-xs text-slate-400">{effect}{out && ` Disponible : ${currency === 'USD' ? usd(caisse.usd) : fc(caisse.fc)}.`}</p>
      <button onClick={submit} disabled={busy} className="btn-primary w-full">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Enregistrer</button>
    </div>
  );
}

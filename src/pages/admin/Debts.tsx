import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Banknote, Fuel, HandCoins, Plus, Loader2, Trash2, Wallet, FileDown } from 'lucide-react';
import { exportDebtsPDF } from '@/lib/pdf';
import { Card, SectionTitle, StatCard, EmptyState, Modal } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { computeCaisse, debtOrigin, debtPaid, debtRemaining, recoverableDebtsFC } from '@/lib/selectors';
import { fc, liters, fullDate, money, moneyPair, todayISO } from '@/lib/format';
import type { Currency, Debt, FuelType } from '@/types';

export default function Debts() {
  const { debts, debtPayments, settings, reports, expenses, supplierOrders, cashEntries, salaryPayments, currencyExchanges, staffOperations, addDebt, addCashDebt, deleteCashDebt, addDebtPayment } = useData();
  const caisse = computeCaisse(reports, expenses, debtPayments, supplierOrders, settings.taux_journalier, cashEntries, salaryPayments, currencyExchanges, staffOperations, debts);
  const lent = (c: Currency) => debts.filter((d) => d.nature === 'caisse' && d.currency === c).reduce((s, d) => s + debtRemaining(d, debtPayments), 0);
  const recoverable = recoverableDebtsFC(debts, debtPayments, settings.taux_journalier);

  const [form, setForm] = useState({ client_name: '', phone: '', fuel: 'gasoil' as FuelType, currency: 'FC' as Currency, liters: '', total_amount: '', date: todayISO() });
  const [kind, setKind] = useState<'carburant' | 'caisse'>('carburant');
  const blankCash = { client_name: '', phone: '', motif: '', amount_fc: '', amount_usd: '', date: todayISO() };
  const [cash, setCash] = useState(blankCash);
  const [payFor, setPayFor] = useState<any>(null);
  const [pay, setPay] = useState({ amount: '', date: todayISO() });
  const [busy, setBusy] = useState(false);

  async function submit() {
    const liters = parseFloat(form.liters), total = parseFloat(form.total_amount);
    if (!form.client_name.trim()) return toast('error', 'Indiquez le nom du client.');
    if (!Number.isFinite(total) || total <= 0) return toast('error', 'Indiquez le montant total de la dette.');
    setBusy(true);
    try {
      await addDebt({ client_name: form.client_name, phone: form.phone, fuel: form.fuel, liters: liters || 0, total_amount: total, currency: form.currency, date: form.date });
      setForm({ client_name: '', phone: '', fuel: 'gasoil', currency: 'FC', liters: '', total_amount: '', date: todayISO() });
    } finally { setBusy(false); }
  }
  async function submitCash() {
    if (busy) return;
    const amount_fc = parseFloat(cash.amount_fc) || 0, amount_usd = parseFloat(cash.amount_usd) || 0;
    if (!cash.client_name.trim()) return toast('error', "Indiquez le nom de la personne qui prend l'argent.");
    if (amount_fc < 0 || amount_usd < 0 || amount_fc + amount_usd === 0) return toast('error', 'Indiquez un montant en FC et/ou en USD.');
    const over = amount_fc > Math.max(caisse.fc, 0) || amount_usd > Math.max(caisse.usd, 0);
    if (over && !window.confirm(`La caisse n'a que ${fc(caisse.fc)} et ${money(caisse.usd, 'USD')}. Enregistrer quand même ${moneyPair(amount_fc, amount_usd)} ?`)) return;
    setBusy(true);
    try {
      await addCashDebt({ client_name: cash.client_name.trim(), phone: cash.phone.trim(), motif: cash.motif.trim(), amount_fc, amount_usd, date: cash.date || todayISO() });
      setCash(blankCash);
    } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }
  async function removeCash(d: Debt) {
    const paid = debtPaid(d, debtPayments);
    const note = paid > 0 ? ` Ses remboursements (${money(paid, d.currency)}) seront aussi supprimés.` : '';
    if (window.confirm(`Supprimer la dette de ${d.client_name} (${money(d.total_amount, d.currency)}) ?${note} La caisse sera recalculée comme si l'argent n'était jamais sorti.`)) await deleteCashDebt(d.id).catch(() => {});
  }
  async function submitPayment() {
    const amount = parseFloat(pay.amount);
    if (!payFor || busy) return;
    if (!Number.isFinite(amount) || amount <= 0) return toast('error', 'Indiquez le montant remboursé.');
    const rest = debtRemaining(payFor, debtPayments);
    if (amount > rest + 0.01) return toast('error', `Le remboursement dépasse le reste dû (${money(rest, payFor.currency)}).`);
    setBusy(true);
    try {
      await addDebtPayment(payFor.id, amount, pay.date);
      setPayFor(null); setPay({ amount: '', date: todayISO() });
    } finally { setBusy(false); }
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="Dettes recouvrables (FC)" value={fc(recoverable)} hint="USD convertis au taux du jour" accent="text-fuel-400" icon={<HandCoins className="h-4 w-4" />} />
        <StatCard label="Dont argent de caisse" value={moneyPair(lent('FC'), lent('USD'))} hint="À faire revenir en caisse" accent="text-sky-400" icon={<Banknote className="h-4 w-4" />} />
        <StatCard label="Dettes en attente" value={debts.filter((d) => d.status === 'en_attente').length} accent="text-rose-400" />
        <StatCard label="Dettes soldées" value={debts.filter((d) => d.status === 'soldee').length} accent="text-energy-400" />
      </div>

      <Card>
        <SectionTitle icon={<Plus className="h-5 w-5" />} title="Enregistrer une dette" subtitle="Carburant donné à crédit ou argent pris dans la caisse" />
        <div className="mb-4 grid grid-cols-2 gap-2 sm:max-w-md" role="radiogroup" aria-label="Origine de la dette">
          <button type="button" role="radio" aria-checked={kind === 'carburant'} onClick={() => setKind('carburant')} className={`${kind === 'carburant' ? 'btn-primary' : 'btn-ghost'} min-h-[44px] !px-3 !py-2 leading-tight`}><Fuel className="h-4 w-4 shrink-0" /> Carburant à crédit</button>
          <button type="button" role="radio" aria-checked={kind === 'caisse'} onClick={() => setKind('caisse')} className={`${kind === 'caisse' ? 'btn-primary' : 'btn-ghost'} min-h-[44px] !px-3 !py-2 leading-tight`}><Banknote className="h-4 w-4 shrink-0" /> Argent de caisse</button>
        </div>
        {kind === 'caisse' ? (<>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="cd-name">Nom de la personne *</label><input id="cd-name" className="field" value={cash.client_name} onChange={(e) => setCash({ ...cash, client_name: e.target.value })} /></div>
            <div><label className="label" htmlFor="cd-phone">Téléphone</label><input id="cd-phone" className="field" value={cash.phone} onChange={(e) => setCash({ ...cash, phone: e.target.value })} /></div>
            <div><label className="label" htmlFor="cd-fc">Montant en FC</label><input id="cd-fc" type="number" min={0} className="field" placeholder="0" value={cash.amount_fc} onChange={(e) => setCash({ ...cash, amount_fc: e.target.value })} /></div>
            <div><label className="label" htmlFor="cd-usd">Montant en USD</label><input id="cd-usd" type="number" min={0} className="field" placeholder="0" value={cash.amount_usd} onChange={(e) => setCash({ ...cash, amount_usd: e.target.value })} /></div>
            <div><label className="label" htmlFor="cd-motif">Motif</label><input id="cd-motif" className="field" placeholder="Ex : prêt pour transport" value={cash.motif} onChange={(e) => setCash({ ...cash, motif: e.target.value })} /></div>
            <div><label className="label" htmlFor="cd-date">Date *</label><input id="cd-date" type="date" max={todayISO()} className="field" value={cash.date} onChange={(e) => setCash({ ...cash, date: e.target.value })} /></div>
          </div>
          <p className="mt-3 text-xs text-slate-400">L'argent sort de la caisse maintenant et y revient à chaque remboursement. Disponible : {fc(caisse.fc)} et {money(caisse.usd, 'USD')}.</p>
          <p className="mt-1 text-xs text-slate-400">Pour un employé, passez par <Link to="/dashboard/personnel" className="font-semibold text-energy-300 underline">Personnel</Link> : l'avance sera retenue sur son salaire.</p>
          <button onClick={submitCash} disabled={busy} className="btn-primary mt-4">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Enregistrer et sortir de la caisse</button>
        </>) : (<>
        <div className="grid gap-3 sm:grid-cols-3">
          <input className="field" placeholder="Nom du client / entreprise" value={form.client_name} onChange={(e) => setForm({ ...form, client_name: e.target.value })} />
          <input className="field" placeholder="Téléphone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          <input type="date" className="field" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          <select className="field" value={form.fuel} onChange={(e) => setForm({ ...form, fuel: e.target.value as FuelType })}>
            <option value="gasoil">Gasoil</option><option value="super">Super</option>
          </select>
          <select className="field" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value as Currency })}>
            <option value="FC">Devise : FC</option><option value="USD">Devise : USD</option>
          </select>
          <input type="number" className="field" placeholder="Litres pris" value={form.liters} onChange={(e) => setForm({ ...form, liters: e.target.value })} />
          <input type="number" className="field" placeholder={`Montant total (${form.currency})`} value={form.total_amount} onChange={(e) => setForm({ ...form, total_amount: e.target.value })} />
        </div>
        <button onClick={submit} disabled={busy} className="btn-primary mt-4">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Ajouter la dette</button>
        </>)}
      </Card>

      <Card>
        <SectionTitle title="Registre des dettes" right={debts.length > 0 ? <button onClick={() => exportDebtsPDF(debts, debtPayments)} className="btn-ghost !py-1.5 !px-3"><FileDown className="h-4 w-4" /> Exporter PDF</button> : undefined} />
        {debts.length === 0 ? <EmptyState>Aucune dette.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="pb-2">Nom</th><th className="pb-2">Origine</th><th className="pb-2 text-right">Total</th><th className="pb-2 text-right">Payé</th><th className="pb-2 text-right">Reste</th><th className="pb-2">Statut</th><th className="pb-2"></th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {debts.map((d) => {
                  const paid = debtPaid(d, debtPayments), rem = debtRemaining(d, debtPayments);
                  return (
                    <tr key={d.id}>
                      <td className="py-2"><p className="font-medium">{d.client_name}</p><p className="text-xs text-slate-500">{d.phone ? `${d.phone} · ` : ''}{fullDate(d.date)}</p></td>
                      <td className="py-2 text-slate-300">{debtOrigin(d)}{d.nature === 'caisse' ? (d.motif ? ` · ${d.motif}` : '') : ` · ${liters(d.liters)}`} <span className="ml-1 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold">{d.currency}</span></td>
                      <td className="py-2 text-right tabular-nums">{money(d.total_amount, d.currency)}</td>
                      <td className="py-2 text-right tabular-nums text-energy-400">{money(paid, d.currency)}</td>
                      <td className="py-2 text-right tabular-nums text-rose-400">{money(rem, d.currency)}</td>
                      <td className="py-2"><span className={`chip ${d.status === 'soldee' ? 'bg-energy-500/15 text-energy-300' : 'bg-rose-500/15 text-rose-300'}`}>{d.status === 'soldee' ? 'Soldée' : 'En attente'}</span></td>
                      <td className="whitespace-nowrap py-2 text-right">
                        {d.status === 'en_attente' && <button onClick={() => setPayFor(d)} className="btn-ghost !py-1.5 !px-3"><Wallet className="h-4 w-4" /> Paiement</button>}
                        {d.nature === 'caisse' && <button onClick={() => removeCash(d)} className="p-3 align-middle text-slate-500 hover:text-rose-400" title="Supprimer cette dette" aria-label={`Supprimer la dette de ${d.client_name}`}><Trash2 className="h-4 w-4" /></button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={!!payFor} onClose={() => setPayFor(null)} title={`Paiement — ${payFor?.client_name ?? ''}`}>
        <p className="mb-3 text-sm text-slate-400">Reste dû : <span className="font-semibold text-rose-300">{payFor ? money(debtRemaining(payFor, debtPayments), payFor.currency) : ''}</span> <span className="text-xs">(remboursement en {payFor?.currency})</span></p>
        <label className="label">Montant du paiement ({payFor?.currency})</label>
        <input type="number" className="field" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} autoFocus />
        <label className="label mt-3">Date</label>
        <input type="date" className="field" value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} />
        <button onClick={submitPayment} className="btn-primary mt-4 w-full"><Wallet className="h-4 w-4" /> Enregistrer le paiement</button>
      </Modal>
    </div>
  );
}

import { useRef, useState } from 'react';
import { Truck, Plus, CheckCircle2, Clock, Loader2, FileDown, Trash2 } from 'lucide-react';
import { exportOrdersPDF } from '@/lib/pdf';
import { Card, SectionTitle, StatCard, EmptyState, Modal, StarRating } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { FUEL_LABEL } from '@/constants';
import { computeCaisse, findSupplier, orderCashOut } from '@/lib/selectors';
import { fc, liters, fullDate, todayISO } from '@/lib/format';
import type { FuelType } from '@/types';

export default function Orders() {
  const { supplierOrders: orders, suppliers, cisterns, reports, expenses, debts, debtPayments, cashEntries, salaryPayments, currencyExchanges, staffOperations, settings, createSupplierOrder: createOrder, deliverOrder, deleteOrder } = useData();
  const caisseFc = computeCaisse(reports, expenses, debtPayments, orders, settings.taux_journalier, cashEntries, salaryPayments, currencyExchanges, staffOperations, debts).fc;

  const firstOf = (fuel: string) => cisterns.find((c) => c.fuel === fuel)?.id ?? '';
  const [form, setForm] = useState({ supplier_name: '', fuel: 'super', cistern_id: firstOf('super'), volume_l: '', purchase_price: '', order_date: todayISO() });
  const known = findSupplier(suppliers, form.supplier_name);
  const price = parseFloat(form.purchase_price) || 0;
  const setFuel = (fuel: string) => setForm((f) => ({ ...f, fuel, cistern_id: firstOf(fuel) }));
  const availableCisterns = cisterns.filter((c) => c.fuel === form.fuel);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false); // un double clic paierait deux fois
  const [err, setErr] = useState<string | null>(null);

  // ---- Réception d'une commande (livraison totale ou partielle) ----
  const [deliverFor, setDeliverFor] = useState<any>(null);
  const [deliveredVol, setDeliveredVol] = useState('');
  const [deliverBusy, setDeliverBusy] = useState(false);

  function openDeliver(o: any) {
    setErr(null);
    setDeliverFor(o);
    setDeliveredVol(String(o.volume_l));
  }
  function closeDeliver() { setDeliverFor(null); setDeliveredVol(''); }

  const deliveredNum = parseFloat(deliveredVol);
  const isValidDelivery = deliverFor && Number.isFinite(deliveredNum) && deliveredNum > 0 && deliveredNum <= deliverFor.volume_l;
  const isFullDelivery = isValidDelivery && deliveredNum >= deliverFor.volume_l;
  const remainingVol = deliverFor && isValidDelivery ? deliverFor.volume_l - deliveredNum : 0;

  async function confirmDelivery(keepResidual: boolean) {
    if (!deliverFor || !isValidDelivery) return;
    setDeliverBusy(true);
    setErr(null);
    try {
      await deliverOrder(deliverFor.id, deliveredNum, keepResidual);
      closeDeliver();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Livraison impossible.');
    } finally { setDeliverBusy(false); }
  }

  async function remove(o: any, citName: string) {
    const msg = o.status === 'livre' || o.status === 'partielle'
      ? `⚠ Cette commande a été LIVRÉE (au moins partiellement) : sa suppression va soustraire ${o.volume_l.toLocaleString('fr-FR')} L du stock de ${citName} et remettre ${fc(orderCashOut(o))} dans la caisse. Continuer ?`
      : `Supprimer la commande « ${o.supplier_name} » (en cours) ? ${fc(orderCashOut(o))} reviendront dans la caisse.`;
    if (!window.confirm(msg)) return;
    setErr(null);
    try { await deleteOrder(o.id); } catch (e) { setErr(e instanceof Error ? e.message : 'Suppression impossible.'); }
  }

  async function submit() {
    const volume_l = parseFloat(form.volume_l), purchase_price = price;
    if (!form.supplier_name.trim()) return toast('error', 'Indiquez le nom du fournisseur.');
    if (!form.cistern_id) return toast('error', 'Choisissez la citerne de déchargement.');
    if (!Number.isFinite(volume_l) || volume_l <= 0) return toast('error', 'Indiquez le volume commandé (litres).');
    if (purchase_price <= 0) return toast('error', "Indiquez le prix d'achat total : il est déduit de la caisse.");
    if (sending.current) return;
    if (purchase_price > caisseFc && !window.confirm(`La caisse FC contient ${fc(caisseFc)} et cette commande coûte ${fc(purchase_price)}. La caisse FC deviendra négative. Continuer quand même ?`)) return;
    sending.current = true;
    setBusy(true);
    try {
      await createOrder({ supplier_name: form.supplier_name, fuel: form.fuel as FuelType, cistern_id: form.cistern_id, volume_l, purchase_price, order_date: form.order_date });
      setForm({ supplier_name: '', fuel: 'super', cistern_id: firstOf('super'), volume_l: '', purchase_price: '', order_date: todayISO() });
    } catch { /* message déjà affiché */ } finally { sending.current = false; setBusy(false); }
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Commandes en cours" value={orders.filter((o) => o.status === 'en_cours').length} accent="text-fuel-400" icon={<Clock className="h-4 w-4" />} />
        <StatCard label="Volume commandé (en cours)" value={liters(orders.filter((o) => o.status === 'en_cours').reduce((s, o) => s + o.volume_l, 0))} />
        <StatCard label="Déjà payé (en cours)" value={fc(orders.filter((o) => o.status === 'en_cours').reduce((s, o) => s + orderCashOut(o), 0))} />
      </div>

      <Card>
        <SectionTitle icon={<Plus className="h-5 w-5" />} title="Nouvel arrivage / commande fournisseur" subtitle="Le prix total est déduit de la caisse dès la commande" />
        {/* Type de carburant (impose la/les citernes possibles) */}
        <div className="mb-3">
          <label className="label">Type de carburant *</label>
          <div className="flex gap-2">
            {(['super', 'gasoil'] as const).map((fl) => (
              <button key={fl} type="button" onClick={() => setFuel(fl)}
                className={`btn flex-1 ${form.fuel === fl ? (fl === 'gasoil' ? 'bg-fuel-500 text-night-950 shadow-glow' : 'bg-energy-500 text-night-950 shadow-glow') : 'bg-white/5 text-slate-200 hover:bg-white/10'}`}>
                {fl === 'gasoil' ? 'GASOIL' : 'SUPER'}
              </button>
            ))}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="min-w-0">
            <input className="field" list="fournisseurs" placeholder="Nom du fournisseur" aria-label="Nom du fournisseur" value={form.supplier_name} onChange={(e) => setForm({ ...form, supplier_name: e.target.value })} />
            <datalist id="fournisseurs">{suppliers.map((s) => <option key={s.id} value={s.name} />)}</datalist>
            {known ? (
              <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500">{known.rating > 0 ? <StarRating value={known.rating} readOnly size={14} /> : 'Fournisseur pas encore noté'}</div>
            ) : form.supplier_name.trim() && <p className="mt-1 text-[11px] text-slate-500">Nouveau : il sera ajouté au répertoire</p>}
          </div>
          <div>
            <select className="field w-full" value={form.cistern_id} onChange={(e) => setForm({ ...form, cistern_id: e.target.value })} disabled={form.fuel === 'gasoil'}>
              {availableCisterns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <p className="mt-1 text-[11px] text-slate-500">{form.fuel === 'gasoil' ? 'Gasoil → Citerne Gasoil (imposée)' : 'Super → choisissez Super 1 ou Super 2'}</p>
          </div>
          <input type="date" className="field self-start" value={form.order_date} onChange={(e) => setForm({ ...form, order_date: e.target.value })} />
          <input type="number" className="field" placeholder="Volume (litres)" value={form.volume_l} onChange={(e) => setForm({ ...form, volume_l: e.target.value })} />
          <input type="number" className="field" placeholder="Prix d'achat total (FC)" value={form.purchase_price} onChange={(e) => setForm({ ...form, purchase_price: e.target.value })} />
        </div>
        {form.cistern_id && (() => {
          const cit = cisterns.find((c) => c.id === form.cistern_id);
          if (!cit) return null;
          const dispo = cit.capacity_l - cit.current_l;
          return <p className="mt-2 text-xs text-slate-500">Espace disponible dans {cit.name} : <span className="tabular-nums text-slate-300">{liters(dispo)}</span> sur {liters(cit.capacity_l)}.</p>;
        })()}
        {price > 0 && (
          <p className={`mt-3 rounded-xl px-3 py-2 text-sm ring-1 ${price > caisseFc ? 'bg-rose-500/10 text-rose-300 ring-rose-400/30' : 'bg-amber-500/10 text-amber-200 ring-amber-400/30'}`}>
            <span className="font-bold tabular-nums">{fc(price)}</span> sortiront de la caisse. Caisse FC : {fc(caisseFc)} → <span className="font-bold tabular-nums">{fc(caisseFc - price)}</span>
          </p>
        )}
        <button onClick={submit} disabled={busy} className="btn-primary mt-4">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Créer la commande</button>
      </Card>

      {err && <div className="rounded-xl bg-rose-500/10 px-4 py-3 text-sm text-rose-300 ring-1 ring-rose-500/30">{err}</div>}

      <Card>
        <SectionTitle title="Commandes en cours & livrées" subtitle="Passer à « Livré » incrémente automatiquement la citerne (sans dépasser sa capacité)"
          right={orders.length > 0 ? <button onClick={() => exportOrdersPDF(orders, cisterns)} className="btn-ghost !py-1.5 !px-3"><FileDown className="h-4 w-4" /> Exporter PDF</button> : undefined} />
        {orders.length === 0 ? <EmptyState>Aucune commande.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="pb-2">Fournisseur</th><th className="pb-2">Carburant</th><th className="pb-2">Citerne</th><th className="pb-2 text-right">Volume</th><th className="pb-2 text-right">Prix</th><th className="pb-2 text-right">Payé</th><th className="pb-2">Statut</th><th className="pb-2"></th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {orders.map((o) => {
                  const cit = cisterns.find((c) => c.id === o.cistern_id);
                  return (
                    <tr key={o.id}>
                      <td className="py-2"><p className="font-medium">{o.supplier_name}</p><p className="text-xs text-slate-500">{fullDate(o.order_date)}</p></td>
                      <td className="py-2"><span className={`chip ${o.fuel === 'gasoil' ? 'bg-fuel-500/15 text-fuel-300' : 'bg-energy-500/15 text-energy-300'}`}>{o.fuel === 'gasoil' ? 'GASOIL' : 'SUPER'}</span></td>
                      <td className="py-2 text-slate-300">{cit?.name ?? o.cistern_id}</td>
                      <td className="py-2 text-right tabular-nums">{liters(o.volume_l)}</td>
                      <td className="py-2 text-right tabular-nums">{fc(o.purchase_price)}</td>
                      <td className="py-2 text-right tabular-nums">{fc(orderCashOut(o))}{orderCashOut(o) < o.purchase_price && <span className="block text-[10px] text-amber-300">reste {fc(o.purchase_price - orderCashOut(o))} à la livraison</span>}</td>
                      <td className="py-2">
                        <span className={`chip ${o.status === 'livre' ? 'bg-energy-500/15 text-energy-300' : o.status === 'partielle' ? 'bg-amber-500/15 text-amber-300' : 'bg-fuel-500/15 text-fuel-300'}`}>
                          {o.status === 'livre' ? <><CheckCircle2 className="h-3 w-3" /> Livré</> : o.status === 'partielle' ? <><CheckCircle2 className="h-3 w-3" /> Partielle</> : <><Clock className="h-3 w-3" /> En cours</>}
                        </span>
                        {(o.delivered_volume_l ?? 0) > 0 && o.status !== 'en_cours' && <p className="mt-0.5 text-[10px] text-slate-500">{liters(o.delivered_volume_l)} déchargés</p>}
                      </td>
                      <td className="py-2 text-right">
                        <div className="flex items-center justify-end gap-1">
                          {o.status === 'en_cours' && <button onClick={() => openDeliver(o)} className="btn-ghost !py-1.5 !px-3 text-energy-300"><CheckCircle2 className="h-4 w-4" /> Marquer livré</button>}
                          <button onClick={() => remove(o, cit?.name ?? o.cistern_id)} className="-m-1.5 p-3 text-slate-400 hover:text-rose-400" title={o.status !== 'en_cours' ? 'Supprimer (rollback du stock de la citerne)' : 'Supprimer la commande'}><Trash2 className="h-4 w-4" /></button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={!!deliverFor} onClose={closeDeliver} title={`Réception — ${deliverFor?.supplier_name ?? ''}`}>
        {deliverFor && (
          <>
            <p className="mb-3 text-sm text-slate-400">
              Quantité commandée : <span className="font-semibold text-slate-200">{liters(deliverFor.volume_l)}</span>
              {' '}({FUEL_LABEL[deliverFor.fuel as FuelType].toUpperCase()})
            </p>
            <label className="label">Quantité réellement déchargée (L)</label>
            <input type="number" className="field" value={deliveredVol} onChange={(e) => setDeliveredVol(e.target.value)} autoFocus />
            {!isValidDelivery && deliveredVol !== '' && (
              <p className="mt-1 text-xs text-rose-400">Doit être supérieure à 0 et ne pas dépasser la quantité commandée.</p>
            )}

            {isValidDelivery && isFullDelivery && (
              <button onClick={() => confirmDelivery(false)} disabled={deliverBusy} className="btn-primary mt-4 w-full">
                {deliverBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Confirmer la livraison complète
              </button>
            )}

            {isValidDelivery && !isFullDelivery && (
              <>
                <p className="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-300 ring-1 ring-amber-500/30">
                  Livraison partielle : reliquat de <span className="font-semibold">{liters(remainingVol)}</span> non déchargé. Que faire du reste de la commande ?
                </p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <button onClick={() => confirmDelivery(false)} disabled={deliverBusy} className="btn bg-white/5 text-slate-200 hover:bg-white/10">
                    {deliverBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Solder la commande
                  </button>
                  <button onClick={() => confirmDelivery(true)} disabled={deliverBusy} className="btn-primary">
                    {deliverBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Conserver le reliquat
                  </button>
                </div>
                <p className="mt-2 text-[11px] text-slate-500">« Solder » annule le reste : la partie non livrée déjà payée revient dans la caisse (à choisir si le fournisseur vous rembourse). « Conserver » garde une commande « en cours », déjà payée, pour {liters(remainingVol)}.</p>
              </>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}

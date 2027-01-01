import { useState } from 'react';
import { Droplets, ArrowDownToLine, ArrowUpFromLine, AlertTriangle, ClipboardCheck, Scale, Loader2, Zap, Repeat, Save } from 'lucide-react';
import { Card, SectionTitle, Gauge, StatCard, EmptyState, Modal } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { lowCisterns, stockValue } from '@/lib/selectors';
import { CRITICAL_STOCK_PCT, FUEL_LABEL } from '@/constants';
import { fc, liters, fullDate } from '@/lib/format';
import { pendingExit } from '@/lib/stock';
import type { Cistern, FuelType, Pump } from '@/types';

export default function FuelStockManagement({ canEdit = false }: { canEdit?: boolean }) {
  const { cisterns, pumps, reports, fuelMovements, stockLogs, settings, fondReady, addStockLog, quickDelivery, updateCisternFond, updatePump } = useData();
  const buyPrices = { super: settings.essence_buy_price, gasoil: settings.gasoil_buy_price };
  const critical = lowCisterns(cisterns);
  const totalL = cisterns.reduce((s, c) => s + c.current_l, 0);

  // Saisie du relevé physique par citerne
  const [phys, setPhys] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [adjust, setAdjust] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const toNum = (v: string) => { const n = parseFloat(v); return Number.isFinite(n) ? n : NaN; };

  async function saveReading(cisternId: string) {
    const val = toNum(phys[cisternId] ?? '');
    if (!Number.isFinite(val) || val < 0) return toast('error', 'Indiquez le volume relevé (litres).');
    const cit = cisterns.find((c) => c.id === cisternId);
    if (cit && val > cit.capacity_l) return toast('error', `Le relevé dépasse la capacité de ${cit.name} (${liters(cit.capacity_l)}).`);
    setBusy(cisternId);
    try {
      await addStockLog(cisternId, val, note, adjust);
      setPhys((p) => ({ ...p, [cisternId]: '' }));
    } finally { setBusy(null); }
  }

  // ---- Petite livraison express (sans commande fournisseur) ----
  const firstOf = (fuel: FuelType) => cisterns.find((c) => c.fuel === fuel)?.id ?? '';
  const [expressOpen, setExpressOpen] = useState(false);
  const [expressFuel, setExpressFuel] = useState<FuelType>('gasoil');
  const [expressCistern, setExpressCistern] = useState(firstOf('gasoil'));
  const [expressVol, setExpressVol] = useState('');
  const [expressMotif, setExpressMotif] = useState('');
  const [expressBusy, setExpressBusy] = useState(false);
  const [expressErr, setExpressErr] = useState<string | null>(null);
  const expressCisterns = cisterns.filter((c) => c.fuel === expressFuel);

  function openExpress() {
    setExpressOpen(true); setExpressFuel('gasoil'); setExpressCistern(firstOf('gasoil'));
    setExpressVol(''); setExpressMotif(''); setExpressErr(null);
  }
  function setExpressFuelType(fuel: FuelType) { setExpressFuel(fuel); setExpressCistern(firstOf(fuel)); }

  async function submitExpress() {
    const vol = toNum(expressVol);
    if (!expressCistern || !Number.isFinite(vol) || vol <= 0) return setExpressErr('Indiquez le volume livré (litres).');
    setExpressBusy(true); setExpressErr(null);
    try {
      await quickDelivery(expressCistern, vol, expressMotif.trim());
      setExpressOpen(false);
    } catch (e) {
      setExpressErr(e instanceof Error ? e.message : 'Livraison impossible.');
    } finally { setExpressBusy(false); }
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Volume total en stock" value={liters(totalL)} icon={<Droplets className="h-4 w-4" />} />
        <StatCard label="Valeur du stock (coût d'achat)" value={fc(stockValue(cisterns, buyPrices))} accent="text-energy-400" />
        <StatCard label="Citernes critiques" value={critical.length} accent={critical.length ? 'text-rose-400' : 'text-slate-100'} />
      </div>

      {critical.length > 0 && (
        <div className="flex items-center gap-3 rounded-2xl bg-rose-500/10 px-4 py-3 text-sm text-rose-300 ring-1 ring-rose-500/30">
          <AlertTriangle className="h-5 w-5 shrink-0" />
          <span>Stock critique (moins de {CRITICAL_STOCK_PCT}% ou fond de cuve atteint) : {critical.map((c) => c.name).join(', ')}. Planifiez une commande fournisseur.</span>
        </div>
      )}

      {canEdit && (
        <button onClick={openExpress} className="btn-primary">
          <Zap className="h-4 w-4" /> Petite livraison express
        </button>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        {cisterns.map((c) => (
          <Gauge key={c.id} label={c.name} current={c.current_l} capacity={c.capacity_l} fond={c.fond_l} color={c.fuel === 'gasoil' ? 'fuel' : 'energy'} criticalPct={CRITICAL_STOCK_PCT} />
        ))}
      </div>

      {/* FOND DE CUVE : niveau où l'on passe sur l'autre citerne */}
      {canEdit && fondReady && (
        <Card>
          <SectionTitle icon={<Repeat className="h-5 w-5" />} title="Fond de cuve et passage d'une citerne à l'autre" subtitle="Quand une citerne arrive à ce niveau, la clôture vous demande si la vente continue sur l'autre citerne" />
          <div className="space-y-2">
            {cisterns.map((c) => <FondRow key={c.id} cistern={c} cisterns={cisterns} pumps={pumps} waiting={pendingExit(reports, c.id)} onSave={updateCisternFond} onSwitch={updatePump} />)}
          </div>
        </Card>
      )}

      {/* DOUBLE SÉCURISATION : relevé physique vs théorique */}
      {canEdit && (
        <Card>
          <SectionTitle icon={<Scale className="h-5 w-5" />} title="Double sécurisation du stock" subtitle="Relevé de jauge physique vs stock théorique — détection du coulage" />
          <div className="space-y-2">
            {cisterns.map((c) => {
              const val = toNum(phys[c.id] ?? '');
              const ecart = Number.isFinite(val) ? val - c.current_l : null;
              return (
                <div key={c.id} className="grid items-center gap-3 rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/10 sm:grid-cols-[1fr_auto_auto_auto_auto]">
                  <div>
                    <p className="font-semibold">{c.name}</p>
                    <p className="text-xs text-slate-500">Théorique : <span className="tabular-nums text-slate-300">{liters(c.current_l)}</span></p>
                  </div>
                  <input type="number" className="field !py-2 w-32" placeholder="Relevé (L)" value={phys[c.id] ?? ''} onChange={(e) => setPhys((p) => ({ ...p, [c.id]: e.target.value }))} />
                  <div className="w-28 text-right">
                    <p className="text-xs text-slate-500">Écart</p>
                    <p className={`font-bold tabular-nums ${ecart == null ? 'text-slate-500' : ecart < 0 ? 'text-rose-400' : ecart > 0 ? 'text-fuel-400' : 'text-energy-400'}`}>
                      {ecart == null ? '—' : `${ecart > 0 ? '+' : ''}${liters(ecart)}`}
                    </p>
                  </div>
                  <span className="text-xs text-slate-500">{ecart != null && ecart < 0 ? 'coulage' : ecart != null && ecart > 0 ? 'surplus' : ''}</span>
                  <button onClick={() => saveReading(c.id)} disabled={busy === c.id || !Number.isFinite(val)} className="btn-ghost !py-1.5 !px-3">
                    {busy === c.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <ClipboardCheck className="h-4 w-4" />} Enregistrer
                  </button>
                </div>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-4">
            <input className="field flex-1 min-w-[12rem]" placeholder="Note (optionnel)" value={note} onChange={(e) => setNote(e.target.value)} />
            <label className="flex items-center gap-2 text-sm text-slate-300">
              <input type="checkbox" checked={adjust} onChange={(e) => setAdjust(e.target.checked)} className="h-4 w-4 accent-energy-500" />
              Ajuster le stock théorique au relevé
            </label>
          </div>
        </Card>
      )}

      {/* Historique des écarts (audit) */}
      <Card>
        <SectionTitle title="Historique des relevés / écarts" subtitle="Audit théorique vs physique" />
        {stockLogs.length === 0 ? <EmptyState>Aucun relevé enregistré.</EmptyState> : (
          <div className="max-h-72 overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-night-950/80 backdrop-blur"><tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="pb-2">Date</th><th className="pb-2">Citerne</th><th className="pb-2 text-right">Théorique</th><th className="pb-2 text-right">Physique</th><th className="pb-2 text-right">Écart</th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {stockLogs.map((l) => {
                  const cit = cisterns.find((c) => c.id === l.cistern_id);
                  return (
                    <tr key={l.id}>
                      <td className="py-2 text-slate-400">{fullDate(l.created_at)}</td>
                      <td className="py-2 font-medium">{cit?.name ?? l.cistern_id}</td>
                      <td className="py-2 text-right tabular-nums">{liters(l.theoretical_l)}</td>
                      <td className="py-2 text-right tabular-nums">{liters(l.physical_l)}</td>
                      <td className={`py-2 text-right font-semibold tabular-nums ${l.ecart < 0 ? 'text-rose-400' : l.ecart > 0 ? 'text-fuel-400' : 'text-energy-400'}`}>{l.ecart > 0 ? '+' : ''}{liters(l.ecart)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <SectionTitle title="Historique des flux de carburant" subtitle="Entrées (livraisons) & sorties (ventes)" />
        {fuelMovements.length === 0 ? <EmptyState>Aucun mouvement.</EmptyState> : (
          <div className="max-h-80 overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-night-950/80 backdrop-blur"><tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="pb-2">Date</th><th className="pb-2">Citerne</th><th className="pb-2">Type</th><th className="pb-2 text-right">Volume</th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {fuelMovements.slice(0, 60).map((m) => {
                  const cit = cisterns.find((c) => c.id === m.cistern_id);
                  const entree = m.kind === 'entree';
                  return (
                    <tr key={m.id}>
                      <td className="py-2 text-slate-400">{fullDate(m.created_at)}</td>
                      <td className="py-2 font-medium">{cit?.name ?? m.cistern_id}</td>
                      <td className="py-2"><span className={`chip ${entree ? 'bg-energy-500/15 text-energy-300' : 'bg-fuel-500/15 text-fuel-300'}`}>{entree ? <ArrowDownToLine className="h-3 w-3" /> : <ArrowUpFromLine className="h-3 w-3" />}{entree ? 'Entrée' : 'Sortie'} · {m.source}</span>{m.label && <span className="mt-0.5 block text-xs text-slate-500">{m.label}</span>}</td>
                      <td className={`py-2 text-right font-semibold tabular-nums ${entree ? 'text-energy-400' : 'text-fuel-400'}`}>{entree ? '+' : '−'} {liters(m.volume_l)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={expressOpen} onClose={() => setExpressOpen(false)} title="Petite livraison express">
        <p className="mb-3 text-sm text-slate-400">Petit arrivage sans commande fournisseur — le stock est incrémenté immédiatement.</p>

        <label className="label">Type de carburant *</label>
        <div className="mb-3 flex gap-2">
          {(['gasoil', 'super'] as FuelType[]).map((fl) => (
            <button key={fl} type="button" onClick={() => setExpressFuelType(fl)}
              className={`btn flex-1 ${expressFuel === fl ? (fl === 'gasoil' ? 'bg-fuel-500 text-night-950 shadow-glow' : 'bg-energy-500 text-night-950 shadow-glow') : 'bg-white/5 text-slate-200 hover:bg-white/10'}`}>
              {FUEL_LABEL[fl].toUpperCase()}
            </button>
          ))}
        </div>

        <label className="label">Citerne de destination *</label>
        <select className="field" value={expressCistern} onChange={(e) => setExpressCistern(e.target.value)} disabled={expressFuel === 'gasoil'}>
          {expressCisterns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <p className="mt-1 text-[11px] text-slate-500">{expressFuel === 'gasoil' ? 'Gasoil → Citerne Gasoil (imposée)' : 'Super → choisissez Citerne Super 1 ou 2'}</p>

        <label className="label mt-3">Volume reçu (litres) *</label>
        <input type="number" className="field" placeholder="Ex : 500" value={expressVol} onChange={(e) => setExpressVol(e.target.value)} autoFocus />

        <label className="label mt-3">Motif (optionnel)</label>
        <input className="field" placeholder="Ex : dépannage local, bidons d'appoint…" value={expressMotif} onChange={(e) => setExpressMotif(e.target.value)} />

        {expressErr && <p className="mt-2 text-sm text-rose-400">{expressErr}</p>}

        <button onClick={submitExpress} disabled={expressBusy || !expressCistern || !(toNum(expressVol) > 0)} className="btn-primary mt-4 w-full">
          {expressBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />} Enregistrer la livraison
        </button>
      </Modal>
    </div>
  );
}

function FondRow({ cistern: c, cisterns, pumps, waiting, onSave, onSwitch }: {
  cistern: Cistern; cisterns: Cistern[]; pumps: Pump[]; waiting: number;
  onSave: (id: string, fond: number) => Promise<void>; onSwitch: (id: string, patch: { cistern_id: string }) => Promise<void>;
}) {
  const [v, setV] = useState(c.fond_l ? String(c.fond_l) : '');
  const [busy, setBusy] = useState(false);
  const fond = v === '' ? 0 : parseFloat(v);
  const mine = pumps.filter((p) => p.cistern_id === c.id);
  const other = cisterns.filter((o) => o.fuel === c.fuel && o.id !== c.id && o.current_l > o.fond_l).sort((a, b) => b.current_l - b.fond_l - (a.current_l - a.fond_l))[0];
  const empty = c.current_l <= c.fond_l;
  const act = async (job: () => Promise<void>) => { setBusy(true); try { await job(); } catch { /* erreur déjà affichée */ } finally { setBusy(false); } };

  return (
    <div className="rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/10">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[11rem] flex-1">
          <p className="font-semibold">{c.name}</p>
          <p className="text-xs text-slate-400">{mine.length ? mine.map((p) => p.label).join(', ') : 'Aucune pompe branchée'}</p>
          {waiting > 0 && <p className="text-xs text-slate-500">{liters(waiting)} vendus, à déduire à la prochaine clôture</p>}
        </div>
        <div>
          <label className="label" htmlFor={`fond-${c.id}`}>Fond de cuve (L)</label>
          <input id={`fond-${c.id}`} type="number" min={0} className="field !w-32 !py-2" placeholder="Ex : 800" value={v} onChange={(e) => setV(e.target.value)} />
        </div>
        <button disabled={busy || fond === c.fond_l} className="btn-ghost"
          onClick={() => (fond >= 0 && fond < c.capacity_l ? void act(() => onSave(c.id, fond)) : toast('error', `Le fond de cuve doit être compris entre 0 et ${liters(c.capacity_l)}.`))}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Enregistrer
        </button>
      </div>
      {empty && mine.length > 0 && other && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-sm text-amber-200 ring-1 ring-amber-400/25">
          <span>{c.name} {c.fond_l > 0 ? 'est au fond de cuve' : 'est vide'}. Continuer sur {other.name} ({liters(other.current_l)}) ?</span>
          <button disabled={busy} onClick={() => void act(async () => { for (const p of mine) await onSwitch(p.id, { cistern_id: other.id }); })} className="btn-primary !py-2"><Repeat className="h-4 w-4" /> Passer sur {other.name}</button>
        </div>
      )}
    </div>
  );
}

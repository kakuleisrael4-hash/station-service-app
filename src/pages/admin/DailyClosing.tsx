import { useState } from 'react';
import { motion } from 'framer-motion';
import { CalendarCheck, Loader2, History, Droplets, Wallet, TrendingUp, Fuel, Trash2, AlertTriangle, Eye, X, FileDown } from 'lucide-react';
import { Card, SectionTitle, StatCard, EmptyState, Modal } from '@/components/ui';
import Ecart from '@/components/Ecart';
import { useData } from '@/context/DataContext';
import { exportClosingPDF } from '@/lib/pdf';
import { planClosing } from '@/lib/stock';
import { getDb } from '@/lib/db';
import { fc, liters, localISO, shortDate, fullDate, todayISO } from '@/lib/format';
import type { DailyClosing as DailyClosingType } from '@/types';

export default function DailyClosing() {
  const { reports, pompistes, cisterns, pumps, dailyClosings, fondReady, closeDay, setClosingDate, deleteClosing } = useData();
  const open = reports
    .filter((r) => r.status === 'valide' && !r.closed)
    .sort((a, b) => b.report_date.localeCompare(a.report_date) || b.created_at.localeCompare(a.created_at));
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState<string | null>(null); // null = proposée d'après les rapports cochés
  const [ask, setAsk] = useState(false);
  const [newDate, setNewDate] = useState('');
  const [detail, setDetail] = useState<DailyClosingType | null>(null);
  const [toDelete, setToDelete] = useState<DailyClosingType | null>(null);
  const [delBusy, setDelBusy] = useState(false);
  const nameOf = (id: string | null) => pompistes.find((p) => p.id === id)?.display_name ?? '—';

  async function confirmDeleteClosing() {
    if (!toDelete) return;
    setDelBusy(true);
    try { await deleteClosing(toDelete.id); setToDelete(null); setDetail(null); } finally { setDelBusy(false); }
  }

  // PDF de clôture sur données FRAÎCHES : les rapports fusionnés sont re-fetchés
  // depuis la base au moment du clic (jointures complètes), pas depuis l'état local.
  async function exportClosing(d: DailyClosingType) {
    const fresh = await getDb().fetchReportsByIds(d.report_ids);
    await exportClosingPDF(d, fresh, nameOf);
  }

  const selected = open.filter((r) => sel.has(r.id));
  const t = selected.reduce(
    (a, r) => ({
      sup: a.sup + r.essence_litrage, supM: a.supM + r.essence_montant,
      gas: a.gas + r.gasoil_litrage, gasM: a.gasM + r.gasoil_montant,
      enc: a.enc + r.total_encaisse, ben: a.ben + r.benefice,
    }),
    { sup: 0, supM: 0, gas: 0, gasM: 0, enc: 0, ben: 0 },
  );
  // Ce que la clôture fera aux citernes, avec ou sans passage sur l'autre citerne.
  const plan = planClosing(selected, cisterns, pumps, fondReady);
  const stay = planClosing(selected, cisterns, pumps, false);
  const cit = (id: string) => cisterns.find((c) => c.id === id)!;
  const pumpName = (id: string) => (pumps.find((q) => q.id === id)?.label ?? id).split(' — ')[0]; // « Pompe 2 »
  const moves = [...new Set([...plan.relays, ...plan.switches].map((x) => x.from))].map((from) => {
    const to = plan.switches.find((x) => x.from === from)?.to ?? plan.relays.find((x) => x.from === from)!.to;
    return {
      from: cit(from), to: cit(to), missing: stay.missing[from] ?? 0,
      volume: plan.relays.filter((x) => x.from === from).reduce((s, x) => s + x.volume, 0),
      pumps: plan.switches.filter((x) => x.from === from).map((x) => pumpName(x.pump_id)),
    };
  });
  const lacking = Object.entries(plan.missing);
  const below = cisterns.filter((c) => c.fond_l > 0 && plan.levels[c.id] < c.fond_l && plan.levels[c.id] < c.current_l && !plan.missing[c.id]);

  const lastDay = selected.reduce((m, r) => (r.report_date > m ? r.report_date : m), '');
  const day = date ?? (lastDay || todayISO());
  const sameDay = dailyClosings.filter((d) => d.date === day).length;
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allSelected = open.length > 0 && selected.length === open.length;
  const toggleAll = () => setSel(allSelected ? new Set() : new Set(open.map((r) => r.id)));

  async function close(relay: boolean) {
    if (!selected.length) return;
    setBusy(true);
    try { await closeDay(selected.map((r) => r.id), day, relay); setSel(new Set()); setDate(null); setAsk(false); } catch { /* erreur déjà affichée */ } finally { setBusy(false); }
  }
  async function saveDate() {
    if (!detail || !newDate) return;
    setBusy(true);
    try { await setClosingDate(detail.id, newDate); setDetail({ ...detail, date: newDate }); } catch { /* erreur déjà affichée */ } finally { setBusy(false); }
  }
  const openDetail = (d: DailyClosingType) => { setDetail(d); setNewDate(d.date); };

  return (
    <div className="space-y-5">
      <Card>
        <SectionTitle icon={<CalendarCheck className="h-5 w-5" />} title="Clôture journalière" subtitle="Cochez les rapports composant la journée (2, 3, 4 shifts…), puis consolidez les ventes" />
        {open.length === 0 ? (
          <EmptyState>Aucun rapport en attente de clôture. Enregistrez d'abord des rapports.</EmptyState>
        ) : (
          <>
            <button onClick={toggleAll} className="btn-ghost mb-3 w-full md:hidden">{allSelected ? 'Tout désélectionner' : `Tout sélectionner (${open.length})`}</button>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                    <th className="pb-2 pr-2"><span className="sr-only">Choisir</span><input type="checkbox" aria-label="Tout sélectionner" checked={allSelected} onChange={toggleAll} className="h-4 w-4 accent-energy-500" /></th>
                    <th className="pb-2">Date</th><th className="pb-2">Pompiste</th>
                    <th className="pb-2 text-right">Volume</th><th className="pb-2 text-right">Encaissé</th><th className="pb-2 text-right">Bénéfice</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {open.map((r) => {
                    const p = pompistes.find((x) => x.id === r.pompiste_id);
                    const on = sel.has(r.id);
                    return (
                      <tr key={r.id} onClick={() => toggle(r.id)} className={`cursor-pointer ${on ? 'bg-energy-500/[0.06] max-md:ring-2 max-md:ring-energy-400/70' : 'hover:bg-white/[0.02]'}`}>
                        <td className="py-2 pr-2"><input type="checkbox" aria-label={`Choisir le rapport de ${p?.display_name ?? '—'} du ${shortDate(r.report_date)}`} checked={on} onClick={(e) => e.stopPropagation()} onChange={() => toggle(r.id)} className="h-4 w-4 accent-energy-500" /></td>
                        <td className="py-2">{shortDate(r.report_date)}</td>
                        <td className="py-2 font-medium">{p?.display_name ?? '—'}</td>
                        <td className="py-2 text-right tabular-nums">{liters(r.essence_litrage + r.gasoil_litrage)}</td>
                        <td className="py-2 text-right tabular-nums">{fc(r.total_encaisse)}</td>
                        <td className="py-2 text-right tabular-nums text-energy-400">{fc(r.benefice)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-4">
              <StatCard label="Rapports sélectionnés" value={selected.length} />
              <StatCard label="Volume total" value={liters(t.sup + t.gas)} icon={<Droplets className="h-4 w-4" />} hint={`Super ${liters(t.sup)} · Gasoil ${liters(t.gas)}`} />
              <StatCard label="Total encaissé" value={fc(t.enc)} icon={<Wallet className="h-4 w-4" />} accent="text-energy-400" />
              <StatCard label="Bénéfice du jour" value={fc(t.ben)} icon={<TrendingUp className="h-4 w-4" />} accent="text-fuel-400" />
            </div>

            {/* Détail explicite par produit (Super / Gasoil) */}
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl bg-energy-500/[0.06] p-4 ring-1 ring-energy-500/20">
                <div className="mb-1 flex items-center gap-2 text-energy-300"><Droplets className="h-4 w-4" /><span className="text-sm font-bold uppercase tracking-wide">Ventes Super</span></div>
                <div className="flex items-end justify-between">
                  <div><p className="text-xs text-slate-400">Volume</p><p className="text-xl font-black tabular-nums">{liters(t.sup)}</p></div>
                  <div className="text-right"><p className="text-xs text-slate-400">Montant généré</p><p className="text-xl font-black tabular-nums text-energy-300">{fc(t.supM)}</p></div>
                </div>
              </div>
              <div className="rounded-xl bg-fuel-500/[0.06] p-4 ring-1 ring-fuel-500/20">
                <div className="mb-1 flex items-center gap-2 text-fuel-300"><Fuel className="h-4 w-4" /><span className="text-sm font-bold uppercase tracking-wide">Ventes Gasoil</span></div>
                <div className="flex items-end justify-between">
                  <div><p className="text-xs text-slate-400">Volume</p><p className="text-xl font-black tabular-nums">{liters(t.gas)}</p></div>
                  <div className="text-right"><p className="text-xs text-slate-400">Montant généré</p><p className="text-xl font-black tabular-nums text-fuel-300">{fc(t.gasM)}</p></div>
                </div>
              </div>
            </div>

            {lacking.length > 0 && (
              <p role="alert" className="mt-3 flex items-start gap-2 rounded-xl bg-rose-500/10 px-3 py-2 text-sm text-rose-300 ring-1 ring-rose-400/30">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Stock insuffisant : {lacking.map(([id, v]) => `${cit(id).name}, il manque ${liters(v)}`).join(' ; ')}. Une livraison n'a peut-être pas été enregistrée. Si vous clôturez, la citerne sera mise à 0.</span>
              </p>
            )}
            {below.length > 0 && !moves.length && (
              <p className="mt-3 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-sm text-amber-200 ring-1 ring-amber-400/25">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{below.map((c) => `${c.name} passe sous son fond de cuve (${liters(c.fond_l)}) : il restera ${liters(plan.levels[c.id])}`).join(' ; ')}. Vérifiez qu'une livraison n'a pas été oubliée.</span>
              </p>
            )}

            <div className="mt-4 sm:max-w-sm">
              <label className="label" htmlFor="date-cloture">Date de la clôture</label>
              <input id="date-cloture" type="date" className="field" value={day} max={todayISO()} onChange={(e) => setDate(e.target.value || null)} />
              <p className="mt-1.5 text-xs text-slate-500"><span className="capitalize">{fullDate(day)}</span>{date == null && lastDay ? ' (jour du dernier rapport coché)' : ''}</p>
              {lastDay > day && <p className="mt-1 text-xs text-amber-300">Un rapport coché est daté du {shortDate(lastDay)}, après cette clôture.</p>}
              {sameDay > 0 && <p className="mt-1 text-xs text-amber-300">Il y a déjà {sameDay} clôture{sameDay > 1 ? 's' : ''} à cette date.</p>}
            </div>
            <button onClick={() => (moves.length ? setAsk(true) : void close(false))} disabled={!selected.length || busy} className="btn-primary mt-4 !py-3 text-base font-bold">
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <CalendarCheck className="h-5 w-5" />}
              Enregistrer le total des ventes journalières{selected.length ? ` (${selected.length})` : ''}
            </button>
            <p className="mt-2 text-xs text-slate-500">La clôture décrémente les citernes, impute les manquants, et injecte le total dans le capital + la courbe d'évolution.</p>
          </>
        )}
      </Card>

      {dailyClosings.length > 0 && (
        <Card>
          <SectionTitle icon={<History className="h-5 w-5" />} title="Historique des clôtures" subtitle="Cliquez une journée pour voir les rapports fusionnés" />
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                  <th className="pb-2">Journée</th><th className="pb-2 text-right">Rapports</th><th className="pb-2 text-right">Super</th><th className="pb-2 text-right">Gasoil</th><th className="pb-2 text-right">Encaissé</th><th className="pb-2 text-right">Bénéfice</th><th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {dailyClosings.slice(0, 30).map((d) => (
                  <tr key={d.id} onClick={() => openDetail(d)} className="cursor-pointer hover:bg-white/[0.03]">
                    <td className="py-2 text-slate-300">{fullDate(d.date)}{enteredLater(d) && <span className="block text-xs text-slate-500">saisie le {shortDate(d.closed_at)}</span>}</td>
                    <td className="py-2 text-right tabular-nums">{d.report_count}</td>
                    <td className="py-2 text-right tabular-nums text-energy-300">{liters(d.total_super_l)}</td>
                    <td className="py-2 text-right tabular-nums text-fuel-300">{liters(d.total_gasoil_l)}</td>
                    <td className="py-2 text-right tabular-nums">{fc(d.total_encaisse)}</td>
                    <td className="py-2 text-right tabular-nums text-energy-400">{fc(d.total_benefice)}</td>
                    <td className="py-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button onClick={(e) => { e.stopPropagation(); openDetail(d); }} className="text-slate-400 hover:text-energy-400" title="Voir le détail"><Eye className="h-4 w-4" /></button>
                        <button onClick={(e) => { e.stopPropagation(); void exportClosing(d); }} className="text-slate-400 hover:text-energy-400" title="Télécharger la clôture en PDF (données fraîches)"><FileDown className="h-4 w-4" /></button>
                        <button onClick={(e) => { e.stopPropagation(); setToDelete(d); }} className="text-slate-400 hover:text-rose-400" title="Supprimer la clôture"><Trash2 className="h-4 w-4" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* MODAL DÉTAIL : rapports fusionnés dans une clôture */}
      {detail && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-night-950/80 p-4 backdrop-blur-sm" onClick={() => setDetail(null)}>
          <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} onClick={(e) => e.stopPropagation()}
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-white/10 bg-night-900 p-6 shadow-2xl">
            <div className="mb-4 flex items-start justify-between">
              <div>
                <h3 className="text-lg font-black text-energy-200">Détail de la clôture</h3>
                <p className="text-sm text-slate-400">{fullDate(detail.date)} · {detail.report_count} rapport{detail.report_count > 1 ? 's' : ''} fusionné{detail.report_count > 1 ? 's' : ''}{enteredLater(detail) && ` · saisie le ${shortDate(detail.closed_at)}`}</p>
              </div>
              <button onClick={() => setDetail(null)} className="btn-ghost !px-2"><X className="h-4 w-4" /></button>
            </div>
            <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <StatCard label="Super" value={liters(detail.total_super_l)} />
              <StatCard label="Gasoil" value={liters(detail.total_gasoil_l)} />
              <StatCard label="Encaissé" value={fc(detail.total_encaisse)} accent="text-energy-400" />
              <StatCard label="Bénéfice" value={fc(detail.total_benefice)} accent="text-fuel-400" />
            </div>
            <div className="mb-4 flex flex-wrap items-end gap-2">
              <div><label className="label" htmlFor="corriger-date">Corriger la date</label><input id="corriger-date" type="date" className="field !py-2" value={newDate} max={todayISO()} onChange={(e) => setNewDate(e.target.value)} /></div>
              <button onClick={() => void saveDate()} disabled={busy || !newDate || newDate === detail.date || newDate > todayISO()} className="btn-ghost">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CalendarCheck className="h-4 w-4" />} Enregistrer la date</button>
            </div>
            {!!detail.bascule?.length && <p className="mb-4 rounded-xl bg-sky-500/10 px-3 py-2 text-sm text-sky-300 ring-1 ring-sky-400/25">Passage sur l'autre citerne : {detail.bascule.map((b) => `${pumpName(b.pump_id)} branchée sur ${cit(b.to)?.name ?? b.to}`).join(', ')}.</p>}
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Rapports individuels fusionnés</p>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="pb-2">Date</th><th className="pb-2">Pompiste</th><th className="pb-2 text-right">Super</th><th className="pb-2 text-right">Gasoil</th><th className="pb-2 text-right">À remettre</th><th className="pb-2 text-right">Écart</th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {detail.report_ids.map((rid) => {
                  const r = reports.find((x) => x.id === rid);
                  if (!r) return <tr key={rid}><td className="py-2 text-slate-500" colSpan={6}>Rapport supprimé ({rid.slice(0, 8)}…)</td></tr>;
                  return (
                    <tr key={rid}>
                      <td className="py-2 text-slate-400">{shortDate(r.report_date)}</td>
                      <td className="py-2 font-medium">{nameOf(r.pompiste_id)}</td>
                      <td className="py-2 text-right tabular-nums text-energy-300">{liters(r.essence_litrage)}</td>
                      <td className="py-2 text-right tabular-nums text-fuel-300">{liters(r.gasoil_litrage)}</td>
                      <td className="py-2 text-right tabular-nums">{fc(r.total_a_remettre)}</td>
                      <td className="py-2 text-right tabular-nums"><Ecart r={r} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="mt-5 flex justify-end gap-2">
              <button onClick={() => void exportClosing(detail)} className="btn bg-energy-500/15 text-energy-300 hover:bg-energy-500/25"><FileDown className="h-4 w-4" /> Exporter en PDF</button>
              <button onClick={() => { setToDelete(detail); }} className="btn bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"><Trash2 className="h-4 w-4" /> Supprimer cette clôture</button>
            </div>
          </motion.div>
        </div>
      )}

      {/* FOND DE CUVE : continuer sur l'autre citerne ? */}
      <Modal open={ask && moves.length > 0} onClose={() => !busy && setAsk(false)} title="Fond de cuve atteint">
        <div className="space-y-3">
          {moves.map((m) => (
            <div key={m.from.id} className="rounded-xl bg-white/[0.03] p-4 text-sm ring-1 ring-white/10">
              <p className="text-base font-bold">{m.from.name} {m.from.fond_l > 0 ? `arrive au fond de cuve (${liters(m.from.fond_l)})` : 'est vide'}. Continuer sur {m.to.name}&nbsp;?</p>
              <dl className="mt-3 space-y-1.5">
                <Row label={m.from.name} value={`${liters(m.from.current_l)} → ${liters(plan.levels[m.from.id])}`} />
                <Row label={m.to.name} value={`${liters(m.to.current_l)} → ${liters(plan.levels[m.to.id])}`} />
                {m.volume > 0 && <Row label={`Pris sur ${m.to.name}`} value={liters(m.volume)} />}
              </dl>
              {m.pumps.length > 0 && <p className="mt-3 text-slate-300">Ensuite, {m.pumps.join(' et ')} {m.pumps.length > 1 ? 'seront branchées' : 'sera branchée'} sur {m.to.name}.</p>}
            </div>
          ))}
          <p className="text-xs text-slate-400">Une livraison n'a pas été enregistrée ? Annulez et saisissez-la d'abord.</p>
          <button onClick={() => void close(true)} disabled={busy} className="btn-primary w-full !py-3">{busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <CalendarCheck className="h-5 w-5" />} Oui, continuer sur {[...new Set(moves.map((m) => m.to.name))].join(' et ')}</button>
          <button onClick={() => void close(false)} disabled={busy} className="btn-ghost w-full">Non, tout sortir de {moves.map((m) => m.from.name).join(' et ')}{moves.some((m) => m.missing > 0) ? ` (il manque ${liters(moves.reduce((s, m) => s + m.missing, 0))})` : ''}</button>
          <button onClick={() => setAsk(false)} disabled={busy} className="btn w-full bg-transparent text-slate-400 hover:bg-white/5">Annuler</button>
        </div>
      </Modal>

      {/* MODAL CONFIRMATION : suppression d'une clôture */}
      {toDelete && (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-night-950/80 p-4 backdrop-blur-sm" onClick={() => !delBusy && setToDelete(null)}>
          <motion.div initial={{ scale: 0.94, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-rose-500/40 bg-night-900 p-6 shadow-2xl ring-1 ring-rose-500/20">
            <div className="mb-3 flex items-center gap-3">
              <div className="grid h-11 w-11 place-items-center rounded-xl bg-rose-500/15 text-rose-400"><AlertTriangle className="h-6 w-6" /></div>
              <h3 className="text-lg font-black text-rose-200">Supprimer cette clôture ?</h3>
            </div>
            <div className="rounded-xl bg-rose-500/10 px-4 py-3 text-sm text-rose-200 ring-1 ring-rose-500/20">
              Les {toDelete.report_count} rapport{toDelete.report_count > 1 ? 's' : ''} repasseront <span className="font-bold">« En cours »</span>. Le système va automatiquement ré-injecter le carburant dans les citernes, annuler les manquants imputés aux pompistes, {toDelete.bascule?.length ? 'rebrancher les pompes sur leur citerne de départ, ' : ''}et recalculer le capital.
            </div>
            <div className="mt-5 flex gap-3">
              <button onClick={() => setToDelete(null)} disabled={delBusy} className="btn flex-1 bg-white/5 text-slate-200 hover:bg-white/10">Annuler</button>
              <button onClick={confirmDeleteClosing} disabled={delBusy} className="btn flex-1 bg-rose-500 font-bold text-night-950 hover:bg-rose-400">
                {delBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />} Supprimer
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </div>
  );
}

/** La clôture porte une autre date que le jour où elle a été saisie. */
const enteredLater = (d: DailyClosingType) => localISO(new Date(d.closed_at)) !== d.date;

const Row = ({ label, value }: { label: string; value: string }) => (
  <div className="flex items-center justify-between gap-2"><dt className="text-slate-400">{label}</dt><dd className="font-semibold tabular-nums">{value}</dd></div>
);

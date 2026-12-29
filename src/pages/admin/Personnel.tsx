import { useState } from 'react';
import { Check, ClipboardList, Hourglass, Loader2, Pencil, Phone, Plus, Trash2, UserPlus, Users, X } from 'lucide-react';
import { Card, EmptyState, Modal, SectionTitle, StatCard } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { STAFF_OP } from '@/constants';
import { payrollOf } from '@/lib/selectors';
import { useStaffFiles } from '@/lib/useStaffFiles';
import { fc, money, moneyPair, monthLabel, shortDate } from '@/lib/format';
import type { PompisteProfile, StaffOperation } from '@/types';
import StaffForm from './StaffForm';
import StaffOperationForm from './StaffOperationForm';

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

export default function Personnel() {
  const { pompistes, staffDetails, staffOperations, salaryPayments, settings, staffReady, decideStaffOperation, deleteStaffOperation } = useData();
  const taux = settings.taux_journalier;
  const [sheet, setSheet] = useState<{ staff?: PompisteProfile } | null>(null);
  const [opFor, setOpFor] = useState<{ id?: string } | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [only, setOnly] = useState('');
  const [busy, setBusy] = useState('');
  const urlOf = useStaffFiles(staffDetails.map((d) => d.photo_path));

  if (!staffReady) return (
    <Card>
      <SectionTitle icon={<Users className="h-5 w-5" />} title="Personnel" />
      <p className="text-sm text-slate-300">Cette page a besoin d'une mise à jour de la base de données. Exécutez <b>migration_personnel.sql</b> dans Supabase, puis rechargez cette page. Le reste de l'application fonctionne normalement.</p>
    </Card>
  );

  const active = pompistes.filter((p) => p.active), old = pompistes.filter((p) => !p.active);
  const shown = [...active, ...(showOld ? old : [])];
  const sum = (k: 'cumul_avances_fc' | 'cumul_avances_usd' | 'cumul_manquants_mois') => pompistes.reduce((s, p) => s + p[k], 0);
  const waiting = staffOperations.filter((o) => o.status === 'en_attente');

  // Journal : les opérations + les avances retenues au moment de la paie.
  const journal = [
    ...staffOperations.map((o) => ({ key: o.id, staff: o.staff_id, name: o.staff_name, date: o.date, at: o.created_at, op: o as StaffOperation | null, label: STAFF_OP[o.kind].label, tone: STAFF_OP[o.kind].tone, amount: money(o.amount, o.currency), motif: o.motif })),
    ...salaryPayments.filter((s) => s.avance_retenue_fc > 0 || s.avance_retenue_usd > 0).map((s) => ({
      key: s.id, staff: s.pompiste_id as string | null, name: pompistes.find((p) => p.id === s.pompiste_id)?.display_name ?? 'Employé supprimé', date: s.date_paiement, at: s.created_at, op: null as StaffOperation | null,
      label: 'Avance retenue sur salaire', tone: 'bg-sky-500/15 text-sky-300', amount: moneyPair(s.avance_retenue_fc, s.avance_retenue_usd), motif: `Paie de ${monthLabel(s.mois_concerne)}`,
    })),
  ].filter((j) => !only || j.staff === only).sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at));

  async function decide(o: StaffOperation, accept: boolean) {
    if (!window.confirm(accept ? `Remettre ${money(o.amount, o.currency)} à ${o.staff_name} ? L'argent sort de la caisse aujourd'hui.` : `Refuser la demande de ${o.staff_name} (${money(o.amount, o.currency)}) ?`)) return;
    setBusy(o.id);
    try { await decideStaffOperation(o.id, accept); } catch { /* message déjà affiché */ } finally { setBusy(''); }
  }
  async function remove(o: StaffOperation) {
    const effect = o.status !== 'accordee' ? '' : o.caisse ? ` La caisse sera ${o.caisse < 0 ? 'recréditée' : 'diminuée'} de ce montant.` : ' La caisse ne change pas.';
    if (!window.confirm(`Supprimer « ${STAFF_OP[o.kind].label} » de ${o.staff_name} (${money(o.amount, o.currency)}) ?${effect}`)) return;
    setBusy(o.id);
    try { await deleteStaffOperation(o.id); } catch { /* message déjà affiché */ } finally { setBusy(''); }
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
        <StatCard label="Employés" value={active.length} icon={<Users className="h-4 w-4" />} hint={old.length ? `${old.length} ancien(s) employé(s)` : undefined} className="col-span-2 sm:col-span-1" />
        <StatCard label="Avances à retenir" value={moneyPair(sum('cumul_avances_fc'), sum('cumul_avances_usd'))} accent="text-amber-300" />
        <StatCard label="Manquants à retenir" value={fc(sum('cumul_manquants_mois'))} accent="text-rose-400" />
      </div>

      {waiting.length > 0 && (
        <Card className="border-amber-400/30">
          <SectionTitle icon={<Hourglass className="h-5 w-5" />} title="Demandes d'avance à traiter" subtitle="Rien ne sort de la caisse avant votre accord" />
          <ul className="space-y-2">
            {waiting.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/10">
                <div className="min-w-0"><p className="font-semibold">{o.staff_name} : <span className="tabular-nums text-amber-300">{money(o.amount, o.currency)}</span></p><p className="break-words text-xs text-slate-400">{shortDate(o.date)}{o.motif && ` · ${o.motif}`}</p></div>
                <div className="flex gap-2">
                  <button onClick={() => decide(o, false)} disabled={!!busy} className="btn-ghost !px-3"><X className="h-4 w-4" /> Refuser</button>
                  <button onClick={() => decide(o, true)} disabled={!!busy} className="btn-primary !px-3">{busy === o.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Accorder</button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <SectionTitle icon={<Users className="h-5 w-5" />} title="Personnel de la station" subtitle="Pompistes, policier, nettoyage… Ouvrez une fiche pour ses informations et ses documents." />
        <div className="mb-4 grid gap-2 sm:flex">
          <button onClick={() => setSheet({})} className="btn-primary"><UserPlus className="h-4 w-4" /> Ajouter un employé</button>
          <button onClick={() => setOpFor({})} disabled={!active.length} className="btn-ghost"><ClipboardList className="h-4 w-4" /> Avance ou manquant</button>
        </div>
        {shown.length === 0 ? <EmptyState>Aucun employé pour le moment.</EmptyState> : (
          <ul className="grid gap-3 lg:grid-cols-2">
            {shown.map((p) => {
              const b = payrollOf(p, taux), d = staffDetails.find((x) => x.staff_id === p.id), photo = urlOf(d?.photo_path);
              return (
                <li key={p.id} className="flex min-w-0 flex-col rounded-xl bg-white/[0.03] p-4 ring-1 ring-white/10">
                  <div className="flex items-start gap-3">
                    {photo ? <img src={photo} alt="" className="h-14 w-14 shrink-0 rounded-full object-cover ring-1 ring-white/10" />
                      : <span className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-white/5 font-bold text-slate-400 ring-1 ring-white/10" aria-hidden>{initials(p.display_name)}</span>}
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-bold leading-tight">{p.display_name}</p>
                      <p className="mt-1 flex flex-wrap gap-1"><span className="chip bg-sky-500/15 text-sky-300">{p.poste}</span>{!p.active && <span className="chip bg-white/10 text-slate-300">Ne travaille plus ici</span>}</p>
                      {p.phone && <a href={`tel:${p.phone.replace(/\s/g, '')}`} className="mt-1 flex items-center gap-1 text-sm text-slate-400 hover:text-energy-300"><Phone className="h-3 w-3" /> {p.phone}</a>}
                    </div>
                  </div>
                  <dl className="mt-3 grid flex-1 grid-cols-2 gap-x-3 gap-y-2 border-t border-white/10 pt-3 text-xs">
                    <div><dt className="text-slate-500">Salaire</dt><dd className="mt-0.5 font-semibold tabular-nums">{moneyPair(p.base_salary, p.base_salary_usd)}</dd></div>
                    <div><dt className="text-slate-500">Net à payer</dt><dd className="mt-0.5 font-semibold tabular-nums text-energy-300">{moneyPair(b.net_fc, b.net_usd)}</dd></div>
                    <div><dt className="text-slate-500">Avances</dt><dd className="mt-0.5 font-semibold tabular-nums text-amber-300">{moneyPair(p.cumul_avances_fc, p.cumul_avances_usd)}</dd></div>
                    <div><dt className="text-slate-500">Manquants</dt><dd className="mt-0.5 font-semibold tabular-nums text-rose-400">{fc(p.cumul_manquants_mois)}</dd></div>
                  </dl>
                  <div className="mt-3 flex gap-2">
                    <button onClick={() => setSheet({ staff: p })} className="btn-ghost flex-1 !px-3" aria-label={`Fiche de ${p.display_name}`}><Pencil className="h-4 w-4" /> Fiche</button>
                    <button onClick={() => setOpFor({ id: p.id })} className="btn-ghost flex-1 !px-3" aria-label={`Avance ou manquant de ${p.display_name}`}><Plus className="h-4 w-4" /> Opération</button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {old.length > 0 && <button onClick={() => setShowOld(!showOld)} className="btn-ghost mt-3">{showOld ? 'Masquer' : 'Afficher'} les anciens employés ({old.length})</button>}
      </Card>

      <Card>
        <SectionTitle icon={<ClipboardList className="h-5 w-5" />} title="Historique des opérations" subtitle="Les manquants des rapports restent dans l'historique des rapports" />
        <select className="field mb-4 sm:max-w-xs" aria-label="Filtrer par employé" value={only} onChange={(e) => setOnly(e.target.value)}><option value="">Tout le personnel</option>{pompistes.map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}</select>
        {journal.length === 0 ? <EmptyState>Aucune opération.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-400"><th className="pb-2">Date</th><th className="pb-2">Employé</th><th className="pb-2">Opération</th><th className="pb-2">Motif</th><th className="pb-2 text-right">Montant</th><th className="pb-2 text-right">Supprimer</th></tr></thead>
              <tbody className="divide-y divide-white/5">
                {journal.slice(0, 100).map(({ op, ...j }) => (
                  <tr key={j.key}>
                    <td className="py-2 text-slate-400">{shortDate(j.date)}</td>
                    <td className="py-2 font-medium">{j.name}</td>
                    <td className="py-2"><span className={`chip ${j.tone}`}>{j.label}</span>{op?.status === 'en_attente' && <span className="chip ml-1 bg-white/10 text-slate-300">En attente</span>}{op?.status === 'refusee' && <span className="chip ml-1 bg-white/10 text-slate-300">Refusée</span>}</td>
                    <td className="py-2 text-slate-300">{j.motif || '—'}</td>
                    <td className={`py-2 text-right font-semibold tabular-nums ${op?.status === 'refusee' ? 'text-slate-500 line-through' : ''}`}>{j.amount}</td>
                    <td className="py-2 text-right">{op ? <button onClick={() => remove(op)} disabled={!!busy} className="-my-2 p-3 text-slate-400 hover:text-rose-400" aria-label={`Supprimer l'opération de ${j.name}`}><Trash2 className="h-4 w-4" /></button> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {journal.length > 100 && <p className="mt-2 text-xs text-slate-500">Les 100 plus récentes sont affichées. La liste complète est dans Téléchargements.</p>}
          </div>
        )}
      </Card>

      <Modal open={!!sheet} onClose={() => setSheet(null)} title={sheet?.staff ? `Fiche — ${sheet.staff.display_name}` : 'Nouvel employé'} wide>
        {sheet && <StaffForm staff={sheet.staff} onDone={() => setSheet(null)} />}
      </Modal>
      <Modal open={!!opFor} onClose={() => setOpFor(null)} title="Opération du personnel">
        {opFor && <StaffOperationForm staffId={opFor.id} onDone={() => setOpFor(null)} />}
      </Modal>
    </div>
  );
}

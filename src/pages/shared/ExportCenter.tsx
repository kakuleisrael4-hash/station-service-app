import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileDown, FileSpreadsheet, FolderDown, Loader2 } from 'lucide-react';
import { Card, SectionTitle } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { getDb } from '@/lib/db';
import { attachmentsOf, buildArchive, buildDatasets, datasetPDF, download, downloadXlsx, type Period } from '@/lib/exports';
import { currentPeriod } from '@/lib/format';

const GROUPS = ['Opérations', 'Finances', 'Personnel'];

function lastMonth(): Period {
  const [y, m] = currentPeriod().split('-').map(Number);
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  const p = `${py}-${String(pm).padStart(2, '0')}`;
  return { from: `${p}-01`, to: `${p}-${new Date(py, pm, 0).getDate()}` };
}

/** Téléchargement local de tous les documents (Admin & Auditeur). */
export default function ExportCenter() {
  const data = useData();
  const [period, setPeriod] = useState<Period>({ from: '', to: '' });
  const [withMedia, setWithMedia] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; what: string } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const sets = useMemo(() => buildDatasets(data, period), [data, period]);
  const media = attachmentsOf(data, period).length;
  const invalid = !!period.from && !!period.to && period.from > period.to;

  const presets: { label: string; p: Period }[] = [
    { label: 'Tout', p: { from: '', to: '' } },
    { label: 'Ce mois-ci', p: { from: `${currentPeriod()}-01`, to: '' } },
    { label: 'Mois dernier', p: lastMonth() },
    { label: 'Cette année', p: { from: `${currentPeriod().slice(0, 4)}-01-01`, to: '' } },
  ];

  /** Relit toute la base au clic : le fichier ne dépend jamais d'un écran périmé. */
  async function run(key: string, job: (fresh: Awaited<ReturnType<ReturnType<typeof getDb>['loadAll']>>) => Promise<string | void>) {
    setBusy(key); setMsg(null);
    try {
      const text = await job(await getDb().loadAll({ strict: true }));
      if (text) setMsg({ ok: true, text });
    } catch (e) {
      setMsg({ ok: false, text: `Téléchargement impossible. ${e instanceof Error ? e.message : 'Vérifiez la connexion et réessayez.'}` });
    } finally { setBusy(null); setProgress(null); }
  }

  const exportAll = () => run('zip', async (fresh) => {
    const z = await buildArchive(fresh, period, withMedia, (done, total, what) => setProgress({ done, total, what }));
    download(z.blob, z.name);
    return `${z.files} fichiers téléchargés dans « ${z.name} ».${z.missing.length ? ` ${z.missing.length} pièce(s) jointe(s) introuvable(s), listée(s) dans FICHIERS_MANQUANTS.txt.` : ''}`;
  });
  const exportOne = (id: string, format: 'pdf' | 'xlsx') => run(`${id}-${format}`, async (fresh) => {
    const ds = buildDatasets(fresh, period).find((x) => x.id === id)!;
    if (format === 'pdf') await datasetPDF(ds, period); else downloadXlsx([ds], period);
  });

  const off = !!busy || invalid;
  return (
    <div className="space-y-5">
      <Card>
        <SectionTitle icon={<FolderDown className="h-5 w-5" />} title="Téléchargements" subtitle="Enregistrez vos documents sur cet appareil" />

        <div className="mb-3 flex flex-wrap gap-1.5">
          {presets.map(({ label, p }) => (
            <button key={label} onClick={() => setPeriod(p)} className={`chip-filter ${period.from === p.from && period.to === p.to ? 'chip-filter-on' : ''}`}>{label}</button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3 sm:max-w-md">
          <div><label className="label" htmlFor="exp-from">Du</label><input id="exp-from" type="date" className="field" value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} /></div>
          <div><label className="label" htmlFor="exp-to">Au</label><input id="exp-to" type="date" className="field" value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} /></div>
        </div>
        {invalid && <p className="mt-2 text-sm text-rose-300">La date de début doit précéder la date de fin.</p>}

        <label className="mt-4 flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={withMedia} onChange={(e) => setWithMedia(e.target.checked)} className="h-4 w-4 accent-energy-500" />
          Inclure les pièces jointes des communiqués ({media})
        </label>

        <div className="mt-4 flex flex-wrap gap-2">
          <button onClick={exportAll} disabled={off} className="btn-primary">
            {busy === 'zip' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderDown className="h-4 w-4" />} Tout télécharger (ZIP)
          </button>
          <button onClick={() => run('xlsx', async (fresh) => { downloadXlsx(buildDatasets(fresh, period), period); })} disabled={off} className="btn-ghost">
            {busy === 'xlsx' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />} Classeur Excel complet
          </button>
        </div>
        <p className="mt-2 text-xs text-slate-500">Le ZIP contient chaque rapport et chaque clôture en PDF, les fiches de paie du mois, tous les registres en PDF et le classeur Excel.</p>

        {progress && (
          <div className="mt-4" role="status">
            <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-energy-500 transition-all" style={{ width: `${(progress.done / progress.total) * 100}%` }} /></div>
            <p className="mt-1 text-xs text-slate-400">{progress.what} · {progress.done} / {progress.total}</p>
          </div>
        )}
        {msg && (
          <p role={msg.ok ? 'status' : 'alert'} className={`mt-4 flex items-start gap-2 break-words rounded-xl px-4 py-3 text-sm ${msg.ok ? 'bg-emerald-500/10 text-emerald-300' : 'bg-rose-500/10 text-rose-300'}`}>
            {msg.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}<span className="min-w-0">{msg.text}</span>
          </p>
        )}
      </Card>

      {GROUPS.map((g) => (
        <Card key={g}>
          <h3 className="mb-2 font-bold">{g}</h3>
          <ul className="divide-y divide-white/5">
            {sets.filter((s) => s.group === g).map((s) => (
              <li key={s.id} className="flex items-center gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{s.label}</p>
                  <p className="text-xs text-slate-500">{s.rows.length} ligne{s.rows.length > 1 ? 's' : ''}{!s.dated && ' · situation actuelle'}</p>
                </div>
                {(['pdf', 'xlsx'] as const).map((f) => (
                  <button key={f} onClick={() => exportOne(s.id, f)} disabled={off} className="btn-ghost !px-3 !py-2 text-xs" aria-label={`Télécharger ${s.label} en ${f === 'pdf' ? 'PDF' : 'Excel'}`}>
                    {busy === `${s.id}-${f}` ? <Loader2 className="h-4 w-4 animate-spin" /> : f === 'pdf' ? <FileDown className="h-4 w-4" /> : <FileSpreadsheet className="h-4 w-4" />}
                    {f === 'pdf' ? 'PDF' : 'Excel'}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}

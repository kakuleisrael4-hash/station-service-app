import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronRight, ShieldCheck } from 'lucide-react';
import { Card, SectionTitle } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { checkData, type CheckGroup } from '@/lib/checkData';

const FIRST = 8; // lignes montrées avant « Tout afficher »
const s = (n: number) => (n > 1 ? 's' : '');

/** Contrôle des données : tout est recompté à l'écran, rien n'est modifié. */
export default function DataCheck({ onSelect }: { onSelect: (id: string) => void }) {
  const data = useData();
  const groups = useMemo(() => checkData(data), [data]);
  const all = groups.flatMap((g) => g.anomalies);
  const errors = all.filter((a) => a.level === 'erreur').length, others = all.length - errors;

  return (
    <div className="space-y-5">
      <Card>
        <SectionTitle icon={<ShieldCheck className="h-5 w-5" />} title="Contrôle des données" subtitle="Tout est recompté à partir de vos saisies. Rien n'est modifié." />
        {all.length === 0 ? (
          <p className="flex items-center gap-2 font-semibold text-emerald-300"><CheckCircle2 className="h-5 w-5 shrink-0" /> Tout est cohérent.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {errors > 0 && <span className="chip bg-rose-500/15 text-rose-300">{errors} erreur{s(errors)}</span>}
            {others > 0 && <span className="chip bg-amber-500/15 text-amber-200">{others} point{s(others)} à vérifier</span>}
          </div>
        )}
      </Card>
      {groups.map((g) => <Group key={g.title} g={g} onSelect={onSelect} />)}
    </div>
  );
}

function Group({ g, onSelect }: { g: CheckGroup; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const shown = open ? g.anomalies : g.anomalies.slice(0, FIRST);
  return (
    <Card>
      <div className="flex items-start gap-3">
        {g.anomalies.length ? <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" /> : <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-300" />}
        <div className="min-w-0 flex-1">
          <h3 className="font-bold leading-tight">{g.title}</h3>
          <p className="mt-0.5 text-xs text-slate-400">{g.what}</p>
        </div>
        <span className="shrink-0 whitespace-nowrap text-right text-xs text-slate-400">{g.checked.toLocaleString('fr-FR')} vérifié{s(g.checked)}</span>
      </div>
      {shown.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {shown.map((a, i) => (
            <li key={i}>
              <button onClick={() => onSelect(a.tab)} className={`flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm ring-1 transition-colors ${a.level === 'erreur' ? 'bg-rose-500/10 text-rose-200 ring-rose-400/25 hover:bg-rose-500/20' : 'bg-amber-500/10 text-amber-200 ring-amber-400/25 hover:bg-amber-500/20'}`}>
                <span className="min-w-0 flex-1">{a.text}</span><ChevronRight className="h-4 w-4 shrink-0 opacity-60" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {g.anomalies.length > FIRST && !open && <button onClick={() => setOpen(true)} className="btn-ghost mt-3">Tout afficher ({g.anomalies.length})</button>}
    </Card>
  );
}

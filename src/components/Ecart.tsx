import { fc } from '@/lib/format';
import type { Report } from '@/types';

/** Écart constaté au comptage (X − Y) et ce que l'administrateur en a fait. */
export default function Ecart({ r }: { r: Pick<Report, 'montant_ecart' | 'decision_imputation'> }) {
  const e = r.montant_ecart ?? 0;
  if (Math.abs(e) < 1) return <span className="text-slate-500">—</span>;
  const salaire = r.decision_imputation === 'debit_salaire', tolere = r.decision_imputation === 'tolere';
  return (
    <span className={e < 0 ? 'text-rose-400' : 'text-fuel-400'} title={tolere ? 'Déficit toléré (perte sèche)' : salaire ? 'Déficit déduit du salaire : ajouté au manquant' : 'Surplus en caisse'}>
      {e > 0 ? '+' : ''}{fc(e)}
      {(tolere || salaire) && <span className={`ml-1 text-[10px] ${tolere ? 'text-energy-300' : 'text-rose-300'}`}>{tolere ? 'toléré' : 'salaire'}</span>}
    </span>
  );
}

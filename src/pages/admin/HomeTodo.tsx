import { CalendarCheck, CheckCircle2, ChevronRight, Droplets, HandCoins, Hourglass, ShieldAlert, Truck } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Card } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { checkData } from '@/lib/checkData';
import { debtRemaining, lowCisterns } from '@/lib/selectors';
import { fc, liters, money, usd } from '@/lib/format';

/** « À faire » : ce qui attend l'administrateur, avec un accès direct. */
export default function HomeTodo({ onSelect }: { onSelect: (id: string) => void }) {
  const data = useData();
  const { reports, cisterns, supplierOrders, debts, debtPayments, staffOperations } = data;
  const wrong = useMemo(() => checkData(data).flatMap((g) => g.anomalies).filter((a) => a.level === 'erreur'), [data]);
  const open = reports.filter((r) => r.status === 'valide' && !r.closed);
  const low = lowCisterns(cisterns);
  const orders = supplierOrders.filter((o) => o.status === 'en_cours');
  const owed = debts.filter((d) => d.status === 'en_attente');
  const owedIn = (c: string) => owed.filter((d) => d.currency === c).reduce((s, d) => s + debtRemaining(d, debtPayments), 0);
  const s = (n: number) => (n > 1 ? 's' : '');

  const items: { id: string; icon: ReactNode; tone: string; title: string; detail: string }[] = [];
  if (open.length) items.push({ id: 'cloture', icon: <CalendarCheck className="h-5 w-5" />, tone: 'bg-energy-500/15 text-energy-400', title: `${open.length} rapport${s(open.length)} à clôturer`, detail: `${fc(open.reduce((t, r) => t + r.total_encaisse, 0))} pas encore en caisse` });
  const asks = staffOperations.filter((o) => o.status === 'en_attente');
  if (asks.length) items.push({ id: 'personnel', icon: <Hourglass className="h-5 w-5" />, tone: 'bg-amber-500/15 text-amber-300', title: `${asks.length} demande${s(asks.length)} d'avance à traiter`, detail: asks.map((o) => `${o.staff_name} : ${money(o.amount, o.currency)}`).join(' · ') });
  if (low.length) items.push({ id: 'carburant', icon: <Droplets className="h-5 w-5" />, tone: 'bg-rose-500/15 text-rose-400', title: `${low.length} citerne${s(low.length)} presque vide${s(low.length)}`, detail: low.map((c) => `${c.name} : ${liters(c.current_l)}`).join(' · ') });
  if (wrong.length) items.push({ id: 'controle', icon: <ShieldAlert className="h-5 w-5" />, tone: 'bg-rose-500/15 text-rose-400', title: `${wrong.length} erreur${s(wrong.length)} dans les données`, detail: wrong[0].text });
  if (orders.length) items.push({ id: 'commandes', icon: <Truck className="h-5 w-5" />, tone: 'bg-fuel-500/15 text-fuel-400', title: `${orders.length} commande${s(orders.length)} à recevoir`, detail: `${liters(orders.reduce((t, o) => t + o.volume_l, 0))} en attente de livraison` });
  if (owed.length) items.push({ id: 'dettes', icon: <HandCoins className="h-5 w-5" />, tone: 'bg-sky-500/15 text-sky-400', title: `${owed.length} dette${s(owed.length)} à récupérer`, detail: [owedIn('FC') > 0 && fc(owedIn('FC')), owedIn('USD') > 0 && usd(owedIn('USD'))].filter(Boolean).join(' + ') });

  return (
    <Card>
      <h2 className="mb-3 text-lg font-bold leading-tight">À faire</h2>
      {items.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-emerald-300"><CheckCircle2 className="h-5 w-5 shrink-0" /> Tout est à jour, rien n'attend.</p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2">
          {items.map((it) => (
            <li key={it.id} className="min-w-0">
              <button onClick={() => onSelect(it.id)} className="flex h-full w-full items-center gap-3 rounded-xl bg-white/[0.03] p-3 text-left ring-1 ring-white/10 transition-colors hover:bg-white/[0.07]">
                <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${it.tone}`}>{it.icon}</span>
                <span className="min-w-0 flex-1"><span className="block font-semibold leading-tight">{it.title}</span><span className="mt-0.5 block text-xs text-slate-400">{it.detail}</span></span>
                <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

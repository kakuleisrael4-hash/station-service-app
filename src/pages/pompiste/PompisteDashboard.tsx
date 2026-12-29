import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts';
import { Home, LineChart as LineIcon, Wallet, Star, MessageSquare, Droplets, Fuel, TrendingDown, FileDown, BadgeCheck, HandCoins } from 'lucide-react';
import { exportPayslipPDF } from '@/lib/pdf';
import DashboardShell from '@/components/DashboardShell';
import { MobileTabBar } from '@/components/SideNav';
import ChampionsPodium from '@/components/ChampionsPodium';
import AnnouncementsFeed from '@/components/AnnouncementsFeed';
import { Card, SectionTitle, StatCard, StarRating, EmptyState } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { useTab } from '@/lib/useTab';
import { useData } from '@/context/DataContext';
import { STAFF_OP } from '@/constants';
import { pompisteDaily, payrollOf } from '@/lib/selectors';
import { fc, usd, money, moneyPair, liters, shortDate, fullDate, currentPeriod, monthLabel } from '@/lib/format';

const TAB_IDS = ['communique', 'performances', 'compte'] as const;
type Tab = (typeof TAB_IDS)[number];
const TABS: { id: Tab; label: string; short: string; icon: React.ReactNode }[] = [
  { id: 'communique', label: 'Accueil', short: 'Accueil', icon: <Home className="h-4 w-4" /> },
  { id: 'performances', label: 'Mes performances', short: 'Perfs', icon: <LineIcon className="h-4 w-4" /> },
  { id: 'compte', label: 'Mon Compte & Salaire', short: 'Mon compte', icon: <Wallet className="h-4 w-4" /> },
];

export default function PompisteDashboard() {
  const { user } = useAuth();
  const { reports, pompistes, settings, salaryPayments, staffOperations } = useData();
  const [tab, setTab] = useTab(TAB_IDS);

  const me = pompistes.find((p) => p.id === user?.pompiste_id || p.user_id === user?.id);
  const myPayments = salaryPayments
    .filter((p) => p.pompiste_id === me?.id)
    .sort((a, b) => b.date_paiement.localeCompare(a.date_paiement));
  const myOps = staffOperations.filter((o) => !!me && o.staff_id === me.id);
  const myReports = reports
    .filter((r) => r.pompiste_id === me?.id && r.status === 'valide')
    .sort((a, b) => b.report_date.localeCompare(a.report_date));
  const series = me ? pompisteDaily(reports, me.id) : [];
  const last = myReports[0];

  const period = currentPeriod();
  const monthReports = myReports.filter((r) => r.report_date.startsWith(period));
  const volMonth = monthReports.reduce((s, r) => s + r.essence_litrage + r.gasoil_litrage, 0);
  const starsValues = myReports.map((r) => r.final_stars ?? 0).filter((x) => x > 0);
  const avgStars = starsValues.length ? Math.round(starsValues.reduce((a, b) => a + b, 0) / starsValues.length) : 0;

  const taux = settings.taux_journalier;
  const pay = me ? payrollOf(me, taux) : null;

  if (!me) {
    return (
      <DashboardShell>
        <EmptyState>Aucune fiche pompiste n'est rattachée à votre compte. Contactez l'administrateur.</EmptyState>
      </DashboardShell>
    );
  }

  return (
    <DashboardShell accent={`Bonjour, ${me.display_name}`}>
      {/* Desktop : onglets en haut · Mobile : barre d'onglets basse type application */}
      <div className="mb-5 hidden gap-2 lg:flex">
        {TABS.map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)} className={`btn whitespace-nowrap ${tab === t.id ? 'bg-energy-500 text-night-950 shadow-glow' : 'bg-white/5 text-slate-200 hover:bg-white/10'}`}>
            {t.icon} {t.label}
          </button>
        ))}
      </div>
      <h1 className="mb-4 flex items-center gap-2.5 text-2xl font-black tracking-tight lg:hidden">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-energy-500/15 text-energy-400 [&>svg]:h-5 [&>svg]:w-5">{TABS.find((t) => t.id === tab)?.icon}</span>
        {TABS.find((t) => t.id === tab)?.label}
      </h1>
      <MobileTabBar active={tab} onSelect={setTab}
        items={TABS.map((t) => ({ id: t.id, label: t.short, icon: t.icon }))} />

      {tab === 'communique' && (
        <div className="page-enter space-y-5">
          <ChampionsPodium />
          <AnnouncementsFeed />
          <div className="grid gap-4 sm:grid-cols-3">
            <StatCard label="Volume vendu (mois)" value={liters(volMonth)} icon={<Droplets className="h-4 w-4" />} />
            <StatCard label="Rapports validés" value={monthReports.length} />
            <StatCard label="Note moyenne" value={`${avgStars}★`} accent="text-fuel-400" />
          </div>
          {last?.admin_comment && (
            <Card>
              <SectionTitle icon={<MessageSquare className="h-5 w-5" />} title="Dernier mot de l'admin" subtitle={fullDate(last.report_date)} />
              <p className="rounded-xl bg-white/[0.03] p-3 text-sm text-slate-200 ring-1 ring-white/10">“{last.admin_comment}”</p>
            </Card>
          )}
        </div>
      )}

      {tab === 'performances' && (
        <div className="space-y-5">
          {/* Graphique QUANTITÉS uniquement (jamais de montants) */}
          <Card>
            <SectionTitle icon={<LineIcon className="h-5 w-5" />} title="Évolution des ventes" subtitle="Quantités vendues par jour (litres) — essence & gasoil" />
            {series.length === 0 ? (
              <EmptyState>Pas encore de données ce mois-ci.</EmptyState>
            ) : (
              <div className="h-72">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
                    <XAxis dataKey="date" tickFormatter={shortDate} stroke="#94a3b8" fontSize={11} />
                    <YAxis stroke="#94a3b8" fontSize={11} />
                    <Tooltip
                      contentStyle={{ background: '#0b101e', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 12, color: '#fff' }}
                      formatter={(v: number) => liters(v)}
                      labelFormatter={(l) => fullDate(String(l))}
                    />
                    <Legend />
                    <Line type="monotone" dataKey="essence" name="Essence" stroke="#f97316" strokeWidth={2.5} dot={false} />
                    <Line type="monotone" dataKey="gasoil" name="Gasoil" stroke="#f59e0b" strokeWidth={2.5} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
            <p className="mt-3 text-xs text-slate-500">ℹ Votre espace affiche uniquement les volumes vendus, jamais les montants financiers.</p>
          </Card>

          {/* Évaluation */}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <SectionTitle icon={<Star className="h-5 w-5" />} title="Mon évaluation" />
              {last && last.final_stars ? (
                <div>
                  <p className="text-xs uppercase text-slate-400">Note attribuée par l'admin</p>
                  <StarRating value={last.final_stars} readOnly />
                </div>
              ) : <p className="text-sm text-slate-500">Aucune note attribuée pour l'instant.</p>}
            </Card>

            {/* Suggestions */}
            <Card>
              <SectionTitle icon={<MessageSquare className="h-5 w-5" />} title="Suggestions de l'admin" />
              <div className="space-y-2">
                {myReports.filter((r) => r.admin_comment).slice(0, 4).map((r) => (
                  <div key={r.id} className="rounded-xl bg-white/[0.03] p-3 text-sm ring-1 ring-white/10">
                    <p className="text-slate-200">“{r.admin_comment}”</p>
                    <p className="mt-1 text-xs text-slate-500">{shortDate(r.report_date)}</p>
                  </div>
                ))}
                {myReports.filter((r) => r.admin_comment).length === 0 && <p className="text-sm text-slate-500">Aucune suggestion pour l'instant.</p>}
              </div>
            </Card>
          </div>
        </div>
      )}

      {tab === 'compte' && (
        <div className="space-y-5">
        <div className="grid gap-5 lg:grid-cols-2">
          <Card>
            <SectionTitle icon={<Wallet className="h-5 w-5" />} title="Fiche de paie en direct" subtitle={`Période ${period}`}
              right={<button onClick={() => exportPayslipPDF(me, period, taux)} className="btn-ghost !py-1.5 !px-3"><FileDown className="h-4 w-4" /> PDF</button>} />
            <div className="space-y-3">
              <div className="flex items-center justify-between rounded-xl bg-white/[0.03] px-4 py-3 ring-1 ring-white/10">
                <span className="text-slate-300">Salaire de base</span>
                <span className="text-right text-lg font-bold tabular-nums">{fc(pay!.base_fc)}{pay!.base_usd > 0 && <span className="block text-sm text-fuel-300">+ {usd(pay!.base_usd)}</span>}</span>
              </div>
              <div className="flex items-center justify-between rounded-xl bg-rose-500/10 px-4 py-3 ring-1 ring-rose-500/30">
                <span className="flex items-center gap-2 text-rose-300"><TrendingDown className="h-4 w-4" /> Retenues (manquants)</span>
                <span className="text-right text-lg font-bold tabular-nums text-rose-400">− {fc(pay!.retenue_fc)}{pay!.retenue_usd > 0 && <span className="block text-sm">− {usd(pay!.retenue_usd)}</span>}</span>
              </div>
              {(pay!.avance_fc > 0 || pay!.avance_usd > 0) && (
                <div className="flex items-center justify-between rounded-xl bg-amber-500/10 px-4 py-3 ring-1 ring-amber-400/30">
                  <span className="text-amber-200">Avances déjà reçues</span>
                  <span className="text-right text-lg font-bold tabular-nums text-amber-300">− {moneyPair(pay!.avance_fc, pay!.avance_usd)}</span>
                </div>
              )}
              <div className="flex items-center justify-between rounded-2xl bg-gradient-to-r from-energy-500/15 to-fuel-500/10 px-4 py-4 ring-1 ring-energy-400/30">
                <span className="font-semibold">Net estimé</span>
                <span className="text-right">
                  <span className="block text-2xl font-black tabular-nums text-energy-400">{fc(pay!.net_fc)}</span>
                  {pay!.base_usd > 0 && <span className={`block text-sm font-bold ${pay!.net_usd < 0 ? 'text-rose-400' : 'text-fuel-300'}`}>+ {usd(pay!.net_usd)}</span>}
                  <span className="block text-[11px] text-slate-500">≈ {fc(pay!.net_total_fc)}</span>
                </span>
              </div>
              {(pay!.reste_fc > 0 || pay!.reste_avance_fc > 0 || pay!.reste_avance_usd > 0) && (
                <p className="rounded-xl bg-amber-500/10 px-4 py-2 text-sm text-amber-200 ring-1 ring-amber-400/30">Reporté au mois suivant : <span className="font-bold tabular-nums">{moneyPair(pay!.reste_fc + pay!.reste_avance_fc, pay!.reste_avance_usd)}</span></p>
              )}
              <p className="text-xs text-slate-500">Net = salaire − manquants − avances. Si une part (FC ou USD) ne suffit pas, le surplus est pris sur l'autre au taux du jour ({taux}). Ce qui dépasse le salaire est reporté au mois suivant.</p>
            </div>
          </Card>

          <Card>
            <SectionTitle title="Détail des manquants du mois" />
            <div className="space-y-2">
              {monthReports.filter((r) => r.manquant > 0).map((r) => (
                <div key={r.id} className="flex items-center justify-between rounded-xl bg-white/[0.03] px-3 py-2 text-sm ring-1 ring-white/10">
                  <span>{shortDate(r.report_date)}</span>
                  <span className="font-semibold tabular-nums text-rose-400">− {fc(r.manquant)}</span>
                </div>
              ))}
              {myOps.filter((o) => o.kind === 'manquant' && o.date.startsWith(period)).map((o) => (
                <div key={o.id} className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.03] px-3 py-2 text-sm ring-1 ring-white/10">
                  <span className="min-w-0 break-words">{shortDate(o.date)}{o.motif && ` · ${o.motif}`}</span>
                  <span className="shrink-0 font-semibold tabular-nums text-rose-400">− {fc(o.amount)}</span>
                </div>
              ))}
              {me.cumul_manquants_mois > 0 ? (
                <p className="px-3 text-sm text-slate-400">Total à retenir : <span className="font-semibold tabular-nums text-rose-400">{fc(me.cumul_manquants_mois)}</span></p>
              ) : monthReports.every((r) => r.manquant <= 0) && !myOps.some((o) => o.kind === 'manquant' && o.date.startsWith(period)) && (
                <p className="rounded-xl bg-energy-500/10 px-3 py-3 text-sm text-energy-300">Aucun manquant ce mois-ci — bravo ! 🎉</p>
              )}
            </div>
          </Card>
        </div>

        {myOps.some((o) => o.kind !== 'manquant') && (
          <Card>
            <SectionTitle icon={<HandCoins className="h-5 w-5" />} title="Mes avances et remboursements" />
            <ul className="space-y-2">
              {myOps.filter((o) => o.kind !== 'manquant').map((o) => (
                <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/[0.03] px-3 py-2 text-sm ring-1 ring-white/10">
                  <span className="min-w-0"><span className={`chip ${STAFF_OP[o.kind].tone}`}>{STAFF_OP[o.kind].label}</span>{o.status !== 'accordee' && <span className="chip ml-1 bg-white/10 text-slate-300">{o.status === 'refusee' ? 'Refusée' : 'En attente'}</span>}<span className="mt-1 block break-words text-xs text-slate-400">{shortDate(o.date)}{o.motif && ` · ${o.motif}`}</span></span>
                  <span className={`font-semibold tabular-nums ${o.status === 'refusee' ? 'text-slate-500 line-through' : ''}`}>{money(o.amount, o.currency)}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}

        {/* Historique des paies reçues */}
        <Card>
          <SectionTitle icon={<BadgeCheck className="h-5 w-5" />} title="Historique des paies" subtitle="Tous vos salaires déjà reçus" />
          {myPayments.length === 0 ? (
            <EmptyState>Aucun salaire versé pour le moment.</EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                    <th className="pb-2">Période</th><th className="pb-2">Payé le</th><th className="pb-2 text-right">Temps</th><th className="pb-2 text-right">Reçu (FC)</th><th className="pb-2 text-right">Reçu (USD)</th><th className="pb-2 text-right">Reporté</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {myPayments.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2 font-medium">{monthLabel(p.mois_concerne)}</td>
                      <td className="py-2 text-slate-400">{fullDate(p.date_paiement)}</td>
                      <td className="py-2 text-right tabular-nums">{p.temps_travail} {p.temps_unite}</td>
                      <td className="py-2 text-right tabular-nums text-energy-400">{fc(p.montant_paye_fc)}</td>
                      <td className="py-2 text-right tabular-nums text-fuel-300">{p.montant_paye_usd > 0 ? usd(p.montant_paye_usd) : '—'}</td>
                      <td className="py-2 text-right tabular-nums text-rose-400">{p.manquant_reporte_fc + p.avance_reportee_fc > 0 || p.avance_reportee_usd > 0 ? moneyPair(p.manquant_reporte_fc + p.avance_reportee_fc, p.avance_reportee_usd) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        </div>
      )}
    </DashboardShell>
  );
}

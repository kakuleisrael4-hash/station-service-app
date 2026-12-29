import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Bell, Fuel, LogOut, PartyPopper, AlertTriangle, Info, RefreshCw, Search } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import { useData } from '@/context/DataContext';
import { STATION } from '@/constants';
import { openSearch } from './CommandPalette';
import { useTableLabels } from '@/lib/useTableLabels';
import type { NotifType } from '@/types';

const ROLE_LABEL: Record<string, string> = { admin: 'Administrateur', pompiste: 'Pompiste', viewer: 'Gérant / Auditeur' };
const NOTIF_ICON: Record<NotifType, ReactNode> = {
  augmentation_salaire: <PartyPopper className="h-4 w-4 text-fuel-400" />,
  manquant: <AlertTriangle className="h-4 w-4 text-rose-400" />,
  rapport_valide: <Info className="h-4 w-4 text-energy-400" />,
  info: <Info className="h-4 w-4 text-slate-400" />,
};

function NotificationsBell() {
  const { user } = useAuth();
  const { notifications, markNotificationRead } = useData();
  const [open, setOpen] = useState(false);
  const mine = notifications.filter((nf) => nf.user_id === user?.id);
  const unread = mine.filter((nf) => !nf.read).length;
  const hasParty = mine.some((nf) => !nf.read && nf.type === 'augmentation_salaire');

  return (
    <div className="relative">
      <button onClick={() => setOpen((o) => !o)} className="btn-ghost relative !px-2.5" aria-label="Notifications">
        <Bell className="h-5 w-5" />
        {unread > 0 && (
          <motion.span
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            className={`absolute -right-1 -top-1 grid h-5 w-5 place-items-center rounded-full text-[10px] font-bold ${
              hasParty ? 'bg-fuel-400 text-night-950 animate-bounce' : 'bg-rose-500 text-white'
            }`}
          >
            {unread}
          </motion.span>
        )}
      </button>
      <AnimatePresence>
        {open && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              className="card fixed inset-x-3 top-[calc(var(--safe-top)+4.25rem)] z-40 max-h-[70dvh] overflow-y-auto p-2 sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-80 sm:max-h-96"
            >
              <p className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Centre de notifications</p>
              {mine.length === 0 && <p className="px-3 py-6 text-center text-sm text-slate-500">Aucune notification.</p>}
              {mine.map((nf) => (
                <button
                  key={nf.id}
                  onClick={() => markNotificationRead(nf.id)}
                  className={`flex w-full gap-3 rounded-xl p-3 text-left transition hover:bg-white/5 ${
                    nf.read ? 'opacity-60' : nf.type === 'augmentation_salaire' ? 'bg-fuel-500/10' : 'bg-white/[0.03]'
                  }`}
                >
                  <span className="mt-0.5">{NOTIF_ICON[nf.type]}</span>
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold">{nf.title}</span>
                    <span className="block text-xs text-slate-400">{nf.body}</span>
                  </span>
                  {!nf.read && <span className="ml-auto mt-1 h-2 w-2 shrink-0 rounded-full bg-energy-400" />}
                </button>
              ))}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

function RefreshButton() {
  const { refresh } = useData();
  const [spinning, setSpinning] = useState(false);
  async function doRefresh() {
    if (spinning) return;
    setSpinning(true);
    try { await refresh(); } finally { setTimeout(() => setSpinning(false), 500); }
  }
  return (
    <button onClick={doRefresh} className="btn-ghost !px-2.5" aria-label="Actualiser" title="Actualiser les données">
      <RefreshCw className={`h-5 w-5 ${spinning ? 'animate-spin' : ''}`} />
    </button>
  );
}

export default function DashboardShell({ children, accent, search }: { children: ReactNode; accent?: string; search?: boolean }) {
  const { user, signOut, isMock } = useAuth();
  const navigate = useNavigate();
  const { stale } = useData();
  useTableLabels();
  // La molette modifiait en silence le montant d'un champ numérique actif.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const el = document.activeElement;
      if (el instanceof HTMLInputElement && el.type === 'number' && el === e.target) el.blur();
    };
    document.addEventListener('wheel', onWheel, { passive: true });
    return () => document.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-white/10 bg-night-950/85 pt-[var(--safe-top)] backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center gap-3 py-2.5 pl-[max(1rem,var(--safe-left))] pr-[max(1rem,var(--safe-right))] sm:px-6">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-energy-500 text-night-950">
            <Fuel className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-extrabold leading-tight">{STATION.name}</p>
            <p className="text-xs text-slate-400">{accent ?? ROLE_LABEL[user?.role ?? '']}</p>
          </div>

          {isMock && (
            <span className="chip ml-3 hidden bg-fuel-500/15 text-fuel-300 sm:inline-flex" title="Données locales de démonstration">
              Mode démo local
            </span>
          )}

          <div className="ml-auto flex items-center gap-2">
            {search && (
              <button onClick={openSearch} className="btn-ghost hidden !px-3 !font-normal !text-slate-400 lg:inline-flex">
                <Search className="h-4 w-4" /> Rechercher <kbd className="ml-4 rounded-md bg-white/5 px-1.5 py-0.5 text-[10px] ring-1 ring-white/10">Ctrl K</kbd>
              </button>
            )}
            <RefreshButton />
            <NotificationsBell />
            <div className="hidden text-right sm:block">
              <p className="text-sm font-semibold leading-tight">{user?.full_name}</p>
            </div>
            <button
              onClick={async () => {
                if (!window.confirm('Se déconnecter de la station ?')) return;
                await signOut();
                navigate('/');
              }}
              className="btn-ghost !px-2.5"
              aria-label="Déconnexion" title="Se déconnecter"
            >
              <LogOut className="h-5 w-5" />
            </button>
          </div>
        </div>
      </header>
      {stale && (
        <p role="status" className="border-b border-amber-400/30 bg-amber-400/10 px-4 py-2 text-center text-sm font-medium text-amber-300">
          Connexion perdue : ces chiffres peuvent dater. Mise à jour automatique au retour du réseau.
        </p>
      )}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}

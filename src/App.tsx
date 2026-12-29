import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { MotionConfig } from 'framer-motion';
import { useAuth } from './context/AuthContext';
import LandingPage from './pages/LandingPage';
import Toaster from './components/Toaster';
import { useData } from './context/DataContext';
import { Fuel } from 'lucide-react';

// Chargés à la demande : la vitrine publique n'embarque ni les graphiques ni l'administration.
const AdminDashboard = lazy(() => import('./pages/admin/AdminDashboard'));
const PompisteDashboard = lazy(() => import('./pages/pompiste/PompisteDashboard'));
const ViewerDashboard = lazy(() => import('./pages/viewer/ViewerDashboard'));

/** Squelettes shimmer : cartes translucides parcourues d'une vague lumineuse. */
function Splash() {
  return (
    <div className="mx-auto min-h-screen max-w-7xl px-4 py-6 sm:px-6">
      <div className="mb-6 flex items-center gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-energy-500 text-night-950 shadow-glow-soft">
          <Fuel className="h-5 w-5" />
        </div>
        <div className="space-y-2">
          <div className="skeleton h-3.5 w-44" />
          <div className="skeleton h-2.5 w-28" />
        </div>
      </div>
      <div className="mb-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-24" />)}
      </div>
      <div className="grid gap-5 lg:grid-cols-3">
        <div className="skeleton h-80 lg:col-span-2" />
        <div className="skeleton h-80" />
      </div>
      <p className="mt-6 text-center text-sm text-slate-500">Chargement de la station…</p>
    </div>
  );
}

/** Premier chargement impossible : mieux vaut le dire que d'afficher des soldes à zéro. */
function LoadError() {
  const { refresh } = useData();
  return (
    <div role="alert" className="mx-auto grid min-h-screen max-w-sm content-center gap-4 px-6 text-center">
      <h1 className="text-xl font-bold">Données inaccessibles</h1>
      <p className="text-slate-400">La connexion au serveur a échoué. Vos données sont intactes.</p>
      <button onClick={refresh} className="btn-primary">Réessayer</button>
    </div>
  );
}

function Dashboard() {
  const { user, loading } = useAuth();
  const { ready, stale } = useData();
  if (user && !ready && stale) return <LoadError />;
  if (loading || (user && !ready)) return <Splash />;
  if (!user) return <Navigate to="/" replace />;
  switch (user.role) {
    case 'admin':
      return <AdminDashboard />;
    case 'pompiste':
      return <PompisteDashboard />;
    case 'viewer':
      return <ViewerDashboard />;
    default:
      return <Navigate to="/" replace />;
  }
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <Suspense fallback={<Splash />}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/dashboard/:tab?" element={<Dashboard />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <Toaster />
    </MotionConfig>
  );
}

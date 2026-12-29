import { useCallback, useLayoutEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

/**
 * Section active portée par l'adresse (/dashboard/<section>) : actualiser la
 * page y reste, et le bouton « Retour » du téléphone revient à la section
 * précédente au lieu de quitter l'application. ids[0] = accueil.
 */
export function useTab<T extends string>(ids: readonly T[]): [T, (id: string) => void] {
  const { tab } = useParams();
  const navigate = useNavigate();
  const home = ids[0];
  const active = ids.includes(tab as T) ? (tab as T) : home;
  // Accolades voulues : Chrome récent renvoie une promesse depuis scrollTo,
  // que React prendrait pour une fonction de nettoyage.
  const toTop = () => { window.scrollTo({ top: 0, behavior: 'instant' }); };

  useLayoutEffect(toTop, [active]);
  const go = useCallback((id: string) => {
    if (id === active) toTop();
    else navigate(id === home ? '/dashboard' : `/dashboard/${id}`);
  }, [active, home, navigate]);
  return [active, go];
}

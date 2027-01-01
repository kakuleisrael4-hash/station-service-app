import { todayISO } from './format';

// Brouillon du « Nouveau Rapport » : conservé sur l'appareil si l'on change de
// section, actualise ou ferme l'application. Valable le jour même, pour le même
// compte ; effacé à l'enregistrement et à la déconnexion.
const KEY = 'kkcoil.brouillon-rapport';

export interface SavedDraft<F> {
  user: string;
  day: string;
  form: F;
  stars: number | null;
  /** Suggestions au moment de la saisie : servent à repérer les valeurs non modifiées. */
  openings: Record<string, number>;
  taux: number;
  prices?: { super: number; gasoil: number };
}

export function clearDraft() {
  try { localStorage.removeItem(KEY); } catch { /* stockage indisponible */ }
}
export function saveDraft<F>(d: Omit<SavedDraft<F>, 'day'>) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...d, day: todayISO() })); } catch { /* stockage indisponible */ }
}
export function loadDraft<F>(user: string): SavedDraft<F> | null {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) ?? 'null') as SavedDraft<F> | null;
    if (d?.form && d.user === user && d.day === todayISO()) return d;
  } catch { /* brouillon illisible */ }
  clearDraft();
  return null;
}

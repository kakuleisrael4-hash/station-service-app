// Formatage monétaire & dates (locale FR / Franc Congolais)

export function fc(value: number | null | undefined): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return `${Math.round(n).toLocaleString('fr-FR')} FC`;
}

export function usd(value: number | null | undefined): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return `$${n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const money = (value: number, currency: string) => (currency === 'USD' ? usd(value) : fc(value));

/** « 50 000 FC + $20,00 », sans la part nulle. */
export const moneyPair = (f: number, d: number) => (d > 0 ? (f > 0 ? `${fc(f)} + ${usd(d)}` : usd(d)) : fc(f));

export function liters(value: number | null | undefined): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  // Max 2 décimales : jamais de flottants bruts (0.30000000000000004 L) ni
  // de notation scientifique dans l'UI ou les PDF.
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: 2 })} L`;
}

const SHORT = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: 'short' });
export function shortDate(iso: string): string {
  try {
    return SHORT.format(new Date(iso));
  } catch {
    return iso;
  }
}

export function fullDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('fr-FR', {
      weekday: 'long',
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

/** Date LOCALE au format yyyy-mm-dd (toISOString donnerait la veille après minuit). */
export function localISO(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function todayISO(): string {
  return localISO(new Date());
}

export function yesterdayISO(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return localISO(d);
}

export function currentPeriod(): string {
  return todayISO().slice(0, 7); // YYYY-MM
}

/** Libellé lisible d'une période "YYYY-MM" -> "Juillet 2026". */
export function monthLabel(period: string): string {
  const [y, m] = period.split('-').map(Number);
  if (!y || !m) return period;
  const label = new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Liste de N dernières périodes (YYYY-MM) en partant du mois courant. */
export function recentPeriods(count = 12): string[] {
  const out: string[] = [];
  const d = new Date();
  d.setDate(1); // le 31, reculer d'un mois sauterait les mois de 30 jours
  for (let i = 0; i < count; i++) {
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    d.setMonth(d.getMonth() - 1);
  }
  return out;
}

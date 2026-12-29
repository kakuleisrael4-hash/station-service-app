import { useEffect, useState } from 'react';
import { getDb } from './db';

// Les fichiers du personnel sont privés : on demande des liens valables 1 h.
const cache = new Map<string, { url: string; until: number }>();

/** Renvoie une fonction chemin -> lien affichable (undefined pendant le chargement). */
export function useStaffFiles(paths: (string | null | undefined)[]) {
  const [, tick] = useState(0);
  const key = paths.filter(Boolean).sort().join('|');
  useEffect(() => {
    const now = Date.now();
    const need = key.split('|').filter((p) => p && (cache.get(p)?.until ?? 0) < now);
    if (!need.length) return;
    let alive = true;
    getDb().staffFileUrls(need)
      .then((urls) => {
        for (const [p, url] of Object.entries(urls)) cache.set(p, { url, until: now + 50 * 60_000 });
        if (alive) tick((x) => x + 1);
      })
      .catch(() => { /* photo absente : les initiales restent affichées */ });
    return () => { alive = false; };
  }, [key]);
  return (p: string | null | undefined) => (p ? cache.get(p)?.url : undefined);
}

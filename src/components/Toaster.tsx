import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';

interface Item { id: number; kind: 'success' | 'error'; text: string }
let nextId = 1;
let push: ((t: Item) => void) | null = null;

export function toast(kind: Item['kind'], text: string) {
  push?.({ id: nextId++, kind, text });
}

/** Messages brefs. Les erreurs restent jusqu'à leur fermeture. */
export default function Toaster() {
  const [items, setItems] = useState<Item[]>([]);
  const close = (id: number) => setItems((l) => l.filter((x) => x.id !== id));
  useEffect(() => {
    push = (t) => {
      setItems((l) => [...l.filter((x) => x.text !== t.text), t].slice(-3));
      if (t.kind === 'success') setTimeout(() => close(t.id), 3500);
    };
    return () => { push = null; };
  }, []);
  return (
    <div className="pointer-events-none fixed inset-x-3 top-3 z-[90] flex flex-col items-center gap-2 pt-[env(safe-area-inset-top)] sm:left-auto sm:items-end">
      {items.map((t) => (
        <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'}
          className="pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border border-white/10 bg-night-800 py-2 pl-4 pr-2 text-sm text-slate-100 shadow-2xl">
          {t.kind === 'error' ? <AlertTriangle className="mt-2 h-4 w-4 shrink-0 text-rose-400" /> : <CheckCircle2 className="mt-2 h-4 w-4 shrink-0 text-emerald-400" />}
          <span className="min-w-0 flex-1 break-words py-1.5">{t.text}</span>
          <button onClick={() => close(t.id)} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-slate-400 hover:bg-white/10" aria-label="Fermer le message"><X className="h-4 w-4" /></button>
        </div>
      ))}
    </div>
  );
}

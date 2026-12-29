import { useState } from 'react';
import { BookUser, Loader2, Pencil, Phone, Plus, Trash2 } from 'lucide-react';
import { Card, EmptyState, Modal, SectionTitle, StarRating, StatCard } from '@/components/ui';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { supplierStats } from '@/lib/selectors';
import { fc, liters, shortDate } from '@/lib/format';
import type { Supplier } from '@/types';

const BLANK = { name: '', phone: '', address: '', note: '', rating: 0 };

export default function Suppliers() {
  const { suppliers, supplierOrders, saveSupplier, deleteSupplier } = useData();
  // null = fenêtre fermée ; id absent = nouveau fournisseur.
  const [form, setForm] = useState<(typeof BLANK & { id?: string }) | null>(null);
  const [busy, setBusy] = useState(false);

  const rows = suppliers
    .map((s) => ({ s, st: supplierStats(s, supplierOrders) }))
    .sort((a, b) => b.s.rating - a.s.rating || a.s.name.localeCompare(b.s.name));
  const rated = suppliers.filter((s) => s.rating > 0);
  const average = rated.length ? rated.reduce((t, s) => t + s.rating, 0) / rated.length : 0;

  async function submit() {
    if (!form || busy) return;
    const { id, ...f } = form;
    const input = { ...f, name: f.name.trim(), phone: f.phone.trim(), address: f.address.trim(), note: f.note.trim() };
    if (!input.name) return toast('error', 'Indiquez le nom du fournisseur.');
    setBusy(true);
    try { await saveSupplier(input, id); setForm(null); } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }
  async function rate(s: Supplier, rating: number) {
    if (busy || rating === s.rating) return;
    setBusy(true);
    try { await saveSupplier({ name: s.name, phone: s.phone, address: s.address, note: s.note, rating }, s.id); } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }
  async function remove(s: Supplier) {
    if (!window.confirm(`Retirer « ${s.name} » du répertoire ? Sa note et ses coordonnées seront perdues. Ses commandes et la caisse ne changent pas.`)) return;
    try { await deleteSupplier(s.id); } catch { /* message déjà affiché */ }
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Fournisseurs" value={suppliers.length} icon={<BookUser className="h-4 w-4" />} />
        <StatCard label="Note moyenne" value={average ? `${average.toFixed(1).replace('.', ',')} / 5` : '—'} accent="text-energy-400" hint={`${rated.length} fournisseur(s) noté(s)`} />
        <StatCard label="Total acheté" value={fc(rows.reduce((t, r) => t + r.st.paid, 0))} />
      </div>

      <Card>
        <SectionTitle icon={<BookUser className="h-5 w-5" />} title="Répertoire des fournisseurs" subtitle="Cliquez sur les étoiles pour noter. Un nouveau fournisseur s'ajoute aussi tout seul à sa première commande."
          right={<button onClick={() => setForm({ ...BLANK })} className="btn-primary !py-1.5 !px-3"><Plus className="h-4 w-4" /> Ajouter</button>} />
        {rows.length === 0 ? <EmptyState>Aucun fournisseur pour le moment.</EmptyState> : (
          <ul className="grid gap-3 lg:grid-cols-2">
            {rows.map(({ s, st }) => (
              <li key={s.id} className="min-w-0 rounded-xl bg-white/[0.03] p-4 ring-1 ring-white/10">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-words font-bold">{s.name}</p>
                    {s.phone && <a href={`tel:${s.phone.replace(/\s/g, '')}`} className="mt-0.5 flex items-center gap-1 text-sm text-slate-400 hover:text-energy-300"><Phone className="h-3 w-3" /> {s.phone}</a>}
                    {s.address && <p className="break-words text-sm text-slate-400">{s.address}</p>}
                  </div>
                  <div className="flex shrink-0">
                    <button onClick={() => setForm({ id: s.id, name: s.name, phone: s.phone, address: s.address, note: s.note, rating: s.rating })} className="p-3 text-slate-400 hover:text-energy-300" title="Modifier" aria-label={`Modifier ${s.name}`}><Pencil className="h-4 w-4" /></button>
                    <button onClick={() => remove(s)} className="p-3 text-slate-400 hover:text-rose-400" title="Retirer du répertoire" aria-label={`Retirer ${s.name}`}><Trash2 className="h-4 w-4" /></button>
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <StarRating value={s.rating} onChange={(v) => rate(s, v)} />
                  {s.rating === 0 && <span className="text-xs text-slate-500">Pas encore noté</span>}
                </div>
                {s.note && <p className="mt-2 break-words text-sm text-slate-300">{s.note}</p>}
                <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-white/10 pt-3 text-xs">
                  <div><dt className="text-slate-500">Commandes</dt><dd className="mt-0.5 font-semibold tabular-nums">{st.count}{st.pending > 0 && <span className="font-normal text-fuel-300"> ({st.pending} en cours)</span>}</dd></div>
                  <div><dt className="text-slate-500">Livré</dt><dd className="mt-0.5 font-semibold tabular-nums">{liters(st.delivered)}</dd></div>
                  <div><dt className="text-slate-500">Payé</dt><dd className="mt-0.5 font-semibold tabular-nums">{fc(st.paid)}</dd></div>
                </dl>
                {st.last && <p className="mt-2 text-[11px] text-slate-500">Dernière commande : {shortDate(st.last)}</p>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? 'Modifier le fournisseur' : 'Nouveau fournisseur'}>
        {form && (
          <div className="space-y-3">
            <div><label className="label" htmlFor="sup-name">Nom *</label><input id="sup-name" className="field" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></div>
            <div><label className="label" htmlFor="sup-phone">Téléphone</label><input id="sup-phone" type="tel" className="field" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
            <div><label className="label" htmlFor="sup-address">Adresse</label><input id="sup-address" className="field" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} /></div>
            <div><span className="label">Note (1 à 5 étoiles)</span><StarRating value={form.rating} onChange={(rating) => setForm({ ...form, rating })} /></div>
            <div><label className="label" htmlFor="sup-note">Remarque</label><textarea id="sup-note" className="field" rows={3} placeholder="Ex : livre à l'heure, bonne qualité…" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
            <button onClick={submit} disabled={busy} className="btn-primary w-full">{busy && <Loader2 className="h-4 w-4 animate-spin" />} Enregistrer</button>
          </div>
        )}
      </Modal>
    </div>
  );
}

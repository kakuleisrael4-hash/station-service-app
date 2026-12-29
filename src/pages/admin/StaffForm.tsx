import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ExternalLink, ImagePlus, Loader2, Save, Trash2, X } from 'lucide-react';
import { useData } from '@/context/DataContext';
import { toast } from '@/components/Toaster';
import { POSTES } from '@/constants';
import { useStaffFiles } from '@/lib/useStaffFiles';
import { moneyPair, todayISO } from '@/lib/format';
import type { PompisteProfile, StaffFileSlot } from '@/types';

const SLOTS: { id: StaffFileSlot; label: string }[] = [
  { id: 'photo_path', label: "Photo de l'employé" },
  { id: 'id_front_path', label: "Pièce d'identité (recto)" },
  { id: 'id_back_path', label: "Pièce d'identité (verso)" },
  { id: 'doc_path', label: 'Autre document (contrat…)' },
];
const ID_TYPES = ["Carte d'électeur", "Carte d'identité", 'Passeport', 'Permis de conduire', 'Carte de service'];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="border-t border-white/10 pt-4">
      <legend className="pr-3 text-sm font-bold text-energy-300">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
    </fieldset>
  );
}

function PhotoSlot({ label, url, stored, onPick }: { label: string; url?: string; stored: boolean; onPick: (f: File | null) => void }) {
  return (
    <div className="min-w-0">
      <span className="label flex min-h-[2.5rem] items-end">{label}</span>
      <label className="relative grid aspect-[4/3] cursor-pointer place-items-center overflow-hidden rounded-xl border-2 border-dashed border-white/15 bg-night-900/60 transition focus-within:border-energy-400 hover:border-white/30">
        <input type="file" accept="image/*" className="sr-only" aria-label={label} onChange={(e) => { const f = e.target.files?.[0]; if (f) onPick(f); e.target.value = ''; }} />
        {url ? <img src={url} alt={label} className="absolute inset-0 h-full w-full object-contain" />
          : <span className="flex flex-col items-center gap-1 p-2 text-center text-xs text-slate-400">{stored ? <Loader2 className="h-6 w-6 animate-spin" /> : <ImagePlus className="h-6 w-6" />}{stored ? 'Chargement…' : 'Choisir ou prendre une photo'}</span>}
      </label>
      {(url || stored) && (
        <div className="mt-1 flex justify-between gap-2 text-xs">
          {stored && url ? <a href={url} target="_blank" rel="noreferrer" className="flex items-center gap-1 py-2 text-sky-300 hover:underline"><ExternalLink className="h-3 w-3" /> Agrandir</a> : <span />}
          <button type="button" onClick={() => onPick(null)} className="flex items-center gap-1 py-2 text-rose-300 hover:underline"><X className="h-3 w-3" /> Retirer</button>
        </div>
      )}
    </div>
  );
}

/** Fiche d'un employé. `staff` absent = nouvel employé. */
export default function StaffForm({ staff, onDone }: { staff?: PompisteProfile; onDone: () => void }) {
  const { staffDetails, addPompiste, saveStaff, deletePompiste } = useData();
  const saved = useMemo(() => staffDetails.find((d) => d.staff_id === staff?.id), []); // eslint-disable-line react-hooks/exhaustive-deps
  // L'identifiant est choisi une fois : réessayer après une coupure ne crée pas de doublon.
  const [id, setId] = useState(() => staff?.id ?? crypto.randomUUID());
  const [f, setF] = useState({
    display_name: staff?.display_name ?? '', phone: staff?.phone ?? '', active: staff?.active ?? true,
    poste: staff ? (POSTES.includes(staff.poste) ? staff.poste : 'Autre') : '', autre: staff && !POSTES.includes(staff.poste) ? staff.poste : '',
    base_salary: staff ? String(staff.base_salary) : '', base_salary_usd: staff ? String(staff.base_salary_usd) : '',
    birth_date: saved?.birth_date ?? '', birth_place: saved?.birth_place ?? '', sex: saved?.sex ?? '', marital_status: saved?.marital_status ?? '',
    address: saved?.address ?? '', id_type: saved?.id_type ?? '', id_number: saved?.id_number ?? '', hire_date: saved?.hire_date ?? '',
    emergency_name: saved?.emergency_name ?? '', emergency_phone: saved?.emergency_phone ?? '', note: saved?.note ?? '',
  });
  const [account, setAccount] = useState({ on: false, email: '', password: '' });
  const [files, setFiles] = useState<Partial<Record<StaffFileSlot, File | null>>>({});
  const [busy, setBusy] = useState(false);
  const urlOf = useStaffFiles(SLOTS.map((s) => saved?.[s.id]));
  const previews = useMemo(() => Object.fromEntries(Object.entries(files).map(([k, file]) => [k, file ? URL.createObjectURL(file) : undefined])), [files]);
  useEffect(() => () => Object.values(previews).forEach((u) => u && URL.revokeObjectURL(u)), [previews]);

  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const text = (k: keyof typeof f, label: string, props: Record<string, unknown> = {}) => (
    <div><label className="label" htmlFor={`st-${k}`}>{label}</label><input id={`st-${k}`} className="field" value={String(f[k])} onChange={(e) => set({ [k]: e.target.value })} {...props} /></div>
  );
  const newPompiste = !staff && f.poste === 'Pompiste';

  async function submit() {
    if (busy) return;
    const display_name = f.display_name.trim(), poste = (f.poste === 'Autre' ? f.autre : f.poste).trim();
    const base_salary = parseFloat(f.base_salary) || 0, base_salary_usd = parseFloat(f.base_salary_usd) || 0;
    if (!display_name) return toast('error', "Indiquez le nom de l'employé.");
    if (!poste) return toast('error', "Indiquez le poste de l'employé.");
    if (base_salary < 0 || base_salary_usd < 0) return toast('error', 'Le salaire ne peut pas être négatif.');
    const withAccount = newPompiste && account.on;
    if (withAccount && (!account.email.trim() || account.password.length < 10)) return toast('error', "Compte de connexion : indiquez l'e-mail et un mot de passe d'au moins 10 caractères.");
    setBusy(true);
    try {
      let target = id;
      if (withAccount) {
        target = await addPompiste({ display_name, phone: f.phone.trim(), base_salary, base_salary_usd, email: account.email.trim(), password: account.password });
        setId(target); setAccount({ on: false, email: '', password: '' });
      }
      await saveStaff(target, {
        profile: { display_name, phone: f.phone.trim(), poste, base_salary, base_salary_usd, active: f.active },
        details: {
          birth_date: f.birth_date || null, birth_place: f.birth_place.trim(), sex: f.sex, marital_status: f.marital_status, address: f.address.trim(),
          id_type: f.id_type, id_number: f.id_number.trim(), hire_date: f.hire_date || null,
          emergency_name: f.emergency_name.trim(), emergency_phone: f.emergency_phone.trim(), note: f.note.trim(),
        },
        files,
      });
      onDone();
    } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }

  async function remove() {
    if (!staff) return;
    const owed = staff.cumul_manquants_mois + staff.cumul_avances_fc > 0 || staff.cumul_avances_usd > 0;
    if (!window.confirm(`Supprimer définitivement ${staff.display_name}, ses informations, ses photos${staff.user_id ? ' et son compte de connexion' : ''} ?${owed ? `\n\nAttention : cet employé doit encore ${moneyPair(staff.cumul_manquants_mois + staff.cumul_avances_fc, staff.cumul_avances_usd)}.` : ''}\n\nS'il est seulement parti, décochez plutôt « Travaille actuellement à la station ».`)) return;
    setBusy(true);
    try { await deletePompiste(staff.id); onDone(); } catch { /* message déjà affiché */ } finally { setBusy(false); }
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        {text('display_name', 'Nom complet *', { autoFocus: !staff })}
        {text('phone', 'Téléphone', { type: 'tel' })}
        <div>
          <label className="label" htmlFor="st-poste">Poste *</label>
          <select id="st-poste" className="field" value={f.poste} onChange={(e) => set({ poste: e.target.value })}>
            <option value="" disabled>Choisir…</option>
            {[...POSTES, 'Autre'].map((p) => <option key={p}>{p}</option>)}
          </select>
        </div>
        {f.poste === 'Autre' ? text('autre', 'Précisez le poste *', { placeholder: 'Ex : jardinier' }) : text('hire_date', "Date d'embauche", { type: 'date', max: todayISO() })}
        {f.poste === 'Autre' && text('hire_date', "Date d'embauche", { type: 'date', max: todayISO() })}
        {text('base_salary', 'Salaire mensuel (FC)', { type: 'number', min: 0, placeholder: '0' })}
        {text('base_salary_usd', 'Salaire mensuel (USD)', { type: 'number', min: 0, placeholder: '0' })}
      </div>

      {newPompiste && (
        <div className="rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/10">
          <label className="flex items-center gap-3 text-sm"><input type="checkbox" className="h-5 w-5 shrink-0 accent-energy-500" checked={account.on} onChange={(e) => setAccount({ ...account, on: e.target.checked })} /> Lui créer un compte pour se connecter à l'application</label>
          {account.on && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div><label className="label" htmlFor="st-email">E-mail *</label><input id="st-email" type="email" autoComplete="off" className="field" value={account.email} onChange={(e) => setAccount({ ...account, email: e.target.value })} /></div>
              <div><label className="label" htmlFor="st-pw">Mot de passe * (10 caractères ou plus)</label><input id="st-pw" autoComplete="off" className="field" value={account.password} onChange={(e) => setAccount({ ...account, password: e.target.value })} /></div>
            </div>
          )}
        </div>
      )}

      <Section title="Identité">
        {text('birth_date', 'Date de naissance', { type: 'date', max: todayISO() })}
        {text('birth_place', 'Lieu de naissance')}
        <div>
          <label className="label" htmlFor="st-sex">Sexe</label>
          <select id="st-sex" className="field" value={f.sex} onChange={(e) => set({ sex: e.target.value as typeof f.sex })}><option value="">—</option><option value="M">Homme</option><option value="F">Femme</option></select>
        </div>
        <div>
          <label className="label" htmlFor="st-ms">État civil</label>
          <select id="st-ms" className="field" value={f.marital_status} onChange={(e) => set({ marital_status: e.target.value })}><option value="">—</option>{['Célibataire', 'Marié(e)', 'Divorcé(e)', 'Veuf / Veuve'].map((x) => <option key={x}>{x}</option>)}</select>
        </div>
        <div>
          <label className="label" htmlFor="st-idt">Type de pièce d'identité</label>
          <select id="st-idt" className="field" value={f.id_type} onChange={(e) => set({ id_type: e.target.value })}><option value="">—</option>{ID_TYPES.map((x) => <option key={x}>{x}</option>)}</select>
        </div>
        {text('id_number', 'Numéro de la pièce')}
        <div className="sm:col-span-2">{text('address', 'Adresse')}</div>
      </Section>

      <Section title="Personne à prévenir en cas d'urgence">
        {text('emergency_name', 'Nom')}
        {text('emergency_phone', 'Téléphone', { type: 'tel' })}
      </Section>

      <fieldset className="border-t border-white/10 pt-4">
        <legend className="pr-3 text-sm font-bold text-energy-300">Photos et documents</legend>
        <p className="mb-3 text-xs text-slate-400">Visibles par l'administrateur seulement.</p>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {SLOTS.map((s) => {
            const picked = s.id in files, stored = !picked && !!saved?.[s.id];
            return <PhotoSlot key={s.id} label={s.label} stored={stored} url={picked ? previews[s.id] : urlOf(saved?.[s.id])} onPick={(file) => setFiles((x) => ({ ...x, [s.id]: file }))} />;
          })}
        </div>
      </fieldset>

      <div><label className="label" htmlFor="st-note">Remarque</label><textarea id="st-note" rows={2} className="field" value={f.note} onChange={(e) => set({ note: e.target.value })} /></div>
      <label className="flex items-center gap-3 text-sm"><input type="checkbox" className="h-5 w-5 shrink-0 accent-energy-500" checked={f.active} onChange={(e) => set({ active: e.target.checked })} /> Travaille actuellement à la station</label>

      <button onClick={submit} disabled={busy} className="btn-primary w-full">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Enregistrer la fiche</button>
      {staff && <button onClick={remove} disabled={busy} className="btn-ghost w-full !text-rose-300"><Trash2 className="h-4 w-4" /> Supprimer définitivement</button>}
    </div>
  );
}

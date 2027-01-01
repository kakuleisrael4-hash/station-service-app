import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Fuel, Droplets, Plus, Trash2, Banknote, DollarSign, AlertTriangle, CheckCircle2,
  Save, Calculator, Star as StarIcon, MessageSquare, Loader2, GaugeCircle, ShieldCheck, UserMinus,
  HandCoins, Undo2, RotateCcw,
} from 'lucide-react';
import { Card, SectionTitle, StarRating, FloatingAlert } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { useData } from '@/context/DataContext';
import { computeReport, debtAmount, r2, validateDraft } from '@/lib/calc';
import { clearDraft, loadDraft, saveDraft } from '@/lib/reportDraft';
import { reportHints } from '@/lib/reportHints';
import { indexAround, isPompiste } from '@/lib/selectors';
import { BILLETS_FC, BALANCE_TOLERANCE, PUMPS, TRANSPORT_CATEGORY_NAME } from '@/constants';
import { fc, usd, liters, todayISO, yesterdayISO, fullDate } from '@/lib/format';
import type { Currency, DebtDraft, EcartDecision, Expense, FuelType, ReportDraft } from '@/types';

const toNum = (v: string) => {
  const n = parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const newId = () => crypto.randomUUID?.() ?? String(Math.random());
const blankDebt = (): DebtDraft => ({ id: newId(), client_name: '', phone: '', fuel: 'gasoil', liters: 0, total_amount: 0, currency: 'FC' });

interface FormState {
  id: string;
  pompiste_id: string;
  report_date: string;
  pumps: Record<string, { open: string; close: string; rc: string }>;
  manquant: string;
  taux_journalier: string;
  price_super: string;
  price_gasoil: string;
  total_usd: string;
  billetage: Record<string, string>;
  expenses: Expense[];
  debts: DebtDraft[];
  admin_comment: string;
}

const blankPumps = () => Object.fromEntries(PUMPS.map((p) => [p.id, { open: '', close: '', rc: '' }]));
const blank = (): FormState => ({
  id: newId(), price_super: '', price_gasoil: '', pompiste_id: '', report_date: todayISO(), pumps: blankPumps(),
  manquant: '', taux_journalier: '', total_usd: '', billetage: {}, expenses: [], debts: [], admin_comment: '',
});

const pricesOf = (f: FormState) => ({ super: toNum(f.price_super), gasoil: toNum(f.price_gasoil) });

/** Un formulaire NEUF par rapport : date, taux et index d'ouverture à jour. */
export default function NewReportForm() {
  const [n, setN] = useState(0);
  return <ReportForm key={n} onSaved={() => setN((x) => x + 1)} />;
}

function ReportForm({ onSaved }: { onSaved: () => void }) {
  const { user } = useAuth();
  const { pompistes, expenseCategories, pumps, cisterns, settings, reports, createReport, refresh, fondReady } = useData();
  const userId = user?.id ?? '';
  const [saved] = useState(() => loadDraft<FormState>(userId));
  const [f, setF] = useState<FormState>(() => {
    const taux = String(settings.taux_journalier), price_super = String(settings.essence_price), price_gasoil = String(settings.gasoil_price);
    if (!saved) return { ...blank(), taux_journalier: taux, price_super, price_gasoil };
    const typed = (v: string | undefined, proposed: number | undefined, now: string) => (!v || v === String(proposed) ? now : v);
    // Index d'ouverture et taux laissés tels que proposés : reprendre les valeurs à jour.
    const kept = Object.fromEntries(Object.entries(saved.form.pumps).map(([id, p]) => [id, p.open === String(saved.openings[id] ?? '') ? { ...p, open: '' } : p]));
    return { ...blank(), ...saved.form, pumps: kept, taux_journalier: typed(saved.form.taux_journalier, saved.taux, taux), price_super: typed(saved.form.price_super, saved.prices?.super, price_super), price_gasoil: typed(saved.form.price_gasoil, saved.prices?.gasoil, price_gasoil) };
  });

  // Suggestion : index d'ouverture = fermeture du rapport précédant CETTE date (modifiable).
  const openings = useMemo(() => indexAround(reports, f.report_date || todayISO()).before, [reports, f.report_date]);
  const suggested = useRef<Record<string, number>>({});
  const [stars, setStars] = useState<number | null>(saved?.stars ?? null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const saving = useRef(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((p) => ({ ...p, [k]: v }));
  const setPump = (id: string, side: 'open' | 'close' | 'rc', v: string) =>
    setF((p) => ({ ...p, pumps: { ...p.pumps, [id]: { ...(p.pumps[id] ?? { open: '', close: '', rc: '' }), [side]: v } } }));

  // Pré-remplit l'ouverture tant que l'Admin n'a pas saisi la sienne ; suit la date du rapport.
  useEffect(() => {
    const old = suggested.current;
    suggested.current = openings;
    setF((p) => {
      let changed = false;
      const np = { ...p.pumps };
      pumps.forEach((pm) => {
        const cur = np[pm.id] ?? { open: '', close: '', rc: '' };
        const next = String(openings[pm.id] ?? '');
        if ((!cur.open || cur.open === String(old[pm.id] ?? '')) && cur.open !== next) { np[pm.id] = { ...cur, open: next }; changed = true; }
      });
      return changed ? { ...p, pumps: np } : p;
    });
  }, [openings, pumps]);

  // Transport : dès qu'un pompiste est sélectionné, une ligne de dépense
  // « Transport » est ajoutée automatiquement avec son nom en description —
  // il ne reste qu'à saisir le montant (aucune saisie manuelle du nom).
  useEffect(() => {
    if (!f.pompiste_id) return;
    const transportCat = expenseCategories.find((c) => c.name.trim().toLowerCase() === TRANSPORT_CATEGORY_NAME);
    if (!transportCat) return;
    const pompisteName = pompistes.find((p) => p.id === f.pompiste_id)?.display_name ?? '';
    setF((p) => {
      if (p.expenses.some((e) => e.category_id === transportCat.id)) return p;
      const row: Expense = { id: newId(), category_id: transportCat.id, description: pompisteName, amount: 0, amount_usd: 0, currency: 'FC', amount_fc: 0, date: p.report_date };
      return { ...p, expenses: [row, ...p.expenses] };
    });
  }, [f.pompiste_id, expenseCategories, pompistes]);

  // Brouillon : gardé à chaque frappe, effacé une fois le rapport enregistré.
  const started = !!(f.pompiste_id || f.manquant || f.total_usd || f.admin_comment || stars || f.debts.length || f.expenses.length
    || Object.values(f.billetage).some(Boolean) || Object.values(f.pumps).some((p) => p.close || p.rc));
  useEffect(() => {
    if (done || !started) clearDraft();
    else saveDraft({ user: userId, form: f, stars, openings, taux: settings.taux_journalier, prices: { super: settings.essence_price, gasoil: settings.gasoil_price } });
  }, [f, stars, done, started, userId, openings, settings]);
  function restart() {
    if (!window.confirm('Effacer cette saisie et recommencer un rapport vide ?')) return;
    clearDraft();
    onSaved();
  }

  const prices = useMemo(() => (fondReady ? { super: toNum(f.price_super), gasoil: toNum(f.price_gasoil) } : { super: settings.essence_price, gasoil: settings.gasoil_price }),
    [fondReady, f.price_super, f.price_gasoil, settings]);
  const draft: ReportDraft = useMemo(() => ({
    id: f.id,
    pompiste_id: f.pompiste_id,
    report_date: f.report_date,
    // Fermeture vide = pompe non utilisée ce shift : on aligne fermeture sur
    // ouverture (litrage 0) pour ne pas déclencher de fausse erreur de saisie.
    pumps: pumps.map((p) => {
      const openS = f.pumps[p.id]?.open || String(openings[p.id] ?? ''); // champ vidé = dernière fermeture, jamais 0
      const closeS = f.pumps[p.id]?.close ?? '';
      return {
        pump_id: p.id, index_open: toNum(openS), index_close: closeS === '' ? toNum(openS) : toNum(closeS),
        rc_liters: toNum(f.pumps[p.id]?.rc ?? ''),
      };
    }),
    manquant: toNum(f.manquant),
    taux_journalier: toNum(f.taux_journalier),
    total_usd: toNum(f.total_usd),
    prices: fondReady ? prices : undefined,
    billetage: Object.fromEntries(Object.entries(f.billetage).map(([k, v]) => [k, toNum(v)])),
    // Une ligne sans montant (ex. « Transport » non saisi) n'est pas une dépense.
    expenses: f.expenses.filter((e) => e.amount || e.amount_usd),
    debts: f.debts,
    final_stars: stars,
    admin_comment: f.admin_comment,
  }), [f, stars, pumps, openings, prices, fondReady]);

  const calcCtx = useMemo(() => ({
    pumps,
    prices,
    buyPrices: { super: settings.essence_buy_price, gasoil: settings.gasoil_buy_price },
  }), [pumps, settings, prices]);
  const c = useMemo(() => computeReport(draft, calcCtx), [draft, calcCtx]);
  const errors = useMemo(() => validateDraft(draft, c), [draft, c]);
  const hints = useMemo(() => reportHints(draft, c, reports, cisterns, prices), [draft, c, reports, cisterns, prices]);
  // Connexion coupée juste après l'envoi : le rapport est enregistré, l'écran ne le savait pas.
  const already = !done && !busy && reports.some((r) => r.id === f.id);
  const touched = c.total_encaisse > 0 || draft.manquant > 0 || c.total_a_remettre > 0;
  // L'écart ne bloque plus : seuls les autres contrôles (pompiste, catégories, taux…) bloquent.
  const canSave = errors.length === 0 && !!f.pompiste_id && !already;
  // Déficit = Y − X (positif = manque). Surplus = X − Y (= c.ecart, positif).
  const shortfall = c.total_a_remettre - c.total_encaisse;
  const isDeficit = shortfall > BALANCE_TOLERANCE;
  const isSurplus = c.ecart > BALANCE_TOLERANCE;

  // Alerte doublon : un rapport existe déjà pour CE pompiste à CETTE date
  // (shift déjà saisi — évite les doubles-saisies par erreur).
  const duplicateCount = useMemo(
    () => (f.pompiste_id ? reports.filter((r) => r.pompiste_id === f.pompiste_id && r.report_date === f.report_date).length : 0),
    [reports, f.pompiste_id, f.report_date],
  );

  function addExpense() {
    set('expenses', [...f.expenses, { id: newId(), category_id: expenseCategories[0]?.id ?? null, description: '', amount: 0, amount_usd: 0, currency: 'FC', amount_fc: 0, date: f.report_date }]);
  }
  const updateExpense = (id: string, patch: Partial<Expense>) => set('expenses', f.expenses.map((e) => {
    if (e.id !== id) return e;
    const merged = { ...e, ...patch };
    // Sélection de la catégorie Transport avec description vide -> auto-nom du pompiste.
    if (patch.category_id && !merged.description) {
      const cat = expenseCategories.find((c) => c.id === patch.category_id);
      if (cat?.name.trim().toLowerCase() === TRANSPORT_CATEGORY_NAME) {
        merged.description = pompistes.find((p) => p.id === f.pompiste_id)?.display_name ?? '';
      }
    }
    return merged;
  }));
  const removeExpense = (id: string) => set('expenses', f.expenses.filter((e) => e.id !== id));

  const addDebt = () => set('debts', [...f.debts, blankDebt()]);
  // Litres, carburant, devise, prix ou taux changés : le montant d'une dette suit, sauf s'il a été saisi à la main.
  const setAndReprice = (change: (p: FormState) => FormState) => setF((p) => {
    const n = change(p);
    return { ...n, debts: n.debts.map((d) => {
      const old = p.debts.find((x) => x.id === d.id) ?? d;
      const auto = !old.total_amount || old.total_amount === debtAmount(old, pricesOf(p), toNum(p.taux_journalier));
      return auto ? { ...d, total_amount: debtAmount(d, pricesOf(n), toNum(n.taux_journalier)) } : d;
    }) };
  });
  const patchDebt = (id: string, patch: Partial<DebtDraft>) => (p: FormState): FormState => ({ ...p, debts: p.debts.map((d) => (d.id === id ? { ...d, ...patch } : d)) });
  const updateDebt = (id: string, patch: Partial<DebtDraft>) => ('liters' in patch || 'fuel' in patch || 'currency' in patch ? setAndReprice : setF)(patchDebt(id, patch));
  const removeDebt = (id: string) => set('debts', f.debts.filter((d) => d.id !== id));

  async function doSave(d: ReportDraft, decision: EcartDecision) {
    if (!user || saving.current) return;
    saving.current = true; // bloque le double clic (donc le rapport en double)
    setBusy(true);
    try {
      // montant_ecart = écart constaté X − Y au moment de la décision (c.ecart,
      // avant tout report sur le manquant). decision = traitement choisi.
      await createReport({ ...d, final_stars: stars, montant_ecart: c.ecart, decision_imputation: decision }, user);
      setDone(true);
      setTimeout(onSaved, 1800);
    } catch {
      saving.current = false;
      // Erreur déjà affichée ; la saisie reste en place pour réessayer.
      void refresh();
    } finally { setBusy(false); }
  }

  function submit() {
    if (!canSave || !user) return;
    // DÉFICIT (X < Y) → choix obligatoire (Tolérer / Déduire). Sinon (équilibré
    // ou SURPLUS X ≥ Y) → enregistrement direct, sans pénalité ('aucun').
    if (isDeficit) { setConfirmOpen(true); return; }
    void doSave(draft, 'aucun');
  }

  // Tolérer : écart consigné en perte sèche, pompiste NON pénalisé (manquant inchangé).
  // Déduire : le déficit (Y − X) est ajouté au manquant → imputé au salaire et
  //           rééquilibre le rapport (Y' = X).
  function decide(decision: EcartDecision) {
    setConfirmOpen(false);
    if (decision === 'debit_salaire') void doSave({ ...draft, manquant: r2(draft.manquant + shortfall) }, 'debit_salaire');
    else void doSave(draft, 'tolere');
  }

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      {/* ===================== SAISIE ===================== */}
      <div className="space-y-5 lg:col-span-2">
        {saved && !done && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-sky-500/10 px-4 py-3 text-sm text-sky-300 ring-1 ring-sky-400/30">
            <span>Votre saisie en cours a été retrouvée. Vérifiez-la avant d'enregistrer.</span>
            <button onClick={restart} className="btn-ghost !py-1.5 !px-3"><RotateCcw className="h-4 w-4" /> Recommencer</button>
          </div>
        )}
        {already && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300 ring-1 ring-emerald-400/30">
            <span>Ce rapport est bien enregistré, malgré la coupure. Ne le saisissez pas une seconde fois.</span>
            <button onClick={() => { clearDraft(); onSaved(); }} className="btn-ghost !py-1.5 !px-3"><Plus className="h-4 w-4" /> Nouveau rapport</button>
          </div>
        )}
        <Card>
          <SectionTitle icon={<Calculator className="h-5 w-5" />} title="Nouveau Rapport" subtitle="Saisie par pompe — calculs temps réel & décrément automatique des citernes" />
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label">Pompiste *</label>
              <select className="field" value={f.pompiste_id} onChange={(e) => set('pompiste_id', e.target.value)}>
                <option value="">— Sélectionner —</option>
                {pompistes.filter((p) => p.active && isPompiste(p)).map((p) => <option key={p.id} value={p.id}>{p.display_name}</option>)}
              </select>
            </div>
            <div>
              <label className="label">Date du rapport *</label>
              <input type="date" className="field" value={f.report_date} max={todayISO()} onChange={(e) => set('report_date', e.target.value)} required />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {([["Aujourd'hui", todayISO()], ['Hier', yesterdayISO()]] as const).map(([nom, jour]) => (
                  <button key={nom} type="button" onClick={() => set('report_date', jour)} aria-pressed={f.report_date === jour}
                    className={`chip-filter ${f.report_date === jour ? 'chip-filter-on' : ''}`}>{nom}</button>
                ))}
                {f.report_date && <span className="text-xs capitalize text-slate-500">{fullDate(f.report_date)}</span>}
              </div>
            </div>
          </div>
          {fondReady && (
            <div className="mt-4">
              <div className="grid grid-cols-2 gap-3 sm:max-w-md">
                <div><label className="label" htmlFor="prix-super">Prix Super (FC/L)</label><input id="prix-super" type="number" min={0} className="field !py-2" value={f.price_super} onChange={(e) => { const v = e.target.value; setAndReprice((p) => ({ ...p, price_super: v })); }} /></div>
                <div><label className="label" htmlFor="prix-gasoil">Prix Gasoil (FC/L)</label><input id="prix-gasoil" type="number" min={0} className="field !py-2" value={f.price_gasoil} onChange={(e) => { const v = e.target.value; setAndReprice((p) => ({ ...p, price_gasoil: v })); }} /></div>
              </div>
              <p className="mt-1.5 text-xs text-slate-500">Prix de vente de ce rapport. À corriger seulement si le prix était différent à cette date.</p>
            </div>
          )}
          {duplicateCount > 0 && (
            <div className="mt-3 flex items-center gap-2 rounded-xl bg-fuel-500/10 px-3 py-2 text-sm text-fuel-300 ring-1 ring-fuel-400/30">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              Ce pompiste a déjà {duplicateCount === 1 ? 'un rapport' : `${duplicateCount} rapports`} enregistré{duplicateCount > 1 ? 's' : ''} à cette date — vérifiez qu'il ne s'agit pas d'une double saisie (plusieurs shifts le même jour sont possibles).
            </div>
          )}
        </Card>

        {/* 4 pompes */}
        <div className="grid gap-4 sm:grid-cols-2">
          {pumps.map((pump) => {
            const reading = c.pumps.find((x) => x.pump_id === pump.id)!;
            const isGas = pump.fuel === 'gasoil';
            const open = f.pumps[pump.id]?.open ?? '';
            const close = f.pumps[pump.id]?.close ?? '';
            const invalid = close !== '' && toNum(close) < toNum(open);
            const cisternName = cisterns.find((cc) => cc.id === pump.cistern_id)?.name ?? pump.cistern_id;
            return (
              <Card key={pump.id}>
                <div className="mb-3 flex items-center gap-3">
                  <div className={`grid h-10 w-10 place-items-center rounded-xl ${isGas ? 'bg-fuel-500/15 text-fuel-400' : 'bg-energy-500/15 text-energy-400'}`}>
                    {isGas ? <Fuel className="h-5 w-5" /> : <Droplets className="h-5 w-5" />}
                  </div>
                  <div>
                    <h3 className="font-bold leading-tight">{pump.label}</h3>
                    <p className="text-xs text-slate-400">{reading.unit_price.toLocaleString('fr-FR')} FC/L · {cisternName}</p>
                  </div>
                  <div className="ml-auto text-right">
                    <p className="text-xs text-slate-500">Litrage</p>
                    <p className="font-bold tabular-nums">{liters(reading.litrage)}</p>
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <label className="label">Ouverture</label>
                    <input type="number" className="field !py-2" placeholder="0" value={open} onChange={(e) => setPump(pump.id, 'open', e.target.value)} title="Suggéré depuis la dernière fermeture — librement modifiable" />
                  </div>
                  <div>
                    <label className="label">Fermeture</label>
                    <input type="number" className={`field !py-2 ${invalid ? 'border-rose-500/60 ring-1 ring-rose-500/30' : ''}`} placeholder="0" value={close} onChange={(e) => setPump(pump.id, 'close', e.target.value)} />
                    {invalid && <p className="mt-1 text-xs text-rose-400">Ne peut pas être &lt; {toNum(open).toLocaleString('fr-FR')}.</p>}
                  </div>
                </div>
                <div className="mt-2">
                  <label className="label flex items-center gap-1"><Undo2 className="h-3 w-3" /> Retour citerne (RC)</label>
                  <input type="number" min={0} className="field !py-2" placeholder="0 L" value={f.pumps[pump.id]?.rc ?? ''} onChange={(e) => setPump(pump.id, 'rc', e.target.value)} title="Litres sortis à la pompe mais renvoyés dans la citerne (client s'est désisté) — déduits de la vente, rajoutés au stock" />
                  <p className="mt-1 text-[11px] text-slate-500">Carburant sorti puis remis en citerne</p>
                </div>
                {hints.pumps[pump.id]?.map((h) => (
                  <p key={h} className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200 ring-1 ring-amber-400/25"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{h}</span></p>
                ))}
                <div className="mt-2 flex items-center justify-between rounded-lg bg-white/[0.03] px-3 py-1.5 text-sm ring-1 ring-white/10">
                  <span className="text-slate-400">Montant {reading.rc_liters > 0 && <span className="text-sky-400">(net RC −{liters(reading.rc_liters)})</span>}</span>
                  <span className="font-semibold tabular-nums text-energy-300">{fc(reading.montant)}</span>
                </div>
              </Card>
            );
          })}
        </div>

        {/* Dépenses catégorisées */}
        <Card>
          <SectionTitle icon={<Banknote className="h-5 w-5" />} title="Dépenses" subtitle="Catégorie obligatoire" right={<button onClick={addExpense} className="btn-ghost !py-1.5 !px-3"><Plus className="h-4 w-4" /> Ajouter</button>} />
          {f.expenses.length === 0 && <p className="text-sm text-slate-500">Aucune dépense.</p>}
          <div className="space-y-2">
            {f.expenses.map((e) => (
              <div key={e.id} className="grid grid-cols-2 items-center gap-2 rounded-2xl bg-white/[0.03] p-2.5 ring-1 ring-white/5 sm:flex sm:flex-wrap sm:bg-transparent sm:p-0 sm:ring-0">
                <select className="field col-span-2 sm:w-36" value={e.category_id ?? ''} onChange={(ev) => updateExpense(e.id, { category_id: ev.target.value || null })}>
                  <option value="">Catégorie…</option>
                  {expenseCategories.map((cat) => <option key={cat.id} value={cat.id}>{cat.name}</option>)}
                </select>
                <input className="field col-span-2 min-w-[7rem] sm:flex-1" placeholder="Description" value={e.description} onChange={(ev) => updateExpense(e.id, { description: ev.target.value })} />
                <input className="field sm:w-24" type="number" placeholder="FC" title="Part en FC" value={e.amount || ''} onChange={(ev) => updateExpense(e.id, { amount: toNum(ev.target.value) })} />
                <input className="field sm:w-24" type="number" placeholder="USD" title="Part en USD" value={e.amount_usd || ''} onChange={(ev) => updateExpense(e.id, { amount_usd: toNum(ev.target.value) })} />
                <span className="text-sm font-semibold tabular-nums text-energy-300 whitespace-nowrap sm:text-xs">= {fc((e.amount || 0) + (e.amount_usd || 0) * toNum(f.taux_journalier))}</span>
                <button onClick={() => removeExpense(e.id)} className="btn-ghost justify-self-end !px-2.5 text-rose-400" aria-label="Retirer la dépense"><Trash2 className="h-4 w-4" /></button>
              </div>
            ))}
          </div>
          <div className="mt-3 flex justify-between border-t border-white/10 pt-3 text-sm">
            <span className="text-slate-400">Total dépenses</span><span className="font-bold tabular-nums">{fc(c.total_depenses)}</span>
          </div>
        </Card>

        {/* Créances clients (Dette) */}
        <Card>
          <SectionTitle icon={<HandCoins className="h-5 w-5" />} title="Créances clients (Dette)" subtitle="Carburant donné à crédit — suivi ensuite dans l'onglet Dettes" right={<button onClick={addDebt} className="btn-ghost !py-1.5 !px-3"><Plus className="h-4 w-4" /> Ajouter</button>} />
          {f.debts.length === 0 && <p className="text-sm text-slate-500">Aucune créance.</p>}
          <div className="space-y-2">
            {f.debts.map((d) => (
              <div key={d.id} className="grid grid-cols-2 items-center gap-2 rounded-2xl bg-white/[0.03] p-2.5 ring-1 ring-white/5 sm:flex sm:flex-wrap sm:bg-transparent sm:p-0 sm:ring-0">
                <input className="field col-span-2 min-w-[8rem] sm:flex-1" placeholder="Nom du client" value={d.client_name} onChange={(ev) => updateDebt(d.id, { client_name: ev.target.value })} />
                <input className="field col-span-2 sm:w-32" placeholder="Téléphone" value={d.phone} onChange={(ev) => updateDebt(d.id, { phone: ev.target.value })} />
                <select className="field sm:w-28" value={d.fuel} onChange={(ev) => updateDebt(d.id, { fuel: ev.target.value as FuelType })}>
                  <option value="gasoil">Gasoil</option><option value="super">Super</option>
                </select>
                <input className="field sm:w-24" type="number" placeholder="Litres" value={d.liters || ''} onChange={(ev) => updateDebt(d.id, { liters: toNum(ev.target.value) })} />
                <select className="field sm:w-24" value={d.currency} onChange={(ev) => updateDebt(d.id, { currency: ev.target.value as Currency })}>
                  <option value="FC">FC</option><option value="USD">USD</option>
                </select>
                <input className="field sm:w-28" type="number" placeholder="Montant" value={d.total_amount || ''} onChange={(ev) => updateDebt(d.id, { total_amount: toNum(ev.target.value) })} />
                <button onClick={() => removeDebt(d.id)} className="btn-ghost col-span-2 justify-self-end !px-2.5 text-rose-400 sm:col-span-1" aria-label="Retirer la créance"><Trash2 className="h-4 w-4" /></button>
              </div>
            ))}
          </div>
          <div className="mt-3 flex justify-between border-t border-white/10 pt-3 text-sm">
            <span className="text-slate-400">Total créances (déduit de « à remettre »)</span><span className="font-bold tabular-nums text-sky-400">{fc(c.total_dettes)}</span>
          </div>
        </Card>

        {/* Manquant */}
        <Card className="border-rose-500/30">
          <SectionTitle icon={<AlertTriangle className="h-5 w-5" />} title="Manquant" subtitle="Montant non justifié (impacte la RH)" />
          <input type="number" className="field border-rose-500/50 bg-rose-500/5 text-lg font-bold text-rose-300 focus:border-rose-400" placeholder="0 FC" value={f.manquant} onChange={(e) => set('manquant', e.target.value)} />
        </Card>

        {/* Billetage */}
        <Card>
          <SectionTitle icon={<Banknote className="h-5 w-5" />} title="Grille de billetage" subtitle="Comptage physique de la caisse (X)" />
          <div className="grid gap-2 sm:grid-cols-2">
            {BILLETS_FC.map((coupure) => {
              const qty = toNum(f.billetage[String(coupure)] ?? '');
              return (
                <div key={coupure} className="flex items-center gap-3 rounded-xl bg-white/[0.03] px-3 py-2 ring-1 ring-white/10">
                  <span className="w-14 shrink-0 text-sm font-semibold tabular-nums text-slate-300">{coupure.toLocaleString('fr-FR')}</span>
                  <span className="text-slate-500">×</span>
                  <input type="number" min={0} className="field !w-20 min-w-14 !py-1.5" placeholder="0" value={f.billetage[String(coupure)] ?? ''} onChange={(e) => set('billetage', { ...f.billetage, [String(coupure)]: e.target.value })} />
                  <span className="ml-auto whitespace-nowrap text-sm font-semibold tabular-nums text-slate-400">{fc(qty * coupure)}</span>
                </div>
              );
            })}
          </div>
          <div className="mt-4 grid gap-3 rounded-xl bg-white/[0.03] p-3 ring-1 ring-white/10 sm:grid-cols-3">
            <div><label className="label flex items-center gap-1"><DollarSign className="h-3 w-3" /> Total USD</label><input type="number" className="field !py-1.5" placeholder="0.00" value={f.total_usd} onChange={(e) => set('total_usd', e.target.value)} /></div>
            <div><label className="label">Taux du jour</label><input type="number" className="field !py-1.5" placeholder="2850" value={f.taux_journalier} onChange={(e) => { const v = e.target.value; setAndReprice((p) => ({ ...p, taux_journalier: v })); }} /></div>
            <div><label className="label">≈ Converti</label><div className="field !py-1.5 tabular-nums text-energy-300">{fc(c.total_usd_fc)}</div></div>
          </div>
        </Card>
      </div>

      {/* ===================== RÉSULTATS ===================== */}
      <div className="space-y-5">
        <div className="sticky top-20 space-y-5">
          <Card>
            <SectionTitle icon={<GaugeCircle className="h-5 w-5" />} title="Caisse en direct" />
            <dl className="space-y-2 text-sm">
              <Line label="Total Super (P2-P4)" value={fc(c.essence_montant)} sub={liters(c.essence_litrage)} />
              <Line label="Total Gasoil (P1)" value={fc(c.gasoil_montant)} sub={liters(c.gasoil_litrage)} />
              <Line label="− Dépenses" value={fc(c.total_depenses)} />
              <Line label="− Dettes (crédit clients)" value={fc(c.total_dettes)} />
              <Line label="− Manquant" value={fc(draft.manquant)} danger />
              <div className="my-2 border-t border-white/10" />
              <div className="flex flex-wrap items-end justify-between gap-x-2">
                <span className="text-slate-300">TOTAL À REMETTRE <span className="text-xs text-slate-500">(Y)</span></span>
                <span className="whitespace-nowrap text-2xl font-black tabular-nums text-energy-400">{fc(c.total_a_remettre)}</span>
              </div>
              <div className="mt-1 flex items-center justify-between rounded-lg bg-energy-500/10 px-3 py-1.5">
                <span className="text-xs text-energy-300">Bénéfice généré (marge)</span>
                <span className="font-bold tabular-nums text-energy-300">{fc(c.benefice)}</span>
              </div>
            </dl>
          </Card>

          <Card className={touched ? (isDeficit ? 'ring-1 ring-rose-500/50' : isSurplus ? 'ring-1 ring-fuel-400/50' : 'ring-1 ring-energy-400/50') : ''}>
            <div className="space-y-2 text-sm">
              <Line label="Billetage physique (X)" value={fc(c.total_encaisse)} />
              <Line label="À remettre (Y)" value={fc(c.total_a_remettre)} />
              <div className="my-1 border-t border-white/10" />
              <div className="flex items-center justify-between"><span className="text-slate-400">Écart (X − Y)</span><span className={`font-bold tabular-nums ${isDeficit ? 'text-rose-400' : isSurplus ? 'text-fuel-400' : 'text-energy-400'}`}>{fc(c.ecart)}</span></div>
              <div className={`mt-2 flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-semibold ${isDeficit ? 'bg-rose-500/15 text-rose-300' : isSurplus ? 'bg-fuel-500/15 text-fuel-300' : 'bg-energy-500/15 text-energy-300'}`}>
                {isDeficit ? <AlertTriangle className="h-4 w-4" /> : isSurplus ? <DollarSign className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
                {isDeficit ? `Déficit de caisse — il manque ${fc(Math.abs(shortfall))}` : isSurplus ? `Surplus de caisse — +${fc(c.ecart)} (reste en caisse)` : 'Caisse équilibrée (X = Y)'}
              </div>
            </div>
          </Card>

          <Card>
            <SectionTitle icon={<StarIcon className="h-5 w-5" />} title="Évaluation du pompiste" subtitle="Note 100 % à la discrétion de l'admin" />
            <div><label className="label">Note (1 à 5 étoiles)</label><StarRating value={stars ?? 0} onChange={setStars} /></div>
            <div className="mt-3"><label className="label flex items-center gap-1"><MessageSquare className="h-3 w-3" /> Suggestions / remarques</label><textarea className="field h-20 resize-none" placeholder="Conseils et remarques au pompiste…" value={f.admin_comment} onChange={(e) => set('admin_comment', e.target.value)} /></div>
          </Card>

          {errors.length > 0 && (
            <div className="rounded-xl bg-rose-500/10 p-3 text-sm text-rose-300">
              <p className="mb-1 font-semibold">À corriger :</p>
              <ul className="list-inside list-disc space-y-0.5">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
            </div>
          )}

          {hints.general.length > 0 && (
            <div className="rounded-xl bg-amber-500/10 p-3 text-sm text-amber-200 ring-1 ring-amber-400/25">
              <p className="mb-1 flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-4 w-4" /> À vérifier avant d'enregistrer</p>
              <ul className="list-inside list-disc space-y-0.5">{hints.general.map((h) => <li key={h}>{h}</li>)}</ul>
            </div>
          )}

          <motion.button whileTap={{ scale: canSave ? 0.97 : 1 }} onClick={submit} disabled={!canSave || busy || done}
            className={`btn w-full !py-3 text-base font-bold ${canSave ? 'bg-energy-500 text-night-950 hover:bg-energy-400 shadow-glow' : 'cursor-not-allowed bg-white/5 text-slate-500'}`}>
            {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : done ? <CheckCircle2 className="h-5 w-5" /> : <Save className="h-5 w-5" />}
            {done ? 'Rapport enregistré !' : 'ENREGISTRER LE RAPPORT'}
          </motion.button>
        </div>
      </div>

      <FloatingAlert show={touched && isDeficit} kind="error">⚠ Déficit de caisse — il manque {fc(Math.abs(shortfall))} (décision requise à la validation)</FloatingAlert>
      <FloatingAlert show={done} kind="success">✓ Rapport enregistré — à clôturer dans « Clôture journalière » pour l'intégrer au capital</FloatingAlert>

      {/* POP-UP DE DÉCISION : déficit de caisse (X < Y) — choix obligatoire */}
      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-night-950/80 backdrop-blur-sm sm:items-center sm:p-4" onClick={() => setConfirmOpen(false)}>
          <motion.div initial={{ scale: 0.94, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} onClick={(e) => e.stopPropagation()}
            className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-rose-500/40 bg-night-900 p-5 pb-[calc(1.25rem+var(--safe-bottom))] shadow-2xl ring-1 ring-rose-500/20 sm:rounded-2xl sm:p-6">
            <div className="mb-3 flex items-center gap-3">
              <div className="grid h-11 w-11 place-items-center rounded-xl bg-rose-500/15 text-rose-400"><AlertTriangle className="h-6 w-6" /></div>
              <h3 className="text-lg font-black text-rose-200">Déficit de caisse détecté</h3>
            </div>
            <p className="text-sm leading-relaxed text-slate-300">
              Il manque <span className="font-bold tabular-nums text-rose-300">{fc(Math.abs(shortfall))}</span> dans la caisse physique (X)
              par rapport au total à remettre (Y). Choisissez le traitement de cet écart :
            </p>
            <div className="mt-4 space-y-3">
              <button onClick={() => decide('tolere')} disabled={busy}
                className="group w-full rounded-xl border border-energy-500/30 bg-energy-500/[0.07] p-4 text-left transition hover:bg-energy-500/15">
                <div className="flex items-center gap-2 font-bold text-energy-300"><ShieldCheck className="h-5 w-5" /> 🟢 Tolérer l'écart</div>
                <p className="mt-1 text-xs text-slate-400">Erreur excusable. L'écart est consigné comme <span className="font-semibold text-slate-300">perte sèche d'exploitation</span> — le pompiste n'est <span className="font-semibold">pas</span> pénalisé (manquant et salaire inchangés, note 10/10).</p>
              </button>
              <button onClick={() => decide('debit_salaire')} disabled={busy}
                className="group w-full rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-4 text-left transition hover:bg-rose-500/15">
                <div className="flex items-center gap-2 font-bold text-rose-300"><UserMinus className="h-5 w-5" /> 🔴 Déduire sur le salaire</div>
                <p className="mt-1 text-xs text-slate-400">L'écart devient un <span className="font-semibold text-slate-300">manquant officiel</span> : ajouté au cumul du mois et déduit du salaire net. Manquant total du rapport : <span className="font-bold tabular-nums text-rose-300">{fc(draft.manquant + shortfall)}</span>.</p>
              </button>
            </div>
            <div className="mt-5 flex">
              <button onClick={() => setConfirmOpen(false)} className="btn ml-auto bg-white/5 text-slate-200 hover:bg-white/10">Annuler</button>
            </div>
          </motion.div>
        </div>
      )}
    </div>
  );
}

function Line({ label, value, sub, danger }: { label: string; value: string; sub?: string; danger?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-slate-400">{label}{sub && <span className="ml-2 text-xs text-slate-500">{sub}</span>}</span>
      <span className={`whitespace-nowrap font-semibold tabular-nums ${danger ? 'text-rose-400' : ''}`}>{value}</span>
    </div>
  );
}

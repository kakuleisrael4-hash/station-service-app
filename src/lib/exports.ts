// =====================================================================
//  Centre de téléchargement : catalogue des registres (une définition par
//  registre, partagée par le PDF et l'Excel) et archive ZIP complète.
// =====================================================================
import { getDb, type StationData } from './db';
import type { Attachment } from '@/types';
import { FUEL_LABEL, STAFF_OP } from '@/constants';
import { debtOrigin, debtPaid, debtRemaining, orderCashOut, supplierStats } from './selectors';
import { currentPeriod, monthLabel } from './format';
import { exportClosingPDF, exportPayslipPDF, exportReportPDF, exportTablePDF, type PdfFile } from './pdf';
import { buildXlsx, type Sheet } from './xlsx';

export interface Period { from: string; to: string } // « YYYY-MM-DD », vide = sans borne

type Kind = 'text' | 'date' | 'fc' | 'usd' | 'l' | 'num';
type Value = string | number | null | undefined;
/** [en-tête, type, poids de largeur dans le PDF] */
type Col = [string, Kind, number];
interface Def<T> {
  id: string; label: string; group: string;
  hideEmpty?: boolean; // registre absent de la liste quand il est vide
  cols: Col[];
  items: (d: StationData) => T[];
  /** Date servant au filtre de période ; absent = fiche de référence, toujours complète. */
  date?: (x: T) => string;
  row: (x: T, d: StationData) => Value[];
}
export interface Dataset { id: string; label: string; group: string; dated: boolean; cols: Col[]; rows: Value[][] }

/** Jour local « YYYY-MM-DD » d'une date simple ou d'un horodatage. */
function day(iso: string | null | undefined): string {
  if (!iso) return '';
  if (iso.length <= 10) return iso;
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const inPeriod = (iso: string, p: Period) => { const d = day(iso); return (!p.from || d >= p.from) && (!p.to || d <= p.to); };

const pomp = (d: StationData, id: string | null | undefined) => d.pompistes.find((p) => p.id === id)?.display_name ?? 'Employé supprimé';
const cit = (d: StationData, id: string) => d.cisterns.find((c) => c.id === id)?.name ?? id;
const DECISION = { aucun: '', tolere: 'Toléré', debit_salaire: 'Déduit du salaire' } as const;
const ORDER: Record<string, string> = { en_cours: 'En cours', partielle: 'Partielle', livre: 'Livrée' };
const SOURCE: Record<string, string> = { livraison: 'Livraison', rapport: 'Vente', ajustement: 'Ajustement' };

const def = <T,>(x: Def<T>) => x as Def<any>;
const DEFS: Def<any>[] = [
  def({
    id: 'rapports', label: 'Rapports des pompistes', group: 'Opérations',
    cols: [['Date', 'date', 9], ['Pompiste', 'text', 13], ['Super', 'l', 9], ['Gasoil', 'l', 9], ['Ventes', 'fc', 12], ['Dépenses', 'fc', 11], ['Crédits', 'fc', 11], ['Manquant', 'fc', 11], ['À remettre', 'fc', 12], ['Encaissé', 'fc', 12], ['Écart', 'fc', 10], ['Décision', 'text', 10], ['Étoiles', 'num', 6], ['Statut', 'text', 8]],
    items: (d) => d.reports, date: (r) => r.report_date,
    row: (r, d) => [day(r.report_date), pomp(d, r.pompiste_id), r.essence_litrage, r.gasoil_litrage, r.essence_montant + r.gasoil_montant, r.total_depenses, r.total_dettes, r.manquant, r.total_a_remettre, r.total_encaisse, r.montant_ecart, DECISION[r.decision_imputation] ?? '', r.final_stars, r.closed ? 'Clôturé' : 'En cours'],
  }),
  def({
    id: 'index', label: 'Index des pompes', group: 'Opérations',
    cols: [['Date', 'date', 10], ['Pompiste', 'text', 16], ['Pompe', 'text', 16], ['Carburant', 'text', 10], ['Ouverture', 'num', 12], ['Fermeture', 'num', 12], ['Retour citerne', 'l', 11], ['Vendu', 'l', 11], ['Prix/L', 'fc', 11], ['Montant', 'fc', 14]],
    items: (d) => d.reports.flatMap((r) => r.pump_readings.map((p) => ({ r, p }))), date: ({ r }) => r.report_date,
    row: ({ r, p }, d) => [day(r.report_date), pomp(d, r.pompiste_id), d.pumps.find((x) => x.id === p.pump_id)?.label ?? p.pump_id, FUEL_LABEL[p.fuel], p.index_open, p.index_close, p.rc_liters, p.litrage, p.unit_price, p.montant],
  }),
  def({
    id: 'clotures', label: 'Clôtures journalières', group: 'Opérations',
    cols: [['Journée', 'date', 12], ['Saisie le', 'date', 12], ['Rapports', 'num', 9], ['Super', 'l', 13], ['Gasoil', 'l', 13], ['Volume total', 'l', 13], ['Encaissé', 'fc', 18], ['Bénéfice', 'fc', 18]],
    items: (d) => d.dailyClosings, date: (c) => c.date,
    row: (c) => [c.date, day(c.closed_at), c.report_count, c.total_super_l, c.total_gasoil_l, c.total_volume_l, c.total_encaisse, c.total_benefice],
  }),
  def({
    id: 'citernes', label: 'Niveau des citernes', group: 'Opérations',
    cols: [['Citerne', 'text', 20], ['Carburant', 'text', 12], ['Niveau actuel', 'l', 14], ['Fond de cuve', 'l', 14], ['Capacité', 'l', 14], ['Prix de vente', 'fc', 14]],
    items: (d) => d.cisterns, row: (c) => [c.name, FUEL_LABEL[c.fuel], c.current_l, c.fond_l, c.capacity_l, c.sale_price_fc],
  }),
  def({
    id: 'mouvements', label: 'Mouvements de carburant', group: 'Opérations',
    cols: [['Date', 'date', 10], ['Citerne', 'text', 18], ['Sens', 'text', 10], ['Volume', 'l', 14], ['Origine', 'text', 12], ['Libellé', 'text', 36]],
    items: (d) => d.fuelMovements, date: (m) => m.created_at,
    row: (m, d) => [day(m.created_at), cit(d, m.cistern_id), m.kind === 'entree' ? 'Entrée' : 'Sortie', m.volume_l, SOURCE[m.source] ?? m.source, m.label],
  }),
  def({
    id: 'jauges', label: 'Relevés de jauge', group: 'Opérations',
    cols: [['Date', 'date', 10], ['Citerne', 'text', 18], ['Théorique', 'l', 14], ['Physique', 'l', 14], ['Écart', 'l', 12], ['Note', 'text', 32]],
    items: (d) => d.stockLogs, date: (l) => l.created_at,
    row: (l, d) => [day(l.created_at), cit(d, l.cistern_id), l.theoretical_l, l.physical_l, l.ecart, l.note],
  }),
  def({
    id: 'depenses', label: 'Dépenses', group: 'Finances',
    cols: [['Date', 'date', 10], ['Origine', 'text', 12], ['Catégorie', 'text', 18], ['Motif', 'text', 38], ['Part FC', 'fc', 14], ['Part USD', 'usd', 12], ['Total FC', 'fc', 14]],
    items: (d) => d.expenses, date: (e) => e.date,
    row: (e, d) => [day(e.date), e.report_id ? 'Rapport' : 'Hors rapport', d.expenseCategories.find((c) => c.id === e.category_id)?.name ?? 'Sans catégorie', e.description, e.amount, e.amount_usd, e.amount_fc],
  }),
  def({
    id: 'apports', label: 'Apports de fonds', group: 'Finances',
    cols: [['Date', 'date', 12], ['Motif', 'text', 50], ['FC', 'fc', 18], ['USD', 'usd', 16]],
    items: (d) => d.cashEntries, date: (c) => c.date,
    row: (c) => [day(c.date), c.motif, c.currency === 'FC' ? c.amount : null, c.currency === 'USD' ? c.amount : null],
  }),
  def({
    id: 'change', label: 'Bureau de change', group: 'Finances',
    cols: [['Date', 'date', 12], ['Sens', 'text', 14], ['USD', 'usd', 15], ['FC', 'fc', 18], ['Taux', 'num', 12], ['Motif', 'text', 34]],
    items: (d) => d.currencyExchanges, date: (e) => e.date,
    row: (e) => { const out = e.direction === 'usd_to_fc'; return [day(e.date), out ? 'USD vers FC' : 'FC vers USD', out ? e.amount : e.amount_to, out ? e.amount_to : e.amount, e.rate, e.motif]; },
  }),
  def({
    id: 'dettes', label: 'Dettes', group: 'Finances',
    cols: [['Date', 'date', 10], ['Nom', 'text', 20], ['Téléphone', 'text', 14], ['Origine', 'text', 15], ['Motif', 'text', 18], ['Litres', 'l', 10], ['Devise', 'text', 7], ['Total', 'num', 13], ['Payé', 'num', 13], ['Reste', 'num', 13], ['Statut', 'text', 11]],
    items: (d) => d.debts, date: (x) => x.date,
    row: (x, d) => [day(x.date), x.client_name, x.phone, debtOrigin(x), x.motif, x.nature === 'caisse' ? null : x.liters, x.currency, x.total_amount, debtPaid(x, d.debtPayments), debtRemaining(x, d.debtPayments), x.status === 'soldee' ? 'Soldée' : 'En attente'],
  }),
  def({
    id: 'remboursements', label: 'Remboursements de dettes', group: 'Finances',
    cols: [['Date', 'date', 12], ['Client', 'text', 34], ['FC', 'fc', 18], ['USD', 'usd', 16]],
    items: (d) => d.debtPayments, date: (p) => p.date,
    row: (p, d) => [day(p.date), d.debts.find((x) => x.id === p.debt_id)?.client_name ?? '', p.currency === 'FC' ? p.amount : null, p.currency === 'USD' ? p.amount : null],
  }),
  def({
    id: 'commandes', label: 'Commandes fournisseurs', group: 'Finances',
    cols: [['Date', 'date', 10], ['Fournisseur', 'text', 22], ['Carburant', 'text', 10], ['Citerne', 'text', 16], ['Commandé', 'l', 12], ['Livré', 'l', 12], ['Prix', 'fc', 15], ['Payé', 'fc', 14], ['Statut', 'text', 10], ['Livré le', 'date', 10]],
    items: (d) => d.supplierOrders, date: (o) => o.order_date,
    row: (o, d) => [day(o.order_date), o.supplier_name, FUEL_LABEL[o.fuel], cit(d, o.cistern_id), o.volume_l, o.delivered_volume_l ?? (o.status === 'livre' ? o.volume_l : null), o.purchase_price, orderCashOut(o), ORDER[o.status] ?? o.status, day(o.delivered_at)],
  }),
  def({
    id: 'fournisseurs', label: 'Répertoire des fournisseurs', group: 'Finances',
    cols: [['Nom', 'text', 22], ['Téléphone', 'text', 14], ['Adresse', 'text', 20], ['Note', 'text', 10], ['Commandes', 'num', 11], ['Livré', 'l', 12], ['Payé', 'fc', 16], ['Remarque', 'text', 24]],
    items: (d) => d.suppliers,
    row: (s, d) => { const t = supplierStats(s, d.supplierOrders); return [s.name, s.phone, s.address, s.rating ? `${s.rating} / 5` : 'Non noté', t.count, t.delivered, t.paid, s.note]; },
  }),
  def({
    id: 'capital', label: 'Évolution du capital', group: 'Finances',
    cols: [['Date', 'date', 12], ['Caisse', 'fc', 20], ['Valeur du stock', 'fc', 20], ['Commandes', 'fc', 20], ['Capital', 'fc', 20]],
    items: (d) => d.capitalHistory, date: (c) => c.date,
    row: (c) => [day(c.date), c.caisse, c.stock_value, c.orders_value, c.capital],
  }),
  def({
    id: 'personnel', label: 'Fiches du personnel', group: 'Personnel',
    cols: [['Nom', 'text', 22], ['Poste', 'text', 16], ['Téléphone', 'text', 15], ['Salaire FC', 'fc', 14], ['Salaire USD', 'usd', 13], ['Manquants', 'fc', 13], ['Avances FC', 'fc', 13], ['Avances USD', 'usd', 13], ['Statut', 'text', 10]],
    items: (d) => d.pompistes, row: (p) => [p.display_name, p.poste, p.phone, p.base_salary, p.base_salary_usd, p.cumul_manquants_mois, p.cumul_avances_fc, p.cumul_avances_usd, p.active ? 'Actif' : 'Parti'],
  }),
  def({
    // Administrateur seul : la base ne donne ces lignes à personne d'autre.
    id: 'identites', label: 'Informations du personnel', group: 'Personnel', hideEmpty: true,
    cols: [['Nom', 'text', 18], ['Naissance', 'date', 11], ['Lieu', 'text', 13], ['Sexe', 'text', 6], ['État civil', 'text', 11], ['Pièce', 'text', 14], ['Numéro', 'text', 14], ['Embauche', 'date', 11], ['Adresse', 'text', 20], ['Urgence', 'text', 22]],
    items: (d) => d.staffDetails,
    row: (x, d) => [d.pompistes.find((p) => p.id === x.staff_id)?.display_name ?? '', day(x.birth_date), x.birth_place, x.sex, x.marital_status, x.id_type, x.id_number, day(x.hire_date), x.address, [x.emergency_name, x.emergency_phone].filter(Boolean).join(' · ')],
  }),
  def({
    id: 'operations-personnel', label: 'Avances et manquants du personnel', group: 'Personnel',
    cols: [['Date', 'date', 11], ['Employé', 'text', 20], ['Opération', 'text', 22], ['FC', 'fc', 14], ['USD', 'usd', 12], ['Caisse', 'text', 9], ['État', 'text', 11], ['Motif', 'text', 26]],
    items: (d) => d.staffOperations, date: (o) => o.date,
    row: (o) => [day(o.date), o.staff_name, STAFF_OP[o.kind].label, o.currency === 'FC' ? o.amount : null, o.currency === 'USD' ? o.amount : null, o.status !== 'accordee' || !o.caisse ? 'Aucun' : o.caisse < 0 ? 'Sortie' : 'Entrée', o.status === 'accordee' ? 'Fait' : o.status === 'refusee' ? 'Refusée' : 'En attente', o.motif],
  }),
  def({
    id: 'paies', label: 'Salaires versés', group: 'Personnel',
    cols: [['Payé le', 'date', 11], ['Employé', 'text', 20], ['Mois concerné', 'text', 15], ['Temps', 'num', 8], ['Unité', 'text', 8], ['Montant FC', 'fc', 14], ['Montant USD', 'usd', 13], ['Avance retenue FC', 'fc', 14], ['Avance retenue USD', 'usd', 13], ['Manquant reporté', 'fc', 14], ['Avance reportée FC', 'fc', 14], ['Avance reportée USD', 'usd', 13]],
    items: (d) => d.salaryPayments, date: (p) => p.date_paiement,
    row: (p, d) => [day(p.date_paiement), pomp(d, p.pompiste_id), monthLabel(p.mois_concerne), p.temps_travail, p.temps_unite, p.montant_paye_fc, p.montant_paye_usd, p.avance_retenue_fc, p.avance_retenue_usd, p.manquant_reporte_fc, p.avance_reportee_fc, p.avance_reportee_usd],
  }),
  def({
    id: 'augmentations', label: 'Modifications de salaire', group: 'Personnel',
    cols: [['Date', 'date', 12], ['Employé', 'text', 24], ['Ancien FC', 'fc', 16], ['Nouveau FC', 'fc', 16], ['Ancien USD', 'usd', 14], ['Nouveau USD', 'usd', 14]],
    items: (d) => d.salaryHistory, date: (h) => h.changed_at,
    row: (h, d) => [day(h.changed_at), pomp(d, h.pompiste_id), h.old_salary, h.new_salary, h.old_salary_usd, h.new_salary_usd],
  }),
  def({
    id: 'communiques', label: 'Communiqués', group: 'Personnel',
    cols: [['Date', 'date', 10], ['Titre', 'text', 24], ['Message', 'text', 54], ['Pièces jointes', 'text', 24]],
    items: (d) => d.announcements, date: (a) => a.created_at,
    row: (a) => [day(a.created_at), a.title, a.body, (a.attachments ?? []).map((x) => x.file_name).join(', ')],
  }),
];

export function buildDatasets(data: StationData, period: Period): Dataset[] {
  return DEFS.flatMap((f) => {
    let items = f.items(data);
    if (f.hideEmpty && !items.length) return [];
    if (f.date) {
      const at = f.date;
      items = items.filter((x) => inPeriod(at(x), period)).sort((a, b) => at(b).localeCompare(at(a)));
    }
    return { id: f.id, label: f.label, group: f.group, dated: !!f.date, cols: f.cols, rows: items.map((x) => f.row(x, data)) };
  });
}

// ------------------------------ Formats -------------------------------
const nf = (n: number, min = 0, max = 2) => n.toLocaleString('fr-FR', { minimumFractionDigits: min, maximumFractionDigits: max });
const UNIT: Partial<Record<Kind, string>> = { fc: ' (FC)', usd: ' (USD)', l: ' (L)' };
const header = ([h, k]: Col) => (UNIT[k] && !['FC', 'USD'].some((u) => h.endsWith(u)) ? h + UNIT[k] : h);

function pdfCell(v: Value, k: Kind): string {
  if (v == null || v === '') return '—';
  if (typeof v !== 'number') return k === 'date' ? v.split('-').reverse().join('/') : v;
  return k === 'usd' ? nf(v, 2) : k === 'fc' ? nf(v, 0, 0) : nf(v);
}

const periodLabel = (p: Period) => {
  const f = (s: string) => s.split('-').reverse().join('/');
  return p.from && p.to ? `Du ${f(p.from)} au ${f(p.to)}` : p.from ? `Depuis le ${f(p.from)}` : p.to ? `Jusqu'au ${f(p.to)}` : 'Toute la période';
};
const periodSlug = (p: Period) => (p.from || p.to ? `${p.from || 'debut'}_${p.to || 'ce-jour'}` : 'complet');

export function datasetPDF(ds: Dataset, period: Period, save = true): Promise<PdfFile> {
  return exportTablePDF({
    title: ds.label,
    subtitle: `${ds.dated ? periodLabel(period) : 'Situation actuelle'} · ${ds.rows.length} ligne${ds.rows.length > 1 ? 's' : ''}`,
    fileName: `${ds.id}_${ds.dated ? periodSlug(period) : 'actuel'}.pdf`,
    columns: ds.cols.map((c) => ({ header: header(c), weight: c[2], right: !['text', 'date'].includes(c[1]) })),
    rows: ds.rows.map((r) => r.map((v, i) => pdfCell(v, ds.cols[i][1]))),
  }, { save });
}

const toSheet = (ds: Dataset): Sheet => ({
  name: ds.label,
  columns: ds.cols.map((c) => ({
    header: header(c), width: Math.min(60, Math.max(12, c[2] * 1.4)),
    type: c[1] === 'text' || c[1] === 'date' ? c[1] : c[1] === 'fc' ? 'int' : 'dec',
  })),
  rows: ds.rows.map((r) => r.map((v) => v ?? null)),
});

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function datasetsXlsx(list: Dataset[], period: Period) {
  const name = list.length === 1 ? `${list[0].id}_${list[0].dated ? periodSlug(period) : 'actuel'}.xlsx` : `station_kkc_oil_${periodSlug(period)}.xlsx`;
  return { name, bytes: buildXlsx(list.map(toSheet)) };
}
export function downloadXlsx(list: Dataset[], period: Period) {
  const { name, bytes } = datasetsXlsx(list, period);
  download(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
}

// --------------------------- Archive complète -------------------------
export function attachmentsOf(data: StationData, period: Period): { date: string; file: Attachment }[] {
  return data.announcements.filter((a) => inPeriod(a.created_at, period))
    .flatMap((a) => (a.attachments ?? []).map((file) => ({ date: day(a.created_at), file })));
}

/** Photos et pièces d'identité : seul l'administrateur en reçoit la liste. */
function staffFilesOf(data: StationData) {
  const names = { photo_path: 'photo', id_front_path: 'piece-recto', id_back_path: 'piece-verso', doc_path: 'document' } as const;
  return data.staffDetails.flatMap((d) => (Object.keys(names) as (keyof typeof names)[]).flatMap((slot) => {
    const path = d[slot];
    return path ? [{ path, name: `${pomp(data, d.staff_id)}_${names[slot]}${path.startsWith('data:image/png') || path.endsWith('.png') ? '.png' : '.jpg'}` }] : [];
  }));
}

export interface ZipResult { blob: Blob; name: string; files: number; missing: string[] }

export async function buildArchive(
  data: StationData, period: Period, withAttachments: boolean, onProgress: (done: number, total: number, what: string) => void,
): Promise<ZipResult> {
  const { zip } = await import('fflate');
  const files: Record<string, Uint8Array> = {};
  const missing: string[] = [];
  /** Noms valides sous Windows, sans collision (deux shifts le même jour). */
  const add = (dir: string, name: string, bytes: Uint8Array) => {
    // eslint-disable-next-line no-control-regex
    const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '') || 'fichier';
    const dot = safe.lastIndexOf('.'), base = dot > 0 ? safe.slice(0, dot) : safe, ext = dot > 0 ? safe.slice(dot) : '';
    let path = `${dir}${safe}`;
    for (let i = 2; path in files; i++) path = `${dir}${base}_${i}${ext}`;
    files[path] = bytes;
  };
  const addPdf = async (dir: string, f: PdfFile) => add(dir, f.name, new Uint8Array(await f.blob.arrayBuffer()));

  const sets = buildDatasets(data, period);
  const reports = data.reports.filter((r) => inPeriod(r.report_date, period)).sort((a, b) => a.report_date.localeCompare(b.report_date));
  const closings = data.dailyClosings.filter((c) => inPeriod(c.date, period));
  const staff = data.pompistes.filter((p) => p.active);
  const staffFiles = withAttachments ? staffFilesOf(data) : [];
  const urls = staffFiles.length ? await getDb().staffFileUrls(staffFiles.map((f) => f.path)) : {};
  const media = [
    ...(withAttachments ? attachmentsOf(data, period) : []).map(({ date, file }) => ({ dir: 'Pieces jointes/', name: `${date}_${file.file_name}`, url: file.file_url })),
    ...staffFiles.map((f) => ({ dir: 'Personnel/', name: f.name, url: urls[f.path] })),
  ];
  const total = 1 + sets.length + reports.length + closings.length + staff.length + media.length;
  let done = 0;
  const step = async (what: string) => {
    onProgress(++done, total, what);
    if (done % 5 === 0) await new Promise((r) => setTimeout(r)); // laisse l'interface se rafraîchir
  };
  const nameOf = (id: string | null) => pomp(data, id);

  const x = datasetsXlsx(sets, period);
  add('', x.name, x.bytes); await step('Classeur Excel');
  for (const ds of sets) { await addPdf('Registres PDF/', await datasetPDF(ds, period, false)); await step(ds.label); }
  for (const r of reports) { await addPdf(`Rapports/${r.report_date.slice(0, 7)}/`, await exportReportPDF(r, nameOf(r.pompiste_id), { save: false })); await step('Rapports'); }
  for (const c of closings) {
    await addPdf('Clotures/', await exportClosingPDF(c, data.reports.filter((r) => c.report_ids.includes(r.id)), nameOf, { save: false }));
    await step('Clôtures');
  }
  for (const p of staff) { await addPdf('Fiches de paie/', await exportPayslipPDF(p, currentPeriod(), data.settings.taux_journalier, { save: false })); await step('Fiches de paie'); }
  for (const { dir, name, url } of media) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      add(dir, name, new Uint8Array(await res.arrayBuffer()));
    } catch { missing.push(name); }
    await step('Pièces jointes');
  }
  if (missing.length) add('', 'FICHIERS_MANQUANTS.txt', new TextEncoder().encode(`Pièces jointes non récupérées :\r\n${missing.join('\r\n')}\r\n`));

  const bytes = await new Promise<Uint8Array>((ok, ko) => zip(files, { level: 1 }, (e, out) => (e ? ko(e) : ok(out))));
  return { blob: new Blob([bytes as BlobPart], { type: 'application/zip' }), name: `STATION_KKC_OIL_${periodSlug(period)}_${day(new Date().toISOString())}.zip`, files: Object.keys(files).length, missing };
}

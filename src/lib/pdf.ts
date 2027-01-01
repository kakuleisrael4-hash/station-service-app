// =====================================================================
//  Export PDF HAUTE FIDÉLITÉ (jsPDF + autotable, chargés à la demande).
//  Génération VECTORIELLE programmatique (jamais de capture DOM) : aucun
//  élément interactif (boutons, filtres, menus) ne peut fuiter dans le
//  document — seule la donnée pure est composée.
//  Garanties de rendu :
//   • En-tête professionnel (station, titre, date) et pied de page
//     (« Page X sur Y » + « Généré le … ») répétés sur CHAQUE page.
//   • Anti-coupure : rowPageBreak 'avoid' — aucune ligne de tableau
//     scindée entre deux pages.
//   • Largeurs de colonnes FIXES calculées pour la page (A4 portrait,
//     paysage pour les clôtures) — aucun chevauchement ni débordement.
//   • Formatage strict : « 150 000 FC », « $250.00 », « 4 250 L (SUPER) ».
// =====================================================================
import type { Cistern, DailyClosing, Debt, DebtPayment, Expense, ExpenseCategory, PompisteProfile, Report, SupplierOrder } from '@/types';
import { CONTACT, STATION, FUEL_LABEL, pumpById } from '@/constants';
import { fc, usd, liters, fullDate, todayISO } from './format';
import { debtOrigin, debtPaid, debtRemaining, payrollOf } from './selectors';

const GREEN: [number, number, number] = [16, 185, 129];
const DARK: [number, number, number] = [11, 16, 30];
const MARGIN = 14;
const HEADER_H = 26;

interface DocMeta { title: string; subtitle?: string }

export interface PdfFile { name: string; blob: Blob }
/** `save: false` renvoie le fichier sans déclencher de téléchargement (archive ZIP). */
export interface PdfOpts { save?: boolean }

/** Les polices standard du PDF ne couvrent que WinAnsi : un seul caractère hors
 *  de ce jeu (l'espace fine de toLocaleString('fr-FR'), « − », « ≈ », emoji)
 *  corrompt toute la ligne (« 1/250/000 FC »). */
export function pdfText(s: string): string {
  return s
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f]/g, ' ')
    .replace(/[\u2212\u2010\u2011]/g, '-')
    .replace(/\u2248\s?/g, 'env. ')
    .replace(/\u2605/g, '*')
    .replace(/\t/g, ' ')
    .replace(/[^\n\x20-\x7e\u00a1-\u00ff\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]/gu, '');
}

async function newDoc(orientation: 'p' | 'l' = 'p') {
  const { jsPDF } = await import('jspdf');
  const baseAutoTable = (await import('jspdf-autotable')).default;
  /** En-têtes alignés comme leur colonne (montants à droite). */
  const autoTable: typeof baseAutoTable = (target, o) => baseAutoTable(target, {
    ...o,
    didParseCell: (c) => {
      const halign = o.columnStyles?.[c.column.index]?.halign;
      if (c.section === 'head' && halign) c.cell.styles.halign = halign;
      o.didParseCell?.(c);
    },
  });
  const doc = new jsPDF({ orientation, unit: 'mm', format: 'a4' });
  // Tout passe par ces méthodes (y compris autoTable) : nettoyer ici couvre
  // chaque texte et garde les mesures de largeur cohérentes avec le rendu.
  const d = doc as any;
  const clean = (t: unknown): unknown => (Array.isArray(t) ? t.map(clean) : typeof t === 'string' ? pdfText(t) : t);
  for (const m of ['text', 'splitTextToSize', 'getStringUnitWidth', 'getTextWidth']) {
    const orig = d[m].bind(d);
    d[m] = (t: unknown, ...rest: unknown[]) => orig(clean(t), ...rest);
  }
  return { doc, autoTable };
}

function output(doc: any, name: string, opts?: PdfOpts): PdfFile {
  if (opts?.save !== false) doc.save(name);
  return { name, blob: doc.output('blob') };
}

const dayFR = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

/** Options communes à TOUS les tableaux : marges réservant l'en-tête sur
 *  chaque page + interdiction de couper une ligne entre deux pages. */
function baseTable() {
  return {
    margin: { top: HEADER_H + 6, left: MARGIN, right: MARGIN, bottom: 18 },
    rowPageBreak: 'avoid' as const,
    styles: { overflow: 'linebreak' as const, cellPadding: 1.6 },
  };
}

function drawHeader(doc: any, meta: DocMeta) {
  const w = doc.internal.pageSize.getWidth();
  doc.setFillColor(...DARK);
  doc.rect(0, 0, w, HEADER_H, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(16);
  doc.setFont('helvetica', 'bold');
  doc.text(STATION.name, MARGIN, 13);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  // Une seule ligne, sans toucher le sous-titre de droite.
  const room = w - MARGIN * 2 - (meta.subtitle ? doc.getTextWidth(meta.subtitle) + 6 : 0);
  const contact = [CONTACT.address, CONTACT.phones.split(/[,;]/)[0]].map((x) => x.trim()).filter(Boolean).join(' · ');
  if (contact) doc.text(doc.splitTextToSize(contact, room)[0], MARGIN, 19);
  doc.setTextColor(...GREEN);
  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.text(meta.title, w - MARGIN, 13, { align: 'right' });
  if (meta.subtitle) {
    doc.setTextColor(160, 160, 160);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.text(meta.subtitle, w - MARGIN, 19, { align: 'right' });
  }
  doc.setTextColor(0, 0, 0);
}

/** Repasse sur TOUTES les pages : en-tête fixe + pied de page numéroté. */
function finalize(doc: any, meta: DocMeta) {
  const n = doc.getNumberOfPages();
  const w = doc.internal.pageSize.getWidth();
  const h = doc.internal.pageSize.getHeight();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    drawHeader(doc, meta);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(150);
    doc.text(`Généré le ${new Date().toLocaleString('fr-FR')}`, MARGIN, h - 7);
    doc.text(`Page ${i} sur ${n}`, w - MARGIN, h - 7, { align: 'right' });
  }
}

/** Volume + unité + carburant : « 4 250 L (SUPER) ». */
const vol = (l: number, fuel?: 'super' | 'gasoil') => `${liters(l)}${fuel ? ` (${FUEL_LABEL[fuel].toUpperCase()})` : ''}`;

/** Encadré de synthèse (N valeurs réparties en colonnes égales). Renvoie le Y
 *  suivant, insécable (hauteur fixe, toujours placé sous l'en-tête page 1). */
function summaryBox(doc: any, y: number, items: { label: string; value: string; color?: [number, number, number] }[]): number {
  const w = doc.internal.pageSize.getWidth();
  const boxW = w - MARGIN * 2;
  const h = 22;
  doc.setFillColor(...DARK);
  doc.roundedRect(MARGIN, y, boxW, h, 2, 2, 'F');
  const colW = boxW / items.length;
  items.forEach((it, i) => {
    const cx = MARGIN + colW * i + colW / 2;
    doc.setTextColor(170, 170, 170);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.text(it.label, cx, y + 8, { align: 'center' });
    doc.setTextColor(...(it.color ?? GREEN));
    doc.setFontSize(13);
    doc.setFont('helvetica', 'bold');
    doc.text(it.value, cx, y + 17, { align: 'center' });
  });
  return y + h;
}

// =====================================================================
//  RAPPORT JOURNALIER D'UN POMPISTE (A4 portrait — 182 mm utiles)
// =====================================================================
export async function exportReportPDF(report: Report, pompisteName: string, opts?: PdfOpts): Promise<PdfFile> {
  const meta: DocMeta = { title: 'RAPPORT JOURNALIER', subtitle: fullDate(report.report_date) };
  const { doc, autoTable } = await newDoc('p');

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text(`Pompiste : ${pompisteName}`, MARGIN, HEADER_H + 10);

  // ---- Détail des 4 pompes (34+25+25+20+22+22+34 = 182) : fermeture − ouverture − retour = vendu, × prix = montant ----
  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 16,
    head: [['Pompe', 'Index ouv.', 'Index ferm.', 'Retour', 'Vendu', 'Prix/L', 'Montant']],
    body: report.pump_readings.map((pr) => {
      const p = pumpById(pr.pump_id);
      return [
        p?.label ?? pr.pump_id,
        pr.index_open.toLocaleString('fr-FR'),
        pr.index_close.toLocaleString('fr-FR'),
        pr.rc_liters > 0 ? `− ${liters(pr.rc_liters)}` : '—',
        liters(pr.litrage),
        fc(pr.unit_price),
        fc(pr.montant),
      ];
    }),
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 9 },
    columnStyles: {
      0: { cellWidth: 34 },
      1: { cellWidth: 25, halign: 'right' }, 2: { cellWidth: 25, halign: 'right' },
      3: { cellWidth: 20, halign: 'right' }, 4: { cellWidth: 22, halign: 'right' },
      5: { cellWidth: 22, halign: 'right' }, 6: { cellWidth: 34, halign: 'right' },
    },
  });

  // ---- Dépenses mixtes rattachées (80+34+30+38 = 182) ----
  if (report.expenses && report.expenses.length > 0) {
    autoTable(doc, {
      ...baseTable(),
      startY: (doc as any).lastAutoTable.finalY + 6,
      head: [['Dépense', 'Part FC', 'Part USD', 'Total FC']],
      body: report.expenses.map((e) => [
        e.description || '—',
        (e.amount || 0) > 0 ? fc(e.amount) : '—',
        (e.amount_usd || 0) > 0 ? usd(e.amount_usd) : '—',
        fc(e.amount_fc),
      ]),
      headStyles: { fillColor: DARK, textColor: 255 },
      styles: { ...baseTable().styles, fontSize: 8 },
      columnStyles: {
        0: { cellWidth: 80 },
        1: { cellWidth: 34, halign: 'right' }, 2: { cellWidth: 30, halign: 'right' }, 3: { cellWidth: 38, halign: 'right' },
      },
    });
  }

  // ---- Synthèse financière (bloc insécable) ----
  const rows: [string, string][] = [
    [`Total Super — ${vol(report.essence_litrage, 'super')}`, fc(report.essence_montant)],
    [`Total Gasoil — ${vol(report.gasoil_litrage, 'gasoil')}`, fc(report.gasoil_montant)],
    ['− Dépenses', fc(report.total_depenses)],
    ['− Dettes (crédit clients)', fc(report.total_dettes)],
    ['− Manquant', fc(report.manquant)],
    ['TOTAL À REMETTRE (Y)', fc(report.total_a_remettre)],
    ['Billetage encaissé (X)', fc(report.total_encaisse)],
    ...(Math.abs(report.montant_ecart - report.ecart) >= 1 ? [['Écart constaté au comptage', fc(report.montant_ecart)] as [string, string]] : []),
    [report.decision_imputation === 'debit_salaire' ? 'Écart après retenue sur salaire' : 'Écart (X − Y)', fc(report.ecart)],
    ['Décision écart', report.decision_imputation === 'tolere' ? 'Toléré (perte sèche)' : report.decision_imputation === 'debit_salaire' ? 'Déduit du salaire' : '—'],
    ['Évaluation admin', report.final_stars ? `${report.final_stars} étoile${report.final_stars > 1 ? 's' : ''} sur 5` : 'Non notée'],
  ];
  autoTable(doc, {
    ...baseTable(),
    startY: (doc as any).lastAutoTable.finalY + 6,
    body: rows,
    theme: 'plain',
    pageBreak: 'avoid', // bloc synthèse jamais scindé
    styles: { ...baseTable().styles, fontSize: 10 },
    columnStyles: { 0: { cellWidth: 120, fontStyle: 'bold' }, 1: { cellWidth: 62, halign: 'right' } },
    didParseCell: (d: any) => {
      if (d.row.raw[0] === 'TOTAL À REMETTRE (Y)') { d.cell.styles.textColor = GREEN; d.cell.styles.fontStyle = 'bold'; }
      if (d.row.raw[0] === '− Manquant' && report.manquant > 0) d.cell.styles.textColor = [220, 38, 38];
    },
  });

  if (report.admin_comment) {
    const y = (doc as any).lastAutoTable.finalY + 6;
    doc.setFontSize(9);
    doc.setFont('helvetica', 'italic');
    doc.setTextColor(80);
    doc.text(`Suggestions de l'admin : ${report.admin_comment}`, MARGIN, y, { maxWidth: 182 });
  }

  finalize(doc, meta);
  return output(doc, `rapport_${pompisteName.replace(/\s+/g, '_')}_${report.report_date}.pdf`, opts);
}

// =====================================================================
//  CLÔTURE JOURNALIÈRE (A4 PAYSAGE — 269 mm utiles : 8 colonnes à l'aise)
// =====================================================================
export async function exportClosingPDF(closing: DailyClosing, reports: Report[], nameOf: (id: string | null) => string, opts?: PdfOpts): Promise<PdfFile> {
  const meta: DocMeta = { title: 'CLÔTURE JOURNALIÈRE', subtitle: fullDate(closing.date) };
  const { doc, autoTable } = await newDoc('l');
  const totalDepenses = reports.reduce((s, r) => s + (r.total_depenses || 0), 0);

  // ---- 1er tableau : synthèse consolidée de la journée (insécable) ----
  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 8,
    head: [['Synthèse de la journée', 'Valeur']],
    body: [
      ['Rapports fusionnés', String(closing.report_count)],
      ['Volume vendu Super', vol(closing.total_super_l, 'super')],
      ['Volume vendu Gasoil', vol(closing.total_gasoil_l, 'gasoil')],
      ['Volume total', liters(closing.total_volume_l)],
      ['Total dépenses (rapports)', fc(totalDepenses)],
      ['TOTAL RECETTES ENCAISSÉES', fc(closing.total_encaisse)],
      ['Bénéfice net de la journée', fc(closing.total_benefice)],
    ],
    theme: 'striped',
    pageBreak: 'avoid',
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 10 },
    columnStyles: { 0: { cellWidth: 160, fontStyle: 'bold' }, 1: { cellWidth: 109, halign: 'right' } },
    didParseCell: (d: any) => {
      if (d.section === 'body' && d.row.raw[0] === 'TOTAL RECETTES ENCAISSÉES') { d.cell.styles.textColor = GREEN; d.cell.styles.fontStyle = 'bold'; }
    },
  });

  // ---- 2e tableau : détail des rapports (42+45+28+28+34+34+32+26 = 269) ----
  autoTable(doc, {
    ...baseTable(),
    startY: (doc as any).lastAutoTable.finalY + 8,
    head: [['Date', 'Pompiste', 'Super', 'Gasoil', 'À remettre', 'Encaissé', 'Écart', 'Décision']],
    body: reports.map((r) => [
      fullDate(r.report_date),
      nameOf(r.pompiste_id),
      liters(r.essence_litrage),
      liters(r.gasoil_litrage),
      fc(r.total_a_remettre),
      fc(r.total_encaisse),
      Math.abs(r.montant_ecart ?? 0) < 1 ? '—' : fc(r.montant_ecart),
      r.decision_imputation === 'tolere' ? 'Toléré' : r.decision_imputation === 'debit_salaire' ? 'Salaire' : '—',
    ]),
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 8.5 },
    columnStyles: {
      0: { cellWidth: 42 }, 1: { cellWidth: 45 },
      2: { cellWidth: 28, halign: 'right' }, 3: { cellWidth: 28, halign: 'right' },
      4: { cellWidth: 34, halign: 'right' }, 5: { cellWidth: 34, halign: 'right' },
      6: { cellWidth: 32, halign: 'right' }, 7: { cellWidth: 26 },
    },
    didParseCell: (d: any) => {
      if (d.section === 'body' && d.column.index === 6 && String(d.cell.raw).startsWith('-')) d.cell.styles.textColor = [220, 38, 38];
    },
  });

  finalize(doc, meta);
  return output(doc, `cloture_${closing.date}.pdf`, opts);
}

// =====================================================================
//  FICHE DE PAIE (A4 portrait)
// =====================================================================
export async function exportPayslipPDF(pompiste: PompisteProfile, period: string, taux: number, opts?: PdfOpts): Promise<PdfFile> {
  const meta: DocMeta = { title: 'FICHE DE PAIE', subtitle: `Période ${period}` };
  const { doc, autoTable } = await newDoc('p');
  const b = payrollOf(pompiste, taux);

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text(`Employé : ${pompiste.display_name} (${pompiste.poste})`, MARGIN, HEADER_H + 10);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`${pompiste.phone ? 'Tél : ' + pompiste.phone + '   ·   ' : ''}Taux du jour : ${taux.toLocaleString('fr-FR')} FC/$`, MARGIN, HEADER_H + 16);

  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 22,
    head: [['Élément', 'FC', 'USD']],
    body: [
      ['Salaire de base', fc(b.base_fc), usd(b.base_usd)],
      ['Retenues (manquants)', `− ${fc(b.retenue_fc)}`, b.retenue_usd > 0 ? `− ${usd(b.retenue_usd)}` : '—'],
      ...(b.avance_fc > 0 || b.avance_usd > 0 ? [['Avances déjà reçues', `− ${fc(b.avance_fc)}`, b.avance_usd > 0 ? `− ${usd(b.avance_usd)}` : '—']] : []),
      ['NET À PAYER', fc(b.net_fc), usd(b.net_usd)],
      ['NET CONSOLIDÉ (≈ FC)', fc(b.net_total_fc), ''],
      ...(b.reste_fc > 0 ? [['Manquant reporté au mois suivant', fc(b.reste_fc), '']] : []),
      ...(b.reste_avance_fc > 0 || b.reste_avance_usd > 0 ? [['Avance reportée au mois suivant', fc(b.reste_avance_fc), b.reste_avance_usd > 0 ? usd(b.reste_avance_usd) : '—']] : []),
    ],
    pageBreak: 'avoid',
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 11 },
    columnStyles: { 0: { cellWidth: 90 }, 1: { cellWidth: 50, halign: 'right' }, 2: { cellWidth: 42, halign: 'right' } },
    didParseCell: (d: any) => {
      if (d.section !== 'body') return;
      const label = String(d.row.raw[0]);
      if (/^(Retenues|Avances|Manquant|Avance) /.test(label) && d.column.index > 0) d.cell.styles.textColor = [220, 38, 38];
      if (label.startsWith('NET')) { d.cell.styles.fontStyle = 'bold'; if (d.column.index > 0) d.cell.styles.textColor = GREEN; }
    },
  });

  finalize(doc, meta);
  return output(doc, `fiche_paie_${pompiste.display_name.replace(/\s+/g, '_')}_${period}.pdf`, opts);
}

// =====================================================================
//  REGISTRE DES DETTES (A4 portrait — 34+24+34+26+26+26+12 = 182)
// =====================================================================
export async function exportDebtsPDF(debts: Debt[], payments: DebtPayment[], opts?: PdfOpts): Promise<PdfFile> {
  const meta: DocMeta = { title: 'REGISTRE DES DETTES', subtitle: `${debts.length} dette(s)` };
  const { doc, autoTable } = await newDoc('p');
  const money = (a: number, c: string) => (c === 'USD' ? usd(a) : fc(a));

  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 8,
    head: [['Nom', 'Tél.', 'Origine', 'Total', 'Payé', 'Reste', 'Statut']],
    body: debts.map((d) => {
      const paid = debtPaid(d, payments), rem = debtRemaining(d, payments);
      return [
        d.client_name, d.phone ?? '', d.nature === 'caisse' ? [debtOrigin(d), d.motif].filter(Boolean).join(' · ') : `${debtOrigin(d)} · ${liters(d.liters)}`,
        money(d.total_amount, d.currency), money(paid, d.currency), money(rem, d.currency),
        d.status === 'soldee' ? 'Soldée' : 'En attente',
      ];
    }),
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 8 },
    columnStyles: {
      0: { cellWidth: 34 }, 1: { cellWidth: 24 }, 2: { cellWidth: 34 },
      3: { cellWidth: 25, halign: 'right' }, 4: { cellWidth: 25, halign: 'right' }, 5: { cellWidth: 25, halign: 'right' },
      6: { cellWidth: 15 },
    },
    didParseCell: (d: any) => {
      if (d.section === 'body' && d.column.index === 6) d.cell.styles.textColor = d.cell.raw === 'Soldée' ? GREEN : [220, 38, 38];
    },
  });

  finalize(doc, meta);
  return output(doc, `registre_dettes_${todayISO()}.pdf`, opts);
}

// =====================================================================
//  REGISTRE DES COMMANDES FOURNISSEURS (A4 portrait — 40+28+34+28+32+20 = 182)
// =====================================================================
export async function exportOrdersPDF(orders: SupplierOrder[], cisterns: Cistern[], opts?: PdfOpts): Promise<PdfFile> {
  const meta: DocMeta = { title: 'REGISTRE DES COMMANDES', subtitle: `${orders.length} commande(s)` };
  const { doc, autoTable } = await newDoc('p');
  const citName = (id: string) => cisterns.find((c) => c.id === id)?.name ?? id;
  const statusLabel = (s: string) => (s === 'livre' ? 'Livré' : s === 'partielle' ? 'Partielle' : 'En cours');

  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 8,
    head: [['Fournisseur', 'Carburant', 'Citerne', 'Volume', 'Prix', 'Statut']],
    body: orders.map((o) => [
      o.supplier_name,
      FUEL_LABEL[o.fuel].toUpperCase(),
      citName(o.cistern_id),
      vol(o.volume_l),
      fc(o.purchase_price),
      statusLabel(o.status),
    ]),
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 8 },
    columnStyles: {
      0: { cellWidth: 40 }, 1: { cellWidth: 28 }, 2: { cellWidth: 34 },
      3: { cellWidth: 28, halign: 'right' }, 4: { cellWidth: 32, halign: 'right' }, 5: { cellWidth: 20 },
    },
    didParseCell: (d: any) => {
      if (d.section === 'body' && d.column.index === 5) {
        d.cell.styles.textColor = d.cell.raw === 'Livré' ? GREEN : d.cell.raw === 'Partielle' ? [217, 119, 6] : [56, 189, 248];
      }
    },
  });

  finalize(doc, meta);
  return output(doc, `registre_commandes_${todayISO()}.pdf`, opts);
}

// =====================================================================
//  REGISTRE DES DÉPENSES (A4 portrait — 20+22+26+42+18+27+27 = 182)
//  Exporte EXACTEMENT les lignes déjà filtrées à l'écran (rows) — jamais
//  la totalité des dépenses en base.
// =====================================================================
export async function exportExpensesPDF(
  rows: Expense[],
  categories: ExpenseCategory[],
  filters: { period: string; category: string; origin: string },
  opts?: PdfOpts,
): Promise<PdfFile> {
  const meta: DocMeta = { title: 'REGISTRE DES SORTIES DE CAISSE', subtitle: `${rows.length} dépense${rows.length > 1 ? 's' : ''}` };
  const { doc, autoTable } = await newDoc('p');
  const catName = (id: string | null) => categories.find((c) => c.id === id)?.name ?? 'Sans catégorie';

  // Rappel des filtres actifs (Période / Catégorie / Origine) sous l'en-tête.
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(90);
  doc.text(`Période : ${filters.period}   ·   Catégorie : ${filters.category}   ·   Origine : ${filters.origin}`, MARGIN, HEADER_H + 8);

  // Bloc synthèse : cumuls FC / USD / total consolidé FC des lignes exportées.
  const cumulFC = rows.reduce((s, e) => s + (e.amount || 0), 0);
  const cumulUSD = rows.reduce((s, e) => s + (e.amount_usd || 0), 0);
  const totalFC = rows.reduce((s, e) => s + (e.amount_fc || 0), 0);
  const boxBottom = summaryBox(doc, HEADER_H + 13, [
    { label: 'CUMUL EN FC', value: fc(cumulFC) },
    { label: 'CUMUL EN USD', value: usd(cumulUSD), color: [56, 189, 248] },
    { label: 'TOTAL CONSOLIDÉ (FC)', value: fc(totalFC) },
  ]);

  autoTable(doc, {
    ...baseTable(),
    startY: boxBottom + 6,
    head: [['Date', 'Origine', 'Catégorie', 'Description / Motif', 'USD', 'FC', 'Total FC']],
    body: rows.map((e) => [
      dayFR(e.date),
      e.report_id ? 'Rapport' : 'Hors-rapport',
      catName(e.category_id),
      e.description || '—',
      e.amount_usd > 0 ? usd(e.amount_usd) : '—',
      e.amount > 0 ? fc(e.amount) : '—',
      fc(e.amount_fc),
    ]),
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: 8 },
    columnStyles: {
      0: { cellWidth: 20 }, 1: { cellWidth: 22 }, 2: { cellWidth: 26 }, 3: { cellWidth: 42 },
      4: { cellWidth: 18, halign: 'right' }, 5: { cellWidth: 27, halign: 'right' }, 6: { cellWidth: 27, halign: 'right' },
    },
    didParseCell: (d: any) => {
      if (d.section === 'body' && d.column.index === 6) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.textColor = [225, 29, 72]; }
    },
  });

  finalize(doc, meta);
  return output(doc, `registre_depenses_${todayISO()}.pdf`, opts);
}

// =====================================================================
//  REGISTRE GÉNÉRIQUE (centre de téléchargement) — A4 paysage, 269 mm
//  répartis au prorata des poids de colonnes.
// =====================================================================
export async function exportTablePDF(
  t: { title: string; subtitle: string; fileName: string; columns: { header: string; weight: number; right?: boolean }[]; rows: string[][] },
  opts?: PdfOpts,
): Promise<PdfFile> {
  const meta: DocMeta = { title: t.title.toUpperCase(), subtitle: t.subtitle };
  const { doc, autoTable } = await newDoc('l');
  const total = t.columns.reduce((s, c) => s + c.weight, 0);
  autoTable(doc, {
    ...baseTable(),
    startY: HEADER_H + 8,
    head: [t.columns.map((c) => ({ content: c.header, styles: { halign: c.right ? 'right' as const : 'left' as const } }))],
    body: t.rows.length ? t.rows : [[{ content: 'Aucune donnée sur cette période.', colSpan: t.columns.length }]],
    headStyles: { fillColor: GREEN, textColor: DARK },
    styles: { ...baseTable().styles, fontSize: t.columns.length > 11 ? 7 : 8 },
    columnStyles: Object.fromEntries(t.columns.map((c, i) => [i, { cellWidth: (269 * c.weight) / total, halign: c.right ? 'right' as const : 'left' as const }])),
  });
  finalize(doc, meta);
  return output(doc, t.fileName, opts);
}

// =====================================================================
//  Couche d'accès aux données — UNE interface, DEUX implémentations.
//  - Sans clés Supabase  -> magasin local temps-réel (mockDb).
//  - Avec clés Supabase   -> Postgres + Realtime + RLS (supabaseDb).
// =====================================================================
import type {
  Announcement,
  AppUser,
  Attachment,
  CapitalPoint,
  CashEntry,
  Cistern,
  CurrencyExchange,
  DailyClosing,
  Currency,
  Debt,
  DebtPayment,
  ExchangeDirection,
  Expense,
  ExpenseCategory,
  FuelMovement,
  FuelType,
  LandingContent,
  Notification,
  OrderStatus,
  PompisteProfile,
  Pump,
  Report,
  ReportDraft,
  Role,
  SalaryHistory,
  SalaryPayment,
  Settings,
  StaffDetails,
  StaffFileSlot,
  StaffOperation,
  StaffOpKind,
  StockLog,
  Supplier,
  SupplierOrder,
  TempsUnite,
} from '@/types';
import { mockDb } from './mockDb';
import { createSupabaseDb } from './supabaseDb';

export interface StationData {
  users: AppUser[];
  pompistes: PompisteProfile[];
  reports: Report[];
  cisterns: Cistern[];
  pumps: Pump[];
  fuelMovements: FuelMovement[];
  expenseCategories: ExpenseCategory[];
  expenses: Expense[];
  debts: Debt[];
  debtPayments: DebtPayment[];
  supplierOrders: SupplierOrder[];
  suppliers: Supplier[];
  cashEntries: CashEntry[];
  currencyExchanges: CurrencyExchange[];
  dailyClosings: DailyClosing[];
  capitalHistory: CapitalPoint[];
  stockLogs: StockLog[];
  announcements: Announcement[];
  settings: Settings;
  landing: LandingContent;
  notifications: Notification[];
  salaryHistory: SalaryHistory[];
  salaryPayments: SalaryPayment[];
  staffOperations: StaffOperation[];
  staffDetails: StaffDetails[]; // vide pour tout autre rôle que l'administrateur
  fondReady: boolean; // false tant que migration_fond_de_cuve.sql n'est pas passée
  staffReady: boolean; // false tant que migration_personnel.sql n'est pas passée
}

export interface NewExpenseInput {
  category_id: string | null;
  description: string;
  amount: number; // part FC
  amount_usd: number; // part USD
  date: string;
}
export interface NewDebtInput {
  client_name: string;
  phone: string;
  fuel: FuelType;
  liters: number;
  total_amount: number;
  currency: Currency;
  date: string;
}
/** Argent prélevé dans la caisse et à rembourser, en FC et/ou en USD. */
export interface NewCashDebtInput {
  client_name: string;
  phone: string;
  motif: string;
  amount_fc: number;
  amount_usd: number;
  date: string;
}
export interface NewOrderInput {
  supplier_name: string;
  fuel: FuelType;
  cistern_id: string;
  volume_l: number;
  purchase_price: number; // payé en totalité à la commande
  order_date: string;
}
export type SupplierInput = Omit<Supplier, 'id' | 'created_at'>;
export interface NewCashInput {
  currency: Currency;
  amount: number;
  motif: string;
  date: string;
}
export interface NewExchangeInput {
  direction: ExchangeDirection;
  amount: number; // devise source
  rate: number;
  motif: string;
  date: string;
}
export interface NewPompisteInput {
  display_name: string;
  phone: string;
  base_salary: number;
  base_salary_usd: number;
  email: string; // compte de connexion du pompiste
  password: string; // mot de passe initial
}
/** Fiche complète d'un employé. `files` : File = remplacer, null = retirer, absent = garder. */
export interface StaffInput {
  profile: Pick<PompisteProfile, 'display_name' | 'phone' | 'poste' | 'base_salary' | 'base_salary_usd' | 'active'>;
  details: Omit<StaffDetails, 'staff_id' | StaffFileSlot>;
  files: Partial<Record<StaffFileSlot, File | null>>;
}
export interface StaffOperationInput {
  staff_id: string;
  kind: StaffOpKind;
  currency: Currency;
  amount: number;
  date: string;
  motif: string;
  pending: boolean; // avance demandée, pas encore remise
  from_cash: boolean; // manquant : l'argent manque dans la caisse elle-même
}
export interface SalaryParts {
  base_salary: number;
  base_salary_usd: number;
}
export interface SalaryPaymentInput {
  pompiste_id: string;
  mois_concerne: string; // "YYYY-MM"
  date_paiement: string;
  temps_travail: number;
  temps_unite: TempsUnite;
  montant_paye_fc: number;
  montant_paye_usd: number;
}

export interface StationDB {
  readonly isMock: boolean;

  getSession(): Promise<AppUser | null>;
  signIn(email: string, password: string): Promise<AppUser>;
  signInDemo?(role: Role): Promise<AppUser>;
  signOut(): Promise<void>;

  /** `strict` : lève une erreur si une table n'a pas pu être lue entièrement (exports). */
  loadAll(opts?: { strict?: boolean }): Promise<StationData>;

  // Mutations (admin)
  createReport(draft: ReportDraft, author: AppUser): Promise<Report>;
  /** Clôture journalière : consolide les rapports sélectionnés, applique les impacts (stock, RH, caisse, capital). */
  closeDay(reportIds: string[], date: string, relay: boolean): Promise<void>;
  /** Corrige la date d'une clôture déjà faite (aucun autre effet). */
  setClosingDate(closingId: string, date: string): Promise<void>;
  /** Suppression d'un rapport avec rollback en cascade (stock, manquant RH, clôtures, capital). */
  deleteReport(reportId: string): Promise<void>;
  /** Suppression d'une clôture : ré-ouvre ses rapports et annule ses impacts (stock, manquant RH, capital). */
  deleteClosing(closingId: string): Promise<void>;
  updateSalary(pompisteId: string, salary: SalaryParts, changedBy: AppUser): Promise<void>;
  /** Paiement officiel d'un salaire : historise, solde le manquant retenu (l'excédent est reporté), décaisse la caisse. */
  paySalary(input: SalaryPaymentInput, paidBy: AppUser): Promise<void>;
  addExpenseCategory(name: string, color: string): Promise<void>;
  /** Supprime une catégorie de dépense ; les dépenses liées sont dé-catégorisées (category_id = null). */
  deleteExpenseCategory(id: string): Promise<void>;
  addExpense(input: NewExpenseInput): Promise<void>;
  /** Supprime une dépense ; réajuste caisse + capital. */
  deleteExpense(id: string): Promise<void>;
  addCashEntry(input: NewCashInput): Promise<void>;
  /** Supprime un apport de fonds (rollback) ; réajuste caisse + capital. */
  deleteCashEntry(id: string): Promise<void>;
  /** Bureau de change : transfère de l'argent entre les compartiments FC/USD
   *  de la caisse (n'affecte PAS le Capital total, juste sa répartition). */
  addCurrencyExchange(input: NewExchangeInput): Promise<void>;
  /** Annule un échange (rollback) ; réajuste caisse. */
  deleteCurrencyExchange(id: string): Promise<void>;
  addDebt(input: NewDebtInput): Promise<void>;
  /** Prélèvement à rembourser : sort aussitôt de la caisse. Une dette par
   *  devise, car chacune se rembourse dans la sienne. */
  addCashDebt(input: NewCashDebtInput): Promise<void>;
  /** Supprime une dette de caisse et ses remboursements ; la caisse suit. */
  deleteCashDebt(id: string): Promise<void>;
  addDebtPayment(debtId: string, amount: number, date: string): Promise<void>;
  /** Crée une commande : son prix total sort aussitôt de la caisse et le
   *  fournisseur rejoint le répertoire s'il est nouveau. */
  createSupplierOrder(input: NewOrderInput): Promise<void>;
  /** Ajoute un fournisseur, ou modifie celui dont l'id est donné. */
  saveSupplier(input: SupplierInput, id?: string): Promise<void>;
  /** Retire du répertoire ; les commandes sont conservées. */
  deleteSupplier(id: string): Promise<void>;
  setOrderStatus(orderId: string, status: OrderStatus): Promise<void>;
  /** Petite livraison express : injecte directement du carburant dans une
   *  citerne (sans bookkeeping fournisseur/commande — arrivages mineurs). */
  quickDelivery(cisternId: string, volumeL: number, motif: string): Promise<void>;
  /** Livraison totale OU partielle. `deliveredVolume` <= volume commandé.
   *  Si partielle et `keepResidual` : le reliquat devient une nouvelle
   *  commande 'en_cours' ; sinon il est annulé (commande clôturée à `livre`). */
  deliverOrder(orderId: string, deliveredVolume: number, keepResidual: boolean): Promise<void>;
  /** Supprime une commande fournisseur. Si elle était LIVRÉE : rollback du stock
   *  de la citerne (volume soustrait) + recalcul du capital. */
  deleteOrder(orderId: string): Promise<void>;
  /** Réinitialise tout l'historique transactionnel (rapports, caisse, dettes,
   *  commandes, salaires versés, historique capital, stock/mouvements,
   *  notifications, communiqués) et remet les citernes à 0L. Conserve les
   *  comptes, fiches pompistes, prix/réglages, catégories et site vitrine.
   *  Réservé Admin. Action irréversible. */
  resetData(): Promise<void>;

  // Lectures FRAÎCHES (exports PDF) : re-fetch direct depuis la base au moment du clic.
  fetchReport(reportId: string): Promise<Report | null>;
  fetchReportsByIds(reportIds: string[]): Promise<Report[]>;

  // Stock physique / audit
  addStockLog(cisternId: string, physicalL: number, note: string, adjust: boolean): Promise<void>;

  // Communiqués & paramètres
  addAnnouncement(title: string, body: string, author: AppUser, attachments?: Attachment[]): Promise<void>;
  deleteAnnouncement(id: string): Promise<void>;
  /** Téléverse une pièce jointe universelle (vidéo, doc, image…) et renvoie ses métadonnées. */
  uploadAttachment(file: File): Promise<Attachment>;
  updateSettings(patch: Partial<Settings>): Promise<void>;
  updatePump(pumpId: string, patch: Partial<Pick<Pump, 'cistern_id' | 'fuel'>>): Promise<void>;
  updateCisternCapacity(cisternId: string, capacityL: number): Promise<void>;
  updateCisternFond(cisternId: string, fondL: number): Promise<void>;
  /** Crée le compte de connexion + la fiche, et renvoie l'id de la fiche. */
  addPompiste(input: NewPompisteInput): Promise<string>;
  /** Crée ou modifie la fiche `id` (id choisi par l'appelant : recommencer ne crée pas de doublon). */
  saveStaff(id: string, input: StaffInput): Promise<void>;
  /** Avance, manquant ou remboursement : met à jour la caisse et ce que doit l'employé. */
  addStaffOperation(input: StaffOperationInput): Promise<void>;
  /** Accorde (l'argent sort de la caisse) ou refuse une demande d'avance. */
  decideStaffOperation(id: string, accept: boolean): Promise<void>;
  deleteStaffOperation(id: string): Promise<void>;
  /** Liens temporaires vers les fichiers privés du personnel, par chemin. */
  staffFileUrls(paths: string[]): Promise<Record<string, string>>;
  /** Suppression totale : fiche RH + compte Auth lié (rapports passés -> pompiste_id NULL). */
  deletePompiste(pompisteId: string): Promise<void>;
  updatePompiste(id: string, patch: Partial<PompisteProfile>): Promise<void>;
  updateUserRole(userId: string, role: Role): Promise<void>;

  // CMS vitrine
  updateLanding(content: LandingContent): Promise<void>;
  /** Téléverse une image et renvoie son URL (data-URL en démo, URL Storage en prod). */
  uploadImage(file: File): Promise<string>;

  markNotificationRead(id: string): Promise<void>;

  subscribe(cb: () => void): () => void;
}

let _db: StationDB | null = null;

export function getDb(): StationDB {
  if (_db) return _db;
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  _db = url && key ? createSupabaseDb(url, key) : mockDb;
  return _db;
}

export const USING_SUPABASE = Boolean(
  import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY,
);

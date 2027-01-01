import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AppUser, Attachment, LandingContent, OrderStatus, PompisteProfile, Pump, ReportDraft, Role, Settings } from '@/types';
import { getDb, type NewCashDebtInput, type NewCashInput, type NewDebtInput, type NewExchangeInput, type NewExpenseInput, type NewOrderInput, type NewPompisteInput, type SalaryParts, type SalaryPaymentInput, type StaffInput, type StaffOperationInput, type StationData, type SupplierInput } from '@/lib/db';
import { useAuth } from './AuthContext';
import { toast } from '@/components/Toaster';
import { CONTACT, DEFAULT_LANDING, DEFAULT_SETTINGS } from '@/constants';

interface DataCtx extends StationData {
  ready: boolean;
  /** Dernier rechargement échoué : les données affichées peuvent dater. */
  stale: boolean;
  refresh: () => Promise<void>;
  createReport: (draft: ReportDraft, author: AppUser) => Promise<void>;
  closeDay: (reportIds: string[], date: string, relay: boolean) => Promise<void>;
  deleteReport: (reportId: string) => Promise<void>;
  deleteClosing: (closingId: string) => Promise<void>;
  updateSalary: (pompisteId: string, salary: SalaryParts, changedBy: AppUser) => Promise<void>;
  paySalary: (input: SalaryPaymentInput, paidBy: AppUser) => Promise<void>;
  addExpenseCategory: (name: string, color: string) => Promise<void>;
  deleteExpenseCategory: (id: string) => Promise<void>;
  addExpense: (input: NewExpenseInput) => Promise<void>;
  deleteExpense: (id: string) => Promise<void>;
  addCashEntry: (input: NewCashInput) => Promise<void>;
  deleteCashEntry: (id: string) => Promise<void>;
  addCurrencyExchange: (input: NewExchangeInput) => Promise<void>;
  deleteCurrencyExchange: (id: string) => Promise<void>;
  addDebt: (input: NewDebtInput) => Promise<void>;
  addCashDebt: (input: NewCashDebtInput) => Promise<void>;
  deleteCashDebt: (id: string) => Promise<void>;
  addDebtPayment: (debtId: string, amount: number, date: string) => Promise<void>;
  createSupplierOrder: (input: NewOrderInput) => Promise<void>;
  saveSupplier: (input: SupplierInput, id?: string) => Promise<void>;
  deleteSupplier: (id: string) => Promise<void>;
  setOrderStatus: (orderId: string, status: OrderStatus) => Promise<void>;
  deliverOrder: (orderId: string, deliveredVolume: number, keepResidual: boolean) => Promise<void>;
  quickDelivery: (cisternId: string, volumeL: number, motif: string) => Promise<void>;
  deleteOrder: (orderId: string) => Promise<void>;
  resetData: () => Promise<void>;
  addStockLog: (cisternId: string, physicalL: number, note: string, adjust: boolean) => Promise<void>;
  addAnnouncement: (title: string, body: string, author: AppUser, attachments?: Attachment[]) => Promise<void>;
  deleteAnnouncement: (id: string) => Promise<void>;
  uploadAttachment: (file: File) => Promise<Attachment>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  updatePump: (pumpId: string, patch: Partial<Pick<Pump, 'cistern_id' | 'fuel'>>) => Promise<void>;
  updateCisternCapacity: (cisternId: string, capacityL: number) => Promise<void>;
  updateCisternFond: (cisternId: string, fondL: number) => Promise<void>;
  setClosingDate: (closingId: string, date: string) => Promise<void>;
  addPompiste: (input: NewPompisteInput) => Promise<string>;
  saveStaff: (id: string, input: StaffInput) => Promise<void>;
  addStaffOperation: (input: StaffOperationInput) => Promise<void>;
  decideStaffOperation: (id: string, accept: boolean) => Promise<void>;
  deleteStaffOperation: (id: string) => Promise<void>;
  deletePompiste: (pompisteId: string) => Promise<void>;
  updatePompiste: (id: string, patch: Partial<PompisteProfile>) => Promise<void>;
  updateUserRole: (userId: string, role: Role) => Promise<void>;
  updateLanding: (content: LandingContent) => Promise<void>;
  uploadImage: (file: File) => Promise<string>;
  markNotificationRead: (id: string) => Promise<void>;
}

const EMPTY: StationData = {
  users: [],
  pompistes: [],
  reports: [],
  cisterns: [],
  pumps: [],
  fuelMovements: [],
  expenseCategories: [],
  expenses: [],
  debts: [],
  debtPayments: [],
  supplierOrders: [],
  suppliers: [],
  cashEntries: [],
  currencyExchanges: [],
  dailyClosings: [],
  capitalHistory: [],
  stockLogs: [],
  announcements: [],
  settings: DEFAULT_SETTINGS,
  landing: DEFAULT_LANDING,
  notifications: [],
  salaryHistory: [],
  salaryPayments: [],
  staffOperations: [],
  staffDetails: [],
  fondReady: true,
  staffReady: true,
};

const Ctx = createContext<DataCtx | null>(null);

export function DataProvider({ children }: { children: ReactNode }) {
  const db = getDb();
  const [data, setData] = useState<StationData>(EMPTY);
  const [ready, setReady] = useState(false);

  const [stale, setStale] = useState(false);
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const turn = ++latest.current;
    try {
      // Strict : une lecture partielle afficherait des zéros à la place des
      // vrais soldes. En cas d'échec, on garde les dernières données connues.
      const fresh = await db.loadAll({ strict: true });
      if (turn === latest.current) { Object.assign(CONTACT, { address: fresh.landing.address, phones: fresh.landing.phones }); setData(fresh); setStale(false); setReady(true); }
    } catch {
      if (turn === latest.current) setStale(true);
    }
  }, [db]);

  /** Exécute une écriture, signale son résultat, puis recharge l'état. */
  const run = useCallback(async <T,>(job: () => Promise<T>, success?: string): Promise<T> => {
    let out: T;
    try {
      out = await job();
    } catch (e) {
      const m = e instanceof Error ? e.message : '';
      toast('error', /failed to fetch|networkerror|load failed/i.test(m)
        ? 'Connexion perdue. Vérifiez si l\'opération est passée avant de recommencer.'
        : m || 'Opération impossible.');
      throw e;
    }
    if (success) toast('success', success);
    await refresh();
    return out;
  }, [refresh]);

  // Rechargé à chaque changement de compte : rien d'un utilisateur ne reste en
  // mémoire pour le suivant, et les données arrivent dès la connexion.
  useEffect(() => {
    setData((d) => ({ ...EMPTY, landing: d.landing }));
    setReady(false);
    setStale(false);
    refresh();
    // Une clôture émet des dizaines d'événements : un seul rechargement suffit.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = db.subscribe(() => { clearTimeout(timer); timer = setTimeout(refresh, 600); });
    window.addEventListener('online', refresh);
    return () => { latest.current++; clearTimeout(timer); unsub(); window.removeEventListener('online', refresh); };
  }, [db, refresh, userId]);

  const createReport = useCallback(
    async (draft: ReportDraft, author: AppUser) => {
      await run(() => db.createReport(draft, author));
    },
    [db, run],
  );

  const closeDay = useCallback(async (reportIds: string[], date: string, relay: boolean) => { await run(() => db.closeDay(reportIds, date, relay), 'Journée clôturée.'); }, [db, run]);
  const setClosingDate = useCallback(async (closingId: string, date: string) => { await run(() => db.setClosingDate(closingId, date), 'Date de clôture modifiée.'); }, [db, run]);
  const deleteReport = useCallback(async (reportId: string) => { await run(() => db.deleteReport(reportId), 'Rapport supprimé.'); }, [db, run]);
  const deleteClosing = useCallback(async (closingId: string) => { await run(() => db.deleteClosing(closingId), 'Clôture supprimée.'); }, [db, run]);

  const updateSalary = useCallback(
    async (pompisteId: string, salary: SalaryParts, changedBy: AppUser) => {
      await run(() => db.updateSalary(pompisteId, salary, changedBy), 'Salaire enregistré.');
    },
    [db, run],
  );

  const paySalary = useCallback(
    async (input: SalaryPaymentInput, paidBy: AppUser) => {
      await run(() => db.paySalary(input, paidBy), 'Paiement enregistré.');
    },
    [db, run],
  );

  const markNotificationRead = useCallback(
    async (id: string) => {
      await run(() => db.markNotificationRead(id));
    },
    [db, run],
  );

  const addExpenseCategory = useCallback(async (name: string, color: string) => { await run(() => db.addExpenseCategory(name, color)); }, [db, run]);
  const deleteExpenseCategory = useCallback(async (id: string) => { await run(() => db.deleteExpenseCategory(id)); }, [db, run]);
  const addExpense = useCallback(async (input: NewExpenseInput) => { await run(() => db.addExpense(input), 'Dépense enregistrée.'); }, [db, run]);
  const deleteExpense = useCallback(async (id: string) => { await run(() => db.deleteExpense(id), 'Dépense supprimée.'); }, [db, run]);
  const addCashEntry = useCallback(async (input: NewCashInput) => { await run(() => db.addCashEntry(input), 'Apport enregistré.'); }, [db, run]);
  const deleteCashEntry = useCallback(async (id: string) => { await run(() => db.deleteCashEntry(id), 'Apport supprimé.'); }, [db, run]);
  const addCurrencyExchange = useCallback(async (input: NewExchangeInput) => { await run(() => db.addCurrencyExchange(input), 'Échange enregistré.'); }, [db, run]);
  const deleteCurrencyExchange = useCallback(async (id: string) => { await run(() => db.deleteCurrencyExchange(id), 'Échange supprimé.'); }, [db, run]);
  const addDebt = useCallback(async (input: NewDebtInput) => { await run(() => db.addDebt(input), 'Dette enregistrée.'); }, [db, run]);
  const addCashDebt = useCallback(async (input: NewCashDebtInput) => { await run(() => db.addCashDebt(input), 'Dette enregistrée et sortie de la caisse.'); }, [db, run]);
  const deleteCashDebt = useCallback(async (id: string) => { await run(() => db.deleteCashDebt(id), 'Dette supprimée.'); }, [db, run]);
  const addDebtPayment = useCallback(async (debtId: string, amount: number, date: string) => { await run(() => db.addDebtPayment(debtId, amount, date), 'Remboursement enregistré.'); }, [db, run]);
  const createSupplierOrder = useCallback(async (input: NewOrderInput) => { await run(() => db.createSupplierOrder(input), 'Commande enregistrée et déduite de la caisse.'); }, [db, run]);
  const saveSupplier = useCallback(async (input: SupplierInput, id?: string) => { await run(() => db.saveSupplier(input, id), 'Fournisseur enregistré.'); }, [db, run]);
  const deleteSupplier = useCallback(async (id: string) => { await run(() => db.deleteSupplier(id), 'Fournisseur retiré.'); }, [db, run]);
  const setOrderStatus = useCallback(async (orderId: string, status: OrderStatus) => { await run(() => db.setOrderStatus(orderId, status)); }, [db, run]);
  const deliverOrder = useCallback(async (orderId: string, deliveredVolume: number, keepResidual: boolean) => { await run(() => db.deliverOrder(orderId, deliveredVolume, keepResidual), 'Livraison enregistrée.'); }, [db, run]);
  const quickDelivery = useCallback(async (cisternId: string, volumeL: number, motif: string) => { await run(() => db.quickDelivery(cisternId, volumeL, motif), 'Livraison enregistrée.'); }, [db, run]);
  const deleteOrder = useCallback(async (orderId: string) => { await run(() => db.deleteOrder(orderId), 'Commande supprimée.'); }, [db, run]);
  const resetData = useCallback(async () => { await run(() => db.resetData()); }, [db, run]);
  const addStockLog = useCallback(async (cisternId: string, physicalL: number, note: string, adjust: boolean) => { await run(() => db.addStockLog(cisternId, physicalL, note, adjust), 'Relevé enregistré.'); }, [db, run]);
  const addAnnouncement = useCallback(async (title: string, body: string, author: AppUser, attachments?: Attachment[]) => { await run(() => db.addAnnouncement(title, body, author, attachments), 'Communiqué publié.'); }, [db, run]);
  const deleteAnnouncement = useCallback(async (id: string) => { await run(() => db.deleteAnnouncement(id), 'Communiqué supprimé.'); }, [db, run]);
  const uploadAttachment = useCallback((file: File) => db.uploadAttachment(file), [db]);
  const updateSettings = useCallback(async (patch: Partial<Settings>) => { await run(() => db.updateSettings(patch), 'Réglages enregistrés.'); }, [db, run]);
  const updatePump = useCallback(async (pumpId: string, patch: Partial<Pick<Pump, 'cistern_id' | 'fuel'>>) => { await run(() => db.updatePump(pumpId, patch)); }, [db, run]);
  const updateCisternCapacity = useCallback(async (cisternId: string, capacityL: number) => { await run(() => db.updateCisternCapacity(cisternId, capacityL)); }, [db, run]);
  const updateCisternFond = useCallback(async (cisternId: string, fondL: number) => { await run(() => db.updateCisternFond(cisternId, fondL), 'Fond de cuve enregistré.'); }, [db, run]);
  const addPompiste = useCallback((input: NewPompisteInput) => run(() => db.addPompiste(input), 'Compte créé.'), [db, run]);
  const saveStaff = useCallback(async (id: string, input: StaffInput) => { await run(() => db.saveStaff(id, input), 'Fiche enregistrée.'); }, [db, run]);
  const addStaffOperation = useCallback(async (input: StaffOperationInput) => { await run(() => db.addStaffOperation(input), input.pending ? 'Demande enregistrée.' : 'Opération enregistrée.'); }, [db, run]);
  const decideStaffOperation = useCallback(async (id: string, accept: boolean) => { await run(() => db.decideStaffOperation(id, accept), accept ? 'Avance accordée et sortie de la caisse.' : 'Demande refusée.'); }, [db, run]);
  const deleteStaffOperation = useCallback(async (id: string) => { await run(() => db.deleteStaffOperation(id), 'Opération supprimée.'); }, [db, run]);
  const deletePompiste = useCallback(async (pompisteId: string) => { await run(() => db.deletePompiste(pompisteId), 'Compte supprimé.'); }, [db, run]);
  const updatePompiste = useCallback(async (id: string, patch: Partial<PompisteProfile>) => { await run(() => db.updatePompiste(id, patch)); }, [db, run]);
  const updateUserRole = useCallback(async (userId: string, role: Role) => { await run(() => db.updateUserRole(userId, role), 'Rôle modifié.'); }, [db, run]);
  const updateLanding = useCallback(async (content: LandingContent) => { await run(() => db.updateLanding(content)); }, [db, run]);
  const uploadImage = useCallback((file: File) => db.uploadImage(file), [db]);

  return (
    <Ctx.Provider value={{ ...data, ready, stale, refresh, createReport, closeDay, setClosingDate, updateCisternFond, deleteReport, deleteClosing, updateSalary, paySalary, addExpenseCategory, deleteExpenseCategory, addExpense, deleteExpense, addCashEntry, deleteCashEntry, addCurrencyExchange, deleteCurrencyExchange, addDebt, addCashDebt, deleteCashDebt, addDebtPayment, createSupplierOrder, saveSupplier, deleteSupplier, setOrderStatus, deliverOrder, quickDelivery, deleteOrder, resetData, addStockLog, addAnnouncement, deleteAnnouncement, uploadAttachment, updateSettings, updatePump, updateCisternCapacity, addPompiste, saveStaff, addStaffOperation, decideStaffOperation, deleteStaffOperation, deletePompiste, updatePompiste, updateUserRole, updateLanding, uploadImage, markNotificationRead }}>
      {children}
    </Ctx.Provider>
  );
}

export function useData(): DataCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useData doit être utilisé dans <DataProvider>');
  return c;
}

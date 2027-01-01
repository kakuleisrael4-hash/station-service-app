// =====================================================================
//  Modèle de données — miroir du schéma supabase/schema.sql
//  NOTE: "essence" == "Super" dans tout le code (l'enum DB historique).
//  Les agrégats Report.essence_* représentent le total SUPER (pompes 2-4).
// =====================================================================

export type Role = 'admin' | 'pompiste' | 'viewer';
export type ReportStatus = 'brouillon' | 'valide';
export type FuelType = 'super' | 'gasoil';
export type NotifType = 'manquant' | 'augmentation_salaire' | 'rapport_valide' | 'info';
export type MovementKind = 'entree' | 'sortie';
export type MovementSource = 'livraison' | 'rapport' | 'ajustement';
export type DebtStatus = 'en_attente' | 'soldee';
export type OrderStatus = 'en_cours' | 'livre' | 'partielle';
export type Currency = 'FC' | 'USD';
/** Décision de l'admin sur l'écart de caisse d'un rapport.
 *  'aucun' = surplus/équilibré (rien à imputer) ·
 *  'tolere' = déficit toléré (perte sèche, pompiste non pénalisé) ·
 *  'debit_salaire' = déficit déduit du salaire (manquant officiel). */
export type EcartDecision = 'aucun' | 'tolere' | 'debit_salaire';

export interface AppUser {
  id: string;
  email: string;
  full_name: string;
  role: Role;
  avatar_url?: string | null;
  pompiste_id?: string | null;
}

export interface PompisteProfile {
  id: string;
  user_id: string | null;
  display_name: string;
  phone?: string | null;
  photo_url?: string | null;
  base_salary: number; // part du salaire en FC
  base_salary_usd: number; // part du salaire en USD
  cumul_manquants_mois: number; // toujours en FC
  cumul_avances_fc: number; // avances versées, pas encore retenues ni remboursées
  cumul_avances_usd: number;
  poste: string; // Pompiste, Policier / Garde, Agent de nettoyage…
  current_period: string;
  active: boolean; // false = ne travaille plus à la station
}

/** Informations privées d'un employé : lisibles par l'administrateur seul. */
export interface StaffDetails {
  staff_id: string;
  birth_date: string | null;
  birth_place: string;
  sex: '' | 'M' | 'F';
  marital_status: string;
  address: string;
  id_type: string;
  id_number: string;
  hire_date: string | null;
  emergency_name: string;
  emergency_phone: string;
  note: string;
  photo_path: string | null; // chemins dans le dossier privé (pas des liens)
  id_front_path: string | null;
  id_back_path: string | null;
  doc_path: string | null;
}
export type StaffFileSlot = 'photo_path' | 'id_front_path' | 'id_back_path' | 'doc_path';

export type StaffOpKind = 'avance' | 'manquant' | 'remb_avance' | 'remb_manquant';
export interface StaffOperation {
  id: string;
  staff_id: string | null; // null = fiche supprimée depuis
  staff_name: string;
  kind: StaffOpKind;
  currency: Currency;
  amount: number;
  caisse: -1 | 0 | 1; // effet sur la caisse : sort, aucun, entre
  date: string;
  motif: string;
  status: 'en_attente' | 'accordee' | 'refusee';
  created_at: string;
}

export interface SalaryHistory {
  id: string;
  pompiste_id: string;
  old_salary: number;
  new_salary: number;
  old_salary_usd?: number;
  new_salary_usd?: number;
  changed_by?: string | null;
  reason?: string | null;
  changed_at: string;
}

export type TempsUnite = 'jours' | 'heures';

/** Paiement officiel d'un salaire (clôture RH d'une période). */
export interface SalaryPayment {
  id: string;
  pompiste_id: string;
  mois_concerne: string; // période "YYYY-MM"
  date_paiement: string; // date de remise de l'argent
  temps_travail: number; // quantité (jours ou heures)
  temps_unite: TempsUnite;
  montant_paye_fc: number;
  montant_paye_usd: number;
  manquant_reporte_fc: number; // part du manquant dépassant le salaire, reportée au mois suivant
  avance_retenue_fc: number; // avances soldées par cette paie
  avance_retenue_usd: number;
  avance_reportee_fc: number; // avances dépassant le salaire, reportées
  avance_reportee_usd: number;
  valide_par?: string | null; // admin ayant validé
  created_at: string;
}

// ----------------------- ARCHITECTURE PHYSIQUE -----------------------
/** Citerne / cuve. 3 au total : 1 Gasoil + 2 Super. */
export interface Cistern {
  id: string;
  name: string;
  fuel: FuelType;
  capacity_l: number;
  current_l: number;
  fond_l: number; // fond de cuve : litres que les pompes ne peuvent pas aspirer (0 = non défini)
  sale_price_fc: number; // prix de vente unitaire FC/L (affichage/vitrine — PAS utilisé pour le Capital, cf. stockValue qui valorise au prix d'achat)
  updated_at: string;
}

/** Pompe. 4 au total, chacune reliée à une citerne. */
export interface Pump {
  id: string;
  label: string;
  fuel: FuelType;
  cistern_id: string;
}

/** Relevé d'index d'une pompe dans un rapport. */
export interface PumpReading {
  pump_id: string;
  fuel: FuelType;
  cistern_id: string;
  index_open: number;
  index_close: number;
  litrage: number; // NET (litrage brut − RC) : c'est ce montant qui est facturé ET décrémenté de la citerne
  unit_price: number;
  montant: number;
  rc_liters: number; // Retour Citerne : litres sortis puis restitués (client s'est désisté) — jamais vendus, jamais sortis du stock
}

/** Mouvement de carburant d'une citerne (entrée livraison / sortie vente). */
export interface FuelMovement {
  id: string;
  cistern_id: string;
  kind: MovementKind;
  volume_l: number;
  source: MovementSource;
  ref_id?: string | null; // report_id ou supplier_order_id
  label: string;
  created_at: string;
}

/** Relevé de jauge physique — double sécurisation théorique vs physique. */
export interface StockLog {
  id: string;
  cistern_id: string;
  theoretical_l: number; // stock système (initial + livraisons - ventes)
  physical_l: number; // relevé manuel admin
  ecart: number; // physical - theoretical (négatif = coulage)
  note?: string | null;
  created_by?: string | null;
  created_at: string;
}

// --------------------------- CAISSE / DÉPENSES -----------------------
export interface ExpenseCategory {
  id: string;
  name: string;
  color: string;
}

/** Dépense — liée à un rapport (report_id) ou hors-rapport (null).
 *  Dépense MIXTE : peut combiner une part FC (`amount`) ET une part USD
 *  (`amount_usd`). Total consolidé : amount_fc = amount + amount_usd × taux. */
export interface Expense {
  id: string;
  category_id: string | null;
  description: string;
  amount: number; // part payée en FC
  amount_usd: number; // part payée en USD
  currency: Currency; // legacy (conservé pour compat ; 'FC' par défaut)
  amount_fc: number; // total consolidé en FC (capturé à la saisie)
  date: string;
  report_id?: string | null;
  created_at?: string;
}

// ------------------- APPORT DE FONDS (hors rapport) ------------------
/** Entrée de caisse indépendante des ventes (apport gérant, fonds de roulement, prêt…). */
export interface CashEntry {
  id: string;
  currency: Currency;
  amount: number; // dans la devise choisie
  motif: string; // origine des fonds (obligatoire)
  date: string;
  created_by?: string | null;
  created_at?: string;
}

// -------------------- BUREAU DE CHANGE (USD ⇄ FC) ---------------------
export type ExchangeDirection = 'usd_to_fc' | 'fc_to_usd';

/** Échange de devises : transfère de l'argent d'un compartiment de caisse
 *  à l'autre (USD -> FC ou FC -> USD) à un taux donné. `amount` = montant
 *  dans la devise SOURCE, `amount_to` = montant obtenu dans la devise CIBLE. */
export interface CurrencyExchange {
  id: string;
  direction: ExchangeDirection;
  amount: number; // devise source
  amount_to: number; // devise cible (= amount * rate, ou amount / rate selon le sens)
  rate: number; // taux appliqué à CETTE opération (peut différer du taux du jour actuel)
  motif?: string | null;
  date: string;
  created_by?: string | null;
  created_at?: string;
}

// ----------------------------- DETTES --------------------------------
export interface Debt {
  id: string;
  client_name: string;
  phone?: string | null;
  nature?: 'carburant' | 'caisse'; // 'caisse' = argent prélevé dans la caisse ; absent = carburant
  motif?: string;
  fuel: FuelType | null; // null pour une dette de caisse
  liters: number;
  total_amount: number; // dans la devise de la dette
  currency: Currency;
  date: string;
  status: DebtStatus;
  created_at: string;
  report_id?: string | null; // dette créée depuis l'élaboration d'un rapport (traçabilité)
}

/** Créance saisie directement dans l'élaboration du rapport (crédit client sur le shift). */
export interface DebtDraft {
  id: string; // clé React locale (pas persistée)
  client_name: string;
  phone: string;
  fuel: FuelType;
  liters: number;
  total_amount: number;
  currency: Currency;
}

export interface DebtPayment {
  id: string;
  debt_id: string;
  amount: number;
  currency: Currency; // même devise que la dette
  date: string;
}

// ------------------------ COMMANDES FOURNISSEURS ---------------------
/** Répertoire des fournisseurs. */
export interface Supplier {
  id: string;
  name: string;
  phone: string;
  address: string;
  note: string; // remarque libre
  rating: number; // 1 à 5 étoiles ; 0 = pas encore noté
  created_at: string;
}

export interface SupplierOrder {
  id: string;
  supplier_name: string;
  supplier_id?: string | null; // fiche du répertoire (null si retirée)
  fuel: FuelType; // SUPER ou GASOIL (arrivage)
  cistern_id: string; // citerne de déchargement (cohérente avec fuel)
  volume_l: number; // volume commandé (réduit au volume livré si clôturée)
  purchase_price: number; // pro-raté au volume livré une fois close
  deposit: number; // sorti de la caisse à la commande (= prix total)
  status: OrderStatus;
  order_date: string;
  delivered_at?: string | null;
  delivered_volume_l?: number; // volume réellement déchargé
  parent_order_id?: string | null; // commande d'origine si né d'un reliquat
}

// ----------------------------- CAPITAL -------------------------------
export interface CapitalPoint {
  date: string;
  caisse: number;
  stock_value: number;
  orders_value: number; // valeur des commandes fournisseurs en cours
  capital: number;
}

// ------------------------ COMMUNIQUÉS & RÉGLAGES ---------------------
/** Pièce jointe universelle d'un communiqué (image, vidéo, document…). */
export interface Attachment {
  file_url: string; // URL publique Storage (prod) ou data-URL (démo)
  file_name: string; // nom d'origine, ex: consignes_securite.mp4
  file_type: string; // type MIME, ex: video/mp4, image/png, application/pdf
}

export interface Announcement {
  id: string;
  title: string;
  body: string;
  author_id?: string | null;
  attachments: Attachment[]; // 0..n fichiers de tout type
  created_at: string;
}

/** Paramètres globaux modifiables par l'Admin. */
export interface Settings {
  essence_price: number; // Prix de VENTE Super (FC/L)
  gasoil_price: number; // Prix de VENTE Gasoil (FC/L)
  essence_buy_price: number; // Prix d'ACHAT Super (FC/L)
  gasoil_buy_price: number; // Prix d'ACHAT Gasoil (FC/L)
  taux_journalier: number; // USD -> FC
  updated_at: string;
}

// --------------------- CMS : CONTENU DE LA VITRINE -------------------
export interface GalleryImage {
  id: string;
  url: string; // URL Supabase Storage (prod) ou data-URL (démo locale)
  caption?: string;
}

export interface SocialLinks {
  facebook?: string;
  instagram?: string;
  whatsapp?: string;
  tiktok?: string;
}

/** Sections ré-ordonnables / masquables de la page d'accueil. */
export type LandingSectionId = 'hero' | 'tarifs' | 'features' | 'apropos' | 'infos' | 'cta';
export interface LandingSection {
  id: LandingSectionId;
  visible: boolean;
}

/** Expérience visuelle du Hero. */
export type HeroMode = 'image' | 'video' | 'neon';
/** Statut de la station : auto (selon horaires) ou fermeture forcée. */
export type OpenMode = 'auto' | 'force_closed';

/** Contenu éditable de la page d'accueil (table landing_page_content, singleton). */
export interface LandingContent {
  hero_title: string;
  hero_slogan: string;
  hero_bg_url: string;
  logo_url: string;
  about_text: string;
  gallery: GalleryImage[];
  hours: string;
  phones: string;
  address: string;
  social: SocialLinks;
  // --- CMS avancé ---
  sections: LandingSection[]; // ordre vertical + visibilité de chaque section
  promo_text: string; // badge promo au-dessus des tarifs ('' = masqué)
  hero_mode: HeroMode; // image | video | neon
  hero_video_url: string; // boucle vidéo MP4 (mode video)
  open_mode: OpenMode; // statut station : auto ou fermeture forcée
  closed_reason: string; // motif court de fermeture exceptionnelle
  open_from: string; // "HH:MM" — vide = 24h/24
  open_to: string; // "HH:MM"
  updated_at: string;
}

/** Quantités de billets par coupure FC. */
export type Billetage = Record<string, number>;

export interface Report {
  id: string;
  pompiste_id: string;
  author_id?: string | null;
  report_date: string;

  pump_readings: PumpReading[]; // 4 pompes

  manquant: number;
  taux_journalier: number;
  total_usd: number;
  billetage: Billetage;
  expenses: Expense[];

  auto_score: number | null;
  final_stars: number | null;
  admin_comment?: string | null;

  // agrégats dérivés (essence == Super)
  essence_litrage: number;
  essence_montant: number;
  gasoil_litrage: number;
  gasoil_montant: number;
  total_depenses: number;
  total_dettes: number; // créances clients enregistrées avec le rapport (crédit non encaissé)
  total_a_remettre: number; // Y
  total_billetage_fc: number;
  total_usd_fc: number;
  total_encaisse: number; // X
  ecart: number;
  montant_ecart: number; // écart constaté X − Y (négatif = déficit, positif = surplus)
  decision_imputation: EcartDecision; // décision admin sur l'écart
  benefice: number; // marge nette générée par le rapport (FC)

  status: ReportStatus;
  closed: boolean; // clôturé (reconnu financièrement à la clôture journalière)
  closed_at?: string | null;
  validated_at?: string | null;
  created_at: string;
}

/** Clôture journalière : consolidation d'un ensemble de rapports choisis par l'Admin. */
export interface DailyClosing {
  id: string;
  date: string;
  report_ids: string[];
  report_count: number;
  total_super_l: number;
  total_gasoil_l: number;
  total_volume_l: number;
  total_encaisse: number;
  total_benefice: number;
  closed_by?: string | null;
  closed_at: string; // moment réel de la saisie ; `date` est le jour choisi
  bascule?: { pump_id: string; from: string; to: string }[]; // pompes changées de citerne
}

export interface Notification {
  id: string;
  user_id: string;
  type: NotifType;
  title: string;
  body?: string | null;
  meta?: Record<string, unknown>;
  read: boolean;
  created_at: string;
}

/** Saisie d'une pompe dans le formulaire (chaînes -> nombres). */
export interface PumpDraft {
  pump_id: string;
  index_open: number;
  index_close: number;
  rc_liters: number; // Retour Citerne : litres sortis puis restitués (jamais vendus)
}

export interface ReportDraft {
  id: string; // le même envoi répété ne crée pas de second rapport
  pompiste_id: string;
  report_date: string;
  pumps: PumpDraft[];
  manquant: number;
  taux_journalier: number;
  total_usd: number;
  prices?: Record<FuelType, number>; // prix de vente du rapport, s'ils diffèrent des réglages
  billetage: Billetage;
  expenses: Expense[];
  debts: DebtDraft[]; // créances clients saisies avec le rapport
  final_stars: number | null;
  admin_comment: string;
  montant_ecart?: number; // écart constaté X − Y (renseigné à la soumission)
  decision_imputation?: EcartDecision; // décision admin (défaut 'aucun')
}

export interface ComputedReport {
  pumps: PumpReading[];
  essence_litrage: number;
  essence_montant: number;
  gasoil_litrage: number;
  gasoil_montant: number;
  total_depenses: number;
  total_dettes: number;
  total_a_remettre: number; // Y
  total_billetage_fc: number;
  total_usd_fc: number;
  total_encaisse: number; // X
  ecart: number;
  is_balanced: boolean;
  auto_score: number | null; // notation auto supprimée (toujours null)
  marge_super: number; // PV - PA Super (FC/L)
  marge_gasoil: number; // PV - PA Gasoil (FC/L)
  benefice: number; // litrage_super*marge_super + litrage_gasoil*marge_gasoil
}

export type LeadLocale = 'auto' | 'US' | 'UK' | 'ES';

export type ResolvedLocale = 'US' | 'UK' | 'ES';

export type ExtractableField =
  | 'fullName'
  | 'companyOrFirm'
  | 'phone'
  | 'email'
  | 'address'
  | 'sourceUrl';

export interface ExtractionConfig {
  maxLeads: number | null; // null = All found
  selectedFields: ExtractableField[];
  requiredFields: ExtractableField[];
  skipIncompleteRows: boolean;
}

export interface DirectoryLead {
  id: string;
  fullName: string;
  companyOrFirm: string;
  phone: string;
  email: string;
  address: string;
  locale: ResolvedLocale;
  sourceUrl: string;
  isDuplicate?: boolean;
  duplicateReason?: string;
  isValid?: boolean;
  validationNotes?: string[];
  missingRequiredFields?: ExtractableField[];
  extractionSource?: 'json-ld' | 'semantic-html';
  persistedInD1?: boolean;
  createdAt?: string;
}

export interface ImportResponse {
  leads: DirectoryLead[];
  duplicatesSkipped: number;
  warnings: string[];
  robotsAllowed: boolean;
  totalFoundBeforeLimit?: number;
  filteredIncompleteCount?: number;
}

export type ComplianceStage =
  | 'validating_url'
  | 'checking_robots'
  | 'rate_limit_wait'
  | 'fetching'
  | 'retrying_backoff'
  | 'parsing'
  | 'complete'
  | 'blocked'
  | 'error';

export interface FetchStatusEvent {
  stage: ComplianceStage;
  message: string;
  delayMs?: number;
  statusCode?: number;
  attempt?: number;
}

export interface CompliantFetchResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  html: string;
  robotsAllowed: boolean;
  crawlDelayMs: number;
  warnings: string[];
  error?: string;
}

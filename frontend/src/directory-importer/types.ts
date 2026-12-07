export type LeadLocale = 'auto' | 'US' | 'UK' | 'ES';

export type ResolvedLocale = 'US' | 'UK' | 'ES';

export type ExtractableField =
  | 'companyOrFirm'
  | 'contactRole'
  | 'fullName'
  | 'phone'
  | 'practiceAreas'
  | 'email'
  | 'address'
  | 'website'
  | 'hoursOrNotes'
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
  contactRole?: string;
  phone: string;
  practiceAreas?: string;
  email: string;
  address: string;
  website?: string;
  hoursOrNotes?: string;
  locale: ResolvedLocale;
  sourceUrl: string;
  isDuplicate?: boolean;
  duplicateReason?: string;
  isValid?: boolean;
  validationNotes?: string[];
  missingRequiredFields?: ExtractableField[];
  extractionSource?: 'json-ld' | 'semantic-html' | 'google-places';
  persistedInD1?: boolean;
  createdAt?: string;
}

export interface ImportResponse {
  leads: DirectoryLead[];
  duplicatesSkipped: number;
  warnings: string[];
  robotsAllowed: boolean;
  robotsStatus?: 'allowed' | 'disallowed' | 'unknown';
  totalFoundBeforeLimit?: number;
  filteredIncompleteCount?: number;
}

export interface ListingCountSummary {
  currentPageCount: number;
  totalDirectoryCount: number | null;
  rangeLabel?: string;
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
  robotsStatus?: 'allowed' | 'disallowed' | 'unknown';
  crawlDelayMs: number;
  warnings: string[];
  error?: string;
}

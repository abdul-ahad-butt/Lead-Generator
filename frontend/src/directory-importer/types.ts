export type LeadLocale = 'auto' | 'US' | 'UK' | 'ES';

export type ResolvedLocale = 'US' | 'UK' | 'ES';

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
  extractionSource?: 'json-ld' | 'semantic-html';
  persistedInD1?: boolean;
  createdAt?: string;
}

export interface ImportResponse {
  leads: DirectoryLead[];
  duplicatesSkipped: number;
  warnings: string[];
  robotsAllowed: boolean;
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

export interface GooglePlacesSearchRequest {
  query: string
  location: string
  maxLeads?: number
}

export interface MappedPlaceLead {
  id: string
  companyOrFirm: string
  contactRole: string
  fullName: string
  phone: string
  practiceAreas: string
  email: string
  address: string
  website: string
  hoursOrNotes: string
  sourceUrl: string
  locale: 'US' | 'UK' | 'ES'
}

interface GooglePlaceItem {
  id?: string
  displayName?: { text?: string }
  formattedAddress?: string
  nationalPhoneNumber?: string
  internationalPhoneNumber?: string
  websiteUri?: string
  googleMapsUri?: string
  primaryTypeDisplayName?: { text?: string }
  regularOpeningHours?: { weekdayDescriptions?: string[] }
}

interface GooglePlacesApiResponse {
  places?: GooglePlaceItem[]
  nextPageToken?: string
  error?: { message?: string; status?: string }
}

const PLACES_TEXT_SEARCH_ENDPOINT = 'https://places.googleapis.com/v1/places:searchText'
const PLACES_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.googleMapsUri,places.primaryTypeDisplayName,places.regularOpeningHours.weekdayDescriptions,nextPageToken'

function inferLocaleFromPlace(place: GooglePlaceItem): 'US' | 'UK' | 'ES' {
  const intl = (place.internationalPhoneNumber ?? '').trim()
  if (intl.startsWith('+44')) return 'UK'
  if (intl.startsWith('+34')) return 'ES'
  if (intl.startsWith('+1')) return 'US'

  const addr = (place.formattedAddress ?? '').toLowerCase()
  if (/\b(united kingdom|uk|england|scotland|wales|london)\b/.test(addr)) return 'UK'
  if (/\b(spain|españa|madrid|barcelona|valencia|sevilla)\b/.test(addr)) return 'ES'
  return 'US'
}

export function mapGooglePlaceToLead(
  place: GooglePlaceItem,
  fallbackPracticeArea: string
): MappedPlaceLead {
  const weekdayLines = Array.isArray(place.regularOpeningHours?.weekdayDescriptions)
    ? place.regularOpeningHours.weekdayDescriptions
    : []

  return {
    id: place.id ? `places-${place.id}` : crypto.randomUUID(),
    companyOrFirm: place.displayName?.text?.trim() ?? '',
    contactRole: '',
    fullName: '',
    phone:
      place.nationalPhoneNumber?.trim() ||
      place.internationalPhoneNumber?.trim() ||
      '',
    practiceAreas: place.primaryTypeDisplayName?.text?.trim() || fallbackPracticeArea,
    email: '',
    address: place.formattedAddress?.trim() ?? '',
    website: place.websiteUri?.trim() ?? '',
    hoursOrNotes: weekdayLines.join(' | '),
    sourceUrl: place.googleMapsUri?.trim() ?? '',
    locale: inferLocaleFromPlace(place),
  }
}

export async function searchGooglePlacesLeads(
  params: GooglePlacesSearchRequest,
  apiKey: string,
  options: {
    fetchImpl?: typeof fetch
    sleep?: (ms: number) => Promise<void>
  } = {}
): Promise<{
  ok: boolean
  status: number
  leads: MappedPlaceLead[]
  totalFound: number
  hasMore: boolean
  error?: string
}> {
  const query = params.query.trim()
  const location = params.location.trim()
  const textQuery = location ? `${query} in ${location}` : query

  if (!textQuery) {
    return {
      ok: false,
      status: 400,
      leads: [],
      totalFound: 0,
      hasMore: false,
      error: 'Search query or location is required.',
    }
  }

  const maxLeads = Math.max(1, Math.min(Number(params.maxLeads ?? 20) || 20, 60))
  const fetcher = options.fetchImpl ?? fetch
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  const collected: MappedPlaceLead[] = []
  let pageToken: string | undefined
  let lastNextPageToken: string | undefined

  for (let page = 0; page < 3 && collected.length < maxLeads; page++) {
    if (page > 0 && pageToken) {
      await sleep(2000)
    }

    const pageSize = Math.min(20, maxLeads - collected.length)
    let response: Response
    try {
      response = await fetcher(PLACES_TEXT_SEARCH_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACES_FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery,
          pageSize,
          ...(pageToken ? { pageToken } : {}),
        }),
      })
    } catch (err) {
      return {
        ok: false,
        status: 502,
        leads: collected,
        totalFound: collected.length,
        hasMore: false,
        error: `Google Places network request failed: ${
          err instanceof Error ? err.message : 'Network error'
        }`,
      }
    }

    let payload: GooglePlacesApiResponse
    try {
      payload = (await response.json()) as GooglePlacesApiResponse
    } catch {
      return {
        ok: false,
        status: response.status || 502,
        leads: collected,
        totalFound: collected.length,
        hasMore: false,
        error: `Google Places returned invalid JSON (HTTP ${response.status}).`,
      }
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        leads: collected,
        totalFound: collected.length,
        hasMore: false,
        error:
          payload.error?.message ??
          `Google Places API returned HTTP ${response.status}.`,
      }
    }

    const places = Array.isArray(payload.places) ? payload.places : []
    for (const place of places) {
      if (collected.length >= maxLeads) break
      collected.push(mapGooglePlaceToLead(place, query || 'Business'))
    }

    lastNextPageToken = payload.nextPageToken
    if (!lastNextPageToken || places.length === 0) {
      break
    }
    pageToken = lastNextPageToken
  }

  return {
    ok: true,
    status: 200,
    leads: collected,
    totalFound: collected.length,
    hasMore: Boolean(lastNextPageToken),
  }
}

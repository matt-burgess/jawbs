import { SCHEMA_VERSION, DEFAULT_DEAD_WATER_NORMS, DEFAULT_TIDE_TABLE, migrateJobRecord } from './pipeline.js';
import { normalizeStatus, furthestStageAfter } from './statuses.js';
import { DEFAULT_MODELS, PROVIDERS, defaultModelForProvider } from './models.js';
import {
  DEFAULT_PROFILE, DEFAULT_COMP_TARGETS,
  DEFAULT_WRITING_SAMPLES, DEFAULT_MASTER_RESUME,
  DEFAULT_WORK_LOCATIONS, DEFAULT_WORK_PREFERENCES,
  DEFAULT_PREP_QUESTIONS,
} from './defaults.js';

const KEY_API = 'settings.apiKey';
const KEY_MODELS = 'settings.models';
// Provider choice + per-provider API keys. Only ONE provider is
// active at a time; the aiRouter reads settings.cloudProvider and
// resolves the corresponding key. Legacy: KEY_API stays as the
// Anthropic key so existing installs don't lose their credential
// during the upgrade.
const KEY_CLOUD_PROVIDER = 'settings.cloudProvider';
const KEY_OPENAI_KEY = 'settings.openaiApiKey';
const KEY_GEMINI_KEY = 'settings.geminiApiKey';
const KEY_PROFILE = 'settings.profile';
const KEY_RESUME = 'settings.masterResume';
const KEY_COMP = 'settings.compTargets';
const KEY_SAMPLES = 'settings.writingSamples';
const KEY_LAST_EXPORT = 'settings.lastExportAt';
const KEY_AUTO_ANALYZE = 'settings.autoAnalyzeHighMatch';
const KEY_LINKEDIN_URL = 'settings.linkedInProfileUrl';
const KEY_EMAIL = 'settings.email';
const KEY_PHONE = 'settings.phone';
const KEY_LOCATION = 'settings.location';
const KEY_CANDIDATE_NAME = 'settings.candidateName';
const KEY_CANDIDATE_TAGLINE = 'settings.candidateTagline';
const KEY_WORK_LOCATIONS = 'settings.workLocations';
const KEY_WORK_PREFERENCES = 'settings.workPreferences';
const KEY_KNOWLEDGE_BASE = 'settings.knowledgeBase';
const KEY_LOCAL_MODEL = 'settings.localModel';
const KEY_PREP_QUESTIONS = 'settings.prepQuestions';
const KEY_NEGATIVE_KEYWORDS = 'settings.negativeKeywords';
const KEY_SAVED_SEARCHES = 'settings.savedSearches';
// Recent LinkedIn searches — automatic history separate from the
// user-curated saved list. Populated by the content script whenever a
// /jobs/search page loads with meaningful filters. Capped at 20; dedup
// on canonical URL so revisiting bumps the entry.
const KEY_RECENT_SEARCHES = 'recentSearches';
const RECENT_SEARCHES_MAX = 20;

// Local-LLM feature routing defaults — every feature starts CLOUD (opt-in local).
const DEFAULT_LOCAL_MODEL = {
  enabled: false,
  model: 'qwen2.5:14b-instruct',
  features: {
    fit: false,
    comp: false,
    brief: false,
    coverLetter: false,
    resume: false,
  },
};
const KEY_USAGE = 'usage.lifetime';
const KEY_USAGE_DAILY = 'usage.daily';
const KEY_ACTIVITY = 'log.activity';
const MAX_ACTIVITY = 500;
const DAILY_RETENTION_DAYS = 90;
const KEY_JOB_INDEX = 'jobs.index';
const KEY_JOB_PREFIX = 'job.';

// ---------- Cached context bundle ----------
// Session-stable settings that every analysis reads. Bulk-fetched once, cached
// in memory, and auto-invalidated when any of these keys changes via
// chrome.storage.onChanged. Cuts loadContext() from 9 storage reads to 1 on
// cold and to 0 on subsequent analyses within the same service-worker life.

const CTX_KEYS = [
  'settings.apiKey', 'settings.models', 'settings.profile', 'settings.masterResume',
  'settings.compTargets', 'settings.writingSamples',
  'settings.workLocations', 'settings.workPreferences', 'settings.knowledgeBase',
  'settings.prepQuestions', 'settings.candidateName',
];
let _ctxCache = null;

export async function getContextSettings() {
  if (_ctxCache) return _ctxCache;
  const r = await chrome.storage.local.get(CTX_KEYS);
  _ctxCache = {
    models: { ...DEFAULT_MODELS, ...(r['settings.models'] || {}) },
    profile: typeof r['settings.profile'] === 'string' ? r['settings.profile'] : DEFAULT_PROFILE,
    resume: typeof r['settings.masterResume'] === 'string' ? r['settings.masterResume'] : DEFAULT_MASTER_RESUME,
    comp: { ...DEFAULT_COMP_TARGETS, ...(r['settings.compTargets'] || {}) },
    samples: typeof r['settings.writingSamples'] === 'string' ? r['settings.writingSamples'] : DEFAULT_WRITING_SAMPLES,
    workLocations: Array.isArray(r['settings.workLocations']) ? r['settings.workLocations'] : DEFAULT_WORK_LOCATIONS,
    workPreferences: { ...DEFAULT_WORK_PREFERENCES, ...(r['settings.workPreferences'] || {}) },
    knowledgeBase: typeof r['settings.knowledgeBase'] === 'string' ? r['settings.knowledgeBase'] : '',
    prepQuestions: Array.isArray(r['settings.prepQuestions']) ? r['settings.prepQuestions'] : DEFAULT_PREP_QUESTIONS,
    candidateName: typeof r['settings.candidateName'] === 'string' ? r['settings.candidateName'].trim() : '',
  };
  return _ctxCache;
}

// Fires in every context (SW, options, panel) when any context writes storage,
// so an options-page save propagates to the service worker's cache automatically.
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (CTX_KEYS.some((k) => k in changes)) _ctxCache = null;
  });
}

// ---------- Settings ----------

export async function getApiKey() {
  const r = await chrome.storage.local.get(KEY_API);
  return r[KEY_API] || '';
}
export async function setApiKey(key) {
  await chrome.storage.local.set({ [KEY_API]: key });
}

// Cloud provider: any id in PROVIDERS. Defaults to Anthropic so
// existing installs behave exactly as before.
export async function getCloudProvider() {
  const r = await chrome.storage.local.get(KEY_CLOUD_PROVIDER);
  return PROVIDERS[r[KEY_CLOUD_PROVIDER]] ? r[KEY_CLOUD_PROVIDER] : 'anthropic';
}
export async function setCloudProvider(provider) {
  await chrome.storage.local.set({ [KEY_CLOUD_PROVIDER]: PROVIDERS[provider] ? provider : 'anthropic' });
}

// One key per provider. The first three keep their original storage names.
const providerKeyName = (p) => ({ anthropic: KEY_API, openai: KEY_OPENAI_KEY, gemini: KEY_GEMINI_KEY })[p] || `settings.${p}ApiKey`;
export async function getProviderKey(provider) {
  return (await chrome.storage.local.get(providerKeyName(provider)))[providerKeyName(provider)] || '';
}
export async function setProviderKey(provider, key) {
  if (!PROVIDERS[provider]) return;
  await chrome.storage.local.set({ [providerKeyName(provider)]: key });
}

// The model every feature runs on for a non-Anthropic provider
// (Anthropic uses the per-feature models). Gemini's older setting is
// still read.
export async function getProviderModel(provider) {
  const r = await chrome.storage.local.get([`settings.model.${provider}`, 'settings.geminiModel']);
  return r[`settings.model.${provider}`] || (provider === 'gemini' && r['settings.geminiModel']) || defaultModelForProvider(provider);
}
export async function setProviderModel(provider, id) {
  await chrome.storage.local.set({ [`settings.model.${provider}`]: String(id || '').trim() });
}

export async function getOpenAIKey() {
  const r = await chrome.storage.local.get(KEY_OPENAI_KEY);
  return r[KEY_OPENAI_KEY] || '';
}
export async function setOpenAIKey(key) {
  await chrome.storage.local.set({ [KEY_OPENAI_KEY]: key });
}
export async function getGeminiKey() {
  const r = await chrome.storage.local.get(KEY_GEMINI_KEY);
  return r[KEY_GEMINI_KEY] || '';
}
export async function setGeminiKey(key) {
  await chrome.storage.local.set({ [KEY_GEMINI_KEY]: key });
}

export async function getModels() {
  const r = await chrome.storage.local.get(KEY_MODELS);
  return { ...DEFAULT_MODELS, ...(r[KEY_MODELS] || {}) };
}
export async function setModels(models) {
  await chrome.storage.local.set({ [KEY_MODELS]: models });
}

export async function getProfile() {
  const r = await chrome.storage.local.get(KEY_PROFILE);
  return typeof r[KEY_PROFILE] === 'string' ? r[KEY_PROFILE] : DEFAULT_PROFILE;
}
export async function setProfile(text) {
  await chrome.storage.local.set({ [KEY_PROFILE]: text });
}

export async function getMasterResume() {
  const r = await chrome.storage.local.get(KEY_RESUME);
  return typeof r[KEY_RESUME] === 'string' ? r[KEY_RESUME] : DEFAULT_MASTER_RESUME;
}
export async function setMasterResume(text) {
  await chrome.storage.local.set({ [KEY_RESUME]: text });
}

export async function getCompTargets() {
  const r = await chrome.storage.local.get(KEY_COMP);
  return { ...DEFAULT_COMP_TARGETS, ...(r[KEY_COMP] || {}) };
}
export async function setCompTargets(targets) {
  await chrome.storage.local.set({ [KEY_COMP]: targets });
}

export async function getWritingSamples() {
  const r = await chrome.storage.local.get(KEY_SAMPLES);
  return typeof r[KEY_SAMPLES] === 'string' ? r[KEY_SAMPLES] : DEFAULT_WRITING_SAMPLES;
}
export async function setWritingSamples(text) {
  await chrome.storage.local.set({ [KEY_SAMPLES]: text });
}

export async function getLinkedInProfileUrl() {
  const r = await chrome.storage.local.get(KEY_LINKEDIN_URL);
  return r[KEY_LINKEDIN_URL] || '';
}
export async function setLinkedInProfileUrl(url) {
  await chrome.storage.local.set({ [KEY_LINKEDIN_URL]: url });
}

export async function getContactEmail() {
  const r = await chrome.storage.local.get(KEY_EMAIL);
  return r[KEY_EMAIL] || '';
}
export async function setContactEmail(v) {
  await chrome.storage.local.set({ [KEY_EMAIL]: v });
}

export async function getContactPhone() {
  const r = await chrome.storage.local.get(KEY_PHONE);
  return r[KEY_PHONE] || '';
}
export async function setContactPhone(v) {
  await chrome.storage.local.set({ [KEY_PHONE]: v });
}

export async function getContactLocation() {
  const r = await chrome.storage.local.get(KEY_LOCATION);
  return r[KEY_LOCATION] || '';
}
export async function setContactLocation(v) {
  await chrome.storage.local.set({ [KEY_LOCATION]: v });
}

// Resume header fields — displayed at the top of the generated PDF.
// Name is also used in the generated PDF's filename (fallback to
// 'Candidate' when unset so the download still works). Tagline is
// the one-line positioning statement under the name.
export async function getCandidateName() {
  const r = await chrome.storage.local.get(KEY_CANDIDATE_NAME);
  return r[KEY_CANDIDATE_NAME] || '';
}
export async function setCandidateName(v) {
  await chrome.storage.local.set({ [KEY_CANDIDATE_NAME]: v || '' });
}
export async function getCandidateTagline() {
  const r = await chrome.storage.local.get(KEY_CANDIDATE_TAGLINE);
  return r[KEY_CANDIDATE_TAGLINE] || '';
}
export async function setCandidateTagline(v) {
  await chrome.storage.local.set({ [KEY_CANDIDATE_TAGLINE]: v || '' });
}

export async function getWorkLocations() {
  const r = await chrome.storage.local.get(KEY_WORK_LOCATIONS);
  return Array.isArray(r[KEY_WORK_LOCATIONS]) ? r[KEY_WORK_LOCATIONS] : DEFAULT_WORK_LOCATIONS;
}
export async function setWorkLocations(list) {
  await chrome.storage.local.set({ [KEY_WORK_LOCATIONS]: Array.isArray(list) ? list : [] });
}

export async function getKnowledgeBase() {
  const r = await chrome.storage.local.get(KEY_KNOWLEDGE_BASE);
  return typeof r[KEY_KNOWLEDGE_BASE] === 'string' ? r[KEY_KNOWLEDGE_BASE] : '';
}
export async function setKnowledgeBase(text) {
  await chrome.storage.local.set({ [KEY_KNOWLEDGE_BASE]: text || '' });
}

export async function getPrepQuestions() {
  const r = await chrome.storage.local.get(KEY_PREP_QUESTIONS);
  return Array.isArray(r[KEY_PREP_QUESTIONS]) ? r[KEY_PREP_QUESTIONS] : DEFAULT_PREP_QUESTIONS;
}
export async function setPrepQuestions(list) {
  const clean = Array.isArray(list)
    ? list.map((q) => (typeof q === 'string' ? q.trim() : '')).filter(Boolean)
    : [];
  await chrome.storage.local.set({ [KEY_PREP_QUESTIONS]: clean });
}

// Negative keywords — case-insensitive substring matches applied to
// LinkedIn search-results job cards. A card that matches ANY keyword
// gets dimmed on the page. Empty list = no filtering.
export async function getNegativeKeywords() {
  const r = await chrome.storage.local.get(KEY_NEGATIVE_KEYWORDS);
  return Array.isArray(r[KEY_NEGATIVE_KEYWORDS]) ? r[KEY_NEGATIVE_KEYWORDS] : [];
}
// Dim cards LinkedIn marks Promoted or Applied on search results. Off by default.
const KEY_DIM_PROMOTED_APPLIED = 'settings.dimPromotedApplied';
export async function getDimPromotedApplied() {
  return (await chrome.storage.local.get(KEY_DIM_PROMOTED_APPLIED))[KEY_DIM_PROMOTED_APPLIED] === true;
}
export async function setDimPromotedApplied(on) {
  await chrome.storage.local.set({ [KEY_DIM_PROMOTED_APPLIED]: !!on });
}
export async function setNegativeKeywords(list) {
  const clean = Array.isArray(list)
    ? list.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean)
    : [];
  await chrome.storage.local.set({ [KEY_NEGATIVE_KEYWORDS]: clean });
}

// ---------- Saved LinkedIn searches ----------
// A "saved search" is a full LinkedIn /jobs/search/* URL plus a parsed
// snapshot of its filter params. We keep the URL as source-of-truth so
// LinkedIn URL-schema changes only affect the parser, not stored data.

export async function getSavedSearches() {
  const r = await chrome.storage.local.get(KEY_SAVED_SEARCHES);
  const list = Array.isArray(r[KEY_SAVED_SEARCHES]) ? r[KEY_SAVED_SEARCHES] : [];
  // Self-heal older entries whose URL uses /jobs/search-results/ or
  // LinkedIn's landing-mode params — those don't apply their filters
  // when reopened. Rewrite once, persist, and hand back the fresh
  // list. New entries already flow through runnableSearchUrl on write.
  // A null return from runnableSearchUrl means the stored URL had an
  // unsafe scheme (javascript:, data:, …) — drop the entry entirely so
  // it can never render as an href.
  let dirty = false;
  const fixed = [];
  for (const s of list) {
    if (!s?.url) { fixed.push(s); continue; }
    const clean = runnableSearchUrl(s.url);
    if (!clean) { dirty = true; continue; }
    if (clean === s.url) { fixed.push(s); continue; }
    dirty = true;
    fixed.push({ ...s, url: clean, criteria: parseSearchUrl(clean) });
  }
  if (dirty) await chrome.storage.local.set({ [KEY_SAVED_SEARCHES]: fixed });
  return fixed;
}
export async function addSavedSearch({ name, url }) {
  if (!url) throw new Error('URL required');
  // Normalize on write so the persisted URL always applies its filters
  // when reopened. LinkedIn's /jobs/search-results/ + landing params
  // produce a "chips shown but not applied" state — see runnableSearchUrl.
  const cleanUrl = runnableSearchUrl(url);
  if (!cleanUrl) throw new Error('Only http(s) URLs may be saved as searches.');
  const list = await getSavedSearches();
  const id = `srch_${Date.now().toString(36)}_${Math.floor(Math.random() * 1000).toString(36)}`;
  const entry = {
    id,
    name: (name || '').trim() || defaultSearchName(cleanUrl),
    url: cleanUrl,
    criteria: parseSearchUrl(cleanUrl),
    createdAt: new Date().toISOString(),
    lastRunAt: null,
    lastResultIds: [],
    lastNewCount: 0,
  };
  list.unshift(entry);
  await chrome.storage.local.set({ [KEY_SAVED_SEARCHES]: list });
  return entry;
}
export async function deleteSavedSearch(id) {
  const list = await getSavedSearches();
  const next = list.filter((s) => s.id !== id);
  await chrome.storage.local.set({ [KEY_SAVED_SEARCHES]: next });
  return { ok: true };
}

// ---------- Recent (unsaved) LinkedIn searches ----------

// Canonical form of a LinkedIn search URL used as the dedup key. Sort
// query params so ?a=1&b=2 and ?b=2&a=1 collapse to one entry, and
// strip session-noise params (`origin`, `refresh`, LinkedIn's `spellCorrectionEnabled`)
// that shouldn't create duplicates.
function canonicalSearchUrl(url) {
  try {
    // Normalize path + strip landing params first so /jobs/search-results/
    // and /jobs/search/ collapse to the same canonical key. Without this
    // pre-pass, a visit to search-results wouldn't be recognized as the
    // same as a stored /jobs/search/ saved search.
    const runnable = runnableSearchUrl(url);
    if (!runnable) return url; // dedup keys are best-effort — unsafe schemes fall back to raw
    const u = new URL(runnable);
    const noise = new Set([
      // LinkedIn-side session noise
      'origin', 'refresh', 'spellCorrectionEnabled', 'position', 'pageNum',
      'trk', 'sortBy', 'originToLandingJobPostings',
      // Google Search session/telemetry noise — these change on every
      // visit and would otherwise defeat dedup. Only `q` and `udm`
      // survive as the real identifying signal.
      'sca_esv', 'sxsrf', 'ei', 'uact', 'oq', 'gs_lp', 'sclient', 'jbr',
      'biw', 'bih', 'source', 'iflsig', 'ved', 'bshm', 'aqs', 'client',
      'safe', 'hl', 'gl', 'gws_rd', 'newwindow',
    ]);
    const params = Array.from(u.searchParams.entries())
      .filter(([k]) => !noise.has(k))
      .sort(([a], [b]) => a.localeCompare(b));
    const qs = params.map(([k, v]) => `${k}=${v}`).join('&');
    return `${u.origin}${u.pathname.replace(/\/$/, '')}${qs ? '?' + qs : ''}`;
  } catch { return url; }
}

// Runnable form of a LinkedIn search URL. LinkedIn's `/jobs/search-results/`
// endpoint plus `origin=PREFERENCES_LANDING` + `originToLandingJobPostings`
// puts the page in a "landing" state where the filter chips are
// pre-populated in the UI but NOT applied to the results — the user
// has to open any filter and click "Show results" to trigger a real
// search. Rewriting to `/jobs/search/` and stripping those landing
// params makes the URL actually run its filters when opened.
//
// Preserves genuine params (keywords, geoId, f_*, currentJobId) and
// the original param order so nothing else about the URL changes.
export function runnableSearchUrl(url) {
  try {
    const u = new URL(url);
    // Scheme allowlist — reject `javascript:`, `data:`, `file:`, etc.
    // Without this, an imported backup with a `javascript:` saved-search
    // URL would execute in the extension's origin the first time the
    // user clicked it.
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (/\/jobs\/search-results\/?$/.test(u.pathname)) {
      u.pathname = u.pathname.replace('/jobs/search-results/', '/jobs/search/')
        .replace('/jobs/search-results', '/jobs/search');
    }
    // Landing-mode markers that suppress filter application.
    for (const k of ['origin', 'originToLandingJobPostings', 'refresh', 'trk']) {
      u.searchParams.delete(k);
    }
    return u.toString();
  } catch { return null; }
}

// Cheap scheme guard for any URL we're about to hand to an anchor's
// href or window.open(). Returns the URL unchanged if safe, or '#'
// otherwise. Callers should use this on any URL that originated in
// user-editable storage.
export function safeExternalUrl(url) {
  if (!url) return '#';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') return url;
  } catch { /* fall through */ }
  return '#';
}

export async function getRecentSearches() {
  const r = await chrome.storage.local.get(KEY_RECENT_SEARCHES);
  return Array.isArray(r[KEY_RECENT_SEARCHES]) ? r[KEY_RECENT_SEARCHES] : [];
}

export async function addRecentSearch({ url, name }) {
  if (!url) return;
  // Store the runnable form so clicking a recent entry re-runs the
  // filters instead of landing in LinkedIn's chip-only state. Drop
  // silently when the URL has an unsafe scheme — recent-searches is
  // best-effort background telemetry, not something to error on.
  const cleanUrl = runnableSearchUrl(url);
  if (!cleanUrl) return;
  const canonical = canonicalSearchUrl(cleanUrl);
  const now = new Date().toISOString();
  const entry = {
    canonical,
    url: cleanUrl,
    name: (name || '').trim() || defaultSearchName(cleanUrl),
    criteria: parseSearchUrl(cleanUrl),
    viewedAt: now,
  };
  const list = await getRecentSearches();
  const filtered = list.filter((e) => e.canonical !== canonical);
  filtered.unshift(entry);
  const next = filtered.slice(0, RECENT_SEARCHES_MAX);
  await chrome.storage.local.set({ [KEY_RECENT_SEARCHES]: next });
  return entry;
}

export async function clearRecentSearches() {
  await chrome.storage.local.set({ [KEY_RECENT_SEARCHES]: [] });
}

// Bump lastRunAt on any saved search whose canonical URL matches.
// Called when the user visits a URL that matches a saved search, or
// clicks "Run" from the Searches tab. Used to power the stale-saved
// nudge (24h+ untouched).
export async function markSavedSearchRun(url) {
  if (!url) return;
  const target = canonicalSearchUrl(url);
  const list = await getSavedSearches();
  let touched = false;
  const next = list.map((s) => {
    if (canonicalSearchUrl(s.url) !== target) return s;
    touched = true;
    return { ...s, lastRunAt: new Date().toISOString() };
  });
  if (touched) await chrome.storage.local.set({ [KEY_SAVED_SEARCHES]: next });
}

// Convenience — for the recent-searches tab, we want the list of
// recents WITHOUT any URL that's already in the saved-search list, so
// the two lists don't visually duplicate each other.
export async function getRecentSearchesFiltered() {
  const [recent, saved] = await Promise.all([getRecentSearches(), getSavedSearches()]);
  const savedSet = new Set(saved.map((s) => canonicalSearchUrl(s.url)));
  return recent.filter((r) => !savedSet.has(r.canonical));
}

// Pull the interesting bits out of a LinkedIn /jobs/search/ URL so the UI
// can render human-readable filter chips. All fields are optional.
export function parseSearchUrl(url) {
  try {
    const u = new URL(url);
    const q = u.searchParams;
    // f_TPR is r<seconds> since posting: r3600 = 1h, r86400 = 24h, r604800 = 7d.
    const m = /^r(\d+)$/.exec(q.get('f_TPR') || '');
    const tprHours = m ? Number(m[1]) / 3600 : null;
    return {
      keywords: q.get('keywords') || '',
      geoId: q.get('geoId') || '',
      distance: q.get('distance') || '',
      tprHours,                          // hours since posting
      inNetwork: q.get('f_JIYN') === 'true',
      easyApply: q.get('f_AL') === 'true',
      workplace: q.get('f_WT') || '',    // 1=on-site 2=remote 3=hybrid (comma-list)
      experience: q.get('f_E') || '',    // 1..6 (comma-list)
      jobType: q.get('f_JT') || '',      // F/P/C/T/I/V/O (comma-list)
    };
  } catch {
    return {};
  }
}

// Detect Google Jobs URLs so the name/canonical/parse layers can
// treat them source-appropriately. Google's jobs experience lives at
// google.com/search with udm=8 or the legacy ibp=htl;jobs.
function isGoogleJobsSearchUrl(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)google\.[a-z.]+$/i.test(u.hostname)) return false;
    if (!/^\/search\/?$/.test(u.pathname)) return false;
    if (u.searchParams.get('udm') === '8') return true;
    if (/htl;\s*jobs/i.test(u.searchParams.get('ibp') || '')) return true;
    return false;
  } catch { return false; }
}

// Compose a human-readable name from parsed criteria. Exported so the
// content-script pill can pre-fill the Save prompt without duplicating
// the mapping logic. Falls back to a generic label if the URL has no
// meaningful filters.
export function defaultSearchName(url) {
  // Google Jobs uses a different param scheme (`q` for keywords, no
  // f_* filters). Derive from `q` and tag as Google Jobs so mixed-
  // source lists disambiguate at a glance.
  if (isGoogleJobsSearchUrl(url)) {
    try {
      const u = new URL(url);
      const q = (u.searchParams.get('q') || '').trim();
      const label = q ? condenseKeywords(q) : 'Google Jobs search';
      return `${label} · Google Jobs`;
    } catch { return 'Google Jobs search'; }
  }
  const c = parseSearchUrl(url);
  const bits = [];
  if (c.keywords) bits.push(condenseKeywords(c.keywords));
  if (c.experience) {
    const map = { 1: 'Intern', 2: 'Entry', 3: 'Associate', 4: 'Mid/Sr', 5: 'Director', 6: 'Exec' };
    const labels = String(c.experience).split(',').map((e) => map[e.trim()]).filter(Boolean);
    if (labels.length) bits.push(labels.join('/'));
  }
  if (c.workplace) {
    const map = { 1: 'On-site', 2: 'Remote', 3: 'Hybrid' };
    const labels = String(c.workplace).split(',').map((w) => map[w.trim()]).filter(Boolean);
    if (labels.length) bits.push(labels.join('/'));
  }
  if (c.tprHours) bits.push(`Past ${windowLabel(c.tprHours)}`);
  if (c.inNetwork) bits.push('In-network');
  if (c.easyApply) bits.push('Easy Apply');
  return bits.join(' · ') || 'Saved search';
}

// 0.25 → "15m", 1 → "1h", 24 → "24h", 168 → "7d".
function windowLabel(hours) {
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

// A LinkedIn search for jobs posted in the last `seconds`, newest first.
export function freshSearchUrl({ keywords, location, seconds }) {
  const u = new URL('https://www.linkedin.com/jobs/search/');
  if (keywords?.trim()) u.searchParams.set('keywords', keywords.trim());
  if (location?.trim()) u.searchParams.set('location', location.trim());
  u.searchParams.set('f_TPR', `r${seconds}`);
  u.searchParams.set('sortBy', 'DD');
  return u.toString();
}

// Condense a LinkedIn keywords string into a short, scannable label.
// Users often stuff long "OR" chains ("Vice President of Software
// Engineering or Senior Director of Engineering or …") into the keyword
// box. Left raw, the resulting saved-search name runs 150+ chars.
//
// Steps:
//   1. Strip employment-type prefix (LinkedIn has structured f_JT filter).
//   2. Drop the "on-site or hybrid or remote" clause when all 3 modes
//      are listed — that's no filter at all.
//   3. Split by " or " into segments; abbreviate common leadership terms
//      (Vice President → VP, Senior → Sr, Director → Dir, etc.); join
//      with " / " for scan-ability.
//
// Content-script + sidebar mirrors of this exist and must stay in sync
// (they can't sync-import from lib/).
export function condenseKeywords(kw) {
  if (!kw) return '';
  let s = String(kw).trim();

  // 1. Strip employment-type prefixes.
  s = s.replace(/^(full[-\s]?time|part[-\s]?time|contract|temporary)\s+/i, '');

  // 2. If the string mentions all three work modes, drop that clause.
  const modeSet = new Set(
    (s.match(/\b(on[-\s]?site|hybrid|remote)\b/gi) || [])
      .map((m) => m.toLowerCase().replace(/[-\s]/g, ''))
  );
  if (modeSet.size >= 3) {
    // Chomp any comma-prefixed "on-site or hybrid or remote" tail.
    s = s.replace(
      /[,;]?\s*(on[-\s]?site|hybrid|remote)(\s+or\s+(on[-\s]?site|hybrid|remote))+\s*/gi,
      ''
    ).trim();
    // Also handle trailing standalone tokens without an "or" chain.
    s = s.replace(/,\s*(on[-\s]?site|hybrid|remote)\s*$/i, '').trim();
    s = s.replace(/[,;]\s*$/, '').trim();
  }

  // 3. Split into "or" segments, abbreviate each, join with slash.
  const parts = s.split(/\s+or\s+/i).map((p) => p.trim()).filter(Boolean);
  const abbreviated = parts.map(abbreviateTitle);
  const out = abbreviated.length > 1 ? abbreviated.join(' / ') : (abbreviated[0] || s);
  return out;
}

function abbreviateTitle(t) {
  return t
    .replace(/\bVice President\b/gi, 'VP')
    .replace(/\bSenior\b/gi, 'Sr')
    .replace(/\bJunior\b/gi, 'Jr')
    .replace(/\bDirector\b/gi, 'Dir')
    .replace(/\bManager\b/gi, 'Mgr')
    .replace(/\bEngineering\b/gi, 'Eng')
    .replace(/\bTechnology\b/gi, 'Tech')
    .replace(/\bSoftware\b/gi, 'SW')
    .replace(/\bProduct\b/gi, 'Prod')
    .replace(/\bOperations\b/gi, 'Ops')
    .replace(/\bAdministrator\b/gi, 'Admin')
    .replace(/\bAdministration\b/gi, 'Admin')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function getLocalModelSettings() {
  const r = await chrome.storage.local.get(KEY_LOCAL_MODEL);
  const stored = r[KEY_LOCAL_MODEL] || {};
  return {
    enabled: !!stored.enabled,
    model: stored.model || DEFAULT_LOCAL_MODEL.model,
    features: { ...DEFAULT_LOCAL_MODEL.features, ...(stored.features || {}) },
  };
}
export async function setLocalModelSettings(patch) {
  const current = await getLocalModelSettings();
  const next = {
    enabled: patch.enabled ?? current.enabled,
    model: patch.model ?? current.model,
    features: { ...current.features, ...(patch.features || {}) },
  };
  await chrome.storage.local.set({ [KEY_LOCAL_MODEL]: next });
  return next;
}

export async function getWorkPreferences() {
  const r = await chrome.storage.local.get(KEY_WORK_PREFERENCES);
  return { ...DEFAULT_WORK_PREFERENCES, ...(r[KEY_WORK_PREFERENCES] || {}) };
}
export async function setWorkPreferences(prefs) {
  await chrome.storage.local.set({ [KEY_WORK_PREFERENCES]: { ...DEFAULT_WORK_PREFERENCES, ...(prefs || {}) } });
}

export async function getAutoAnalyzeEnabled() {
  const r = await chrome.storage.local.get(KEY_AUTO_ANALYZE);
  return r[KEY_AUTO_ANALYZE] === true; // default off: API calls are click-only unless opted in
}
export async function setAutoAnalyzeEnabled(enabled) {
  await chrome.storage.local.set({ [KEY_AUTO_ANALYZE]: !!enabled });
}

export async function getLastExportAt() {
  const r = await chrome.storage.local.get(KEY_LAST_EXPORT);
  return r[KEY_LAST_EXPORT] || null;
}
export async function setLastExportAt(iso) {
  await chrome.storage.local.set({ [KEY_LAST_EXPORT]: iso });
}

// ---------- Usage tracking ----------

export async function addUsage({ model, usage }) {
  if (!usage) return;
  const today = new Date().toISOString().slice(0, 10);
  const r = await chrome.storage.local.get([KEY_USAGE, KEY_USAGE_DAILY]);

  // Lifetime totals
  const lifetime = r[KEY_USAGE] || { calls: 0, inputTokens: 0, outputTokens: 0, byModel: {} };
  lifetime.calls += 1;
  lifetime.inputTokens += usage.input_tokens || 0;
  lifetime.outputTokens += usage.output_tokens || 0;
  const m = lifetime.byModel[model] || { calls: 0, inputTokens: 0, outputTokens: 0 };
  m.calls += 1;
  m.inputTokens += usage.input_tokens || 0;
  m.outputTokens += usage.output_tokens || 0;
  lifetime.byModel[model] = m;

  // Daily buckets — tokens only, cost computed on read via pricing
  const daily = r[KEY_USAGE_DAILY] || {};
  const day = daily[today] || { calls: 0, byModel: {} };
  day.calls += 1;
  const dm = day.byModel[model] || { calls: 0, inputTokens: 0, outputTokens: 0 };
  dm.calls += 1;
  dm.inputTokens += usage.input_tokens || 0;
  dm.outputTokens += usage.output_tokens || 0;
  day.byModel[model] = dm;
  daily[today] = day;

  // Trim to last DAILY_RETENTION_DAYS
  const cutoff = new Date(Date.now() - DAILY_RETENTION_DAYS * 86400_000).toISOString().slice(0, 10);
  for (const d of Object.keys(daily)) if (d < cutoff) delete daily[d];

  await chrome.storage.local.set({ [KEY_USAGE]: lifetime, [KEY_USAGE_DAILY]: daily });
}

export async function getUsage() {
  const r = await chrome.storage.local.get(KEY_USAGE);
  return r[KEY_USAGE] || { calls: 0, inputTokens: 0, outputTokens: 0, byModel: {} };
}

// Returns an array of the last `days` days, oldest → newest, with tokens
// grouped by model per day. Cost is computed by the caller using pricing.
export async function getDailyUsage(days = 30) {
  const r = await chrome.storage.local.get(KEY_USAGE_DAILY);
  const daily = r[KEY_USAGE_DAILY] || {};
  const today = new Date();
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const entry = daily[key];
    out.push({
      date: key,
      calls: entry?.calls || 0,
      byModel: entry?.byModel || {},
    });
  }
  return out;
}

// ---------- Activity log (ring buffer, last 500) ----------

// Cap the length of any string field written to the activity log.
// Anthropic error messages can carry the request body (which may
// include partial header/key fragments in exotic failure paths), and
// scraper failures can carry HTML dumps. Keep it small; the log is
// meant for pipeline diagnosis, not full forensics.
const ACTIVITY_STRING_CAP = 500;
function capActivityStrings(entry) {
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    out[k] = typeof v === 'string' && v.length > ACTIVITY_STRING_CAP
      ? v.slice(0, ACTIVITY_STRING_CAP) + '… (truncated)'
      : v;
  }
  return out;
}

export async function logActivity(entry) {
  const r = await chrome.storage.local.get(KEY_ACTIVITY);
  const log = r[KEY_ACTIVITY] || [];
  log.push({ at: new Date().toISOString(), ...capActivityStrings(entry) });
  if (log.length > MAX_ACTIVITY) log.splice(0, log.length - MAX_ACTIVITY);
  await chrome.storage.local.set({ [KEY_ACTIVITY]: log });
}

export async function getActivity({ limit = MAX_ACTIVITY } = {}) {
  const r = await chrome.storage.local.get(KEY_ACTIVITY);
  return (r[KEY_ACTIVITY] || []).slice(-limit).reverse();
}

export async function clearActivity() {
  await chrome.storage.local.remove(KEY_ACTIVITY);
}

// ---------- Job archive ----------
// Records keyed as `job.<jobId>`, with `jobs.index` holding jobIds for fast enumeration.

async function getJobIndex() {
  const r = await chrome.storage.local.get(KEY_JOB_INDEX);
  return r[KEY_JOB_INDEX] || [];
}
async function setJobIndex(ids) {
  await chrome.storage.local.set({ [KEY_JOB_INDEX]: ids });
}

export async function getJob(jobId) {
  const key = KEY_JOB_PREFIX + jobId;
  const r = await chrome.storage.local.get(key);
  return r[key] || null;
}

// Pure merge — no I/O. Takes existing record (or null) and returns the next
// record to persist. Used by both upsertJob (single-item path) and bulk
// paths like handleBackfill (many jobs, one storage roundtrip).
// Find a probable duplicate of a candidate capture. Used by Google
// Jobs (which aggregates LinkedIn + other boards) to detect that the
// same role was already captured from a different source. Match rule:
// normalized title equal AND normalized company equal — case-insensitive,
// punctuation stripped, common corporate suffixes removed. Optional
// excludeJobId lets a caller skip a specific record.
function normalizeForDedup(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co\.?|limited|gmbh|s\.?a\.?)\.?\b/g, '')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
export async function findProbableDuplicate({ title, company, excludeJobId }) {
  const nt = normalizeForDedup(title);
  const nc = normalizeForDedup(company);
  if (!nt || !nc) return null;
  const jobs = await listJobs();
  for (const j of jobs) {
    if (excludeJobId && j.jobId === excludeJobId) continue;
    const jt = normalizeForDedup(j.posting?.title);
    const jc = normalizeForDedup(j.posting?.company);
    if (jt === nt && jc === nc) return j;
  }
  return null;
}

export function mergeJobRecord(jobId, existing, updates = {}, ops = {}) {
  const now = new Date().toISOString();
  let record;
  if (existing) {
    record = {
      ...existing,
      ...updates,
      jobId,
      updatedAt: now,
      // Lazy source backfill — pre-source-field records inherit
      // 'linkedin' on their next write, so filters and badges work
      // without a one-shot migration.
      source: updates.source || existing.source || 'linkedin',
      posting: { ...(existing.posting || {}), ...(updates.posting || {}) },
      timeline: updates.timeline || existing.timeline || [],
      panel: updates.panel || existing.panel || [],
      tags: updates.tags || existing.tags || [],
      analyses: { ...(existing.analyses || {}), ...(updates.analyses || {}) },
    };
  } else {
    // New records default to `analyzed` — meaning "we looked at this job"
    // (opened Recall, ran an analysis, offer form saved). Status only upgrades
    // to `saved` on LinkedIn's Save click, or `applied` on Apply / Easy Apply.
    record = {
      jobId,
      capturedAt: now, updatedAt: now,
      status: 'analyzed', statusUpdatedAt: now,
      captureSource: 'auto-scrape', postingArchived: false,
      source: 'linkedin', // overwritten by updates.source when passed
      userNotes: '', tags: [],
      timeline: [{ at: now, type: 'captured', note: 'First capture' }],
      panel: [], analyses: {}, posting: {},
      ...updates,
    };
  }
  // Every status move passes through here, so this is where the undo
  // record and the furthest stage are kept: a status entry appended with
  // this write remembers what it replaced (lib/statuses.js#undoTarget).
  let append = ops.appendTimeline || [];
  if (updates.status && normalizeStatus(updates.status) !== normalizeStatus(existing?.status)) {
    record.furthestStage = furthestStageAfter(existing?.furthestStage ?? furthestStageAfter(null, existing?.status || 'analyzed'), updates.status);
    if (existing) {
      append = append.map((e) => ((e.type === 'status-change' || e.type === 'status-auto') && e.previousStatus === undefined
        ? { ...e, previousStatus: existing.status || 'analyzed', previousLinkedInStage: existing.linkedInStage ?? null, previousManualLock: !!existing.manualLock }
        : e));
    }
  }
  // Records written before the Jawboard analytics fields get them on their next write too.
  record = migrateJobRecord(record);
  // Append operations happen after the base merge so callers can express
  // "add one timeline entry" without pre-reading the existing timeline.
  if (append.length) {
    record.timeline = [...(record.timeline || []), ...append];
  }
  return record;
}

export async function upsertJob(jobId, updates = {}, ops = {}) {
  const key = KEY_JOB_PREFIX + jobId;
  // Single roundtrip: fetch the job and the index together.
  const r = await chrome.storage.local.get([key, KEY_JOB_INDEX]);
  const existing = r[key];
  const index = r[KEY_JOB_INDEX] || [];
  const record = mergeJobRecord(jobId, existing, updates, ops);
  const patch = { [key]: record };
  if (!index.includes(jobId)) patch[KEY_JOB_INDEX] = [...index, jobId];
  // Single write: job and (optionally) index in one atomic set.
  await chrome.storage.local.set(patch);
  return record;
}

// One-time schema migration for the Jawboard analytics (lib/pipeline.js):
// adds the new job fields with their defaults, seeds the new settings, and
// records schemaVersion. Idempotent, and never rewrites an existing field.
export async function migrateSchema() {
  const r = await chrome.storage.local.get(['schemaVersion', KEY_JOB_INDEX, 'settings.deadWaterNorms', 'settings.tideTable', 'titleDriftLog']);
  if ((r.schemaVersion || 0) >= SCHEMA_VERSION) return { migrated: false, jobs: 0 };
  const ids = r[KEY_JOB_INDEX] || [];
  const got = ids.length ? await chrome.storage.local.get(ids.map((id) => KEY_JOB_PREFIX + id)) : {};
  const patch = { schemaVersion: SCHEMA_VERSION };
  if (!r['settings.deadWaterNorms']) patch['settings.deadWaterNorms'] = DEFAULT_DEAD_WATER_NORMS;
  if (!r['settings.tideTable']) patch['settings.tideTable'] = DEFAULT_TIDE_TABLE;
  if (!r.titleDriftLog) patch.titleDriftLog = [];
  let jobs = 0;
  for (const id of ids) {
    const rec = got[KEY_JOB_PREFIX + id];
    if (!rec) continue;
    patch[KEY_JOB_PREFIX + id] = migrateJobRecord(rec);
    jobs++;
  }
  await chrome.storage.local.set(patch);
  return { migrated: true, jobs };
}

export async function setJobAnalysis(jobId, feature, data) {
  // upsertJob's own merge handles nested analyses spread; no pre-read needed.
  return upsertJob(jobId, { analyses: { [feature]: data } });
}

export async function updateJobStatus(jobId, newStatus, note) {
  const now = new Date().toISOString();
  return upsertJob(
    jobId,
    // manualLock: a status set in Jawbs holds until the job changes tab on
    // LinkedIn's tracker (lib/statuses.js#resolveTransition).
    { status: newStatus, statusUpdatedAt: now, manualLock: true },
    { appendTimeline: [{ at: now, type: 'status-change', to: newStatus, source: 'jawbs', note: note || `Status → ${newStatus}` }] },
  );
}

export async function addTimelineEntry(jobId, type, note) {
  const now = new Date().toISOString();
  return upsertJob(jobId, {}, { appendTimeline: [{ at: now, type, note }] });
}

// Bulk upsert with a per-item builder. One storage get, one storage set, no
// matter how many jobs. Used by tracker-sync backfill where the old loop did
// ~3 storage reads per job.
//   jobIds: array of jobIds to touch
//   buildRecord: (jobId, existing|null) => next record (or null/undefined to skip)
// Returns array of persisted records (skipped entries omitted).
export async function bulkUpsertJobsWith(jobIds, buildRecord) {
  if (!Array.isArray(jobIds) || !jobIds.length) return [];
  const jobKeys = jobIds.map((id) => KEY_JOB_PREFIX + id);
  const r = await chrome.storage.local.get([...jobKeys, KEY_JOB_INDEX]);
  const index = r[KEY_JOB_INDEX] || [];
  const indexSet = new Set(index);
  const patch = {};
  const records = [];
  for (const id of jobIds) {
    const key = KEY_JOB_PREFIX + id;
    const record = buildRecord(id, r[key] || null);
    if (!record) continue;
    patch[key] = record;
    records.push(record);
    if (!indexSet.has(id)) { indexSet.add(id); index.push(id); }
  }
  if (!records.length) return [];
  patch[KEY_JOB_INDEX] = index;
  await chrome.storage.local.set(patch);
  return records;
}

export async function deleteJob(jobId) {
  const key = KEY_JOB_PREFIX + jobId;
  await chrome.storage.local.remove(key);
  const index = await getJobIndex();
  await setJobIndex(index.filter((id) => id !== jobId));
}

export async function listJobs() {
  const index = await getJobIndex();
  if (!index.length) return [];
  const keys = index.map((id) => KEY_JOB_PREFIX + id);
  const r = await chrome.storage.local.get(keys);
  return index.map((id) => r[KEY_JOB_PREFIX + id]).filter(Boolean);
}

// Batch fetch a specific set of jobs by id. Single storage roundtrip;
// caller sees a { jobId → record } map with missing/unknown ids
// omitted. Used by the LinkedIn-listing decoration path (scan the
// visible cards, ask for the matching records in one go).
export async function bulkGetJobsByIds(jobIds) {
  const uniq = [...new Set((jobIds || []).map(String))].filter(Boolean);
  if (!uniq.length) return {};
  const keys = uniq.map((id) => KEY_JOB_PREFIX + id);
  const r = await chrome.storage.local.get(keys);
  const out = {};
  for (const id of uniq) {
    const rec = r[KEY_JOB_PREFIX + id];
    if (rec) out[id] = rec;
  }
  return out;
}

export async function countJobs() {
  return (await getJobIndex()).length;
}

// ---------- Export / import ----------

// Extra answers for application-form autofill (content/externalFill.js):
// address, links, current role, work authorization. One object so the
// content script reads it in a single get.
const KEY_APPLICATION_PROFILE = 'settings.applicationProfile';
export async function getApplicationProfile() {
  const r = await chrome.storage.local.get(KEY_APPLICATION_PROFILE);
  return r[KEY_APPLICATION_PROFILE] || {};
}
export async function setApplicationProfile(profile) {
  await chrome.storage.local.set({ [KEY_APPLICATION_PROFILE]: profile || {} });
}

// Company-site lookup (lib/freehire.js): on unless switched off. Sends a
// job's title and company to freehire.me when a job is opened.
const KEY_COMPANY_SITE_LOOKUP = 'settings.companySiteLookup';
export async function getCompanySiteLookupEnabled() {
  const r = await chrome.storage.local.get(KEY_COMPANY_SITE_LOOKUP);
  return r[KEY_COMPANY_SITE_LOOKUP] !== false;
}
export async function setCompanySiteLookupEnabled(enabled) {
  await chrome.storage.local.set({ [KEY_COMPANY_SITE_LOOKUP]: !!enabled });
}

// Jawbar display (Settings → System): the save-this-search line is off
// unless switched on; the cost line is on unless switched off.
const KEY_SHOW_SEARCH_BAR = 'settings.showSearchBar';
const KEY_SHOW_COSTS = 'settings.showCosts';
export async function getShowSearchBar() {
  return (await chrome.storage.local.get(KEY_SHOW_SEARCH_BAR))[KEY_SHOW_SEARCH_BAR] === true;
}
export async function getShowCosts() {
  return (await chrome.storage.local.get(KEY_SHOW_COSTS))[KEY_SHOW_COSTS] !== false;
}
export async function setJawbarDisplay({ searchBar, costs }) {
  await chrome.storage.local.set({ [KEY_SHOW_SEARCH_BAR]: !!searchBar, [KEY_SHOW_COSTS]: !!costs });
}

// Strict facts (Settings → AI): tell document prompts to use only
// supplied facts, and regenerate once if the fact guard still flags any.
const KEY_STRICT_FACTS = 'settings.strictFacts';
export async function getStrictFacts() {
  return (await chrome.storage.local.get(KEY_STRICT_FACTS))[KEY_STRICT_FACTS] === true;
}
export async function setStrictFacts(on) {
  await chrome.storage.local.set({ [KEY_STRICT_FACTS]: !!on });
}

// Settings → Documents: resume page limit (1, 2 or 'none'), paper size and
// the default cover letter tone (lib/tones.js).
const KEY_DOCUMENTS = 'settings.documents';
export function normalizeDocumentSettings(v) {
  return {
    pageLimit: v?.pageLimit === 1 || v?.pageLimit === 2 ? v.pageLimit : 'none',
    paper: v?.paper === 'a4' ? 'a4' : 'letter',
    letterTone: ['warm', 'direct', 'formal'].includes(v?.letterTone) ? v.letterTone : 'warm',
    // Resume template: 'classic' (single column) or 'masthead' (dark banner, optional photo).
    template: v?.template === 'masthead' ? 'masthead' : 'classic',
    showHeadshot: v?.showHeadshot === true,
    photoTreatment: v?.photoTreatment === 'grayscale' ? 'grayscale' : 'color',
  };
}
export async function getDocumentSettings() {
  return normalizeDocumentSettings((await chrome.storage.local.get(KEY_DOCUMENTS))[KEY_DOCUMENTS]);
}
export async function setDocumentSettings(v) {
  await chrome.storage.local.set({ [KEY_DOCUMENTS]: normalizeDocumentSettings(v) });
}

// The headshot for the masthead template, a small JPEG data URL.
const KEY_HEADSHOT = 'settings.headshot';
export async function getHeadshot() {
  return (await chrome.storage.local.get(KEY_HEADSHOT))[KEY_HEADSHOT] || '';
}
export async function setHeadshot(dataUrl) {
  if (dataUrl) await chrome.storage.local.set({ [KEY_HEADSHOT]: dataUrl });
  else await chrome.storage.local.remove(KEY_HEADSHOT);
}

// What the masthead template adds to the contact row and the photo spot:
// profile links from Settings and the headshot (only when it is switched on).
export async function getResumeExtras() {
  const [docs, linkedIn, profile] = await Promise.all([getDocumentSettings(), getLinkedInProfileUrl(), getApplicationProfile()]);
  const bare = (u) => String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
  const links = [profile.website, profile.github, linkedIn].filter(Boolean)
    .map((u) => ({ label: bare(u), url: /^https?:/i.test(u) ? u : `https://${u}` }));
  return { links, headshot: docs.showHeadshot ? await getHeadshot() : '', photoTreatment: docs.photoTreatment };
}

export async function exportAll() {
  const jobs = await listJobs();
  const [
    profile, resume, comp, samples, models, usage,
    linkedInProfileUrl, email, phone, location,
    workLocations, workPreferences, knowledgeBase,
    prepQuestions, negativeKeywords, savedSearches,
    autoAnalyzeHighMatch, localModel,
    candidateName, candidateTagline, applicationProfile, companySiteLookup, strictFacts, documents,
  ] = await Promise.all([
    getProfile(), getMasterResume(), getCompTargets(), getWritingSamples(), getModels(), getUsage(),
    getLinkedInProfileUrl(), getContactEmail(), getContactPhone(), getContactLocation(),
    getWorkLocations(), getWorkPreferences(), getKnowledgeBase(),
    getPrepQuestions(), getNegativeKeywords(), getSavedSearches(),
    getAutoAnalyzeEnabled(), getLocalModelSettings(),
    getCandidateName(), getCandidateTagline(), getApplicationProfile(), getCompanySiteLookupEnabled(), getStrictFacts(), getDocumentSettings(),
  ]);
  return {
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    settings: {
      profile, masterResume: resume, compTargets: comp, writingSamples: samples, models,
      linkedInProfileUrl, email, phone, location,
      workLocations, workPreferences, knowledgeBase,
      prepQuestions, negativeKeywords, savedSearches,
      autoAnalyzeHighMatch, localModel,
      candidateName, candidateTagline, applicationProfile, companySiteLookup, strictFacts, documents,
    },
    usage,
    jobs,
    // Note: apiKey deliberately excluded.
  };
}

// Whitelist of top-level fields that an imported job record is
// allowed to bring in. Anything else the attacker adds to a backup
// gets dropped rather than being persisted verbatim. Keep in sync
// with mergeJobRecord's known field set.
const IMPORT_JOB_FIELDS = new Set([
  'jobId', 'url', 'capturedAt', 'updatedAt', 'status', 'statusUpdatedAt',
  'captureSource', 'source', 'via', 'applyLinks', 'googleSearchUrl',
  'postingArchived', 'userNotes', 'tags', 'timeline', 'panel', 'analyses',
  'posting', 'warmth', 'hiringTeam', 'offerDetails', 'interviewRounds',
  'cardText', 'applicationAnswers',
  'linkedInStage', 'manualLock', 'linkedInTracker', 'application', 'outreach', 'companySite', 'furthestStage',
  'documents', 'letterTone',
]);
const IMPORT_POSTING_FIELDS = new Set([
  'title', 'company', 'location', 'workplaceType', 'postedDate',
  'postedSalaryRange', 'employmentType', 'descriptionText',
  'applicantCount', 'isReposted', 'recruiter', 'descriptionSource',
]);
const IMPORT_JOB_HARD_CAP = 5000;
const IMPORT_STRING_HARD_CAP = 30000;   // description text can be long
const IMPORT_ARRAY_HARD_CAP = 500;

// Recursively cap string lengths and array sizes on an imported value
// so a crafted backup can't OOM the extension. Passes objects through
// while pruning obviously abusive entries.
function capValue(v) {
  if (typeof v === 'string') return v.length > IMPORT_STRING_HARD_CAP ? v.slice(0, IMPORT_STRING_HARD_CAP) : v;
  if (Array.isArray(v)) return v.slice(0, IMPORT_ARRAY_HARD_CAP).map(capValue);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = capValue(v[k]);
    return out;
  }
  return v;
}

function sanitizeImportedJob(job) {
  if (!job || typeof job !== 'object') return null;
  const idRaw = job.jobId;
  if (typeof idRaw !== 'string' && typeof idRaw !== 'number') return null;
  const jobId = String(idRaw);
  if (!/^[a-z0-9_.\-]{1,64}$/i.test(jobId)) return null;
  const clean = { jobId };
  for (const k of Object.keys(job)) {
    if (!IMPORT_JOB_FIELDS.has(k)) continue;
    clean[k] = capValue(job[k]);
  }
  if (clean.posting && typeof clean.posting === 'object') {
    const p = clean.posting;
    const cleanP = {};
    for (const k of Object.keys(p)) {
      if (!IMPORT_POSTING_FIELDS.has(k)) continue;
      cleanP[k] = capValue(p[k]);
    }
    clean.posting = cleanP;
  }
  // A backup file is untrusted input: drop link fields that aren't http(s).
  for (const k of ['url', 'googleSearchUrl']) {
    if (clean[k] && safeExternalUrl(clean[k]) === '#') delete clean[k];
  }
  return clean;
}

export async function importAll(data) {
  if (!data || data.exportVersion !== 1) throw new Error('Unsupported export version');
  const s = data.settings || {};
  if (typeof s.profile === 'string') await setProfile(s.profile);
  if (typeof s.masterResume === 'string') await setMasterResume(s.masterResume);
  if (s.compTargets && typeof s.compTargets === 'object') await setCompTargets(s.compTargets);
  if (typeof s.writingSamples === 'string') await setWritingSamples(s.writingSamples);
  if (s.models && typeof s.models === 'object') await setModels(s.models);
  if (typeof s.linkedInProfileUrl === 'string') await setLinkedInProfileUrl(s.linkedInProfileUrl);
  if (typeof s.email === 'string') await setContactEmail(s.email);
  if (typeof s.phone === 'string') await setContactPhone(s.phone);
  if (typeof s.location === 'string') await setContactLocation(s.location);
  if (typeof s.candidateName === 'string') await setCandidateName(s.candidateName);
  if (typeof s.candidateTagline === 'string') await setCandidateTagline(s.candidateTagline);
  if (s.applicationProfile && typeof s.applicationProfile === 'object') await setApplicationProfile(capValue(s.applicationProfile));
  if (typeof s.companySiteLookup === 'boolean') await setCompanySiteLookupEnabled(s.companySiteLookup);
  if (typeof s.strictFacts === 'boolean') await setStrictFacts(s.strictFacts);
  if (s.documents && typeof s.documents === 'object') await setDocumentSettings(s.documents);
  if (Array.isArray(s.workLocations)) await setWorkLocations(s.workLocations);
  if (s.workPreferences && typeof s.workPreferences === 'object') await setWorkPreferences(s.workPreferences);
  if (typeof s.knowledgeBase === 'string') await setKnowledgeBase(s.knowledgeBase);
  if (Array.isArray(s.prepQuestions)) await setPrepQuestions(s.prepQuestions);
  if (Array.isArray(s.negativeKeywords)) await setNegativeKeywords(s.negativeKeywords);
  if (Array.isArray(s.savedSearches)) await chrome.storage.local.set({ [KEY_SAVED_SEARCHES]: s.savedSearches });
  if (typeof s.autoAnalyzeHighMatch === 'boolean') await setAutoAnalyzeEnabled(s.autoAnalyzeHighMatch);
  if (s.localModel && typeof s.localModel === 'object') await setLocalModelSettings(s.localModel);
  const jobList = Array.isArray(data.jobs) ? data.jobs.slice(0, IMPORT_JOB_HARD_CAP) : [];
  const jobs = jobList.map(sanitizeImportedJob).filter(Boolean);
  // One read and one write for the whole archive, not one pair per job.
  const byId = new Map(jobs.map((j) => [j.jobId, j]));
  await bulkUpsertJobsWith([...byId.keys()], (id, existing) => mergeJobRecord(id, existing, byId.get(id)));
  return { imported: jobs.length, skipped: jobList.length - jobs.length };
}

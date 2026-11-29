// The pipeline vocabulary and schema defaults for the Jawboard analytics
// (Pilot Fish, Dead Water, Necropsy, Title Drift, Tide Table, Lateral Line).
// Pure functions, no storage. See lib/store.js#migrateSchema for the one-time
// migration that uses them.
//
// Jawbs' own statuses follow LinkedIn's tracker (lib/statuses.js) and have no
// Screen / Hiring Manager / Final / Offer. Those come from the interview
// rounds and the offer form instead:
//   Applied         status applied or inProgressClickedApply
//   Screen          interviewing, and no round yet or the latest is Recruiter
//   Hiring Manager  latest round Hiring Manager, Technical or Panel
//   Final           latest round Final
//   Offer           an offer recorded (offerDetails.base) or a round outcome "offer"
//   Closed          Scar (archived / notMovingForward); Rejected vs Withdrew is
//                   told apart later, in the Necropsy form
//   Before Applied  captured (analyzed), saved, in-progress draft

import { normalizeStatus } from './statuses.js';

export const SCHEMA_VERSION = 1;

export const STAGES = ['captured', 'saved', 'applied', 'screen', 'hm', 'final', 'offer', 'closed'];

// Days of silence until Dead Water, per stage (and company size where it
// matters). Editable in settings.deadWaterNorms.
export const DEFAULT_DEAD_WATER_NORMS = [
  { stage: 'applied', size: 'small', days: 14, move: 'Let it sink' },
  { stage: 'applied', size: 'other', days: 21, move: 'Let it sink' },
  { stage: 'screen', size: 'any', days: 7, move: 'Open a comparable thread now' },
  { stage: 'hm', size: 'any', days: 10, move: 'One bump with a new angle' },
  { stage: 'final', size: 'any', days: 10, move: 'Ask for a timeline' },
  { stage: 'pilotFish', size: 'any', days: 7, move: 'One bump, then park 30 days' },
];

export const DEFAULT_TIDE_TABLE = { targetOfferDate: null, offsets: { final: 2, hm: 4, screen: 6 } };

// The pipeline stage a job is at now (see the mapping above).
export function pipelineStage(job) {
  const status = normalizeStatus(job?.status);
  const rounds = job?.interviewRounds || [];
  if (job?.offerDetails?.base || rounds.some((r) => /offer/i.test(r?.outcome || ''))) return 'offer';
  if (status === 'archived' || status === 'notMovingForward') return 'closed';
  if (status === 'interviewing') {
    const type = String(rounds[rounds.length - 1]?.type || '').trim().toLowerCase();
    if (type === 'final') return 'final';
    if (type === 'hiring manager' || type === 'technical' || type === 'panel') return 'hm';
    return 'screen';
  }
  if (status === 'applied' || status === 'inProgressClickedApply') return 'applied';
  if (status === 'saved' || status === 'inProgressDraft') return 'saved';
  return 'captured';
}

const latest = (...times) => times.filter(Boolean).map((t) => Date.parse(t)).filter(Number.isFinite).sort((a, b) => b - a)[0];
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

// When the current stage began, as best the record says.
function stageStartedAt(job, stage) {
  if (stage === 'screen' || stage === 'hm' || stage === 'final') {
    const roundAt = latest(...(job.interviewRounds || []).map((r) => r?.at || r?.date));
    if (roundAt) return iso(roundAt);
  }
  return job.statusUpdatedAt || job.updatedAt || job.capturedAt || null;
}

// Every new field, with its default, added only where the record lacks it.
// Never deletes or rewrites an existing field, so running it twice changes
// nothing the second time.
export function migrateJobRecord(job) {
  if (!job || typeof job !== 'object') return job;
  const out = { ...job };
  const stage = pipelineStage(job);
  const set = (k, v) => { if (out[k] === undefined) out[k] = v; };
  set('pilotFish', null);
  set('approach', 'unknown');
  set('companySize', null);
  set('necropsy', null);
  set('rawTitle', job.posting?.title || '');
  set('stageHistory', [{ stage, at: stageStartedAt(job, stage) }]);
  // Silence is measured from the last sign of activity: applying, a status move
  // or an interview round. Not updatedAt, which every re-scrape bumps.
  set('lastContactAt', iso(latest(job.application?.appliedAt, job.statusUpdatedAt, ...(job.interviewRounds || []).map((r) => r?.at || r?.date))) || job.capturedAt || null);
  return out;
}

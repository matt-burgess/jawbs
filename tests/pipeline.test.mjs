import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineStage, migrateJobRecord } from '../lib/pipeline.js';

const job = (extra = {}) => ({ jobId: '1', status: 'saved', capturedAt: '2026-09-01T00:00:00Z', statusUpdatedAt: '2026-09-02T00:00:00Z', posting: { title: 'Director' }, ...extra });

test('Jawbs statuses and rounds map onto the pipeline stages', () => {
  assert.equal(pipelineStage(job({ status: 'analyzed' })), 'captured');
  assert.equal(pipelineStage(job({ status: 'inProgressDraft' })), 'saved');
  assert.equal(pipelineStage(job({ status: 'inProgressClickedApply' })), 'applied');
  assert.equal(pipelineStage(job({ status: 'interviewing' })), 'screen');
  assert.equal(pipelineStage(job({ status: 'interviewing', interviewRounds: [{ type: 'Recruiter' }] })), 'screen');
  assert.equal(pipelineStage(job({ status: 'interviewing', interviewRounds: [{ type: 'Recruiter' }, { type: 'Hiring Manager' }] })), 'hm');
  assert.equal(pipelineStage(job({ status: 'interviewing', interviewRounds: [{ type: 'Technical' }] })), 'hm');
  assert.equal(pipelineStage(job({ status: 'interviewing', interviewRounds: [{ type: 'Final' }] })), 'final');
  assert.equal(pipelineStage(job({ status: 'notMovingForward' })), 'closed');
  assert.equal(pipelineStage(job({ status: 'interviewing', offerDetails: { base: 250000 } })), 'offer');
  assert.equal(pipelineStage(job({ status: 'archived', interviewRounds: [{ outcome: 'Offer made' }] })), 'offer');
});

test('migration adds defaults, seeds history and silence, and changes nothing else', () => {
  const j = job({ status: 'applied', application: { appliedAt: '2026-09-05T00:00:00Z' }, userNotes: 'keep me' });
  const m = migrateJobRecord(j);
  assert.equal(m.approach, 'unknown');
  assert.equal(m.pilotFish, null);
  assert.equal(m.companySize, null);
  assert.equal(m.necropsy, null);
  assert.equal(m.rawTitle, 'Director');
  assert.deepEqual(m.stageHistory, [{ stage: 'applied', at: '2026-09-02T00:00:00Z' }]);
  assert.equal(m.lastContactAt, '2026-09-05T00:00:00.000Z');
  assert.equal(m.userNotes, 'keep me');
  for (const k of Object.keys(j)) assert.deepEqual(m[k], j[k]); // nothing existing rewritten
});

test('migration is idempotent and keeps values already there', () => {
  const j = job({ approach: 'warm', pilotFish: { name: 'Sam' }, stageHistory: [{ stage: 'saved', at: 'x' }], rawTitle: 'VP Eng' });
  const once = migrateJobRecord(j);
  assert.equal(once.approach, 'warm');
  assert.equal(once.rawTitle, 'VP Eng');
  assert.deepEqual(once.stageHistory, [{ stage: 'saved', at: 'x' }]);
  assert.deepEqual(migrateJobRecord(once), once);
});

test('migrateSchema migrates once, seeds settings, and a second run does nothing', async () => {
  const mem = {
    'jobs.index': ['1', '2'],
    'job.1': { jobId: '1', status: 'applied', capturedAt: '2026-09-01T00:00:00Z', statusUpdatedAt: '2026-09-03T00:00:00Z', posting: { title: 'A' }, userNotes: 'n' },
    'job.2': { jobId: '2', status: 'saved', capturedAt: '2026-09-01T00:00:00Z', posting: { title: 'B' } },
  };
  globalThis.chrome = { storage: { local: {
    get: async (k) => (Array.isArray(k) ? Object.fromEntries(k.map((x) => [x, mem[x]])) : { [k]: mem[k] }),
    set: async (o) => Object.assign(mem, o),
  } } };
  const { migrateSchema } = await import('../lib/store.js');
  assert.deepEqual(await migrateSchema(), { migrated: true, jobs: 2 });
  assert.equal(mem.schemaVersion, 1);
  assert.equal(mem['job.1'].approach, 'unknown');
  assert.equal(mem['job.1'].userNotes, 'n');
  assert.equal(mem['settings.tideTable'].offsets.final, 2);
  assert.equal(mem['settings.deadWaterNorms'].length, 6);
  assert.deepEqual(mem.titleDriftLog, []);
  const snap = JSON.stringify(mem);
  assert.deepEqual(await migrateSchema(), { migrated: false, jobs: 0 });
  assert.equal(JSON.stringify(mem), snap);
});

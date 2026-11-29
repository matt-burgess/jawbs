import test from 'node:test';
import assert from 'node:assert/strict';
import { searchJobs } from '../lib/search.js';

const job = (id, title, company, extra = {}) => ({ jobId: id, posting: { title, company, ...extra.posting }, ...extra, posting: { title, company, ...extra.posting } });
const ids = (r) => r.map((x) => x.job.jobId);

test('a word matches where a word begins, not inside other words', () => {
  const jobs = [job('1', 'Go Engineer', 'Acme'), job('2', 'Mortgage Analyst', 'Bank')];
  assert.deepEqual(ids(searchJobs(jobs, 'go')), ['1']);
  assert.deepEqual(ids(searchJobs(jobs, 'gage')), []); // inside a word: no match
  assert.deepEqual(ids(searchJobs(jobs, 'mort')), ['2']); // start of a word: match
});

test('every word must match; title beats description', () => {
  const jobs = [
    job('a', 'Director of Engineering', 'Acme', { posting: { descriptionText: 'platform platform' } }),
    job('b', 'Platform Director', 'Globex'),
    job('c', 'Platform Engineer', 'Initech'),
  ];
  assert.deepEqual(ids(searchJobs(jobs, 'platform director')), ['b', 'a']);
});

test('card text and analysis fields are not searched', () => {
  const noisy = job('n', 'Barista', 'Cafe', { cardText: 'People also viewed: Staff Engineer', analyses: { fit: { result: { gaps: ['staff engineer experience'] } } } });
  assert.deepEqual(ids(searchJobs([noisy], 'staff engineer')), []);
});

test('notes and company are searched', () => {
  const jobs = [job('1', 'Role', 'WellTheory'), job('2', 'Role', 'Other', { userNotes: 'ask about welltheory referral' })];
  assert.deepEqual(ids(searchJobs(jobs, 'welltheory')).sort(), ['1', '2']);
});

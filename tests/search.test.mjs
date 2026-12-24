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

test('fresh search URL keeps any time window and names it', async () => {
  globalThis.chrome ??= { storage: { local: {} } };
  const { freshSearchUrl, parseSearchUrl, defaultSearchName } = await import('../lib/store.js');
  const url = freshSearchUrl({ keywords: ' Project Manager ', location: 'United States', seconds: 3600 });
  assert.equal(url, 'https://www.linkedin.com/jobs/search/?keywords=Project+Manager&location=United+States&f_TPR=r3600&sortBy=DD');
  assert.equal(parseSearchUrl(url).tprHours, 1);
  assert.equal(defaultSearchName(url), 'Project Mgr · Past 1h');
  assert.match(defaultSearchName(freshSearchUrl({ keywords: 'PM', seconds: 900 })), /Past 15m$/);
  assert.match(defaultSearchName(freshSearchUrl({ keywords: 'PM', seconds: 604800 })), /Past 7d$/);
});

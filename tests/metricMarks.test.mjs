import test from 'node:test';
import assert from 'node:assert/strict';
import { markMetrics } from '../lib/metricMarks.js';

const bold = (s) => markMetrics(s).filter((r) => r.metric).map((r) => r.text);

test('percentages, K/M suffixes, dollars, multipliers', () => {
  assert.deepEqual(bold('Cut cost 22% and grew to 85K+ users'), ['22%', '85K+']);
  assert.deepEqual(bold('Saved $2M and $1.5M, 12M+ events, 2x faster'), ['$2M', '$1.5M', '12M+', '2x']);
  assert.deepEqual(bold('Raised $1,200,000'), ['$1,200,000']);
});
test('counts', () => {
  assert.deepEqual(bold('Led 6 engineers, saved 3 hours weekly'), ['6', '3']);
});
test('years, date ranges and durations stay plain', () => {
  assert.deepEqual(bold('Since 2021 and 2019-2021'), []);
  assert.deepEqual(bold('Over 10 years of experience, 6 months in'), []);
});
test('plain words, identifiers and punctuation untouched', () => {
  assert.deepEqual(bold('Shipped Q3 FY24 Web3 v2 on S3'), []);
  assert.deepEqual(bold('No numbers here.'), []);
  assert.deepEqual(bold('Grew 5, 6, and 7.'), ['5', '6', '7']);
});
test('runs rejoin to the original text', () => {
  const s = 'In 2021 I led 6 engineers to 22% growth ($2M).';
  assert.equal(markMetrics(s).map((r) => r.text).join(''), s);
});

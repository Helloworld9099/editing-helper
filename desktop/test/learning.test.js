'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const learn = require('../renderer/learning');

test('initial question becomes one-step teaching request', () => {
  const q = learn.question(null, 'How do I animate a zoom?');
  assert.match(q, /one actionable editing step/);
  assert.match(q, /Never assume you can see my screen/);
  assert.ok(q.endsWith('How do I animate a zoom?'));
});
test('followup includes original goal, latest response and new learner report', () => {
  const first = learn.advance(null, 'Animate a zoom', 'Select Transform.');
  const next = learn.question(first, 'Done');
  assert.match(next, /Goal: Animate a zoom/);
  assert.match(next, /Last tutor reply: Select Transform/);
  assert.match(next, /Learner report: Done/);
  const second = learn.advance(first, 'Done', 'Add a keyframe.');
  assert.equal(second.goal, first.goal);
  assert.equal(second.lastReply, 'Add a keyframe.');
});
test('maximum inputs and long replies stay within the API limit', () => {
  const q = 'q'.repeat(learn.limit(null));
  assert.ok(learn.question(null, q).length <= 1000);
  const previous = learn.advance(null, q, 'first step ' + 'x'.repeat(1200) + ' report back');
  const update = 'a'.repeat(learn.limit(previous));
  const followup = learn.question(previous, update);
  assert.ok(followup.length <= 1000);
  assert.ok(followup.includes('first step'));
  assert.ok(followup.includes('report back'));
  assert.ok(followup.endsWith(update));
});
test('blank and overlong learning inputs are rejected without silent truncation', () => {
  assert.throws(() => learn.question(null, ' '), RangeError);
  assert.throws(() => learn.question(null, 'a'.repeat(learn.limit(null) + 1)), RangeError);
});

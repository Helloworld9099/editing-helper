/* Guided, bounded lesson context for the existing coach API. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.editingLearn = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const FIRST_LIMIT = 700;
  const FOLLOWUP_LIMIT = 300;
  const RULES = 'Learn mode: explain why, give one actionable editing step, then wait for my report. Adapt to my progress; give hints if stuck. At the end, set a short independent practice task. Never assume you can see my screen or that I completed a step.';
  function excerpt(value, max) {
    const text = String(value ?? '').trim();
    if (text.length <= max) return text;
    // Keep the beginning and end of long replies without splitting surrogate pairs.
    const front = Math.floor((max - 3) * 0.65);
    return text.slice(0, front).replace(/[\uD800-\uDBFF]$/, '') + '...' +
      text.slice(-(max - 3 - front)).replace(/^[\uDC00-\uDFFF]/, '');
  }
  function limit(session) { return session ? FOLLOWUP_LIMIT : FIRST_LIMIT; }
  function question(session, input) {
    const q = String(input ?? '').trim();
    if (!q || q.length > limit(session)) throw new RangeError('Invalid lesson question length');
    const result = session
      ? RULES + '\nGoal: ' + excerpt(session.goal, 140) +
        '\nLast tutor reply: ' + excerpt(session.lastReply, 260) +
        '\nLearner report: ' + q
      : RULES + '\nGoal: ' + q;
    if (result.length > 1000) throw new RangeError('Lesson exceeds coach API limit');
    return result;
  }
  function advance(session, input, answer) {
    return { goal: session ? session.goal : String(input).trim(), lastReply: String(answer) };
  }
  return Object.freeze({ limit, question, advance });
});

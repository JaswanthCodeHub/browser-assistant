import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeScreenshot, checkHealth, fixture, runPractice } from './workflow.mjs';

const snapshot = {session: 'S', tab: 'T', document: 'D', url: fixture.url, text: fixture.text};
const correct = {status: 200, body: {
  answer_verified: true, answer_agreement: true,
  results: JSON.stringify([{type: 'mcq', question: fixture.question, answer: fixture.answer}])
}};
const ok = {status: 200, body: {status: 'ok', version: 'fixture'}};
const noWait = async () => {};
const execute = overrides => runPractice({
  observe: async () => snapshot, analyze: async () => correct, progress: noWait, ...overrides
});

test('reports a plan, completed evidence, and zero submissions', async () => {
  const order = [];
  const report = await execute({
    observe: async () => { order.push('observe'); return snapshot; },
    analyze: async body => {
      order.push('backend');
      assert.equal(body.require_answer_agreement, true);
      assert.equal(body.verify_answer, true);
      return correct;
    },
    progress: async stage => order.push(stage)
  });
  assert.deepEqual(order, ['plan','observe','read','observe','backend','analyze','observe','verify']);
  assert.deepEqual(report.completed, ['read','analyze','verify']);
  assert.deepEqual(report.incomplete, []);
  assert.equal(report.status, 'verified');
  assert.equal(report.result.answer, 'Option C: 13');
  assert.equal(report.submissions, 0);
});

test('stops before backend on a same-URL document replacement', async () => {
  let reads = 0, calls = 0;
  const report = await execute({observe: async () => ({...snapshot, document: String(++reads)}),
    analyze: async () => { calls++; return correct; }});
  assert.equal(report.reason, 'stale_page');
  assert.equal(calls, 0);
});

test('discards result if question changes on the same page', async () => {
  let reads = 0;
  const report = await execute({observe: async () => (++reads < 3 ? snapshot : {...snapshot, text: 'New question'})});
  assert.equal(report.reason, 'stale_page');
  assert.equal(report.result, undefined);
  assert.deepEqual(report.incomplete, ['verify']);
});

test('401 and 403 are not retried', async () => {
  for (const status of [401,403]) {
    let calls = 0;
    await assert.rejects(checkHealth(async () => { calls++; return {status}; }, {pause: noWait}), {code:'backend_auth_rejected'});
    assert.equal(calls, 1);
  }
});

test('health recovers on a retry and caps failing probes at three', async () => {
  let calls = 0;
  assert.equal((await checkHealth(async () => (++calls === 2 ? ok : {status:503}), {pause:noWait})).attempts, 2);
  calls = 0;
  await assert.rejects(checkHealth(async () => { calls++; return {status:429}; }, {pause:noWait}), {code:'retry_limit_reached'});
  assert.equal(calls, 3);
});

test('cancelled run discards a late reply from a noncooperative provider', async () => {
  const controller = new AbortController();
  let reads = 0;
  const r = await execute({signal: controller.signal, observe: async () => { reads++; return snapshot; },
    analyze: async () => { controller.abort(); return correct; }});
  assert.equal(r.reason, 'cancelled');
  assert.equal(r.result, undefined);
  assert.equal(reads, 2);
});

test('an unconfirmed result or wrong answer is never silently accepted', async () => {
  const a = await execute({analyze: async () => ({...correct, body: {...correct.body, answer_agreement:false}})});
  assert.equal(a.reason, 'answer_unconfirmed');
  const b = await execute({analyze: async () => ({...correct, body: {...correct.body, results: correct.body.results.replace('C: 13', 'D: 14')}})});
  assert.equal(b.reason, 'fixture_answer_mismatch');
});

test('analysis failures are not automatically reissued', async () => {
  let calls = 0;
  const r = await execute({analyze: async () => { calls++; return {status:503}; }});
  assert.equal(r.status, 'stopped');
  assert.equal(calls, 1);
});

test('supplied image passes bounded validation and goes to the vision route without answer text', async () => {
  await assert.rejects(analyzeScreenshot(async () => assert.fail(), 'https://example.com/image.png'), {code:'invalid_screenshot'});
  const result = await analyzeScreenshot(async (path, {body}) => {
    assert.equal(path, '/solve-vision');
    assert.equal(body.require_answer_agreement, true);
    assert.equal(body.text, '');
    return correct;
  }, 'data:image/png;base64,AAAA');
  assert.equal(result.answer, fixture.answer);
});

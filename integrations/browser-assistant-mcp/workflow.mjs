const question = 'What is 6 + 7?';
export const fixture = Object.freeze({
  url: 'about:blank',
  question,
  text: question + '\nA. 11\nB. 12\nC. 13\nD. 14',
  answer: 'Option C: 13'
});

export class Stopped extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function live(signal) {
  if (signal?.aborted)
    throw new Stopped(signal.reason?.name === 'TimeoutError' ? 'deadline_exceeded' : 'cancelled');
}

export function samePage(a, b) {
  return Boolean(a && b && a.session && a.tab && a.document &&
    ['session', 'tab', 'document', 'url', 'text'].every(k => a[k] === b[k]));
}

export function isFixture(s) {
  return samePage(s, s) && s.url === fixture.url && s.text === fixture.text;
}

export async function checkHealth(request, {signal, pause}) {
  for (let i = 1; i <= 3; i++) {
    live(signal);
    let r;
    try { r = await request('/health', {signal}); }
    catch (error) {
      live(signal);
      if (!(error instanceof Stopped && error.code === 'transport_failure')) throw error;
      r = {status: 503};
    }
    live(signal);
    if (r.status === 200 && r.body?.status === 'ok' && typeof r.body?.version === 'string')
      return {status: 'ok', version: r.body.version, attempts: i};
    if (r.status === 401 || r.status === 403) throw new Stopped('backend_auth_rejected');
    if (![408, 429, 502, 503, 504].includes(r.status)) throw new Stopped('health_unverified');
    if (i < 3) await pause(250 * i, signal);
  }
  throw new Stopped('retry_limit_reached');
}

export function checkResult(r) {
  if (r.status === 401 || r.status === 403) throw new Stopped('backend_auth_rejected');
  if (r.status !== 200 || r.body?.answer_verified !== true || r.body?.answer_agreement !== true)
    throw new Stopped('answer_unconfirmed');
  let items;
  try { items = JSON.parse(r.body.results); }
  catch { throw new Stopped('answer_unconfirmed'); }
  const item = Array.isArray(items) && items.length === 1 ? items[0] : null;
  if (item?.type !== 'mcq' || item?.question?.trim?.() !== fixture.question ||
      item?.answer?.trim?.() !== fixture.answer)
    throw new Stopped('fixture_answer_mismatch');
  return {question: fixture.question, answer: fixture.answer, evidence: 'backend agreement + fixture answer key'};
}

export async function analyzeScreenshot(request, image, signal) {
  live(signal);
  if (typeof image !== 'string' || image.length > 2_800_000 ||
      !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))
    throw new Stopped('invalid_screenshot');
  const r = await request('/solve-vision', {signal, body: {
    url: 'https://example.com/', text: '', image, practice_type: 'mcq',
    verify_answer: true, require_answer_agreement: true, allow_overview: false
  }});
  live(signal);
  return {...checkResult(r), evidence: 'backend agreement + fixture answer key (not proof of image provenance)'};
}

export async function runPractice({observe, analyze, progress, signal}) {
  const report = {goal: 'Verify one synthetic practice answer without submitting anything',
    completed: [], incomplete: ['read', 'analyze', 'verify']};
  const stage = async (name, done) => {
    live(signal);
    if (done) {
      report.completed.push(name);
      report.incomplete = report.incomplete.filter(s => s !== name);
    }
    await progress(name);
    live(signal);
  };
  try {
    await stage('plan');
    const start = await observe();
    live(signal);
    if (!isFixture(start)) throw new Stopped('fixture_not_verified');
    await stage('read', true);
    const before = await observe();
    live(signal);
    if (!samePage(start, before)) throw new Stopped('stale_page');
    const result = await analyze({url: 'https://example.com/', text: before.text,
      practice_type: 'mcq', verify_answer: true, require_answer_agreement: true}, signal);
    await stage('analyze', true);
    const after = await observe();
    live(signal);
    if (!samePage(before, after)) throw new Stopped('stale_page');
    const verified = checkResult(result);
    await stage('verify', true);
    return {...report, status: 'verified', result: verified, submissions: 0};
  } catch (error) {
    let code = error instanceof Stopped ? error.code : 'tool_failed';
    if (signal?.aborted) {
      try { live(signal); } catch (e) { code = e.code; }
    }
    return {...report, status: 'stopped', reason: code, submissions: 0};
  }
}

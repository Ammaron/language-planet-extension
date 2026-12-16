// Free swaps in real Chromium, against a local mock API only: one paragraph with
// 60 sentences of the same Chinese word plus a second word, so answers for one
// batch arrive while other batches of the same paragraph are still waiting. The
// mock's free rules approve everything except "Goodbye", whose paid validator
// is down. Checks: every free word swaps, none waits behind the paid lane, the
// rate stays under the server's, and text added later swaps too.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.LANGSLY_PLAYWRIGHT_MODULE || 'playwright');
const { prepareExtension, assertUsingMock, removeExtensionCopy } = require('./prepare-extension.cjs');

const extensionPath = prepareExtension(path.resolve(__dirname, '../../dist/chrome'));
const outputPath = path.resolve(process.env.LANGSLY_SMOKE_OUTPUT || path.resolve(__dirname, '../../output/playwright/vp-free-swaps'));
const profilePath = path.resolve(outputPath, 'profile');

function row(id, term, trigger) {
  const reading = { citation: ['nǐ', 'hǎo'], spoken: null, tone_note: '' };
  const measureWords = { countable: null, items: [] };
  return {
    id, term, translation: trigger, term_language: 'zh-Hans', term_script: 'Hans', search_language: 'en', part_of_speech: 'phrase',
    source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [], pronunciation_audio: `/media/${id}.mp3`,
    validation_version: 2, reading, measure_words: measureWords, pinyin_stage: 'hidden', example_sentence: '', example_translation: '', meaning_key: '',
    zh_target: { version: 1, reading, measure_words: measureWords, gloss: trigger, usage_note: 'Note.', chunk: null, review: { state: 'approved' } },
  };
}
const WORDS = [row('c-hello', '你好', 'hello'), row('c-thanks', '谢谢', 'thank you'), row('c-bye', '再见', 'goodbye')];
const TERMS = Object.fromEntries(WORDS.map(word => [word.id, word.term]));
const COUNT = 60;
const ONE_PARAGRAPH = Array.from({ length: COUNT }, (_, i) => `Hello to reader ${i}, and then thank you for number ${i}.`).join(' ');
const PAID = Array.from({ length: 5 }, (_, i) => `<p class="paid">Goodbye to reader ${i}.</p>`).join('');
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Greetings in everyday English</title></head><body><main>
${PAID}<p id="dense">${ONE_PARAGRAPH}</p>
</main></body></html>`;

const seenItems = [];
let validationRequests = 0;
const requestTimes = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const json = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (url.pathname === '/article') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  } else if (url.pathname === '/api/lessons/vocabpass/whitelist/') json(200, []);
  else if (url.pathname === '/api/lessons/vocabpass/words/') {
    json(200, { source_language: 'en', source_language_ready: true, zh_target_enabled: true, free_only_checks: true, validation_versions: [2], words: WORDS, count: WORDS.length });
  } else if (url.pathname === '/api/lessons/vocabpass/disambiguate/') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      validationRequests += 1;
      const payload = JSON.parse(body);
      seenItems.push(...payload.items);
      requestTimes.push(Date.now());
      const results = payload.items.map(item => {
        const id = item.candidate_ids[0];
        const keep = reason => ({ item_id: item.item_id, validation_version: 2, decision: 'keep', reason, method: 'validation_v2' });
        if (id === 'c-bye') return keep(item.free_only ? 'needs_paid_check' : 'validator_unavailable');
        return { item_id: item.item_id, validation_version: 2, decision: 'replace', replacement_text: TERMS[id], vocabulary_ids: [id], method: 'free:rules-1' };
      });
      setTimeout(() => json(200, { validation_version: 2, results }), 150);
    });
  } else if (url.pathname.startsWith('/api/lessons/vocabpass/')) json(200, { success: true });
  else { response.writeHead(404); response.end(); }
});

(async () => {
  fs.rmSync(profilePath, { recursive: true, force: true });
  fs.mkdirSync(outputPath, { recursive: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const apiBase = `http://127.0.0.1:${port}/api`;
  let context;
  try {
    context = await chromium.launchPersistentContext(profilePath, {
      executablePath: process.env.LANGSLY_CHROMIUM_EXECUTABLE || undefined,
      headless: true,
      viewport: { width: 900, height: 1400 },
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 20000 });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.x`;
    await worker.evaluate(async () => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const { apiBase: current } = await browser.storage.local.get('apiBase');
        if (current && current !== LEGACY_DEFAULTS.apiBase) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Extension default API migration did not complete');
    });
    await worker.evaluate(async ({ token, apiBase }) => browser.storage.local.set({
      authToken: token, apiBase, frontendUrl: 'https://langsly.com', extensionSourceLanguage: 'en',
      difficulty: 'normal', rotation_salt: 'local-smoke', syncStatus: 'syncing',
    }), { token, apiBase });
    await assertUsingMock(worker, apiBase);
    await worker.evaluate(() => syncVocabulary());
    const stored = await worker.evaluate(async () => browser.storage.local.get(['vocabWords', 'syncStatus']));
    assert.equal(stored.syncStatus, 'success');
    assert.equal(stored.vocabWords.length, WORDS.length);

    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/article`);
    const started = Date.now();
    await page.waitForFunction(count => document.querySelectorAll('#dense .lp-zh-island').length >= count, COUNT * 2, { timeout: 25000 });
    const elapsed = Date.now() - started;
    const dense = await page.locator('#dense').innerText();
    assert.doesNotMatch(dense, /hello|thank you/i);
    assert.equal(await page.locator('#dense .lp-validation-pending').count(), 0);

    // The paid validator is down: those words wait in English, at most two at a time.
    assert.equal(await page.locator('.paid .lp-zh-island').count(), 0);
    assert.ok(await page.locator('.paid .lp-validation-pending').count() <= 2);
    assert.ok(seenItems.filter(item => !item.free_only).every(item => item.candidate_ids[0] === 'c-bye'));

    // Text that arrives later swaps as well, although the paid lane is waiting.
    await page.evaluate(() => {
      const p = document.createElement('p');
      p.id = 'later';
      p.textContent = 'Hello once more. Thank you for waiting.';
      document.querySelector('main').prepend(p);
    });
    await page.waitForFunction(() => document.querySelectorAll('#later .lp-zh-island').length === 2, null, { timeout: 10000 });
    // Each free question was asked once, at no more than about one request a second.
    const free = seenItems.filter(item => item.free_only).map(item => JSON.stringify([item.matched_text, item.sentence, item.match_offset]));
    assert.equal(new Set(free).size, free.length);
    assert.ok(validationRequests <= 14, `${validationRequests} requests`);
    await page.screenshot({ path: path.resolve(outputPath, 'free-swaps.png'), fullPage: true });
    console.log(JSON.stringify({ passed: true, browser: 'Chromium', validationRequests, elapsed, items: seenItems.length, gaps: requestTimes.slice(1).map((time, index) => time - requestTimes[index]) }));
  } finally {
    if (context) await context.close();
    await new Promise(resolve => server.close(resolve));
    removeExtensionCopy(extensionPath);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

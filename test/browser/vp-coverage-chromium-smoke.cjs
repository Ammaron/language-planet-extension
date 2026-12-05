// 0.2.16 coverage in real Chromium, against a local mock API only. A Spanish
// page with a paragraph of about 2,000 characters (0.2.15 sent nothing from any
// block over 500) and a sentence whose first candidate the mock refuses (0.2.15
// spent the sentence on it). Checks: the long paragraph's words are sent with
// their own sentences and swap; the refused word is asked once and never again,
// the next word in its sentence swaps, and the reader never sees a word change twice.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.LANGSLY_PLAYWRIGHT_MODULE || 'playwright');
const { prepareExtension, assertUsingMock, removeExtensionCopy } = require('./prepare-extension.cjs');

const extensionPath = prepareExtension(path.resolve(__dirname, '../../dist/chrome'));
const outputPath = path.resolve(process.env.LANGSLY_SMOKE_OUTPUT || path.resolve(__dirname, '../../output/playwright/vp-coverage'));
const profilePath = path.resolve(outputPath, 'profile');

const row = (id, term, trigger) => ({
  id, term, translation: trigger, search_language: 'es', term_language: 'en', part_of_speech: 'noun',
  source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [], pronunciation_audio: null,
  validation_version: 2, example_sentence: '', example_translation: '', meaning_key: '',
});
const WORDS = [row('w-sunday', 'Sunday', 'domingo'), row('w-dog', 'dog', 'perro'), row('w-book', 'book', 'libro'), row('w-house', 'house', 'casa')];
const TERMS = Object.fromEntries(WORDS.map(word => [word.id, word.term]));
// Sentences with no learner word in them, about 80 characters each.
const FILLER = 'La tarde era tranquila y el viento soplaba suave sobre las colinas del valle. ';
const LONG = `${FILLER.repeat(13)}El domingo fuimos al parque con los vecinos. ${FILLER.repeat(12)}Mi perro duerme mucho.`;
// Two single candidates (a word that is not glue keeps them apart): libro, then casa.
const RETRY = 'Ese libro es viejo; la casa es nueva.';
const RETRY_SHOWN = 'Ese libro es viejo; la house es nueva.';
const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Artículo</title></head><body><main>
<p id="long">${LONG}</p>
<p id="retry">${RETRY}</p>
</main></body></html>`;

const seenItems = [];
let validationRequests = 0;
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
    json(200, { source_language: 'es', source_language_ready: true, validation_versions: [2], words: WORDS, count: WORDS.length });
  } else if (url.pathname === '/api/lessons/vocabpass/disambiguate/') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      validationRequests += 1;
      const payload = JSON.parse(body);
      seenItems.push(...payload.items);
      // "libro" is refused (a final keep), everything else is approved.
      json(200, { validation_version: 2, results: payload.items.map(item => {
        const id = item.candidate_ids[0];
        if (id === 'w-book') return { item_id: item.item_id, validation_version: 2, decision: 'keep', reason: 'none_fit', method: 'free:rules-2' };
        return { item_id: item.item_id, validation_version: 2, decision: 'replace', replacement_text: TERMS[id], vocabulary_ids: [id], method: 'free:rules-2' };
      }) });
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
      authToken: token, apiBase, frontendUrl: 'https://langsly.com', extensionSourceLanguage: 'es',
      difficulty: 'normal', rotation_salt: 'local-smoke', syncStatus: 'syncing',
    }), { token, apiBase });
    await assertUsingMock(worker, apiBase);
    await worker.evaluate(() => syncVocabulary());
    const stored = await worker.evaluate(async () => browser.storage.local.get(['vocabWords', 'syncStatus']));
    assert.equal(stored.syncStatus, 'success');
    assert.equal(stored.vocabWords.length, WORDS.length);

    const page = await context.newPage();
    // Every text the reader could see in the retry sentence, recorded by the page itself.
    await page.addInitScript(() => {
      window.__retryTexts = [];
      document.addEventListener('DOMContentLoaded', () => {
        const target = document.getElementById('retry');
        const note = () => {
          const text = target.textContent;
          if (window.__retryTexts[window.__retryTexts.length - 1] !== text) window.__retryTexts.push(text);
        };
        note();
        new MutationObserver(note).observe(target, { subtree: true, childList: true, characterData: true });
      });
    });
    await page.goto(`http://127.0.0.1:${port}/article`);
    await page.waitForFunction(() => document.querySelectorAll('.lp-vocab-word').length >= 3, null, { timeout: 20000 });
    // Let any further round finish before judging.
    await page.waitForTimeout(2500);

    // A: the long paragraph's words, each with its own sentence.
    const longText = await page.locator('#long').innerText();
    assert.ok(LONG.length > 1900 && LONG.length < 2100, `the long paragraph is about 2,000 characters (${LONG.length})`);
    assert.match(longText, /El Sunday fuimos al parque con los vecinos\./);
    assert.match(longText, /Mi dog duerme mucho\.$/);
    const sentences = Object.fromEntries(seenItems.map(item => [item.matched_text, item.sentence]));
    assert.equal(sentences.domingo, 'El domingo fuimos al parque con los vecinos.');
    assert.equal(sentences.perro, 'Mi perro duerme mucho.');
    for (const item of seenItems) assert.ok(item.sentence.length <= 500);

    // B: libro refused once, casa sent afterwards and swapped, one swap in the sentence.
    assert.equal(await page.locator('#retry').innerText(), RETRY_SHOWN);
    assert.equal(seenItems.filter(item => item.matched_text === 'libro').length, 1);
    assert.equal(seenItems.filter(item => item.matched_text === 'casa').length, 1);
    assert.equal(await page.locator('#retry .lp-vocab-word').count(), 1);
    const retryTexts = await page.evaluate(() => window.__retryTexts);
    assert.deepEqual(retryTexts, [RETRY, RETRY_SHOWN], 'the reader sees the sentence change once');

    // The page adds the same sentence again: the refused question is not asked again.
    const before = seenItems.length;
    await page.evaluate(sentence => {
      const p = document.createElement('p');
      p.id = 'again';
      p.textContent = sentence;
      document.querySelector('main').appendChild(p);
    }, RETRY);
    await page.waitForFunction(() => document.querySelector('#again .lp-vocab-word'), null, { timeout: 15000 });
    await page.waitForTimeout(1500);
    const added = seenItems.slice(before).map(item => item.matched_text);
    assert.deepEqual(added, ['casa'], 'only the second candidate of the new block is asked');
    await page.screenshot({ path: path.resolve(outputPath, 'coverage.png'), fullPage: true });
    console.log(JSON.stringify({ passed: true, browser: 'Chromium', validationRequests, items: seenItems.map(item => item.matched_text), retryTexts }));
  } finally {
    if (context) await context.close();
    await new Promise(resolve => server.close(resolve));
    removeExtensionCopy(extensionPath);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

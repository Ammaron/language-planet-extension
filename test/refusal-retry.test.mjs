// 0.2.16: a refusal costs neither the sentence nor the word's page use. Until
// 0.2.15 the density budget spent a sentence's one slot (and one of the word's
// three uses) at scan time, before the server answered, so a sentence whose
// first candidate was refused showed nothing even when a later word would have
// swapped. Now a refused candidate gives both back and the next candidate in
// its sentence gets its turn, at most three per sentence; a refused item is
// never asked again; never more than one swap shows in a sentence.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadContentPage, parseHtml } from './zh-mini-dom.mjs';

const word = (id, term, trigger) => ({ id, term, translation: trigger, search_language: 'en', term_language: 'es',
  part_of_speech: 'interjection', source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [],
  pronunciation_audio: null, validation_version: 2 });
const HELLO = word('w-hello', 'hola', 'hello');
const GOODBYE = word('w-goodbye', 'adiós', 'goodbye');
const THANKS = word('w-thanks', 'gracias', 'thanks');
const YES = word('w-yes', 'sí', 'yes');
const WORDS = [HELLO, GOODBYE, THANKS, YES];
const TERMS = { 'w-hello': 'hola', 'w-goodbye': 'adiós', 'w-thanks': 'gracias', 'w-yes': 'sí' };
const plain = value => JSON.parse(JSON.stringify(value));
const validations = loaded => loaded.sent.filter(message => message.type === 'VALIDATE_REPLACEMENTS');
const sentItems = loaded => plain(validations(loaded).flatMap(batch => batch.items.map(item => [item.matched_text, item.sentence])));
const batches = loaded => plain(validations(loaded).map(batch => batch.items.map(item => item.matched_text)));

// Refuses what `refuse(item)` says (a final keep), approves the rest.
function validator(refuse, seen = []) {
  return async items => items.map(item => {
    seen.push(item);
    const id = String(item.candidate_ids[0]);
    if (refuse(item)) return { item_id: item.item_id, validation_version: 2, decision: 'keep', reason: 'none_fit', method: 'free:rules-2' };
    return { item_id: item.item_id, validation_version: 2, decision: 'replace', replacement_text: TERMS[id], vocabulary_ids: [id], method: 'free:rules-2' };
  });
}

async function page(html, refuse, { words = WORDS, rounds = 60, validate } = {}) {
  const loaded = await loadContentPage({ html, words, validate: validate || validator(refuse) });
  await loaded.settle(rounds);
  return loaded;
}

function addBlock(loaded, html) {
  const holder = loaded.document.createElement('div');
  parseHtml(loaded.document, html, holder);
  loaded.document.body.appendChild(holder);
  for (const observer of loaded.observers) observer.callback([{ addedNodes: [holder] }]);
}

test('a refused first candidate frees its sentence: the next candidate is sent and swapped', async () => {
  const loaded = await page('<p>Hello there, friend; goodbye for now.</p>', item => item.matched_text === 'Hello');
  assert.deepEqual(batches(loaded), [['Hello'], ['goodbye']]);
  assert.equal(loaded.document.body.textContent, 'Hello there, friend; adiós for now.');
  assert.equal(loaded.document.querySelectorAll('.lp-validation-pending').length, 0);
});

test('never more than one swap in a sentence: after an approval nothing else in it is sent', async () => {
  const loaded = await page('<p>Hello, friend; goodbye, friend; thanks, friend.</p>', item => item.matched_text === 'Hello');
  // goodbye is approved, so thanks is never asked.
  assert.deepEqual(batches(loaded), [['Hello'], ['goodbye']]);
  assert.equal(loaded.document.body.textContent, 'Hello, friend; adiós, friend; thanks, friend.');
  assert.equal(loaded.document.querySelectorAll('.lp-vocab-word').length, 1);
});

test('a sentence gets at most three attempts', async () => {
  const loaded = await page('<p>Hello, friend; goodbye, friend; thanks, friend; yes, friend.</p>', () => true);
  assert.deepEqual(batches(loaded), [['Hello'], ['goodbye'], ['thanks']]);
  assert.equal(loaded.document.body.textContent, 'Hello, friend; goodbye, friend; thanks, friend; yes, friend.');
});

test('a refusal gives the word its page use back', async () => {
  // 0.2.15 counted the refused "Hello" as one of its three uses, so "Hello four." stayed plain.
  const loaded = await page('<p>Hello one.</p><p>Hello two.</p><p>Hello three.</p><p>Hello four.</p>', item => item.sentence === 'Hello one.');
  assert.deepEqual(sentItems(loaded), [['Hello', 'Hello one.'], ['Hello', 'Hello two.'], ['Hello', 'Hello three.'], ['Hello', 'Hello four.']]);
  assert.equal(loaded.document.body.textContent, 'Hello one.hola two.hola three.hola four.');
});

test('a word the server refuses three times on a page is not tried a fourth time', async () => {
  const html = ['one', 'two', 'three', 'four', 'five'].map(n => `<p>Hello ${n}.</p>`).join('');
  const loaded = await page(html, item => item.matched_text === 'Hello');
  assert.deepEqual(sentItems(loaded), [['Hello', 'Hello one.'], ['Hello', 'Hello two.'], ['Hello', 'Hello three.']]);
  // Other words still have their turn.
  const more = await page(`${html}<p>Goodbye now.</p>`, item => item.matched_text === 'Hello');
  assert.equal(sentItems(more).filter(([text]) => text === 'Hello').length, 3);
  assert.deepEqual(sentItems(more).filter(([text]) => text !== 'Hello'), [['Goodbye', 'Goodbye now.']]);
});

test('a refused candidate is never asked again: not on a rescan, a page mutation or a sync', async () => {
  const seen = [];
  const loaded = await page('<p>Hello there.</p>', () => true, { validate: validator(() => true, seen) });
  assert.equal(seen.length, 1);
  // Rescan: the tab comes back into view.
  for (const handler of loaded.document.listeners.get('visibilitychange')) handler();
  await loaded.settle(40);
  // Sync with nothing new.
  loaded.window.browser.runtime.listener({ type: 'VOCAB_UPDATED', words: WORDS });
  await loaded.settle(40);
  // The page adds the same sentence again.
  addBlock(loaded, '<p>Hello there.</p>');
  await loaded.settle(40);
  // A sync with a new word restores and rescans the page; "Hello there." asks the same question.
  loaded.window.browser.runtime.listener({ type: 'VOCAB_UPDATED', words: [...WORDS, word('w-no', 'no', 'nope')] });
  await loaded.settle(40);
  assert.equal(seen.length, 1);
  assert.equal(loaded.document.body.textContent, 'Hello there.Hello there.');
});

test('the second candidate appears without flicker: the refused word never changes', async () => {
  const snapshots = [];
  const refuse = validator(item => item.matched_text === 'Hello');
  const holder = {};
  const loaded = await loadContentPage({ html: '<p>Hello there, friend; goodbye for now.</p>', words: WORDS, validate: async items => {
    snapshots.push([plain(items.map(item => item.matched_text)), holder.document.body.textContent]);
    return refuse(items);
  } });
  holder.document = loaded.document;
  await loaded.settle(60);
  // While each answer is awaited the page shows its own text (a waiting word
  // has no style); the only change the reader sees is goodbye → adiós, once.
  assert.deepEqual(snapshots, [[['Hello'], 'Hello there, friend; goodbye for now.'], [['goodbye'], 'Hello there, friend; goodbye for now.']]);
  assert.equal(loaded.document.body.textContent, 'Hello there, friend; adiós for now.');
  const styles = await readFile(new URL('../content/content.css', import.meta.url), 'utf8');
  assert.doesNotMatch(styles, /lp-validation-pending/);
});

test('a rejected batch (HTTP 400) is not a refusal: the sentence stays used, as before', async () => {
  const seen = [];
  const loaded = await page('<p>Hello there, friend; goodbye for now.</p>', null, {
    validate: async items => { seen.push(...items); return { results: [], error: 'rejected' }; },
  });
  assert.deepEqual(plain(seen.map(item => item.matched_text)), ['Hello']);
  assert.equal(loaded.document.body.textContent, 'Hello there, friend; goodbye for now.');
});

test('Chinese islands keep their limits: a refused island still uses its sentence', async () => {
  const row = (id, term, trigger) => ({
    id, term, translation: trigger, term_language: 'zh-Hans', term_script: 'Hans', search_language: 'en', part_of_speech: 'adjective',
    source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [], pronunciation_audio: null, validation_version: 2,
    example_sentence: '', example_translation: '', reading: { citation: [...term].map(() => 'x'), spoken: null, tone_note: '' },
    measure_words: { countable: null, items: [] }, pinyin_stage: 'full', meaning_key: '',
    zh_target: { version: 1, reading: { citation: [...term].map(() => 'x'), spoken: null, tone_note: '' }, measure_words: { countable: null, items: [] },
      gloss: trigger, usage_note: 'Note.', chunk: null, review: { state: 'approved' } },
  });
  const seen = [];
  const words = [row('c-gao', '高', 'tall'), row('c-ai', '矮', 'short')];
  const zhTerms = { 'c-gao': '高', 'c-ai': '矮' };
  const loaded = await loadContentPage({ html: '<p>She is tall, he is short.</p>', words, validate: async items => items.map(item => {
    seen.push(item);
    const id = String(item.candidate_ids[0]);
    return id === 'c-gao'
      ? { item_id: item.item_id, validation_version: 2, decision: 'keep', reason: 'none_fit', method: 'test' }
      : { item_id: item.item_id, validation_version: 2, decision: 'replace', replacement_text: zhTerms[id], vocabulary_ids: [id], method: 'test' };
  }) });
  await loaded.settle(60);
  assert.deepEqual(plain(seen.map(item => item.matched_text)), ['tall']);
  assert.equal(loaded.islands().length, 0);
});

test('the attempt and refusal limits are constants in content.js; the island limits are unchanged', async () => {
  const content = await readFile(new URL('../content/content.js', import.meta.url), 'utf8');
  assert.match(content, /const DENSITY_SAME_WORD_LIMIT = 3;/);
  assert.match(content, /const DENSITY_SENTENCE_LIMIT = 1;/);
  assert.match(content, /const DENSITY_SENTENCE_ATTEMPT_LIMIT = 3;/);
  assert.match(content, /const DENSITY_WORD_REFUSAL_LIMIT = 3;/);
  assert.match(content, /const ZH_SCREEN_ISLAND_LIMIT = 10;/);
  assert.match(content, /const ZH_SAME_WORD_LIMIT = 2;/);
  assert.match(content, /const ZH_SCREEN_ATTEMPT_LIMIT = 30;/);
});

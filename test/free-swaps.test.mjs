// Every word the server's free rules approve is swapped, however often it
// appears. Only a question that needs the paid validator (needs_paid_check)
// goes on to the page limits, in a lane of its own.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContentPage, parseHtml } from './zh-mini-dom.mjs';

const spanish = (id, term, trigger) => ({ id, term, translation: trigger, search_language: 'en', term_language: 'es',
  part_of_speech: 'interjection', source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [],
  pronunciation_audio: null, validation_version: 2 });
const SPANISH = [spanish('w-hello', 'hola', 'hello'), spanish('w-goodbye', 'adiós', 'goodbye'), spanish('w-thanks', 'gracias', 'thanks')];

function chinese(id, term, trigger, partOfSpeech = 'adjective') {
  const reading = { citation: [...term].map(() => 'x'), spoken: null, tone_note: '' };
  const measureWords = { countable: null, items: [] };
  return {
    id, term, translation: trigger, term_language: 'zh-Hans', term_script: 'Hans', search_language: 'en',
    part_of_speech: partOfSpeech, source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [],
    pronunciation_audio: 'https://api.example.test/media/clip.mp3', validation_version: 2, example_sentence: '', example_translation: '',
    reading, measure_words: measureWords, pinyin_stage: 'hidden', meaning_key: '',
    zh_target: { version: 1, reading, measure_words: measureWords, gloss: trigger, usage_note: 'Note.', chunk: null, review: { state: 'approved' } },
  };
}
const CHINESE = [chinese('c-hello', '你好', 'hello', 'interjection'), chinese('c-thanks', '谢谢', 'thank you', 'phrase'),
  chinese('c-three', '三', 'three', 'number'), chinese('c-books', '书', 'books', 'noun')];
const TERMS = Object.fromEntries([...SPANISH, ...CHINESE].map(word => [word.id, word.term]));

const keep = (item, reason) => ({ item_id: item.item_id, validation_version: 2, decision: 'keep', reason, method: 'test' });
const swap = item => ({ item_id: item.item_id, validation_version: 2, decision: 'replace',
  replacement_text: TERMS[item.candidate_ids[0]], vocabulary_ids: [String(item.candidate_ids[0])], method: 'free:rules-1' });
const body = loaded => loaded.document.body.textContent;
const paragraphs = list => list.map(text => `<p>${text}</p>`).join('');

async function load(html, words, answer, { rounds = 60, seen = [], storage = { freeOnlyChecks: true } } = {}) {
  const validate = async items => { seen.push(...items); return answer(items); };
  const loaded = await loadContentPage({ html, words, storage, validate, maxTimerMs: 5 });
  await loaded.settle(rounds);
  return Object.assign(loaded, { seen });
}

test('every free word is swapped: no limit per page, per word or per sentence', async () => {
  const html = paragraphs([...Array.from({ length: 30 }, (_, i) => `Hello number ${i}.`), 'Hello, friend; goodbye, friend; thanks, friend; hello, friend.']);
  const loaded = await load(html, SPANISH, items => items.map(swap));
  assert.doesNotMatch(body(loaded), /hello|goodbye|thanks/i);
  assert.equal(loaded.document.querySelectorAll('.lp-vocab-word').length, 34);
  assert.ok(loaded.seen.every(item => item.free_only === true));
});

test('Chinese words have no limit either, and still never touch each other', async () => {
  const loaded = await load(paragraphs([...Array.from({ length: 30 }, (_, i) => `Hello number ${i}.`),
    'Thank you for the note, she wrote, and then said hello.', 'Thank you, hello.']), CHINESE, items => items.map(swap));
  assert.equal(loaded.islands().length, 33);
  assert.match(body(loaded), /谢谢 for the note, she wrote, and then said 你好\./);
  assert.match(body(loaded), /谢谢, hello\.$/);
  // The word its neighbour keeps out is not asked about on later scans.
  const asked = loaded.seen.length;
  for (const handler of loaded.document.listeners.get('visibilitychange')) handler();
  await loaded.settle(40);
  assert.equal(loaded.seen.length, asked);
});

test('a word the free rules refuse is final and is not asked again', async () => {
  const loaded = await load(paragraphs(['Hello one.', 'Goodbye two.']), SPANISH,
    items => items.map(item => (item.matched_text === 'Hello' ? keep(item, 'name_capital') : swap(item))));
  for (const handler of loaded.document.listeners.get('visibilitychange')) handler();
  await loaded.settle(40);
  assert.equal(body(loaded), 'Hello one.adiós two.');
  assert.equal(loaded.seen.length, 2);
});

test('only questions the free rules cannot answer are paid, within the page limits', async () => {
  const html = paragraphs([...Array.from({ length: 8 }, (_, i) => `Hello ${i}.`), ...Array.from({ length: 8 }, (_, i) => `Goodbye ${i}.`)]);
  const loaded = await load(html, SPANISH, items => items.map(item => (
    item.free_only && item.matched_text === 'Hello' ? keep(item, 'needs_paid_check') : swap(item))));
  const paid = loaded.seen.filter(item => !item.free_only);
  assert.equal(paid.length, 3, 'the same word is paid for at most three times on a page');
  assert.ok(paid.every(item => item.matched_text === 'Hello'));
  assert.equal(loaded.document.querySelectorAll('.lp-vocab-word').length, 11);
  assert.equal(loaded.seen.filter(item => item.free_only).length, 16, 'each free question is asked once');
});

for (const [name, words, first, shown] of [['Spanish', SPANISH, 'Goodbye', 'adiós'], ['Chinese', CHINESE, 'Thank you', '谢谢']]) {
  test(`a paid validator that does not answer never holds up free words (${name})`, async () => {
    const loaded = await load(paragraphs(Array.from({ length: 6 }, (_, i) => `Hello ${i}.`)), words, items => {
      if (items.some(item => !item.free_only)) {
        return { results: items.map(item => ({ ...keep(item, 'validator_unavailable'), retryable: true })), retryAfterMs: 300_000 };
      }
      return items.map(item => (item.matched_text === 'Hello' ? keep(item, 'needs_paid_check') : swap(item)));
    });
    assert.ok(loaded.document.querySelectorAll('.lp-validation-pending').length > 0, 'paid questions are waiting');
    const holder = loaded.document.createElement('div');
    parseHtml(loaded.document, paragraphs(Array.from({ length: 12 }, (_, i) => `${first} ${i}.`)), holder);
    loaded.document.body.appendChild(holder);
    for (const observer of loaded.observers) observer.callback([{ addedNodes: [holder] }]);
    await loaded.settle(60);
    assert.equal(holder.textContent, Array.from({ length: 12 }, (_, i) => `${shown} ${i}.`).join(''));
  });
}

test('a counted noun stays in English when its number was already scanned on its own', async () => {
  // "three" is refused and goes back to a text node of its own; "books" must still see it.
  const loaded = await load('<p>She has three books, hello.</p>', CHINESE, items => items.map(item => (
    item.matched_text === 'three' ? keep(item, item.free_only ? 'needs_paid_check' : 'none_fit') : swap(item))));
  assert.equal(body(loaded), 'She has three books, 你好.');
  assert.ok(loaded.seen.every(item => item.matched_text !== 'books'));
});

test('a server without free-only answers keeps the limits for every word', async () => {
  const loaded = await load(paragraphs(Array.from({ length: 8 }, (_, i) => `Hello ${i}.`)), SPANISH, items => items.map(swap), { storage: {} });
  assert.equal(loaded.document.querySelectorAll('.lp-vocab-word').length, 3);
  assert.ok(loaded.seen.every(item => !('free_only' in item)));
});

test('free requests keep a minimum gap, and what arrives meanwhile shares a batch', async () => {
  const { window } = await loadContentPage({ html: '<p>x</p>', words: [], validate: async () => [] });
  const sent = [];
  const queue = window.LangslyRequestCoordinator.createBatchCoordinator({ minGapMs: 80, maxPerWindow: 100,
    send: async items => { sent.push([Date.now(), items.length]); return items; } });
  await queue.request(1);
  await Promise.all([queue.request(2), new Promise(done => setTimeout(done, 20)).then(() => queue.request(3))]);
  assert.deepEqual(sent.map(entry => entry[1]), [1, 2]);
  assert.ok(sent[1][0] - sent[0][0] >= 70);
});

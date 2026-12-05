// 0.2.16: words in long paragraphs get their sentence. Until 0.2.15 a block
// whose text passed 500 characters gave no sentence at all, so no word in a
// long paragraph was ever sent. Now the sentence that is sent is bounded (the
// server's 500-character limit) and so is the work per block (one walk of a
// block per scan batch, blocks up to BLOCK_TEXT_LIMIT characters), not the
// block's length. Every safety check of the old walk stays.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadContentPage, NodeFilter } from './zh-mini-dom.mjs';

const word = (id, term, trigger) => ({ id, term, translation: trigger, search_language: 'en', term_language: 'es',
  part_of_speech: 'interjection', source_forms: [trigger], effective_runtime_triggers: [trigger], searchable_forms: [],
  pronunciation_audio: null, validation_version: 2 });
const HELLO = word('w-hello', 'hola', 'hello');
const GOODBYE = word('w-goodbye', 'adiós', 'goodbye');
const THANKS = word('w-thanks', 'gracias', 'thanks');
const TERMS = { 'w-hello': 'hola', 'w-goodbye': 'adiós', 'w-thanks': 'gracias' };
const candidate = item => String(item.candidate_ids[0]);
const verdict = item => ({ item_id: item.item_id, validation_version: 2, decision: 'replace',
  replacement_text: TERMS[candidate(item)], vocabulary_ids: [candidate(item)], method: 'test' });
const plain = value => JSON.parse(JSON.stringify(value));
const validations = loaded => loaded.sent.filter(message => message.type === 'VALIDATE_REPLACEMENTS');
const sentItems = loaded => plain(validations(loaded).flatMap(batch => batch.items.map(item => [item.matched_text, item.sentence])));

// About 2,000 characters of sentences with no learner word in them.
const FILLER = 'The weather stayed mild for most of the week in the valley. ';
const filler = count => FILLER.repeat(count);

async function page(html, words = [HELLO, GOODBYE, THANKS]) {
  const loaded = await loadContentPage({ html, words, validate: items => items.map(verdict) });
  await loaded.settle();
  return loaded;
}

test('a word in a 2,000-character paragraph is sent with its own sentence, not the block', async () => {
  const text = `${filler(16)}Hello to the new neighbours. ${filler(16)}They said goodbye at noon.`;
  assert.ok(text.length > 1900);
  const loaded = await page(`<p>${text}</p>`);
  assert.deepEqual(sentItems(loaded), [['Hello', 'Hello to the new neighbours.'], ['goodbye', 'They said goodbye at noon.']]);
  assert.match(loaded.document.body.textContent, /hola to the new neighbours\. /);
  assert.match(loaded.document.body.textContent, /They said adiós at noon\.$/);
});

test('words in other text nodes of a long block (after links and bold text) get their sentences', async () => {
  const loaded = await page(`<p>${filler(10)}<a>Hello</a> there, friend. ${filler(10)}<b>Thanks</b> for the visit. ${filler(10)}Goodbye now.</p>`);
  assert.deepEqual(sentItems(loaded), [['Hello', 'Hello there, friend.'], ['Thanks', 'Thanks for the visit.'], ['Goodbye', 'Goodbye now.']]);
});

test('a sentence longer than 500 characters is never sent; the other sentences of the block are', async () => {
  const longSentence = `Hello ${'and on and on, '.repeat(40)}until the end.`;
  assert.ok(longSentence.length > 500);
  const loaded = await page(`<p>${filler(4)}${longSentence} ${filler(4)}Goodbye for now.</p>`);
  assert.deepEqual(sentItems(loaded), [['Goodbye', 'Goodbye for now.']]);
  for (const batch of validations(loaded)) for (const item of batch.items) assert.ok(item.sentence.length <= 500);
});

test('a sentence of exactly 500 characters is sent', async () => {
  const head = 'Hello ';
  const sentence = `${head}${'x'.repeat(500 - head.length - 1)}.`;
  assert.equal(sentence.length, 500);
  const loaded = await page(`<p>${filler(10)}${sentence} ${filler(10)}</p>`);
  assert.deepEqual(sentItems(loaded), [['Hello', sentence]]);
});

test('hidden text anywhere in a long block, even far from the word, sends nothing from the block', async () => {
  for (const hidden of ['<span class="sr-only">Account 1234.</span>', '<span hidden="">Account 1234.</span>', '<span aria-hidden="true">Account 1234.</span>']) {
    const loaded = await page(`<div><p>Hello there. ${filler(30)}${hidden}</p><p>Goodbye now.</p></div>`);
    assert.deepEqual(sentItems(loaded), [['Goodbye', 'Goodbye now.']], hidden);
    assert.doesNotMatch(JSON.stringify(validations(loaded)), /1234/, hidden);
  }
});

test('code, form controls, editable text and nested blocks in a long block still send nothing from it', async () => {
  for (const inner of ['<code>x = 1</code>', '<button>Go</button>', '<span contenteditable="true">Edit me.</span>', '<div>Nested block.</div>']) {
    const loaded = await page(`<div><p>Hello there. ${filler(30)}${inner}</p><p>Goodbye now.</p></div>`);
    assert.deepEqual(sentItems(loaded), [['Goodbye', 'Goodbye now.']], inner);
  }
});

test('a restored long block re-swaps every sentence: swapped words read as their page text', async () => {
  const loaded = await page(`<p>Hello one. ${filler(20)}Goodbye two. ${filler(20)}Thanks three.</p>`);
  assert.equal(validations(loaded).length, 1);
  loaded.window.browser.runtime.listener({ type: 'VOCAB_UPDATED', words: [HELLO, GOODBYE, THANKS, word('w-yes', 'sí', 'yes')] });
  await loaded.settle();
  assert.equal(validations(loaded).length, 2);
  assert.deepEqual(plain(validations(loaded)[1].items.map(item => [item.matched_text, item.sentence])),
    [['Hello', 'Hello one.'], ['Goodbye', 'Goodbye two.'], ['Thanks', 'Thanks three.']]);
});

test('a block over the block text limit gives no sentence', async () => {
  const loaded = await page(`<p>Hello there. ${filler(180)}</p><p>Goodbye now.</p>`);
  assert.ok(loaded.document.querySelector('p').textContent.length > 10_000);
  assert.deepEqual(sentItems(loaded), [['Goodbye', 'Goodbye now.']]);
});

test('each block is walked once per scan batch, not once per match', async () => {
  // Ten text nodes in one block, each with a learner word in its own sentence.
  const parts = Array.from({ length: 10 }, (_, index) => `<b>Hello</b> number ${index}. ${filler(3)}`).join('');
  const loaded = await loadContentPage({ html: `<p>${parts}</p>`, words: [HELLO], validate: items => items.map(verdict) });
  const block = loaded.document.querySelector('p');
  let blockWalks = 0;
  const create = loaded.document.createTreeWalker.bind(loaded.document);
  loaded.document.createTreeWalker = (root, whatToShow, filter) => {
    if (root === block && whatToShow === (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)) blockWalks += 1;
    return create(root, whatToShow, filter);
  };
  await loaded.settle();
  // Three of the ten are sent (three uses of one word per page); every match
  // asked for its sentence, and the block was read once.
  assert.equal(sentItems(loaded).length, 3);
  assert.equal(blockWalks, 1);
});

test('the bounds are constants in content.js, and the old 500-character block bound is gone', async () => {
  const content = await readFile(new URL('../content/content.js', import.meta.url), 'utf8');
  assert.match(content, /const BLOCK_TEXT_LIMIT = 10_000;/);
  assert.match(content, /const SENTENCE_TEXT_LIMIT = 500;/);
  assert.doesNotMatch(content, /combined\.length > 500/);
});

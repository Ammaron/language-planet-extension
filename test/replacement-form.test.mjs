// The server may answer with text that is not the row's own term: "an" for the
// row "a", "years" for the row "year" (server round 4). The page shows the text
// as it comes; the popup shows "años → years"; the Listen button speaks the
// shown text with the browser voice rather than play the row's recording.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContentPage } from './zh-mini-dom.mjs';

const AUDIO = 'https://api.example.test/media/year.mp3';
const YEAR = { id: 'w-year', term: 'year', translation: 'año', search_language: 'es', term_language: 'en', part_of_speech: 'noun',
  source_forms: ['año', 'años'], effective_runtime_triggers: ['año', 'años'], searchable_forms: [], pronunciation_audio: AUDIO, validation_version: 2 };

async function page(html, replacement) {
  const loaded = await loadContentPage({ html, words: [YEAR], validate: async items => items.map(item => ({
    item_id: item.item_id, validation_version: 2, decision: 'replace', replacement_text: replacement(item),
    vocabulary_ids: ['w-year'], method: 'free:rules-2' })) });
  await loaded.settle();
  return loaded;
}
const swapped = loaded => loaded.document.querySelectorAll('.lp-vocab-word');

test('text that is not the row term is shown as it comes, without the row recording', async () => {
  const loaded = await page('<p>Vivió diez años en Lima.</p>', () => 'years');
  assert.equal(loaded.document.body.textContent, 'Vivió diez years en Lima.');
  const state = loaded.privateState.get(swapped(loaded)[0]);
  assert.equal(state.translation, 'years');
  assert.equal(state.audioUrl, '');
  assert.equal(state.shownForm, true);
});

test('the row term itself, or only its case changed, keeps the recording', async () => {
  for (const [html, shown] of [['<p>Un año en Lima.</p>', 'year'], ['<p>Año nuevo en Lima.</p>', 'Year']]) {
    const loaded = await page(html, () => shown);
    const state = loaded.privateState.get(swapped(loaded)[0]);
    assert.equal(state.translation, shown, html);
    assert.equal(state.audioUrl, AUDIO, html);
    assert.equal(state.shownForm, false, html);
  }
});

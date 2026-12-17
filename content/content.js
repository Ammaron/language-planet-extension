/**
 * Content Script — DOM scanning, word replacement, and popup UI.
 * Runs on every page, processes text nodes and replaces matched vocabulary.
 */
/* global browser, VocabMatcher, VocabPopup, GrammarRules, LangslyRequestCoordinator, LangslyHosts */

// ─── Sensitive Page Exclusion ────────────────────
// Banking, card, health, webmail, chat and private-document sites come from the
// bundled list in shared/hosts.js (exact host or dot-suffix, plus label rules).

function _pageHasPasswordFields() {
  return document.querySelectorAll('input[type="password"]').length > 0;
}

function _pageRequiresImmediateExclusion() {
  if (/^(chrome|about|moz-extension):\/\//.test(window.location.href)) return true;
  if (_pageHasPasswordFields()) return true;
  const host = window.location.hostname.toLowerCase();
  const path = window.location.pathname.toLowerCase();
  if (/\/(login|signin|sign-in|oauth|authorize|checkout|payment|patient|legal)(\/|$)/i.test(path)) return true;
  return LangslyHosts.isSensitivePage(host, path);
}

async function shouldExcludePage() {
  // Baseline exclusions are mandatory and cannot be disabled.
  if (_pageRequiresImmediateExclusion()) return true;

  // User-configurable blocklist
  const { sensitiveBlocklist = [] } = await browser.storage.local.get('sensitiveBlocklist');
  const host = window.location.hostname.toLowerCase();
  if (LangslyHosts.matchesAnyDomain(host, sensitiveBlocklist)) return true;
  return false;
}

// Wrap everything in an async IIFE so page-safety changes can be reevaluated.
(async () => {

  // ─── Main Extension Logic ────────────────────────

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'CODE', 'PRE', 'KBD', 'SAMP',
  'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'NOSCRIPT',
  'SVG', 'MATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME',
]);

// Hidden text (collapsed menus, screen-reader-only spans, templates, aria-hidden
// regions) is never scanned and never sent as sentence context.
const HIDDEN_SELECTOR = '[hidden],[aria-hidden="true"],template,.sr-only,.visually-hidden,.screen-reader-text,.screen-reader-only';
function elementIsHidden(element) {
  if (!element) return true;
  if (element.closest(HIDDEN_SELECTOR)) return true;
  // display: contents elements have no box of their own; judge the nearest one that does.
  let boxed = element;
  while (boxed && boxed.parentElement && typeof window.getComputedStyle === 'function'
    && window.getComputedStyle(boxed).display === 'contents') boxed = boxed.parentElement;
  if (typeof boxed.checkVisibility === 'function') {
    if (!boxed.checkVisibility({ checkVisibilityCSS: true })) return true;
  } else if (typeof boxed.getClientRects === 'function' && boxed.getClientRects().length === 0) {
    return true;
  }
  // Visually-hidden clipping: a 1px (or smaller) box that still holds text.
  if (typeof boxed.getBoundingClientRect === 'function') {
    const box = boxed.getBoundingClientRect();
    if (box && box.width <= 1 && box.height <= 1) return true;
  }
  return false;
}

const LP_PROCESSED = 'data-lp-processed';
const LP_CLASS = 'lp-vocab-word';
let privateState = globalThis.LangslyPrivateState || new WeakMap();
globalThis.LangslyPrivateState = privateState;
const getPrivate = (element) => privateState.get(element) || {};
// Only elements this script created carry private state. A page that reuses the
// lp-* class names is never flattened, re-rendered or sent for validation.
const ownElements = (selector, root = document) => [...root.querySelectorAll(selector)].filter(element => privateState.has(element));
const setPrivate = (element, values) => {
  const next = { ...getPrivate(element), ...values };
  privateState.set(element, next);
  return next;
};
const MAX_TEXT_NODES_PER_SCAN = 500;
const MAX_MUTATION_NODES = 200;
const BLOCK_SELECTOR = 'p,li,div,h1,h2,h3,h4,h5,h6,blockquote,td,th,article,section';

// ─── Chinese islands (English pages, reviewed words only) ───
// Islands, not bridges: one reviewed Chinese word or course phrase at a time,
// never composed, and never touching another island or Chinese text.
// The limits are per screenful of text, so a long article or feed keeps showing
// words as the reader goes. Measured in characters read, never in layout, so
// scanning a long page forces no reflows. About 300 English words.
const ZH_TEXT_PER_SCREEN = 1800;
const ZH_SCREEN_ISLAND_LIMIT = 10;
const ZH_SAME_WORD_LIMIT = 2;
// A freed slot lets the screen try again, so rejections alone must not be able
// to send every occurrence on a long page to the paid validator.
const ZH_SCREEN_ATTEMPT_LIMIT = 30;
const ZH_RESCAN_DELAY_MS = 400;
// Chinese words replace reviewed English triggers, so only English text qualifies.
const ENGLISH_LANGUAGE_TAG = /^en(-|$)/i;
const LANGUAGE_SAMPLE_CHARS = 2000;
// How long an unsure page holds Chinese words back while its text loads. After
// that, unsure means allowed, so a short English page still gets its words.
const LANGUAGE_WAIT_MS = 1500;
// New text worth asking the detector about again, while the sample has room.
const LANGUAGE_RECHECK_GROWTH = 50;
const CJK_TEXT = /[\u2e80-\u2fdf\u3000-\u30ff\u3100-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|[\u{20000}-\u{3ffff}]/u;
const BRIDGE_GAP = /^[\s\p{P}\p{S}]*$/u;
const PINYIN_MODES = new Set(['auto', 'always', 'popup']);
let zhPinyinMode = 'auto';
let zhPinyinTaps = {};
function newZhIslandBudget() {
  // reserved: the spans holding a slot (waiting for a verdict or on show).
  // attempts: occurrences tried, per screen.
  // skipped: an occurrence was left out only because every slot was taken.
  // textSeen / countedText / screens: how far through the page's text a block is.
  return {
    reserved: new Set(), attempts: new Map(), skipped: false, sentences: new WeakMap(),
    textSeen: 0, countedText: new WeakSet(), screens: new WeakMap(),
  };
}
let zhIslandBudget = newZhIslandBudget();
let zhForeignPage = false;
// Chinese words wait while the page's language is still being worked out.
let zhLanguageHold = false;
let languageWatching = false;
let languageConfident = false;
let languageNavigating = false;
let languageCheckRun = 0;
let languageTimer = null;
let languageCheckedChars = 0;
let languageNewChars = 0;
let languageHeldNodes = [];
let zhRescanTimer = null;
// In-app navigation changes this without reloading the content script.
const currentBudgetPage = () => String(window.location.href).split('#')[0];
let budgetPage = currentBudgetPage();

function isZhTarget(word) {
  const code = String(word && word.term_language || '').toLowerCase().replace(/_/g, '-');
  return code === 'zh' || code.startsWith('zh-');
}

// Chinese targets sync only for a zh-hans active course; never mix them with
// Spanish islands on the same page.
function vocabularyForPage(words) {
  const list = Array.isArray(words) ? words : [];
  const chinese = list.filter(isZhTarget);
  return chinese.length ? chinese : list;
}

// ─── Automatic page language ─────────────────────
// Learners whose course is taught in Chinese also get a second word list: their
// words as they appear on Simplified Chinese pages (你好 → hello). A page written
// in Simplified Chinese uses that list and every other page keeps the usual one,
// so nobody has to tell the extension what they are reading.
const HAN_CHARS = /\p{Script=Han}/gu;
const JAPANESE_OR_KOREAN = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_LETTERS = /\p{Script=Latin}/gu;
const TRADITIONAL_TAG = /^zh-(?:.*-)?(?:hant|tw|hk|mo)(?:-|$)/i;
const SIMPLIFIED_TAG = /^zh(?:-(?:hans|cn|sg)(?:-.*)?)?$/i;
const CHINESE_PAGE_MIN_HAN = 20;
const CHINESE_PAGE_RECHECKS_MS = [1500, 4000];
let pageUsesChineseList = false;
let chinesePageRecheckTimers = [];

async function pageIsSimplifiedChinese() {
  const tag = String(document.documentElement.getAttribute('lang') || '').trim().replace(/_/g, '-');
  if (TRADITIONAL_TAG.test(tag)) return false;
  if (SIMPLIFIED_TAG.test(tag)) return true;
  // No tag, or a template default such as lang="en": go by the visible text.
  const sample = visibleTextSample();
  const han = (sample.match(HAN_CHARS) || []).length;
  if (han < CHINESE_PAGE_MIN_HAN || JAPANESE_OR_KOREAN.test(sample)) return false;
  // One Han character carries about as much as a short English word.
  if (han * 3 < (sample.match(LATIN_LETTERS) || []).length) return false;
  try {
    const result = await browser.i18n.detectLanguage(sample);
    const top = result && result.isReliable && Array.isArray(result.languages) ? result.languages[0] : null;
    if (top && TRADITIONAL_TAG.test(String(top.language || ''))) return false;
  } catch {
    // No detector: the character counts above decide.
  }
  return true;
}

function chinesePageListOf(zhPageWords) {
  return Array.isArray(zhPageWords) ? zhPageWords : [];
}

// The list this page should match, and whether that is the Chinese-page list.
async function wordsForThisPage(vocabWords, zhPageWords) {
  const zhList = chinesePageListOf(zhPageWords);
  pageUsesChineseList = zhList.length > 0 && await pageIsSimplifiedChinese();
  return pageUsesChineseList ? zhList : (Array.isArray(vocabWords) ? vocabWords : []);
}

async function waitForChinesePage() {
  let waited = 0;
  for (const at of CHINESE_PAGE_RECHECKS_MS) {
    await new Promise(resolve => setTimeout(resolve, at - waited));
    waited = at;
    if (await pageIsSimplifiedChinese()) return true;
  }
  return false;
}

function cancelChinesePageRechecks() {
  for (const timer of chinesePageRecheckTimers) clearTimeout(timer);
  chinesePageRecheckTimers = [];
}

// Pages that fetch their text after opening look empty at first. Look again a
// couple of times, and switch to the Chinese-page list if the text turns out Chinese.
function scheduleChinesePageRechecks(zhPageWords) {
  cancelChinesePageRechecks();
  const zhList = chinesePageListOf(zhPageWords);
  if (pageUsesChineseList || zhList.length === 0) return;
  const generation = lifecycleGeneration;
  chinesePageRecheckTimers = CHINESE_PAGE_RECHECKS_MS.map(delay => setTimeout(async () => {
    if (generation !== lifecycleGeneration || !extensionActive || pageUsesChineseList) return;
    if (!await pageIsSimplifiedChinese()) return;
    if (generation !== lifecycleGeneration || !extensionActive) return;
    cancelChinesePageRechecks();
    pageUsesChineseList = true;
    vocabularySignature = vocabularySignatureOf(zhList);
    cancelValidationRetry();
    vocabularyRevision += 1;
    cancelValidations();
    restoreOriginalPageText();
    stopLanguageWatch();
    matcher = new VocabMatcher(zhList, { rotationSalt });
    processDocument();
  }, delay));
}

function ownBlockText(block) {
  let text = '';
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement || node.parentElement.closest(`[${LP_PROCESSED}]`)) continue;
    text += node.textContent;
  }
  return text;
}

// English text with no Chinese of its own around it: where an island may go at all.
function zhTextAllowed(textNode, context) {
  const parent = textNode.parentElement;
  if (!parent || !context || zhForeignPage || zhLanguageHold) return false;
  const marked = parent.closest('[lang]');
  if (marked && !ENGLISH_LANGUAGE_TAG.test(marked.getAttribute('lang') || '')) return false;
  return !CJK_TEXT.test(ownBlockText(parent.closest(BLOCK_SELECTOR) || parent));
}

// A slot for a question that may cost money. Free questions never come here.
function zhIslandAllowed(textNode, match, context) {
  if (!zhTextAllowed(textNode, context)) return false;
  const parent = textNode.parentElement;
  const block = parent.closest(BLOCK_SELECTOR) || parent;
  const wordId = String(match.word.id);
  const sentenceKey = String(context.sentence);
  const screen = zhScreenOf(block);
  const attempts = zhIslandBudget.attempts.get(screen) || 0;
  if (attempts >= ZH_SCREEN_ATTEMPT_LIMIT) return false;
  const inUse = zhSlotsInUse(screen, wordId);
  if (inUse.screen >= ZH_SCREEN_ISLAND_LIMIT || inUse.word >= ZH_SAME_WORD_LIMIT) {
    zhIslandBudget.skipped = true;
    return false;
  }
  // A sentence stays used after a rejection, so a later scan never asks again.
  const blockSentences = zhIslandBudget.sentences.get(block) || new Set();
  if (blockSentences.has(sentenceKey)) return false;
  zhIslandBudget.attempts.set(screen, attempts + 1);
  blockSentences.add(sentenceKey);
  zhIslandBudget.sentences.set(block, blockSentences);
  return true;
}

function zhScreenOf(block) {
  let screen = zhIslandBudget.screens.get(block);
  if (screen === undefined) {
    screen = Math.floor(zhIslandBudget.textSeen / ZH_TEXT_PER_SCREEN);
    zhIslandBudget.screens.set(block, screen);
  }
  return screen;
}

function countScannedText(textNode, length) {
  if (zhIslandBudget.countedText.has(textNode)) return;
  zhIslandBudget.countedText.add(textNode);
  zhIslandBudget.textSeen += length;
}

function zhSlotsInUse(screen, wordId) {
  const inUse = { screen: 0, word: 0 };
  for (const span of zhIslandBudget.reserved) {
    const state = getPrivate(span);
    if (state.zhScreen !== screen) continue;
    inUse.screen += 1;
    if (String(state.wordId ?? state.components?.[0]) === wordId) inUse.word += 1;
  }
  return inUse;
}

// A page may not say what language it is in, or may say it wrongly. The browser's
// own detector decides, on this device, from the text a person can see: page code
// and hidden text say nothing about that. Only a confident answer of another
// language blocks Chinese words.
function visibleTextSample() {
  const root = document.body;
  if (!root) return '';
  const parts = [document.title || ''];
  let length = parts[0].length;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && length < LANGUAGE_SAMPLE_CHARS; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest(`[${LP_PROCESSED}]`)) continue;
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    if (text.length < 2 || elementIsHidden(parent)) continue;
    parts.push(text);
    length += text.length + 1;
  }
  return parts.join(' ').slice(0, LANGUAGE_SAMPLE_CHARS);
}

async function askLanguageDetector(sample) {
  try {
    const result = await browser.i18n.detectLanguage(sample);
    const top = result && result.isReliable && Array.isArray(result.languages) ? result.languages[0] : null;
    return { confident: !!top, foreign: !!top && !ENGLISH_LANGUAGE_TAG.test(String(top.language || '')) };
  } catch {
    return null;
  }
}

function clearChineseWordsFromPage() {
  if (ownElements('.lp-zh-island, .lp-validation-pending').length === 0) return;
  cancelValidationRetry();
  vocabularyRevision += 1;
  cancelValidations();
  restoreOriginalPageText();
}

async function checkPageLanguage() {
  const run = ++languageCheckRun;
  const sample = visibleTextSample();
  languageCheckedChars = sample.length;
  languageNewChars = 0;
  const answer = await askLanguageDetector(sample);
  if (run !== languageCheckRun) return;
  const wasForeign = zhForeignPage;
  const wasBlocked = zhForeignPage || zhLanguageHold;
  languageConfident = !!answer && answer.confident;
  zhForeignPage = !!answer && answer.foreign;
  const sampleFull = sample.length >= LANGUAGE_SAMPLE_CHARS;
  zhLanguageHold = !!answer && languageTimer !== null
    && (languageNavigating || (!languageConfident && !sampleFull));
  if (!extensionActive) return;
  if (zhForeignPage && !wasForeign) clearChineseWordsFromPage();
  else if (wasBlocked && !zhForeignPage && !zhLanguageHold) releaseHeldPageText();
}

// What arrived during the wait goes first, ahead of older text further up the
// page that may still have sentences unused. Otherwise those would take the slots.
function releaseHeldPageText() {
  for (const node of languageHeldNodes.splice(0)) processNode(node);
  processDocument();
}

function armLanguageTimer() {
  if (languageTimer) clearTimeout(languageTimer);
  languageTimer = setTimeout(() => {
    languageTimer = null;
    languageNavigating = false;
    void checkPageLanguage();
  }, LANGUAGE_WAIT_MS);
}

// After in-app navigation the old page's text is still there for a moment, so
// nothing is decided until the wait is over.
function startLanguageWatch({ navigated = false } = {}) {
  stopLanguageWatch();
  if (!browser.i18n || typeof browser.i18n.detectLanguage !== 'function' || !document.body) return Promise.resolve();
  languageWatching = true;
  languageNavigating = navigated;
  zhLanguageHold = true;
  armLanguageTimer();
  return checkPageLanguage();
}

function stopLanguageWatch() {
  languageCheckRun += 1;
  if (languageTimer) clearTimeout(languageTimer);
  languageTimer = null;
  languageWatching = false;
  languageNavigating = false;
  languageConfident = false;
  languageCheckedChars = 0;
  languageNewChars = 0;
  languageHeldNodes = [];
  zhLanguageHold = false;
  zhForeignPage = false;
}

// Called with new page content before it is scanned, so a late-loading page in
// another language is held back rather than swapped and then cleaned up. Counts
// the new text first: sampling asks the browser for layout, and a page with a
// busy clock or ticker should not pay for that on every change.
function noteNewPageText(nodes) {
  if (!languageWatching || languageCheckedChars >= LANGUAGE_SAMPLE_CHARS) return;
  for (const node of nodes) languageNewChars += (node.textContent || '').length;
  if (languageNewChars < LANGUAGE_RECHECK_GROWTH) return;
  if (!languageConfident) {
    zhLanguageHold = true;
    armLanguageTimer();
  }
  void checkPageLanguage();
}

// A span that left the page (rejected, reverted, or removed by the site) no
// longer holds a slot. Only safe between scans: a span being built is not
// connected until its fragment goes in.
function releaseFinishedZhSlots() {
  for (const span of zhIslandBudget.reserved) {
    if (!span.isConnected) zhIslandBudget.reserved.delete(span);
  }
}

// Text skipped while the slots were taken gets its turn once one is free.
function scheduleZhRescan() {
  if (!zhIslandBudget.skipped || zhRescanTimer) return;
  zhRescanTimer = setTimeout(() => {
    zhRescanTimer = null;
    if (!extensionActive) return;
    zhIslandBudget.skipped = false;
    processDocument();
  }, ZH_RESCAN_DELAY_MS);
}

function cancelZhRescan() {
  if (zhRescanTimer) clearTimeout(zhRescanTimer);
  zhRescanTimer = null;
}

// In-app navigation is a new page for the limits. Used sentences stay used, so
// a header that survives the navigation is not validated again.
function resetBudgetsAfterNavigation() {
  const page = currentBudgetPage();
  if (page === budgetPage) return;
  budgetPage = page;
  zhIslandBudget.reserved = new Set();
  zhIslandBudget.attempts = new Map();
  densityBudget.words = new Map();
  densityBudget.refusals = new Map();
  scheduleZhRescan();
  if (languageWatching) void startLanguageWatch({ navigated: true });
}

// ─── Free first, limits for paid checks only ─────
// Every word near the screen is asked about with free_only: the server answers
// from its free rules and stored decisions and never pays. Everything it
// approves is swapped, however often the word appears. Only a word it answers
// with needs_paid_check goes on to the limits below, as a paid question.
// A server that does not know free_only (the sync reply says so) gets the
// limits for every word, as up to 0.2.16.
const NEEDS_PAID_CHECK = 'needs_paid_check';
let freeChecks = false;
// Questions the free rules could not answer, as the validation request key.
const paidQuestions = new Set();

function plainEvent(event) {
  return document.createTextNode(event.type === 'single' ? event.data.original : event.data.sourceText);
}

function buildPendingSpan(event, text, domain) {
  return event.type === 'single'
    ? buildPendingSingleSpan(event.data, domain, event.context)
    : buildPendingPhraseSpan(event.data, text, domain, event.context);
}

// The span for a free question; plain text when the word may not be swapped
// here; null when only a paid check can decide it.
function buildFreeSpan(event, textNode, text, domain, chineseIsland) {
  const { context } = event;
  if (!context || (chineseIsland && !zhTextAllowed(textNode, context))) return plainEvent(event);
  if (event.type === 'single' && !matcher.fitsSentence(event.data, context.sentence, context.offset)) return plainEvent(event);
  const span = buildPendingSpan(event, text, domain);
  if (!privateState.has(span)) return span;
  const key = validationKeyOf(getPrivate(span));
  if (refusedValidations.has(key)) return plainEvent(event);
  if (paidQuestions.has(key)) return null;
  setPrivate(span, { free: true });
  return span;
}

// The free rules answered: never (remembered, so no later scan asks again), or
// not for free (the block is scanned again, where the paid limits apply).
function noteFreeKeep(span, state, needsPaid) {
  const memory = needsPaid ? paidQuestions : refusedValidations;
  if (memory.size >= REFUSED_VALIDATIONS_LIMIT) return;
  memory.add(validationKeyOf(state));
  if (!needsPaid || !span.parentElement) return;
  densityRescanBlocks.add(span.parentElement.closest(BLOCK_SELECTOR) || span.parentElement);
  scheduleDensityRescan();
}

// ─── Replacement density (paid checks) ───────────
// A learner with "you" in the list should not see every "you" on the page
// swapped: at most DENSITY_SAME_WORD_LIMIT occurrences of one word per page
// and DENSITY_SENTENCE_LIMIT swaps per sentence (a phrase counts as one swap
// and one occurrence of each of its words). Counted at scan time, before a
// span is queued, so a capped occurrence costs no validation budget; reset
// with the page. Chinese targets use the stricter island limits above instead.
//
// A slot is held while its span waits for the server or shows a swap. When the
// server refuses a candidate (a final keep), the candidate gives its sentence
// slot and its word uses back and the next candidate in that sentence gets its
// turn: at most DENSITY_SENTENCE_ATTEMPT_LIMIT per sentence, and a word the
// server has refused DENSITY_WORD_REFUSAL_LIMIT times on this page is not tried
// again on it. A refused question is remembered (refusedValidations) and never
// asked again, whatever rescans the page. Nothing is shown before its answer,
// so a later candidate appears exactly as the first would have: once.
const DENSITY_SAME_WORD_LIMIT = 3;
const DENSITY_SENTENCE_LIMIT = 1;
const DENSITY_SENTENCE_ATTEMPT_LIMIT = 3;
const DENSITY_WORD_REFUSAL_LIMIT = 3;
const DENSITY_RESCAN_DELAY_MS = 400;
// Past this many remembered refusals a refusal holds its slot again, as in
// 0.2.15: a question that cannot be remembered must not be asked twice.
const REFUSED_VALIDATIONS_LIMIT = 5000;
const newDensityBudget = () => ({ words: new Map(), sentences: new WeakMap(), refusals: new Map(), skipped: new Set() });
let densityBudget = newDensityBudget();
// Questions the server refused, as the validation request key. Kept for the
// life of the page, across restores and syncs; cleared when the account signs out.
const refusedValidations = new Set();
let densityRescanTimer = null;
const densityRescanBlocks = new Set();

// The slot an occurrence takes, or null when it is over a limit.
function densityAllowed(textNode, words, context) {
  const parent = textNode.parentElement;
  if (!parent || !context || !context.sentence) return null;
  const block = parent.closest(BLOCK_SELECTOR) || parent;
  const ids = [...new Set(words.map(word => String(word.id)))];
  if (ids.some(id => (densityBudget.refusals.get(id) || 0) >= DENSITY_WORD_REFUSAL_LIMIT)) return null;
  const sentenceKey = String(context.sentence);
  const blockSentences = densityBudget.sentences.get(block) || new Map();
  const sentence = blockSentences.get(sentenceKey) || { held: 0, attempts: 0 };
  if (sentence.attempts >= DENSITY_SENTENCE_ATTEMPT_LIMIT) return null;
  if (ids.some(id => (densityBudget.words.get(id) || 0) >= DENSITY_SAME_WORD_LIMIT) || sentence.held >= DENSITY_SENTENCE_LIMIT) {
    // A refusal elsewhere may free this slot: look at the block again then.
    densityBudget.skipped.add(block);
    return null;
  }
  for (const id of ids) densityBudget.words.set(id, (densityBudget.words.get(id) || 0) + 1);
  sentence.held += 1;
  sentence.attempts += 1;
  blockSentences.set(sentenceKey, sentence);
  densityBudget.sentences.set(block, blockSentences);
  return { budget: densityBudget, words: densityBudget.words, block, sentence, ids };
}

// Gives a slot back. `attempted` keeps the attempt counted (the server answered);
// without it the occurrence never left the page (a question already refused).
function releaseDensity(slot, { attempted }) {
  if (!slot || slot.budget !== densityBudget) return;
  slot.sentence.held = Math.max(0, slot.sentence.held - 1);
  if (!attempted) slot.sentence.attempts = Math.max(0, slot.sentence.attempts - 1);
  // In-app navigation started the word counts over: nothing of this slot is in them.
  if (slot.words !== densityBudget.words) return;
  for (const id of slot.ids) densityBudget.words.set(id, Math.max(0, (densityBudget.words.get(id) || 0) - 1));
}

function validationItemOf(state) {
  return {
    validation_version: state.validationVersion || 2,
    sentence: String(state.sentence || ''),
    matched_text: state.original,
    match_offset: Number(state.offset),
    candidate_ids: state.candidates,
    component_ids: state.components,
    component_candidate_ids: state.componentCandidates,
    proposed_replacement: state.proposed,
    source_language: state.sourceLanguage,
    target_language: state.targetLanguage,
    phrase: state.phrase,
  };
}
const validationKeyOf = state => JSON.stringify(validationItemOf(state));

// The server refused this span's question: remember it, give the slot back and
// let the sentence (and anything the slot kept out) try again shortly.
function noteRefusal(span, state) {
  const slot = state.densitySlot;
  if (!slot || slot.budget !== densityBudget || refusedValidations.size >= REFUSED_VALIDATIONS_LIMIT) return;
  refusedValidations.add(validationKeyOf(state));
  for (const id of slot.ids) densityBudget.refusals.set(id, (densityBudget.refusals.get(id) || 0) + 1);
  releaseDensity(slot, { attempted: true });
  densityRescanBlocks.add(slot.block);
  for (const block of densityBudget.skipped) densityRescanBlocks.add(block);
  densityBudget.skipped.clear();
  scheduleDensityRescan();
}

function scheduleDensityRescan() {
  if (densityRescanTimer) return;
  densityRescanTimer = setTimeout(() => {
    densityRescanTimer = null;
    const blocks = [...densityRescanBlocks];
    densityRescanBlocks.clear();
    if (!extensionActive) return;
    for (const block of blocks) if (block.isConnected) processNode(block);
  }, DENSITY_RESCAN_DELAY_MS);
}

function cancelDensityRescan() {
  if (densityRescanTimer) clearTimeout(densityRescanTimer);
  densityRescanTimer = null;
  densityRescanBlocks.clear();
}

function recentTapCount(wordId) {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return (Array.isArray(zhPinyinTaps[wordId]) ? zhPinyinTaps[wordId] : []).filter(time => time > weekAgo).length;
}

// Pinyin ruby follows the server's SRS stage and the learner's mode. Two or
// more taps on a word within 7 days step it back toward full pinyin.
function effectivePinyinStage(word) {
  if (zhPinyinMode === 'popup') return 'hidden';
  if (zhPinyinMode === 'always') return 'full';
  const order = ['full', 'faded', 'hidden'];
  let index = Math.max(0, order.indexOf(word.pinyin_stage || 'full'));
  if (recentTapCount(String(word.id)) >= 2) index = Math.max(0, index - 1);
  return order[index];
}

function rubySyllables(word) {
  const reading = word.reading || (word.zh_target && word.zh_target.reading) || {};
  const citation = Array.isArray(reading.citation) ? reading.citation : [];
  const spoken = Array.isArray(reading.spoken) ? reading.spoken : null;
  // The reviewer chooses whether 一/不 show their spoken (sandhi) tone.
  return [...String(word.term || '')].map((char, index) => (
    reading.ruby === 'spoken' && spoken && ['一', '不'].includes(char) ? spoken[index] : citation[index]
  ) || '');
}

function renderChineseIsland(span, word) {
  span.textContent = '';
  span.setAttribute('lang', 'zh-Hans');
  span.setAttribute('translate', 'no');
  const stage = effectivePinyinStage(word);
  span.setAttribute('data-lp-pinyin', stage);
  if (stage === 'hidden') {
    span.textContent = word.term;
    return;
  }
  const ruby = document.createElement('ruby');
  ruby.className = stage === 'faded' ? 'lp-pinyin lp-pinyin-faded' : 'lp-pinyin';
  const syllables = rubySyllables(word);
  [...String(word.term)].forEach((char, index) => {
    ruby.appendChild(document.createTextNode(char));
    const rt = document.createElement('rt');
    rt.textContent = syllables[index];
    ruby.appendChild(rt);
  });
  span.appendChild(ruby);
}

// The learner reported this swap: their page goes back to its own word, and the
// same question is not asked again. The server keeps it that way on later visits.
function revertReported(span) {
  if (!span.parentNode || !privateState.has(span)) return;
  if (refusedValidations.size < REFUSED_VALIDATIONS_LIMIT) refusedValidations.add(validationKeyOf(getPrivate(span)));
  span.parentNode.replaceChild(document.createTextNode(getPrivate(span).original || span.textContent), span);
}
if (VocabPopup.onReported) VocabPopup.onReported(revertReported);

function revertIsland(island) {
  if (!island.parentNode) return;
  // Its neighbour keeps it out of this sentence for good: do not ask again.
  if (refusedValidations.size < REFUSED_VALIDATIONS_LIMIT) refusedValidations.add(validationKeyOf(getPrivate(island)));
  island.parentNode.replaceChild(document.createTextNode(getPrivate(island).original || island.textContent), island);
  scheduleZhRescan();
}

// Leftmost island wins. Whitespace and punctuation between two islands, or
// between an island and existing Chinese text, still make a bridge.
function enforceNoBridges(island) {
  const block = island.parentElement && (island.parentElement.closest(BLOCK_SELECTOR) || island.parentElement);
  if (!block) return;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.classList.contains('lp-zh-island') && privateState.has(node)) return NodeFilter.FILTER_ACCEPT;
        if (node.classList.contains('lp-validation-pending') && privateState.has(node)) return NodeFilter.FILTER_SKIP;
        return node.hasAttribute(LP_PROCESSED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
      return node.parentElement && node.parentElement.closest('.lp-zh-island')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const sequence = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) sequence.push(node);
  let neighbour = false;
  for (const node of sequence) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (neighbour) {
        revertIsland(node);
        neighbour = false; // the restored English word ends the run
      } else {
        neighbour = true;
      }
      continue;
    }
    for (const char of node.textContent) {
      if (CJK_TEXT.test(char)) neighbour = true;
      else if (!BRIDGE_GAP.test(char)) neighbour = false;
    }
  }
}

function recordPinyinTap(wordId) {
  const id = String(wordId);
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  zhPinyinTaps = { ...zhPinyinTaps, [id]: [...(zhPinyinTaps[id] || []).filter(time => time > weekAgo), Date.now()].slice(-10) };
  browser.storage.local.set({ zhPinyinTaps }).catch(() => {});
}

async function loadPinyinPreferences() {
  try {
    const stored = await browser.storage.local.get(['zhPinyinMode', 'zhPinyinTaps']);
    zhPinyinMode = PINYIN_MODES.has(stored.zhPinyinMode) ? stored.zhPinyinMode : 'auto';
    zhPinyinTaps = stored.zhPinyinTaps && typeof stored.zhPinyinTaps === 'object' ? stored.zhPinyinTaps : {};
  } catch {
    zhPinyinMode = 'auto';
    zhPinyinTaps = {};
  }
}

// One contrast line, built only from other synced (reviewed) Chinese rows that
// share a trigger with this word, e.g. "知道 = to know (a fact)".
function chineseContrast(word) {
  const triggers = new Set((word.source_forms || []).map(form => String(form).toLowerCase()));
  for (const other of matcher ? matcher.wordsById.values() : []) {
    if (String(other.id) === String(word.id) || !isZhTarget(other)) continue;
    if ((other.source_forms || []).some(form => triggers.has(String(form).toLowerCase()))) {
      return { term: other.term, gloss: other.translation || '' };
    }
  }
  return null;
}

let matcher = null;
let whitelistedDomains = [];
let rotationSalt = '';
let extensionActive = false;
let contentObserver = null;
let mutationDebounceTimer = null;
let pendingMutationNodes = [];
let lifecycleGeneration = 0;
let vocabularyRevision = 0;
let validationSequence = 0;
let lifecycleState = 'idle';
let initPromise = null;
let scanInProgress = false;
const pendingScanRoots = [];
const scanIdleHandles = new Set();
const scanTimeoutHandles = new Set();
const automaticEncounterWordIds = new Set();
// A pending word that could not be judged yet (budget, rate limit, slow
// validator) keeps showing its original text and is asked about again later.
const VALIDATION_RETRY_MIN_MS = 2000;
const VALIDATION_RETRY_MAX_MS = 30_000;
const VALIDATION_MAX_ATTEMPTS = 6;
// Free and paid questions wait in separate lanes: a slow, failing or exhausted
// paid validator never holds up a word the free rules can decide.
// notBefore: the earliest time the server allows this lane's next request.
const newLane = () => ({ coordinator: null, timer: null, delay: VALIDATION_RETRY_MIN_MS, notBefore: 0, dueAt: 0 });
const paidLane = newLane();
const freeLane = newLane();
const LANES = [freeLane, paidLane];
const laneOf = state => state.free ? freeLane : paidLane;
const validationSender = lane => (items) => browser.runtime.sendMessage({ type: 'VALIDATE_REPLACEMENTS', items })
    .then(response => {
      const byId = new Map((response && Array.isArray(response.results) ? response.results : [])
        .map(result => [result.item_id, result]));
      // Rate limited (HTTP 429): the server said when to come back. Nothing
      // unjudged in this batch spends an attempt.
      const retryAfterMs = Number(response?.retryAfterMs);
      if (retryAfterMs > 0) lane.notBefore = Math.max(lane.notBefore, Date.now() + retryAfterMs);
      // The server rejected the request itself (HTTP 400), or access lapsed
      // (HTTP 402, the worker is stopping the page): every unjudged item is final.
      const unjudged = retryAfterMs > 0 ? { error: 'retry_after' }
        : ['rejected', 'subscription_required'].includes(response?.error) ? { error: 'rejected' } : null;
      // Back off only while something is still waiting for a verdict: a batch
      // judged in full restarts the retry delay, a partial one (or one with
      // keeps the server may answer again) keeps it.
      const settled = items.every(item => byId.has(item.item_id) && !byId.get(item.item_id).retryable);
      if (settled) lane.delay = VALIDATION_RETRY_MIN_MS;
      return items.map(item => byId.get(item.item_id) || (unjudged ? { item_id: item.item_id, ...unjudged } : null));
    });
const validationKey = ({ item_id, ...item }) => JSON.stringify(item);
const validationCoordinator = LangslyRequestCoordinator.createBatchCoordinator({
  maxBatch: 20, maxPerWindow: 240, windowMs: 60_000, keyOf: validationKey, send: validationSender(paidLane),
});
// The server takes one request a second; a screenful goes out in one or two.
const freeValidationCoordinator = LangslyRequestCoordinator.createBatchCoordinator({
  maxBatch: 20, maxPerWindow: 1000, windowMs: 60_000, minGapMs: 1000, keyOf: validationKey, send: validationSender(freeLane),
});
paidLane.coordinator = validationCoordinator;
freeLane.coordinator = freeValidationCoordinator;
function cancelValidations() {
  validationCoordinator.cancel();
  freeValidationCoordinator.cancel();
}
let vocabularySignature = '';
// Key-order independent: browser.storage hands objects back with sorted keys.
// Signed audio URLs change on every sync; a fresh signature alone is not a
// vocabulary change and must not restart the page (the Listen button reads the
// current URL from storage when an old one has expired).
// Every sync re-signs media links (audio, images) with a fresh timestamp, so
// only the link's path says whether a word changed.
function vocabularySignatureOf(words) {
  return JSON.stringify(words, (key, value) => {
    if (typeof value === 'string' && /[?&]signature=/.test(value)) return value.split('?')[0];
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
      : value;
  });
}
const LEGACY_FRONTEND_URL = 'http://localhost:3000';
const DEFAULT_FRONTEND_URL = 'https://langsly.com';

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function resolveFrontendUrl(value) {
  const normalized = normalizeUrl(value);
  return !normalized || normalized === normalizeUrl(LEGACY_FRONTEND_URL)
    ? DEFAULT_FRONTEND_URL
    : normalized;
}

// ─── Theme Detection ─────────────────────────────
function detectTheme() {
  const bg = getComputedStyle(document.body).backgroundColor;
  const match = bg.match(/\d+/g);
  if (!match || match.length < 3) return; // transparent or unparseable

  const [r, g, b] = match.map(Number);
  // Relative luminance (ITU-R BT.709)
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

  const osDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const pageDark = luminance < 0.4;

  // Only override if page disagrees with OS setting
  if (pageDark !== osDark) {
    document.documentElement.setAttribute('data-lp-theme', pageDark ? 'dark' : 'light');
  }
}

// ─── Batched Encounter Recording ─────────────────
const encounterBuffer = [];
let flushTimer = null;
let encounterFlushChain = Promise.resolve();
let encounterGeneration = 0;

function recordEncounter(wordId, domain, wasClicked) {
  const normalizedWordId = String(wordId || '');
  if (!wasClicked) {
    if (automaticEncounterWordIds.has(normalizedWordId)) return;
    automaticEncounterWordIds.add(normalizedWordId);
  }
  encounterBuffer.push({
    word_id: wordId,
    domain,
    interaction: wasClicked ? 'trusted_tap' : 'automatic_view',
  });
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushEncounterBuffer, 2000);
  if (encounterBuffer.length >= 50) flushEncounterBuffer();
}

function flushEncounterBuffer() {
  if (encounterBuffer.length === 0) return;
  const batch = encounterBuffer.splice(0, 50);
  const generation = encounterGeneration;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  encounterFlushChain = encounterFlushChain.then(() => {
    if (generation !== encounterGeneration) return null;
    return browser.runtime.sendMessage({ type: 'RECORD_ENCOUNTERS_BATCH', encounters: batch });
  }).catch(() => null).then((result) => {
    if (generation === encounterGeneration && encounterBuffer.length > 0) {
      flushTimer = setTimeout(flushEncounterBuffer, 0);
    }
    return result;
  });
  return encounterFlushChain;
}

// ─── Initialization ──────────────────────────────
function init() {
  if (extensionActive || initPromise) return initPromise;
  if (['disabled', 'unavailable', 'logged-out', 'orphaned'].includes(lifecycleState)) return null;
  const generation = lifecycleGeneration;
  lifecycleState = 'initializing';
  const promise = runInit(generation).finally(() => {
    if (initPromise === promise) initPromise = null;
  });
  initPromise = promise;
  return promise;
}

async function runInit(generation) {
  if (await shouldExcludePage()) {
    if (generation === lifecycleGeneration) lifecycleState = 'excluded';
    return;
  }
  if (generation !== lifecycleGeneration) return;
  const { frontendUrl } = await browser.storage.local.get('frontendUrl');
  if (generation !== lifecycleGeneration) return;
  const resolvedFrontendUrl = resolveFrontendUrl(frontendUrl);

  // Never translate on Langsly's own site (would interfere with lessons)
  try {
    const lpHost = new URL(resolvedFrontendUrl).hostname;
    if (window.location.hostname === lpHost || window.location.hostname.endsWith(`.${lpHost}`)) {
      lifecycleState = 'disabled';
      return;
    }
  } catch (_) {
    // frontendUrl is malformed — skip check, allow translation
  }

  const { vocabWords: storedWords, vocabWordsZhPage, rotation_salt } = await browser.storage.local.get(['vocabWords', 'vocabWordsZhPage', 'rotation_salt']);
  const { freeOnlyChecks } = await browser.storage.local.get('freeOnlyChecks');
  if (generation !== lifecycleGeneration) return;
  freeChecks = freeOnlyChecks === true;
  const hasUsualWords = Array.isArray(storedWords) && storedWords.length > 0;
  if (!hasUsualWords && chinesePageListOf(vocabWordsZhPage).length === 0) {
    enterUnavailable();
    return;
  }
  rotationSalt = rotation_salt || '';

  // Paused sites. The worker answers from its cached list; while the list is
  // unknown (never fetched and the API unreachable) the page stays paused.
  const domain = window.location.hostname;
  const response = await browser.runtime.sendMessage({ type: 'GET_WHITELIST' }).catch(() => null);
  if (generation !== lifecycleGeneration) return;
  if (!response || !Array.isArray(response.domains) || response.known === false) {
    lifecycleState = 'disabled';
    return;
  }
  whitelistedDomains = response.domains;
  if (LangslyHosts.matchesAnyDomain(domain, whitelistedDomains)) {
    lifecycleState = 'disabled';
    return;
  }

  await loadPinyinPreferences();
  if (generation !== lifecycleGeneration) return;
  let vocabWords = await wordsForThisPage(storedWords, vocabWordsZhPage);
  if (generation !== lifecycleGeneration) return;
  // Only Chinese-page words and the page is not Chinese (or not yet): give late
  // text a moment, otherwise there is nothing to do here.
  if (vocabWords.length === 0) {
    const chinese = await waitForChinesePage();
    if (generation !== lifecycleGeneration) return;
    if (!chinese) {
      enterUnavailable();
      return;
    }
    pageUsesChineseList = true;
    vocabWords = chinesePageListOf(vocabWordsZhPage);
  }
  vocabularySignature = vocabularySignatureOf(vocabWords);
  if (vocabWords.some(isZhTarget)) {
    await startLanguageWatch();
    if (generation !== lifecycleGeneration) return;
  } else {
    stopLanguageWatch();
  }
  matcher = new VocabMatcher(vocabularyForPage(vocabWords), { rotationSalt: rotationSalt });
  extensionActive = true;
  lifecycleState = 'active';
  detectTheme();
  processDocument();
  observeMutations();
  startUrlWatch();
  scheduleChinesePageRechecks(vocabWordsZhPage);

  // Flush encounters on page unload
  window.removeEventListener('beforeunload', flushEncounterBuffer);
  window.addEventListener('beforeunload', flushEncounterBuffer);
}

// ─── DOM Processing ──────────────────────────────
function processDocument() {
  if (!matcher) return;
  processNode(document.body);
}

function processNode(root) {
  const mustExclude = _pageRequiresImmediateExclusion();
  if (!root || !root.isConnected || mustExclude) {
    if (extensionActive && mustExclude) deactivateForSensitivePage();
    return;
  }
  if (!pendingScanRoots.some((queued) => queued === root || queued.contains(root))) {
    pendingScanRoots.push(root);
  }
  drainScanQueue();
}

function drainScanQueue() {
  if (scanInProgress || pendingScanRoots.length === 0) return;
  const root = pendingScanRoots.shift();
  scanInProgress = true;
  runProcessNode(root, () => {
    scanInProgress = false;
    drainScanQueue();
  });
}

function scheduleIdleWork(callback) {
  const handle = requestIdleCallback((deadline) => {
    scanIdleHandles.delete(handle);
    callback(deadline);
  }, { timeout: 1000 });
  scanIdleHandles.add(handle);
}

function scheduleScanTimeout(callback) {
  const handle = setTimeout(() => {
    scanTimeoutHandles.delete(handle);
    callback();
  }, 0);
  scanTimeoutHandles.add(handle);
}

function runProcessNode(root, complete) {
  if (!root || !root.isConnected || !extensionActive || document.hidden || _pageRequiresImmediateExclusion()) {
    if (extensionActive && _pageRequiresImmediateExclusion()) deactivateForSensitivePage();
    complete();
    return;
  }

  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(`[${LP_PROCESSED}]`)) return NodeFilter.FILTER_REJECT;
        if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.isContentEditable) return NodeFilter.FILTER_REJECT;
        if (node.textContent.trim().length < 2) return NodeFilter.FILTER_REJECT;
        if (elementIsHidden(parent)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  const textNodes = [];
  let collectionComplete = false;
  let index = 0;

  function stoppedOrUnsafe() {
    if (!extensionActive || document.hidden || !root.isConnected) return true;
    if (_pageRequiresImmediateExclusion()) {
      deactivateForSensitivePage();
      return true;
    }
    return false;
  }

  function finishCollectionBatch(limit, hasTime) {
    let collected = 0;
    while (collected < limit && (collected === 0 || hasTime())) {
      const node = walker.nextNode();
      if (!node) {
        collectionComplete = true;
        break;
      }
      textNodes.push(node);
      collected += 1;
    }
  }

  function processBatch(deadline) {
    if (stoppedOrUnsafe()) { complete(); return; }
    let processed = 0;
    withBlockReadings(() => {
      while (index < textNodes.length && (processed === 0 || deadline.timeRemaining() > 3)) {
        replaceInTextNode(textNodes[index]);
        index++;
        processed++;
      }
    });
    if (index < textNodes.length) {
      scheduleIdleWork(processBatch);
    } else {
      // All text nodes processed — request async disambiguation for ambiguous words
      requestPendingValidations();
      complete();
    }
  }

  const fallbackProcessBatch = () => {
    if (stoppedOrUnsafe()) { complete(); return; }
    const end = Math.min(index + 20, textNodes.length);
    withBlockReadings(() => {
      while (index < end) replaceInTextNode(textNodes[index++]);
    });
    if (index < textNodes.length) scheduleScanTimeout(fallbackProcessBatch);
    else { requestPendingValidations(); complete(); }
  };

  if ('requestIdleCallback' in window) {
    const collectIdleBatch = (deadline) => {
      if (stoppedOrUnsafe()) { complete(); return; }
      finishCollectionBatch(MAX_TEXT_NODES_PER_SCAN, () => deadline.timeRemaining() > 3);
      if (!collectionComplete) scheduleIdleWork(collectIdleBatch);
      else if (textNodes.length > 0) scheduleIdleWork(processBatch);
      else complete();
    };
    scheduleIdleWork(collectIdleBatch);
  } else {
    const collectFallbackBatch = () => {
      if (stoppedOrUnsafe()) { complete(); return; }
      finishCollectionBatch(MAX_TEXT_NODES_PER_SCAN, () => true);
      if (!collectionComplete) scheduleScanTimeout(collectFallbackBatch);
      else if (textNodes.length > 0) fallbackProcessBatch();
      else complete();
    };
    collectFallbackBatch();
  }
}

function replaceInTextNode(textNode) {
  if (!textNode || !textNode.isConnected || !textNode.parentNode) return;
  const text = textNode.textContent;
  countScannedText(textNode, text.length);
  const { singles, phrases } = matcher.findMatches(text);
  if (singles.length === 0 && phrases.length === 0) return;
  releaseFinishedZhSlots();

  // Merge singles and phrases into a unified sorted event list
  // Each event: { start, end, type: 'single'|'phrase', data }
  const events = [];

  for (const match of singles) {
    events.push({ start: match.start, end: match.end, type: 'single', data: match });
  }
  for (const phrase of phrases) {
    events.push({ start: phrase.start, end: phrase.end, type: 'phrase', data: phrase });
  }
  events.sort((a, b) => a.start - b.start);

  const fragment = document.createDocumentFragment();
  let lastEnd = 0;
  let queuedSwap = false;
  const domain = window.location.hostname;

  for (const event of events) {
    event.context = sentenceContextForNode(textNode, event.start);
    // Add text before this event
    if (event.start > lastEnd) {
      fragment.appendChild(document.createTextNode(text.substring(lastEnd, event.start)));
    }

    const chineseIsland = event.type === 'single' && isZhTarget(event.data.word);
    const freeNode = freeChecks ? buildFreeSpan(event, textNode, text, domain, chineseIsland) : null;
    if (freeNode) {
      if (privateState.has(freeNode)) queuedSwap = true;
      fragment.appendChild(freeNode);
      lastEnd = event.end;
      continue;
    }

    // Over the page's density (or island) budget: plain text, never queued.
    const allowed = chineseIsland
      ? zhIslandAllowed(textNode, event.data, event.context)
      : densityAllowed(textNode, event.type === 'single' ? [event.data.word] : event.data.matches.map(match => match.word), event.context);
    if (!allowed) {
      fragment.appendChild(plainEvent(event));
    } else {
      let node = buildPendingSpan(event, text, domain);
      if (!chineseIsland) {
        // A question the server already refused is never asked again; its slot
        // goes to the next candidate.
        if (!privateState.has(node) || refusedValidations.has(validationKeyOf(getPrivate(node)))) {
          releaseDensity(allowed, { attempted: false });
          node = plainEvent(event);
        } else {
          setPrivate(node, { densitySlot: allowed });
        }
      }
      if (privateState.has(node)) {
        queuedSwap = true;
        if (chineseIsland) {
          const block = textNode.parentElement.closest(BLOCK_SELECTOR) || textNode.parentElement;
          setPrivate(node, { zhScreen: zhScreenOf(block) });
          zhIslandBudget.reserved.add(node);
        }
      }
      fragment.appendChild(node);
    }

    lastEnd = event.end;
  }

  // Nothing to swap: leave the page's text node alone. Rescans must not touch
  // text that only went back to plain words.
  if (!queuedSwap) return;

  // Add remaining text
  if (lastEnd < text.length) {
    fragment.appendChild(document.createTextNode(text.substring(lastEnd)));
  }

  if (!textNode.parentNode) return;
  textNode.parentNode.replaceChild(fragment, textNode);
}

// ─── Sentence context ────────────────────────────
// What bounds the work is the sentence that is sent and one walk of each block,
// not the block's length (until 0.2.15 a block over 500 characters gave no
// sentence at all, so long paragraphs never swapped). The server accepts a
// sentence of at most 500 characters; a longer one is never sent, because one
// failing item rejects its whole batch. A block is read once per scan batch,
// however many words in it match. A block over BLOCK_TEXT_LIMIT characters
// (a page with no paragraph markup) is not read at all.
const BLOCK_TEXT_LIMIT = 10_000;
const SENTENCE_TEXT_LIMIT = 500;
const SENTENCE_END = /[.!?。！？\n]/;
// Block readings of the scan batch that is running; null outside one. Only this
// script changes the page during a batch, and a swapped word reads as its
// original text, so a reading stays true for the rest of the batch.
let blockReadings = null;

function withBlockReadings(work) {
  blockReadings = new Map();
  try {
    work();
  } finally {
    blockReadings = null;
  }
}

// The block's text as a reader sees it, and where each of its text nodes starts.
// Null when no word in the block may be sent: hidden text anywhere in it, code
// or form elements, editable text, a nested block, or too much text.
function readBlock(block) {
  if (!block || block.querySelector('script,style,code,pre,input,textarea,select,button,[contenteditable]')) return null;
  if (elementIsHidden(block)) return null;
  // A word this script already swapped reads as its original page text, so a
  // block with one swap (or one restored into split text nodes) still gives
  // the words after it their sentence.
  const insideSwap = node => Boolean(node.parentElement && node.parentElement.closest(`[${LP_PROCESSED}]`));
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
    if (insideSwap(node)) return NodeFilter.FILTER_REJECT;
    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
    return node.hasAttribute(LP_PROCESSED) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
  });
  const parts = [];
  const starts = new Map();
  let length = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== Node.TEXT_NODE) {
      const original = getPrivate(node).original;
      const host = node.parentElement;
      if (typeof original !== 'string' || !host || (host !== block && host.closest(BLOCK_SELECTOR) !== block)) return null;
      if (original.trim() && host !== block && elementIsHidden(host)) return null;
      starts.set(node, length);
      parts.push(original);
      length += original.length;
      if (length > BLOCK_TEXT_LIMIT) return null;
      continue;
    }
    const parent = node.parentElement;
    if (!parent || parent.closest(`[${LP_PROCESSED}]`) || SKIP_TAGS.has(parent.tagName)
      || parent.isContentEditable || (parent !== block && parent.closest(BLOCK_SELECTOR) !== block)) return null;
    // A hidden piece anywhere in the block would leak into the sentence: skip the block.
    if (node.textContent.trim() && parent !== block && elementIsHidden(parent)) return null;
    starts.set(node, length);
    parts.push(node.textContent);
    length += node.textContent.length;
    if (length > BLOCK_TEXT_LIMIT) return null;
  }
  return { text: parts.join(''), starts };
}

// The sentence around position, cut exactly as matcher._extractSentence cuts
// it, looking at most SENTENCE_TEXT_LIMIT characters either way. Null when the
// sentence is longer than that.
function boundedSentence(text, position) {
  const from = Math.max(0, position - SENTENCE_TEXT_LIMIT - 1);
  const to = Math.min(text.length, position + SENTENCE_TEXT_LIMIT + 1);
  let start = position;
  while (start > from && !SENTENCE_END.test(text[start - 1])) start--;
  if (start === from && from > 0 && !SENTENCE_END.test(text[from - 1])) return null;
  let end = position;
  while (end < to && !SENTENCE_END.test(text[end])) end++;
  if (end === to && to < text.length) return null;
  const context = matcher._extractSentence(text.slice(start, Math.min(text.length, end + 1)), position - start);
  return context.sentence.length > SENTENCE_TEXT_LIMIT ? null : context;
}

// Whether the page still says what was asked about this waiting word. Other
// words settling in the same block change the block, not the sentence.
function sentenceUnchanged(span, state) {
  const parent = span.parentElement;
  const reading = parent && matcher ? readBlock(parent.closest(BLOCK_SELECTOR) || parent) : null;
  if (!reading || !reading.starts.has(span)) return false;
  const context = boundedSentence(reading.text, reading.starts.get(span));
  return !!context && context.sentence === state.sentence && context.offset === state.offset;
}

function sentenceContextForNode(textNode, matchStart) {
  const block = textNode.parentElement.closest(BLOCK_SELECTOR) || textNode.parentElement;
  let reading = blockReadings ? blockReadings.get(block) : undefined;
  if (reading === undefined) {
    reading = readBlock(block);
    if (blockReadings) blockReadings.set(block, reading);
  }
  if (!reading || !reading.starts.has(textNode)) return null;
  return boundedSentence(reading.text, reading.starts.get(textNode) + matchStart);
}

function displaySingleTerm(term, original) {
  const target = String(term || '');
  const source = String(original || '');
  return target.toLocaleLowerCase() === source.toLocaleLowerCase() ? source : target;
}

function displayPhraseTerm(match, index) {
  const term = displaySingleTerm(match.word.term, match.original);
  const pos = String(match.word.part_of_speech || '').toLowerCase();
  if (index > 0
    && ['verb', 'article', 'pronoun', 'preposition', 'conjunction'].includes(pos)
    && /^[A-Z][a-z]+$/.test(term)) {
    return `${term.charAt(0).toLowerCase()}${term.slice(1)}`;
  }
  return term;
}

function buildPendingSingleSpan(match, domain, context) {
  if (!context || !context.sentence || !Number.isInteger(context.offset)) {
    return document.createTextNode(match.original);
  }
  const span = document.createElement('span');
  const componentCandidates = match.word._candidateIds || [match.word.id];
  const contextualVerb = match.word.validation_version !== 3 && Boolean(match.word._needsContextualRewrite);
  const supportingPronouns = contextualVerb ? [...matcher.wordsById.values()]
    .filter(word => String(word.part_of_speech || '').toLowerCase() === 'pronoun'
      && word.search_language === match.word.search_language
      && word.term_language === match.word.term_language)
    .map(word => word.id)
    .filter(id => !componentCandidates.map(String).includes(String(id)))
    .slice(0, Math.max(0, 20 - componentCandidates.length)) : [];
  span.textContent = match.original;
  span.setAttribute(LP_PROCESSED, 'true');
  span.className = 'lp-validation-pending';
  setPrivate(span, {
    original: match.original,
    sentence: context.sentence,
    offset: context.offset,
    candidates: [...componentCandidates, ...supportingPronouns],
    components: [match.word.id],
    componentCandidates: [componentCandidates],
    proposed: displaySingleTerm(match.word.term, match.original),
    validationVersion: match.word.validation_version === 3 ? 3 : 2,
    sourceLanguage: match.word.search_language || '',
    targetLanguage: match.word.term_language || '',
    domain,
    phrase: contextualVerb,
    phraseMatches: [match],
  });
  return span;
}

function buildPendingPhraseSpan(phrase, fullText, domain, contextOverride) {
  const { matches, sourceText, start } = phrase;
  if (!contextOverride || !contextOverride.sentence || !Number.isInteger(contextOverride.offset)) {
    return document.createTextNode(sourceText);
  }
  const span = document.createElement('span');
  span.textContent = sourceText;
  span.setAttribute(LP_PROCESSED, 'true');
  span.className = 'lp-validation-pending';
  const context = contextOverride;
  const composed = window.GrammarRules?.composePhrase(matches.map((match, index) => ({
    word: match.word,
    pos: match.word.part_of_speech || '',
    term: displayPhraseTerm(match, index),
    original: match.original,
    matchedForm: match.matchedForm,
  })), matches[0].word.term_language || '');
  setPrivate(span, {
    original: sourceText,
    sentence: context.sentence,
    offset: context.offset,
    candidates: [...new Set(matches.flatMap(match => match.word._candidateIds || [match.word.id]))],
    components: matches.map(match => match.word.id),
    componentCandidates: matches.map(match => match.word._candidateIds || [match.word.id]),
    proposed: composed?.translation || matches.map((match, index) => displayPhraseTerm(match, index)).join(' '),
    sourceLanguage: matches[0].word.search_language || '',
    targetLanguage: matches[0].word.term_language || '',
    domain,
    phrase: true,
    phraseMatches: matches,
  });
  return span;
}

function viewportDistance(element) {
  if (typeof element.getBoundingClientRect !== 'function') return 0;
  const rect = element.getBoundingClientRect();
  if (rect.bottom < 0) return -rect.bottom;
  const height = window.innerHeight || 0;
  return rect.top > height ? rect.top - height : 0;
}

function scheduleValidationRetry(lane) {
  if (!extensionActive) return;
  const now = Date.now();
  // The server's Retry-After (429) overrides the local backoff.
  const delay = Math.max(lane.delay, lane.coordinator.msUntilCapacity(), lane.notBefore - now);
  if (lane.timer) {
    // A pending timer stands unless the server asked for a later time.
    if (lane.notBefore <= lane.dueAt) return;
    clearTimeout(lane.timer);
  } else {
    lane.delay = Math.min(lane.delay * 2, VALIDATION_RETRY_MAX_MS);
  }
  lane.dueAt = now + delay;
  lane.timer = setTimeout(() => {
    lane.timer = null;
    // Hidden tabs resume from handleVisibilityChange.
    if (extensionActive && !document.hidden) requestPendingValidations();
  }, delay);
}

function cancelValidationRetry() {
  for (const lane of LANES) {
    if (lane.timer) clearTimeout(lane.timer);
    lane.timer = null;
    lane.dueAt = 0;
    lane.delay = VALIDATION_RETRY_MIN_MS;
  }
}

// Mirror of the server's span check (serializers: the sentence must contain
// matched_text at match_offset, counted in UTF-16 units). One failing item
// rejects the whole batch, so an item that cannot pass never leaves the page.
function validationSpanFits(state) {
  const sentence = String(state.sentence || '');
  const matched = String(state.original || '');
  const offset = Number(state.offset);
  if (!matched || !Number.isInteger(offset) || offset < 0) return false;
  // The sentence never crosses a line break, and a terminator may only close
  // an authored form ("¿Qué tal?"), never sit inside the match.
  if (/[\r\n]/.test(matched) || /[.!?。！？](?!$)/.test(matched)) return false;
  return sentence.slice(offset, offset + matched.length) === matched;
}

// Text the reader is not near yet stays as it is and costs nothing. A word is
// checked once it comes within half a screen of the viewport.
const NEAR_VIEWPORT_MARGIN = '50% 0px';
let nearViewportObserver = null;
let nearViewport = new WeakSet();

function isNearViewport(span) {
  if (typeof IntersectionObserver !== 'function' || nearViewport.has(span)) return true;
  if (!nearViewportObserver) {
    nearViewportObserver = new IntersectionObserver((entries) => {
      let reached = false;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        nearViewport.add(entry.target);
        nearViewportObserver.unobserve(entry.target);
        reached = true;
      }
      if (reached && extensionActive && !document.hidden) requestPendingValidations();
    }, { rootMargin: NEAR_VIEWPORT_MARGIN });
  }
  nearViewportObserver.observe(span);
  return false;
}

function stopNearViewportWatch() {
  if (nearViewportObserver) nearViewportObserver.disconnect();
  nearViewportObserver = null;
  nearViewport = new WeakSet();
}

function restorePendingSpan(span, original) {
  if (nearViewportObserver) nearViewportObserver.unobserve(span);
  if (!span.parentNode) return;
  span.parentNode.replaceChild(document.createTextNode(typeof original === 'string' ? original : span.textContent), span);
  scheduleZhRescan();
}

function requestPendingValidations() {
  const waiting = ownElements('.lp-validation-pending').filter(span => !getPrivate(span).validationQueued);
  for (const lane of LANES) requestLaneValidations(lane, waiting.filter(span => laneOf(getPrivate(span)) === lane));
}

function requestLaneValidations(lane, waiting) {
  if (waiting.length === 0) return;
  // Rate limited: nothing goes out before the server's Retry-After.
  if (lane.notBefore > Date.now()) {
    scheduleValidationRetry(lane);
    return;
  }
  // What the learner is reading goes first. Only words near the screen are measured.
  const spans = waiting.filter(isNearViewport)
    .map(span => ({ span, distance: viewportDistance(span) }))
    .sort((a, b) => a.distance - b.distance);
  for (const { span } of spans) {
    // Out of budget for now: leave the rest unqueued (no attempt spent) and
    // come back when the window has room.
    if (lane.coordinator.msUntilCapacity() > 0) {
      scheduleValidationRetry(lane);
      break;
    }
    const state = getPrivate(span);
    // A span the server would reject goes back to plain text now instead of
    // failing the batch it would have joined.
    if (!validationSpanFits(state)) {
      restorePendingSpan(span, state.original);
      continue;
    }
    const attempts = (state.validationAttempts || 0) + 1;
    setPrivate(span, { validationQueued: true, validationAttempts: attempts });
    const item = { item_id: String(++validationSequence), ...validationItemOf(state), ...(state.free ? { free_only: true } : {}) };
    const generation = lifecycleGeneration;
    const revision = vocabularyRevision;
    const original = state.original;
    let stale = false;
    let deferred = false;
    // The server answered this question with a final keep.
    let refused = false;
    let needsPaid = false;
    const editObserver = new MutationObserver(mutations => {
      if (mutations.some(mutation => {
        const element = mutation.target.nodeType === Node.TEXT_NODE
          ? mutation.target.parentElement : mutation.target;
        return !element?.closest(`[${LP_PROCESSED}]`);
      })) stale = true;
    });
    if (span.parentElement) editObserver.observe(span.parentElement, {
      subtree: true, childList: true, characterData: true,
    });
    // No queue-time expiry: later batches wait behind earlier ones, and the
    // background already bounds each validator call.
    lane.coordinator.request(item).then(result => {
      // Identical pending occurrences share a request. The coordinator has
      // already matched the backend item ID; give this subscriber its own ID.
      if (result && result.item_id !== item.item_id) result = { ...result, item_id: item.item_id };
      if (generation !== lifecycleGeneration || revision !== vocabularyRevision
        || !extensionActive || !span.isConnected || span.textContent !== original
        || (stale && !sentenceUnchanged(span, state))) return;
      // The server rejected the batch (HTTP 400): final, back to plain text.
      if (result?.error === 'rejected') return;
      // Rate limited: ask again after Retry-After without spending an attempt.
      if (result?.error === 'retry_after') {
        setPrivate(span, { validationAttempts: attempts - 1 });
        deferred = true;
        return;
      }
      // No verdict (over budget, validator slow/offline): ask again later.
      if (!result) {
        deferred = attempts < VALIDATION_MAX_ATTEMPTS;
        return;
      }
      // A keep the server may answer differently next time (model deadline,
      // malformed answer, daily budget, validator offline): ask again, a
      // malformed answer once only. Any cooldown the worker reported is
      // already in the lane's notBefore. Every other keep is final.
      if (result.retryable === true) {
        if (result.reason === 'malformed_result') {
          if (state.malformedRetried) return;
          setPrivate(span, { malformedRetried: true });
        }
        deferred = attempts < VALIDATION_MAX_ATTEMPTS;
        return;
      }
      if (result.item_id !== item.item_id || result.validation_version !== item.validation_version) return;
      if (result.decision === 'keep') {
        if (state.free && result.reason === NEEDS_PAID_CHECK) needsPaid = true;
        else refused = true;
        return;
      }
      if (result?.decision !== 'replace' || !result.replacement_text) return;
      const ids = Array.isArray(result.vocabulary_ids) ? result.vocabulary_ids.map(String) : [];
      if (!ids.length || ids.some(id => !state.candidates.map(String).includes(id))) return;
      const words = ids.map(id => matcher.wordsById.get(id));
      if (words.some(word => !word)) return;
      let exactForm = null;
      let grammarDetails = [];
      if (item.validation_version === 3) {
        if (result.source_range?.offset !== item.match_offset || result.source_range?.text !== item.matched_text) return;
        if (!Array.isArray(result.form_ids) || result.form_ids.length !== ids.length) return;
        const forms = result.form_ids.map(id => words.flatMap(word => word.word_forms || []).find(form => form.id === id));
        if (forms.some(form => !form) || !result.plan || !Array.isArray(result.plan.atoms)
          || result.plan.atoms.some(atom => atom.form_id && !result.form_ids.includes(atom.form_id))) return;
        exactForm = forms[0];
        grammarDetails = forms.map(form => ({ surface: form.surface, features: form.features || {}, learningScope: form.learning_scope,
          lemma: words.find(word => (word.word_forms || []).some(row => row.id === form.id))?.grammar_profile?.lemma || '' }));
      }
      const selected = words[0];
      const chineseIsland = isZhTarget(selected);
      // The server may show a form that is not the row's own term ("an" for the
      // row "a", "years" for "year"). The row's recording says the row's term,
      // so such a word has none: Listen speaks the shown text instead.
      const shownForm = !exactForm && !chineseIsland
        && String(result.replacement_text).toLocaleLowerCase() !== String(selected.term || '').toLocaleLowerCase();
      // A Chinese island shows the synced reviewed term, nothing else.
      if (chineseIsland && (state.phrase || ids.length !== 1 || result.replacement_text !== selected.term)) return;
      if (chineseIsland) renderChineseIsland(span, selected);
      else span.textContent = result.replacement_text;
      span.className = state.phrase ? 'lp-vocab-phrase' : LP_CLASS;
      if (chineseIsland) span.classList.add('lp-zh-island');
      setPrivate(span, {
        wordId: selected.id,
        words: ids,
        original,
        translation: result.replacement_text,
        baseTranslation: ids.length > 1 ? '' : selected.translation || '',
        termLanguage: selected.term_language || state.targetLanguage,
        sourceLanguage: state.sourceLanguage,
        targetLanguage: state.targetLanguage,
        pos: ids.length > 1 ? '' : selected.part_of_speech || '',
        hint: item.validation_version === 3 ? grammarExplanation(result.explanation, state.sourceLanguage) : selected.context_hint || '',
        // Chinese: only the reviewed chunk, never an unreviewed example.
        example: chineseIsland ? '' : selected.example_sentence || '',
        exampleTranslation: chineseIsland ? '' : selected.example_translation || '',
        zh: chineseIsland ? {
          term: selected.term,
          reading: selected.reading || selected.zh_target.reading,
          measureWords: selected.measure_words || selected.zh_target.measure_words,
          usageNote: selected.zh_target.usage_note || '',
          chunk: selected.zh_target.chunk || null,
          gloss: selected.translation || '',
          pinyinStage: effectivePinyinStage(selected),
          contrast: chineseContrast(selected),
        } : null,
        audioUrl: exactForm ? (result.replacement_text === exactForm.surface ? exactForm.pronunciation_audio || '' : '') : shownForm ? '' : selected.pronunciation_audio || '',
        shownForm,
        // Writing practice only ever attaches to a single, whole-word replacement.
        hanziWriting: ids.length === 1 && !state.phrase && !exactForm ? selected.hanzi_writing || null : null,
        grammarForm: !!exactForm,
        grammarDetails,
        meaningKey: selected.meaning_key || '',
        phraseType: state.phrase ? 'composed' : undefined,
        method: result.method || 'validation_v2',
        uncertain: 'false',
      });
      span.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (extensionContextLost()) return;
        event.preventDefault();
        event.stopPropagation();
        if (chineseIsland) recordPinyinTap(selected.id);
        const popup = state.phrase
          ? VocabPopup.showPhrase(span, ids.map(id => {
            const match = state.phraseMatches.find(entry => String(entry.word.id) === id);
            return { word: matcher.wordsById.get(id), original: match?.original || original };
          }))
          : VocabPopup.showWord(span);
        Promise.resolve(popup).catch(() => {});
        ids.forEach(id => recordEncounter(id, state.domain, true));
      });
      if (chineseIsland) {
        // Re-checked on every async apply: a later island next to this one reverts.
        enforceNoBridges(span);
        if (!span.isConnected) return;
      }
      ids.forEach(id => recordEncounter(id, state.domain, false));
    }).catch(() => {}).finally(() => {
      editObserver.disconnect();
      if (!span.isConnected || !span.classList.contains('lp-validation-pending') || !span.parentNode) return;
      if (deferred) {
        setPrivate(span, { validationQueued: false });
        scheduleValidationRetry(lane);
        return;
      }
      if (state.free && (refused || needsPaid)) noteFreeKeep(span, state, needsPaid);
      else if (refused) noteRefusal(span, state);
      restorePendingSpan(span, original);
    });
  }
}

function grammarExplanation(code, language) {
  const spanish = language === 'es';
  const explanations = {
    approved_default_masculine: spanish ? 'Forma masculina predeterminada; el género no estaba especificado.' : "Masculine default; gender wasn't specified.",
    approved_default_feminine: spanish ? 'Forma femenina predeterminada; el género no estaba especificado.' : "Feminine default; gender wasn't specified.",
    reviewed_noun_agreement: spanish ? 'Forma revisada que concuerda en género y número.' : 'Reviewed form with matching gender and number.',
    authored_expression: spanish ? 'Expresión completa enseñada en tu curso.' : 'Complete expression taught in your course.',
    reviewed_identity: spanish ? 'Identidad u ocupación; se conserva la persona y el número.' : 'Identity or occupation; person and number are preserved.',
    reviewed_condition: spanish ? 'Estado actual; se conserva la persona y el número.' : 'Current condition; person and number are preserved.',
  };
  return explanations[code] || '';
}

// ─── Debounced MutationObserver ──────────────────
function observeMutations() {
  if (contentObserver) contentObserver.disconnect();
  contentObserver = new MutationObserver((mutations) => {
    if (!extensionActive || document.hidden) return;
    if (_pageRequiresImmediateExclusion()) {
      deactivateForSensitivePage();
      return;
    }
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (pendingMutationNodes.length < MAX_MUTATION_NODES && node.nodeType === Node.ELEMENT_NODE && !node.hasAttribute(LP_PROCESSED)) {
          pendingMutationNodes.push(node);
        }
      }
    }
    if (mutationDebounceTimer) clearTimeout(mutationDebounceTimer);
    mutationDebounceTimer = setTimeout(() => {
      mutationDebounceTimer = null;
      const nodes = pendingMutationNodes.splice(0);
      noteNewPageText(nodes);
      if (zhLanguageHold) {
        languageHeldNodes.push(...nodes.slice(0, Math.max(0, MAX_MUTATION_NODES - languageHeldNodes.length)));
        return;
      }
      for (const n of nodes) {
        processNode(n);
      }
    }, 150);
  });

  contentObserver.observe(document.body, {
    childList: true,
    subtree: true,
  });
}

// ─── Message Listener ────────────────────────────
browser.runtime.onMessage.addListener((message) => {
  if (message.type === 'GET_PAGE_STATE') {
    // The toolbar popup asks what this tab is doing so it can say it in words.
    // Must be a Promise: a plain return value is dropped and the popup reads "Unavailable".
    return Promise.resolve({
      lifecycleState,
      wordCount: ownElements(`.${LP_CLASS}, .lp-vocab-phrase`).length,
    });
  }

  if (message.type === 'AUTH_CLEARED') {
    stopDocumentWork({ loggedOut: true });
    return { success: true };
  }

  if (message.type === 'SUBSCRIPTION_REQUIRED') {
    // Vocab Pass access lapsed: restore the page and wait for VOCAB_UPDATED.
    stopDocumentWork();
    enterUnavailable();
    return { success: true };
  }

  if (message.type === 'SITE_ACCESS_CHANGED') {
    if (message.enabled) {
      lifecycleGeneration += 1;
      initPromise = null;
      lifecycleState = 'idle';
      startSafetyController();
      void init();
    } else {
      stopDocumentWork();
      lifecycleState = 'disabled';
    }
    return { success: true };
  }

  if (message.type === 'VOCAB_UPDATED' && message.words) {
    void applyUpdatedVocabulary(message.words, message.zhPageWords);
  }
});

async function applyUpdatedVocabulary(usualWords, zhPageWords) {
  const generation = lifecycleGeneration;
  const words = extensionActive ? await wordsForThisPage(usualWords, zhPageWords) : usualWords;
  const { freeOnlyChecks } = await browser.storage.local.get('freeOnlyChecks');
  if (generation !== lifecycleGeneration) return;
  const sameChecks = freeChecks === (freeOnlyChecks === true);
  freeChecks = freeOnlyChecks === true;
  if (extensionActive) scheduleChinesePageRechecks(zhPageWords);
  const signature = vocabularySignatureOf(words);
  if (extensionActive && matcher && sameChecks && signature === vocabularySignature) {
    // Same words (e.g. "Sync now" with nothing new): keep the page as it is
    // and finish whatever is still waiting instead of starting over.
    cancelValidationRetry();
    processDocument();
    requestPendingValidations();
    return;
  }
  vocabularySignature = signature;
  cancelValidationRetry();
  vocabularyRevision += 1;
  cancelValidations();
  restoreOriginalPageText();
  browser.storage.local.get('rotation_salt').then(({ rotation_salt }) => {
    rotationSalt = rotation_salt || '';
    if (extensionActive) {
      matcher = new VocabMatcher(vocabularyForPage(words), { rotationSalt });
      // Words can turn Chinese on a page that was opened before the course changed.
      if (words.some(isZhTarget)) void startLanguageWatch();
      else stopLanguageWatch();
      processDocument();
    } else {
      lifecycleGeneration += 1;
      initPromise = null;
      lifecycleState = 'idle';
      startSafetyController();
      void init();
    }
  });
}

// ─── Start ───────────────────────────────────────
function restoreOriginalPageText() {
  cancelZhRescan();
  stopNearViewportWatch();
  zhIslandBudget = newZhIslandBudget();
  cancelDensityRescan();
  densityBudget = newDensityBudget();
  budgetPage = currentBudgetPage();
  ownElements('.lp-validation-pending').forEach((element) => {
    if (!element.parentNode) return;
    element.parentNode.replaceChild(document.createTextNode(getPrivate(element).original || element.textContent), element);
  });
  ownElements('.lp-vocab-phrase').forEach((element) => {
    if (!element.parentNode) return;
    element.parentNode.replaceChild(document.createTextNode(getPrivate(element).original || element.textContent), element);
  });
  ownElements(`.${LP_CLASS}`).forEach((element) => {
    if (!element.parentNode) return;
    element.parentNode.replaceChild(document.createTextNode(getPrivate(element).original || element.textContent), element);
  });
}

function stopDocumentWork({ loggedOut = false } = {}) {
  lifecycleGeneration += 1;
  cancelChinesePageRechecks();
  pageUsesChineseList = false;
  vocabularyRevision += 1;
  cancelValidations();
  cancelValidationRetry();
  vocabularySignature = '';
  extensionActive = false;
  lifecycleState = loggedOut ? 'logged-out' : 'excluded';
  initPromise = null;
  matcher = null;
  rotationSalt = '';
  whitelistedDomains = [];
  if (contentObserver) contentObserver.disconnect();
  contentObserver = null;
  stopUrlWatch();
  if (mutationDebounceTimer) clearTimeout(mutationDebounceTimer);
  mutationDebounceTimer = null;
  pendingMutationNodes = [];
  pendingScanRoots.splice(0);
  scanInProgress = false;
  for (const handle of scanIdleHandles) cancelIdleCallback(handle);
  scanIdleHandles.clear();
  for (const handle of scanTimeoutHandles) clearTimeout(handle);
  scanTimeoutHandles.clear();
  encounterBuffer.splice(0);
  encounterGeneration += 1;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  stopLanguageWatch();
  restoreOriginalPageText();
  VocabPopup.reset();
  privateState = globalThis.LangslyPrivateState;
  document.documentElement.removeAttribute('data-lp-theme');
  window.removeEventListener('beforeunload', flushEncounterBuffer);
  if (loggedOut) {
    automaticEncounterWordIds.clear();
    refusedValidations.clear();
    paidQuestions.clear();
    stopSafetyController();
  }
}

function deactivateForSensitivePage() {
  stopDocumentWork();
}

// After an extension update or reload the old content script keeps running but can
// no longer reach the worker ("Extension context invalidated"). Put the page back
// the way it was and stop every watcher instead of leaving dead swapped words.
let extensionContextOrphaned = false;
function extensionContextLost() {
  if (extensionContextOrphaned) return true;
  let alive = false;
  try { alive = Boolean(browser.runtime && browser.runtime.id); } catch { alive = false; }
  if (alive) return false;
  extensionContextOrphaned = true;
  try { stopDocumentWork({ loggedOut: true }); } catch { /* best effort */ }
  try { stopSafetyController(); } catch { /* best effort */ }
  lifecycleState = 'orphaned';
  return true;
}

let safetyTimer = null;
let safetyControllerActive = false;
let lastSafetyHref = window.location.href;
let urlWatchTimer = null;
const URL_WATCH_INTERVAL_MS = 1000;
async function evaluateSafety() {
  const excluded = await shouldExcludePage();
  if (excluded && extensionActive) deactivateForSensitivePage();
  if (!excluded && !extensionActive && !document.hidden) await init();
}
function scheduleSafetyCheck() {
  if (extensionContextLost()) return;
  lastSafetyHref = window.location.href;
  resetBudgetsAfterNavigation();
  if (_pageRequiresImmediateExclusion()) {
    if (extensionActive) deactivateForSensitivePage();
    return;
  }
  if (safetyTimer) return;
  safetyTimer = setTimeout(() => {
    safetyTimer = null;
    void evaluateSafety();
  }, 200);
}

// Content scripts run in an isolated world, so patching history.pushState here
// never sees the page's own SPA navigations. Instead: the Navigation API where
// available, the safety MutationObserver, and a low-frequency URL check while active.
function checkUrlChange() {
  if (window.location.href !== lastSafetyHref) scheduleSafetyCheck();
}
function startUrlWatch() {
  if (urlWatchTimer) return;
  lastSafetyHref = window.location.href;
  urlWatchTimer = setInterval(checkUrlChange, URL_WATCH_INTERVAL_MS);
}
function stopUrlWatch() {
  if (urlWatchTimer) clearInterval(urlWatchTimer);
  urlWatchTimer = null;
}
const pageNavigation = typeof window.navigation === 'object' && window.navigation
  && typeof window.navigation.addEventListener === 'function' ? window.navigation : null;

const safetyObserver = new MutationObserver(scheduleSafetyCheck);
function handleVisibilityChange() {
  if (document.hidden || extensionContextLost()) return;
  scheduleSafetyCheck();
  if (extensionActive) {
    processDocument();
    requestPendingValidations();
  }
}

const startSafetyController = () => {
  if (safetyControllerActive) return;
  safetyControllerActive = true;
  safetyObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['type'],
  });
  window.addEventListener('popstate', scheduleSafetyCheck);
  window.addEventListener('hashchange', scheduleSafetyCheck);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  if (pageNavigation) pageNavigation.addEventListener('currententrychange', scheduleSafetyCheck);
  void evaluateSafety();
};

function stopSafetyController() {
  if (!safetyControllerActive) return;
  safetyControllerActive = false;
  safetyObserver.disconnect();
  clearTimeout(safetyTimer);
  safetyTimer = null;
  stopUrlWatch();
  window.removeEventListener('popstate', scheduleSafetyCheck);
  window.removeEventListener('hashchange', scheduleSafetyCheck);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  if (pageNavigation) pageNavigation.removeEventListener('currententrychange', scheduleSafetyCheck);
}

// With no usable vocabulary (none synced, signed out, or Vocab Pass lapsed) there is
// nothing to do on the page, so stop watching it until storage says that changed.
function enterUnavailable() {
  lifecycleState = 'unavailable';
  stopSafetyController();
}

// The pinyin setting no longer forces a vocabulary resync, so pages showing
// Chinese words re-render themselves when it changes.
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !('zhPinyinMode' in changes) || extensionContextOrphaned) return;
  if (!extensionActive || !matcher || ownElements('.lp-zh-island').length === 0) return;
  const generation = lifecycleGeneration;
  void Promise.all([loadPinyinPreferences(), browser.storage.local.get('vocabWords')]).then(([, { vocabWords }]) => {
    if (generation !== lifecycleGeneration || !extensionActive || !Array.isArray(vocabWords)) return;
    cancelValidationRetry();
    vocabularyRevision += 1;
    cancelValidations();
    restoreOriginalPageText();
    matcher = new VocabMatcher(vocabularyForPage(vocabWords), { rotationSalt });
    processDocument();
  }).catch(() => {});
});

const WORD_LIST_KEYS = ['vocabWords', 'vocabWordsZhPage'];
const RESUME_STORAGE_KEYS = [...WORD_LIST_KEYS, 'subscriptionRequired'];
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !RESUME_STORAGE_KEYS.some(key => key in changes)) return;
  if (extensionContextOrphaned) return;
  if (!['unavailable', 'logged-out'].includes(lifecycleState) || extensionActive) return;
  if (WORD_LIST_KEYS.some(key => key in changes)) {
    const filled = WORD_LIST_KEYS.some(key => key in changes
      && Array.isArray(changes[key].newValue) && changes[key].newValue.length > 0);
    if (!filled) return;
  } else if (changes.subscriptionRequired.newValue !== false) {
    return;
  }
  lifecycleGeneration += 1;
  initPromise = null;
  lifecycleState = 'idle';
  startSafetyController();
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startSafetyController, { once: true });
else startSafetyController();

})(); // end async IIFE (sensitive-page guard)

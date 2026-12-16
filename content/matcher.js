/**
 * VocabMatcher — Aho-Corasick automaton for O(T+Z) word matching.
 *
 * Replaces O(T*W) indexOf-per-term scans with a single multi-pattern pass.
 */

class TrieNode {
  constructor() {
    this.children = new Map();
    this.fail = null;
    this.output = [];
    this.depth = 0;
  }
}

class VocabMatcher {
  // English words that count a following noun ("three books", "several books").
  static QUANTITY_WORDS = new Set([
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
    'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
    'hundred', 'thousand', 'million', 'billion', 'dozen',
    'several', 'many', 'few', 'both', 'couple', 'pair', 'multiple', 'numerous',
  ]);

  constructor(words, options = {}) {
    this.root = new TrieNode();
    this.wordMap = new Map(); // lowercaseKey -> VocabWord[]
    this.verbGuardedKeys = new Set(); // `${wordId}|${key}` needing a following verb
    this.wordsById = new Map(words.map(word => [String(word.id), word]));
    this.rotationSalt = options.rotationSalt || '';
    this.chineseSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter('zh-Hans', { granularity: 'word' }) : null;
    this.buildTrie(words);
    this.buildFailureLinks();
  }

  // ─── Build Phase ────────────────────────────────

  buildTrie(words) {
    this.wordMap.clear();

    for (const word of words) {
      const keys = new Set();
      if (this.isChineseTarget(word)) {
        // Chinese targets: the reviewed profile triggers only (synced as
        // source_forms). Never the gloss, never generated English forms.
        const authored = (Array.isArray(word.source_forms) ? word.source_forms : [])
          .map(form => this.normalizeKey(form)).filter(Boolean);
        if (authored.some(form => this.isSlashSeparatedGloss(form))) continue;
        for (const key of authored) this.insertWord(key, word);
        continue;
      }
      const explicit = Array.isArray(word.source_forms) ? word.source_forms : [];
      if (explicit.some(form => this.isSlashSeparatedGloss(form))) continue;
      const authored = explicit.map(form => this.normalizeKey(form)).filter(Boolean);
      // Chinese page replacement requires reviewed exact Source Forms. Never
      // turn a translated display gloss into a runtime page trigger.
      if (this.isChineseSource(word) && authored.length === 0) continue;
      const effective = Array.isArray(word.effective_runtime_triggers)
        ? word.effective_runtime_triggers : null;
      if (effective || authored.length > 0) {
        const triggers = this.isChineseSource(word) ? authored : (effective || authored);
        if (triggers.some(form => this.isSlashSeparatedGloss(form))) continue;
        for (const form of triggers) {
          // An accent-stripped trigger ("el" for "Él") stands for the accented
          // word; addUnaccentedPronoun re-adds the bare form behind a verb guard.
          keys.add(this.dropsDiacriticalAccent(word, form)
            ? this.normalizeKey(word.translation).normalize('NFC') : this.normalizeKey(form));
        }
      } else {
        // A display gloss such as "Es / Está" is never a page trigger.
        if (this.isSlashSeparatedGloss(word.translation)) continue;
        keys.add(this.normalizeKey(word.translation));
        for (const form of (Array.isArray(word.searchable_forms) ? word.searchable_forms : [])) {
          if (!this.isSlashSeparatedGloss(form)) keys.add(this.normalizeKey(form));
        }
      }
      this.addUnaccentedPronoun(word, keys);
      for (const key of keys) {
        if (key) this.insertWord(key, word);
      }
    }
  }

  // In Spanish the accent alone separates these words: él (he) / el (the),
  // tú / tu, sí / si, sé / se, té / te, mí / mi, más / mas, dé / de.
  // An unaccented trigger for an accented word would swap every article.
  static SPANISH_DIACRITICAL_PAIRS = new Set(['el', 'tu', 'si', 'se', 'te', 'mi', 'mas', 'de', 'aun', 'solo']);

  // People often type él/tú without the accent. The bare word is still "the"
  // or "your" unless a verb that can't be a noun follows: "el es mi amigo",
  // "tu tienes razón" — never "el gato", "el agua", "tu casa".
  static UNACCENTED_PRONOUN_VERBS = {
    el: new Set(['es', 'está', 'esta', 'era', 'fue', 'estaba', 'tiene', 'tenía', 'tenia', 'va', 'iba',
      'dice', 'dijo', 'hace', 'hizo', 'quiere', 'quería', 'queria', 'puede', 'pudo', 'sabe', 'sabía', 'sabia',
      'vive', 'trabaja', 'habla', 'come', 'necesita', 'piensa', 'cree', 'vino', 'viene', 'llega', 'llegó', 'llego']),
    tu: new Set(['eres', 'estás', 'estas', 'eras', 'fuiste', 'estabas', 'tienes', 'tenías', 'tenias', 'vas', 'ibas',
      'dices', 'dijiste', 'haces', 'hiciste', 'quieres', 'puedes', 'sabes', 'vives', 'trabajas', 'hablas',
      'comes', 'necesitas', 'piensas', 'crees', 'vienes', 'llegas']),
  };

  addUnaccentedPronoun(word, keys) {
    if (!String(word.search_language || '').toLowerCase().startsWith('es')) return;
    for (const key of [...keys]) {
      const bare = key.normalize('NFD').replace(/[̀-ͯ]/g, '');
      if (bare === key || !VocabMatcher.UNACCENTED_PRONOUN_VERBS[bare]) continue;
      keys.add(bare);
      this.verbGuardedKeys.add(`${word.id}|${bare}`);
    }
  }

  // A verb-guarded trigger ("el" for él) only counts before a listed verb.
  passesVerbGuard(word, key, text, end) {
    if (!this.verbGuardedKeys.has(`${word.id}|${key}`)) return true;
    const next = (text.slice(end, end + 24).match(/^\s+([\p{L}]+)/u) || [])[1];
    return !!next && VocabMatcher.UNACCENTED_PRONOUN_VERBS[key].has(next.toLowerCase());
  }

  dropsDiacriticalAccent(word, form) {
    if (!String(word.search_language || '').toLowerCase().startsWith('es')) return false;
    const key = this.normalizeKey(form);
    if (!VocabMatcher.SPANISH_DIACRITICAL_PAIRS.has(key)) return false;
    const translation = this.normalizeKey(word.translation).normalize('NFC');
    return translation !== key
      && translation.normalize('NFD').replace(/[̀-ͯ]/g, '') === key;
  }

  insertWord(key, word) {
    if (!this.wordMap.has(key)) {
      this.wordMap.set(key, []);
    }
    const candidates = this.wordMap.get(key);
    if (!candidates.some(candidate => candidate.id === word.id)) {
      candidates.push(word);
    }

    let node = this.root;
    for (const ch of key) {
      if (!node.children.has(ch)) {
        const child = new TrieNode();
        child.depth = node.depth + 1;
        node.children.set(ch, child);
      }
      node = node.children.get(ch);
    }

    if (!node.output.some(entry => entry.word.id === word.id && entry.key === key)) {
      node.output.push({ word, key });
    }
  }

  normalizeKey(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/\s+/g, ' ').toLowerCase();
  }

  buildFailureLinks() {
    const queue = [];

    for (const child of this.root.children.values()) {
      child.fail = this.root;
      queue.push(child);
    }

    while (queue.length > 0) {
      const current = queue.shift();

      for (const [ch, child] of current.children) {
        queue.push(child);

        let failNode = current.fail;
        while (failNode && !failNode.children.has(ch)) {
          failNode = failNode.fail;
        }
        child.fail = failNode ? failNode.children.get(ch) : this.root;

        if (child.fail === child) {
          child.fail = this.root;
        }

        if (child.fail.output.length > 0) {
          child.output = child.output.concat(child.fail.output);
        }
      }
    }
  }

  // ─── Search Phase ──────────────────────────────

  findMatches(text) {
    const lowerText = text.toLowerCase();
    const rawMatches = [];

    let node = this.root;
    for (let i = 0; i < lowerText.length; i++) {
      const ch = lowerText[i];

      while (node && !node.children.has(ch)) {
        node = node.fail;
      }
      node = node ? node.children.get(ch) : this.root;

      if (node.output.length > 0) {
        for (const entry of node.output) {
          const termLen = entry.key.length;
          const start = i - termLen + 1;
          rawMatches.push({ start, end: i + 1, entry });
        }
      }
    }

    const resolved = this.withoutGluedChineseWords(this.withoutCountedChineseNouns(this.postProcess(rawMatches, text), text), text);
    return this.groupAdjacentMatches(this.expandGrammarMatches(resolved, text), text);
  }

  // "book's" would read 书's and "book-keeping" 书-keeping. The word boundary
  // check allows both for other languages; a Chinese word has to stand alone.
  withoutGluedChineseWords(matches, text) {
    return matches.filter((match) => {
      if (!this.isChineseTarget(match.word)) return true;
      return !/^['’\-‐‑]/u.test(text.slice(match.end, match.end + 1))
        && !/[\-‐‑]$/u.test(text.slice(Math.max(0, match.start - 1), match.start));
    });
  }

  // A block that was scanned before holds its sentence in several text nodes, so
  // the neighbours the checks above look at may sit in another node. The same
  // checks against the whole sentence.
  fitsSentence(match, sentence, offset) {
    const placed = { ...match, start: offset, end: offset + match.original.length };
    if (this.isChineseSource(match.word)) return true;
    if (!this.isWordBoundary(sentence, offset, match.original.length, match.matchedForm)) return false;
    if (this.isChineseTarget(match.word)) {
      return this.withoutGluedChineseWords(this.withoutCountedChineseNouns([placed], sentence), sentence).length > 0;
    }
    return !this.isFormulaUsedInsideSentence(sentence, { ...placed, entry: { word: match.word, key: match.matchedForm } });
  }

  // "three books" needs a measure word (三本书); an island would prime 三书.
  // Skip a Chinese noun right after an English number or quantity word.
  withoutCountedChineseNouns(matches, text) {
    return matches.filter(match => {
      if (!this.isChineseTarget(match.word)) return true;
      if (String(match.word.part_of_speech || '').toLowerCase() !== 'noun') return true;
      const before = text.slice(Math.max(0, match.start - 40), match.start).toLowerCase();
      if (before.length > 0 && !/\s$/u.test(before)) return true;
      const tokens = before.match(/[\p{L}\p{N}][\p{L}\p{N}'’,.-]*/gu) || [];
      let previous = (tokens[tokens.length - 1] || '').replace(/[,.]+$/u, '');
      if (previous === 'of' && tokens.length > 1) previous = tokens[tokens.length - 2];
      return !(VocabMatcher.QUANTITY_WORDS.has(previous) || /^\d[\d,.]*$/u.test(previous));
    });
  }

  expandGrammarMatches(matches, text) {
    const replaced = new Set();
    const expanded = [];
    for (const match of matches) {
      if (this.isChineseTarget(match.word)) continue;
      if (match.word.validation_version !== 3 || !['noun', 'adjective'].includes(match.word.part_of_speech)) continue;
      const source = match.word.search_language;
      const prefix = text.slice(0, match.start);
      const copula = prefix.match(source === 'en'
        ? /\b(i|you|he|she|we|they) (am|is|are)(?: not)? (?:a |an )?$/iu
        : /(?<![\p{L}\p{N}_])(yo|tú|él|ella|nosotros|nosotras|ellos|ellas)(?: no)? (soy|eres|es|somos|son|estoy|estás|está|estamos|están) $/iu);
      const verbs = copula ? [...this.wordsById.values()].filter(word => word.validation_version === 3
        && word.part_of_speech === 'verb' && word.search_language === source && word.term_language === match.word.term_language
        && (word.effective_runtime_triggers || []).some(trigger => [copula[2], `${copula[1]} ${copula[2]}`].includes(trigger.toLowerCase()))) : [];
      const article = match.word.part_of_speech === 'noun' ? prefix.match(source === 'en'
        ? /\b(the|a|an|my)\s+$/iu : /\b(el|la|los|las|un|una|unos|unas|mi|mis)\s+$/iu) : null;
      const lead = verbs.length ? copula : article;
      if (!lead) continue;
      const start = match.start - lead[0].length;
      const inside = matches.filter(other => other !== match && other.start < match.end && other.end > start);
      if (inside.some(other => other.start < start || other.end > match.end || other.word.validation_version !== 3
        || (verbs.length && other.word.part_of_speech !== 'verb') || !verbs.length)) continue;
      const candidates = [...new Set([...(match.word._candidateIds || [match.word.id]), ...verbs.map(word => word.id)])];
      if (candidates.length > 20 || match.end - start > 255) continue;
      inside.forEach(other => replaced.add(other));
      replaced.add(match);
      expanded.push({ ...match, start, original: text.slice(start, match.end),
        word: { ...match.word, _candidateIds: candidates, _grammarPhrase: !!verbs.length } });
    }
    return [...matches.filter(match => !replaced.has(match)), ...expanded].sort((a, b) => a.start - b.start);
  }

  postProcess(rawMatches, text) {
    const needsChineseBoundaries = rawMatches.some(m => this.isChineseSource(m.entry.word));
    const chineseBoundaries = needsChineseBoundaries ? this.getChineseBoundaries(text) : null;
    const bounded = rawMatches.filter(m => (this.isChineseSource(m.entry.word)
      ? !!chineseBoundaries && chineseBoundaries.has(m.start) && chineseBoundaries.has(m.end)
      : this.isWordBoundary(text, m.start, m.end - m.start, m.entry.key))
      && !this.isFormulaUsedInsideSentence(text, m)
      && this.passesVerbGuard(m.entry.word, m.entry.key, text, m.end));

    // Prefer longer multi-word source keys over overlapping single words.
    bounded.sort((a, b) => (
      a.start - b.start
      || this.countKeyWords(b.entry.key) - this.countKeyWords(a.entry.key)
      || (b.end - b.start) - (a.end - a.start)
    ));

    const result = [];
    const used = new Set();

    for (const match of bounded) {
      let overlap = false;
      for (let i = match.start; i < match.end; i++) {
        if (used.has(i)) { overlap = true; break; }
      }
      if (overlap) continue;

      const key = match.entry.key;
      const candidates = (this.wordMap.get(key) || [])
        .filter(candidate => this.passesVerbGuard(candidate, key, text, match.end));
      const resolved = this.disambiguate(candidates, text, match.start);
      if (!resolved) continue;

      for (let i = match.start; i < match.end; i++) used.add(i);

      result.push({
        start: match.start,
        end: match.end,
        original: text.substring(match.start, match.end),
        matchedForm: key,
        word: resolved,
      });
    }

    return result.sort((a, b) => a.start - b.start);
  }

  // Greetings and farewells ("good night" → buenas noches, "see you" → nos
  // vemos) are formulas. Inside a sentence the same words are a noun phrase
  // ("a good night's sleep") or a verb phrase ("excited to see you"), and the
  // formula's translation is wrong there.
  static FORMULA_LEADS = {
    en: new Set(['a', 'an', 'the', 'this', 'that', 'every', 'one', 'to', 'not', 'never',
      'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
      'gonna', 'wanna', 'want', 'did', 'didn\'t', 'can\'t', 'won\'t', 'couldn\'t', 'wouldn\'t']),
    es: new Set(['un', 'una', 'unos', 'unas', 'el', 'la', 'los', 'las', 'que', 'de', 'para', 'no']),
  };

  isFormula(word, key) {
    const pos = String(word && word.part_of_speech || '').toLowerCase();
    if (pos === 'interjection' || pos === 'phrase') return true;
    return !pos && this.countKeyWords(key) > 1;
  }

  isFormulaUsedInsideSentence(text, match) {
    const word = match.entry.word;
    if (this.isChineseSource(word) || this.isChineseTarget(word)) return false;
    if (!this.isFormula(word, match.entry.key)) return false;
    if (/^['’]s(?![\p{L}\p{N}])/u.test(text.slice(match.end, match.end + 3))) return true;
    const source = String(word.search_language || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
    const before = text.slice(Math.max(0, match.start - 24), match.start);
    const previous = (before.match(/([\p{L}'’]+)\s+$/u) || [])[1];
    return !!previous && VocabMatcher.FORMULA_LEADS[source].has(previous.toLowerCase().replace(/’/g, '\''));
  }

  countKeyWords(key) {
    const matches = String(key || '').match(/\S+/g);
    return matches ? matches.length : 0;
  }

  groupAdjacentMatches(matches, text) {
    if (matches.length === 0) return { singles: [], phrases: [] };

    const { isGlueGap, MAX_GAP_CHARS, MIN_PHRASE_WORDS } = window.GrammarRules || {};
    if (!isGlueGap) return { singles: matches, phrases: [] };

    const sourceLang = this.detectSourceLanguage(matches);
    // Chinese occurrences have authored Source Forms and are validated one at
    // a time. The generic English/Spanish glue-word phrase builder cannot
    // establish that adjacent Chinese segments form a reviewed replacement.
    if (sourceLang === 'zh') return { singles: matches, phrases: [] };
    // Chinese targets are islands, never bridges: singles only, never composed.
    if (matches.some(match => this.isChineseTarget(match.word))) return { singles: matches, phrases: [] };

    const groups = [];
    let currentGroup = [matches[0]];

    for (let i = 1; i < matches.length; i++) {
      const prev = currentGroup[currentGroup.length - 1];
      const curr = matches[i];
      const gapText = text.substring(prev.end, curr.start);

      // Never group across a line break or a sentence terminator: the
      // validation sentence ends there (see _extractSentence), so a phrase
      // spanning it could not be located inside its own sentence.
      const crossesBreak = /[\r\n.!?。！？]/.test(gapText);
      const isAdjacent = !crossesBreak && gapText.length <= MAX_GAP_CHARS && isGlueGap(gapText, sourceLang);
      const containsContextualVerb = sourceLang === 'es'
        && currentGroup.some(match => this.isContextualVerbMatch(match));

      // A Spanish finite verb may need to grow an omitted English subject.
      // Keep it out of the generic VERB + NOUN phrase rule, and stop an
      // explicit PRONOUN + VERB group before later unmatched context.
      if (isAdjacent && !containsContextualVerb && prev.word.validation_version !== 3 && curr.word.validation_version !== 3) {
        currentGroup.push(curr);
      } else {
        groups.push(currentGroup);
        currentGroup = [curr];
      }
    }
    groups.push(currentGroup);

    const singles = [];
    const phrases = [];

    for (const group of groups) {
      if (group.length >= (MIN_PHRASE_WORDS || 2)) {
        phrases.push({
          matches: group,
          sourceText: text.substring(group[0].start, group[group.length - 1].end),
          start: group[0].start,
          end: group[group.length - 1].end,
        });
      } else {
        singles.push(...group);
      }
    }

    return { singles, phrases };
  }

  detectSourceLanguage(matches) {
    for (const m of matches) {
      if (m.word && m.word.search_language) return m.word.search_language;
    }
    return 'en';
  }

  isSlashSeparatedGloss(value) {
    return String(value || '').split(/\s*\/\s*/).filter(Boolean).length > 1;
  }

  isContextualVerbMatch(match) {
    const word = match && match.word;
    if (!word) return false;
    return String(word.search_language || '').toLowerCase().startsWith('es')
      && String(word.part_of_speech || '').toLowerCase() === 'verb'
      && !/\s/.test(String(match.original || match.matchedForm || '').trim())
      && !/\s/.test(String(word.term || '').trim());
  }

  isChineseTarget(word) {
    const code = String(word && word.term_language || '').toLowerCase().replace(/_/g, '-');
    return code === 'zh' || code.startsWith('zh-');
  }

  isChineseSource(word) {
    const code = String(word && word.search_language || '').toLowerCase().replace(/_/g, '-');
    return code === 'zh' || code.startsWith('zh-');
  }

  getChineseBoundaries(text) {
    if (!this.chineseSegmenter) return null;
    const boundaries = new Set([0, text.length]);
    for (const item of this.chineseSegmenter.segment(text)) {
      boundaries.add(item.index);
      boundaries.add(item.index + item.segment.length);
    }
    return boundaries;
  }

  isWordBoundary(text, start, length, key = '') {
    if (this.isBoundarylessScript(key)) {
      return true;
    }

    const end = start + length;
    const boundaryRe = /[\s.,;:!?'"()\[\]{}\-\/\\<>@#$%^&*+=|~`\u2014\u2013\u00a1\u00bf]/;

    if (start > 0 && !boundaryRe.test(text[start - 1])) return false;
    if (end < text.length && !boundaryRe.test(text[end])) return false;

    return true;
  }

  isBoundarylessScript(text) {
    return /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(text);
  }

  disambiguate(candidates, text, matchIdx) {
    if (!candidates || candidates.length === 0) return null;

    const { sentence, offset } = this._extractSentence(text, matchIdx);

    if (candidates.length === 1) {
      const chosen = this.cloneCandidate(candidates[0]);
      chosen._candidateIds = [candidates[0].id];
      chosen._sentenceContext = sentence;
      chosen._matchOffset = offset;
      this._attachContextualRewrite(chosen, [candidates[0]], sentence, offset);
      return chosen;
    }

    const sentenceHash = String(this._stableHash(sentence));
    const surrounding = text.substring(Math.max(0, matchIdx - 60), Math.min(text.length, matchIdx + 60)).toLowerCase();

    const scored = candidates.map(candidate => {
      let hintScore = 0;
      const hint = (candidate.context_hint || '').toLowerCase();
      if (hint) {
        const keywords = hint.split(/[\s,;/]+/).filter(k => k.length > 2);
        for (const keyword of keywords) {
          if (surrounding.includes(keyword)) hintScore += 1;
        }
      }

      let domainScore = 0;
      if (Array.isArray(candidate.domain_tags)) {
        for (const tag of candidate.domain_tags) {
          if (typeof tag === 'string' && tag.length > 1 && surrounding.includes(tag.toLowerCase())) {
            domainScore += 1;
          }
        }
      }

      const total = hintScore + Math.min(4, domainScore);
      return {
        candidate,
        score: total,
        hintScore,
      };
    });

    const groups = new Map();
    for (const row of scored) {
      const meaningKey = row.candidate.meaning_key || `mk_${row.candidate.id}`;
      if (!groups.has(meaningKey)) {
        groups.set(meaningKey, {
          meaningKey,
          maxScore: -1,
          sumScore: 0,
          hintScore: 0,
          rows: [],
        });
      }
      const group = groups.get(meaningKey);
      group.maxScore = Math.max(group.maxScore, row.score);
      group.sumScore += row.score;
      group.hintScore += row.hintScore;
      group.rows.push(row);
    }

    const sortedGroups = [...groups.values()].sort((a, b) => (
      b.maxScore - a.maxScore
      || b.sumScore - a.sumScore
      || b.hintScore - a.hintScore
      || a.meaningKey.localeCompare(b.meaningKey)
    ));

    const bestGroup = sortedGroups[0];
    if (!bestGroup || bestGroup.rows.length === 0) {
      const fallback = this.cloneCandidate(candidates[0]);
      fallback._isAmbiguous = true;
      fallback._candidateIds = candidates.map(c => c.id);
      fallback._sentenceContext = sentence;
      fallback._matchOffset = offset;
      return fallback;
    }

    const chosenCandidate = this._selectWeightedVariant(bestGroup.rows, bestGroup.meaningKey, sentenceHash);
    const chosen = this.cloneCandidate(chosenCandidate);

    const sortedByScore = scored
      .slice()
      .sort((a, b) => b.score - a.score || String(a.candidate.id).localeCompare(String(b.candidate.id)));
    const topScore = sortedByScore[0] ? sortedByScore[0].score : 0;
    const alternatives = sortedByScore.slice(0, 3).map(row => ({
      id: row.candidate.id,
      term: row.candidate.term,
      meaning_key: row.candidate.meaning_key || `mk_${row.candidate.id}`,
      confidence: topScore > 0 ? Number((row.score / topScore).toFixed(3)) : 0,
    }));

    chosen._isAmbiguous = true;
    chosen._candidateIds = candidates.map(c => c.id);
    chosen._sentenceContext = sentence;
    chosen._matchOffset = offset;
    chosen._localMeaningKey = bestGroup.meaningKey;
    chosen._alternatives = alternatives;
    chosen._localConfidence = topScore > 0 ? Number((Math.min(1, topScore / 8)).toFixed(3)) : 0;
    chosen._localMethod = 'local';
    this._attachContextualRewrite(chosen, candidates, sentence, offset);

    return chosen;
  }

  _attachContextualRewrite(chosen, candidates, sentence, offset) {
    if (this.isChineseTarget(chosen)) return;
    const sourceLanguage = String(chosen.search_language || '').toLowerCase();
    const targetTerm = String(chosen.term || '').trim();
    if (!sourceLanguage.startsWith('es')
      || String(chosen.part_of_speech || '').toLowerCase() !== 'verb'
      || /\s/.test(targetTerm)) {
      return;
    }
    chosen._needsContextualRewrite = true;
    chosen._contextualCandidateIds = candidates.map(candidate => candidate.id);
    chosen._sentenceContext = sentence;
    chosen._matchOffset = offset;
  }

  _selectWeightedVariant(rows, meaningKey, sentenceHash) {
    if (!rows || rows.length === 0) return null;
    if (rows.length === 1) return rows[0].candidate;

    const weekBucket = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
    const seedText = `${this.rotationSalt}|${meaningKey}|${sentenceHash}|${weekBucket}`;
    const seed = this._stableHash(seedText);

    const weighted = rows.map(row => ({
      candidate: row.candidate,
      weight: Math.min(1000, Math.max(1, parseInt(row.candidate.variant_weight || 100, 10) || 100)),
    }));

    const totalWeight = weighted.reduce((sum, item) => sum + item.weight, 0);
    if (totalWeight <= 0) return rows[0].candidate;

    let pick = (seed % totalWeight) + 1;
    for (const item of weighted) {
      pick -= item.weight;
      if (pick <= 0) return item.candidate;
    }

    return weighted[weighted.length - 1].candidate;
  }

  cloneCandidate(candidate) {
    return {
      ...candidate,
      source_forms: Array.isArray(candidate.source_forms) ? [...candidate.source_forms] : [],
      domain_tags: Array.isArray(candidate.domain_tags) ? [...candidate.domain_tags] : [],
    };
  }

  _stableHash(input) {
    const str = String(input || '');
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  _extractSentence(text, position) {
    let start = position;
    while (start > 0 && !/[.!?。！？\n]/.test(text[start - 1])) {
      start--;
    }
    while (start < position && /\s/.test(text[start])) {
      start++;
    }

    let end = position;
    while (end < text.length && !/[.!?。！？\n]/.test(text[end])) {
      end++;
    }
    if (end < text.length) end++;

    const raw = text.substring(start, end);
    const leading = raw.length - raw.trimStart().length;
    const sentence = raw.trim();
    const offset = position - start - leading;

    return { sentence, offset: Math.max(0, offset) };
  }
}

if (typeof window !== 'undefined') {
  window.VocabMatcher = VocabMatcher;
}

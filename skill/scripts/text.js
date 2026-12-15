// Text utilities shared by the evaluator: Unicode normalisation, boundaries, sections, sentences.

export const norm = s => (s || '').normalize('NFKC').replace(/\r/g, '').replace(/ё/g, 'е').replace(/Ё/g, 'Е');

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const L = '[\\p{L}\\p{N}]';

// Whole-term match with Unicode boundaries, case-insensitive. "1С" does not match inside "Р1С".
export const termRegex = term => new RegExp(`(?<!${L})${escRe(norm(term)).replace(/\s+/g, '[\\s\\-]+')}(?!${L})`, 'giu');

const HEADINGS = [
  ['requirements', 'требовани[яй]|ожидани[яй]|обязанности|задачи|чем\\s+предстоит\\s+заниматься|что\\s+нужно\\s+делать|что\\s+мы\\s+ждем|requirements|responsibilities|you\\s+will|what\\s+you.ll\\s+do|must\\s+have|qualifications'],
  ['optional', 'будет\\s+плюсом|желательно|приветствуется|nice\\s+to\\s+have|bonus\\s+points|preferred|плюсом\\s+будет'],
  ['context', 'условия|мы\\s+предлагаем|о\\s+компании|о\\s+нас|о\\s+проекте|бонусы|what\\s+we\\s+offer|we\\s+offer|benefits|about\\s+us|about\\s+the\\s+company'],
];
const HEADING_RE = new RegExp(`^\\s*(?:[#*•\\-–—]\\s*)?(${HEADINGS.map(([, re]) => re).join('|')})[^\\n]{0,40}:?\\s*$`, 'gimu');
// Same headings inside a line («… Требования: … Будет плюсом: …»): some sources flatten the page into one line.
// Capitalised heading + colon only, so that «понимание: как работает» or «решать задачи: …» stay plain text.
const INLINE_HEADING_RE = new RegExp(`(?<=^|[\\s.;!?])(${HEADINGS.map(([, re]) => re).join('|')})\\s*:`, 'giu');
const kindOf = name => HEADINGS.find(([, re]) => new RegExp(`^(?:${re})`, 'iu').test(name))[0];

// Splits a description into sections with their offsets. Text before the first heading (or without headings) is 'unstructured'.
export function sections(desc) {
  const text = norm(desc);
  const lineMarks = [...text.matchAll(HEADING_RE)].map(m => ({ i: m.index, end: m.index + m[0].length, kind: kindOf(m[1].toLowerCase()) }));
  const inlineMarks = [...text.matchAll(INLINE_HEADING_RE)]
    .filter(m => m[1][0] !== m[1][0].toLowerCase() && !lineMarks.some(l => m.index >= l.i && m.index < l.end))
    .map(m => ({ i: m.index, kind: kindOf(m[1].toLowerCase()) }));
  const marks = [...lineMarks, ...inlineMarks].sort((a, b) => a.i - b.i);
  const out = [];
  if (!marks.length) return text.trim() ? [{ kind: 'unstructured', start: 0, text }] : [];
  if (text.slice(0, marks[0].i).trim()) out.push({ kind: 'unstructured', start: 0, text: text.slice(0, marks[0].i) });
  marks.forEach((m, k) => out.push({ kind: m.kind, start: m.i, text: text.slice(m.i, marks[k + 1] ? marks[k + 1].i : text.length) }));
  return out;
}

export const OPTIONAL_MARKERS = /будет\s+плюсом|плюсом\s+будет|как\s+плюс|приветству|желательн|не\s+обязател|необязател|не\s+требуется|nice\s+to\s+have|is\s+a\s+plus|would\s+be\s+a\s+plus|preferred|optional|bonus|not\s+required|not\s+mandatory/iu;
export const NEGATION_MARKERS = /(?<![\p{L}])(без|не\s+используем|не\s+работаем|не\s+связан|кроме|no|not|without|никакого)(?![\p{L}])/iu;
export const REQUIRED_MARKERS = /обязател|необходим|требуется|нужен|нужна|нужно|must|required|mandatory|опыт\s+(?:работы\s+)?(?:с|в|на)|знание|владение|experience\s+(?:with|in)|strong\s+knowledge|разработк/iu;

export const quote = (text, index, len) => {
  const start = Math.max(0, index - 60), end = Math.min(text.length, index + len + 60);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '');
};

// Explicit closure statements of a vacancy page or post (text after norm(): «е» instead of «ё»).
const CLOSED_MARKERS = /вакансия\s+(?:в\s+архиве|закрыта|неактуальна|больше\s+не\s+актуальна|снята\s+с\s+публикации)|перенес\p{L}*\s+(?:эту\s+)?вакансию\s+в\s+архив|прием\s+откликов\s+(?:закрыт|завершен|остановлен|приостановлен)|позиция\s+(?:уже\s+)?закрыта|набор\s+закрыт|this\s+(?:job|position|vacancy)\s+(?:is\s+no\s+longer\s+available|is\s+closed|has\s+been\s+filled|has\s+expired)|no\s+longer\s+accepting\s+applications|job\s+(?:posting\s+)?has\s+expired/iu;

// Quote of the closure statement, or null.
export const closedMarker = text => {
  const t = norm(text);
  const m = CLOSED_MARKERS.exec(t);
  return m ? quote(t, m.index, m[0].length) : null;
};

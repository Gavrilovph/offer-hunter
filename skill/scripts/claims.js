// Checks one sentence of an application against the facts it is based on. Pure functions.
// The code compares numbers, names and strong words. It cannot judge the meaning of a sentence, so the user still reads every one next to its facts.
import { norm, termRegex } from './text.js';

const word = list => `(?<![\\p{L}\\p{N}])(?:${list})(?![\\p{L}\\p{N}])`;

const NUMBER_WORDS = [
  ['2', 'два|две|двух|двум|двумя|оба|обе|two|both'], ['3', 'три|трех|трем|тремя|three'], ['4', 'четыре|четырех|четырем|four'], ['5', 'пять|пяти|five'],
  ['6', 'шесть|шести|six'], ['7', 'семь|семи|seven'], ['8', 'восемь|восьми|eight'], ['9', 'девять|девяти|nine'], ['10', 'десять|десяти|ten'],
  ['dozens', 'десятки|десятков|десятками|dozens?'], ['hundreds', 'сто|ста|сотни|сотен|сотнями|hundreds?'], ['thousands', 'тысяча|тысячи|тысяч|thousands?|миллион\\p{L}*|millions?'],
  ['half', 'половин\\p{L}*|half'], ['x2', 'вдвое|удвои\\p{L}*|twice|doubled?'], ['x3', 'втрое|утрои\\p{L}*|tripled?'],
].map(([value, list]) => [value, new RegExp(word(list), 'iu'), list]);

// «3 months» in a fact does not confirm «3 years» in a letter.
const UNITS = [['years', 'лет|год\\p{L}*|years?'], ['months', 'месяц\\p{L}*|months?'], ['weeks', 'недел\\p{L}*|weeks?'], ['days', 'дн\\p{L}*|день|days?']];
const DURATIONS = UNITS.flatMap(([unit, units]) => [['', '\\d+(?:[.,]\\d+)*'], ...NUMBER_WORDS.map(([value, , list]) => [value, list])]
  .map(([value, list]) => [value, unit, new RegExp(`(?<![\\p{L}\\p{N}])(${list})\\+?[\\s-]+(?:${units})(?![\\p{L}])`, 'giu')]));

// Words that raise the role, the level or the scale of the work. Each is allowed only when a source says the same.
const STRENGTH = [
  '(?:со)?руковод\\p{L}*|руковожу|возглав\\p{L}*|управля\\p{L}*|тимлид\\p{L}*|техлид\\p{L}*|лид|лида|led|lead|leads|leading|managed?|managing|head|supervis\\p{L}*',
  'ментор\\p{L}*|наставн\\p{L}*|обучал\\p{L}*|mentor\\p{L}*|coach\\p{L}*',
  'senior|сеньор\\p{L}*|старш\\p{L}*|ведущ\\p{L}*|principal|staff|architect\\p{L}*|архитект\\p{L}*',
  'самостоятельн\\p{L}*|единолично|в\\s+одиночку|independently|single-handedly|solely|alone|on\\s+my\\s+own',
  'с\\s+нуля|from\\s+scratch|ground\\s+up',
  'весь|всю|целиком|полностью|entire|entirely|whole|fully',
  'эксперт\\p{L}*|глубок\\p{L}*|уверенн\\p{L}*|отличн\\p{L}*|продвинут\\p{L}*|профессионал\\p{L}*|в\\s+совершенстве|expert\\p{L}*|deep|deeply|strong|strongly|proficien\\p{L}*|advanced|extensive|excellent|solid',
  'коммерческ\\p{L}*|в\\s+продакшене?|production|commercial',
].map(list => new RegExp(word(list), 'iu'));

// Technologies that the search for capital letters misses: lower case in English and Cyrillic spellings.
const TECHNOLOGIES = new RegExp(word(['react', 'реакт\\p{L}*', 'angular', 'ангуляр\\p{L}*', 'svelte', 'next', 'redux', 'webpack', 'вебпак\\p{L}*', 'docker', 'докер\\p{L}*', 'kubernetes', 'кубер\\p{L}*',
  'graphql', 'jest', 'vitest', 'cypress', 'playwright', 'storybook', 'node', 'нод[аеуы]', 'php', 'python', 'питон\\p{L}*', 'java', 'golang', 'rust', 'sql', 'postgres\\p{L}*', 'mongodb', 'redis', 'kafka',
  'aws', 'azure', 'websockets?', 'вебсокет\\p{L}*', 'webgl', 'jquery', 'bootstrap', 'wordpress', 'bitrix', 'битрикс\\p{L}*', 'typescript', 'тайпскрипт\\p{L}*', 'nuxt', 'накст\\p{L}*', 'vue', 'pinia', 'vuex',
  'tailwind', 'electron', 'электрон', 'jenkins', 'stripe', 'figma', 'gitlab', 'ssr', 'ssg', 'seo', 'pwa', 'бэкенд\\p{L}*', 'backend', 'фулл?ст[еэ]к\\p{L}*', 'fullstack', 'full-stack', 'devops'].join('|')), 'giu');

const LATIN = /[A-Za-z][A-Za-z0-9]*(?:[./&'’-][A-Za-z0-9]+)*[+#]*/g;
const GENERAL = new Set(['frontend', 'front-end', 'web', 'it', 'hr', 'cv', 'email', 'i']);

const latin = text => [...norm(text).matchAll(LATIN)].map(m => ({ value: m[0], key: m[0].toLowerCase().replace(/['’]s$/, ''), index: m.index }));
const CALENDAR_YEAR = /^(?:19|20)\d\d$/;

// «Vue 3» is a name, not a quantity: the 3 in it does not confirm «3 years».
const VERSIONED = new RegExp(TECHNOLOGIES.source + '\\s+(\\d+(?:\\.\\d+)*)(?![\\p{L}\\p{N}%+])', 'giu');
const numbers = text => {
  const found = new Set();
  const t = norm(text).replace(VERSIONED, m => { found.add(m.toLowerCase().replace(/\s+/g, ' ')); return ' '; });
  for (const [n] of t.matchAll(/\d+(?:[.,]\d+)*/g)) found.add(n.replace(',', '.'));
  for (const [value, re] of NUMBER_WORDS) if (re.test(t)) found.add(value);
  for (const [value, unit, re] of DURATIONS) for (const m of t.matchAll(re)) if (!CALENDAR_YEAR.test(m[1])) found.add(`${value || m[1].replace(',', '.')} ${unit}`);
  return found;
};

// In Russian text every Latin word is a name. In English text it is a word with a digit, a dot or a capital letter outside the beginning of a sentence.
function names(text, language) {
  const t = norm(text);
  const startsSentence = i => /(?:^|[.!?:]\s+|\n\s*)["«“(]*$/.test(t.slice(0, i));
  const special = ({ value, index }) => /[\d+#]|[a-z][A-Z]|[a-z]\.[a-z]|^[A-Z]{2,}/.test(value) || (/^[A-Z]/.test(value) && !startsSentence(index));
  return latin(t).filter(x => language === 'ru' || special(x)).map(x => x.key);
}

// sources: texts the sentence may rely on. allowed: names that are not a claim, such as the employer's.
export function checkText(text, { sources, allowed = [], language }) {
  const known = sources.map(norm).join('\n'), knownNumbers = numbers(known);
  const knownNames = new Set([...GENERAL, ...[...sources, ...allowed].flatMap(s => latin(s).map(x => x.key))]);
  const t = norm(text), problems = [];
  const add = (type, value) => { if (!problems.some(p => p.type === type && p.value === value)) problems.push({ type, value }); };
  for (const n of numbers(t)) if (!knownNumbers.has(n)) add('number', n);
  for (const name of names(t, language)) if (!knownNames.has(name)) add('name', name);
  for (const [term] of t.matchAll(TECHNOLOGIES)) if (!knownNames.has(term.toLowerCase()) && !termRegex(term).test(known)) add('name', term.toLowerCase());
  for (const re of STRENGTH) { const hit = re.exec(t); if (hit && !re.test(known)) add('strength', hit[0].toLowerCase()); }
  return problems;
}

const SELF = new RegExp(word('я|мой|моя|мое|мои|моего|моей|моих|моем|у\\s+меня|опыт\\p{L}*|работал\\p{L}*|делал\\p{L}*|сделал\\p{L}*|разраб[ао]т\\p{L}*л|писал|использ\\p{L}*л|использую|пишу|знаю|знаком\\p{L}*|владею|умею|понимаю|освоил\\p{L}*|изучал\\p{L}*|my|I[\'’]ve|I\\s+(?:have|use|know|can|work\\p{L}*|built|build|made|did|wrote)|experience|experienced|skilled'), 'iu');
export const isAboutCandidate = text => SELF.test(norm(text));
export const hasNegation = text => new RegExp(word('не|нет|без|not|no|never|haven[\'’]t|don[\'’]t|without'), 'iu').test(norm(text));

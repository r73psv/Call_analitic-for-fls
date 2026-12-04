/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AnalysisResult } from '../types.js';
import { stripIvrFromTranscript } from './transcriptUtils.js';

const ABSENCE_MASTER_RE =
  /^(?:не\s+(?:озвучено|указан[аоы]?|выбран[ао]?|применимо|подтверждено(?:\s+стенограммой)?|выбирался(?:\s*\([^)]*\))?)|по\s+действующей\s+записи(?:\s+клиента)?|требует\s+проверки|нет|null|н\/д|—|-|\s)*$/i;

const MASTER_PREFIX_RE =
  /^(?:(?:к|у|от|про|для)\s+)?(?:(?:топ[-\s]?|старш(?:ему|его|ий|ая)|главн(?:ому|ого|ый|ая)|ведущ(?:ему|его|ий|ая))\s+)?(?:мастер(?:у|а|ом|е)?|специалист(?:у|а|ом|е)?|парикмахер(?:у|а)?|косметолог(?:у|а)?|бровист(?:у|а)?|визажист(?:у|а)?)\s+/iu;

const SIMPLE_PREP_PREFIX_RE = /^(?:к|у|от|про)\s+/iu;

const NON_MASTER_NOISE_WORDS = new Set([
  'мастер', 'мастеру', 'мастера', 'мастером', 'мастере',
  'специалист', 'специалисту', 'специалиста',
  'администратор', 'менеджер', 'клиент', 'гость', 'девушка', 'девочка', 'девочке',
  'салон', 'студия', 'студио', 'фэшн', 'фешен', 'лук', 'лик', 'liq', 'fashion', 'look', 'studio',
  'завтра', 'сегодня', 'послезавтра', 'вчера', 'утром', 'вечером', 'днем', 'днём',
  'запись', 'записи', 'записаться', 'записана', 'записан', 'записаны', 'записались',
  'иду', 'идем', 'идём', 'приду', 'еду', 'подойду', 'буду', 'могу', 'хочу', 'нужно', 'надо',
  'маникюр', 'педикюр', 'стрижка', 'стрижку', 'окрашивание', 'брови', 'ресницы', 'укладка', 'макияж',
  'не', 'нет', 'да', 'или', 'на', 'по', 'в', 'во', 'к', 'ко', 'у', 'с', 'со', 'от', 'до', 'за', 'при',
]);

/**
 * Словарь соответствия уменьшительно-ласкательных и разговорных форм русских имён
 * их каноническим полным формам (строго в нижнем регистре, с заменой ё -> е).
 */
const DIMINUTIVE_TO_CANONICAL: Record<string, string> = {
  // Женские имена
  'настя': 'анастасия', 'насте': 'анастасия', 'насти': 'анастасия', 'настю': 'анастасия', 'настенька': 'анастасия',
  'катя': 'екатерина', 'кате': 'екатерина', 'кати': 'екатерина', 'катю': 'екатерина', 'катюша': 'екатерина', 'катерина': 'екатерина', 'катерине': 'екатерина', 'катерины': 'екатерина',
  'лена': 'елена', 'лене': 'елена', 'лены': 'елена', 'лену': 'елена', 'леночка': 'елена',
  'таня': 'татьяна', 'тане': 'татьяна', 'тани': 'татьяна', 'таню': 'татьяна', 'танюша': 'татьяна',
  'даша': 'дарья', 'даше': 'дарья', 'даши': 'дарья', 'дашу': 'дарья', 'дария': 'дарья', 'дарии': 'дарья',
  'аня': 'анна', 'ане': 'анна', 'ани': 'анна', 'аню': 'анна', 'анюта': 'анна', 'анечка': 'анна',
  'ира': 'ирина', 'ире': 'ирина', 'иры': 'ирина', 'иру': 'ирина', 'ирочка': 'ирина',
  'оля': 'ольга', 'оле': 'ольга', 'оли': 'ольга', 'олю': 'ольга', 'олечка': 'ольга',
  'маша': 'мария', 'маше': 'мария', 'маши': 'мария', 'машу': 'мария', 'маруся': 'мария', 'марья': 'мария',
  'наташа': 'наталья', 'наташе': 'наталья', 'наташи': 'наталья', 'наташу': 'наталья', 'наталия': 'наталья', 'наталии': 'наталья',
  'света': 'светлана', 'свете': 'светлана', 'светы': 'светлана', 'свету': 'светлана', 'светик': 'светлана',
  'юля': 'юлия', 'юле': 'юлия', 'юли': 'юлия', 'юлю': 'юлия', 'юлечка': 'юлия',
  'ксюша': 'ксения', 'ксюше': 'ксения', 'ксюши': 'ксения', 'ксюшу': 'ксения', 'ксюха': 'ксения',
  'вика': 'виктория', 'вике': 'виктория', 'вики': 'виктория', 'вику': 'виктория',
  'поля': 'полина', 'поле': 'полина', 'поли': 'полина', 'полю': 'полина', 'полинка': 'полина',
  'крис': 'кристина', 'кристи': 'кристина', 'кристиночка': 'кристина',
  'ариша': 'арина', 'арише': 'арина', 'ариши': 'арина', 'аришу': 'арина',
  'алинка': 'алина', 'алиночка': 'алина',
  'лера': 'валерия', 'лере': 'валерия', 'леры': 'валерия', 'леру': 'валерия',
  'ника': 'вероника', 'нике': 'вероника', 'ники': 'вероника', 'нику': 'вероника',
  'лиза': 'елизавета', 'лизе': 'елизавета', 'лизы': 'елизавета', 'лизу': 'елизавета',
  'соня': 'софья', 'соне': 'софья', 'сони': 'софья', 'соню': 'софья', 'софия': 'софья', 'софии': 'софья',
  'валя': 'валентина', 'вале': 'валентина', 'вали': 'валентина', 'валю': 'валентина',
  'люда': 'людмила', 'люде': 'людмила', 'люды': 'людмила', 'люду': 'людмила',
  'галя': 'галина', 'гале': 'галина', 'гали': 'галина', 'галю': 'галина',
  'надя': 'надежда', 'наде': 'надежда', 'нади': 'надежда', 'надю': 'надежда',
  'рита': 'маргарита', 'рите': 'маргарита', 'риты': 'маргарита', 'риту': 'маргарита',
  'оксанка': 'оксана', 'яна': 'яна', 'яне': 'яна', 'яны': 'яна', 'яну': 'яна',
  'женя': 'евгения', 'жене': 'евгения', 'жени': 'евгения', 'женю': 'евгения',
  'саша': 'александра', 'саше': 'александра', 'саши': 'александра', 'сашу': 'александра',
  'дианка': 'диана', 'маринка': 'марина', 'мариша': 'марина', 'уля': 'ульяна', 'уле': 'ульяна',
  'варя': 'варвара', 'варе': 'варвара', 'вари': 'варвара', 'варю': 'варвара',
  'тоня': 'антонина', 'тоне': 'антонина', 'тони': 'антонина',
  'люба': 'любовь', 'любе': 'любовь', 'любы': 'любовь',
  'эльвира': 'эльвира', 'эля': 'эльвира', 'эле': 'эльвира',
  'гуля': 'гульнара', 'гуле': 'гульнара',
  'алсу': 'алсу',
  'диля': 'диляра', 'диле': 'диляра',
  // Мужские имена
  'дима': 'дмитрий', 'диме': 'дмитрий', 'димы': 'дмитрий', 'диму': 'дмитрий',
  'сережа': 'сергей', 'сереже': 'сергей', 'сережи': 'сергей',
  'леша': 'алексей', 'леше': 'алексей', 'леши': 'алексей',
  'миша': 'михаил', 'мише': 'михаил', 'миши': 'михаил',
  'макс': 'максим', 'максу': 'максим', 'макса': 'максим',
  'вова': 'владимир', 'вове': 'владимир', 'вовы': 'владимир',
  'коля': 'николай', 'коле': 'николай', 'коли': 'николай',
  'костя': 'константин', 'косте': 'константин', 'кости': 'константин',
  'стас': 'станислав', 'стасу': 'станислав', 'стаса': 'станислав',
  'влад': 'владислав', 'владу': 'владислав', 'влада': 'владислав',
  'ваня': 'иван', 'ване': 'иван', 'вани': 'иван',
  'паша': 'павел', 'паше': 'павел', 'паши': 'павел',
  'рома': 'роман', 'роме': 'роман', 'ромы': 'роман',
  'тема': 'артем', 'теме': 'артем', 'артему': 'артем', 'артема': 'артем',
  'ден': 'денис', 'денису': 'денис', 'дениса': 'денис',
  'кириллу': 'кирилл', 'кирилла': 'кирилл',
  'руслану': 'руслан', 'руслана': 'руслан',
  'тимуру': 'тимур', 'тимура': 'тимур',
};

const MASCULINE_ALTERNATIVES: Record<string, string> = {
  'александра': 'александр',
  'евгения': 'евгений',
};

function cleanLetters(word: string): string {
  return word.toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z]/g, '');
}

/**
 * Приводит русское имя или фамилию из косвенного падежа к базовой словарной форме (именительному падежу)
 * без привязки к каким-либо конкретным фамилиям салонов.
 */
export function normalizeRussianNameToken(rawToken: string): string {
  let w = cleanLetters(rawToken);
  if (!w) return '';

  if (DIMINUTIVE_TO_CANONICAL[w]) {
    return DIMINUTIVE_TO_CANONICAL[w];
  }

  // Женские фамилии в род./дат./твор./предл. падежах: -овой/-евой/-иной/-ыной -> -ова/-ева/-ина/-ына; -ской/-цкой -> -ская/-цкая
  if (w.length >= 5 && /(?:овой|евой|иной|ыной)$/.test(w)) {
    w = w.slice(0, -2) + 'а';
  } else if (w.length >= 5 && /(?:ской|цкой)$/.test(w)) {
    w = w.slice(0, -2) + 'ая';
  } else if (w.length >= 5 && /(?:ову|еву|ину|ыну)$/.test(w)) {
    w = w.slice(0, -1) + 'а';
  } else if (w.length >= 6 && /(?:овым|евым|иным|ыным|овом|евом)$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length >= 6 && /(?:ского|цкого|скому|цкому|ским|цким)$/.test(w)) {
    w = w.slice(0, -3) + 'ий';
  } else if (w.length >= 4 && w.endsWith('ией')) {
    w = w.slice(0, -3) + 'ия';
  } else if (w.length >= 4 && w.endsWith('ию')) {
    w = w.slice(0, -2) + 'ия';
  } else if (w.length >= 4 && w.endsWith('ии')) {
    w = w.slice(0, -2) + 'ия';
  } else if (w.length >= 4 && w.endsWith('ье')) {
    w = w.slice(0, -2) + 'ья';
  } else if (w.length >= 4 && w.endsWith('ьи')) {
    w = w.slice(0, -2) + 'ья';
  } else if (w.length >= 4 && w.endsWith('ью')) {
    w = w.slice(0, -2) + 'ья';
  } else if (w.length >= 4 && (w.endsWith('ой') || w.endsWith('ей'))) {
    // Творительный падеж женских имён: Кристиной -> Кристина, Марией уже обработано выше, Дарьей -> Дарья
    if (w.endsWith('ьей')) {
      w = w.slice(0, -3) + 'ья';
    } else if (w.endsWith('ой') && !/(?:ов|ев|ин|ын)ой$/.test(w)) {
      w = w.slice(0, -2) + 'а';
    } else if (w.endsWith('ей') && !w.endsWith('сей') && !w.endsWith('гей') && !w.endsWith('рей')) {
      w = w.slice(0, -2) + 'я';
    }
  } else if (w.length >= 4 && (w.endsWith('е') || w.endsWith('ы') || w.endsWith('у'))) {
    // Дательный/родительный/винительный женских имён на -а: Кристине/Кристины/Кристину -> Кристина, Татьяне -> Татьяна
    if (!w.endsWith('алексе') && !w.endsWith('серге')) {
      w = w.slice(0, -1) + 'а';
    }
  } else if (w.length >= 4 && w.endsWith('и') && !w.endsWith('ии') && !w.endsWith('ри') && !w.endsWith('ли')) {
    // Ольги -> Ольга, Вероники -> Вероника, Вики -> Вика
    w = w.slice(0, -1) + 'а';
  }

  if (DIMINUTIVE_TO_CANONICAL[w]) {
    return DIMINUTIVE_TO_CANONICAL[w];
  }

  return w;
}

/**
 * Фонетический ключ слова для русского языка:
 * схлопывает безударные гласные, оглушает парные согласные, убирает удвоения и мягкий/твёрдый знак.
 * Например: «Христино» и «Кристина» -> «крстн» / «крастн», «Екатирине» и «Екатерина» -> «икатарн».
 */
export function toRussianPhoneticKey(word: string): string {
  let s = normalizeRussianNameToken(word);
  if (!s) return '';
  // Убираем флексию женского/мужского окончания на конце для устойчивости к падежам и ASR
  s = s.replace(/(?:ая|ия|ья|ий|ый|ой|ей|а|я|о|е|и|ы|у|ю)$/, '');
  if (!s) return cleanLetters(word);

  s = s
    .replace(/[ъь]/g, '')
    .replace(/ё/g, 'е')
    .replace(/ц/g, 'тс')
    .replace(/щ/g, 'ш')
    .replace(/й/g, 'и')
    .replace(/х/g, 'к')
    // Оглушение парных согласных
    .replace(/б/g, 'п')
    .replace(/в/g, 'ф')
    .replace(/г/g, 'к')
    .replace(/д/g, 'т')
    .replace(/ж/g, 'ш')
    .replace(/з/g, 'с')
    // Схлопывание гласных, часто путаемых ASR
    .replace(/[оа]/g, 'а')
    .replace(/[еяэиы]/g, 'и')
    .replace(/[ую]/g, 'у')
    // Убираем повторяющиеся подряд буквы
    .replace(/(.)\1+/g, '$1');

  return s;
}

/**
 * Консонантный скелет слова (согласные после оглушения и дедупликации).
 * Позволяет надёжно сопоставлять сильные акустические искажения гласных ASR
 * (например, «уволюовой» -> «флф» === «валиулова» -> «флф»).
 */
function toConsonantSkeleton(word: string): string {
  const phon = toRussianPhoneticKey(word);
  return phon.replace(/[аиуaeiouy]/g, '').replace(/(.)\1+/g, '$1');
}

/**
 * Расстояние Дамерау-Левенштейна (поддерживает перестановку соседних букв — частая опечатка/ошибка ASR).
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}

function normalizedSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return Math.max(0, 1 - damerauLevenshtein(a, b) / maxLen);
}

/**
 * Вычисляет степень фонетического и морфологического сходства двух токенов (имени или фамилии) в [0, 1].
 * Защищено от ложных срабатываний на коротких разных именах (например, «Анна» != «Инна», «Олег» != «Ольга»).
 */
export function scoreNameTokenSimilarity(candidateRaw: string, masterRaw: string): number {
  const candClean = cleanLetters(candidateRaw);
  const mastClean = cleanLetters(masterRaw);
  if (!candClean || !mastClean) return 0;
  if (candClean === mastClean) return 1.0;

  const candNorm = normalizeRussianNameToken(candClean);
  const mastNorm = normalizeRussianNameToken(mastClean);
  if (!candNorm || !mastNorm) return 0;
  if (candNorm === mastNorm) return 0.99;

  // Поддержка унисекс-уменьшительных (Саша -> Александр / Александра, Женя -> Евгений / Евгения)
  if (
    MASCULINE_ALTERNATIVES[candNorm] === mastNorm ||
    MASCULINE_ALTERNATIVES[mastNorm] === candNorm
  ) {
    return 0.96;
  }

  // Явная пара «Алёна» <-> «Елена» допустима как близкая форма, но ниже точного совпадения
  if (
    (candNorm === 'алена' && mastNorm === 'елена') ||
    (candNorm === 'елена' && mastNorm === 'алена')
  ) {
    return 0.88;
  }

  const candPhon = toRussianPhoneticKey(candClean);
  const mastPhon = toRussianPhoneticKey(mastClean);
  const candCons = toConsonantSkeleton(candClean);
  const mastCons = toConsonantSkeleton(mastClean);

  const normDist = damerauLevenshtein(candNorm, mastNorm);
  const normSim = normalizedSimilarity(candNorm, mastNorm);
  const phonDist = damerauLevenshtein(candPhon, mastPhon);
  const phonSim = normalizedSimilarity(candPhon, mastPhon);
  const consDist = damerauLevenshtein(candCons, mastCons);
  const consSim = normalizedSimilarity(candCons, mastCons);

  const minLen = Math.min(candNorm.length, mastNorm.length);
  const maxLen = Math.max(candNorm.length, mastNorm.length);

  // Защита от ложного совпадения коротких разных имён («Анна» vs «Инна», «Олег» vs «Ольга», «Яна» vs «Аня»)
  if (minLen <= 3) {
    return candPhon === mastPhon && candNorm[0] === mastNorm[0] ? 0.86 : 0;
  }
  if (minLen === 4) {
    if (candPhon === mastPhon && (candNorm[0] === mastNorm[0] || phonSim === 1)) {
      // «Анна» (phon='ан') vs «Инна» (phon='ин') сюда не попадут; «Аня» уже приведена к «анна»
      return 0.92;
    }
    if (normDist === 1 && candNorm[0] === mastNorm[0] && phonDist <= 1) {
      return 0.84;
    }
    return 0;
  }

  // Точное совпадение фонетического ключа (например, «Арене» -> «Арина», «Христино» -> «Кристина», «Екатирине» -> «Екатерина»)
  if (candPhon === mastPhon && candPhon.length >= 2) {
    // Доп. защита для 5-буквенных: «Ольга» (phon='алк') vs «Олег» (phon='алик') уже различаются, но проверяем разницу длин
    if (Math.abs(candNorm.length - mastNorm.length) <= 2) {
      return 0.94;
    }
    return 0.86;
  }

  // Сильное совпадение по консонантному скелету для ASR-искажений длинных фамилий/имён
  // (например, «уволюовой» -> «флф» === «валиулова» -> «флф», «кожовникова» === «кожевникова»)
  if (
    candCons.length >= 3 &&
    mastCons.length >= 3 &&
    candCons === mastCons &&
    minLen >= 5 &&
    Math.abs(candNorm.length - mastNorm.length) <= 3 &&
    phonSim >= 0.5
  ) {
    return 0.87;
  }

  // Почти точный консонантный скелет (dist <= 1 при >= 4 согласных) + близкий фонетический ключ
  if (
    candCons.length >= 4 &&
    mastCons.length >= 4 &&
    consDist <= 1 &&
    phonSim >= 0.68 &&
    Math.abs(candNorm.length - mastNorm.length) <= 2
  ) {
    return 0.83;
  }

  // Защита от пары «Ольга» (5) vs «Олег» (4) и подобных коротких разнополых имён
  if (maxLen <= 5) {
    if (normDist === 1 && phonSim >= 0.72) {
      return 0.85;
    }
    if (phonDist === 1 && normSim >= 0.72 && candNorm[0] === mastNorm[0]) {
      return 0.82;
    }
    return 0;
  }

  // Длинные имена и фамилии (>= 6 букв): допускаем 1–2 опечатки / искажения ASR
  if (normDist === 1 || phonDist === 1) {
    const combined = Math.max(normSim, phonSim);
    if (combined >= 0.78) {
      return Math.min(0.92, 0.8 + combined * 0.12);
    }
  }

  if (normDist === 2 && minLen >= 6 && phonSim >= 0.72) {
    return Math.min(0.86, 0.72 + phonSim * 0.14);
  }

  if (phonDist <= 2 && consSim >= 0.75 && minLen >= 6 && Math.abs(candNorm.length - mastNorm.length) <= 2) {
    return Math.min(0.84, 0.7 + consSim * 0.12);
  }

  return 0;
}

interface ParsedMasterEntry {
  canonical: string;
  tokens: string[];
}

function parseMasterEntry(rawMaster: string): ParsedMasterEntry | null {
  const canonical = rawMaster.trim();
  if (canonical.length < 2) return null;
  // Для сопоставления отбрасываем служебные пометки в скобках вроде «Анна (топ-мастер)», но возвращаем исходное canonical
  const withoutParens = canonical.replace(/\([^)]*\)/g, ' ').trim();
  const tokens = withoutParens
    .split(/[\s\-]+/)
    .map((t) => cleanLetters(t))
    .filter((t) => t.length >= 2 && !NON_MASTER_NOISE_WORDS.has(t));
  if (tokens.length === 0) return null;
  return { canonical, tokens };
}

function extractCandidateTokens(rawCandidate: string): string[] {
  let clean = rawCandidate
    .trim()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[«»"'`.,!?;:]/g, ' ')
    .trim();

  // Убираем предлоги и должности в начале фразы
  let prev = '';
  while (clean && clean !== prev) {
    prev = clean;
    clean = clean.replace(MASTER_PREFIX_RE, '').replace(SIMPLE_PREP_PREFIX_RE, '').trim();
  }

  if (!clean || ABSENCE_MASTER_RE.test(clean)) return [];

  const tokens = clean
    .split(/[\s\-]+/)
    .map((t) => cleanLetters(t))
    .filter((t) => t.length >= 2 && !NON_MASTER_NOISE_WORDS.has(t));

  return tokens;
}

/**
 * Вычисляет оценку совпадения токенов кандидата с конкретным мастером из YClients.
 * Возвращает 0, если совпадение недостоверно или фамилия явно противоречит.
 */
function scoreCandidateAgainstMaster(candTokens: string[], master: ParsedMasterEntry): number {
  const mTokens = master.tokens;
  if (candTokens.length === 0 || mTokens.length === 0) return 0;

  // Случай 1: 1 слово у кандидата (например, «Кристине», «Кате», «Валиуловой», «Арене»)
  if (candTokens.length === 1) {
    const c = candTokens[0];
    if (mTokens.length === 1) {
      const s = scoreNameTokenSimilarity(c, mTokens[0]);
      // Небольшой приоритет точному 1-словному мастеру, если в YClients есть и «Елена», и «Елена Иванова»
      return s >= 0.82 ? Math.min(1.0, s + 0.02) : 0;
    }
    let bestTokenScore = 0;
    for (const m of mTokens) {
      const s = scoreNameTokenSimilarity(c, m);
      if (s > bestTokenScore) bestTokenScore = s;
    }
    return bestTokenScore >= 0.82 ? bestTokenScore : 0;
  }

  // Случай 2: 2+ слова у кандидата и 2+ слова у мастера (порядок «Имя Фамилия» или «Фамилия Имя» не важен)
  if (mTokens.length >= 2) {
    // Берём первые 2 значимых токена кандидата и мастера для оптимального двудольного сопоставления
    const c0 = candTokens[0];
    const c1 = candTokens[1];
    const m0 = mTokens[0];
    const m1 = mTokens[1];

    const directA = scoreNameTokenSimilarity(c0, m0);
    const directB = scoreNameTokenSimilarity(c1, m1);
    const swapA = scoreNameTokenSimilarity(c0, m1);
    const swapB = scoreNameTokenSimilarity(c1, m0);

    const directMin = Math.min(directA, directB);
    const swapMin = Math.min(swapA, swapB);

    const [bestA, bestB] =
      directA + directB >= swapA + swapB ? [directA, directB] : [swapA, swapB];
    const minPair = Math.min(bestA, bestB);
    const avgPair = (bestA + bestB) / 2;

    // ОБЯЗАТЕЛЬНО: оба слова должны совпадать (защита от «Татьяна Иванова» -> «Татьяна Валиулова»)
    if (minPair >= 0.78 && avgPair >= 0.83) {
      return Math.min(1.0, avgPair + 0.03);
    }
    // Если одно слово совпало очень точно (>= 0.94, например имя), а второе сильно искажено ASR, но прошло порог (>= 0.76)
    if (Math.max(bestA, bestB) >= 0.94 && minPair >= 0.76) {
      return Math.min(1.0, avgPair + 0.02);
    }
    void directMin;
    void swapMin;
    return 0;
  }

  // Случай 3: 2+ слова у кандидата, но в YClients мастер записан 1 словом (например, «Кристина Мастер» -> «Кристина»)
  // Если у кандидата два настоящих слова (имя + фамилия), а в YClients только имя «Кристина»,
  // сопоставляем только если одно из слов совпало почти идеально (>= 0.94)
  if (mTokens.length === 1) {
    const scores = candTokens.map((c) => scoreNameTokenSimilarity(c, mTokens[0]));
    const best = Math.max(...scores);
    if (best >= 0.94 && candTokens.length === 2) {
      // Допускаем, что клиент/менеджер назвал фамилию мастера, которого в YClients завели только по имени
      return best - 0.04;
    }
  }

  return 0;
}

/**
 * СТРОГО сопоставляет кандидата имени мастера со списком мастеров из YClients.
 * - Если список YClients пуст — всегда возвращает null (никаких фантазий и резервных имён).
 * - Созвучные, склоняемые и искажённые распознаванием имена приводятся к точному каноническому написанию из YClients.
 * - Если имя не совпадает ни с одним мастером из YClients (или неоднозначно между двумя однофамильцами/тёзками), возвращает null.
 */
export function matchMasterToYclientsList(
  rawCandidate: string | null | undefined,
  allowedMasters: readonly string[]
): string | null {
  if (!rawCandidate || typeof rawCandidate !== 'string') return null;
  if (!Array.isArray(allowedMasters) || allowedMasters.length === 0) return null;

  const trimmed = rawCandidate.trim();
  if (!trimmed || ABSENCE_MASTER_RE.test(trimmed)) return null;

  const parsedMasters = allowedMasters
    .map((m) => (typeof m === 'string' ? parseMasterEntry(m) : null))
    .filter((m): m is ParsedMasterEntry => m !== null);
  if (parsedMasters.length === 0) return null;

  // 0. Точное совпадение (без учёта регистра и лишних пробелов)
  const lowerTrimmed = trimmed.toLowerCase().replace(/\s+/g, ' ');
  for (const m of parsedMasters) {
    if (m.canonical.toLowerCase().replace(/\s+/g, ' ') === lowerTrimmed) {
      return m.canonical;
    }
  }

  const candTokens = extractCandidateTokens(trimmed);
  if (candTokens.length === 0) return null;

  const scored: Array<{ canonical: string; score: number }> = [];
  for (const m of parsedMasters) {
    const score = scoreCandidateAgainstMaster(candTokens, m);
    if (score > 0) {
      scored.push({ canonical: m.canonical, score });
    }
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const second = scored[1];

  // Если два разных мастера из YClients имеют практически одинаковый высокий балл
  // (например, «Елена Валиулова» и «Елена Смирнова» при запросе просто «Елена»),
  // НЕ угадываем наугад — возвращаем null, чтобы избежать фантазий
  if (second && top.canonical !== second.canonical && top.score - second.score < 0.03) {
    return null;
  }

  return top.canonical;
}

/**
 * Ищет упоминания мастеров из списка YClients в тексте стенограммы (с учётом падежей и ASR-искажений).
 * Возвращает ТОЛЬКО точное каноническое имя из списка YClients либо null.
 */
export function findYclientsMasterInTranscript(
  transcript: string | null | undefined,
  allowedMasters: readonly string[]
): string | null {
  if (!transcript || typeof transcript !== 'string') return null;
  if (!Array.isArray(allowedMasters) || allowedMasters.length === 0) return null;

  const cleanTranscript = stripIvrFromTranscript(transcript)
    .replace(/(?:салон[а-яё\s]*)?(?:фэшн\s+лук\s+студио|fashion\s+look\s+studio)/gi, ' ');
  if (!cleanTranscript.trim()) return null;

  const candidates: Array<{ canonical: string; score: number; index: number }> = [];
  const pushMatched = (rawPhrase: string, contextScore: number, index: number) => {
    const matched = matchMasterToYclientsList(rawPhrase, allowedMasters);
    if (matched) {
      candidates.push({ canonical: matched, score: contextScore, index });
    }
  };

  // а) Двусловные упоминания с «к / у / мастер / специалист» (включая строчные буквы после ASR)
  for (const match of cleanTranscript.matchAll(
    /(?:^|[^\p{L}\d])(?:к|у|от|мастер(?:у|а)?|специалист(?:у|а)?)\s+(?:мастеру\s+)?([А-ЯЁа-яё]{2,})\s+([А-ЯЁа-яё]{2,})(?=[^\p{L}\d]|$)/gu
  )) {
    const phrase = `${match[1]} ${match[2]}`;
    const idx = match.index ?? 0;
    const around = cleanTranscript.slice(Math.max(0, idx - 50), idx + match[0].length + 50).toLowerCase();
    let s = 8;
    if (/запис|хотел|работает|свободн|перенес|подтверд/i.test(around)) s += 10;
    if (/делал[аи]?|приехал|прошл/i.test(around)) s -= 4;
    pushMatched(phrase, s, idx);
  }

  // б) Искажённые SpeechKit фамилии вида «у уволюовой Татьяны» / «будете у ...овой <Имя>»
  for (const match of cleanTranscript.matchAll(
    /(?:будете\s+у|будете|к|у)\s+([А-ЯЁа-яё]{3,}(?:овой|евой|иной|ыной|ской|цкой))\s+([А-ЯЁа-яё]{2,})/giu
  )) {
    pushMatched(`${match[1]} ${match[2]}`, 14, match.index ?? 0);
  }

  // в) ФИО перед/после статуса расписания
  for (const match of cleanTranscript.matchAll(
    /([А-ЯЁа-яё]{2,}(?:\s+[А-ЯЁа-яё]{2,})?)\s+(?:не\s+работает|работает|свободн[аоы]?|занят[аоы]?|заболел[аи]?)/giu
  )) {
    pushMatched(match[1], 12, match.index ?? 0);
  }

  // г) Явное «мастер X» / «специалист X» (1–2 слова)
  for (const match of cleanTranscript.matchAll(
    /(?:^|[^\p{L}\d])(?:мастер(?:у|а)?|специалист(?:у|а)?)\s+([А-ЯЁа-яё]{2,}(?:\s+[А-ЯЁа-яё]{2,})?)/giu
  )) {
    pushMatched(match[1], 10, match.index ?? 0);
  }

  // д) Одиночные имена с «к / у» в контексте записи/расписания/цены
  for (const match of cleanTranscript.matchAll(
    /(?:^|[^\p{L}\d])(?:к|у)\s+([А-ЯЁа-яё]{3,})(?=[^\p{L}\d]|$)/giu
  )) {
    const word = match[1];
    const idx = match.index ?? 0;
    const around = cleanTranscript.slice(Math.max(0, idx - 50), idx + match[0].length + 50).toLowerCase();
    // Пропускаем самопредставление администратора («меня зовут ...»)
    if (/меня\s+зовут|администратор\s+/i.test(around.slice(0, 35))) continue;
    let s = 5;
    if (/запис|свободн|занят|забронир|стоимост|работает|перенес|подтверд/i.test(around)) s += 6;
    pushMatched(word, s, idx);
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aFull = a.canonical.includes(' ') ? 3 : 0;
    const bFull = b.canonical.includes(' ') ? 3 : 0;
    const totalB = b.score + bFull;
    const totalA = a.score + aFull;
    return totalB !== totalA ? totalB - totalA : b.index - a.index;
  });

  return candidates[0].canonical;
}

const PRESERVED_STATUS_MASTER_LABELS_RE =
  /^(?:не\s+применимо|не\s+выбирался(?:\s*\([^)]*\))?|по\s+действующей\s+записи(?:\s+клиента)?|требует\s+проверки|не\s+подтверждено(?:\s+стенограммой)?)$/i;

/**
 * Пост-обработка результата анализа звонка (после Pass 1 и Pass 2):
 * гарантирует, что ВСЕ поля мастера содержат ИСКЛЮЧИТЕЛЬНО имена из списка YClients
 * (приведённые к точному написанию из YClients) либо честную заглушку «не озвучено» / null.
 */
export function enforceYclientsMastersOnAnalysisResult(
  result: AnalysisResult,
  allowedMasters: readonly string[],
  transcript?: string
): AnalysisResult {
  if (!result || typeof result !== 'object') return result;

  const isNonConversation =
    result.is_conversation === false ||
    String(result.booking_status || '').toLowerCase().trim() === 'не применимо';

  const rawMasterCandidates: Array<string | null | undefined> = [
    result.key_facts?.master,
    result.structured_summary?.offered_master,
    result.key_facts?.offered_master,
    result.key_facts?.structured_summary?.offered_master,
  ];

  // Проверяем, было ли поле явно помечено верификатором / ролевым контролем
  const preservedStatusLabel = rawMasterCandidates.find(
    (v) => typeof v === 'string' && PRESERVED_STATUS_MASTER_LABELS_RE.test(v.trim())
  )?.trim();

  // Собираем все «непустые» сырые значения мастера, которые выдала модель (для замены/очистки в summary)
  const rawModelMasterValues = Array.from(
    new Set(
      rawMasterCandidates
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter((v) => v.length > 0 && !ABSENCE_MASTER_RE.test(v))
    )
  );

  // 1. Сопоставляем выданные моделью имена строго со списком YClients
  let canonicalMaster: string | null = null;
  if (!isNonConversation && allowedMasters.length > 0 && !preservedStatusLabel) {
    for (const raw of rawModelMasterValues) {
      const matched = matchMasterToYclientsList(raw, allowedMasters);
      if (matched) {
        canonicalMaster = matched;
        break;
      }
    }

    // 2. Если модель выдала искажённый вариант или пропустила мастера, ищем в стенограмме строго по списку YClients
    if (!canonicalMaster) {
      const effectiveTranscript = transcript || result.formatted_transcript || '';
      canonicalMaster = findYclientsMasterInTranscript(effectiveTranscript, allowedMasters);
    }
  }

  const finalOfferedMaster =
    canonicalMaster ||
    preservedStatusLabel ||
    (isNonConversation ? 'не озвучено' : 'не озвучено');

  // Обновляем все структурированные поля мастера
  if (result.key_facts) {
    result.key_facts.master = canonicalMaster;
    result.key_facts.offered_master = finalOfferedMaster;
    if (result.key_facts.structured_summary) {
      result.key_facts.structured_summary.offered_master = finalOfferedMaster;
    }
  }
  if (result.structured_summary) {
    result.structured_summary.offered_master = finalOfferedMaster;
  }

  // Синхронизируем заголовок «Суть обращения: ..., мастер — ...» в transcript_summary
  if (typeof result.transcript_summary === 'string' && result.transcript_summary.trim()) {
    let updatedSummary = result.transcript_summary;

    // Заменяем значение после «мастер — ...» в строке «Суть обращения»
    updatedSummary = updatedSummary.replace(
      /(Суть обращения:[^\n]*?мастер\s*[—–:\-]\s*)([^.,\n;]+)/iu,
      (_full, prefix: string) => `${prefix}${canonicalMaster || 'не озвучено'}`
    );

    // Если модель написала созвучное/искажённое имя (например, «уволюовой Татьяны»), которое нормализовалось в canonicalMaster,
    // приводим его к каноническому виду в тексте резюме
    if (canonicalMaster) {
      for (const rawWrong of rawModelMasterValues) {
        if (rawWrong.toLowerCase() !== canonicalMaster.toLowerCase() && rawWrong.length >= 3) {
          const escaped = rawWrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          updatedSummary = updatedSummary.replace(new RegExp(escaped, 'gi'), canonicalMaster);
        }
      }
    }

    result.transcript_summary = updatedSummary;
  }

  return result;
}

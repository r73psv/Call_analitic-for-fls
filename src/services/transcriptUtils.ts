/**
 * Чистые утилиты нормализации и диаризации стенограмм (работают как на сервере, так и в браузере).
 */

import type {
  HallAudioCoverageReport,
  HallChannelCoverageMetrics,
  HallCoverageGapInterval,
} from '../types.js';

/**
 * П. 3.5 ТЗ: минимальное число слов фразы, ниже которого фраза не считается дубликатом.
 * Защищает легитимные короткие повторы ("Да", "Да") от удаления дедупликацией.
 */
export const SHORT_PHRASE_MIN_WORDS = 3;

/**
 * П. 3.5 ТЗ: определяет, нужно ли считать две фразы дубликатами.
 * Фразы короче SHORT_PHRASE_MIN_WORDS слов никогда не склеиваются.
 */
export function shouldMergeDuplicate(candidate: string, previous: string, similarityThreshold = 0.65): boolean {
  const wordCount = (candidate || '').trim().split(/\s+/).filter(Boolean).length;
  if (wordCount < SHORT_PHRASE_MIN_WORDS) return false;
  return calculateTextSimilarity(candidate, previous) > similarityThreshold;
}

/**
 * Вычисляет коэффициент сходства двух строк (на основе биграмм / коэффициента Соренсена-Дайса)
 */
export function calculateTextSimilarity(s1: string, s2: string): number {
  const str1 = (s1 || '').toLowerCase().replace(/[^a-zа-яё0-9\s]/gi, '').trim();
  const str2 = (s2 || '').toLowerCase().replace(/[^a-zа-яё0-9\s]/gi, '').trim();

  if (str1 === str2) return 1.0;
  if (!str1 || !str2) return 0.0;
  if (str1.length < 2 || str2.length < 2) return 0.0;

  const getBigrams = (str: string) => {
    const bigrams = new Map<string, number>();
    for (let i = 0; i < str.length - 1; i++) {
      const bg = str.substring(i, i + 2);
      bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
    }
    return bigrams;
  };

  const bg1 = getBigrams(str1);
  const bg2 = getBigrams(str2);

  let intersection = 0;
  for (const [bg, count1] of bg1.entries()) {
    const count2 = bg2.get(bg) || 0;
    intersection += Math.min(count1, count2);
  }

  const total = (str1.length - 1) + (str2.length - 1);
  return (2.0 * intersection) / total;
}

const IVR_SENTENCE_PATTERNS: RegExp[] = [
  /обращаем\s+ваше\s+внимание[\s,]*разговор[\s,]*может[\s,]*быть[\s,]*записан[.!?]*/iu,
  /разговор[\s,]*может[\s,]*быть[\s,]*записан(?:\s+в\s+целях\s+повышения\s+качества[^.!?]*)?[.!?]*/iu,
  /здравствуйте[\s,]*оставайтесь\s+на\s+линии[\s,]*вам\s+ответит[^.!?]*[.!?]*/iu,
  /здравствуйте[\s,]*оставайтесь\s+на\s+линии[^.!?]*[.!?]*/iu,
  /оставайтесь\s+на\s+линии[^.!?]*[.!?]*/iu,
  /все\s+(?:администраторы|операторы|сотрудники)\s+(?:сейчас\s+)?заняты[^.!?]*[.!?]*/iu,
  /вам\s+ответит\s+(?:первый\s+освободившийся\s+|свободный\s+)?(?:администратор|оператор|специалист)[^.!?]*[.!?]*/iu,
  /оставьте\s+(?:голосовое\s+)?сообщение(?:\s+после\s+(?:гудка|сигнала))?[^.!?]*[.!?]*/iu,
  /после\s+(?:гудка|сигнала)[^.!?]*оставьте[^.!?]*[.!?]*/iu,
  /перезвоните(?:\s*,?\s*пожалуйста)?\s+позже[^.!?]*[.!?]*/iu,
  /здравствуйте[\s,]*вы\s+позвонили\s+в\s+салон[^.!?]*[.!?]*/iu,
  /вы\s+позвонили\s+в\s+салон[^.!?]*[.!?]*/iu,
  /мы\s+очень\s+рады[\s,]*что\s+вы\s+позвонили\s+именно\s+нам(?:\s+в\s+целях\s+повышения\s+качества(?:\s+обслуживания)?)?[.!?]*/iu,
  /в\s+целях\s+повышения\s+качества(?:\s+обслуживания)?(?:\s+разговор[^.!?]*)?[.!?]*/iu,
  /ваш\s+звонок\s+(?:очень\s+)?важен\s+для\s+нас[^.!?]*[.!?]*/iu,
  /соединяем\s+(?:вас\s+)?с\s+(?:оператором|администратором|сотрудником)[^.!?]*[.!?]*/iu,
  /дождитесь\s+ответа\s+(?:оператора|администратора|сотрудника)[^.!?]*[.!?]*/iu,
  /(?:пожалуйста[\s,]+)?подождите(?:\s+на\s+линии|\s+ответа\s+(?:оператора|администратора))?[^.!?]*[.!?]*/iu,
  /вы\s+(?:первый|второй|третий|\d+[\-й]*)\s+в\s+очереди[^.!?]*[.!?]*/iu,
  /примерное\s+время\s+ожидания[^.!?]*[.!?]*/iu,
  /нажмите\s+(?:цифру\s+)?\d+[^.!?]*[.!?]*/iu,
  /абонент\s+(?:временно\s+)?недоступен[^.!?]*[.!?]*/iu,
  /абонент\s+не\s+отвечает[^.!?]*[.!?]*/iu,
  /абонент\s+занят[^.!?]*[.!?]*/iu,
  /номер\s+не\s+обслуживается[^.!?]*[.!?]*/iu,
];

export const QUEUE_OR_AUTORESPONDER_RE =
  /(?:оставайтесь\s+на\s+линии|все\s+(?:администраторы|операторы|сотрудники)\s+(?:сейчас\s+)?заняты|вам\s+ответит\s+(?:первый\s+освободившийся\s+|свободный\s+)?(?:администратор|оператор|специалист)|оставьте\s+(?:голосовое\s+)?сообщение(?:\s+после\s+(?:гудка|сигнала))?|перезвоните(?:\s*,?\s*пожалуйста)?\s+позже|абонент\s+(?:временно\s+)?недоступен|абонент\s+не\s+отвечает|абонент\s+занят|номер\s+не\s+обслуживается|голосовая\s+почта|после\s+(?:гудка|сигнала)|ваш\s+звонок\s+(?:очень\s+)?важен|соединяем\s+(?:вас\s+)?с\s+(?:оператором|администратором|сотрудником)|дождитесь\s+ответа\s+(?:оператора|администратора|сотрудника)|вы\s+(?:первый|второй|третий|\d+[\-й]*)\s+в\s+очереди|примерное\s+время\s+ожидания|нажмите\s+(?:цифру\s+)?\d+|обращаем\s+ваше\s+внимание[\s,]*разговор[\s,]*может[\s,]*быть[\s,]*записан|вы\s+позвонили\s+в\s+салон|\[(?:гудки|тишина|музыка|ожидание|сброс|автоответчик)\]|(?:^|\n)\s*автоинформатор\s*:)/iu;

/**
 * Определяет ситуацию «звонок не дошёл до менеджера»:
 * стенограмма состоит из автоинформатора / очереди / автоответчика / гудков
 * и (опционально) 1–2 коротких несодержательных реплик без живого диалога с менеджером.
 */
export function isCallWithoutLiveManager(rawTranscript?: string | null): boolean {
  if (!rawTranscript || typeof rawTranscript !== 'string') return false;
  if (!QUEUE_OR_AUTORESPONDER_RE.test(rawTranscript)) return false;

  const SHORT_NON_SUBSTANTIVE_RE =
    /^(?:алло|ало|ау|да|нет|ага|угу|мгм|ну|ой|эм|ээ|мм|блин|здравствуйте|здрасте|добрый\s+(?:день|утро|вечер)|доброе\s+утро|привет|слушаю|спасибо|пожалуйста|до\s+свидания|пока|ладно|ну\s+ладно|не\s+слышно|вас\s+не\s+слышно|плохо\s+слышно|меня\s+слышно|вы\s+там|кто\s+это|есть\s+кто|гудки|короткие\s+гудки|длинные\s+гудки|тишина|\s|[.,!?;:\-–—]|\[[^\]]+\])+$/iu;

  const SHORT_FILLER_WORDS = new Set([
    'алло', 'ало', 'ау', 'да', 'нет', 'ага', 'угу', 'мгм', 'ну', 'ой', 'эм', 'ээ', 'мм',
    'здравствуйте', 'здрасте', 'привет', 'слушаю', 'спасибо', 'пожалуйста', 'пока', 'ладно',
    'добрый', 'доброе', 'день', 'утро', 'вечер', 'слышно', 'не', 'вас', 'меня', 'плохо', 'вы', 'там',
  ]);

  const lines = splitInlineSpeakerLabels(rawTranscript)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let nonIvrHumanUtterances = 0;
  let substantiveTotal = 0;
  let substantiveManager = 0;
  let substantiveClient = 0;

  for (const line of lines) {
    if (/^автоинформатор\s*:/i.test(line)) continue;

    const hasClientLabel = /^(?:клиент|гость)\s*:/i.test(line);
    const hasManagerLabel = /^(?:менеджер|администратор|оператор)\s*:/i.test(line);

    let body = line
      .replace(/^(?:менеджер|клиент|администратор|оператор|гость|неизвестный|собеседник)\s*:\s*/i, '')
      .trim();
    if (!body) continue;

    for (const pat of IVR_SENTENCE_PATTERNS) {
      body = body.replace(new RegExp(pat.source, 'giu'), ' ');
    }
    body = body.replace(/\[(?:тишина|гудки|сброс|шум|музыка|ожидание|нет\s+речи|автоответчик|нрзб)\]/giu, ' ');
    body = body.replace(/\s+/g, ' ').replace(/^[\s.,!?;:\-–—]+|[\s.,!?;:\-–—]+$/g, '').trim();

    if (!body) continue;

    nonIvrHumanUtterances++;

    if (SHORT_NON_SUBSTANTIVE_RE.test(body)) {
      continue;
    }

    const words = body
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    const meaningfulWords = words.filter((w) => !SHORT_FILLER_WORDS.has(w));

    const isSubstantive = meaningfulWords.length >= 2 || (meaningfulWords.length === 1 && words.length >= 2 && meaningfulWords[0].length >= 4);
    if (!isSubstantive) {
      continue;
    }

    // Если в исходной строке не было явной метки менеджера и это типичный запрос клиента в пустоту («перезвоните мне»), не засчитываем за менеджера
    const looksLikeClientOnly =
      !hasManagerLabel &&
      /^(?:а\s+)?(?:перезвоните\s+мне|я\s+хотел[а]?|сколько\s+стоит|запишите\s+меня|хотела\s+записаться)/iu.test(body);

    substantiveTotal++;
    if (hasClientLabel || looksLikeClientOnly) {
      substantiveClient++;
    } else if (hasManagerLabel) {
      substantiveManager++;
    } else {
      // Без явной метки при наличии IVR считаем содержательную фразу за общую
      substantiveManager++;
    }
  }

  // Если живых содержательных реплик менеджера нет совсем — звонок не дошёл до менеджера
  if (substantiveManager === 0) {
    return true;
  }

  // Если после IVR/очереди/гудков осталось всего 1–2 короткие реплики без содержательного двустороннего диалога
  if (nonIvrHumanUtterances <= 2 && (substantiveTotal < 2 || substantiveClient === 0)) {
    return true;
  }

  return false;
}

/**
 * Явные маркеры полноценного диалога / записи / темы салона (Класс C и Класс B).
 * Защищает от ложного срабатывания детектора пустых звонков:
 * например, «мы пока предварительно забронировали с 12 до 2» — ВСЕГДА Класс C!
 */
const CONFIRMED_BOOKING_OR_TOPIC_RE =
  /(?:забронировал[аи]?|предварительно\s+забронировал|записал[аи]?|записан[аы]?|записаться|запись|подтвержда(?:ю|ем|ете)|подтверд[а-яё]*\s+(?:запис|визит)|перенес[а-яё]*|перенос|отмен[а-яё]*|опозда[а-яё]*|опаздыва|подошл[аи]?|подхожу|сейчас\s+буду|девушка\s+подошла|стрижк|окрашив|маникюр|педикюр|укладк|макияж|бров|ресниц|завивк|уход|процедур|услуг|мастер|специалист|стоимост|стоит|цена|прайс|рубл|₽|завтра|сегодня|послезавтра|понедельник|вторник|сред[ауе]|четверг|пятниц|суббот|воскресен|\b\d{1,2}[:.]\d{2}\b|с\s+\d{1,2}\s+до\s+\d{1,2}|не\s+могу\s+(?:говорить|разговаривать)|увы[,\s]+сейчас\s+нет|сейчас\s+нет|по\s+поводу|билет|ватсап|whatsapp|подскаж|вопрос|узнать|уточнить|сколько|можно\s+[А-ЯЁ][а-яё]{2,}|позовите\s+[А-ЯЁ][а-яё]{2,}|работает\s+сегодня|на\s+месте)/iu;

/**
 * Допустимые несодержательные реплики для Класса A («Звонок не состоялся / короткий вызов»):
 * только приветствие/представление салона, «Алло», проверка связи, автоответчик («номер занят») и прощание.
 */
const CLASS_A_NON_TOPIC_UTTERANCE_RE =
  /^(?:(?:алло|ало|ау|да|ага|угу|мгм|ну|ой|здравствуйте|здрасте|добрый\s+(?:день|вечер)|доброе\s+утро|приветствую|привет|слушаю(?:\s+вас)?|чем\s+могу\s+помочь|салон(?:\s+красоты)?|студия(?:\s+красоты)?|fashion\s+look(?:\s+studio)?|фэшн\s+лук(?:\s+студио)?|фешен\s+лук(?:\s+студио)?|лук\s+студи[яи]|ли[кqс]\s*28|liq\s*28|от[,\s]+а[,\s]+28|администратор(?:\s+[А-ЯЁа-яё]+)?|меня\s+зовут\s+[А-ЯЁа-яё]+|это\s+[А-ЯЁа-яё]+|слышно|не\s+слышно|вас\s+не\s+слышно|плохо\s+слышно|меня\s+слышно|вы\s+там|кто\s+это|есть\s+кто|вы\s+пропали|связь\s+плохая|номер\s+занят|абонент\s+(?:временно\s+)?(?:недоступен|занят|не\s+отвечает)|номер\s+не\s+обслуживается|попробуйте\s+позже|перезвоните\s+позже|оставьте\s+(?:голосовое\s+)?сообщение(?:\s+после\s+(?:гудка|сигнала))?|голосовая\s+почта|до\s+свидания|всего\s+доброго|пока|ладно|спасибо|пожалуйста|извините|гудки|короткие\s+гудки|длинные\s+гудки|тишина|\[[^\]]+\])[\s,!.?:;\-–—]*)+$/iu;

/**
 * Класс A («Не состоялся / короткий вызов»):
 * короткий вызов (<= 30 сек при известной длительности), <= 4 реплик без слов о записи/услуге/дате/времени/мастере/цене/переносе/отказе
 * (например: «Менеджер: Добрый день, салон ЛИQ28, администратор Анна. — Клиент: Алло.»; «Алло — Алло»; «Номер занят — До свидания»).
 * НИКОГДА не срабатывает на полноценных диалогах (Класс C), например «мы пока предварительно забронировали с 12 до 2».
 */
export function isShortNoTopicCall(
  rawTranscript?: string | null,
  durationSeconds?: number
): boolean {
  if (!rawTranscript || typeof rawTranscript !== 'string') return false;
  const trimmed = rawTranscript.trim();
  if (!trimmed) return true;

  if (durationSeconds !== undefined && !isNaN(durationSeconds) && durationSeconds > 30) {
    return false;
  }

  // Явный IVR / очередь без менеджера
  if (isCallWithoutLiveManager(trimmed)) {
    return true;
  }

  const withoutIvr = stripIvrFromTranscript(trimmed);
  if (!withoutIvr) return true;

  // Защита Класса C / Класса B: любые слова о записи, услуге, дате, времени, мастере, цене, переносе, отказе, прибытии
  if (CONFIRMED_BOOKING_OR_TOPIC_RE.test(withoutIvr)) {
    return false;
  }

  const lines = splitInlineSpeakerLabels(withoutIvr)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return true;
  if (lines.length > 4) return false;

  for (const line of lines) {
    const body = line
      .replace(/^(?:менеджер|клиент|администратор|оператор|гость|неизвестный|собеседник)\s*:\s*/i, '')
      .trim();
    if (!body) continue;
    if (!CLASS_A_NON_TOPIC_UTTERANCE_RE.test(body)) {
      return false;
    }
  }

  return true;
}

/**
 * Класс B («Частичный контакт» / «Справочный запрос»):
 * - 'master_inquiry' («Справочный запрос»): клиент спрашивает о конкретном мастере/сотруднике
 *   («можно Елену?», «а Елена сегодня работает?»), получает короткий ответ («её сейчас нет»), прощается.
 * - 'partial_contact' («Частичный контакт»): контакт состоялся, клиент успел обозначить короткую тему/услугу,
 *   но связь оборвалась / диалог прервался до обсуждения записи, цен и слотов.
 */
export function classifyPartialOrInquiryCall(
  rawTranscript?: string | null
): 'partial_contact' | 'master_inquiry' | null {
  if (!rawTranscript || typeof rawTranscript !== 'string') return null;
  const trimmed = rawTranscript.trim();
  if (!trimmed) return null;
  if (isShortNoTopicCall(trimmed) || isCallWithoutLiveManager(trimmed)) return null;

  const clean = stripIvrFromTranscript(trimmed);
  if (!clean) return null;

  // Если уже есть согласованная запись, перенос, отмена, спор, опоздание или озвучена цена/слот — это Класс C
  if (
    /(?:записал[аи]?\s+вас|записываю\s+вас|вы\s+записаны|забронировал|предварительно\s+забронировал|запись\s+подтвер|подтвержда(?:ю|ем)|перенес[а-яё]*\s+(?:вашу\s+)?запис|отмен[а-яё]*\s+запис|опозда|опаздыва|сколько\s+стоит|\d{3,5}\s*(?:р|руб|₽)|\b\d{1,2}[:.]\d{2}\b|с\s+\d{1,2}\s+до\s+\d{1,2}|жалоб|претенз|издеваетесь|увы[,\s]+сейчас\s+нет|не\s+могу\s+(?:говорить|разговаривать))/iu.test(
      clean
    )
  ) {
    return null;
  }

  const lines = splitInlineSpeakerLabels(clean)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Справочный запрос о мастере («Можно Елену? — Её сейчас нет»)
  const asksForPerson =
    /(?:можно\s+(?:поговорить\s+с\s+|позвать\s+)?[А-ЯЁ][а-яё]{2,}|позовите\s+[А-ЯЁ][а-яё]{2,}|а\s+[А-ЯЁ][а-яё]{2,}\s+(?:сегодня\s+)?(?:работает|на\s+месте|есть)|[А-ЯЁ][а-яё]{2,}\s+(?:сейчас\s+)?(?:на\s+месте|свободн[а]?|работает))/iu.test(
      clean
    );
  const masterUnavailableReply =
    /(?:е[её]\s+(?:сейчас\s+)?нет|его\s+(?:сейчас\s+)?нет|она\s+(?:сейчас\s+)?(?:не\s+работает|занята|на\s+выходном|вышла|в\s+отпуске|отошла)|он\s+(?:сейчас\s+)?(?:не\s+работает|занят|на\s+выходном)|у\s+не[её]\s+выходной|сегодня\s+не\s+работает)/iu.test(
      clean
    );
  const hasBookingRequestDetails =
    /(?:хочу\s+записаться|хотел[аи]?\s+(?:бы\s+)?записаться|запишите\s+меня|на\s+завтра|на\s+субботу|на\s+воскресенье)/iu.test(
      clean
    );
  if (asksForPerson && masterUnavailableReply && !hasBookingRequestDetails) {
    return 'master_inquiry';
  }

  // 2. Частичный контакт (связь оборвалась сразу после приветствия / упоминания услуги без диалога о записи)
  const hasConnectionDrop =
    /(?:связь\s+(?:прервал|пропал|плох)|вы\s+пропали|не\s+слышно|плохо\s+слышно|\[(?:обрыв|сброс|тишина|связь\s+прервалась)\]|алло[,\s]*алло[?.\s]*$)/iu.test(
      clean
    );
  if (hasConnectionDrop && lines.length <= 6) {
    return 'partial_contact';
  }

  return null;
}

/**
 * Проверяет, является ли фраза полностью системным автоинформатором АТС (IVR).
 */
export function isIvrUtterance(text: string): boolean {
  const cleaned = (text || '')
    .replace(/^(?:Автоинформатор|Менеджер|Клиент|Администратор|Оператор|Неизвестный)\s*:\s*/i, '')
    .trim();
  if (!cleaned) return false;
  let remainder = cleaned;
  let matchedAny = false;
  for (const pat of IVR_SENTENCE_PATTERNS) {
    const gPat = new RegExp(pat.source, 'giu');
    if (gPat.test(remainder)) {
      matchedAny = true;
      remainder = remainder.replace(gPat, ' ');
    }
  }
  if (!matchedAny) return false;
  const leftover = remainder.replace(/[\s.,!?;:\-–—]+/g, '').trim();
  return leftover.length < 4;
}

/**
 * Отделяет префикс автоинформатора АТС от начала реплики, сохраняя живой диалог.
 */
export function extractIvrPrefix(line: string): { ivr: string | null; rest: string } {
  let working = (line || '').trim();
  if (/^Автоинформатор\s*:/i.test(working)) {
    return {
      ivr: working.replace(/^Автоинформатор\s*:\s*/i, '').trim(),
      rest: ''
    };
  }

  const ivrParts: string[] = [];
  let progress = true;
  while (progress && working.length > 0) {
    progress = false;
    for (const pat of IVR_SENTENCE_PATTERNS) {
      const startPat = new RegExp(`^\\s*(?:${pat.source})`, 'iu');
      const m = working.match(startPat);
      if (m && m[0].trim().length > 0) {
        ivrParts.push(m[0].trim());
        working = working.slice(m[0].length).replace(/^[\s.,!?;:\-–—]+/, '').trim();
        progress = true;
        break;
      }
    }
  }

  return {
    ivr: ivrParts.length > 0 ? ivrParts.join(' ').trim() : null,
    rest: working
  };
}

/**
 * Разбивает склеенные в одну строку реплики с явными метками спикеров
 * (например, «Автоинформатор: ... Менеджер: Алло. Клиент: ...») на отдельные строки.
 */
export function splitInlineSpeakerLabels(raw: string): string {
  if (!raw || typeof raw !== 'string') return raw;
  return raw
    .replace(
      /(?<!\[\d{1,2}:\d{2}(?::\d{2})?\])(?<=[.!?\]\n]|^)\s+(?=(?:Менеджер|Клиент|Администратор|Оператор|Автоинформатор|Гость|Неизвестный)\s*:)/giu,
      '\n'
    )
    .replace(
      /(?<!\[\d{1,2}:\d{2}(?::\d{2})?\])\s+(?=(?:Менеджер|Клиент|Администратор|Оператор|Автоинформатор|Гость|Неизвестный)\s*:)/gu,
      '\n'
    );
}

/**
 * Удаляет все фразы/строки автоинформатора АТС из стенограммы перед анализом смысла
 * (чтобы фраза «разговор может быть записан» не вызывала ложного срабатывания «запись подтверждена»).
 */
export function stripIvrFromTranscript(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const lines = splitInlineSpeakerLabels(raw).split('\n');
  const cleanLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^Автоинформатор\s*:/i.test(trimmed)) continue;

    const speakerPrefixMatch = trimmed.match(/^(Менеджер:|Клиент:|Администратор:|Оператор:|Неизвестный:)\s*/i);
    const prefix = speakerPrefixMatch ? speakerPrefixMatch[0] : '';
    const body = prefix ? trimmed.slice(prefix.length).trim() : trimmed;

    const { rest } = extractIvrPrefix(body);
    let cleanedBody = rest;
    for (const pat of IVR_SENTENCE_PATTERNS) {
      cleanedBody = cleanedBody.replace(new RegExp(pat.source, 'giu'), ' ');
    }
    cleanedBody = cleanedBody.replace(/\s{2,}/g, ' ').replace(/^[\s.,!?;:\-–—]+/, '').trim();

    if (cleanedBody.length > 0) {
      cleanLines.push(`${prefix}${cleanedBody}`);
    }
  }

  return cleanLines.join('\n').trim();
}

/**
 * Разделяет длинный монолитный блок текста на потенциальные смены реплик по границам предложений.
 */
function splitBySentenceTurnBoundaries(text: string): string[] {
  // 1. Разделяем после приветствия администратора, если за ним сразу следует реплика клиента
  const afterIntroRe = /^((?:добр(?:ый\s+день|ое\s+утро|ый\s+вечер)|здравствуйте|алло)[,\s]*(?:салон(?:\s+красоты)?|администратор)[^.!?]*[.!?]?)\s+(.+)$/iu;
  const introMatch = text.match(afterIntroRe);
  if (introMatch && introMatch[1].trim().length > 5 && introMatch[2].trim().length > 3) {
    return [introMatch[1].trim(), ...splitBySentenceTurnBoundaries(introMatch[2].trim())];
  }

  // 2. Разделяем склеенные внутри одной строки ответы про временные окна / телефон / прощание
  const internalSplitPatterns: RegExp[] = [
    // Клиент уточняет вечернее время -> Менеджер называет интервал ("с 16:30 до 19:30...")
    /^(.*?(?:вечерн[а-яё]*\s+(?:когда|во\s+сколько|какой[^.!?]*)|когда\s+какой[^.!?]*вечерн[а-яё]*)[.?,\s]*)\s+(с\s+\d{1,2}[:.\s]\d{2}\s+до\s+\d{1,2}[:.\s]\d{2}.*)$/iu,
    // Клиент: "Давайте я продиктую" -> Менеджер: "Угу, сейчас секунду загрузит"
    /^(.*?давайте\s+(?:я\s+)?продикту[юе][.!?,]*)\s+((?:угу|ага|хорошо|да)[,\s]*(?:сейчас\s+секунду|минуточку|загрузит|слушаю).*)$/iu,
    // Клиент: "Угу, хорошо" -> Менеджер: "Угу, будем ожидать, до свидания"
    /^((?:угу,?\s*)?хорошо[,.\s]*)\s+((?:угу,?\s*)?(?:будем\s+(?:вас\s+)?ожидать|жд[её]м\s+вас|до\s+свидания).*)$/iu,
    // Склейка приветствий: "Да, хорошо. Здравствуйте, в какие дни..."
    /^(.*?хорошо[.!?]?)\s+(здравствуйте[,.\s]+(?:здравствуйте[,.\s]+)?(?:в\s+какие\s+дни|чем\s+могу|подскажите).*)$/iu,
  ];

  for (const pat of internalSplitPatterns) {
    const m = text.match(pat);
    if (m && m[1].trim().length >= 3 && m[2].trim().length >= 3) {
      return [
        ...splitBySentenceTurnBoundaries(m[1].trim()),
        ...splitBySentenceTurnBoundaries(m[2].trim()),
      ];
    }
  }

  // 3. Разделяем по знаку вопроса или точки перед явными сменными репликами
  const splitPoints = text.split(
    /(?<=[?])\s+(?=[А-ЯЁA-Z])|(?<=[.!])\s+(?=(?:Алло|Здравствуйте|Добрый\s+день|Доброе\s+утро|Добрый\s+вечер|Мо[её]\s+имя|Меня\s+зовут|Я\s+хотел|А\s+у\s+вас|А\s+подскажите|Подскажите|Скажите|Угу|Ага|Да,|Нет,|Хорошо,|Ладно,|Давайте|В\s+нашем\s+салоне|Ничего\s+страшного|Будем\s+(?:вас\s+)?ожидать|Сейчас\s+(?:прочитаем|секунду|посмотрим|буквально)|Я\s+слушаю|Необходимо\s+будет|В\s+эти\s+выходные|Всего\s+доброго|До\s+свидания)(?=[^\p{L}]|$))/u
  );

  return splitPoints.map(s => s.trim()).filter(Boolean);
}

/**
 * Разделяет склеенные в одном предложении реплики разных говорящих
 * (например, автоинформатор + приветствие, прощание администратора + ответ клиента)
 */
export function splitConjoinedLines(lines: string[]): { text: string; timecode?: string; isMarker?: boolean; forcedSpeaker?: 'Менеджер' | 'Клиент' | 'Автоинформатор' }[] {
  const result: { text: string; timecode?: string; isMarker?: boolean; forcedSpeaker?: 'Менеджер' | 'Клиент' | 'Автоинформатор' }[] = [];

  for (const line of lines) {
    const tcMatch = line.match(/^(\[\d{1,2}:\d{2}(?::\d{2})?\])\s*(.*)$/);
    const timecode = tcMatch ? tcMatch[1] : undefined;
    const withoutTc = tcMatch ? tcMatch[2].trim() : line.trim();

    if (/^сегмент\s+\d+\s+не\s+расшифрован/i.test(withoutTc)) {
      result.push({ text: withoutTc, timecode, isMarker: true });
      continue;
    }

    const rawLine = withoutTc.replace(/^(Менеджер:|Клиент:|Администратор:|Оператор:|Автоинформатор:|Гость:|Неизвестный:)\s*/i, '').trim();
    if (!rawLine) continue;

    // Отделяем системное сообщение автоинформатора от живого диалога
    const { ivr, rest } = extractIvrPrefix(rawLine);
    if (ivr) {
      result.push({ text: ivr, timecode, forcedSpeaker: 'Автоинформатор' });
    }
    if (!rest) continue;

    // Разбиваем потенциально склеенные предложения на фрагменты
    const fragments = splitBySentenceTurnBoundaries(rest);

    for (const raw of fragments) {
      if (!raw) continue;

      // Склейка в финале: Прощание администратора + ответ клиента
      const fareMatch = raw.match(
        /^(.*?(?:записать|до свидания|всего доброго|рады видеть|до встречи|будем вас ожидать)[.!?]?)\s+(Угу\s+(?:взаимно|все|да).*|взаимно.*|и вам.*|хорошо,?\s+спасибо.*|спасибо.*до свидания.*)$/i
      );
      if (fareMatch && fareMatch[1].trim().length > 3 && fareMatch[2].trim().length > 3) {
        result.push({ text: fareMatch[1].trim(), timecode, forcedSpeaker: 'Менеджер' });
        result.push({ text: fareMatch[2].trim(), timecode, forcedSpeaker: 'Клиент' });
        continue;
      }

      // Склейка в начале: Приветствие администратора + ответ/просьба клиента
      const greetMatch = raw.match(
        /^(.*?(?:слушаю вас|чем могу помочь|администратор\s+[А-ЯЁа-яё]+)[.!]?)\s+([Зз]дравствуйте.*|[Дд]обрый.*|[Аа]лло.*|[Аа]\s+подскажите.*|[Яя]\s+бы хотел.*|[Яя]\s+хотел.*|[Мм]о[её]\s+имя.*)/iu
      );
      if (greetMatch && greetMatch[1].trim().length > 3 && greetMatch[2].trim().length > 3) {
        result.push({ text: greetMatch[1].trim(), timecode, forcedSpeaker: 'Менеджер' });
        result.push({ text: greetMatch[2].trim(), timecode, forcedSpeaker: 'Клиент' });
        continue;
      }

      // Склейка двойного «Здравствуйте»: Клиент приветствует -> Администратор отвечает
      const doubleHelloMatch = raw.match(
        /^(?:(?:да,?\s*хорошо[.!]?\s*)?)(здравствуйте[.!,]?)\s+(здравствуйте,\s*(?:в\s+какие\s+дни|чем\s+могу|слушаю|подскажите).*)$/iu
      );
      if (doubleHelloMatch && doubleHelloMatch[1].trim().length > 3 && doubleHelloMatch[2].trim().length > 5) {
        result.push({ text: doubleHelloMatch[1].trim(), timecode, forcedSpeaker: 'Клиент' });
        result.push({ text: doubleHelloMatch[2].trim(), timecode, forcedSpeaker: 'Менеджер' });
        continue;
      }

      // Склейка вопроса о номере: Вопрос администратора + номер клиента
      const phoneMatch = raw.match(
        /^(.*?(?:подскажите ваш номер|ваш номер|номер телефона)[?.:!]?)\s+([0-9\s-+]{3,}.*)/i
      );
      if (phoneMatch && phoneMatch[1].trim().length > 3 && phoneMatch[2].trim().length > 3) {
        result.push({ text: phoneMatch[1].trim(), timecode, forcedSpeaker: 'Менеджер' });
        result.push({ text: phoneMatch[2].trim(), timecode, forcedSpeaker: 'Клиент' });
        continue;
      }

      // Спец-разделение: «специализируется больше по стрижкам и по окрашиваниям хотели бы записаться»
      // (если в одной строке склеены тезис о специализации и приглашение на запись)
      const specBookMatch = raw.match(
        /^(.*?специализируется\s+больше\s+по\s+[^.!?]+?\s+хотели\s+бы\s+записаться\??)\s+(к\s+[А-ЯЁа-яё]+\s+[А-ЯЁа-яё]+\??)$/iu
      );
      if (specBookMatch) {
        result.push({ text: specBookMatch[1].trim(), timecode, forcedSpeaker: 'Менеджер' });
        result.push({ text: specBookMatch[2].trim(), timecode, forcedSpeaker: 'Клиент' });
        continue;
      }

      result.push({ text: raw, timecode });
    }
  }

  return result;
}

/**
 * П. 3.8 ТЗ: конфигурация маркеров ролей (бренд-маркеры салона, имена сотрудников).
 * Вынесена из тела refineTranscriptRoles: новые маркеры добавляются без правки логики.
 */
export interface RoleMarkersConfig {
  /** Фразы, однозначно указывающие на менеджера салона */
  manager: string[];
  /** Фразы, однозначно указывающие на клиента */
  client: string[];
}

/**
 * Значения по умолчанию — сохраняют прежнее поведение функции.
 * Имена сотрудников ("кристина") перечислены здесь для совместимости;
 * при смене администратора достаточно отредактировать словарь, а не код.
 */
export const DEFAULT_ROLE_MARKERS: RoleMarkersConfig = {
  manager: [
    'менеджер',
    'администратор',
    'салон красоты',
    'fashion look',
    'фешен лук',
    'фэшн лук',
    'лук студ',
    'лук студия',
    'fls',
    'лик 28',
    'лис 28',
    'лиq28',
    'лиq 28',
    'liq28',
    'liq 28',
    'от, а, 28',
    'слушаю вас',
    'я слушаю номер',
    'слушаю номер телефона',
    'чем могу помочь',
    'подскажите ваш номер',
    'подскажите номер',
    'записывать на ваш номер',
    'минуточку, сейчас',
    'минуточку',
    'сейчас буквально секунду',
    'буквально секунду посмотрим',
    'секунду посмотрим',
    'сейчас секунду загрузит',
    'сейчас посмотрим',
    '1 минуту',
    'одну минуту',
    'подобрать вам',
    'подберу вам',
    'подберу мастер',
    'топ эксперт',
    'эксперт категории',
    'хотели бы попробовать',
    'хотели бы записаться',
    'к другому хотели бы',
    'в какие дни было бы комфортно',
    'когда вам было бы комфортнее',
    'необходимо будет только',
    'данный мастер работает',
    'выполняет в принципе',
    'выполняет, в принципе',
    'только экспресс укладк',
    'специализируется больше',
    'могу предложить',
    'могли бы предложить',
    'можем сейчас предложить',
    'самое ближайшее',
    'ближайшее свободное время',
    'дневное время и вечернее',
    'в любое время можно выбрать',
    'самое крайнее время',
    'можно в свободном',
    'можно, свободно',
    'предложить запись',
    'предложу запись',
    'в нашем салоне',
    'выполняется',
    'нет такой услуги',
    'ничего страшного',
    'будем вас ожидать',
    'будем ожидать',
    'будем ждать',
    'сейчас прочитаем',
    'прочитаем обязательно',
    'у мастера нерабочий день',
    'у мастера выходной',
    'мастер не работает',
    'не работает.',
    'не работает,',
    'в эти выходные',
    'подряд подряд записи',
    'у надежды по 30 минут',
    'будем рады в следующий раз',
    'будем рады вас видеть',
    'выполняем оформление',
    'записи немножко с запасом',
    'единственное время свободное',
    'хорошего дня вам, кристина',
    'хорошего дня вам',
    'записываю вас',
    'записала вас',
    'записали вас',
    'запись подтверждаем',
    'на продукции',
    'по стоимости',
    'верно, да?',
    'укладку делала',
    'подойдет?',
    'подойдёт?',
    'подойдете?',
    'подойдёте?',
    'спасибо за обратный звонок',
    'мы работаем',
  ],
  client: [
    'запись подтвердили',
    'а подскажите',
    'а у вас есть',
    'у вас есть',
    'у кого я стригла',
    'стригла челку',
    'хотела бы',
    'хотела предупредить',
    'хотел предупредить',
    'я хотела',
    'я хотел',
    'я у вас с подружк',
    'с подружкой была',
    'моя подруга',
    'мою подругу укладывала',
    'была сначала подружка',
    'на укладке и макияж',
    'мне нужно напомнить',
    'что за мастер',
    'что это за девушка',
    'работает еще у вас',
    'только локоны, да',
    'она просто говорила',
    'стрижет еще',
    'мы запишемся',
    'сами запишемся',
    'сейчас время подберем',
    'онлайн можно посмотреть',
    'спрошу подруг',
    'будешь сейчас записываться',
    'трубку передам',
    'а вы предложите ей',
    'на воскресенье есть',
    'на следующей неделе',
    'понедельник, вторник',
    'давайте я продиктую',
    'правильно, да',
    'опоздаю',
    'задержусь',
    'мое имя',
    'моё имя',
    'для вашего салона',
    'вам прислал',
    'в ватсапе',
    'цифровая завивка',
    'японская завивка',
    'химическая, да',
    'нет, цифровую',
    'цифровую надо',
    'хочу записаться',
    'хочется записаться',
    'у меня запись',
    'чикнула прям 5 минут',
    'чикнула',
    'мне нельзя вот',
    'впихнуть пораньше',
    'не будет в городе',
    'в москве',
    'верно.',
    'да, верно',
    'угу взаимно',
    'взаимно все хорошего дня',
  ],
};

/**
 * П. 3.7 ТЗ: реплики, начинающиеся с этих слов, — продолжение мысли предыдущего
 * спикера (встречные вставки, союзы-связки). Роль предыдущей реплики сохраняется,
 * переключение не выполняется.
 */
const CONTINUATION_PREFIXES = ['и ', 'ну ', 'то есть ', 'да и ', 'но ', 'на укладке'];

/**
 * Интеллектуально нормализует и распределяет реплики по ролям Автоинформатор / Менеджер / Клиент,
 * исправляя ошибочные метки и склеенные предложения.
 */
export function refineTranscriptRoles(
  raw: string,
  markers: RoleMarkersConfig = DEFAULT_ROLE_MARKERS
): string {
  if (!raw || typeof raw !== 'string') return raw;

  const rawLines = splitInlineSpeakerLabels(raw).split('\n').map(l => l.trim()).filter(Boolean);
  if (rawLines.length === 0) return '';

  const splitItems = splitConjoinedLines(rawLines);
  const result: string[] = [];
  let prevSpeaker: 'Менеджер' | 'Клиент' = 'Клиент';
  let firstHumanSeen = false;

  const managerMarkers = markers.manager.map(m => m.toLowerCase());
  const clientMarkers = markers.client.map(m => m.toLowerCase());

  for (let i = 0; i < splitItems.length; i++) {
    const item = splitItems[i];
    const tcPrefix = item.timecode ? `${item.timecode} ` : '';
    if (item.isMarker) {
      result.push(`${tcPrefix}${item.text}`);
      continue;
    }
    const phrase = item.text;
    const lower = phrase.toLowerCase();

    if (item.forcedSpeaker === 'Автоинформатор' || isIvrUtterance(phrase)) {
      result.push(`${tcPrefix}Автоинформатор: ${phrase}`);
      // Автоинформатор не меняет состояние очередности живых говорящих
      continue;
    }

    if (item.forcedSpeaker) {
      result.push(`${tcPrefix}${item.forcedSpeaker}: ${phrase}`);
      prevSpeaker = item.forcedSpeaker;
      firstHumanSeen = true;
      continue;
    }

    const hasSalonOrAdminWord = /(?:салон|студи|администратор|фэшн|fashion|лук\s*студ|ли[кqс]\s*28|liq\s*28|от[,\s]+а[,\s]+28)/iu.test(lower);
    const isCallerSelfIntro =
      /(?:меня\s+зовут)/iu.test(lower) && !hasSalonOrAdminWord;
    const isAddressingStaffByName =
      /^[А-ЯЁ][а-яё]+,\s+(?:здравствуйте|добр)/u.test(phrase) && !hasSalonOrAdminWord;

    const isManagerByMarker = managerMarkers.some(m => lower.includes(m));
    const isClientByMarker =
      clientMarkers.some(m => lower.includes(m)) ||
      isCallerSelfIntro ||
      isAddressingStaffByName ||
      /^\+?[0-9\s-]{2,}\.?$/.test(phrase) ||
      /^алло[,\s]+(?:здравствуйте|добрый)/i.test(phrase) ||
      /^нет,\s+.*?надо(?:[^\p{L}]|$)/iu.test(phrase) ||
      /^(?:так[,\s]+)?\d{1,2}(?:-го)?\s*,?\s*а\s+вечерн/iu.test(phrase) ||
      /^в\s+(?:\d{1,2}|шесть|семь|восемь|пять)[,\s]+например/iu.test(phrase);

    // П. 3.7 ТЗ: фраза — продолжение мысли предыдущего спикера (если нет явного конфликта ролей).
    const startsLowercase = /^[а-яёa-z]/.test(phrase);
    const startsWithConnector = CONTINUATION_PREFIXES.some(p => lower.startsWith(p));
    if (
      firstHumanSeen &&
      (startsLowercase || startsWithConnector) &&
      !(prevSpeaker === 'Клиент' && isManagerByMarker && !isClientByMarker) &&
      !(prevSpeaker === 'Менеджер' && isClientByMarker && !isManagerByMarker)
    ) {
      result.push(`${tcPrefix}${prevSpeaker}: ${phrase}`);
      continue;
    }

    const isFirstHumanGreetingManager =
      !firstHumanSeen &&
      !isClientByMarker &&
      (lower.includes('добрый') || lower.includes('слушаю') || lower.includes('салон') || lower.includes('здравствуйте'));

    const isManager = isManagerByMarker || isFirstHumanGreetingManager;
    const isClient = isClientByMarker;

    let currentSpeaker: 'Менеджер' | 'Клиент';
    if (isManager && !isClient) {
      currentSpeaker = 'Менеджер';
    } else if (isClient && !isManager) {
      currentSpeaker = 'Клиент';
    } else {
      currentSpeaker = prevSpeaker === 'Менеджер' ? 'Клиент' : 'Менеджер';
    }

    firstHumanSeen = true;
    result.push(`${tcPrefix}${currentSpeaker}: ${phrase}`);
    prevSpeaker = currentSpeaker;
  }

  return result.join('\n');
}

/**
 * Исправляет стенограммы с дублированными репликами и нормализует разделение ролей.
 * П. 3.5 ТЗ: короткие фразы (< SHORT_PHRASE_MIN_WORDS слов) не склеиваются никогда.
 */
export function fixDuplicatedTranscript(
  raw: string,
  markers: RoleMarkersConfig = DEFAULT_ROLE_MARKERS
): string {
  if (!raw || typeof raw !== 'string') return raw;
  const lines = splitInlineSpeakerLabels(raw).split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return raw;

  // Извлекаем чистые фразы (сохраняя таймкод при наличии) и удаляем подряд идущие дубликаты
  const cleanEntries: Array<{ timecode?: string; textOnly: string; isMarker?: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const tcMatch = lines[i].match(/^(\[\d{1,2}:\d{2}(?::\d{2})?\])\s*(.*)$/);
    const timecode = tcMatch ? tcMatch[1] : undefined;
    const withoutTc = tcMatch ? tcMatch[2].trim() : lines[i];

    if (/^сегмент\s+\d+\s+не\s+расшифрован/i.test(withoutTc)) {
      cleanEntries.push({ timecode, textOnly: withoutTc, isMarker: true });
      continue;
    }

    const textOnly = withoutTc
      .replace(/^(Менеджер:|Клиент:|Администратор:|Оператор:|Автоинформатор:|Гость:|Неизвестный:)\s*/i, '')
      .trim();
    if (!textOnly) continue;

    if (cleanEntries.length > 0 && !cleanEntries[cleanEntries.length - 1].isMarker) {
      const prev = cleanEntries[cleanEntries.length - 1].textOnly;
      // П. 3.5 ТЗ: решение о склейке через shouldMergeDuplicate
      // (короткие фразы не считаются дубликатами)
      if (shouldMergeDuplicate(textOnly, prev)) {
        if (textOnly.length > prev.length) {
          cleanEntries[cleanEntries.length - 1] = { timecode, textOnly };
        }
        continue;
      }
    }
    cleanEntries.push({ timecode, textOnly });
  }

  const rebuilt = cleanEntries.map((e) => (e.timecode ? `${e.timecode} ${e.textOnly}` : e.textOnly));
  // Применяем ролевую диаризацию и сплит склеенных предложений (в т.ч. для однострочных стенограмм)
  return refineTranscriptRoles(rebuilt.join('\n'), markers);
}

// ============================================================================
// Зальный контур: мониторинг покрытия аудио и детектор пауз подзарядки (battery coverage)
// ============================================================================

export const DEFAULT_HALL_COVERAGE_GAP_MINUTES = 20;
export const DEFAULT_HALL_INCOMPLETE_COVERAGE_THRESHOLD = 0.3; // > 30% длительности записи
export const HALL_COVERAGE_PAUSE_LABEL = 'пауза покрытия';
export const HALL_INCOMPLETE_COVERAGE_LABEL = 'неполное покрытие смены';

export interface ParsedTimedHallUtterance {
  timeSec: number;
  speaker: 'manager' | 'guest' | 'unknown';
  text: string;
}

export function formatCoverageTimecode(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function parseCoverageTimecodeToSeconds(rawTimecode: string): number | null {
  const clean = (rawTimecode || '').replace(/^\[|\]$/g, '').trim();
  const parts = clean.split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return null;
}

/**
 * Извлекает реплики с глобальными таймкодами `[HH:MM:SS]` / `[MM:SS]` из зальной стенограммы.
 * Маркеры нерасшифрованных сегментов (`сегмент N не расшифрован`) и шумовые заглушки не считаются речью.
 */
export function parseTimedHallTranscriptUtterances(transcript: string): ParsedTimedHallUtterance[] {
  if (!transcript || typeof transcript !== 'string') return [];

  const utterances: ParsedTimedHallUtterance[] = [];
  const lines = transcript.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const tcMatch = line.match(/^\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*(.*)$/);
    if (!tcMatch) continue;

    const timeSec = parseCoverageTimecodeToSeconds(tcMatch[1]);
    if (timeSec === null) continue;

    const rest = tcMatch[2].trim();
    if (!rest) continue;

    // Нерасшифрованный сегмент — это провал ASR, а не распознанная речь
    if (/^сегмент\s+\d+\s+не\s+расшифрован/i.test(rest)) continue;

    let speaker: 'manager' | 'guest' | 'unknown' = 'unknown';
    let text = rest;

    const speakerMatch = rest.match(
      /^(менеджер|администратор|оператор|сотрудник|гость|клиент|неизвестный|автоинформатор)\s*:\s*(.*)$/i
    );
    if (speakerMatch) {
      const roleLower = speakerMatch[1].toLowerCase();
      text = speakerMatch[2].trim();
      if (roleLower === 'автоинформатор') continue;
      if (
        roleLower === 'менеджер' ||
        roleLower === 'администратор' ||
        roleLower === 'оператор' ||
        roleLower === 'сотрудник'
      ) {
        speaker = 'manager';
      } else if (roleLower === 'гость' || roleLower === 'клиент') {
        speaker = 'guest';
      }
    }

    const strippedNoise = text
      .replace(/\[(?:тишина|гудки|сброс|шум|музыка|нет\s+речи|автоответчик|нрзб|пауза(?:\s+покрытия)?)\]/giu, '')
      .replace(/[^\p{L}\p{N}]+/gu, '')
      .trim();

    if (!strippedNoise) continue;

    utterances.push({ timeSec, speaker, text });
  }

  utterances.sort((a, b) => a.timeSec - b.timeSec);
  return utterances;
}

function buildCoverageGapReason(channel: 'overall' | 'manager' | 'guest'): string {
  if (channel === 'manager') {
    return 'Вероятна подзарядка передатчика менеджера или отход от микрофона (канал гостя продолжает запись)';
  }
  if (channel === 'guest') {
    return 'Вероятна подзарядка передатчика/капсюля у стойки или отсутствие гостей у стойки';
  }
  return 'Вероятна подзарядка беспроводного передатчика или отсутствие речи в зоне микрофона';
}

/**
 * Выявляет непрерывные интервалы без распознанной речи строго длиннее `gapThresholdSec`
 * (от начала 0, между соседними репликами и до конца `durationSeconds`).
 */
export function detectCoverageGapsForTimeline(
  timestampsSec: number[],
  durationSeconds: number,
  gapThresholdSec: number,
  channel: 'overall' | 'manager' | 'guest' = 'overall'
): {
  pauses: HallCoverageGapInterval[];
  totalGapSeconds: number;
  coveredSeconds: number;
  coverageRatio: number;
  coveragePct: number;
  gapRatio: number;
} {
  const safeDuration = Math.max(0, Math.round(Number.isFinite(durationSeconds) ? durationSeconds : 0));
  const safeThreshold = Math.max(60, Math.round(Number.isFinite(gapThresholdSec) ? gapThresholdSec : 1200));

  if (safeDuration <= 0) {
    return {
      pauses: [],
      totalGapSeconds: 0,
      coveredSeconds: 0,
      coverageRatio: 1,
      coveragePct: 100,
      gapRatio: 0,
    };
  }

  const sorted = timestampsSec
    .filter((t) => Number.isFinite(t) && t >= 0)
    .map((t) => Math.min(safeDuration, Math.round(t)))
    .sort((a, b) => a - b);

  const pauses: HallCoverageGapInterval[] = [];
  const pushGapIfLong = (startSec: number, endSec: number) => {
    const gapDur = Math.round(endSec - startSec);
    if (gapDur > safeThreshold) {
      pauses.push({
        startSec,
        endSec,
        durationSec: gapDur,
        startTimecode: formatCoverageTimecode(startSec),
        endTimecode: formatCoverageTimecode(endSec),
        channel,
        label: HALL_COVERAGE_PAUSE_LABEL,
        reason: buildCoverageGapReason(channel),
      });
    }
  };

  if (sorted.length === 0) {
    pushGapIfLong(0, safeDuration);
    const totalGapSeconds = pauses.reduce((acc, p) => acc + p.durationSec, 0);
    // При полном отсутствии распознанных реплик покрытие речи равно 0
    return {
      pauses,
      totalGapSeconds,
      coveredSeconds: 0,
      coverageRatio: 0,
      coveragePct: 0,
      gapRatio: Number((totalGapSeconds / safeDuration).toFixed(4)),
    };
  }

  // 1. Интервал от начала записи до первой реплики
  pushGapIfLong(0, sorted[0]);

  // 2. Интервалы между соседними репликами
  for (let i = 0; i < sorted.length - 1; i++) {
    pushGapIfLong(sorted[i], sorted[i + 1]);
  }

  // 3. Интервал от последней реплики до конца записи
  pushGapIfLong(sorted[sorted.length - 1], safeDuration);

  const totalGapSeconds = Math.min(
    safeDuration,
    pauses.reduce((acc, p) => acc + p.durationSec, 0)
  );
  const coveredSeconds = Math.max(0, Math.min(safeDuration, safeDuration - totalGapSeconds));
  const coverageRatio = Number((coveredSeconds / safeDuration).toFixed(4));
  const coveragePct = Math.round(coverageRatio * 100);
  const gapRatio = Number((totalGapSeconds / safeDuration).toFixed(4));

  return {
    pauses,
    totalGapSeconds,
    coveredSeconds,
    coverageRatio,
    coveragePct,
    gapRatio,
  };
}

export interface ComputeHallAudioCoverageParams {
  transcript: string;
  durationSeconds: number;
  roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  gapThresholdMinutes?: number;
  incompleteThresholdRatio?: number;
}

/**
 * Вычисляет покрытие аудио (battery coverage) для зальной записи:
 * - `coverageRatio` / `coveragePct` — доля записи с распознанной речью (вне пауз покрытия)
 * - «пауза покрытия» — непрерывный интервал без распознанной речи строго длиннее `gapThresholdMinutes` (по умолчанию 20 мин)
 * - «неполное покрытие смены» — если суммарные паузы покрытия превышают 30% длительности записи
 * - При `roleSource === 'channels'` (и `'device'`) отслеживает каналы Менеджер и Гость независимо:
 *   пауза только на канале менеджера при активном канале гостя фиксируется в `channels.manager.pauses`,
 *   но НЕ помечает всю запись как «неполное покрытие смены».
 *
 * ВАЖНО: Неполное покрытие — это исключительно метаданные записи. Оно не меняет класс H-A…H-D и не обнуляет оценку.
 */
export function computeHallAudioCoverage(
  params: ComputeHallAudioCoverageParams
): HallAudioCoverageReport {
  const envGapMin =
    typeof process !== 'undefined' && process.env
      ? parseInt(process.env.HALL_COVERAGE_GAP_MINUTES || '', 10)
      : NaN;
  const envMaxGapRatioPct =
    typeof process !== 'undefined' && process.env
      ? parseFloat(process.env.HALL_COVERAGE_MAX_GAP_RATIO || '')
      : NaN;
  const defaultGapMin =
    Number.isFinite(envGapMin) && envGapMin >= 1 ? envGapMin : DEFAULT_HALL_COVERAGE_GAP_MINUTES;
  const defaultIncompleteRatio =
    Number.isFinite(envMaxGapRatioPct) && envMaxGapRatioPct > 0 && envMaxGapRatioPct < 100
      ? envMaxGapRatioPct / 100
      : DEFAULT_HALL_INCOMPLETE_COVERAGE_THRESHOLD;

  const gapThresholdMinutes =
    Number.isFinite(params.gapThresholdMinutes) && (params.gapThresholdMinutes as number) >= 1
      ? Math.round(params.gapThresholdMinutes as number)
      : defaultGapMin;
  const incompleteThresholdRatio =
    Number.isFinite(params.incompleteThresholdRatio) &&
    (params.incompleteThresholdRatio as number) > 0 &&
    (params.incompleteThresholdRatio as number) < 1
      ? (params.incompleteThresholdRatio as number)
      : defaultIncompleteRatio;
  const gapThresholdSec = gapThresholdMinutes * 60;

  const timedUtterances = parseTimedHallTranscriptUtterances(params.transcript || '');
  const maxUtteranceSec =
    timedUtterances.length > 0 ? timedUtterances[timedUtterances.length - 1].timeSec : 0;
  const rawDuration = Math.max(0, Math.round(Number.isFinite(params.durationSeconds) ? params.durationSeconds : 0));
  const expectedDurationSeconds = Math.max(rawDuration, maxUtteranceSec);
  const perChannelMonitored =
    params.roleSource === 'channels' || params.roleSource === 'device';

  // Если стенограмма не содержит таймкодов, но в ней есть распознанная речь — не ставим ложных пауз покрытия
  const rawStrippedSpeech = (params.transcript || '')
    .replace(/\[(?:тишина|гудки|сброс|шум|музыка|нет\s+речи|автоответчик|нрзб)\]/giu, '')
    .replace(/сегмент\s+\d+\s+не\s+расшифрован/giu, '')
    .replace(/^(?:менеджер|клиент|администратор|оператор|автоинформатор|гость|неизвестный)\s*:/gim, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();

  if (timedUtterances.length === 0 && rawStrippedSpeech.length > 0) {
    return {
      expectedDurationSeconds,
      coveredSeconds: expectedDurationSeconds,
      totalGapSeconds: 0,
      coverageRatio: 1,
      coveragePct: 100,
      gapRatio: 0,
      gapThresholdMinutes,
      incompleteThresholdRatio,
      incompleteShiftCoverage: false,
      pauses: [],
      hasAnyPauses: false,
      perChannelMonitored,
      roleSource: params.roleSource,
      utteranceCount: 0,
      hasTimedUtterances: false,
    };
  }

  const overall = detectCoverageGapsForTimeline(
    timedUtterances.map((u) => u.timeSec),
    expectedDurationSeconds,
    gapThresholdSec,
    'overall'
  );

  const incompleteShiftCoverage = overall.gapRatio > incompleteThresholdRatio;

  let channels: HallAudioCoverageReport['channels'];
  let managerOnlyPauseDetected = false;

  if (perChannelMonitored) {
    const managerUtterances = timedUtterances.filter((u) => u.speaker === 'manager');
    const guestUtterances = timedUtterances.filter((u) => u.speaker === 'guest');

    const managerStats = detectCoverageGapsForTimeline(
      managerUtterances.map((u) => u.timeSec),
      expectedDurationSeconds,
      gapThresholdSec,
      'manager'
    );
    const guestStats = detectCoverageGapsForTimeline(
      guestUtterances.map((u) => u.timeSec),
      expectedDurationSeconds,
      gapThresholdSec,
      'guest'
    );

    const managerChannel: HallChannelCoverageMetrics = {
      channel: 'manager',
      label: 'Менеджер',
      utteranceCount: managerUtterances.length,
      expectedDurationSeconds,
      coveredSeconds: managerStats.coveredSeconds,
      totalGapSeconds: managerStats.totalGapSeconds,
      coverageRatio: managerStats.coverageRatio,
      coveragePct: managerStats.coveragePct,
      gapRatio: managerStats.gapRatio,
      pauses: managerStats.pauses,
      hasPauses: managerStats.pauses.length > 0,
      incompleteChannelCoverage: managerStats.gapRatio > incompleteThresholdRatio,
    };

    const guestChannel: HallChannelCoverageMetrics = {
      channel: 'guest',
      label: 'Гость',
      utteranceCount: guestUtterances.length,
      expectedDurationSeconds,
      coveredSeconds: guestStats.coveredSeconds,
      totalGapSeconds: guestStats.totalGapSeconds,
      coverageRatio: guestStats.coverageRatio,
      coveragePct: guestStats.coveragePct,
      gapRatio: guestStats.gapRatio,
      pauses: guestStats.pauses,
      hasPauses: guestStats.pauses.length > 0,
      incompleteChannelCoverage: guestStats.gapRatio > incompleteThresholdRatio,
    };

    channels = {
      manager: managerChannel,
      guest: guestChannel,
    };

    // Канал менеджера замолчал (подзарядка передатчика), пока канал гостя продолжал писать —
    // фиксируем паузу по каналу менеджера, но всю запись НЕ делаем неполной.
    managerOnlyPauseDetected = managerChannel.hasPauses && !incompleteShiftCoverage;
  }

  const hasAnyPauses =
    overall.pauses.length > 0 ||
    Boolean(channels?.manager.hasPauses) ||
    Boolean(channels?.guest.hasPauses);

  return {
    expectedDurationSeconds,
    coveredSeconds: overall.coveredSeconds,
    totalGapSeconds: overall.totalGapSeconds,
    coverageRatio: overall.coverageRatio,
    coveragePct: overall.coveragePct,
    gapRatio: overall.gapRatio,
    gapThresholdMinutes,
    incompleteThresholdRatio,
    incompleteShiftCoverage,
    ...(incompleteShiftCoverage ? { incompleteLabel: HALL_INCOMPLETE_COVERAGE_LABEL } : {}),
    pauses: overall.pauses,
    hasAnyPauses,
    perChannelMonitored,
    roleSource: params.roleSource,
    ...(channels ? { channels } : {}),
    ...(managerOnlyPauseDetected ? { managerOnlyPauseDetected: true } : {}),
    utteranceCount: timedUtterances.length,
    hasTimedUtterances: timedUtterances.length > 0,
  };
}

const HALL_COVERAGE_MISINTERPRETATION_PATTERNS: RegExp[] = [
  /(?:менеджер|администратор|оператор|сотрудник)\s+(?:долго\s+|длительно\s+)?молчал[аи]?/i,
  /(?:долгое|длительное|продолжительное)\s+молчание\s+(?:менеджера|администратора|оператора|сотрудника|в\s+зале)/i,
  /(?:гость|клиент)\s+(?:долго\s+|длительно\s+)?остал(?:ся|ась|ись)\s+без\s+внимания/i,
  /оставил[аи]?\s+(?:гостя|клиента)\s+без\s+внимания/i,
  /(?:игнорировал[аи]?|не\s+обращал[аи]?\s+внимания\s+на|не\s+подходил[аи]?\s+к)\s+(?:гост[яю]|клиент[ау])/i,
  /не\s+обслуживал[аи]?\s+(?:гост[яю]|клиент[ау])\s+в\s+течение/i,
  /(?:пропуск|отсутствие)\s+речи\s+менеджера\s+говорит\s+о\s+бездействии/i,
];

/**
 * Проверяет, содержит ли формулировка запрещённую интерпретацию паузы покрытия
 * (например, «менеджер молчал» или «гость остался без внимания»).
 */
export function isHallCoverageMisinterpretationPhrase(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  return HALL_COVERAGE_MISINTERPRETATION_PATTERNS.some((rx) => rx.test(text));
}

/**
 * Удаляет из списка ошибок/замечаний ложные претензии о «молчании менеджера» или
 * «госте без внимания», вызванные технической паузой покрытия (подзарядка передатчика).
 */
export function filterHallCoverageMisinterpretationMistakes(mistakes: string[]): string[] {
  if (!Array.isArray(mistakes) || mistakes.length === 0) return [];
  return mistakes.filter((m) => !isHallCoverageMisinterpretationPhrase(m));
}

/**
 * Очищает текстовый комментарий или сводку от предложений с запрещённой интерпретацией
 * пауз покрытия, сохраняя остальной фактический разбор без изменений.
 */
export function sanitizeHallCoverageMisinterpretations(text: string): string {
  if (!text || typeof text !== 'string') return text;
  if (!isHallCoverageMisinterpretationPhrase(text)) return text;

  const lines = text.split('\n');
  const cleanedLines = lines.map((line) => {
    if (!isHallCoverageMisinterpretationPhrase(line)) return line;
    // Сохраняем префикс буллета, если это строка резюме (например «- Ошибки и недочеты: ...»)
    const bulletMatch = line.match(/^(\s*-\s*[^:]+:\s*)(.*)$/);
    const prefix = bulletMatch ? bulletMatch[1] : '';
    const body = bulletMatch ? bulletMatch[2] : line;

    const keptSentences = body
      .split(/(?<=[.!?])\s+|;\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isHallCoverageMisinterpretationPhrase(s));

    if (keptSentences.length === 0) {
      if (prefix && /ошибки\s+и\s+недочеты/i.test(prefix)) {
        return `${prefix}не выявлены`;
      }
      return '';
    }
    return `${prefix}${keptSentences.join(' ')}`;
  });

  return cleanedLines
    .filter((l, idx, arr) => l.trim().length > 0 || (idx > 0 && idx < arr.length - 1))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}


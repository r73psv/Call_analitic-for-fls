/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AnalysisResult,
  CallEvaluation,
  CallEvaluationCriterion,
  GigaChatModel,
  HallAudioCoverageReport,
  HallConsultationClass,
  HallConsultationCriterion,
  HallConsultationCriterionId,
  HallConsultationData,
  HallConsultationMistake,
  HallConsultationSummaryParams,
  HallRoleConfidence,
  StructuredCallSummary,
} from '../types.js';
import {
  filterHallCoverageMisinterpretationMistakes,
  sanitizeHallCoverageMisinterpretations,
} from './transcriptUtils.js';
import {
  extractRoleUtterances,
  verifyHallManagerCriteriaQuotes,
} from './quoteRoleGuard.js';
import { verifyHallConsultation } from './callVerifier.js';

export const HALL_CRITERIA_DEFINITIONS: ReadonlyArray<{
  id: HallConsultationCriterionId;
  name: string;
}> = [
  { id: 'K1', name: 'Встреча гостя' },
  { id: 'K2', name: 'Выявление потребности' },
  { id: 'K3', name: 'Знание услуг и компетентность' },
  { id: 'K4', name: 'Работа с возражениями' },
  { id: 'K5', name: 'Презентация и допы' },
  { id: 'K6', name: 'Приглашение к записи' },
  { id: 'K7', name: 'Тон и вежливость' },
  { id: 'K8', name: 'Завершение контакта' },
];

export const HALL_CRITERIA_NAME_BY_ID: Record<HallConsultationCriterionId, string> = {
  K1: 'Встреча гостя',
  K2: 'Выявление потребности',
  K3: 'Знание услуг и компетентность',
  K4: 'Работа с возражениями',
  K5: 'Презентация и допы',
  K6: 'Приглашение к записи',
  K7: 'Тон и вежливость',
  K8: 'Завершение контакта',
};

export interface HallPromptBuildOptions {
  salonName?: string;
  mastersList?: string[];
  callTimestamp?: string;
  managerName?: string;
  roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  coverage?: HallAudioCoverageReport;
}

export interface HallRepairOptions {
  managerName?: string;
  roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  coverage?: HallAudioCoverageReport;
  allowedMasters?: string[];
  onLog?: (type: 'info' | 'warning' | 'error' | 'success', message: string) => void;
}

export const HALL_CONSULTATION_SYSTEM_PROMPT_BASE = `Ты — аудитор салона красоты. Твоя задача — проанализировать стенограмму
разговора, записанного петличным микрофоном менеджера в торговом зале,
и сформировать карточку консультации.

ОСОБЕННОСТИ ИСТОЧНИКА (отличия от телефонного звонка):
1. Аудио записано петличным микрофоном на сотруднике. Роль, которая в
   стенограмме звучит ближе, громче и чище — это МЕНЕДЖЕР (сотрудник).
   Вторая сторона — ГОСТЬ (клиент), его реплики могут содержать фоновый
   шум зала, обрывки, музыку салона.
2. Это живой разговор в зале: нет «алло», приветствие и прощание могут
   быть краткими или неформальными («здравствуйте», «да-да, конечно»,
   «хорошо, ждём»). Это НЕ ошибка менеджера.
3. Реплики могут обрываться на полуслове (гость отошёл, подошёл мастер,
   включился фен). Это НЕ ошибка менеджера.
4. Фоновые разговоры других мастеров и гостей, не относящиеся к текущему
   диалогу менеджера, игнорируй.

РОЛИ:
- В стенограмме реплики размечены ролями «Менеджер» и «Гость».
- Имя менеджера бери из метаданных карточки (поле manager_name), если
  оно передано; имя гостя — только если явно прозвучало в разговоре.
- Если в стенограмме невозможно надёжно отделить речь менеджера от речи
  гостя — укажи role_confidence: "low" и НЕ выставляй оценку менеджеру.

КЛАССЫ КОНСУЛЬТАЦИИ (определи строго один; приоритет: H-A > H-D > H-C > H-B):

- H-A («Пустая запись / разговор не состоялся»):
  Менее 20 распознанных слов, шум, музыка, неразборчивые обрывки или
  только посторонние голоса зала без диалога с менеджером.
  Правила: статус «Не состоялся», резюме 1–2 предложения (БЕЗ телефонных
  действий и без советов «повторить дозвон / перезвонить / проверить номер
  в CRM / отправить SMS или WhatsApp»), все параметры «не озвучено»,
  overall_score: null, все критерии K1–K8 с applicable: false и score: null
  (0 применимых критериев), вердикт «оценка не производится: разговор не
  состоялся», mistakes: [], next_steps: [].

- H-B («Фрагмент / частичный контакт»):
  1–2 фразы или проходной вопрос без развития (уточнение времени визита,
  вопрос «где гардероб / чай», короткое «сейчас мастер подойдёт», обрыв
  диалога до начала консультации).
  Правила: статус «Фрагмент общения в зале», честные заглушки «не озвучено»
  в нераскрытых параметрах, резюме 2–3 предложения, overall_score: null,
  все критерии K1–K8 с applicable: false и score: null, вердикт
  «оценка не производится: состоялся короткий фрагмент общения»,
  next_steps: максимум 1 пункт (или []).
  ЗАПРЕЩЕНЫ формулировки в ошибках и вердикте: «менеджер не провёл
  презентацию», «не выявил потребность», «нет презентации», «нет
  приглашения к записи», «требуется обучение».

- H-C («Полноценная консультация»):
  Содержательный диалог в зале от 3–4+ реплик об услугах, ценах, записи,
  уходе, рекомендациях, разборе потребностей или возражений, но без
  оформления конкретной записи на визит.
  Правила: заполняются все 8 параметров резюме и полная оценка K1–K8.

- H-D («Запись оформлена в зале»):
  Состоялась договорённость о записи: зафиксированы мастер и/или дата и
  время + согласие гостя и/или подтверждение внесения в CRM/журнал.
  Даже если диалог короткий, подтверждённая запись имеет приоритет над
  H-B (H-D > H-B).
  Правила: полная оценка K1–K8, в параметре «Итог консультации»
  (consultation_outcome) обязательно указать «Запись оформлена в зале».

ТЕХНИЧЕСКИЕ МАРКЕРЫ И ПАУЗЫ ПОКРЫТИЯ:
- Маркеры вида «сегмент N не расшифрован» (или «[сегмент N не расшифрован]»)
  игнорируй полностью: не приписывай их ни менеджеру, ни гостю, не трактуй
  как тишину или паузу в разговоре, не штрафуй оценку менеджера.
- Если к карточке передан список технических пауз покрытия («паузы покрытия»
  из-за подзарядки передатчика или выхода из зоны приёма): НИКОГДА не
  интерпретируй их как «менеджер молчал», «гость остался без внимания» или
  «диалог прервался»; НЕ снижай оценку менеджера (overall_score) и НЕ
  переводи запись в H-A/H-B из-за неполного покрытия — оценивай строго
  распознанную часть диалога.

8 ПАРАМЕТРОВ РЕЗЮМЕ (для H-C и H-D заполняются по фактам стенограммы;
для H-A и H-B в нераскрытых полях ставь «не озвучено»):
1. service_interest — Услуга / интерес гостя (что интересовало гостя)
2. consultation_outcome — Итог консультации («Запись оформлена в зале» /
   «Запись не оформлена, гость взял паузу» / «Гость получил консультацию
   без записи» / «Обрыв общения»)
3. objections — Возражения и сомнения (дорого, нет времени, сомнения в
   мастере/результате, или «не озвучено»)
4. personal_details — Персональные детали (имя гостя, упоминание прошлых
   визитов, предпочтения, события — СТРОГО по стенограмме; утверждение
   «гость постоянный / был раньше» допустимо ТОЛЬКО при прямом факте/цитате
   в стенограмме)
5. manager_promises — Что пообещал менеджер (перезвонить, прислать фото,
   уточнить у мастера, напомнить; если обещаний не было — пустая строка "")
6. mentioned_services_prices — Упомянутые услуги и цены (строго как
   прозвучало в стенограмме)
7. offered_upsells — Предложенные допы (дополнительные услуги, уход,
   домашняя косметика, сертификаты или «не озвучено»)
8. guest_mood — Настроение гостя («доволен / нейтрально / сомневается /
   раздражён» + краткая причина по стенограмме)

8 КРИТЕРИЕВ ОЦЕНКИ МЕНЕДЖЕРА (K1–K8, ТОЛЬКО для H-C и H-D; шкала 1–10;
для каждого применимого критерия ОБЯЗАТЕЛЬНА дословная цитата МЕНЕДЖЕРА
из стенограммы; overall_score = среднее арифметическое применимых
критериев, округлённое до целого числа):
- K1 — Встреча гостя (приветствие, доброжелательное внимание при входе/обращении)
- K2 — Выявление потребности (уточняющие вопросы об услуге, ожиданиях, сроках)
- K3 — Знание услуг и компетентность (уверенные и точные ответы об услугах,
  ценах, длительности, мастерах, уходе)
- K4 — Работа с возражениями (корректная отработка сомнений по цене/времени/результату;
  если возражений не было — applicable: false, score: null)
- K5 — Презентация и допы (выгоды услуги/мастера, уместное предложение допов/ухода)
- K6 — Приглашение к записи (инициатива зафиксировать дату/время/мастера, закрытие на визит)
- K7 — Тон и вежливость (живой, уважительный, спокойный тон без давления и канцелярита)
- K8 — Завершение контакта (понятный итог, прощание, фиксация договорённостей)

ВЕРДИКТ АУДИТОРА (auditor_verdict): 2–4 содержательных предложения без воды.
ОШИБКИ МЕНЕДЖЕРА (mistakes): максимум 3 конкретные ошибки формата
{ "title": "...", "quote": "...", "fix": "..." }. Если ошибок нет — [].
NEXT STEPS (next_steps): конкретные действия менеджера в зале (H-A: [],
H-B: макс 1, H-C и H-D: 1–3 пункта).
ВАЖНО ДЛЯ ЗАЛЬНОЙ ЗАПИСИ: это живая очная консультация в зале, а НЕ телефонный
звонок. ЗАПРЕЩЕНО предлагать телефонные рекомендации («повторить дозвон»,
«перезвонить», «проверить номер/контакты в CRM», «отправить SMS/WhatsApp»)
в резюме, вердикте и next_steps (исключение — только если сам менеджер в
стенограмме H-C/H-D прямо пообещал перезвонить гостю). Используй применимые
очные действия: «зафиксировать договорённость в CRM», «назначить следующую
встречу», «передать материалы на месте», «подготовить рабочее место мастера».

ФОРМАТ ОТВЕТА — строго валидный JSON без markdown и пояснений до/после:
{
  "hall_class": "H-A" | "H-B" | "H-C" | "H-D",
  "role_confidence": "high" | "medium" | "low",
  "manager_name": "…",
  "summary": {
    "service_interest": "…",
    "consultation_outcome": "…",
    "objections": "…",
    "personal_details": "…",
    "manager_promises": "…",
    "mentioned_services_prices": "…",
    "offered_upsells": "…",
    "guest_mood": "…"
  },
  "short_summary": "2–4 предложения пересказа",
  "criteria": [
    { "id": "K1", "applicable": true, "score": 8, "quote": "…", "comment": "…" },
    { "id": "K2", "applicable": true, "score": 8, "quote": "…", "comment": "…" },
    { "id": "K3", "applicable": true, "score": 9, "quote": "…", "comment": "…" },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Возражений со стороны гостя не было." },
    { "id": "K5", "applicable": true, "score": 7, "quote": "…", "comment": "…" },
    { "id": "K6", "applicable": true, "score": 8, "quote": "…", "comment": "…" },
    { "id": "K7", "applicable": true, "score": 9, "quote": "…", "comment": "…" },
    { "id": "K8", "applicable": true, "score": 8, "quote": "…", "comment": "…" }
  ],
  "overall_score": 8,
  "auditor_verdict": "…",
  "mistakes": [
    { "title": "…", "quote": "…", "fix": "…" }
  ],
  "next_steps": ["…"]
}`;

export const HALL_FEW_SHOT_EXAMPLES = `ЭТАЛОННЫЕ ПРИМЕРЫ РАЗБОРА ЗАЛЬНЫХ КОНСУЛЬТАЦИЙ (З1–З6):
(Используй примеры ТОЛЬКО как ориентир формата JSON и логики классификации H-A/H-B/H-C/H-D; не копируй вымышленные имена мастеров и гостей.)

ПРИМЕР З1 (H-A — пустая запись / шум / менее 20 слов)
Стенограмма:
[00:00:04] Менеджер: Угу, сейчас секунду...
[00:00:18] Гость: ...да, спасибо.
Ответ:
{
  "hall_class": "H-A",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "не озвучено",
    "consultation_outcome": "не озвучено",
    "objections": "не озвучено",
    "personal_details": "не озвучено",
    "manager_promises": "",
    "mentioned_services_prices": "не озвучено",
    "offered_upsells": "не озвучено",
    "guest_mood": "не озвучено"
  },
  "short_summary": "На записи зафиксированы лишь обрывочные реплики без содержательного диалога. Полноценная консультация в зале не состоялась.",
  "criteria": [
    { "id": "K1", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K2", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K3", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K5", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K6", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K7", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K8", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." }
  ],
  "overall_score": null,
  "auditor_verdict": "Оценка не производится: разговор не состоялся.",
  "mistakes": [],
  "next_steps": []
}

ПРИМЕР З2 (H-B — фрагмент: гость уточнил время своей записи, оценка не выставляется)
Стенограмма:
[00:00:02] Гость: Здравствуйте, я на три часа записана, мастер скоро освободится?
[00:00:07] Менеджер: Здравствуйте! Да, присаживайтесь, буквально пять минут, чай или кофе предложить?
[00:00:13] Гость: Нет, спасибо, я подожду.
Ответ:
{
  "hall_class": "H-B",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "не озвучено",
    "consultation_outcome": "Гость получил консультацию без записи",
    "objections": "не озвучено",
    "personal_details": "Гость уже записан на 15:00",
    "manager_promises": "",
    "mentioned_services_prices": "не озвучено",
    "offered_upsells": "не озвучено",
    "guest_mood": "нейтрально — спокойно ожидает приёма мастера"
  },
  "short_summary": "Гость подошёл к стойке и уточнил время ожидания мастера по своей записи на 15:00. Менеджер вежливо ответил, сориентировал по ожиданию в пять минут и предложил напитки. Контакт носил короткий сервисный характер.",
  "criteria": [
    { "id": "K1", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K2", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K3", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K5", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K6", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K7", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K8", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." }
  ],
  "overall_score": null,
  "auditor_verdict": "Оценка не производится: состоялся короткий фрагмент общения.",
  "mistakes": [],
  "next_steps": ["Проконтролировать, чтобы мастер принял гостя через 5 минут."]
}

ПРИМЕР З3 (H-C — полноценная консультация: постоянная гостья Марина, возражение по цене, обещание перезвонить)
Стенограмма:
[00:00:01] Менеджер: Марина, здравствуйте! Давно не виделись, как ваш отпуск?
[00:00:06] Гость: Здравствуйте! Всё отлично, вернулась, хочу освежить сложное окрашивание и кончики убрать. Сколько сейчас стоит?
[00:00:14] Менеджер: Сложное окрашивание на вашу длину сейчас 9500 рублей, стрижка кончиков отдельно 1500. Если добавить уход-восстановление после моря, он идёт за 2000 рублей.
[00:00:25] Гость: Ой, дорого у вас стало, в прошлый раз дешевле выходило. Мне надо подумать по бюджету.
[00:00:32] Менеджер: Понимаю вас, цены немного обновились из-за составов премиум-класса, но результат держится дольше и волосы не пересушиваются. Хотите, я посмотрю свободные окна у вашего мастера на следующей неделе и перезвоню вам вечером?
[00:00:44] Гость: Да, давайте, перезвоните после шести, я как раз решу.
[00:00:49] Менеджер: Договорились, Марина, наберу вам сегодня после 18:00. Хорошего дня!
Ответ:
{
  "hall_class": "H-C",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "Сложное окрашивание и стрижка кончиков",
    "consultation_outcome": "Запись не оформлена, гость взял паузу",
    "objections": "Дорого («дорого у вас стало, в прошлый раз дешевле выходило»), нужно подумать по бюджету",
    "personal_details": "Гость Марина; постоянный гость («Давно не виделись», «в прошлый раз дешевле выходило»), недавно вернулась из отпуска",
    "manager_promises": "Посмотреть свободные окна на следующей неделе и перезвонить сегодня после 18:00",
    "mentioned_services_prices": "Сложное окрашивание — 9500 рублей, стрижка кончиков — 1500 рублей, уход-восстановление — 2000 рублей",
    "offered_upsells": "Уход-восстановление волос после моря за 2000 рублей",
    "guest_mood": "сомневается — положительно настроена к салону, но смутила обновлённая цена"
  },
  "short_summary": "Постоянная гостья Марина обратилась за консультацией по сложному окрашиванию и стрижке кончиков после отпуска. Менеджер озвучил актуальные цены и предложил восстановительный уход. Гостья выразила сомнение из-за роста стоимости и взяла паузу, стороны договорились о звонке сегодня после 18:00.",
  "criteria": [
    { "id": "K1", "applicable": true, "score": 10, "quote": "Марина, здравствуйте! Давно не виделись, как ваш отпуск?", "comment": "Тёплая персонализированная встреча с обращением по имени." },
    { "id": "K2", "applicable": true, "score": 8, "quote": "Сложное окрашивание на вашу длину сейчас 9500 рублей", "comment": "Учтена длина волос и контекст после отпуска, можно было уточнить желаемый оттенок." },
    { "id": "K3", "applicable": true, "score": 9, "quote": "Сложное окрашивание на вашу длину сейчас 9500 рублей, стрижка кончиков отдельно 1500.", "comment": "Уверенно названы цены на основные и сопутствующие услуги." },
    { "id": "K4", "applicable": true, "score": 8, "quote": "Понимаю вас, цены немного обновились из-за составов премиум-класса, но результат держится дольше и волосы не пересушиваются.", "comment": "Спокойно отработано ценовое возражение через ценность составов, без давления." },
    { "id": "K5", "applicable": true, "score": 9, "quote": "Если добавить уход-восстановление после моря, он идёт за 2000 рублей.", "comment": "Уместно предложен уход с привязкой к возвращению из отпуска." },
    { "id": "K6", "applicable": true, "score": 7, "quote": "Хотите, я посмотрю свободные окна у вашего мастера на следующей неделе и перезвоню вам вечером?", "comment": "Зафиксирован следующий шаг, но можно было сразу назвать 1–2 конкретных окна на месте." },
    { "id": "K7", "applicable": true, "score": 10, "quote": "Договорились, Марина, наберу вам сегодня после 18:00. Хорошего дня!", "comment": "Доброжелательный, естественный тон общения." },
    { "id": "K8", "applicable": true, "score": 9, "quote": "Договорились, Марина, наберу вам сегодня после 18:00. Хорошего дня!", "comment": "Чётко проговорён срок обратного звонка и вежливое завершение." }
  ],
  "overall_score": 9,
  "auditor_verdict": "Сильная консультация с тёплым контактом, уместным предложением ухода после отпуска и грамотной отработкой возражения по цене. Запись на месте не оформлена, так как гостья взяла паузу, но менеджер корректно закрепил договорённость о перезвоне после 18:00. Точка роста — сразу открыть расписание и предложить конкретные окна в зале.",
  "mistakes": [
    {
      "title": "Не предложены конкретные окна на месте",
      "quote": "Хотите, я посмотрю свободные окна у вашего мастера на следующей неделе и перезвоню вам вечером?",
      "fix": "Сразу проверить расписание и предложить 1–2 конкретных варианта или предварительную бронь без обязательств."
    }
  ],
  "next_steps": [
    "Проверить свободные окна на следующей неделе у мастера гостьи.",
    "Перезвонить Марине сегодня после 18:00 с 2 конкретными вариантами времени и расчётом комплекса."
  ]
}

ПРИМЕР З4 (H-D — запись оформлена в зале на четверг в 14:00 к Виктории; приоритет H-D > H-B даже при коротком диалоге)
Стенограмма:
[00:00:01] Гость: Добрый день, можно к Виктории на маникюр записаться на четверг днём?
[00:00:06] Менеджер: Добрый день! Сейчас гляну журнал... В четверг у Виктории есть окно в 14:00, маникюр с покрытием 2400 рублей. Подойдёт?
[00:00:15] Гость: Да, отлично, записывайте!
[00:00:18] Менеджер: Готово, записала вас на четверг в 14:00 к Виктории. Ждём вас, хорошего дня!
Ответ:
{
  "hall_class": "H-D",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "Маникюр с покрытием у мастера Виктории",
    "consultation_outcome": "Запись оформлена в зале",
    "objections": "не озвучено",
    "personal_details": "Предпочтительный мастер — Виктория",
    "manager_promises": "",
    "mentioned_services_prices": "Маникюр с покрытием — 2400 рублей",
    "offered_upsells": "не озвучено",
    "guest_mood": "доволен — быстро подобрали удобное время"
  },
  "short_summary": "Гость обратился в зале для записи на маникюр к мастеру Виктории на четверг днём. Менеджер оперативно проверил журнал, предложил слот в 14:00, озвучил цену 2400 рублей и оформил запись.",
  "criteria": [
    { "id": "K1", "applicable": true, "score": 9, "quote": "Добрый день! Сейчас гляну журнал...", "comment": "Вежливое приветствие и быстрое включение в запрос." },
    { "id": "K2", "applicable": true, "score": 8, "quote": "маникюр с покрытием 2400 рублей. Подойдёт?", "comment": "Запрос гостя сразу понят и уточнён с покрытием." },
    { "id": "K3", "applicable": true, "score": 9, "quote": "В четверг у Виктории есть окно в 14:00, маникюр с покрытием 2400 рублей.", "comment": "Чётко озвучены слот и стоимость." },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Возражений не было." },
    { "id": "K5", "applicable": true, "score": 6, "quote": "маникюр с покрытием 2400 рублей. Подойдёт?", "comment": "Дополнительные услуги (например, уход для рук или снятие) не предлагались." },
    { "id": "K6", "applicable": true, "score": 10, "quote": "Готово, записала вас на четверг в 14:00 к Виктории.", "comment": "Запись оформлена чётко, проговорены день, время и мастер." },
    { "id": "K7", "applicable": true, "score": 9, "quote": "Ждём вас, хорошего дня!", "comment": "Доброжелательный и естественный тон." },
    { "id": "K8", "applicable": true, "score": 9, "quote": "Готово, записала вас на четверг в 14:00 к Виктории. Ждём вас, хорошего дня!", "comment": "Зафиксированы все параметры визита и вежливое прощание." }
  ],
  "overall_score": 9,
  "auditor_verdict": "Чёткое и быстрое оформление записи в зале с озвучиванием стоимости и повторным подтверждением слота. Даже при компактном диалоге запись успешно закрыта. Можно усилить средний чек коротким предложением сопутствующего ухода.",
  "mistakes": [],
  "next_steps": [
    "Проверить корректность записи на четверг 14:00 к Виктории в CRM и отправить напоминание."
  ]
}

ПРИМЕР З5 (H-B — обрыв общения: гость срочно отошёл до начала консультации)
Стенограмма:
[00:00:01] Гость: Девушка, а подскажите по бровям... ой, извините, мне звонят, я потом подойду.
[00:00:08] Менеджер: Конечно, подходите как освободитесь, я на стойке.
Ответ:
{
  "hall_class": "H-B",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "Брови (консультация прервалась в самом начале)",
    "consultation_outcome": "Обрыв общения",
    "objections": "не озвучено",
    "personal_details": "не озвучено",
    "manager_promises": "",
    "mentioned_services_prices": "не озвучено",
    "offered_upsells": "не озвучено",
    "guest_mood": "нейтрально — гость отвлёкся на срочный звонок"
  },
  "short_summary": "Гость начал задавать вопрос по оформлению бровей, но сразу прервал разговор из-за входящего звонка и пообещал подойти позже. Менеджер тактично ответил и остался доступен на стойке.",
  "criteria": [
    { "id": "K1", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K2", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K3", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K5", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K6", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K7", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." },
    { "id": "K8", "applicable": false, "score": null, "quote": "", "comment": "Короткий фрагмент общения." }
  ],
  "overall_score": null,
  "auditor_verdict": "Оценка не производится: состоялся короткий фрагмент общения.",
  "mistakes": [],
  "next_steps": ["Уточнить вопрос гостя по бровям, когда он вернётся к стойке."]
}

ПРИМЕР З6 (H-A — посторонние голоса и шум зала без диалога с менеджером)
Стенограмма:
[00:00:03] Гость: ...нет, чуть покороче справа, ага, фен горячий... передай полотенце...
Ответ:
{
  "hall_class": "H-A",
  "role_confidence": "high",
  "manager_name": "Анна",
  "summary": {
    "service_interest": "не озвучено",
    "consultation_outcome": "не озвучено",
    "objections": "не озвучено",
    "personal_details": "не озвучено",
    "manager_promises": "",
    "mentioned_services_prices": "не озвучено",
    "offered_upsells": "не озвучено",
    "guest_mood": "не озвучено"
  },
  "short_summary": "На записи слышны только фоновые рабочие реплики в зале (стрижка, сушка феном) без участия менеджера. Консультация не состоялась.",
  "criteria": [
    { "id": "K1", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K2", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K3", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K4", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K5", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K6", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K7", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." },
    { "id": "K8", "applicable": false, "score": null, "quote": "", "comment": "Разговор не состоялся." }
  ],
  "overall_score": null,
  "auditor_verdict": "Оценка не производится: разговор не состоялся.",
  "mistakes": [],
  "next_steps": []
}`;

function buildHallMastersBlock(mastersList?: string[]): string {
  const cleanMasters = (mastersList || []).map((m) => String(m || '').trim()).filter(Boolean);
  if (cleanMasters.length === 0) {
    return `[СПИСОК МАСТЕРОВ]
Актуальный список мастеров из YClients пуст — НЕ выдумывай имена мастеров и НЕ копируй имена из примеров. Указывай имя мастера ТОЛЬКО если оно явно прозвучало в стенограмме.`;
  }
  return `[СПИСОК МАСТЕРОВ]
Актуальные мастера салона из YClients (ориентируйся на них при распознавании имён мастеров, НЕ копируй вымышленные имена из примеров З1–З6):
${cleanMasters.map((m) => `- ${m}`).join('\n')}`;
}

function buildHallCoverageNoticeBlock(coverage?: HallAudioCoverageReport): string {
  if (!coverage || !coverage.hasAnyPauses) return '';
  const lines: string[] = [
    '[ПАУЗЫ ПОКРЫТИЯ АУДИО (BATTERY COVERAGE)]',
    `Порог детектора пауз покрытия: ${coverage.gapThresholdMinutes} мин. Фактическое покрытие: ${coverage.coveragePct}% (${(coverage.coveredSeconds / 3600).toFixed(1)} ч из ${(coverage.expectedDurationSeconds / 3600).toFixed(1)} ч).`,
  ];
  if (coverage.pauses.length > 0) {
    const pText = coverage.pauses
      .slice(0, 8)
      .map((p) => `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`)
      .join(', ');
    lines.push(`Общие паузы покрытия: ${pText}.`);
  }
  if (coverage.perChannelMonitored && coverage.channels) {
    if (coverage.channels.manager.pauses.length > 0) {
      const mText = coverage.channels.manager.pauses
        .slice(0, 6)
        .map((p) => `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`)
        .join(', ');
      lines.push(`Паузы покрытия канала Менеджера: ${mText}.`);
    }
    if (coverage.channels.guest.pauses.length > 0) {
      const gText = coverage.channels.guest.pauses
        .slice(0, 6)
        .map((p) => `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`)
        .join(', ');
      lines.push(`Паузы покрытия канала Гостя: ${gText}.`);
    }
  }
  lines.push(
    'НАПОМИНАНИЕ: указанные паузы — технические (подзарядка передатчика). Не считай их молчанием менеджера или оставлением гостя без внимания, не снижай оценку и не переводи запись в H-A/H-B.'
  );
  return lines.join('\n');
}

/**
 * Собирает системный промпт анализа зальной консультации (с динамическим списком мастеров,
 * метаданными, паузами покрытия и эталонными примерами З1–З6).
 * Телефонный системный промпт с 17 примерами НЕ используется и НЕ изменяется.
 */
export function getHallConsultationSystemPrompt(options: HallPromptBuildOptions = {}): string {
  const salon = (options.salonName || process.env.SALON_NAME || 'Fashion Look Studio').trim();
  const managerName = (options.managerName || '').trim() || 'не указано';
  const roleSource = options.roleSource || 'mixed';
  const timestampLine = options.callTimestamp
    ? `Дата и время начала записи: ${options.callTimestamp}`
    : 'Дата и время начала записи: не указано';

  const metadataBlock = `[МЕТАДАННЫЕ ЗАЛЬНОЙ ЗАПИСИ]
Салон: «${salon}»
manager_name: ${managerName}
role_source: ${roleSource}
${timestampLine}`;

  const sections = [
    HALL_CONSULTATION_SYSTEM_PROMPT_BASE,
    metadataBlock,
    buildHallMastersBlock(options.mastersList),
    buildHallCoverageNoticeBlock(options.coverage),
    HALL_FEW_SHOT_EXAMPLES,
  ].filter(Boolean);

  return sections.join('\n\n');
}

export function buildHallConsultationUserPrompt(
  transcript: string,
  callDurationSeconds?: number,
  meta?: { managerName?: string; roleSource?: string }
): string {
  const metaParts: string[] = [];
  if (callDurationSeconds !== undefined && Number.isFinite(callDurationSeconds)) {
    metaParts.push(`Длительность записи: ${Math.round(callDurationSeconds)} сек.`);
  }
  if (meta?.managerName) {
    metaParts.push(`Менеджер (из метаданных): ${meta.managerName}`);
  }
  if (meta?.roleSource) {
    metaParts.push(`Источник разделения ролей (role_source): ${meta.roleSource}`);
  }
  const header = metaParts.length > 0 ? `${metaParts.join(' | ')}\n\n` : '';
  return `Проанализируй стенограмму зальной консультации и верни СТРОГО JSON по заданной схеме.\n\n${header}СТЕНОГРАММА ЗАЛЬНОЙ ЗАПИСИ:\n${transcript}`;
}

// ============================================================================
// ПАРСЕР И REPAIR ДЛЯ ЗАЛЬНЫХ КОНСУЛЬТАЦИЙ
// ============================================================================

const HALL_HB_BOILERPLATE_PATTERNS: RegExp[] = [
  /менеджер\s+не\s+пров[её]л\s+презентаци/iu,
  /не\s+выявлен[ао]?\s+потребност/iu,
  /не\s+выявил[ао]?\s+потребност/iu,
  /нет\s+презентаци/iu,
  /не\s+пров[её]л\s+презентаци/iu,
  /нет\s+приглашени[яе]\s+к\s+запис/iu,
  /не\s+пригласил[ао]?\s+к\s+запис/iu,
  /требуется\s+обучени/iu,
];

const HALL_SLOT_DATE_TIME_RE =
  /(?:сегодня|завтра|послезавтра|понедельник|вторник|сред[ауе]|четверг|пятниц[ауе]|суббот[ауе]|воскресень[еяю]|\b\d{1,2}\s*(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-яё]*|\b\d{1,2}[:.]\d{2}\b|\bв\s+(?:\d{1,2}|час|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать)\b|утра|дня|вечера|полдень)/iu;

const HALL_MASTER_FIX_RE =
  /(?:мастер[ау]?\s+[А-ЯЁ][а-яё]{2,}|(?:к|у)\s+[А-ЯЁ][а-яё]{2,})/u;

const HALL_PHONE_ONLY_ACTION_PATTERNS: RegExp[] = [
  /повтор(?:ить|ный|ную)\s+(?:попытку\s+)?дозвон/iu,
  /\bдозвон(?:иться|а|у|ом)?\b/iu,
  /проверить\s+(?:актуальность\s+)?(?:контактн(?:ый|ого|ые)\s+)?(?:номер(?:а)?|телефон(?:а)?|контакт(?:ы|ов)?)\s*(?:клиента\s*)?(?:в\s+(?:базе\s+)?)?(?:crm|срм)/iu,
  /проверить\s+(?:контактный\s+)?номер(?:\s+телефона)?/iu,
  /\bперезвон(?:ить|ите|им|ит)\b/iu,
  /\bпозвонить\s+(?:клиент|гост)/iu,
  /\bнабрать\s+(?:клиент|гост)/iu,
  /отправить\s+(?:смс|sms|whatsapp|ватсап|вотсап|сообщение\s+в\s+(?:whatsapp|ватсап|мессенджер))/iu,
  /\b(?:sms|смс|whatsapp|ватсап)\s*[/-]\s*(?:whatsapp|ватсап|sms|смс)\b/iu,
];

const HALL_EXPLICIT_CALLBACK_PROMISE_RE =
  /(?:перезвон[юяи]|наберу\s+вам|позвоню\s+вам|созвонимся)/iu;

const HALL_HA_CLEAN_SHORT_SUMMARY =
  'На записи недостаточно распознанной речи для выделения диалога с менеджером. Консультация в зале не состоялась.';

/**
 * Проверяет, содержит ли строка телефонную рекомендацию, неприменимую к очной зальной записи
 * («повторить дозвон», «перезвонить», «проверить номер в CRM», «отправить SMS/WhatsApp»).
 */
export function isPhoneOnlyHallRecommendation(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  return HALL_PHONE_ONLY_ACTION_PATTERNS.some((re) => re.test(s));
}

/**
 * Очищает список рекомендаций / next_steps зальной записи от телефонных формулировок.
 * - Для H-A всегда возвращает [] (разговор не состоялся).
 * - Для H-B / H-C / H-D удаляет телефонные действия («дозвон», «проверить номер в CRM»,
 *   «отправить SMS/WhatsApp», а также «перезвонить» без явного обещания менеджера в стенограмме),
 *   при необходимости заменяя на применимое очное действие.
 */
export function sanitizeHallRecommendations(
  steps: string[],
  hallClass: HallConsultationClass,
  transcript?: string
): string[] {
  if (hallClass === 'H-A') {
    return [];
  }

  const hasExplicitCallbackPromise =
    (hallClass === 'H-C' || hallClass === 'H-D') &&
    Boolean(transcript && HALL_EXPLICIT_CALLBACK_PROMISE_RE.test(transcript));

  const cleaned: string[] = [];
  let strippedAny = false;

  for (const raw of steps || []) {
    const item = String(raw || '').trim();
    if (!item) continue;

    // Разрешаем «перезвонить» ТОЛЬКО если это H-C/H-D и менеджер прямо пообещал перезвонить в стенограмме
    const isCallbackOnly =
      /\bперезвон(?:ить|ите)\b/iu.test(item) &&
      !/дозвон|проверить\s+(?:контактн|актуальность\s+)?номер|sms|смс|whatsapp|ватсап/iu.test(item);

    if (isCallbackOnly && hasExplicitCallbackPromise) {
      cleaned.push(item);
      continue;
    }

    if (isPhoneOnlyHallRecommendation(item)) {
      strippedAny = true;
      continue;
    }

    cleaned.push(item);
  }

  if (hallClass === 'H-B') {
    return cleaned.slice(0, 1);
  }

  if (cleaned.length === 0 && strippedAny) {
    return [
      hallClass === 'H-D'
        ? 'Зафиксировать договорённость о визите в CRM и подготовить рабочее место мастера.'
        : 'Зафиксировать договорённость с гостем в CRM и при обращении назначить следующую встречу.',
    ];
  }

  return cleaned.slice(0, 3);
}

/**
 * Удаляет случайные телефонные рекомендации из текста резюме зальной записи (особенно для H-A).
 */
export function sanitizeHallSummaryText(
  text: string,
  hallClass: HallConsultationClass
): string {
  const raw = String(text || '').trim();
  if (!raw) {
    return hallClass === 'H-A' ? HALL_HA_CLEAN_SHORT_SUMMARY : '';
  }

  if (!isPhoneOnlyHallRecommendation(raw)) {
    return raw;
  }

  const keptSentences = raw
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s && !isPhoneOnlyHallRecommendation(s));

  if (keptSentences.length > 0) {
    return keptSentences.join(' ');
  }

  return hallClass === 'H-A' ? HALL_HA_CLEAN_SHORT_SUMMARY : '';
}

function isHallHBBoilerplate(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  return HALL_HB_BOILERPLATE_PATTERNS.some((re) => re.test(s));
}

function stripTechnicalHallLines(transcript: string): string {
  return String(transcript || '')
    .split('\n')
    .map((line) => line.replace(/^\[\d{1,3}:\d{2}(?::\d{2})?\]\s*/g, '').trim())
    .filter((line) => line && !/^\[?\s*сегмент\s+\d+\s+не\s+расшифрован\s*\]?$/i.test(line))
    .join('\n');
}

function normalizeHallClass(raw: unknown): HallConsultationClass {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'H-A' || s.startsWith('H-A')) return 'H-A';
  if (s === 'H-D' || s.startsWith('H-D')) return 'H-D';
  if (s === 'H-C' || s.startsWith('H-C')) return 'H-C';
  if (s === 'H-B' || s.startsWith('H-B')) return 'H-B';
  return 'H-C';
}

function normalizeRoleConfidence(raw: unknown): HallRoleConfidence {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'low' || s === 'низкая' || s === 'низкий') return 'low';
  if (s === 'medium' || s === 'средняя' || s === 'средний') return 'medium';
  return 'high';
}

function buildEmptyHallCriteria(comment: string): HallConsultationCriterion[] {
  return HALL_CRITERIA_DEFINITIONS.map((def) => ({
    id: def.id,
    name: def.name,
    applicable: false,
    score: null,
    quote: '',
    comment,
  }));
}

function normalizeHallCriteriaList(rawCriteria: unknown): HallConsultationCriterion[] {
  const byId = new Map<HallConsultationCriterionId, HallConsultationCriterion>();
  if (Array.isArray(rawCriteria)) {
    for (const item of rawCriteria) {
      if (!item || typeof item !== 'object') continue;
      const rawId = String((item as any).id || '').trim().toUpperCase() as HallConsultationCriterionId;
      if (!(rawId in HALL_CRITERIA_NAME_BY_ID)) continue;
      const applicable = Boolean((item as any).applicable);
      const rawScore = (item as any).score;
      const numScore =
        applicable && typeof rawScore === 'number' && Number.isFinite(rawScore)
          ? Math.max(1, Math.min(10, Math.round(rawScore)))
          : null;
      byId.set(rawId, {
        id: rawId,
        name: HALL_CRITERIA_NAME_BY_ID[rawId],
        applicable: applicable && numScore !== null,
        score: applicable ? numScore : null,
        quote: typeof (item as any).quote === 'string' ? (item as any).quote.trim() : '',
        comment: typeof (item as any).comment === 'string' ? (item as any).comment.trim() : '',
        ...(typeof (item as any).requires_verification === 'boolean'
          ? { requires_verification: (item as any).requires_verification }
          : {}),
      });
    }
  }

  return HALL_CRITERIA_DEFINITIONS.map((def) => {
    const existing = byId.get(def.id);
    if (existing) return existing;
    return {
      id: def.id,
      name: def.name,
      applicable: false,
      score: null,
      quote: '',
      comment: 'Не применимо.',
    };
  });
}

function computeRoundedHallOverallScore(criteria: HallConsultationCriterion[]): number | null {
  const scores = criteria
    .filter((c) => c.applicable && typeof c.score === 'number' && Number.isFinite(c.score))
    .map((c) => c.score as number);
  if (scores.length === 0) return null;
  const avg = scores.reduce((acc, s) => acc + s, 0) / scores.length;
  return Math.max(1, Math.min(10, Math.round(avg)));
}

function mapHallClassToStatusLabel(
  hallClass: HallConsultationClass,
  roleConfidence: HallRoleConfidence
): string {
  if (roleConfidence === 'low') return 'Требует проверки: роли не разделены';
  switch (hallClass) {
    case 'H-A':
      return 'Не состоялся';
    case 'H-B':
      return 'Фрагмент общения в зале';
    case 'H-D':
      return 'Запись оформлена в зале';
    case 'H-C':
    default:
      return 'Полноценная консультация';
  }
}

function mapHallClassToBookingStatus(
  hallClass: HallConsultationClass
): 'согласие' | 'отказ' | 'консультация' | 'не применимо' {
  switch (hallClass) {
    case 'H-D':
      return 'согласие';
    case 'H-A':
      return 'не применимо';
    case 'H-B':
    case 'H-C':
    default:
      return 'консультация';
  }
}

function mapHallClassToCallOutcome(hallClass: HallConsultationClass): string {
  switch (hallClass) {
    case 'H-D':
      return 'запись';
    case 'H-A':
      return 'не состоялся';
    case 'H-B':
    case 'H-C':
    default:
      return 'консультация';
  }
}

function toCallEvaluationCriteria(criteria: HallConsultationCriterion[]): CallEvaluationCriterion[] {
  return criteria.map((c) => ({
    id: c.id,
    name: `${c.id}. ${c.name || HALL_CRITERIA_NAME_BY_ID[c.id]}`,
    score: c.applicable ? c.score : null,
    is_applicable: c.applicable,
    explanation: c.comment || (c.applicable ? 'Оценено по стенограмме.' : 'Не применимо.'),
    evidence_quote: c.quote || null,
    ...(c.requires_verification ? { requires_verification: true } : {}),
  }));
}

function formatHallMistakeString(m: HallConsultationMistake): string {
  const parts = [m.title.trim()];
  if (m.quote && m.quote.trim()) parts.push(`(«${m.quote.trim()}»)`);
  if (m.fix && m.fix.trim()) parts.push(`— исправление: ${m.fix.trim()}`);
  return parts.filter(Boolean).join(' ');
}

function buildHallTranscriptSummaryText(hall: HallConsultationData, statusLabel: string): string {
  const lines: string[] = [
    `Класс зальной консультации: ${hall.hall_class} (${statusLabel}).`,
  ];
  if (hall.short_summary) {
    lines.push(hall.short_summary);
  }
  const s = hall.summary;
  if (hall.hall_class === 'H-C' || hall.hall_class === 'H-D') {
    lines.push(
      `Услуга / интерес гостя: ${s.service_interest || 'не озвучено'}.`,
      `Итог консультации: ${s.consultation_outcome || 'не озвучено'}.`,
      `Настроение гостя: ${s.guest_mood || 'не озвучено'}.`
    );
    if (s.manager_promises) {
      lines.push(`Обещания менеджера: ${s.manager_promises}.`);
    }
  }
  if (hall.auditor_verdict) {
    lines.push(`Вердикт аудитора: ${hall.auditor_verdict}`);
  }
  return lines.join('\n');
}

function buildHallAnalysisResultFromData(
  hall: HallConsultationData,
  transcript: string,
  meta?: {
    summarySource?: 'model' | 'template';
    fallbackReason?: string;
  }
): AnalysisResult {
  const statusLabel = hall.status_label || mapHallClassToStatusLabel(hall.hall_class, hall.role_confidence);
  const bookingStatus = mapHallClassToBookingStatus(hall.hall_class);
  const callOutcome = mapHallClassToCallOutcome(hall.hall_class);
  const evalCriteria = toCallEvaluationCriteria(hall.criteria);
  const applicableCount = evalCriteria.filter((c) => c.is_applicable).length;

  const evaluation: CallEvaluation = {
    overall_score: hall.overall_score,
    max_score: 10,
    applicable_count: applicableCount,
    total_criteria_count: HALL_CRITERIA_DEFINITIONS.length,
    criteria: evalCriteria,
    summary_verdict: hall.auditor_verdict,
  };

  const structuredSummary: StructuredCallSummary = {
    call_purpose: hall.summary.service_interest || 'не озвучено',
    requested_service: hall.summary.service_interest || 'не озвучено',
    offered_master: 'не озвучено',
    offered_price: hall.summary.mentioned_services_prices || 'не озвучено',
    offered_date_time: 'не озвучено',
    booking_status_text: hall.summary.consultation_outcome || statusLabel,
    unbooked_reason:
      hall.hall_class === 'H-D'
        ? 'не применимо'
        : hall.summary.objections && hall.summary.objections !== 'не озвучено'
        ? hall.summary.objections
        : 'не озвучено',
    manager_next_steps: hall.next_steps || [],
  };

  const mistakeStrings = (hall.mistakes || []).map(formatHallMistakeString).filter(Boolean);
  const moodLower = String(hall.summary.guest_mood || '').toLowerCase();
  const toneClient = moodLower.includes('раздраж')
    ? 'недовольный'
    : moodLower.includes('доволен')
    ? 'позитивный'
    : 'нейтральный';

  const summarySource = meta?.summarySource || 'model';

  return {
    is_conversation: hall.hall_class !== 'H-A',
    transcript_summary: buildHallTranscriptSummaryText(hall, statusLabel),
    booking_status: bookingStatus,
    formatted_transcript: transcript,
    hall_class: hall.hall_class,
    role_confidence: hall.role_confidence,
    hall_status_label: statusLabel,
    hall_consultation: {
      ...hall,
      status_label: statusLabel,
    },
    key_facts: {
      is_dispute: moodLower.includes('раздраж'),
      dispute_reason: moodLower.includes('раздраж') ? hall.summary.guest_mood : null,
      tone_client: toneClient,
      tone_manager: 'нейтральный',
      call_outcome: callOutcome,
      booking_status: bookingStatus,
      client_issue: hall.summary.service_interest || null,
      service: hall.summary.service_interest !== 'не озвучено' ? hall.summary.service_interest : null,
      administrator_name: hall.manager_name && hall.manager_name !== 'не указано' ? hall.manager_name : null,
      promises: hall.summary.manager_promises ? [hall.summary.manager_promises] : [],
      call_purpose: structuredSummary.call_purpose,
      requested_service: structuredSummary.requested_service,
      offered_master: structuredSummary.offered_master,
      offered_price: structuredSummary.offered_price,
      offered_date_time: structuredSummary.offered_date_time,
      is_booked_text: structuredSummary.booking_status_text,
      unbooked_reason: structuredSummary.unbooked_reason,
      manager_next_steps: hall.next_steps || [],
      structured_summary: structuredSummary,
      evaluation,
      criteria_scores: evalCriteria,
    },
    operator_score: hall.overall_score,
    operator_comment: hall.auditor_verdict,
    operator_mistakes: mistakeStrings,
    recommendations: hall.next_steps || [],
    structured_summary: structuredSummary,
    evaluation,
    criteria_scores: evalCriteria,
    summary_source: summarySource,
    mistakes_source: summarySource,
    feedback_source: summarySource,
    ...(meta?.fallbackReason ? { fallback_reason: meta.fallbackReason, feedback_reason: meta.fallbackReason } : {}),
  };
}

/**
 * Программный Repair для зальных консультаций (5 правил):
 * 1) H-A: обнулить аудит, убрать оценку, очистить next_steps и ошибки.
 * 2) H-B: вычистить шаблонные ошибки («не выявлена потребность», «нет презентации», «требуется обучение» и т.д.),
 *    оценка null, максимум 1 next_step.
 * 3) role_confidence === "low": operator_score = null, статус «Требует проверки: роли не разделены»,
 *    предупреждение [Hall WARNING] role_confidence low.
 * 4) Цитата в критерии менеджера (K1–K8) принадлежит «Гостю» → через quoteRoleGuard пометить «требует проверки».
 * 5) H-D без даты/времени/мастера → понизить K6 до 6–7, пересчитать overall_score (целое),
 *    добавить вердикт «запись обозначена, но без фиксации слота» без карательного «бронь не оформлена».
 */
export function repairHallConsultationResult(
  result: AnalysisResult,
  transcript: string,
  options: HallRepairOptions = {}
): AnalysisResult {
  if (!result.hall_consultation) return result;

  const hall: HallConsultationData = {
    ...result.hall_consultation,
    summary: { ...result.hall_consultation.summary },
    criteria: normalizeHallCriteriaList(result.hall_consultation.criteria),
    mistakes: Array.isArray(result.hall_consultation.mistakes)
      ? result.hall_consultation.mistakes.map((m) => ({
          title: String(m?.title || '').trim(),
          quote: String(m?.quote || '').trim(),
          fix: String(m?.fix || '').trim(),
        })).filter((m) => m.title)
      : [],
    next_steps: Array.isArray(result.hall_consultation.next_steps)
      ? result.hall_consultation.next_steps.map((s) => String(s || '').trim()).filter(Boolean)
      : [],
  };

  const cleanTranscript = stripTechnicalHallLines(transcript || result.formatted_transcript || '');
  const existingFlags = new Set<string>(result.verification_flags || []);
  const existingCriteriaFlags = new Set<string>(result.verification_report?.criteria_flags || []);

  // Если есть паузы покрытия — очищаем случайные трактовки паузы как молчания менеджера,
  // не меняя класс H-A..H-D и не снижая оценку.
  if (options.coverage?.hasAnyPauses) {
    hall.short_summary = sanitizeHallCoverageMisinterpretations(hall.short_summary || '');
    hall.auditor_verdict = sanitizeHallCoverageMisinterpretations(hall.auditor_verdict || '');
    hall.mistakes = hall.mistakes.filter((m) => {
      const combined = `${m.title} ${m.quote} ${m.fix}`;
      return filterHallCoverageMisinterpretationMistakes([combined]).length > 0;
    });
  }

  // ПРАВИЛО 1: H-A — разговор не состоялся → полное обнуление аудита
  if (hall.hall_class === 'H-A') {
    const hadAudit =
      hall.overall_score !== null ||
      hall.criteria.some((c) => c.applicable || c.score !== null) ||
      hall.next_steps.length > 0 ||
      hall.mistakes.length > 0;
    if (hadAudit) {
      const msg = '[Hall Repair] H-A: обнулён аудит, оценка и next_steps (разговор не состоялся).';
      console.warn(msg);
      options.onLog?.('warning', msg);
    }
    hall.summary = {
      service_interest: 'не озвучено',
      consultation_outcome: 'не озвучено',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'не озвучено',
    };
    hall.short_summary = sanitizeHallSummaryText(hall.short_summary || '', 'H-A');
    hall.criteria = buildEmptyHallCriteria('Разговор не состоялся.');
    hall.overall_score = null;
    hall.mistakes = [];
    hall.next_steps = [];
    hall.auditor_verdict = 'Оценка не производится: разговор не состоялся.';
    hall.status_label = mapHallClassToStatusLabel('H-A', hall.role_confidence);
  }

  // ПРАВИЛО 2: H-B — фрагмент общения → вычищаем шаблонные ошибки, без оценки, макс 1 next_step
  if (hall.hall_class === 'H-B') {
    hall.mistakes = hall.mistakes.filter(
      (m) => !isHallHBBoilerplate(`${m.title} ${m.fix} ${m.quote}`)
    );
    hall.short_summary = sanitizeHallSummaryText(hall.short_summary || '', 'H-B') || hall.short_summary;
    hall.criteria = buildEmptyHallCriteria('Короткий фрагмент общения.');
    hall.overall_score = null;
    hall.next_steps = sanitizeHallRecommendations(
      hall.next_steps.filter((step) => !isHallHBBoilerplate(step)),
      'H-B',
      cleanTranscript
    );
    hall.auditor_verdict = 'Оценка не производится: состоялся короткий фрагмент общения.';
    hall.status_label = mapHallClassToStatusLabel('H-B', hall.role_confidence);
  }

  // ПРАВИЛА 4 и 5 применяются к оцениваемым классам H-C и H-D
  if (hall.hall_class === 'H-C' || hall.hall_class === 'H-D') {
    // Гарантируем максимум 3 ошибки и 1–3 очных next_steps без телефонных шаблонов
    hall.mistakes = hall.mistakes.slice(0, 3);
    hall.next_steps = sanitizeHallRecommendations(hall.next_steps, hall.hall_class, cleanTranscript);

    // ПРАВИЛО 4: Проверка цитат критериев менеджера (K1–K8) через quoteRoleGuard (пара Менеджер/Гость)
    const guardRes = verifyHallManagerCriteriaQuotes(hall.criteria, transcript || cleanTranscript);
    hall.criteria = guardRes.criteria;
    for (const cid of guardRes.flaggedCriteriaIds) {
      existingCriteriaFlags.add(cid);
      existingFlags.add(`criteria_quote_role:${cid}`);
    }

    // ПРАВИЛО 5: H-D без даты/времени/мастера → понизить K6 до 6–7, вердикт «запись обозначена, но без фиксации слота»
    if (hall.hall_class === 'H-D') {
      if (!/запись\s+оформлена/i.test(hall.summary.consultation_outcome || '')) {
        hall.summary.consultation_outcome = 'Запись оформлена в зале';
      }

      const combinedContext = [
        cleanTranscript,
        hall.summary.service_interest,
        hall.summary.consultation_outcome,
        hall.summary.personal_details,
        hall.summary.mentioned_services_prices,
        hall.short_summary,
      ].join(' ');

      const hasDateTime = HALL_SLOT_DATE_TIME_RE.test(combinedContext);
      const hasMaster =
        HALL_MASTER_FIX_RE.test(combinedContext) ||
        Boolean(
          options.allowedMasters?.some(
            (m) => m && combinedContext.toLowerCase().includes(m.toLowerCase())
          )
        );

      if (!hasDateTime && !hasMaster) {
        const k6Idx = hall.criteria.findIndex((c) => c.id === 'K6');
        if (k6Idx >= 0) {
          const prevK6 = hall.criteria[k6Idx];
          const loweredScore =
            typeof prevK6.score === 'number' && prevK6.score >= 6 && prevK6.score <= 7
              ? prevK6.score
              : 6;
          hall.criteria[k6Idx] = {
            ...prevK6,
            applicable: true,
            score: loweredScore,
            comment: prevK6.comment
              ? `${prevK6.comment.replace(/бронь\s+не\s+оформлена[.!]?/gi, '').trim()} (запись обозначена, но без фиксации слота)`.trim()
              : 'Запись обозначена, но без фиксации даты, времени или мастера.',
          };
        }
        // Убираем карательные формулировки вроде «бронь не оформлена» и добавляем мягкий вердикт
        hall.auditor_verdict = (hall.auditor_verdict || '')
          .replace(/бронь\s+не\s+оформлена[.!]?/gi, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        if (!/запись\s+обозначена,\s+но\s+без\s+фиксации\s+слота/i.test(hall.auditor_verdict)) {
          hall.auditor_verdict = hall.auditor_verdict
            ? `${hall.auditor_verdict.replace(/[.!?]*$/, '')}. Запись обозначена, но без фиксации слота.`
            : 'Запись обозначена, но без фиксации слота.';
        }
      }
    }

    // Пересчёт итогового балла (среднее применимых критериев, округлённое до целого)
    hall.overall_score = computeRoundedHallOverallScore(hall.criteria);
    hall.status_label = mapHallClassToStatusLabel(hall.hall_class, hall.role_confidence);
  }

  // ПРАВИЛО 3: role_confidence === "low" → оценка не выставляется, статус «Требует проверки: роли не разделены», лог warning
  if (hall.role_confidence === 'low') {
    const warnMsg =
      '[Hall WARNING] role_confidence low — роли Менеджер/Гость не разделены, оценка не выставляется';
    console.warn(warnMsg);
    options.onLog?.('warning', warnMsg);
    hall.overall_score = null;
    hall.status_label = 'Требует проверки: роли не разделены';
    existingFlags.add('role_confidence_low');
    if (!/роли\s+не\s+разделены/i.test(hall.auditor_verdict || '')) {
      hall.auditor_verdict = `Требует проверки: роли не разделены — оценка менеджеру не выставляется.${
        hall.auditor_verdict ? ` ${hall.auditor_verdict}` : ''
      }`.trim();
    }
  }

  const rebuilt = buildHallAnalysisResultFromData(hall, transcript || result.formatted_transcript || '', {
    summarySource: result.summary_source,
    fallbackReason: result.fallback_reason,
  });

  const finalFlags = Array.from(existingFlags);
  const finalCriteriaFlags = Array.from(existingCriteriaFlags);

  return {
    ...rebuilt,
    ...(finalFlags.length > 0 ? { verification_flags: finalFlags } : {}),
    ...(result.verification_report || finalCriteriaFlags.length > 0
      ? {
          verification_report: {
            summary_verdict:
              finalFlags.length > 0 || finalCriteriaFlags.length > 0
                ? 'есть противоречия'
                : result.verification_report?.summary_verdict || 'ок',
            fields: result.verification_report?.fields || [],
            flags: finalFlags,
            criteria_flags: finalCriteriaFlags,
            criteria_items: result.verification_report?.criteria_items || [],
            hallucinated_quotes_caught: result.verification_report?.hallucinated_quotes_caught || 0,
            verified_at: result.verification_report?.verified_at || new Date().toISOString(),
          },
        }
      : {}),
  };
}

/**
 * Парсит JSON-ответ модели для зальной консультации и применяет Repair.
 */
export function parseHallConsultationJson(
  rawContent: string,
  transcript: string,
  options: HallRepairOptions = {}
): AnalysisResult {
  const cleanedRaw = String(rawContent || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  const firstBrace = cleanedRaw.indexOf('{');
  const lastBrace = cleanedRaw.lastIndexOf('}');
  const jsonSlice =
    firstBrace >= 0 && lastBrace > firstBrace
      ? cleanedRaw.slice(firstBrace, lastBrace + 1)
      : cleanedRaw;

  let parsed: any;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch (e1: any) {
    // Мягкая авто-починка типовых синтаксических дефектов (хвостовые запятые)
    const softFixed = jsonSlice
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/:\s*(\d+),(\d+)/g, ': $1.$2');
    try {
      parsed = JSON.parse(softFixed);
    } catch (e2: any) {
      const msg = e1?.message || e2?.message || 'Invalid JSON';
      const posMatch = msg.match(/position\s+(\d+)/i);
      const pos = posMatch ? parseInt(posMatch[1], 10) : undefined;
      const err: any = new Error(`Hall JSON parse error: ${msg}`);
      err.isJsonFormatError = true;
      err.jsonErrorMessage = msg;
      err.jsonErrorPos = pos;
      err.jsonErrorSnippet =
        typeof pos === 'number'
          ? jsonSlice.slice(Math.max(0, pos - 200), Math.min(jsonSlice.length, pos + 200))
          : jsonSlice.slice(0, 400);
      throw err;
    }
  }

  const hallClass = normalizeHallClass(parsed?.hall_class);
  const roleConfidence = normalizeRoleConfidence(parsed?.role_confidence);
  const managerName =
    (typeof parsed?.manager_name === 'string' && parsed.manager_name.trim()) ||
    options.managerName ||
    'не указано';

  const rawSummary = parsed?.summary && typeof parsed.summary === 'object' ? parsed.summary : {};
  const summary: HallConsultationSummaryParams = {
    service_interest: String(rawSummary.service_interest || '').trim() || 'не озвучено',
    consultation_outcome: String(rawSummary.consultation_outcome || '').trim() || 'не озвучено',
    objections: String(rawSummary.objections || '').trim() || 'не озвучено',
    personal_details: String(rawSummary.personal_details || '').trim() || 'не озвучено',
    manager_promises:
      typeof rawSummary.manager_promises === 'string' ? rawSummary.manager_promises.trim() : '',
    mentioned_services_prices:
      String(rawSummary.mentioned_services_prices || '').trim() || 'не озвучено',
    offered_upsells: String(rawSummary.offered_upsells || '').trim() || 'не озвучено',
    guest_mood: String(rawSummary.guest_mood || '').trim() || 'не озвучено',
  };

  const criteria = normalizeHallCriteriaList(parsed?.criteria);
  const overallScore =
    typeof parsed?.overall_score === 'number' && Number.isFinite(parsed.overall_score)
      ? Math.max(1, Math.min(10, Math.round(parsed.overall_score)))
      : computeRoundedHallOverallScore(criteria);

  const mistakes: HallConsultationMistake[] = Array.isArray(parsed?.mistakes)
    ? parsed.mistakes
        .filter((m: any) => m && typeof m === 'object' && String(m.title || '').trim())
        .map((m: any) => ({
          title: String(m.title || '').trim(),
          quote: String(m.quote || '').trim(),
          fix: String(m.fix || '').trim(),
        }))
    : [];

  const nextSteps: string[] = Array.isArray(parsed?.next_steps)
    ? parsed.next_steps.map((s: any) => String(s || '').trim()).filter(Boolean)
    : [];

  const hallData: HallConsultationData = {
    hall_class: hallClass,
    role_confidence: roleConfidence,
    manager_name: managerName,
    status_label: mapHallClassToStatusLabel(hallClass, roleConfidence),
    summary,
    short_summary: String(parsed?.short_summary || '').trim(),
    criteria,
    overall_score: overallScore,
    auditor_verdict: String(parsed?.auditor_verdict || '').trim(),
    mistakes,
    next_steps: nextSteps,
  };

  const initialResult = buildHallAnalysisResultFromData(hallData, transcript, {
    summarySource: 'model',
  });

  return repairHallConsultationResult(initialResult, transcript, options);
}

// ============================================================================
// ЛОКАЛЬНЫЙ РЕЗЕРВНЫЙ АНАЛИЗАТОР ЗАЛЬНОЙ КОНСУЛЬТАЦИИ (без GigaChat API)
// ============================================================================

const HALL_BOOKING_CONFIRM_RE =
  /(?:записал[аи]?|записывайте|записываю|запишу\s+вас|забронировал[аи]?|жду\s+вас|жд[её]м\s+вас|в\s+журнал|в\s+crm|давайте\s+на\s+\d)/iu;

const HALL_SERVICE_TOPIC_RE =
  /(?:стрижк|окраш|маникюр|педикюр|бров|ресниц|укладк|уход|массаж|косметолог|эпиляц|депиляц|шугаринг|ботокс|кератин|тонирован|мелирован|прайс|стоимост|сколько\s+стоит|цен[аыу]|рубл|запис)/iu;

const HALL_OBJECTION_RE =
  /(?:дорого|дороговато|подумаю|надо\s+подумать|нет\s+времени|сомневаюсь|боюсь|дорого\s+у\s+вас|дешевле)/iu;

const HALL_UPSELL_RE =
  /(?:уход|восстановлен|маск[ау]|покрыти|дизайн|снятие|косметик|домашн|сертификат|дополнительно|ещ[её]\s+можем)/iu;

export function getHallClassMinWords(): number {
  const raw =
    typeof process !== 'undefined' && process.env
      ? parseInt(process.env.HALL_CLASS_MIN_WORDS || '', 10)
      : NaN;
  return Number.isFinite(raw) && raw >= 1 ? raw : 20;
}

/**
 * Локальный детерминированный анализ зальной консультации (при отсутствии/недоступности GigaChat),
 * строго соблюдающий классы H-A > H-D > H-C > H-B, Repair и Hall Verifier.
 */
export function generateLocalHallFallbackAnalysis(
  transcript: string,
  _model?: GigaChatModel,
  _callDurationSeconds?: number,
  _customSalonName?: string,
  fallbackReason?: string,
  _callTimestamp?: string,
  allowedMasters?: string[],
  hallContext?: {
    isHall?: boolean;
    coverage?: HallAudioCoverageReport;
    managerName?: string;
    roleSource?: 'channels' | 'diarization' | 'device' | 'mixed';
  }
): AnalysisResult {
  const cleanText = stripTechnicalHallLines(transcript || '');
  const roleMap = extractRoleUtterances(transcript || '');
  const minClassWords = getHallClassMinWords();

  const spokenTextWithoutLabels = cleanText
    .replace(/^(?:менеджер|гость|клиент|администратор|оператор)\s*:\s*/gim, '')
    .replace(/\[(?:тишина|шум|музыка|нрзб|пауза)\]/giu, ' ');
  const spokenWords = spokenTextWithoutLabels
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 1);

  const lines = cleanText.split('\n').filter(Boolean);
  const hasManagerLines = roleMap.manager.length > 0;
  const hasGuestLines = roleMap.client.length > 0;
  const hasBookingConfirmation = HALL_BOOKING_CONFIRM_RE.test(spokenTextWithoutLabels);
  const hasServiceTopic = HALL_SERVICE_TOPIC_RE.test(spokenTextWithoutLabels);
  const substantiveLines = lines.filter((l) => {
    const body = l.replace(/^(?:менеджер|гость|клиент|администратор|оператор)\s*:\s*/i, '').trim();
    return body.split(/\s+/).filter(Boolean).length >= 2;
  });

  // Приоритет классификации: H-A > H-D > H-C > H-B
  let hallClass: HallConsultationClass;
  if (
    spokenWords.length < minClassWords &&
    !(hasBookingConfirmation && hasManagerLines && hasGuestLines && spokenWords.length >= Math.min(12, minClassWords))
  ) {
    hallClass = 'H-A';
  } else if (!hasManagerLines && spokenWords.length < 35) {
    hallClass = 'H-A';
  } else if (hasBookingConfirmation && hasManagerLines) {
    hallClass = 'H-D';
  } else if (substantiveLines.length >= 4 && hasServiceTopic && hasManagerLines) {
    hallClass = 'H-C';
  } else {
    hallClass = 'H-B';
  }

  const managerName = hallContext?.managerName || 'не указано';
  const roleConfidence: HallRoleConfidence =
    hallContext?.roleSource === 'channels' || hallContext?.roleSource === 'device'
      ? 'high'
      : roleMap.hasRoleLabels
      ? 'medium'
      : 'high';

  const firstManagerQuote = roleMap.manager[0] || '';
  const lastManagerQuote = roleMap.manager[roleMap.manager.length - 1] || firstManagerQuote;

  const priceMatches = spokenTextWithoutLabels.match(/\d[\d\s]{1,6}\s*(?:руб(?:л[а-яё]*)?|₽|тыс)/giu) || [];
  const hasObjection = HALL_OBJECTION_RE.test(spokenTextWithoutLabels);
  const hasUpsell = HALL_UPSELL_RE.test(roleMap.manager.join(' '));

  let criteria: HallConsultationCriterion[];
  let summary: HallConsultationSummaryParams;
  let shortSummary: string;
  let auditorVerdict: string;
  let nextSteps: string[];

  if (hallClass === 'H-A') {
    criteria = buildEmptyHallCriteria('Разговор не состоялся.');
    summary = {
      service_interest: 'не озвучено',
      consultation_outcome: 'не озвучено',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'не озвучено',
    };
    shortSummary =
      'На записи недостаточно распознанной речи для выделения диалога с менеджером. Консультация в зале не состоялась.';
    auditorVerdict = 'Оценка не производится: разговор не состоялся.';
    nextSteps = [];
  } else if (hallClass === 'H-B') {
    criteria = buildEmptyHallCriteria('Короткий фрагмент общения.');
    summary = {
      service_interest: hasServiceTopic ? 'Краткое упоминание услуги в зале' : 'не озвучено',
      consultation_outcome: /потом|звонят|позже|отойду/i.test(spokenTextWithoutLabels)
        ? 'Обрыв общения'
        : 'Гость получил консультацию без записи',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: priceMatches.length > 0 ? priceMatches.join(', ') : 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'нейтрально — короткий сервисный контакт в зале',
    };
    shortSummary =
      'Зафиксирован короткий фрагмент общения в зале без развёрнутой консультации. Менеджер кратко ответил на обращение гостя.';
    auditorVerdict = 'Оценка не производится: состоялся короткий фрагмент общения.';
    nextSteps = [];
  } else {
    const bookingQuote =
      roleMap.manager.find((u) => HALL_BOOKING_CONFIRM_RE.test(u)) || lastManagerQuote;
    const priceQuote =
      roleMap.manager.find((u) => /\d/.test(u) || HALL_SERVICE_TOPIC_RE.test(u)) || firstManagerQuote;
    const upsellQuote = roleMap.manager.find((u) => HALL_UPSELL_RE.test(u)) || '';
    const objectionReply = hasObjection ? roleMap.manager[Math.min(1, roleMap.manager.length - 1)] || '' : '';

    criteria = [
      {
        id: 'K1',
        name: HALL_CRITERIA_NAME_BY_ID.K1,
        applicable: Boolean(firstManagerQuote),
        score: firstManagerQuote ? 8 : null,
        quote: firstManagerQuote,
        comment: firstManagerQuote ? 'Менеджер включился в диалог с гостем.' : 'Не применимо.',
      },
      {
        id: 'K2',
        name: HALL_CRITERIA_NAME_BY_ID.K2,
        applicable: true,
        score: 7,
        quote: firstManagerQuote,
        comment: 'Потребность гостя зафиксирована в ходе диалога.',
      },
      {
        id: 'K3',
        name: HALL_CRITERIA_NAME_BY_ID.K3,
        applicable: Boolean(priceQuote),
        score: priceMatches.length > 0 ? 8 : 7,
        quote: priceQuote,
        comment: 'Менеджер сориентировал гостя по услугам салона.',
      },
      {
        id: 'K4',
        name: HALL_CRITERIA_NAME_BY_ID.K4,
        applicable: hasObjection,
        score: hasObjection ? 7 : null,
        quote: objectionReply,
        comment: hasObjection ? 'Зафиксирована работа с сомнением гостя.' : 'Возражений со стороны гостя не было.',
      },
      {
        id: 'K5',
        name: HALL_CRITERIA_NAME_BY_ID.K5,
        applicable: true,
        score: hasUpsell ? 8 : 6,
        quote: upsellQuote || priceQuote,
        comment: hasUpsell ? 'Предложены дополнительные услуги или уход.' : 'Дополнительные услуги не предложены.',
      },
      {
        id: 'K6',
        name: HALL_CRITERIA_NAME_BY_ID.K6,
        applicable: true,
        score: hallClass === 'H-D' ? 9 : 7,
        quote: bookingQuote,
        comment:
          hallClass === 'H-D'
            ? 'Запись оформлена в зале.'
            : 'Оформление записи не завершено в ходе текущего диалога.',
      },
      {
        id: 'K7',
        name: HALL_CRITERIA_NAME_BY_ID.K7,
        applicable: Boolean(lastManagerQuote),
        score: 8,
        quote: lastManagerQuote,
        comment: 'Корректный и вежливый тон общения.',
      },
      {
        id: 'K8',
        name: HALL_CRITERIA_NAME_BY_ID.K8,
        applicable: Boolean(lastManagerQuote),
        score: 8,
        quote: lastManagerQuote,
        comment: 'Диалог завершён корректно.',
      },
    ];

    summary = {
      service_interest: hasServiceTopic ? 'Консультация по услугам салона' : 'не озвучено',
      consultation_outcome:
        hallClass === 'H-D'
          ? 'Запись оформлена в зале'
          : hasObjection
          ? 'Запись не оформлена, гость взял паузу'
          : 'Гость получил консультацию без записи',
      objections: hasObjection ? 'Высказаны сомнения по условиям/цене' : 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: /перезвон/i.test(roleMap.manager.join(' '))
        ? 'Связаться с гостем повторно'
        : '',
      mentioned_services_prices: priceMatches.length > 0 ? priceMatches.join(', ') : 'не озвучено',
      offered_upsells: hasUpsell ? 'Предложены сопутствующие услуги/уход' : 'не озвучено',
      guest_mood: hasObjection
        ? 'сомневается — уточняет условия'
        : hallClass === 'H-D'
        ? 'доволен — запись согласована'
        : 'нейтрально — получил информацию по услугам',
    };
    shortSummary =
      hallClass === 'H-D'
        ? 'В зале состоялась консультация, по итогам которой гость подтвердил запись на визит. Менеджер сориентировал по условиям и зафиксировал договорённость.'
        : 'В зале состоялась консультация по услугам салона. Менеджер ответил на вопросы гостя, запись на месте не оформлена.';
    auditorVerdict =
      hallClass === 'H-D'
        ? 'Консультация завершилась оформлением записи в зале. Локальный резервный разбор выполнен по стенограмме.'
        : 'Проведена базовая консультация в зале без фиксации записи. Локальный резервный разбор выполнен по стенограмме.';
    nextSteps =
      hallClass === 'H-D'
        ? ['Зафиксировать договорённость о визите в CRM и подготовить рабочее место мастера.']
        : ['Зафиксировать интерес гостя в CRM и при следующем обращении назначить встречу.'];
  }

  const hallData: HallConsultationData = {
    hall_class: hallClass,
    role_confidence: roleConfidence,
    manager_name: managerName,
    status_label: mapHallClassToStatusLabel(hallClass, roleConfidence),
    summary,
    short_summary: shortSummary,
    criteria,
    overall_score: computeRoundedHallOverallScore(criteria),
    auditor_verdict: auditorVerdict,
    mistakes: [],
    next_steps: nextSteps,
  };

  const baseResult = buildHallAnalysisResultFromData(hallData, transcript, {
    summarySource: 'template',
    fallbackReason: fallbackReason || 'GigaChat не настроен (локальный резерв зального анализа)',
  });

  const repaired = repairHallConsultationResult(baseResult, transcript, {
    managerName,
    roleSource: hallContext?.roleSource,
    coverage: hallContext?.coverage,
    allowedMasters,
  });

  return verifyHallConsultation(transcript, repaired, { allowedMasters });
}

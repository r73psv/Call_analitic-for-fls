/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchMasterToYclientsList,
  findYclientsMasterInTranscript,
  enforceYclientsMastersOnAnalysisResult,
} from '../masterMatcher.js';
import {
  getSystemPrompt,
  injectDynamicMastersIntoPrompt,
  parseGigaChatJson,
  buildUserPrompt,
} from '../gigachat.js';
import type { AnalysisResult } from '../../types.js';

const YCLIENTS_MASTERS = [
  'Татьяна Валиулова',
  'Екатерина Кожевникова',
  'Арина Егорова',
  'Кристина',
  'Мария Соколова',
  'Светлана Морозова',
];

describe('masterMatcher — строго только мастера из YClients с фонетическим приведением и без фантазий', () => {
  it('приводит падежи, порядок слов и уменьшительные формы к точному имени из YClients', () => {
    assert.equal(matchMasterToYclientsList('Кристине', YCLIENTS_MASTERS), 'Кристина');
    assert.equal(matchMasterToYclientsList('к мастеру Кристине', YCLIENTS_MASTERS), 'Кристина');
    assert.equal(matchMasterToYclientsList('Кожевниковой Екатерине', YCLIENTS_MASTERS), 'Екатерина Кожевникова');
    assert.equal(matchMasterToYclientsList('у Кати', YCLIENTS_MASTERS), 'Екатерина Кожевникова');
    assert.equal(matchMasterToYclientsList('Марие', YCLIENTS_MASTERS), 'Мария Соколова');
    assert.equal(matchMasterToYclientsList('Свете', YCLIENTS_MASTERS), 'Светлана Морозова');
  });

  it('приводит созвучные и искажённые распознаванием речи (ASR) имена к точному имени из YClients', () => {
    assert.equal(matchMasterToYclientsList('уволюовой Татьяны', YCLIENTS_MASTERS), 'Татьяна Валиулова');
    assert.equal(matchMasterToYclientsList('Арене', YCLIENTS_MASTERS), 'Арина Егорова');
    assert.equal(matchMasterToYclientsList('Христино', YCLIENTS_MASTERS), 'Кристина');
    assert.equal(matchMasterToYclientsList('Екатирине Кажевниковой', YCLIENTS_MASTERS), 'Екатерина Кожевникова');
    assert.equal(matchMasterToYclientsList('Свиталане Маразовой', YCLIENTS_MASTERS), 'Светлана Морозова');
  });

  it('строго отклоняет имена вне списка YClients, фантазии и ложные совпадения (возвращает null)', () => {
    assert.equal(matchMasterToYclientsList('Ольга Петрова', YCLIENTS_MASTERS), null);
    assert.equal(matchMasterToYclientsList('Дмитрий', YCLIENTS_MASTERS), null);
    assert.equal(matchMasterToYclientsList('Инна', ['Анна']), null);
    assert.equal(matchMasterToYclientsList('Олег', ['Ольга']), null);
    assert.equal(matchMasterToYclientsList('Татьяна Иванова', YCLIENTS_MASTERS), null);
    assert.equal(matchMasterToYclientsList('Студио', YCLIENTS_MASTERS), null);
    assert.equal(matchMasterToYclientsList('не озвучено', YCLIENTS_MASTERS), null);
  });

  it('при пустом списке YClients всегда возвращает null (никаких резервных имён и фантазий)', () => {
    assert.equal(matchMasterToYclientsList('Кристина', []), null);
    assert.equal(matchMasterToYclientsList('Татьяна Валиулова', []), null);
    assert.equal(
      findYclientsMasterInTranscript('Менеджер: Записала вас к Кристине на завтра в 12:00.', []),
      null
    );
  });

  it('не угадывает наугад, если в YClients два мастера с одинаковым именем, а фамилия не названа', () => {
    const ambiguousList = ['Елена Валиулова', 'Елена Смирнова'];
    assert.equal(matchMasterToYclientsList('Елене', ambiguousList), null);
    assert.equal(matchMasterToYclientsList('Елене Смирновой', ambiguousList), 'Елена Смирнова');
    assert.equal(matchMasterToYclientsList('Елене Валиуловой', ambiguousList), 'Елена Валиулова');
  });

  it('находит и нормализует мастера из стенограммы строго по списку YClients', () => {
    const tr =
      'Менеджер: Добрый день, салон LIQ28.\n' +
      'Клиент: Хочу записаться к уволюовой Татьяны на педикюр завтра в 14:00.\n' +
      'Менеджер: Записала вас на завтра в 14:00.';
    assert.equal(findYclientsMasterInTranscript(tr, YCLIENTS_MASTERS), 'Татьяна Валиулова');

    const trUnknown =
      'Менеджер: Добрый день, салон LIQ28.\n' +
      'Клиент: Хочу записаться к мастеру Оксане Воробьёвой.\n' +
      'Менеджер: Хорошо.';
    assert.equal(findYclientsMasterInTranscript(trUnknown, YCLIENTS_MASTERS), null);
  });

  it('enforceYclientsMastersOnAnalysisResult очищает вымышленных мастеров и нормализует созвучных во всех полях AnalysisResult', () => {
    const baseResult: AnalysisResult = {
      is_conversation: true,
      transcript_summary:
        'Суть обращения: услуга — педикюр, дата — завтра, время — 14:00, мастер — Ольга Выдуманная. ' +
        'Пересказ диалога: Клиент записалась на педикюр завтра в 14:00. Вывод: Запись состоялась.',
      booking_status: 'согласие',
      structured_summary: {
        call_purpose: 'Запись на педикюр',
        requested_service: 'педикюр',
        offered_master: 'Ольга Выдуманная',
        offered_price: 'не озвучено',
        offered_date_time: 'завтра 14:00',
        booking_status_text: 'Запись состоялась',
        unbooked_reason: 'не применимо',
        manager_next_steps: ['Отметить запись'],
      },
      key_facts: {
        is_dispute: false,
        dispute_reason: null,
        tone_client: 'позитивный',
        tone_manager: 'позитивный',
        call_outcome: 'запись',
        client_issue: 'Запись на педикюр',
        service: 'педикюр',
        master: 'Ольга Выдуманная',
        offered_master: 'Ольга Выдуманная',
        structured_summary: {
          call_purpose: 'Запись на педикюр',
          requested_service: 'педикюр',
          offered_master: 'Ольга Выдуманная',
          offered_price: 'не озвучено',
          offered_date_time: 'завтра 14:00',
          booking_status_text: 'Запись состоялась',
          unbooked_reason: 'не применимо',
          manager_next_steps: ['Отметить запись'],
        },
      },
      operator_score: 9,
      operator_comment: 'Хорошо.',
      recommendations: [],
    };

    const cleaned = enforceYclientsMastersOnAnalysisResult(
      baseResult,
      YCLIENTS_MASTERS,
      'Менеджер: Записала вас на педикюр завтра в 14:00.\nКлиент: Спасибо.'
    );
    assert.equal(cleaned.key_facts.master, null);
    assert.equal(cleaned.key_facts.offered_master, 'не озвучено');
    assert.equal(cleaned.structured_summary?.offered_master, 'не озвучено');
    assert.match(cleaned.transcript_summary, /мастер — не озвучено\./);

    // Проверка приведения созвучного искажённого имени к точному имени из YClients
    const distortedResult: AnalysisResult = {
      ...baseResult,
      transcript_summary:
        'Суть обращения: услуга — педикюр, дата — завтра, время — 14:00, мастер — уволюовой Татьяны. ' +
        'Пересказ диалога: Клиент записалась к уволюовой Татьяны на педикюр завтра в 14:00.',
      structured_summary: {
        ...baseResult.structured_summary!,
        offered_master: 'уволюовой Татьяны',
      },
      key_facts: {
        ...baseResult.key_facts,
        master: 'уволюовой Татьяны',
        offered_master: 'уволюовой Татьяны',
        structured_summary: {
          ...baseResult.structured_summary!,
          offered_master: 'уволюовой Татьяны',
        },
      },
    };
    const normalized = enforceYclientsMastersOnAnalysisResult(
      distortedResult,
      YCLIENTS_MASTERS,
      'Менеджер: Записала вас к уволюовой Татьяны на педикюр завтра в 14:00.'
    );
    assert.equal(normalized.key_facts.master, 'Татьяна Валиулова');
    assert.equal(normalized.key_facts.offered_master, 'Татьяна Валиулова');
    assert.equal(normalized.structured_summary?.offered_master, 'Татьяна Валиулова');
    assert.match(normalized.transcript_summary, /мастер — Татьяна Валиулова\./);
    assert.equal(normalized.transcript_summary.includes('уволюовой Татьяны'), false);
  });

  it('parseGigaChatJson со списком YClients отсекает придуманного моделью мастера и нормализует созвучного', () => {
    const transcript =
      'Менеджер: Добрый день, салон LIQ28. Запишу вас на маникюр завтра в 15:00 к Христино.\n' +
      'Клиент: Отлично, буду!';
    const modelJson = JSON.stringify({
      is_conversation: true,
      formatted_transcript: transcript,
      facts: {
        client_name: { value: 'не озвучено', quote: null },
        desired_service: { value: 'маникюр', quote: 'на маникюр' },
        master: { value: 'Христино', quote: 'к Христино', note: '' },
        prices_mentioned: [],
        date_time_offered: { value: 'завтра 15:00', quote: 'завтра в 15:00' },
        booking_markers: [{ value: 'Отлично, буду!', quote: 'Отлично, буду!' }],
        greeting_check: { greeted: true, addressed_client_by_name: false, named_salon: true, named_self: false, quote: 'Добрый день, салон LIQ28.' },
      },
      booking_status: 'Запись состоялась',
      summary: {
        goal: 'Запись на маникюр',
        service: 'маникюр',
        master: 'Христино',
        price: 'не озвучено',
        date_time: 'завтра 15:00',
        booking_done: 'Запись состоялась',
        reason_if_not: 'не применимо',
        manager_next_steps: ['Подтвердить запись'],
        short_summary: 'Суть обращения: услуга — маникюр, дата — завтра, время — 15:00, мастер — Христино. Пересказ диалога: Клиент записалась на маникюр к Христино. Вывод: Запись состоялась.',
        quotes_support: ['Отлично, буду!'],
      },
      audit: { criteria: [], overall_score: 9, mistakes: [] },
      recommendations: [],
    });

    const parsedWithYclients = parseGigaChatJson(modelJson, 'LIQ28', transcript, undefined, YCLIENTS_MASTERS);
    assert.equal(parsedWithYclients.key_facts.master, 'Кристина');
    assert.equal(parsedWithYclients.structured_summary?.offered_master, 'Кристина');
    assert.match(parsedWithYclients.transcript_summary, /мастер — Кристина\./);

    // Если список YClients пуст — модель не должна протащить ни одного имени мастера
    const parsedWithEmptyYclients = parseGigaChatJson(modelJson, 'LIQ28', transcript, undefined, []);
    assert.equal(parsedWithEmptyYclients.key_facts.master, null);
    assert.equal(parsedWithEmptyYclients.structured_summary?.offered_master, 'не озвучено');
  });

  it('системный и пользовательский промпты запрещают брать мастеров вне списка YClients и не подставляют зашитых имён при пустом списке', () => {
    const promptEmpty = getSystemPrompt('LIQ28', []);
    assert.equal(promptEmpty.includes('Дарья Прибыткова'), false);
    assert.equal(promptEmpty.includes('Татьяна Валиулова'), false);
    assert.equal(promptEmpty.includes('Арина Егорова'), false);
    assert.equal(promptEmpty.includes('Лазарчик'), false);
    assert.match(promptEmpty, /список мастеров из YClients пуст/i);
    assert.match(promptEmpty, /КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО/i);

    const customWithStaleMasters =
      'Ты аудитор.\n\n[СПИСОК МАСТЕРОВ]\nАктуальный список мастеров салона: Дарья Прибыткова, Арина Егорова.\nКонец.';
    const strippedCustom = injectDynamicMastersIntoPrompt(customWithStaleMasters, [], 'empty');
    assert.equal(strippedCustom.includes('Дарья Прибыткова'), false);
    assert.equal(strippedCustom.includes('Арина Егорова'), false);
    assert.match(strippedCustom, /список мастеров из YClients пуст/i);

    const userPrompt = buildUserPrompt('Менеджер: Добрый день.');
    assert.match(userPrompt, /имена мастеров в примерах вымышлены — копировать их ЗАПРЕЩЕНО/i);
  });
});

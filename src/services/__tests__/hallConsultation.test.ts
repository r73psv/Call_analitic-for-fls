import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSystemPrompt,
  buildUserPrompt,
  getHallConsultationSystemPrompt,
  parseHallConsultationJson,
  repairHallConsultationResult,
  generateLocalHallFallbackAnalysis,
  verifyHallConsultation,
  verifyHallManagerCriteriaQuotes,
  HALL_CRITERIA_DEFINITIONS,
} from '../gigachat.js';
import { extractRoleUtterances } from '../quoteRoleGuard.js';

test('Telephone prompt with 17 examples remains completely untouched and isolated from hall prompt', () => {
  const phonePrompt = getSystemPrompt('Test Salon', ['Анна']);
  const phoneUserPrompt = buildUserPrompt('Менеджер: Добрый день!\nКлиент: Здравствуйте!', 25);
  assert.ok(phoneUserPrompt.includes('ПРИМЕР 17'), 'Phone prompt must retain Example 17');
  assert.ok(!phonePrompt.includes('ПРИМЕР З1'), 'Phone system prompt must NOT contain hall examples');
  assert.ok(!phonePrompt.includes('H-A > H-D > H-C > H-B'), 'Phone system prompt must NOT contain hall classes');
});

test('Hall system prompt contains source peculiarities, classes H-A..H-D, K1..K8, 8 summary params, technical markers, battery pauses, and examples З1-З6', () => {
  const hallPrompt = getHallConsultationSystemPrompt({
    salonName: 'Fashion Look Studio',
    mastersList: ['Виктория', 'Елена'],
    managerName: 'Анна',
    roleSource: 'channels',
    callTimestamp: '2026-12-09 14:00',
  });

  assert.ok(hallPrompt.includes('петличным микрофоном менеджера в торговом зале'));
  assert.ok(hallPrompt.includes('H-A > H-D > H-C > H-B'));
  assert.ok(hallPrompt.includes('сегмент N не расшифрован'));
  assert.ok(hallPrompt.includes('паузы покрытия'));
  assert.ok(hallPrompt.includes('service_interest'));
  assert.ok(hallPrompt.includes('consultation_outcome'));
  assert.ok(hallPrompt.includes('personal_details'));
  assert.ok(hallPrompt.includes('manager_promises'));
  assert.ok(hallPrompt.includes('mentioned_services_prices'));
  assert.ok(hallPrompt.includes('offered_upsells'));
  assert.ok(hallPrompt.includes('guest_mood'));
  for (const def of HALL_CRITERIA_DEFINITIONS) {
    assert.ok(hallPrompt.includes(def.id), `Hall prompt must include criterion ${def.id}`);
    assert.ok(hallPrompt.includes(def.name), `Hall prompt must include criterion name ${def.name}`);
  }
  for (const ex of ['ПРИМЕР З1', 'ПРИМЕР З2', 'ПРИМЕР З3', 'ПРИМЕР З4', 'ПРИМЕР З5', 'ПРИМЕР З6']) {
    assert.ok(hallPrompt.includes(ex), `Hall prompt must include ${ex}`);
  }
  assert.ok(hallPrompt.includes('Виктория'));
  assert.ok(hallPrompt.includes('manager_name: Анна'));
});

test('Hall Repair rule 1 (H-A): zeroes out score, applicable criteria, mistakes, and next_steps when model returns them', () => {
  const transcript = '[00:00:02] Менеджер: Угу...\n[00:00:09] Гость: ...да.';
  const rawModelJson = JSON.stringify({
    hall_class: 'H-A',
    role_confidence: 'high',
    manager_name: 'Анна',
    summary: {
      service_interest: 'Стрижка',
      consultation_outcome: 'Не состоялся',
      objections: 'нет',
      personal_details: 'нет',
      manager_promises: '',
      mentioned_services_prices: 'нет',
      offered_upsells: 'нет',
      guest_mood: 'нейтрально',
    },
    short_summary: 'Разговор не состоялся.',
    criteria: [
      { id: 'K1', applicable: true, score: 5, quote: 'Угу...', comment: 'Плохо встретила' },
    ],
    overall_score: 5,
    auditor_verdict: 'Менеджер плохо поработал.',
    mistakes: [{ title: 'Не поздоровалась', quote: 'Угу...', fix: 'Поздороваться' }],
    next_steps: ['Перезвонить клиенту'],
  });

  const parsed = parseHallConsultationJson(rawModelJson, transcript);
  assert.equal(parsed.hall_class, 'H-A');
  assert.equal(parsed.operator_score, null);
  assert.equal(parsed.hall_consultation?.overall_score, null);
  assert.equal(parsed.hall_consultation?.criteria.filter((c) => c.applicable).length, 0);
  assert.deepEqual(parsed.hall_consultation?.next_steps, []);
  assert.deepEqual(parsed.hall_consultation?.mistakes, []);
  assert.equal(parsed.hall_status_label, 'Не состоялся');
  assert.match(parsed.operator_comment, /оценка не производится: разговор не состоялся/i);
});

test('Hall Repair rule 2 (H-B): strips boilerplate mistakes, keeps score null, and clamps next_steps to max 1', () => {
  const transcript =
    '[00:00:01] Гость: Подскажите, я на три часа записана, мастер скоро?\n' +
    '[00:00:06] Менеджер: Да, пять минут, присаживайтесь.\n' +
    '[00:00:10] Гость: Спасибо.';
  const rawModelJson = JSON.stringify({
    hall_class: 'H-B',
    role_confidence: 'high',
    manager_name: 'Ольга',
    summary: {
      service_interest: 'не озвучено',
      consultation_outcome: 'Гость получил консультацию без записи',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'нейтрально',
    },
    short_summary: 'Короткий вопрос про ожидание мастера.',
    criteria: [
      { id: 'K1', applicable: true, score: 6, quote: 'Да, пять минут', comment: 'Кратко' },
    ],
    overall_score: 6,
    auditor_verdict: 'Менеджер не провёл презентацию, требуется обучение.',
    mistakes: [
      { title: 'Не выявлена потребность гостя', quote: 'Да, пять минут', fix: 'Уточнить цель' },
      { title: 'Нет презентации услуг', quote: '', fix: 'Провести презентацию' },
      { title: 'Нет приглашения к записи', quote: '', fix: 'Пригласить на запись' },
      { title: 'Требуется обучение менеджера', quote: '', fix: 'Пройти тренинг' },
    ],
    next_steps: [
      'Проконтролировать приём мастера через 5 минут.',
      'Второй лишний шаг.',
      'Третий лишний шаг.',
    ],
  });

  const parsed = parseHallConsultationJson(rawModelJson, transcript);
  assert.equal(parsed.hall_class, 'H-B');
  assert.equal(parsed.operator_score, null);
  assert.equal(parsed.hall_consultation?.mistakes.length, 0);
  assert.equal(parsed.hall_consultation?.next_steps.length, 1);
  assert.equal(parsed.hall_status_label, 'Фрагмент общения в зале');
  assert.doesNotMatch(parsed.operator_comment, /требуется обучение|не провёл презентацию/i);
});

test('Hall Repair rule 3 (role_confidence: low): removes score, sets status «Требует проверки: роли не разделены», and logs [Hall WARNING]', () => {
  const logs: Array<{ type: string; msg: string }> = [];
  const transcript =
    '[00:00:01] Менеджер: Здравствуйте, сложное окрашивание 9500 рублей.\n' +
    '[00:00:08] Гость: Спасибо, я подумаю.';
  const rawModelJson = JSON.stringify({
    hall_class: 'H-C',
    role_confidence: 'low',
    manager_name: 'Анна',
    summary: {
      service_interest: 'Сложное окрашивание',
      consultation_outcome: 'Запись не оформлена, гость взял паузу',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'Сложное окрашивание — 9500 рублей',
      offered_upsells: 'не озвучено',
      guest_mood: 'нейтрально',
    },
    short_summary: 'Обсуждение окрашивания.',
    criteria: [
      { id: 'K1', applicable: true, score: 8, quote: 'Здравствуйте, сложное окрашивание 9500 рублей.', comment: 'Ок' },
    ],
    overall_score: 8,
    auditor_verdict: 'Хорошая консультация.',
    mistakes: [],
    next_steps: ['Перезвонить гостю'],
  });

  const parsed = parseHallConsultationJson(rawModelJson, transcript, {
    onLog: (type, msg) => logs.push({ type, msg }),
  });
  assert.equal(parsed.role_confidence, 'low');
  assert.equal(parsed.operator_score, null);
  assert.equal(parsed.hall_consultation?.overall_score, null);
  assert.equal(parsed.hall_status_label, 'Требует проверки: роли не разделены');
  assert.ok(
    logs.some((l) => l.type === 'warning' && l.msg.includes('[Hall WARNING] role_confidence low')),
    'Must emit [Hall WARNING] role_confidence low'
  );
});

test('Hall Repair rule 4 (quoteRoleGuard for Менеджер/Гость with timecodes): flags manager criterion when quote belongs to Гость', () => {
  const transcript = [
    '[00:00:01] Менеджер: Добрый день! Чем могу помочь?',
    '[00:00:05] Гость: Здравствуйте, мне нужно сложное окрашивание и стрижка кончиков.',
    '[00:00:12] [сегмент 2 не расшифрован]',
    '[00:00:15] Менеджер: Окрашивание 9500 рублей, можем посмотреть окна на завтра.',
  ].join('\n');

  const roles = extractRoleUtterances(transcript);
  assert.equal(roles.hasRoleLabels, true);
  assert.equal(roles.manager.length, 2);
  assert.equal(roles.client.length, 1);

  const guard = verifyHallManagerCriteriaQuotes(
    [
      {
        id: 'K1',
        name: 'Встреча гостя',
        applicable: true,
        score: 9,
        quote: 'Добрый день! Чем могу помочь?',
        comment: 'Вежливая встреча.',
      },
      {
        id: 'K2',
        name: 'Выявление потребности',
        applicable: true,
        score: 8,
        quote: 'мне нужно сложное окрашивание и стрижка кончиков',
        comment: 'Потребность выявлена.',
      },
    ],
    transcript
  );

  assert.deepEqual(guard.flaggedCriteriaIds, ['K2']);
  assert.equal(guard.criteria[0].requires_verification, undefined);
  assert.equal(guard.criteria[1].requires_verification, true);
  assert.match(guard.criteria[1].comment, /требует проверки/i);
});

test('Hall Repair rule 5 (H-D without date/time/master): lowers K6 to 6–7, recalculates integer overall_score, and adds soft slot note', () => {
  const transcript =
    '[00:00:01] Гость: Хочу записаться на маникюр.\n' +
    '[00:00:05] Менеджер: Хорошо, я вас записала на маникюр, всё отлично!';
  const rawModelJson = JSON.stringify({
    hall_class: 'H-D',
    role_confidence: 'high',
    manager_name: 'Анна',
    summary: {
      service_interest: 'Маникюр',
      consultation_outcome: 'Запись оформлена в зале',
      objections: 'не озвучено',
      personal_details: 'не озвучено',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'доволен',
    },
    short_summary: 'Гость попросил запись на маникюр, менеджер подтвердил запись.',
    criteria: [
      { id: 'K1', applicable: true, score: 9, quote: 'Хорошо, я вас записала на маникюр', comment: 'Доброжелательно.' },
      { id: 'K6', applicable: true, score: 10, quote: 'Хорошо, я вас записала на маникюр', comment: 'Запись подтверждена.' },
    ],
    overall_score: 10,
    auditor_verdict: 'Бронь не оформлена полностью.',
    mistakes: [],
    next_steps: ['Уточнить дату и время визита'],
  });

  const parsed = parseHallConsultationJson(rawModelJson, transcript);
  const k6 = parsed.hall_consultation?.criteria.find((c) => c.id === 'K6');
  assert.ok(k6 && k6.score !== null && k6.score >= 6 && k6.score <= 7, `Expected K6 in 6..7, got ${k6?.score}`);
  assert.equal(parsed.operator_score, Math.round((9 + (k6?.score || 6)) / 2));
  assert.match(parsed.operator_comment, /запись обозначена, но без фиксации слота/i);
  assert.doesNotMatch(parsed.operator_comment, /бронь не оформлена/i);
});

test('Hall Verifier: confirms H-D consultation_outcome via constituent facts and flags unconfirmed when booking markers missing', () => {
  const transcriptBooked =
    '[00:00:01] Гость: Можно к Виктории на четверг в 14:00?\n' +
    '[00:00:06] Менеджер: Готово, записала вас на четверг в 14:00 к Виктории!';
  const rawBooked = JSON.stringify({
    hall_class: 'H-D',
    role_confidence: 'high',
    manager_name: 'Анна',
    summary: {
      service_interest: 'Маникюр у Виктории',
      consultation_outcome: 'Запись оформлена в зале',
      objections: 'не озвучено',
      personal_details: 'Мастер Виктория',
      manager_promises: '',
      mentioned_services_prices: 'не озвучено',
      offered_upsells: 'не озвучено',
      guest_mood: 'доволен',
    },
    short_summary: 'Оформлена запись на четверг 14:00 к Виктории.',
    criteria: [
      { id: 'K6', applicable: true, score: 10, quote: 'Готово, записала вас на четверг в 14:00 к Виктории!', comment: 'Чёткая запись.' },
    ],
    overall_score: 10,
    auditor_verdict: 'Отличное оформление записи.',
    mistakes: [],
    next_steps: ['Проверить запись в CRM'],
  });

  const verifiedOk = verifyHallConsultation(
    transcriptBooked,
    parseHallConsultationJson(rawBooked, transcriptBooked),
    { allowedMasters: ['Виктория'] }
  );
  const outcomeFieldOk = verifiedOk.verification_report?.fields.find((f) => f.field === 'consultation_outcome');
  assert.equal(outcomeFieldOk?.verdict, 'confirmed');
  assert.ok(!verifiedOk.verification_flags?.includes('consultation_outcome'));

  const transcriptNoBooking =
    '[00:00:01] Гость: Сколько стоит маникюр?\n' +
    '[00:00:05] Менеджер: 2400 рублей с покрытием.\n' +
    '[00:00:09] Гость: Спасибо, я подумаю.';
  const verifiedBad = verifyHallConsultation(
    transcriptNoBooking,
    parseHallConsultationJson(rawBooked, transcriptNoBooking)
  );
  const outcomeFieldBad = verifiedBad.verification_report?.fields.find((f) => f.field === 'consultation_outcome');
  assert.equal(outcomeFieldBad?.verdict, 'unconfirmed');
  assert.ok(verifiedBad.verification_flags?.includes('consultation_outcome'));
});

test('Hall Verifier: tolerates ASR distortion in personal_details names and rejects unquoted "гость постоянный / был раньше"', () => {
  // ASR distortion: "Марино" instead of "Марина" + direct prior-visit cue ("в прошлый раз")
  const transcriptRegularWithCue =
    '[00:00:01] Менеджер: Марино, здравствуйте! Сколько стоит окрашивание — 9500 рублей.\n' +
    '[00:00:07] Гость: Ой, дорого у вас стало, в прошлый раз дешевле было.';
  const draftWithRegularClaim = parseHallConsultationJson(
    JSON.stringify({
      hall_class: 'H-C',
      role_confidence: 'high',
      manager_name: 'Анна',
      summary: {
        service_interest: 'Окрашивание',
        consultation_outcome: 'Запись не оформлена, гость взял паузу',
        objections: 'Дорого',
        personal_details: 'Марина — постоянный гость, была раньше',
        manager_promises: '',
        mentioned_services_prices: 'Окрашивание — 9500 рублей',
        offered_upsells: 'не озвучено',
        guest_mood: 'сомневается',
      },
      short_summary: 'Постоянная гостья Марина уточнила стоимость окрашивания.',
      criteria: [
        { id: 'K3', applicable: true, score: 8, quote: 'Сколько стоит окрашивание — 9500 рублей.', comment: 'Названа цена.' },
      ],
      overall_score: 8,
      auditor_verdict: 'Цена озвучена.',
      mistakes: [],
      next_steps: ['Перезвонить гостье'],
    }),
    transcriptRegularWithCue
  );

  const verifiedWithCue = verifyHallConsultation(transcriptRegularWithCue, draftWithRegularClaim);
  assert.equal(
    verifiedWithCue.verification_report?.fields.find((f) => f.field === 'personal_details')?.verdict,
    'confirmed'
  );
  assert.equal(
    verifiedWithCue.verification_report?.fields.find((f) => f.field === 'personal_details_regular_guest')?.verdict,
    'confirmed'
  );

  // Same regular-guest claim WITHOUT any prior-visit quote in transcript → MUST be unconfirmed!
  const transcriptFirstTimer =
    '[00:00:01] Менеджер: Марина, здравствуйте! Окрашивание стоит 9500 рублей.\n' +
    '[00:00:07] Гость: Понятно, спасибо, я подумаю.';
  const verifiedNoCue = verifyHallConsultation(transcriptFirstTimer, draftWithRegularClaim);
  assert.equal(
    verifiedNoCue.verification_report?.fields.find((f) => f.field === 'personal_details_regular_guest')?.verdict,
    'unconfirmed'
  );
  assert.ok(verifiedNoCue.verification_flags?.includes('personal_details_regular_guest'));
});

test('Local hall fallback respects priority H-A > H-D > H-C > H-B (short booking is H-D, noise <20 words is H-A)', () => {
  const ha = generateLocalHallFallbackAnalysis(
    '[00:00:01] Менеджер: Угу, секунду.\n[00:00:05] Гость: Да.',
    'GigaChat:Ultra',
    12
  );
  assert.equal(ha.hall_class, 'H-A');
  assert.equal(ha.operator_score, null);
  assert.deepEqual(ha.hall_consultation?.next_steps, []);

  const hdShort = generateLocalHallFallbackAnalysis(
    '[00:00:01] Гость: Можно к Виктории на четверг в 14:00 на маникюр?\n' +
      '[00:00:05] Менеджер: Да, записала вас на четверг в 14:00 к Виктории!',
    'GigaChat:Ultra',
    15,
    'Test Salon',
    'fallback',
    undefined,
    ['Виктория'],
    { isHall: true, managerName: 'Анна', roleSource: 'channels' }
  );
  assert.equal(hdShort.hall_class, 'H-D');
  assert.equal(typeof hdShort.operator_score, 'number');
  assert.equal(hdShort.hall_consultation?.summary.consultation_outcome, 'Запись оформлена в зале');
});

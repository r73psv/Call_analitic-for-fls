/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect } from 'react';
import { 
  AlertTriangle, Check, ShieldAlert, Star, 
  ThumbsUp, Volume2, MessageSquare, 
  MessageCircle, Database, Download, ExternalLink, Zap,
  ShieldCheck, Lock, Clock, Mic, FileText, FileSpreadsheet, Smartphone, HeartHandshake,
  CheckCircle2, XCircle, HelpCircle, Tag, Tags, Plus, X, Bookmark, Trash2,
  Scissors, Calendar, UserCheck, Sparkles, ListTodo, CheckSquare, Square, Copy, ArrowRight,
  MessageSquareQuote, Send, Target, Banknote, CalendarClock, ArrowRightCircle,
  Award, Gauge, BarChart3, Filter, CheckCheck, MinusCircle, ChevronDown, ChevronUp, Info, Sparkle, RefreshCw
} from 'lucide-react';
import { CallRecord, NextStepItem, ContextClarification, StructuredCallSummary, CallEvaluation, CallEvaluationCriterion, VerifierField, CriteriaVerificationItem, SttProvider } from '../types.js';
import { ReanalyzeButton } from './ReanalyzeButton.js';
import { getSttEngineDisplayName } from './TranscriptionModelSelector.js';
import { refineTranscriptRoles } from '../services/transcriptUtils.js';
import { extractStructuredCallSummary } from '../services/summaryUtils.js';
import { extractCallEvaluation, EVALUATION_CRITERIA_DEFINITIONS, harmonizeMistakesAndEvaluation, filterOutdatedReminderMistakes, reconcileMistakesWithCriteria } from '../services/evaluationUtils.js';
import { resolveCallAdministratorName } from '../services/administratorIdentity.js';
import { formatNaiveDateTimeInputWithSalonOffset, parseHallStartedAtInput } from '../services/vkDailyReport.js';
import {
  formatFileSizeHuman,
  formatHallUtteranceWallClock,
  formatTtlReglamentNotice,
  getHallClassMeta,
  getHallRoleSourceLabel,
  getHallSourceLabel,
  isHallUnrecognizedSegmentLine,
  parseTimecodeToSeconds,
} from '../services/hallUiUtils.js';

const DICTIONARY_STATUS_FIELD_SET = new Set(['booking_status', 'call_outcome']);

const VERIFIER_FIELD_LABELS: Record<string, string> = {
  call_purpose: 'Цель обращения',
  requested_service: 'Желаемая услуга',
  service: 'Услуга',
  offered_master: 'Предложенный мастер',
  master: 'Мастер',
  offered_price: 'Озвученная цена',
  offered_date_time: 'Дата и время визита',
  date: 'Дата визита',
  time: 'Время визита',
  booking_done: 'Статус записи',
  booking_status: 'Статус записи',
  reason_if_not: 'Причина отсутствия записи',
  short_summary: 'Краткий пересказ',
  manager_next_steps: 'Дальнейшие действия менеджера',
  outcome: 'Итог звонка',
  tone_client: 'Тональность клиента',
  tone_manager: 'Тональность менеджера',
  is_dispute: 'Наличие конфликта',
  dispute_reason: 'Причина конфликта',
};

const VERIFIER_VERDICT_LABELS: Record<string, string> = {
  confirmed: 'Подтверждено стенограммой',
  unconfirmed: 'Не подтверждено цитатой (unconfirmed)',
  contradicts: 'Противоречит стенограмме (contradicts)',
};

interface CallDetailsProps {
  call: CallRecord;
  onSendVk: (id: string) => Promise<{ success: boolean; error?: string }>;
  onReanalyze?: (id: string) => Promise<boolean>;
  onCallUpdated?: (updated: CallRecord) => void;
  onDeleteCall?: (id: string) => Promise<void>;
  userRole?: string;
  activeSttModel?: SttProvider;
  salonTimeZone?: string;
  ttlSettings?: {
    audioDays: number;
    transcriptDays: number;
    fullDeleteDays: number;
    accessLogDays?: number;
  };
}

const PRESET_TAGS = [
  { name: 'Запись', color: 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100' },
  { name: 'Продажа', color: 'bg-blue-50 text-blue-800 border-blue-300 hover:bg-blue-100' },
  { name: 'Жалоба', color: 'bg-rose-50 text-rose-800 border-rose-300 hover:bg-rose-100' },
  { name: 'Конфликт', color: 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100' },
  { name: 'VIP-клиент', color: 'bg-purple-50 text-purple-800 border-purple-300 hover:bg-purple-100' },
  { name: 'Перезвонить', color: 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100' },
  { name: 'Консультация', color: 'bg-sky-50 text-sky-800 border-sky-300 hover:bg-sky-100' },
  { name: 'Спам', color: 'bg-slate-100 text-slate-800 border-slate-300 hover:bg-slate-200' },
  { name: 'Срочно', color: 'bg-red-50 text-red-800 border-red-300 hover:bg-red-100' },
];

export function getTagBadgeStyle(tag: string) {
  const lower = tag.toLowerCase();
  if (lower.includes('жалоб') || lower.includes('конфликт') || lower.includes('претензи') || lower.includes('срочн') || lower.includes('отказ')) {
    return 'bg-rose-50 text-rose-700 border-rose-200';
  }
  if (lower.includes('запис') || lower.includes('соглас') || lower.includes('успешн')) {
    return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  }
  if (lower.includes('продаж') || lower.includes('сертификат') || lower.includes('допродаж')) {
    return 'bg-blue-50 text-blue-700 border-blue-200';
  }
  if (lower.includes('vip') || lower.includes('вип') || lower.includes('лояльн') || lower.includes('постоян')) {
    return 'bg-purple-50 text-purple-700 border-purple-200';
  }
  if (lower.includes('перезвон') || lower.includes('уточн') || lower.includes('в работ')) {
    return 'bg-amber-50 text-amber-700 border-amber-200';
  }
  if (lower.includes('спам') || lower.includes('ошиб')) {
    return 'bg-slate-100 text-slate-700 border-slate-300';
  }
  return 'bg-indigo-50 text-indigo-700 border-indigo-200';
}

export function CallDetails({ 
  call, 
  onSendVk, 
  onReanalyze,
  onCallUpdated,
  onDeleteCall,
  userRole = 'admin',
  activeSttModel,
  salonTimeZone = 'Europe/Samara',
  ttlSettings,
}: CallDetailsProps) {
  const effectiveTimeZone = call.started_at_timezone || salonTimeZone || 'Europe/Samara';
  const effectiveCallIso = call.started_at || call.timestamp;
  const isHallCoverageViewer = userRole === 'admin' || userRole === 'manager';
  const isHallPcPair =
    call.source === 'hall' &&
    (call.role_source === 'device' || Boolean(call.hall_pair_tracks?.rx1 || call.hall_pair_tracks?.rx2));
  const isHallNoSpeech = call.source === 'hall' && call.status === 'no_speech';
  const effectiveHallClass = call.hall_class || call.hall_consultation?.hall_class;
  const hallClassMeta = call.source === 'hall' && !isHallNoSpeech ? getHallClassMeta(effectiveHallClass) : null;
  const ttlReglamentText = formatTtlReglamentNotice(ttlSettings);
  const [sendingVk, setSendingVk] = useState(false);
  const [sentVk, setSentVk] = useState(false);
  const [vkError, setVkError] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'pdf' | 'csv' | null>(null);
  const [exportSuccessFormat, setExportSuccessFormat] = useState<'pdf' | 'csv' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Next Steps AI state
  const [generatingNextSteps, setGeneratingNextSteps] = useState(false);
  const [nextStepsError, setNextStepsError] = useState<string | null>(null);
  const [nextStepsSuccess, setNextStepsSuccess] = useState<string | null>(null);
  const [copiedSteps, setCopiedSteps] = useState(false);
  const [newStepInput, setNewStepInput] = useState('');
  const [isAddingStep, setIsAddingStep] = useState(false);

  // Состояние фильтрации по 10 критериям оценки
  const [criteriaFilter, setCriteriaFilter] = useState<'all' | 'applicable' | 'not_applicable' | 'low'>('all');
  const [criteriaSearch, setCriteriaSearch] = useState('');
  const [expandedCriteriaId, setExpandedCriteriaId] = useState<string | null>(null);

  // Состояние аудиоплеера, ошибки пересчёта и раскрытой подсказки верификатора
  const [audioError, setAudioError] = useState<string | null>(null);
  const [audioReloadKey, setAudioReloadKey] = useState(0);
  const [reanalyzeError, setReanalyzeError] = useState<string | null>(null);
  const [retryingFromBanner, setRetryingFromBanner] = useState(false);
  const [confirmingForceNoSpeech, setConfirmingForceNoSpeech] = useState(false);
  const [forcingNoSpeechReanalyze, setForcingNoSpeechReanalyze] = useState(false);
  const [openVerifierKey, setOpenVerifierKey] = useState<string | null>(null);
  const [hallConfirmStartedAt, setHallConfirmStartedAt] = useState('');
  const [hallConfirmHallId, setHallConfirmHallId] = useState(call.hall_id || '');
  const [hallConfirmDeviceId, setHallConfirmDeviceId] = useState(call.device_id || '');
  const [isConfirmingHall, setIsConfirmingHall] = useState(false);
  const [hallConfirmError, setHallConfirmError] = useState<string | null>(null);
  const [downloadingOriginalS3, setDownloadingOriginalS3] = useState(false);
  const [hallTranscriptLayout, setHallTranscriptLayout] = useState<'interleaved' | 'columns'>('interleaved');

  useEffect(() => {
    setAudioError(null);
    setAudioReloadKey(0);
    setReanalyzeError(null);
    setRetryingFromBanner(false);
    setConfirmingForceNoSpeech(false);
    setForcingNoSpeechReanalyze(false);
    setOpenVerifierKey(null);
    setHallConfirmStartedAt('');
    setHallConfirmHallId(call.hall_id || '');
    setHallConfirmDeviceId(call.device_id || '');
    setHallConfirmError(null);
    setDownloadingOriginalS3(false);
  }, [call.call_id, call.audio_url]);

  // Живой опрос прогресса обработки зальной записи без перезагрузки страницы
  useEffect(() => {
    if (call.source !== 'hall' || call.status !== 'processing' || !onCallUpdated) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const token = typeof window !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null;
        const headers: Record<string, string> = { 'x-user-role': userRole };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetch(`/api/calls/${encodeURIComponent(call.call_id)}`, { headers });
        if (!res.ok || cancelled) return;
        const fresh = (await res.json()) as CallRecord;
        if (!cancelled && fresh && fresh.call_id === call.call_id) {
          onCallUpdated(fresh);
        }
      } catch {
        // silent retry on next tick
      }
    };
    const timer = window.setInterval(poll, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [call.call_id, call.source, call.status, userRole, onCallUpdated]);

  const canDecryptS3Original =
    (userRole === 'admin' || userRole === 'manager') &&
    !call.audio_deleted &&
    !call.audio_archive_deleted_at &&
    Boolean(
      call.hall_archive_s3_key ||
        call.phone_archive_s3_key ||
        call.pending_asr_s3_key ||
        call.hall_pair_tracks?.rx1?.archiveS3Key ||
        call.hall_pair_tracks?.rx2?.archiveS3Key
    );

  const handleDownloadDecryptedOriginalS3 = async (track?: 'rx1' | 'rx2') => {
    if (downloadingOriginalS3) return;
    setDownloadingOriginalS3(true);
    setAudioError(null);
    try {
      const token = typeof window !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null;
      const headers: Record<string, string> = {
        'x-user-role': userRole,
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const endpoint =
        call.source === 'hall'
          ? `/api/hall/audio/${encodeURIComponent(call.call_id)}/original${track ? `?track=${track}` : ''}`
          : `/api/calls/${encodeURIComponent(call.call_id)}/audio-original`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error || `Ошибка HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const fnMatch = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
      const fallbackExt = call.source === 'hall' ? 'wav' : 'mp3';
      const downloadName = fnMatch?.[1]
        ? decodeURIComponent(fnMatch[1])
        : call.original_filename || `original-${call.call_id}.${fallbackExt}`;

      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = downloadName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(blobUrl);
    } catch (err: any) {
      setAudioError(`Не удалось расшифровать оригинал из S3: ${err?.message || err}`);
    } finally {
      setDownloadingOriginalS3(false);
    }
  };

  const handleConfirmHallStartedAt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isConfirmingHall) return;
    if (!hallConfirmStartedAt.trim()) {
      setHallConfirmError('Укажите дату и время начала записи.');
      return;
    }
    const parsed = parseHallStartedAtInput(hallConfirmStartedAt, effectiveTimeZone);
    if (!parsed.valid) {
      setHallConfirmError('Некорректная дата и время.');
      return;
    }
    const formattedWithOffset = formatNaiveDateTimeInputWithSalonOffset(
      hallConfirmStartedAt,
      effectiveTimeZone
    );
    setIsConfirmingHall(true);
    setHallConfirmError(null);
    try {
      const token = typeof window !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-user-role': userRole,
      };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`/api/hall/audio/${encodeURIComponent(call.call_id)}/confirm`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          started_at: formattedWithOffset,
          ...(hallConfirmHallId.trim() ? { hall_id: hallConfirmHallId.trim() } : {}),
          ...(hallConfirmDeviceId.trim() ? { device_id: hallConfirmDeviceId.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setHallConfirmError(data?.error || `Ошибка сервера: HTTP ${res.status}`);
        return;
      }
      if (data?.call && onCallUpdated) {
        onCallUpdated(data.call as CallRecord);
      }
    } catch (err: any) {
      setHallConfirmError(err?.message || 'Ошибка подтверждения времени начала записи');
    } finally {
      setIsConfirmingHall(false);
    }
  };

  const handleBannerRetry = async () => {
    if (retryingFromBanner) return;
    setRetryingFromBanner(true);
    try {
      const token = typeof window !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-user-role': userRole,
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const modelToUse =
        call.model_used && call.model_used.startsWith('GigaChat:')
          ? call.model_used
          : 'GigaChat:Lite';
      const res = await fetch(`/api/calls/${call.call_id}/reanalyze`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelToUse,
          ...(activeSttModel ? { sttProvider: activeSttModel, forceRetranscribe: false } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.call && !data?.preserved_previous_result && onCallUpdated) {
          onCallUpdated(data.call as CallRecord);
        }
        setReanalyzeError(data?.fallback_reason || data?.error || `Ошибка сервера: HTTP ${res.status}`);
        return;
      }
      const updated = data as CallRecord;
      if (updated.summary_source === 'model' && !updated.error_message) {
        setReanalyzeError(null);
      } else if (updated.fallback_reason) {
        setReanalyzeError(updated.fallback_reason);
      }
      if (onCallUpdated) onCallUpdated(updated);
    } catch (err: any) {
      setReanalyzeError(err?.message || 'Ошибка повторного анализа');
    } finally {
      setRetryingFromBanner(false);
    }
  };

  const handleForceNoSpeechReanalyze = async () => {
    if (forcingNoSpeechReanalyze || userRole !== 'admin') return;
    setForcingNoSpeechReanalyze(true);
    setReanalyzeError(null);
    try {
      const token = typeof window !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-user-role': userRole,
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const modelToUse =
        call.model_used && call.model_used.startsWith('GigaChat:')
          ? call.model_used
          : 'GigaChat:Ultra';
      const res = await fetch(`/api/calls/${call.call_id}/reanalyze`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelToUse,
          ...(activeSttModel ? { sttProvider: activeSttModel } : {}),
          forceRetranscribe: true,
          forceAnalyzeNoSpeech: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReanalyzeError(data?.fallback_reason || data?.error || `Ошибка сервера: HTTP ${res.status}`);
        return;
      }
      setConfirmingForceNoSpeech(false);
      if (onCallUpdated) onCallUpdated(data as CallRecord);
    } catch (err: any) {
      setReanalyzeError(err?.message || 'Ошибка принудительного пересчёта');
    } finally {
      setForcingNoSpeechReanalyze(false);
    }
  };

  const proxiedAudioSrc = useMemo(() => {
    if (!call.audio_url) return '';
    if (
      call.audio_url.startsWith('data:') ||
      call.audio_url.startsWith('blob:') ||
      call.audio_url.startsWith('/api/')
    ) {
      return call.audio_url;
    }
    const base = `/api/megafon-ats/record-proxy?url=${encodeURIComponent(call.audio_url)}&callId=${encodeURIComponent(call.call_id)}`;
    return audioReloadKey > 0 ? `${base}&r=${audioReloadKey}` : base;
  }, [call.audio_url, call.call_id, audioReloadKey]);

  // Оценка звонка по 10 критериям (валидируется на противоречия и факты стенограммы)
  const callEvaluation = useMemo<CallEvaluation>(() => {
    const isNotHappenedCall =
      call.booking_status === 'не применимо' ||
      call.key_facts?.call_outcome === 'не состоялся';
    if (isNotHappenedCall) {
      return {
        overall_score: null,
        max_score: 10,
        applicable_count: 0,
        total_criteria_count: 10,
        criteria: Array.isArray(call.evaluation?.criteria) ? call.evaluation.criteria : [],
        summary_verdict: 'Звонок не состоялся: оценка качества оператора не производится.',
      };
    }

    const existingEval =
      call.evaluation && Array.isArray(call.evaluation.criteria) && call.evaluation.criteria.length >= 10
        ? call.evaluation
        : call.criteria_scores && Array.isArray(call.criteria_scores) && call.criteria_scores.length >= 10
        ? { criteria: call.criteria_scores }
        : call.key_facts?.evaluation && Array.isArray(call.key_facts.evaluation.criteria) && call.key_facts.evaluation.criteria.length >= 10
        ? call.key_facts.evaluation
        : call.evaluation || null;

    return extractCallEvaluation(
      call.transcript || '',
      call.summary || '',
      existingEval,
      call.operator_score,
      call.operator_mistakes,
      Array.isArray(call.recommendations) ? call.recommendations : [call.recommendations].filter(Boolean) as string[]
    );
  }, [call]);

  const filteredCriteria = useMemo(() => {
    let list = callEvaluation.criteria;
    if (criteriaFilter === 'applicable') {
      list = list.filter(c => c.is_applicable !== false && c.score !== null);
    } else if (criteriaFilter === 'not_applicable') {
      list = list.filter(c => c.is_applicable === false || c.score === null);
    } else if (criteriaFilter === 'low') {
      list = list.filter(c => c.is_applicable !== false && c.score !== null && c.score < 7);
    }
    if (criteriaSearch.trim()) {
      const q = criteriaSearch.toLowerCase();
      list = list.filter(c => c.name.toLowerCase().includes(q) || c.explanation.toLowerCase().includes(q));
    }
    return list;
  }, [callEvaluation, criteriaFilter, criteriaSearch]);

  // Единая согласованная оценка: приоритет всегда у среднего по применимым критериям (evaluation.overall_score).
  // Запрещено показывать в карточке число, расходящееся с общим баллом по критериям.
  const effectiveScore = useMemo<number | null>(() => {
    if (
      callEvaluation.overall_score !== null &&
      callEvaluation.overall_score !== undefined &&
      !isNaN(callEvaluation.overall_score)
    ) {
      return callEvaluation.overall_score;
    }
    if (typeof call.operator_score === 'number' && !isNaN(call.operator_score)) {
      return call.operator_score;
    }
    return null;
  }, [callEvaluation.overall_score, call.operator_score]);

  const verificationMeta = useMemo(() => {
    const report = call.verification_report;
    const fieldMap = new Map<string, VerifierField>();
    if (report?.fields) {
      for (const f of report.fields) {
        if (f?.field) fieldMap.set(f.field, f);
      }
    }
    const criteriaItemMap = new Map<string, CriteriaVerificationItem>();
    if (report?.criteria_items) {
      for (const item of report.criteria_items) {
        if (item?.id) criteriaItemMap.set(item.id, item);
      }
    }
    const criteriaNameMap = new Map<string, string>();
    for (const def of EVALUATION_CRITERIA_DEFINITIONS) {
      criteriaNameMap.set(def.id, def.name);
    }
    for (const c of callEvaluation.criteria) {
      criteriaNameMap.set(c.id, c.name);
    }

    const rawFlags = [
      ...(call.verification_flags || []),
      ...(report?.flags || []),
    ];
    // Поля booking_status и call_outcome — метки словаря («согласие», «запись» и т. п.), а не дословные цитаты;
    // убираем отображение ложных флагов «Не найдена цитата для: „согласие"».
    const flagSet = new Set<string>(
      rawFlags.filter((fieldKey) => {
        if (!DICTIONARY_STATUS_FIELD_SET.has(fieldKey)) return true;
        const f = fieldMap.get(fieldKey);
        return f?.verdict === 'contradicts';
      })
    );
    const criteriaFlagSet = new Set<string>(report?.criteria_flags || []);

    type DisputedItem = {
      key: string;
      kind: 'field' | 'criterion';
      label: string;
      verdict: string;
      verdictLabel: string;
      draftValue?: string | null;
      rejectedQuote?: string | null;
      correctedValue?: string | null;
      suspectedFalsePositive?: boolean;
      summaryLine: string;
    };

    const disputedItems: DisputedItem[] = [];

    for (const fieldKey of Array.from(flagSet)) {
      const f = fieldMap.get(fieldKey);
      const label = VERIFIER_FIELD_LABELS[fieldKey] || fieldKey;
      const verdict = f?.verdict || 'unconfirmed';
      const verdictLabel = VERIFIER_VERDICT_LABELS[verdict] || verdict;
      const rejectedQuote = f?.rejected_quote || (f?.hallucinated_quote ? f.quote : null) || null;
      const isDictionaryStatus = DICTIONARY_STATUS_FIELD_SET.has(fieldKey);
      const draftValue = isDictionaryStatus ? null : (f?.draft_value || null);
      const correctedValue = f?.corrected_value || null;
      const parts = [`${label} — ${verdictLabel}`];
      if (rejectedQuote) {
        parts.push(`цитата не найдена в стенограмме: «${rejectedQuote}»`);
      } else if (correctedValue) {
        parts.push(`исправлено на: «${correctedValue}»`);
      } else if (draftValue) {
        parts.push(`не найдена цитата для: «${draftValue}»`);
      }
      disputedItems.push({
        key: `field:${fieldKey}`,
        kind: 'field',
        label,
        verdict,
        verdictLabel,
        draftValue,
        rejectedQuote,
        correctedValue,
        suspectedFalsePositive: Boolean(f?.suspected_false_positive),
        summaryLine: parts.join(' • '),
      });
    }

    for (const critId of Array.from(criteriaFlagSet)) {
      const ci = criteriaItemMap.get(critId);
      const label = criteriaNameMap.get(critId) || critId;
      const verdict = ci?.verdict || 'unconfirmed';
      const verdictLabel = VERIFIER_VERDICT_LABELS[verdict] || verdict;
      const rejectedQuote = ci?.rejected_quote || (ci?.hallucinated_quote ? ci.quote : null) || null;
      const parts = [`Критерий «${label}» — ${verdictLabel}`];
      if (rejectedQuote) {
        parts.push(`цитата не найдена в стенограмме: «${rejectedQuote}»`);
      } else {
        parts.push('в стенограмме не найдена подтверждающая цитата');
      }
      disputedItems.push({
        key: `criterion:${critId}`,
        kind: 'criterion',
        label: `Критерий: ${label}`,
        verdict,
        verdictLabel,
        rejectedQuote,
        suspectedFalsePositive: Boolean(ci?.suspected_false_positive),
        summaryLine: parts.join(' • '),
      });
    }

    const totalFlags = flagSet.size + criteriaFlagSet.size;
    return {
      hasReport: Boolean(report),
      fieldMap,
      criteriaItemMap,
      flagSet,
      criteriaFlagSet,
      disputedItems,
      totalFlags,
      hallucinatedCaught: report?.hallucinated_quotes_caught || 0,
    };
  }, [call.verification_report, call.verification_flags, callEvaluation.criteria]);

  const renderFieldVerificationBadge = (fieldKeys: string[], currentValue?: string | null) => {
    const isUnconfirmedText = String(currentValue || '').toLowerCase().includes('не подтверждено стенограммой');
    const matchedKeys = fieldKeys.filter((k) => verificationMeta.flagSet.has(k));
    const isFlagged = isUnconfirmedText || matchedKeys.length > 0;
    if (!isFlagged) return null;

    const primaryKey = matchedKeys[0] || fieldKeys[0];
    const fieldRecord =
      matchedKeys.map((k) => verificationMeta.fieldMap.get(k)).find(Boolean) ||
      fieldKeys.map((k) => verificationMeta.fieldMap.get(k)).find(Boolean);

    const fieldLabel = VERIFIER_FIELD_LABELS[primaryKey] || primaryKey;
    const verdict = fieldRecord?.verdict || 'unconfirmed';
    const verdictLabel = VERIFIER_VERDICT_LABELS[verdict] || verdict;
    const rejectedQuote = fieldRecord?.rejected_quote || (fieldRecord?.hallucinated_quote ? fieldRecord.quote : null) || null;
    const isDictionaryStatus = DICTIONARY_STATUS_FIELD_SET.has(primaryKey);
    const draftValue = isDictionaryStatus ? null : (fieldRecord?.draft_value || (isUnconfirmedText ? null : currentValue || null));
    const correctedValue = fieldRecord?.corrected_value || null;

    const tooltipLines = [
      `Поле: ${fieldLabel}`,
      `Вердикт: ${verdictLabel}`,
      rejectedQuote
        ? `Цитата не найдена в стенограмме: «${rejectedQuote}»`
        : draftValue
        ? `Не найдена подтверждающая цитата для значения: «${draftValue}»`
        : 'Не подтверждено на втором проходе верификации',
      ...(correctedValue ? [`Скорректированное значение: «${correctedValue}»`] : []),
    ];

    const popoverKey = `field:${primaryKey}`;
    const isOpen = openVerifierKey === popoverKey;

    return (
      <span className="relative inline-flex items-center shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setOpenVerifierKey((prev) => (prev === popoverKey ? null : popoverKey));
          }}
          className="text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 inline-flex items-center gap-0.5 shrink-0 cursor-pointer transition-colors"
          title={tooltipLines.join('\n')}
          aria-expanded={isOpen}
        >
          <AlertTriangle className="w-2.5 h-2.5" />
          <span>Требует проверки</span>
          <Info className="w-2.5 h-2.5 opacity-75 ml-0.5" />
        </button>
        {isOpen && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute right-0 top-full mt-1.5 z-30 w-72 max-w-[85vw] p-2.5 rounded-lg bg-white border border-amber-300 shadow-lg text-left text-[11px] text-slate-700 space-y-1.5"
          >
            <div className="flex items-start justify-between gap-2 pb-1 border-b border-amber-100">
              <div className="font-bold text-amber-900 leading-tight">{fieldLabel}</div>
              <button
                type="button"
                onClick={() => setOpenVerifierKey(null)}
                className="text-slate-400 hover:text-slate-600 p-0.5"
                aria-label="Закрыть причину проверки"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
            <div>
              <span className="font-semibold text-slate-800">Вердикт: </span>
              <span className="text-amber-800 font-medium">{verdictLabel}</span>
            </div>
            {rejectedQuote ? (
              <div className="bg-amber-50/70 border border-amber-200/80 rounded p-1.5 text-[10.5px]">
                <span className="font-semibold text-amber-900 block">Цитата не найдена в стенограмме:</span>
                <span className="italic text-slate-800">«{rejectedQuote}»</span>
              </div>
            ) : (
              <div className="text-[10.5px] text-slate-600">
                Прямая подтверждающая цитата в стенограмме не найдена
                {draftValue ? ` (значение черновика: «${draftValue}»)` : ''}.
              </div>
            )}
            {correctedValue && (
              <div className="text-[10.5px] text-emerald-800 bg-emerald-50/70 border border-emerald-200 rounded p-1.5">
                <span className="font-semibold">Скорректировано: </span>
                <span>«{correctedValue}»</span>
              </div>
            )}
          </div>
        )}
      </span>
    );
  };

  const getFieldQuote = (fieldKeys: string[]): string | null => {
    for (const k of fieldKeys) {
      const f = verificationMeta.fieldMap.get(k);
      if (f?.verdict === 'confirmed' && f.quote) return f.quote;
    }
    return null;
  };

  // Извлечение параметров сути обращения (услуга, дата, время, мастер)
  const essence = useMemo(() => {
    const kf = (call.key_facts || {}) as any;
    let service = kf.service || null;
    let date = kf.date || null;
    let time = kf.time || null;
    let master = kf.master || null;

    const summary = call.summary || '';
    if (!service) {
      const m = summary.match(/(?:услуга|процедура)\s*[—–:\-]\s*([^,\n;.]+)/i);
      if (m && !m[1].toLowerCase().includes('не указан')) service = m[1].trim();
    }
    if (!date) {
      const m = summary.match(/дата\s*[—–:\-]\s*([^,\n;.]+)/i);
      if (m && !m[1].toLowerCase().includes('не указан')) date = m[1].trim();
    }
    if (!time) {
      const m = summary.match(/время\s*[—–:\-]\s*([^,\n;.]+)/i);
      if (m && !m[1].toLowerCase().includes('не указан')) time = m[1].trim();
    }
    if (!master) {
      const m = summary.match(/мастер\s*[—–:\-]\s*([^,\n;.]+)/i);
      if (m && !m[1].toLowerCase().includes('не выбран')) master = m[1].trim();
    }

    return { service, date, time, master };
  }, [call]);

  // Разделение резюме на 4 блока:
  // 1) суть обращения; 2) пересказ диалога (2-4 предложения); 3) выводы; 4) разбор работы менеджера (оценка, ошибки, советы по оптимизации)
  const summaryParts = useMemo(() => {
    const summary = (call.summary || '').trim();
    if (!summary) {
      return {
        essence: '',
        retelling: '',
        conclusion: '',
        managerEvaluation: '',
        mistakes: [] as string[],
        advice: [] as string[],
        score: effectiveScore,
        hasEvaluation: false,
        raw: 'Резюме не сформировано'
      };
    }

    // 1. Попытка выделить 4-й блок: разбор работы менеджера
    const managerMatch = summary.match(
      /(?:разбор работы менеджера(?:\s*\([^)]*\))?|оценка и разбор работы менеджера|разбор работы оператора)\s*:\s*([\s\S]*)$/i
    );
    const summaryClean = summary
      .replace(/(?:разбор работы менеджера(?:\s*\([^)]*\))?|оценка и разбор работы менеджера|разбор работы оператора)\s*:[\s\S]*$/i, '')
      .trim();

    const regex = /суть обращения\s*:\s*([\s\S]*?)(?:(?:пересказ диалога|краткий пересказ(?: разговора)?|пересказ разговора)\s*:\s*([\s\S]*?))?(?:вывод\s*:\s*([\s\S]*))?$/i;
    const match = summaryClean.match(regex);

    let essence = '';
    let retelling = '';
    let conclusion = '';

    if (match) {
      essence = match[1]?.trim() || '';
      retelling = match[2]?.trim() || '';
      conclusion = match[3]?.trim() || '';
    } else {
      conclusion = summaryClean;
    }

    // Единая оценка: всегда равна evaluation.overall_score (если есть применимые критерии)
    let score: number | null = effectiveScore;
    const scoreMatch = summary.match(/оценка\s*(\d{1,2}(?:[.,]\d)?)\s*\/\s*10/i);
    if (score === null && scoreMatch) {
      score = parseFloat(scoreMatch[1].replace(',', '.'));
    }

    const isModelSourcedCall = Boolean(
      call.booking_status !== 'не применимо' &&
        (call.summary_source === 'model' || call.feedback_source === 'model' || call.verification_report)
    );
    const isModelMistakesCall = Boolean(
      call.booking_status !== 'не применимо' &&
        (call.mistakes_source === 'model' || call.mistakes_source === 'модель → fallback' || isModelSourcedCall)
    );
    const visitDateContext =
      call.structured_summary?.offered_date_time ||
      call.key_facts?.structured_summary?.offered_date_time ||
      call.key_facts?.offered_date_time ||
      call.key_facts?.date ||
      null;

    // Извлечение конкретных ошибок (модель -> fallback)
    let mistakes: string[] = [];
    const hasExplicitMistakesArray = Array.isArray(call.operator_mistakes);
    if (isModelMistakesCall && hasExplicitMistakesArray) {
      // Модельный путь: уважаем массив ошибок модели как есть (в том числе пустой [] = ошибок нет)
      mistakes = (call.operator_mistakes || []).map(m => String(m).trim()).filter(Boolean);
    } else if (hasExplicitMistakesArray && call.operator_mistakes!.length > 0) {
      mistakes = call.operator_mistakes!.map(m => String(m).trim()).filter(Boolean);
    } else if (managerMatch) {
      const mistakesSubMatch = managerMatch[1].match(
        /(?:ошибки и недочеты|ошибки|недочеты)\s*:\s*([\s\S]*?)(?=(?:советы по оптимизации|советы|рекомендации)\s*:|$)/i
      );
      if (mistakesSubMatch) {
        const raw = mistakesSubMatch[1].trim();
        if (!/^(?:не выявлены|отсутствуют|нет|—|-)$/i.test(raw)) {
          const split = raw
            .split(/(?:^|\n)\s*[-•*0-9.)]+\s*/g)
            .map(s => s.trim().replace(/^;\s*/, ''))
            .filter(s => s.length > 3);
          mistakes = split.length > 0 ? split : [raw];
        }
      }
    }

    // Извлечение советов по оптимизации (модель -> fallback)
    let advice: string[] = [];
    const rawRecs: unknown = call.recommendations;
    const hasExplicitRecsField =
      Array.isArray(rawRecs) || (typeof rawRecs === 'string' && (rawRecs as string).trim().length > 0);
    if (isModelSourcedCall && hasExplicitRecsField) {
      advice = Array.isArray(rawRecs)
        ? rawRecs.map(r => String(r).trim()).filter(Boolean)
        : [(rawRecs as string).trim()];
    } else if (Array.isArray(rawRecs) && rawRecs.length > 0) {
      advice = rawRecs.map(r => String(r).trim()).filter(Boolean);
    } else if (typeof rawRecs === 'string' && (rawRecs as string).trim().length > 0) {
      advice = [(rawRecs as string).trim()];
    } else if (managerMatch) {
      const adviceSubMatch = managerMatch[1].match(
        /(?:советы по оптимизации|советы|рекомендации)\s*:\s*([\s\S]*)$/i
      );
      if (adviceSubMatch) {
        const raw = adviceSubMatch[1].trim();
        if (!/^(?:не требуются|отсутствуют|нет|—|-)$/i.test(raw)) {
          const split = raw
            .split(/(?:^|\n)\s*[-•*0-9.)]+\s*/g)
            .map(s => s.trim().replace(/^;\s*/, ''))
            .filter(s => s.length > 3);
          advice = split.length > 0 ? split : [raw];
        }
      }
    }

    // Шаблонная гармонизация ошибок и советов применяется ТОЛЬКО как fallback (не для валидного ответа модели)
    if (!isModelMistakesCall) {
      const harmonized = harmonizeMistakesAndEvaluation(
        mistakes,
        advice,
        callEvaluation,
        call.transcript,
        call.timestamp,
        visitDateContext
      );
      mistakes = harmonized.mistakes;
      if (!isModelSourcedCall) {
        advice = harmonized.advice;
      }
    }

    // Удаляем ошибку про напоминание накануне для звонков в день визита или позже
    // и согласуем mistakes с критериями < 7 (приоритет критериев: при оценке < 7 не пишем «грубых ошибок не допущено»).
    mistakes = reconcileMistakesWithCriteria(
      filterOutdatedReminderMistakes(mistakes, call.timestamp, visitDateContext, call.transcript),
      callEvaluation.criteria,
      call.timestamp,
      visitDateContext,
      call.transcript
    ).mistakes;

    const hasEvaluation = Boolean(
      managerMatch ||
      (score !== null && score !== undefined) ||
      mistakes.length > 0 ||
      advice.length > 0
    );

    const savedStructured = call.structured_summary || call.key_facts?.structured_summary;
    const isModelStructured = Boolean(
      savedStructured &&
        call.booking_status !== 'не применимо' &&
        (call.summary_source === 'model' || call.verification_report)
    );

    let structured: StructuredCallSummary;
    const isHallRecord = call.source === 'hall';
    if (isHallRecord && savedStructured) {
      // Для зальных записей (включая H-A со статусом «не применимо») никогда не подставляем
      // телефонный шаблон с «повторить дозвон / проверить номер в CRM».
      const hallClass = call.hall_class || call.hall_consultation?.hall_class;
      structured =
        hallClass === 'H-A' || call.status === 'no_speech'
          ? { ...savedStructured, manager_next_steps: [] }
          : savedStructured;
    } else if (isHallRecord) {
      structured = extractStructuredCallSummary(
        call.transcript || '',
        summary,
        call.key_facts,
        undefined,
        call.booking_status,
        undefined,
        { isHall: true }
      );
    } else if (isModelStructured && savedStructured) {
      // Модельный путь: показываем summary.booking_done, reason_if_not и manager_next_steps как есть
      structured = savedStructured;
    } else if (savedStructured && call.booking_status !== 'не применимо') {
      const savedBookedLower = String(savedStructured.booking_status_text || '').toLowerCase();
      const hasNonEmptySavedFields = Boolean(
        savedBookedLower.trim().length > 0 &&
          (savedStructured.call_purpose || savedStructured.requested_service)
      );
      structured = hasNonEmptySavedFields
        ? savedStructured
        : extractStructuredCallSummary(call.transcript || '', summary, call.key_facts, undefined, call.booking_status);
    } else {
      // Fallback на шаблон: когда резюме модели отсутствует или статус «Не применимо»
      structured = extractStructuredCallSummary(
        call.transcript || '',
        summary,
        call.key_facts,
        undefined,
        call.booking_status
      );
    }

    return {
      essence,
      structured,
      retelling,
      conclusion,
      managerEvaluation: managerMatch ? managerMatch[1].trim() : '',
      mistakes,
      advice,
      score,
      hasEvaluation,
      raw: summary
    };
  }, [call, callEvaluation, effectiveScore]);

  // Categorical Tag Management State
  const [customTagInput, setCustomTagInput] = useState('');
  const [isTagSubmitting, setIsTagSubmitting] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);

  const handleAddTag = async (tagToAdd: string) => {
    const clean = tagToAdd.trim().replace(/^#/, '');
    if (!clean) return;
    const currentTags = call.tags || [];
    if (currentTags.includes(clean)) return;

    setIsTagSubmitting(true);
    setTagError(null);
    try {
      const response = await fetch(`/api/calls/${call.call_id}/tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: clean }),
      });
      if (!response.ok) {
        const errJson = await response.json().catch(() => null);
        throw new Error(errJson?.error || 'Не удалось сохранить тег');
      }
      const data = await response.json();
      const updatedCall: CallRecord = {
        ...call,
        tags: data.tags || [...currentTags, clean],
      };
      if (onCallUpdated) onCallUpdated(updatedCall);
      setCustomTagInput('');
    } catch (err: any) {
      console.error('Ошибка добавления тега:', err);
      setTagError(err.message || 'Ошибка добавления тега');
      setTimeout(() => setTagError(null), 4000);
    } finally {
      setIsTagSubmitting(false);
    }
  };

  const handleRemoveTag = async (tagToRemove: string) => {
    setIsTagSubmitting(true);
    setTagError(null);
    try {
      const response = await fetch(`/api/calls/${call.call_id}/tags/${encodeURIComponent(tagToRemove)}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        const errJson = await response.json().catch(() => null);
        throw new Error(errJson?.error || 'Не удалось удалить тег');
      }
      const data = await response.json();
      const updatedCall: CallRecord = {
        ...call,
        tags: data.tags || (call.tags || []).filter(t => t !== tagToRemove),
      };
      if (onCallUpdated) onCallUpdated(updatedCall);
    } catch (err: any) {
      console.error('Ошибка удаления тега:', err);
      setTagError(err.message || 'Ошибка удаления тега');
      setTimeout(() => setTagError(null), 4000);
    } finally {
      setIsTagSubmitting(false);
    }
  };

  // Clarify Context State (Yandex.GPT)
  const [clarifyQuestion, setClarifyQuestion] = useState('');
  const [isClarifying, setIsClarifying] = useState(false);
  const [clarifyError, setClarifyError] = useState<string | null>(null);
  const [copiedClarifyId, setCopiedClarifyId] = useState<string | null>(null);

  React.useEffect(() => {
    setVkError(null);
    setExportError(null);
    setTagError(null);
    setNextStepsError(null);
    setNextStepsSuccess(null);
    setCopiedSteps(false);
    setIsAddingStep(false);
    setNewStepInput('');
    setClarifyError(null);
    setClarifyQuestion('');
    setCopiedClarifyId(null);
  }, [call.call_id]);

  const handleClarifyContext = async (questionToAsk?: string) => {
    const q = (questionToAsk || clarifyQuestion).trim();
    if (!q || isClarifying) return;

    setIsClarifying(true);
    setClarifyError(null);
    try {
      const res = await fetch(`/api/calls/${call.call_id}/clarify-context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Ошибка сервера (${res.status})`);
      }
      const data = await res.json();
      if (onCallUpdated && data.call) {
        onCallUpdated(data.call);
      }
      setClarifyQuestion('');
    } catch (err: any) {
      setClarifyError(err.message || 'Не удалось получить ответ от GigaChat');
    } finally {
      setIsClarifying(false);
    }
  };

  const scrollToClarify = () => {
    const el = document.getElementById('clarify-context-ai-container');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setTimeout(() => {
        const input = document.getElementById('clarify-context-question-input');
        if (input) input.focus();
      }, 250);
    }
  };

  const currentNextStepsItems = useMemo<NextStepItem[]>(() => {
    if (call.next_steps_items && call.next_steps_items.length > 0) {
      return call.next_steps_items;
    }
    if (call.next_steps && call.next_steps.length > 0) {
      return call.next_steps.map((text, idx) => ({
        id: `step-${idx + 1}`,
        text,
        completed: false,
      }));
    }
    return [];
  }, [call.next_steps_items, call.next_steps]);

  const completedCount = useMemo(() => {
    return currentNextStepsItems.filter(i => i.completed).length;
  }, [currentNextStepsItems]);

  const handleGenerateNextSteps = async () => {
    setGeneratingNextSteps(true);
    setNextStepsError(null);
    setNextStepsSuccess(null);
    try {
      const res = await fetch(`/api/calls/${call.call_id}/generate-next-steps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Ошибка сервера (${res.status})`);
      }
      const data = await res.json();
      if (onCallUpdated && data.call) {
        onCallUpdated(data.call);
      }
      setNextStepsSuccess(`Сформировано ${data.next_steps?.length || 0} задач Next Steps`);
      setTimeout(() => setNextStepsSuccess(null), 4000);
    } catch (err: any) {
      setNextStepsError(err.message || 'Не удалось сформировать следующие шаги');
      setTimeout(() => setNextStepsError(null), 6000);
    } finally {
      setGeneratingNextSteps(false);
    }
  };

  const handleToggleStep = async (stepId: string) => {
    const updatedItems = currentNextStepsItems.map(item =>
      item.id === stepId ? { ...item, completed: !item.completed } : item
    );
    if (onCallUpdated) {
      onCallUpdated({
        ...call,
        next_steps_items: updatedItems,
        next_steps: updatedItems.map(i => i.text),
      });
    }

    try {
      await fetch(`/api/calls/${call.call_id}/next-steps`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ next_steps_items: updatedItems }),
      });
    } catch (err) {
      console.error('Ошибка сохранения статуса задачи:', err);
    }
  };

  const handleAddNewStep = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!newStepInput.trim()) return;

    const newItem: NextStepItem = {
      id: `manual-${Date.now()}`,
      text: newStepInput.trim(),
      completed: false,
    };
    const updatedItems = [...currentNextStepsItems, newItem];
    setNewStepInput('');
    setIsAddingStep(false);

    if (onCallUpdated) {
      onCallUpdated({
        ...call,
        next_steps_items: updatedItems,
        next_steps: updatedItems.map(i => i.text),
      });
    }

    try {
      await fetch(`/api/calls/${call.call_id}/next-steps`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ next_steps_items: updatedItems }),
      });
    } catch (err) {
      console.error('Ошибка добавления задачи:', err);
    }
  };

  const handleDeleteStep = async (stepId: string) => {
    const updatedItems = currentNextStepsItems.filter(item => item.id !== stepId);
    if (onCallUpdated) {
      onCallUpdated({
        ...call,
        next_steps_items: updatedItems,
        next_steps: updatedItems.map(i => i.text),
      });
    }

    try {
      await fetch(`/api/calls/${call.call_id}/next-steps`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ next_steps_items: updatedItems }),
      });
    } catch (err) {
      console.error('Ошибка удаления задачи:', err);
    }
  };

  const handleCopySteps = () => {
    if (currentNextStepsItems.length === 0) return;
    const textToCopy = currentNextStepsItems
      .map((item, idx) => `${idx + 1}. [${item.completed ? 'X' : ' '}] ${item.text}`)
      .join('\n');
    navigator.clipboard.writeText(textToCopy);
    setCopiedSteps(true);
    setTimeout(() => setCopiedSteps(false), 2500);
  };

  const handleExport = async (format: 'pdf' | 'csv') => {
    setExportingFormat(format);
    setExportError(null);
    try {
      const endpoint = format === 'pdf' 
        ? `/api/calls/${call.call_id}/export-pdf`
        : `/api/calls/${call.call_id}/export-csv`;
      const response = await fetch(endpoint);
      if (!response.ok) {
        const errJson = await response.json().catch(() => null);
        throw new Error(errJson?.error || `Сбой сервера при формировании ${format.toUpperCase()} (${response.status})`);
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `Otchet_Audita_${call.call_id}.${format}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
      setExportSuccessFormat(format);
      setTimeout(() => setExportSuccessFormat(null), 3000);
    } catch (err: any) {
      console.error(`Ошибка экспорта ${format}:`, err);
      setExportError(err.message || `Не удалось сформировать ${format.toUpperCase()}-отчет`);
      setTimeout(() => setExportError(null), 6000);
    } finally {
      setExportingFormat(null);
    }
  };

  const handleVk = async () => {
    setSendingVk(true);
    setVkError(null);
    const result = await onSendVk(call.call_id);
    setSendingVk(false);
    if (result.success) {
      setSentVk(true);
      setTimeout(() => setSentVk(false), 3000);
    } else {
      setVkError(result.error || 'Произошла ошибка при отправке в VK');
    }
  };

  const getScoreColor = (score: number | null | undefined) => {
    if (score === null || score === undefined) return 'text-slate-500 bg-slate-50 border-slate-200';
    if (score >= 8) return 'text-green-600 bg-green-50 border-green-200';
    if (score >= 5) return 'text-amber-600 bg-amber-50 border-amber-200';
    return 'text-red-600 bg-red-50 border-red-200';
  };

  const getOutcomeColor = (outcome: string) => {
    const o = (outcome || '').toLowerCase();
    if (o === 'запись' || o === 'успешно') return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    if (o === 'консультация' || o === 'перезвон' || o === 'перенесён') return 'bg-blue-50 text-blue-800 border-blue-200';
    if (o === 'отказ' || o === 'отмена') return 'bg-amber-50 text-amber-800 border-amber-200';
    if (o === 'автоответчик') return 'bg-slate-100 text-slate-700 border-slate-200';
    return 'bg-red-50 text-red-800 border-red-200';
  };

  // Считывание статуса записи из нового JSON-поля анализа ИИ (call.booking_status / call.key_facts?.booking_status)
  const bookingStatusRaw = useMemo(() => {
    const direct = (call.booking_status || call.key_facts?.booking_status || '').toLowerCase().trim();
    if (direct) return direct;
    const outcome = (call.key_facts?.call_outcome || '').toLowerCase().trim();
    if (outcome === 'запись') return 'согласие';
    if (outcome === 'отказ') return 'отказ';
    if (outcome === 'автоответчик') return 'не применимо';
    return '';
  }, [call.booking_status, call.key_facts]);

  const bookingStatusConfig = useMemo(() => {
    if (!bookingStatusRaw) return null;

    if (bookingStatusRaw === 'согласие' || bookingStatusRaw.includes('соглас')) {
      return {
        type: 'consent' as const,
        label: 'Согласие на запись',
        badgeText: '✓ Согласие на запись',
        shortText: 'Согласие',
        badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-300 ring-1 ring-emerald-500/20 shadow-3xs',
        solidClass: 'bg-emerald-600 text-white',
        icon: CheckCircle2,
        desc: 'Клиент согласился на предложенное время, запись подтверждена'
      };
    }

    if (bookingStatusRaw === 'отказ' || bookingStatusRaw.includes('отказ')) {
      return {
        type: 'decline' as const,
        label: 'Отказ от записи',
        badgeText: '✗ Отказ от записи',
        shortText: 'Отказ',
        badgeClass: 'bg-rose-50 text-rose-800 border-rose-300 ring-1 ring-rose-500/20 shadow-3xs',
        solidClass: 'bg-rose-600 text-white',
        icon: XCircle,
        desc: 'Клиент отказался от предложенных вариантов записи'
      };
    }

    if (bookingStatusRaw === 'не применимо') {
      return {
        type: 'na' as const,
        label: 'Запись: Не применимо',
        badgeText: '— Не применимо',
        shortText: 'Н/Д',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-300 shadow-3xs',
        solidClass: 'bg-slate-500 text-white',
        icon: HelpCircle,
        desc: 'Разговор не состоялся / автоответчик / короткий вызов'
      };
    }

    return {
      type: 'consult' as const,
      label: 'Консультация (без записи)',
      badgeText: 'ℹ Консультация',
      shortText: 'Консультация',
      badgeClass: 'bg-sky-50 text-sky-800 border-sky-300 ring-1 ring-sky-500/20 shadow-3xs',
      solidClass: 'bg-sky-600 text-white',
      icon: HelpCircle,
      desc: 'Справочный диалог без фиксации слота записи'
    };
  }, [bookingStatusRaw]);

  const parsedTranscriptLines = useMemo(() => {
    if (!call.transcript) return [];
    const preserveVerbatim =
      call.role_source === 'channels' || call.role_source === 'device' || call.source === 'hall';
    const refined = preserveVerbatim ? call.transcript : refineTranscriptRoles(call.transcript);
    const lines = refined.split('\n').filter(line => line.trim().length > 0);

    const clean: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/сегмент\s+\d+\s+не\s+расшифрован/i.test(line)) {
        clean.push(line);
        continue;
      }
      const textOnly = line
        .replace(/^\[\d{1,3}:\d{2}(?::\d{2})?\]\s*/, '')
        .replace(/^(Менеджер:|Клиент:|Гость:|Администратор:|Оператор:|Автоинформатор:|Неизвестный:)\s*/i, '')
        .trim()
        .toLowerCase();

      if (clean.length > 0 && !preserveVerbatim) {
        const prevText = clean[clean.length - 1]
          .replace(/^\[\d{1,3}:\d{2}(?::\d{2})?\]\s*/, '')
          .replace(/^(Менеджер:|Клиент:|Гость:|Администратор:|Оператор:|Автоинформатор:|Неизвестный:)\s*/i, '')
          .trim()
          .toLowerCase();

        // Если фраза идентична предыдущей (эхо двух каналов), пропускаем дубликат
        if (textOnly === prevText && textOnly.length > 0) {
          continue;
        }
      }
      clean.push(line);
    }
    return clean;
  }, [call.transcript, call.role_source, call.source]);

  const STATUS_DETAILS: Record<string, { title: string; badge: string; desc: string; colorClass: string }> = {
    missed: {
      title: 'Пропущенный звонок',
      badge: 'Пропущенный звонок',
      desc: 'Вызов не был принят оператором, либо исходящий звонок остался без ответа. Запись разговора и стенограмма отсутствуют.',
      colorClass: 'bg-amber-50 text-amber-700 border-amber-200'
    },
    Cancel: {
      title: 'Звонок отменен',
      badge: 'Звонок отменен',
      desc: 'Входящий или исходящий звонок был отменен одной из сторон до установки соединения.',
      colorClass: 'bg-rose-50 text-rose-700 border-rose-200'
    },
    Busy: {
      title: 'Линия занята',
      badge: 'Ответ «Занято»',
      desc: 'Вызываемый абонент занят другим разговором.',
      colorClass: 'bg-amber-50 text-amber-700 border-amber-200'
    },
    NotAvailable: {
      title: 'Абонент недоступен',
      badge: 'Недоступен',
      desc: 'Телефон клиента выключен или находится вне зоны действия сети.',
      colorClass: 'bg-slate-50 text-slate-700 border-slate-200'
    },
    NotAllowed: {
      title: 'Звонки запрещены',
      badge: 'Запрещено',
      desc: 'Направление вызова заблокировано правилами маршрутизации АТС.',
      colorClass: 'bg-red-50 text-red-700 border-red-200'
    },
    NotFound: {
      title: 'Абонент не найден',
      badge: 'Не найден',
      desc: 'Номер не существует в сети оператора связи.',
      colorClass: 'bg-purple-50 text-purple-700 border-purple-200'
    }
  };

  const isAsrServiceUnavailable =
    call.asr_fail_reason === 'service_unavailable' ||
    call.transcription_status === 'Ожидает расшифровки (сервис ASR недоступен)';

  if (isAsrServiceUnavailable) {
    return (
      <div className="bg-white border border-slate-100 rounded-2xl shadow-xs overflow-hidden flex flex-col h-full text-left" id="call-details-panel">
        <div className="p-5 border-b border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <span className="text-xs font-mono font-medium text-slate-400 uppercase tracking-wide">
                {call.call_id}
              </span>
              <span
                id={`asr-service-unavailable-badge-${call.call_id}`}
                className="text-[11px] px-2.5 py-0.5 rounded-full font-semibold border bg-amber-50 text-amber-800 border-amber-200 inline-flex items-center gap-1"
              >
                <Clock className="w-3 h-3 text-amber-600 shrink-0" />
                <span>Ожидает расшифровки (сервис ASR недоступен)</span>
              </span>
              {call.tags && call.tags.length > 0 && call.tags.map((tag) => (
                <span
                  key={tag}
                  className={`text-[11px] px-2 py-0.5 rounded-full font-semibold border inline-flex items-center gap-1 shadow-3xs ${getTagBadgeStyle(tag)}`}
                >
                  <Tag className="w-3 h-3 opacity-70" />
                  <span>{tag}</span>
                </span>
              ))}
            </div>
            <h1 className="text-lg font-bold text-slate-800">
              {call.client_phone_masked || call.client_name || 'Клиент'} ↔ {resolveCallAdministratorName(call).name}
            </h1>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-xs text-slate-500 font-medium">
              {new Date(effectiveCallIso).toLocaleString('ru-RU', {
                year: 'numeric',
                month: 'long',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: effectiveTimeZone,
              })}
            </div>
            {onDeleteCall && (userRole === 'admin' || userRole === 'manager') && (
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Вы уверены, что хотите удалить звонок ${call.call_id} из базы данных?`)) {
                    onDeleteCall(call.call_id);
                  }
                }}
                className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 flex items-center gap-1.5 transition-all cursor-pointer shadow-3xs"
                title="Удалить запись звонка"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                <span>Удалить</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-8 flex flex-col items-center justify-center text-center max-w-lg mx-auto space-y-6">
          <div className="p-4 rounded-full border shadow-xs bg-amber-50 text-amber-700 border-amber-200">
            <Clock className="w-10 h-10" />
          </div>

          <div className="space-y-2" id="asr-service-unavailable-notice">
            <h2 className="text-base font-bold text-slate-800">
              Ожидает расшифровки (сервис ASR недоступен)
            </h2>
            <p className="text-sm text-slate-600 leading-relaxed font-normal">
              Звонок будет обработан после восстановления сервиса расшифровки
            </p>
          </div>

          {!call.audio_deleted && call.audio_url && (
            <div className="w-full border border-slate-100 rounded-2xl p-4 bg-slate-50/70 text-left space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <Volume2 className="w-4 h-4 text-indigo-500" /> Аудиозапись звонка
                </span>
                <a
                  href={`${proxiedAudioSrc}${proxiedAudioSrc.includes('?') ? '&' : '?'}download=1`}
                  download={`call-${call.call_id}.mp3`}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/80 rounded-md transition-colors"
                >
                  <Download className="w-3 h-3" />
                  Скачать
                </a>
              </div>
              <audio
                key={`${call.call_id}-${audioReloadKey}`}
                src={proxiedAudioSrc}
                controls
                className="w-full h-9 rounded-lg"
                preload="metadata"
              />
            </div>
          )}

          <div className="w-full bg-slate-50 rounded-2xl p-4 border border-slate-100/80 text-left">
            <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-2">Теги вызова:</span>
            <div className="flex flex-wrap gap-1.5 mb-2.5">
              {call.tags && call.tags.length > 0 ? (
                call.tags.map((tag) => (
                  <span
                    key={tag}
                    className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-md border ${getTagBadgeStyle(tag)}`}
                  >
                    <span>{tag}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveTag(tag)}
                      disabled={isTagSubmitting}
                      className="hover:opacity-70 p-0.5"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))
              ) : (
                <span className="text-[11px] text-slate-400 italic">Теги не установлены</span>
              )}
            </div>
            <div className="flex flex-wrap gap-1">
              {['Перезвонить', 'Спам', 'Жалоба', 'Срочно'].map((preset) => {
                const hasTag = call.tags?.includes(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => hasTag ? handleRemoveTag(preset) : handleAddTag(preset)}
                    disabled={isTagSubmitting}
                    className={`text-[11px] font-medium px-2 py-0.5 rounded-md border transition-all ${
                      hasTag ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-700 hover:bg-slate-50 border-slate-200'
                    }`}
                  >
                    {hasTag ? `✓ ${preset}` : `+ ${preset}`}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (call.requires_confirmation) {
    return (
      <div className="bg-white border border-slate-100 rounded-2xl shadow-xs overflow-hidden flex flex-col h-full text-left" id="call-details-panel">
        <div className="p-5 border-b border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-1 text-xs">
              <span className="font-mono font-medium text-slate-400 uppercase tracking-wide">{call.call_id}</span>
              <span className="text-slate-300">·</span>
              <span className="font-semibold text-teal-800">
                Зал · {call.hall_source === 'petlichka' ? 'Петличка' : call.hall_source === 'pc_recorder' ? 'ПК-рекордер' : 'Диктофон'}
              </span>
              <span className="text-slate-300">·</span>
              <span className="font-semibold text-amber-800">Требует подтверждения</span>
            </div>
            <h1 className="text-lg font-bold text-slate-800">
              {call.original_filename || call.client_name || 'Зальная запись'}
            </h1>
          </div>
          {onDeleteCall && (userRole === 'admin' || userRole === 'manager') && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`Вы уверены, что хотите удалить запись ${call.call_id} из базы данных?`)) {
                  onDeleteCall(call.call_id);
                }
              }}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-600" />
              <span>Удалить</span>
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-6 max-w-xl mx-auto w-full space-y-5">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-slate-900">Укажите время начала записи</h2>
            <p className="text-xs text-slate-500">
              Не удалось автоматически распознать дату и время из имени файла (формат <span className="font-mono">REC_YYYYMMDD_HHMMSS</span>). Введите <span className="font-mono">started_at</span> вручную, чтобы запустить транскрибацию и оценку качества.
            </p>
          </div>

          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs border-y border-slate-100 py-3">
            <div>
              <dt className="text-[11px] text-slate-400">Длительность</dt>
              <dd className="font-semibold text-slate-800 tabular-nums mt-0.5">
                {`${Math.floor((call.duration_seconds || 0) / 60)}:${String(Math.round((call.duration_seconds || 0) % 60)).padStart(2, '0')}`}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Сегментов</dt>
              <dd className="font-semibold text-slate-800 tabular-nums mt-0.5">{call.segment_count || 1}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Зал</dt>
              <dd className="font-semibold text-slate-800 mt-0.5">{call.hall_id || '—'}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-400">Устройство</dt>
              <dd className="font-semibold text-slate-800 mt-0.5">{call.device_id || '—'}</dd>
            </div>
          </dl>

          {!call.audio_deleted && call.audio_url && (
            <div className="border border-slate-200 rounded-xl p-3.5 bg-slate-50/70 space-y-2">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Volume2 className="w-4 h-4 text-emerald-600" />
                <span>Прослушать запись</span>
              </div>
              <audio key={`${call.call_id}-${audioReloadKey}`} src={proxiedAudioSrc} controls className="w-full h-9 rounded-lg" preload="metadata" />
            </div>
          )}

          {userRole === 'admin' || userRole === 'manager' ? (
            <form onSubmit={handleConfirmHallStartedAt} className="space-y-3 border border-slate-200 rounded-xl p-4 bg-white" id="hall-details-confirm-form">
              <div>
                <label htmlFor="call-details-hall-started-at" className="block text-xs font-semibold text-slate-700 mb-1">
                  Дата и время начала (<span className="font-mono">started_at</span>)
                </label>
                <input
                  id="call-details-hall-started-at"
                  type="datetime-local"
                  required
                  value={hallConfirmStartedAt}
                  onChange={(e) => setHallConfirmStartedAt(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Зал (<span className="font-mono">hall_id</span>)</label>
                  <input
                    type="text"
                    value={hallConfirmHallId}
                    onChange={(e) => setHallConfirmHallId(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Устройство (<span className="font-mono">device_id</span>)</label>
                  <input
                    type="text"
                    value={hallConfirmDeviceId}
                    onChange={(e) => setHallConfirmDeviceId(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              {hallConfirmError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
                  {hallConfirmError}
                </div>
              )}

              <button
                type="submit"
                disabled={isConfirmingHall}
                className="w-full px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold transition-colors"
              >
                {isConfirmingHall ? 'Подтверждение и запуск анализа...' : 'Подтвердить started_at и запустить анализ'}
              </button>
            </form>
          ) : (
            <div className="border border-amber-200 rounded-xl p-4 bg-amber-50/70 text-xs text-amber-900">
              Подтверждение даты и времени начала записи (<span className="font-mono">started_at</span>) доступно только управляющему или администратору.
            </div>
          )}
        </div>
      </div>
    );
  }

  const isUnsuccessful = call.status !== 'completed' && STATUS_DETAILS[call.status];

  if (isUnsuccessful) {
    const details = STATUS_DETAILS[call.status];
    return (
      <div className="bg-white border border-slate-100 rounded-2xl shadow-xs overflow-hidden flex flex-col h-full text-left" id="call-details-panel">
        <div className="p-5 border-b border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-mono font-medium text-slate-400 uppercase tracking-wide">
                {call.call_id}
              </span>
              <span className={`text-[11px] px-2.5 py-0.5 rounded-full font-bold uppercase tracking-wider border ${details.colorClass}`}>
                {details.badge}
              </span>
              <span className="text-[10px] bg-slate-100 text-slate-500 px-2 py-0.5 rounded-full">
                152-ФЗ: Н/Д (Звонок не состоялся)
              </span>
              {call.tags && call.tags.length > 0 && call.tags.map((tag) => (
                <span
                  key={tag}
                  className={`text-[11px] px-2 py-0.5 rounded-full font-semibold border inline-flex items-center gap-1 shadow-3xs ${getTagBadgeStyle(tag)}`}
                >
                  <Tag className="w-3 h-3 opacity-70" />
                  <span>{tag}</span>
                </span>
              ))}
            </div>
            <h1 className="text-lg font-bold text-slate-800">
              {call.client_phone_masked || call.client_name || 'Клиент'} ↔ {resolveCallAdministratorName(call).name}
            </h1>
          </div>

          <div className="text-xs text-slate-500 font-medium">
            {new Date(effectiveCallIso).toLocaleString('ru-RU', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              timeZone: effectiveTimeZone,
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-8 flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-6">
          <div className={`p-4 rounded-full border shadow-xs animate-pulse ${details.colorClass}`}>
            <Volume2 className="w-10 h-10" />
          </div>

          <div className="space-y-2">
            <h2 className="text-base font-bold text-slate-800">
              {details.title}
            </h2>
            <p className="text-xs text-slate-500 leading-relaxed font-normal">
              {details.desc}
            </p>
          </div>

          <div className="w-full bg-slate-50 rounded-2xl p-5 border border-slate-100/80 text-left space-y-4">
            <div>
              <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">Рекомендация для администратора</span>
              <ul className="space-y-2">
                {call.recommendations && call.recommendations.length > 0 ? (
                  call.recommendations.map((rec, idx) => (
                    <li key={idx} className="text-xs text-slate-700 flex items-start gap-2 leading-relaxed">
                      <span className="w-4 h-4 rounded-full bg-blue-100 text-blue-700 font-bold flex items-center justify-center shrink-0 text-[10px] mt-0.5">!</span>
                      <span>{rec}</span>
                    </li>
                  ))
                ) : (
                  <li className="text-xs text-slate-500">Рекомендаций нет</li>
                )}
              </ul>
            </div>

            {/* Quick Tagging for Unsuccessful Calls */}
            <div className="pt-3 border-t border-slate-200/60">
              <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-2">Теги вызова:</span>
              <div className="flex flex-wrap gap-1.5 mb-2.5">
                {call.tags && call.tags.length > 0 ? (
                  call.tags.map((tag) => (
                    <span
                      key={tag}
                      className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-md border ${getTagBadgeStyle(tag)}`}
                    >
                      <span>{tag}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveTag(tag)}
                        disabled={isTagSubmitting}
                        className="hover:opacity-70 p-0.5"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))
                ) : (
                  <span className="text-[11px] text-slate-400 italic">Теги не установлены</span>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {['Перезвонить', 'Спам', 'Жалоба', 'Срочно'].map((preset) => {
                  const hasTag = call.tags?.includes(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => hasTag ? handleRemoveTag(preset) : handleAddTag(preset)}
                      disabled={isTagSubmitting}
                      className={`text-[11px] font-medium px-2 py-0.5 rounded-md border transition-all ${
                        hasTag ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-700 hover:bg-slate-50 border-slate-200'
                      }`}
                    >
                      {hasTag ? `✓ ${preset}` : `+ ${preset}`}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-100 rounded-2xl shadow-xs overflow-hidden flex flex-col h-full text-left" id="call-details-panel">
      {/* Detail Header */}
      <div className="p-5 border-b border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-1.5">
            <span className="text-xs font-mono font-medium text-slate-400 uppercase tracking-wide">
              {call.call_id}
            </span>

            {(call.is_demo || call.call_id.startsWith('megafon-call-8910')) && (
              <span className="text-[11px] bg-amber-100 text-amber-900 border border-amber-300 px-2.5 py-0.5 rounded-full font-bold">
                Демо-образец
              </span>
            )}

            {/* Model Badge & Analysis Source Indicator */}
            <span className="text-[11px] bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full font-semibold">
              {call.model_used || 'GigaChat:Lite'}
            </span>

            {(() => {
              const isTemplateSource = call.summary_source === 'template' || Boolean(call.fallback_reason);
              const shortModelName = (call.model_used || 'GigaChat:Lite').replace(/^GigaChat:/i, '');
              return isTemplateSource ? (
                <span
                  id={`analysis-source-badge-${call.call_id}`}
                  className="text-[11px] bg-amber-100 text-amber-900 border border-amber-300 px-2.5 py-0.5 rounded-full font-bold inline-flex items-center gap-1"
                  title={
                    call.fallback_reason
                      ? `Анализ выполнен локальным резервом: ${call.fallback_reason}`
                      : 'Анализ выполнен локальным резервным шаблоном'
                  }
                >
                  <AlertTriangle className="w-3 h-3 text-amber-700 shrink-0" />
                  <span>Анализ: резервный шаблон</span>
                </span>
              ) : (
                <span
                  id={`analysis-source-badge-${call.call_id}`}
                  className="text-[11px] bg-indigo-50 text-indigo-700 border border-indigo-200 px-2.5 py-0.5 rounded-full font-semibold inline-flex items-center gap-1"
                  title={`Анализ выполнен языковой моделью ${call.model_used || 'GigaChat:Lite'}`}
                >
                  <Sparkles className="w-3 h-3 text-indigo-600 shrink-0" />
                  <span>Анализ: модель {shortModelName}</span>
                </span>
              );
            })()}

            {/* Visual Indicator (Badge) статуса записи из JSON-анализа ИИ */}
            {bookingStatusConfig && (
              <span 
                id={`booking-status-badge-${call.call_id}`}
                className={`text-[11px] px-2.5 py-0.5 rounded-full font-bold inline-flex items-center gap-1 border transition-all ${bookingStatusConfig.badgeClass}`}
                title={`Результат анализа ИИ: ${bookingStatusConfig.desc}`}
              >
                <bookingStatusConfig.icon className="w-3.5 h-3.5 shrink-0" />
                <span>{bookingStatusConfig.label}</span>
              </span>
            )}

            {/* 152-FZ Consent Pill */}
            {call.consent_status === 'active' ? (
              <span className="text-[11px] bg-emerald-100 text-emerald-900 border border-emerald-300 px-2 py-0.5 rounded-full font-semibold inline-flex items-center gap-1">
                <ShieldCheck className="w-3 h-3 text-emerald-700" /> Согласие 152-ФЗ активно
              </span>
            ) : call.consent_status === 'revoked' ? (
              <span className="text-[11px] bg-rose-100 text-rose-800 border border-rose-200 px-2 py-0.5 rounded-full font-semibold">
                Согласие отозвано
              </span>
            ) : (
              <span className="text-[11px] bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full">
                Н/Д
              </span>
            )}

            {/* Loyalty indicator */}
            {call.consent_purposes?.includes('loyalty_program') && (
              <span className="text-[11px] bg-pink-50 text-pink-700 border border-pink-200 px-2 py-0.5 rounded-full font-semibold inline-flex items-center gap-0.5">
                <HeartHandshake className="w-3 h-3" /> Программа лояльности
              </span>
            )}

            {/* Token count */}
            <span className="text-[11px] bg-amber-50 text-amber-700 border border-amber-200 px-2 py-0.5 rounded-full font-mono font-medium inline-flex items-center gap-1">
              <Zap className="w-3 h-3 text-amber-500" />
              {(call.tokens_used?.total_tokens || 1200).toLocaleString('ru-RU')} токенов
            </span>

            {/* Manager Tags Badges in Header */}
            {call.tags && call.tags.length > 0 && call.tags.map((tag) => (
              <span
                key={tag}
                className={`text-[11px] px-2 py-0.5 rounded-full font-semibold border inline-flex items-center gap-1 shadow-3xs ${getTagBadgeStyle(tag)}`}
                title={`Тег менеджера: ${tag}`}
              >
                <Tag className="w-3 h-3 opacity-70" />
                <span>{tag}</span>
              </span>
            ))}
          </div>

          <h1 className="text-lg font-bold text-slate-800">
            {call.source === 'hall'
              ? `${call.original_filename || call.client_name || 'Зальная запись'} · ${
                  call.hall_source === 'petlichka'
                    ? 'Петличка'
                    : call.hall_source === 'pc_recorder'
                    ? 'ПК-рекордер'
                    : 'Диктофон'
                }`
              : `${call.client_phone_masked || call.client_name || 'Клиент'} ↔ ${resolveCallAdministratorName(call).name}`}
          </h1>
          <div className="mt-1 text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 tabular-nums">
            <span
              id="call-details-local-time"
              className="font-medium text-slate-600"
              title={`Часовой пояс салона: ${effectiveTimeZone}${call.started_at_local ? ` (${call.started_at_local})` : ''}`}
            >
              {new Date(effectiveCallIso).toLocaleString('ru-RU', {
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: effectiveTimeZone,
              })}
            </span>
            {call.source === 'hall' && (
              <>
                <span className="text-slate-300">·</span>
                <span className="font-semibold text-teal-800">
                  Источник: {getHallSourceLabel(call.hall_source)}
                </span>
                {call.hall_id && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>hall_id: <span className="font-mono text-slate-700">{call.hall_id}</span></span>
                  </>
                )}
                {call.device_id && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>device_id: <span className="font-mono text-slate-700">{call.device_id}</span></span>
                  </>
                )}
                {call.role_source && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>role_source: <span className="font-mono text-slate-700">{getHallRoleSourceLabel(call.role_source)}</span></span>
                  </>
                )}
                {typeof call.duration_seconds === 'number' && call.duration_seconds > 0 && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>
                      Длительность:{' '}
                      <span className="font-mono text-slate-700">
                        {Math.floor(call.duration_seconds / 60)} мин {call.duration_seconds % 60} с
                      </span>
                    </span>
                  </>
                )}
                {typeof call.file_size_bytes === 'number' && call.file_size_bytes > 0 && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>
                      Размер: <span className="font-mono text-slate-700">{formatFileSizeHuman(call.file_size_bytes)}</span>
                    </span>
                  </>
                )}
                {call.segment_count && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span>Сегментов: {call.segment_count}</span>
                  </>
                )}
                {call.hall_pair_sync_method === 'control_marker' && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      className="font-mono text-emerald-700"
                      title="Ось времени rx2 выровнена по фразе «контрольная отметка»"
                    >
                      Синхр.: контрольная отметка ({(call.hall_pair_sync_offset_sec || 0) >= 0 ? '+' : ''}
                      {call.hall_pair_sync_offset_sec || 0}с)
                    </span>
                  </>
                )}
                {call.hall_missing_pair_track && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      id={`missing-pair-indicator-${call.call_id}`}
                      className="font-semibold text-amber-800"
                      title="Парный трек ПК-рекордера не поступил за отведённое время — оценка не выставляется"
                    >
                      {call.hall_missing_pair_note || 'второй трек не получен'}
                      {call.hall_record_class ? ` (${call.hall_record_class})` : ''}
                    </span>
                  </>
                )}
                {call.hall_format_conflict && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      id={`format-conflict-indicator-${call.call_id}`}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] font-semibold bg-amber-50 text-amber-800 border-amber-300"
                      title="В одну и ту же минуту поступили треки обоих форматов ПК-рекордера (_mix и _rx1/_rx2). Проверьте настройку ноутбука ресепшена."
                    >
                      <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                      <span>{call.hall_format_conflict_warning || 'конфликт форматов в одной минуте'}</span>
                    </span>
                  </>
                )}
                {call.hall_pair_status === 'waiting_pair' && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="font-semibold text-sky-700">
                      {call.transcription_status || 'Ожидает парный трек'}
                    </span>
                  </>
                )}
                {typeof call.stt_billed_seconds === 'number' && call.stt_billed_seconds > 0 && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono" title="Суммарная тарифицированная длительность по каналам STT">
                      STT: {(call.stt_billed_seconds / 3600).toFixed(2)} ч
                      {call.stt_channels_count === 2 ? ' (2 кан.)' : ''}
                    </span>
                  </>
                )}
                {call.transcript_incomplete && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      id={`incomplete-transcript-indicator-${call.call_id}`}
                      className="font-semibold text-amber-800"
                      title="Часть сегментов не удалось расшифровать после повторных попыток"
                    >
                      Неполная стенограмма
                    </span>
                  </>
                )}
                {isHallCoverageViewer && call.hall_coverage && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      className="font-mono"
                      title={`Доля записи с распознанной речью (порог паузы покрытия > ${call.hall_coverage.gapThresholdMinutes} мин). Только метаданные — не влияет на оценку и класс.`}
                    >
                      Покрытие: {call.hall_coverage.coveragePct}% (
                      {(call.hall_coverage.coveredSeconds / 3600).toFixed(1)} ч из{' '}
                      {(call.hall_coverage.expectedDurationSeconds / 3600).toFixed(1)} ч)
                    </span>
                  </>
                )}
                {isHallCoverageViewer &&
                  (call.hall_coverage_incomplete || call.hall_coverage?.incompleteShiftCoverage) && (
                    <>
                      <span className="text-slate-300">·</span>
                      <span
                        id={`incomplete-coverage-indicator-${call.call_id}`}
                        className="font-semibold text-amber-800"
                        title="Суммарные паузы покрытия превышают порог длительности записи (вероятна подзарядка передатчика). Только метаданные — оценка и класс не снижаются."
                      >
                        {call.hall_coverage_incomplete_label ||
                          call.hall_coverage?.incompleteLabel ||
                          'неполное покрытие смены'}
                      </span>
                    </>
                  )}
                {isHallCoverageViewer &&
                  !call.hall_coverage_incomplete &&
                  !call.hall_coverage?.incompleteShiftCoverage &&
                  call.hall_coverage?.managerOnlyPauseDetected && (
                    <>
                      <span className="text-slate-300">·</span>
                      <span
                        id={`manager-channel-pause-indicator-${call.call_id}`}
                        className="font-medium text-amber-700"
                        title="Пауза покрытия зафиксирована только на канале Менеджера (канал Гостя продолжал запись) — запись в целом не помечена как неполная."
                      >
                        пауза покрытия (канал Менеджера:{' '}
                        {call.hall_coverage.channels?.manager.pauses.length || 0})
                      </span>
                    </>
                  )}
                {isHallNoSpeech && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      id={`hall-no-speech-badge-${call.call_id}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold bg-slate-100 text-slate-700 border-slate-300"
                      title="Аудиозапись не содержит разборчивой речи — оценка качества менеджера не проводилась"
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                      <span>Речь не обнаружена</span>
                    </span>
                  </>
                )}
                {hallClassMeta && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span
                      id={`hall-class-indicator-${call.call_id}`}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold ${hallClassMeta.badgeClass}`}
                      title={`Шкала классов зальных записей: ${hallClassMeta.code} — ${hallClassMeta.label}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${hallClassMeta.dotClass}`} />
                      <span>
                        {hallClassMeta.code} · {hallClassMeta.label}
                      </span>
                    </span>
                  </>
                )}
                {call.audio_sha256 && (
                  <>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono">SHA-256: {call.audio_sha256.slice(0, 12)}…</span>
                  </>
                )}
              </>
            )}
          </div>
          {call.source === 'hall' && call.hall_format_conflict && (
            <div
              id={`hall-format-conflict-banner-${call.call_id}`}
              className="mt-2 px-3 py-2 rounded-lg border border-amber-300 bg-amber-50/90 text-[12px] text-amber-900 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">
                  Предупреждение: {call.hall_format_conflict_warning || 'конфликт форматов в одной минуте'}.
                </span>{' '}
                В одной минуте поступили файлы моно-микса (<span className="font-mono">_mix</span>) и раздельных каналов (<span className="font-mono">_rx1/_rx2</span>). Каждый трек обработан независимо по своему правилу — проверьте конфигурацию ноутбука ресепшена.
              </div>
            </div>
          )}
          {call.source === 'hall' && call.status === 'processing' && (
            <div
              id={`hall-live-progress-${call.call_id}`}
              className="mt-2.5 rounded-lg border border-sky-200 bg-sky-50/80 px-3 py-2 text-xs text-sky-900 flex items-center gap-2"
            >
              <RefreshCw className="w-3.5 h-3.5 text-sky-600 animate-spin shrink-0" />
              <span className="font-semibold">
                {call.transcription_status || 'Зальная запись: выполняется обработка…'}
              </span>
              <span className="text-[11px] text-sky-700 ml-auto">обновляется автоматически</span>
            </div>
          )}
          {call.source === 'hall' && call.role_confidence === 'low' && (
            <div
              id={`hall-role-low-banner-${call.call_id}`}
              className="mt-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Требует проверки: роли не разделены</div>
                <div className="text-[11px] text-amber-800 mt-0.5">
                  Стенограмма записана в один канал с низкой уверенностью разделения ролей Менеджер/Гость (role_confidence: low). Оценка по критериям не выставляется — проверьте запись вручную.
                </div>
              </div>
            </div>
          )}
          {call.source === 'hall' && isHallCoverageViewer && call.hall_coverage && (
            <div
              id={`hall-coverage-pauses-${call.call_id}`}
              className={`mt-2.5 rounded-lg border px-3 py-2.5 text-[11px] text-slate-700 space-y-1.5 ${
                call.hall_coverage_incomplete || call.hall_coverage.incompleteShiftCoverage
                  ? 'border-amber-300 bg-amber-50/70'
                  : 'border-slate-200 bg-slate-50/70'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-900">
                    Покрытие записи: {call.hall_coverage.coveragePct}%
                  </span>
                  <span className="font-mono text-slate-600 tabular-nums">
                    ({(call.hall_coverage.coveredSeconds / 3600).toFixed(1)} ч из{' '}
                    {(call.hall_coverage.expectedDurationSeconds / 3600).toFixed(1)} ч)
                  </span>
                  {(call.hall_coverage_incomplete || call.hall_coverage.incompleteShiftCoverage) && (
                    <span className="px-1.5 py-0.5 rounded border border-amber-300 bg-amber-100 text-amber-900 font-semibold text-[10px]">
                      {call.hall_coverage_incomplete_label ||
                        call.hall_coverage.incompleteLabel ||
                        'неполное покрытие смены'}
                    </span>
                  )}
                </div>
                <span className="text-[10px] text-slate-500">
                  Видно только управляющему/админу · не снижает оценку и не меняет класс
                </span>
              </div>
              {call.hall_coverage.hasAnyPauses ? (
                call.hall_coverage.perChannelMonitored && call.hall_coverage.channels ? (
                  <div className="space-y-0.5 tabular-nums">
                    {call.hall_coverage.channels.manager.pauses.length > 0 && (
                      <div>
                        <span className="font-medium text-slate-800">Паузы — канал Менеджера</span>{' '}
                        <span className="text-slate-500">
                          (покрытие {call.hall_coverage.channels.manager.coveragePct}%):
                        </span>{' '}
                        {call.hall_coverage.channels.manager.pauses
                          .map(
                            (p) =>
                              `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`
                          )
                          .join(', ')}
                      </div>
                    )}
                    {call.hall_coverage.channels.guest.pauses.length > 0 && (
                      <div>
                        <span className="font-medium text-slate-800">Паузы — канал Гостя</span>{' '}
                        <span className="text-slate-500">
                          (покрытие {call.hall_coverage.channels.guest.coveragePct}%):
                        </span>{' '}
                        {call.hall_coverage.channels.guest.pauses
                          .map(
                            (p) =>
                              `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`
                          )
                          .join(', ')}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="tabular-nums">
                    <span className="font-medium text-slate-800">Интервалы пауз (&gt;{call.hall_coverage.gapThresholdMinutes} мин): </span>
                    {call.hall_coverage.pauses
                      .map(
                        (p) =>
                          `${p.startTimecode}–${p.endTimecode} (${Math.round(p.durationSec / 60)} мин)`
                      )
                      .join(', ')}
                  </div>
                )
              ) : (
                <div className="text-slate-500">
                  Непрерывных пауз покрытия длиннее {call.hall_coverage.gapThresholdMinutes} мин не обнаружено.
                </div>
              )}
            </div>
          )}
          {call.source === 'hall' && !isHallNoSpeech && call.hall_consultation && (
            <div
              id={`hall-consultation-card-${call.call_id}`}
              className="mt-3 rounded-xl border border-slate-200 bg-white p-3.5 text-xs text-slate-700 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-slate-900">Консультация в зале</span>
                  {hallClassMeta && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold ${hallClassMeta.badgeClass}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${hallClassMeta.dotClass}`} />
                      {hallClassMeta.code} — {hallClassMeta.label}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2.5 text-[11px] text-slate-500">
                  {call.hall_consultation.manager_name &&
                    call.hall_consultation.manager_name !== 'не указано' && (
                      <span>Менеджер: <strong className="text-slate-800">{call.hall_consultation.manager_name}</strong></span>
                    )}
                  {typeof call.hall_consultation.overall_score === 'number' && (
                    <span className="font-mono font-bold text-slate-900">
                      Итоговый балл: {call.hall_consultation.overall_score}/10
                    </span>
                  )}
                  <span>
                    Роли:{' '}
                    {call.hall_consultation.role_confidence === 'high'
                      ? 'высокая точность'
                      : call.hall_consultation.role_confidence === 'medium'
                      ? 'средняя точность'
                      : 'требует проверки'}
                  </span>
                </div>
              </div>

              {/* Выделенные ключевые блоки: Итог консультации и Персональные детали */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/40 p-2.5">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-800 mb-0.5">
                    Итог консультации
                  </div>
                  <div className="text-xs font-semibold text-slate-900">
                    {call.hall_consultation.summary.consultation_outcome || 'не озвучено'}
                  </div>
                </div>
                <div className="rounded-lg border border-indigo-200/80 bg-indigo-50/40 p-2.5">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-800 mb-0.5">
                    Персональные детали (для мастера и CRM)
                  </div>
                  <div className="text-xs text-slate-800">
                    {call.hall_consultation.summary.personal_details || 'не озвучено'}
                  </div>
                </div>
              </div>

              {/* Остальные параметры резюме (все 8 параметров блока «Консультация») */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[11px] bg-slate-50/70 rounded-lg p-2.5 border border-slate-100">
                <div>
                  <span className="font-medium text-slate-500">1. Услуга / интерес гостя: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.service_interest || 'не озвучено'}</span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">2. Возражения и сомнения: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.objections || 'не озвучено'}</span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">3. Что пообещал менеджер: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.manager_promises || '—'}</span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">4. Упомянутые услуги и цены: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.mentioned_services_prices || 'не озвучено'}</span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">5. Предложенные допы: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.offered_upsells || 'не озвучено'}</span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">6. Настроение гостя: </span>
                  <span className="text-slate-800">{call.hall_consultation.summary.guest_mood || 'не озвучено'}</span>
                </div>
              </div>

              {/* Критерии K1–K8 с баллами и цитатами с таймкодом и ролью */}
              {Array.isArray(call.hall_consultation.criteria) && call.hall_consultation.criteria.length > 0 && (
                <div className="border-t border-slate-200 pt-2.5 space-y-2" id={`hall-criteria-k1-k8-${call.call_id}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                      Критерии зальной консультации (K1–K8)
                    </span>
                    <span className="text-[10px] text-slate-500">
                      Цитаты с привязкой к роли и таймкоду стенограммы
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {call.hall_consultation.criteria.map((crit) => {
                      const rawQuote = (crit.quote || '').trim();
                      // Поиск таймкода и роли в стенограмме, если в самой цитате их нет
                      let quoteTimecode: string | null = null;
                      let quoteRole: string | null = null;
                      if (rawQuote) {
                        const directTc = rawQuote.match(/(\[\d{1,3}:\d{2}(?::\d{2})?\])/);
                        if (directTc) quoteTimecode = directTc[1];
                        const directRole = rawQuote.match(/\b(Менеджер|Гость):/i);
                        if (directRole) quoteRole = directRole[1];
                        if (!quoteTimecode || !quoteRole) {
                          const normQ = rawQuote.toLowerCase().replace(/[«»"']/g, '').slice(0, 40);
                          const matchedLine = parsedTranscriptLines.find((l) =>
                            l.toLowerCase().includes(normQ)
                          );
                          if (matchedLine) {
                            const lineTc = matchedLine.match(/^(\[\d{1,3}:\d{2}(?::\d{2})?\])/);
                            const lineRole = matchedLine.match(/\b(Менеджер|Гость):/i);
                            if (!quoteTimecode && lineTc) quoteTimecode = lineTc[1];
                            if (!quoteRole && lineRole) quoteRole = lineRole[1];
                          }
                        }
                      }
                      const scoreVal = typeof crit.score === 'number' ? crit.score : null;
                      const scoreBadgeClass =
                        scoreVal === null
                          ? 'bg-slate-100 text-slate-600 border-slate-200'
                          : scoreVal >= 8
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : scoreVal >= 5
                          ? 'bg-amber-50 text-amber-800 border-amber-200'
                          : 'bg-rose-50 text-rose-800 border-rose-200';
                      return (
                        <div
                          key={crit.id}
                          className="rounded-lg border border-slate-200/80 bg-slate-50/40 p-2.5 space-y-1"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="text-[11px] font-semibold text-slate-900">
                              <span className="font-mono text-slate-500 mr-1">{crit.id}</span>
                              {crit.name}
                            </div>
                            <span className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border shrink-0 ${scoreBadgeClass}`}>
                              {scoreVal !== null ? `${scoreVal}/10` : 'н/п'}
                            </span>
                          </div>
                          {crit.comment && (
                            <p className="text-[11px] text-slate-600 leading-snug">{crit.comment}</p>
                          )}
                          {rawQuote && (
                            <div className="text-[10.5px] text-slate-700 bg-white border border-slate-200/70 rounded px-2 py-1 italic">
                              {(quoteTimecode || quoteRole) && (
                                <span className="not-italic font-mono text-[10px] text-slate-500 mr-1.5">
                                  {quoteTimecode ? `${quoteTimecode} ` : ''}
                                  {quoteRole ? `${quoteRole}:` : ''}
                                </span>
                              )}
                              «{rawQuote}»
                            </div>
                          )}
                          {crit.requires_verification && (
                            <div className="text-[10px] font-semibold text-amber-800 inline-flex items-center gap-1">
                              <AlertTriangle className="w-3 h-3 text-amber-600" />
                              Требует проверки (цитата не подтверждена)
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {call.hall_consultation.mistakes.length > 0 && (
                <div className="border-t border-slate-200 pt-2 space-y-1">
                  <div className="text-[11px] font-semibold text-rose-700">
                    Замечания аудитора ({call.hall_consultation.mistakes.length}):
                  </div>
                  {call.hall_consultation.mistakes.map((m, idx) => (
                    <div key={idx} className="text-[11px] text-slate-700">
                      <span className="font-medium text-slate-900">{m.title}</span>
                      {m.quote ? <span className="text-slate-500"> · «{m.quote}»</span> : null}
                      {m.fix ? <span className="text-emerald-700"> → {m.fix}</span> : null}
                    </div>
                  ))}
                </div>
              )}

              {/* 152-ФЗ регламентная строка хранения (динамически из TTL-настроек/ENV) */}
              <div
                id={`hall-ttl-reglament-${call.call_id}`}
                className="border-t border-slate-200 pt-2 text-[10.5px] text-slate-500 flex items-center gap-1.5"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>152-ФЗ: {ttlReglamentText}.</span>
              </div>
            </div>
          )}
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2">
          {/* GigaChat Reanalyze Button with Model Dropdown */}
          <ReanalyzeButton
            callId={call.call_id}
            currentModel={call.model_used}
            currentSttEngine={call.transcription_engine}
            activeSttModel={activeSttModel}
            hasAudio={Boolean(call.audio_url && !call.audio_deleted)}
            isNoSpeechRecord={isHallNoSpeech}
            onReanalyzed={(updated) => {
              if (updated.summary_source === 'model') {
                setReanalyzeError(null);
              }
              if (onCallUpdated) onCallUpdated(updated);
            }}
            onError={(msg) => setReanalyzeError(msg)}
            userRole={userRole}
          />

          {/* AI Next Steps Toolbar Button */}
          <button
            onClick={handleGenerateNextSteps}
            disabled={generatingNextSteps || !call.transcript || isHallNoSpeech}
            id="btn-generate-next-steps"
            className={`text-xs font-semibold px-3.5 py-1.5 rounded-lg border flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              generatingNextSteps
                ? 'bg-purple-100 text-purple-800 border-purple-300 animate-pulse'
                : currentNextStepsItems.length > 0
                ? 'bg-purple-50 hover:bg-purple-100 text-purple-800 border-purple-200'
                : 'bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white border-transparent shadow-xs'
            }`}
            title={
              isHallNoSpeech
                ? 'Недоступно для записи без разборчивой речи'
                : "Использовать ИИ для формирования отдельного списка 'Next Steps' (следующих шагов) для администратора"
            }
          >
            <Sparkles className={`w-3.5 h-3.5 ${generatingNextSteps ? 'animate-spin text-purple-600' : currentNextStepsItems.length > 0 ? 'text-purple-600' : 'text-purple-200'}`} />
            <span>
              {generatingNextSteps
                ? 'Генерация Next Steps...'
                : currentNextStepsItems.length > 0
                ? `Next Steps (${completedCount}/${currentNextStepsItems.length})`
                : 'Next Steps (ИИ)'}
            </span>
          </button>

          {/* Clarify Context with GigaChat Button */}
          <button
            onClick={scrollToClarify}
            disabled={!call.transcript || isHallNoSpeech}
            id="btn-clarify-context-gigachat"
            className={`text-xs font-semibold px-3.5 py-1.5 rounded-lg border flex items-center gap-1.5 transition-all cursor-pointer shadow-3xs disabled:opacity-45 disabled:cursor-not-allowed ${
              isClarifying
                ? 'bg-rose-100 text-rose-800 border-rose-300 animate-pulse'
                : call.context_clarifications && call.context_clarifications.length > 0
                ? 'bg-rose-50 hover:bg-rose-100 text-rose-900 border-rose-200'
                : 'bg-gradient-to-r from-rose-50 via-white to-amber-50 hover:bg-rose-100 text-rose-900 border-rose-200'
            }`}
            title={
              isHallNoSpeech
                ? 'Недоступно для записи без разборчивой речи'
                : 'Отправить дополнительный вопрос по конкретному звонку в GigaChat для получения уточненной выжимки или проверки фактов'
            }
          >
            <MessageSquareQuote className="w-3.5 h-3.5 text-rose-600" />
            <span>Уточнить контекст у ИИ</span>
            {call.context_clarifications && call.context_clarifications.length > 0 && (
              <span className="text-[10px] bg-rose-200/80 text-rose-900 font-bold px-1.5 py-0.2 rounded-full border border-rose-300">
                {call.context_clarifications.length}
              </span>
            )}
          </button>

          <button
            onClick={handleVk}
            disabled={sendingVk || call.status !== 'completed' || isHallNoSpeech}
            className={`text-xs font-medium px-3.5 py-1.5 rounded-lg border flex items-center gap-1.5 transition-all disabled:opacity-45 disabled:cursor-not-allowed ${
              sentVk 
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200' 
                : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
            }`}
          >
            {sentVk ? <Check className="w-3.5 h-3.5" /> : <MessageCircle className="w-3.5 h-3.5 text-sky-500" />}
            {sentVk ? 'Отправлено в VK' : 'ВКонтакте (152-ФЗ)'}
          </button>

          {/* 152-ФЗ Export Suite (PDF / CSV) */}
          <div className="flex items-center rounded-lg border border-slate-200 bg-white p-0.5 shadow-3xs" id="export-actions-group">
            {/* PDF Export Button */}
            <button
              onClick={() => handleExport('pdf')}
              disabled={exportingFormat !== null}
              id="export-pdf-report-btn"
              className={`text-xs font-medium px-3 py-1.5 rounded-md flex items-center gap-1.5 transition-all ${
                exportSuccessFormat === 'pdf'
                  ? 'bg-emerald-50 text-emerald-800 font-semibold'
                  : 'text-slate-700 hover:text-indigo-900 hover:bg-slate-50'
              }`}
              title="Экспорт официального отчета аудита оператора в PDF (А4, с графиками и подписью управляющего, 152-ФЗ)"
            >
              {exportingFormat === 'pdf' ? (
                <Zap className="w-3.5 h-3.5 text-amber-500 animate-spin" />
              ) : exportSuccessFormat === 'pdf' ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <FileText className="w-3.5 h-3.5 text-rose-600" />
              )}
              <span>{exportingFormat === 'pdf' ? 'Создание PDF...' : exportSuccessFormat === 'pdf' ? 'PDF скачан' : 'PDF'}</span>
            </button>

            <div className="h-4 w-px bg-slate-200 mx-0.5" />

            {/* CSV Export Button */}
            <button
              onClick={() => handleExport('csv')}
              disabled={exportingFormat !== null}
              id="export-csv-report-btn"
              className={`text-xs font-medium px-3 py-1.5 rounded-md flex items-center gap-1.5 transition-all ${
                exportSuccessFormat === 'csv'
                  ? 'bg-emerald-50 text-emerald-800 font-semibold'
                  : 'text-slate-700 hover:text-emerald-900 hover:bg-slate-50'
              }`}
              title="Экспорт детального отчета в CSV формат для Excel/CRM (с маскированием данных по 152-ФЗ)"
            >
              {exportingFormat === 'csv' ? (
                <Zap className="w-3.5 h-3.5 text-amber-500 animate-spin" />
              ) : exportSuccessFormat === 'csv' ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
              )}
              <span>{exportingFormat === 'csv' ? 'Создание CSV...' : exportSuccessFormat === 'csv' ? 'CSV скачан' : 'CSV (152-ФЗ)'}</span>
            </button>
          </div>

          {/* Delete Call Button for Admin & Manager */}
          {onDeleteCall && (userRole === 'admin' || userRole === 'manager') && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`Вы уверены, что хотите удалить звонок ${call.call_id} из базы данных?`)) {
                  onDeleteCall(call.call_id);
                }
              }}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 flex items-center gap-1.5 transition-all cursor-pointer shadow-3xs"
              title="Удалить запись звонка"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-600" />
              <span>Удалить</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 grid grid-cols-1 lg:grid-cols-12 gap-6">
        {(reanalyzeError || call.summary_source === 'template' || call.fallback_reason) && (() => {
          const effectiveReason = (reanalyzeError || call.fallback_reason || '').trim();
          const isPreservedModelOnRetryError = Boolean(reanalyzeError && call.summary_source === 'model');
          const isShortOrEmptyFallback =
            !reanalyzeError &&
            Boolean(call.fallback_reason) &&
            /<\s*10\s*сек|0\s*сек|автоответчик|очередь|не дошёл до менеджера|пустая стенограмма/i.test(
              call.fallback_reason || ''
            );

          const isMissingKeyError =
            /ключ\s+отсутств|не\s+настроен|невалид\w*\s+ключ|unauthorized|401|403|invalid.*key|auth.*key|missing_key/i.test(
              effectiveReason
            );
          const isJsonFormatError =
            !isMissingKeyError &&
            /ошибка\s+формата|некорректн\w*\s+json|json\.parse|unexpected\s+token|unterminated\s+string|syntaxerror|систематический\s+дефект\s+json|в\s+позиции/i.test(
              effectiveReason
            );

          let headlineText = '';
          let detailText = '';

          if (isShortOrEmptyFallback) {
            headlineText = `Анализ выполнен резервным шаблоном (${call.fallback_reason}).`;
          } else if (isPreservedModelOnRetryError) {
            headlineText = isJsonFormatError
              ? 'Модель вернула некорректный JSON, повторите пересчёт'
              : isMissingKeyError
              ? 'Пересчёт не выполнен: ключ авторизации GigaChat отсутствует или недействителен'
              : 'Пересчёт не выполнен — сохранён предыдущий анализ модели';
            const savedAtSource = call.last_retry_at || effectiveCallIso;
            const savedAtLabel = savedAtSource
              ? new Date(savedAtSource).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: effectiveTimeZone })
              : null;
            const baseDetail = `Причина: ${effectiveReason}. Предыдущий успешный результат модели сохранён без изменений${
              savedAtLabel ? ` (отметка времени: ${savedAtLabel})` : ''
            }.`;
            detailText = isMissingKeyError
              ? `${baseDetail} Проверьте ключ авторизации GigaChat в настройках и нажмите «Повторить пересчёт».`
              : baseDetail;
          } else {
            headlineText = isJsonFormatError
              ? 'Модель вернула некорректный JSON, повторите пересчёт'
              : `Анализ выполнен резервным генератором, модель недоступна: ${
                  effectiveReason || 'модель GigaChat не вернула валидный ответ'
                }`;
            detailText = isJsonFormatError
              ? `Реальная ошибка: ${effectiveReason}. Текущие резюме, ошибки и рекомендации сформированы локальным шаблонным резервом.`
              : isMissingKeyError
              ? 'Текущие резюме, ошибки и рекомендации сформированы локальным шаблонным резервом, а не языковой моделью. Проверьте ключ авторизации GigaChat в настройках и нажмите «Повторить пересчёт».'
              : `Причина: ${effectiveReason || 'сбой обращения к модели GigaChat'}. Текущие резюме, ошибки и рекомендации сформированы локальным шаблонным резервом — повторите пересчёт.`;
          }

          const canRetryFromBanner = userRole !== 'viewer' && userRole !== 'operator';

          return (
            <div
              id="fallback-analysis-banner"
              className={`lg:col-span-12 rounded-xl p-4 text-xs flex items-start justify-between gap-3 border ${
                isShortOrEmptyFallback
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-rose-50 border-rose-300 text-rose-900'
              }`}
            >
              <div className="flex items-start gap-3">
                <AlertTriangle
                  className={`w-5 h-5 shrink-0 mt-0.5 ${
                    isShortOrEmptyFallback ? 'text-amber-600' : 'text-rose-600'
                  }`}
                />
                <div className="space-y-1">
                  <p className="font-bold">{headlineText}</p>
                  {detailText && <p className="text-[11px] opacity-90">{detailText}</p>}
                </div>
              </div>
              {!isShortOrEmptyFallback && canRetryFromBanner && (
                <button
                  type="button"
                  id="banner-retry-reanalyze-btn"
                  onClick={handleBannerRetry}
                  disabled={retryingFromBanner}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${retryingFromBanner ? 'animate-spin' : ''}`} />
                  <span>{retryingFromBanner ? 'Пересчёт...' : 'Повторить пересчёт'}</span>
                </button>
              )}
            </div>
          );
        })()}

        {vkError && (
          <div className="lg:col-span-12 bg-rose-50 border border-rose-200 rounded-xl p-4 text-xs text-rose-800 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Ошибка отправки в VK:</p>
              <p className="mt-0.5">{vkError}</p>
            </div>
          </div>
        )}

        {exportError && (
          <div className="lg:col-span-12 bg-rose-50 border border-rose-200 rounded-xl p-4 text-xs text-rose-800 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Ошибка экспорта отчета:</p>
              <p className="mt-0.5">{exportError}</p>
            </div>
          </div>
        )}

        {/* Left column (Analysis & Recommendations) */}
        <div className="lg:col-span-7 space-y-5">
          {isHallNoSpeech ? (
            <div
              id={`hall-no-speech-card-${call.call_id}`}
              className="rounded-2xl border border-slate-200 bg-slate-50/80 p-6 space-y-4"
            >
              <div className="flex items-start gap-3">
                <div className="p-2.5 rounded-xl bg-white border border-slate-200 text-slate-500 shrink-0">
                  <Volume2 className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-bold text-slate-900">Речь не обнаружена</h3>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-200/80 text-slate-700">
                      Без оценки
                    </span>
                  </div>
                  <p className="text-sm text-slate-700 leading-relaxed">
                    Аудиозапись не содержит разборчивой речи — оценка качества менеджера не проводилась.
                  </p>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    Запись исключена из расчёта среднего балла менеджеров, резюме, Next Steps, тегов и алертов VK. Вы можете прослушать аудиозапись в плеере справа.
                  </p>
                </div>
              </div>

              {userRole === 'admin' && (
                <div className="border-t border-slate-200 pt-4 space-y-2.5">
                  {!confirmingForceNoSpeech ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-slate-500">
                        Слышите речь при прослушивании? Администратор может запустить анализ принудительно.
                      </span>
                      <button
                        type="button"
                        id={`btn-force-no-speech-reanalyze-${call.call_id}`}
                        onClick={() => setConfirmingForceNoSpeech(true)}
                        disabled={forcingNoSpeechReanalyze}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${forcingNoSpeechReanalyze ? 'animate-spin' : ''}`} />
                        <span>Пересчитать</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      id={`confirm-force-no-speech-panel-${call.call_id}`}
                      className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="text-xs text-amber-950">
                        <div className="font-semibold">Подтвердите принудительный пересчёт</div>
                        <div className="text-[11px] text-amber-800 mt-0.5">
                          Запись будет повторно отправлена на транскрибацию и анализ качества GigaChat.
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setConfirmingForceNoSpeech(false)}
                          disabled={forcingNoSpeechReanalyze}
                          className="px-3 py-1.5 rounded-lg border border-amber-300 bg-white hover:bg-amber-50 text-amber-900 text-xs font-medium cursor-pointer"
                        >
                          Отмена
                        </button>
                        <button
                          type="button"
                          id={`confirm-force-no-speech-submit-${call.call_id}`}
                          onClick={handleForceNoSpeechReanalyze}
                          disabled={forcingNoSpeechReanalyze}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${forcingNoSpeechReanalyze ? 'animate-spin' : ''}`} />
                          <span>{forcingNoSpeechReanalyze ? 'Пересчёт...' : 'Подтвердить'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="border-t border-slate-200 pt-3 text-[11px] text-slate-500 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>152-ФЗ: {ttlReglamentText}.</span>
              </div>
            </div>
          ) : (
            <>
          {/* Categorical Manager Tags Card */}
          <div className="border border-slate-200/90 rounded-2xl p-4 bg-linear-to-r from-slate-50/70 via-white to-indigo-50/20 shadow-xs space-y-3.5" id="call-tags-management-card">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="p-1.5 bg-indigo-50 text-indigo-600 rounded-lg border border-indigo-200 shadow-3xs">
                  <Tags className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                    <span>Категориальные теги звонка</span>
                    <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                      {call.tags?.length || 0}
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-500">Метки для категоризации, поиска и последующего анализа управляющим</p>
                </div>
              </div>
            </div>

            {/* Currently assigned tags */}
            <div className="flex flex-wrap items-center gap-1.5 min-h-[38px] p-2.5 bg-white rounded-xl border border-slate-200/80 shadow-3xs">
              {call.tags && call.tags.length > 0 ? (
                call.tags.map((tag) => (
                  <span
                    key={tag}
                    id={`tag-badge-${tag}`}
                    className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg border shadow-3xs transition-all ${getTagBadgeStyle(tag)}`}
                  >
                    <Tag className="w-3 h-3 opacity-70" />
                    <span>{tag}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveTag(tag)}
                      disabled={isTagSubmitting}
                      title={`Удалить тег «${tag}»`}
                      className="hover:opacity-75 hover:scale-115 transition-transform p-0.5 rounded-full cursor-pointer text-current ml-0.5"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))
              ) : (
                <span className="text-xs text-slate-400 italic flex items-center gap-1.5 py-0.5">
                  <Bookmark className="w-3.5 h-3.5 text-slate-300" />
                  Теги еще не присвоены. Выберите из частых тегов ниже или добавьте свой.
                </span>
              )}
            </div>

            {/* Quick Presets */}
            <div>
              <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                Быстрые теги (нажмите для добавления/удаления):
              </span>
              <div className="flex flex-wrap gap-1.5">
                {PRESET_TAGS.map((preset) => {
                  const isAlreadyAdded = call.tags?.includes(preset.name);
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      onClick={() => isAlreadyAdded ? handleRemoveTag(preset.name) : handleAddTag(preset.name)}
                      disabled={isTagSubmitting}
                      id={`preset-tag-btn-${preset.name}`}
                      className={`text-xs font-medium px-2.5 py-1 rounded-lg border transition-all flex items-center gap-1 cursor-pointer ${
                        isAlreadyAdded
                          ? 'bg-slate-900 text-white border-slate-900 shadow-3xs font-semibold'
                          : preset.color
                      }`}
                      title={isAlreadyAdded ? `Удалить тег «${preset.name}»` : `Добавить тег «${preset.name}»`}
                    >
                      {isAlreadyAdded ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-400" />
                          <span>{preset.name}</span>
                        </>
                      ) : (
                        <>
                          <Plus className="w-3 h-3" />
                          <span>{preset.name}</span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom Tag Input */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAddTag(customTagInput);
              }}
              className="flex items-center gap-2 pt-0.5"
            >
              <div className="relative flex-1">
                <input
                  type="text"
                  value={customTagInput}
                  onChange={(e) => setCustomTagInput(e.target.value)}
                  placeholder="Добавить свой тег (например: Предоплата, Корпоративный, Экспресс)..."
                  className="w-full text-xs bg-white border border-slate-200 rounded-lg pl-3 pr-8 py-2 text-slate-800 placeholder-slate-400 focus:outline-hidden focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/20"
                  maxLength={40}
                  disabled={isTagSubmitting}
                />
                {customTagInput && (
                  <button
                    type="button"
                    onClick={() => setCustomTagInput('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={isTagSubmitting || !customTagInput.trim()}
                id="btn-add-custom-tag"
                className="text-xs font-semibold px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg transition-all flex items-center gap-1.5 shadow-3xs shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Добавить</span>
              </button>
            </form>

            {tagError && (
              <p className="text-xs text-rose-600 font-medium">{tagError}</p>
            )}
          </div>

          {/* Summary Box */}
          <div className="border border-slate-200/80 rounded-xl p-4 bg-white shadow-3xs">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-amber-500 shrink-0" />
                <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                  Краткое содержание (Резюме диалога)
                </h3>
              </div>
              {bookingStatusConfig && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-slate-400 font-medium">Статус записи:</span>
                  <span className={`text-[11px] px-2.5 py-0.5 rounded-full font-bold inline-flex items-center gap-1 border ${bookingStatusConfig.badgeClass}`}>
                    <bookingStatusConfig.icon className="w-3.5 h-3.5 shrink-0" />
                    <span>{bookingStatusConfig.shortText}</span>
                  </span>
                </div>
              )}
            </div>

            {/* 8 обязательных параметров структурированного резюме звонка */}
            <div className="mb-4 bg-linear-to-br from-slate-50 via-white to-indigo-50/20 border border-slate-200/90 rounded-xl p-3.5 shadow-3xs space-y-3" id="structured-call-summary-8-items">
              <div className="flex items-center justify-between gap-2 flex-wrap pb-2 border-b border-slate-100">
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse"></span>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                    Обязательные параметры резюме звонка (8 пунктов)
                  </span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {verificationMeta.hasReport && (
                    verificationMeta.totalFlags > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setOpenVerifierKey((prev) =>
                            prev === 'header-summary' ? null : 'header-summary'
                          )
                        }
                        className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 inline-flex items-center gap-1 cursor-pointer transition-colors"
                        title={
                          verificationMeta.disputedItems.length > 0
                            ? verificationMeta.disputedItems.map((d) => d.summaryLine).join('\n')
                            : verificationMeta.hallucinatedCaught > 0
                            ? `Отсечено выдуманных цитат: ${verificationMeta.hallucinatedCaught}`
                            : 'Часть фактов не подтвердилась цитатой во втором проходе'
                        }
                        aria-expanded={openVerifierKey === 'header-summary'}
                      >
                        <AlertTriangle className="w-3 h-3" />
                        <span>Требует проверки ({verificationMeta.totalFlags})</span>
                        <Info className="w-3 h-3 opacity-80" />
                      </button>
                    ) : (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 inline-flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3" />
                        <span>Фактчек: подтверждено</span>
                      </span>
                    )
                  )}
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                    Регламент качества
                  </span>
                </div>
              </div>

              {/* Раскрываемый список причин верификатора по всем спорным полям и критериям */}
              {openVerifierKey === 'header-summary' && verificationMeta.disputedItems.length > 0 && (
                <div className="rounded-lg bg-amber-50/80 border border-amber-300/90 p-2.5 text-[11px] text-amber-950 space-y-2">
                  <div className="flex items-center justify-between gap-2 pb-1 border-b border-amber-200/80">
                    <span className="font-bold text-amber-900 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
                      <span>Спорные пункты верификации ({verificationMeta.disputedItems.length})</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setOpenVerifierKey(null)}
                      className="text-amber-700 hover:text-amber-900 p-0.5"
                      aria-label="Скрыть детали верификации"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <ul className="space-y-1.5">
                    {verificationMeta.disputedItems.map((item) => (
                      <li key={item.key} className="bg-white/90 border border-amber-200/80 rounded-md p-2 leading-snug">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-bold text-slate-900">{item.label}</span>
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-900">
                            {item.verdictLabel}
                          </span>
                        </div>
                        {item.rejectedQuote ? (
                          <div className="mt-1 text-[10.5px] text-slate-700">
                            <span className="font-semibold text-amber-900">Цитата не найдена в стенограмме: </span>
                            <span className="italic">«{item.rejectedQuote}»</span>
                          </div>
                        ) : item.draftValue ? (
                          <div className="mt-1 text-[10.5px] text-slate-700">
                            <span className="font-semibold text-slate-800">Не найдена цитата для: </span>
                            <span>«{item.draftValue}»</span>
                          </div>
                        ) : (
                          <div className="mt-1 text-[10.5px] text-slate-600">
                            Подтверждающая цитата в стенограмме не обнаружена.
                          </div>
                        )}
                        {item.correctedValue && (
                          <div className="mt-1 text-[10.5px] text-emerald-800">
                            <span className="font-semibold">Скорректировано на: </span>
                            <span>«{item.correctedValue}»</span>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Сетка параметров 1 - 5 */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {/* 1. Цель обращения */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs sm:col-span-2 lg:col-span-3">
                  <div className="p-1.5 rounded-md bg-purple-100/80 text-purple-700 shrink-0 mt-0.5">
                    <Target className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        1. Цель обращения
                      </span>
                      {renderFieldVerificationBadge(['call_purpose'], summaryParts.structured.call_purpose)}
                    </div>
                    <span className="text-xs font-semibold text-slate-900 leading-snug block">
                      {summaryParts.structured.call_purpose || 'Консультация и запись на услуги салона'}
                    </span>
                    {getFieldQuote(['call_purpose']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['call_purpose']) || ''}>
                        Цитата: «{getFieldQuote(['call_purpose'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 2. Какую услугу хотел получить гость */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs">
                  <div className="p-1.5 rounded-md bg-indigo-100/80 text-indigo-700 shrink-0 mt-0.5">
                    <Scissors className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        2. Желаемая услуга
                      </span>
                      {renderFieldVerificationBadge(['requested_service', 'service'], summaryParts.structured.requested_service)}
                    </div>
                    <span className="text-xs font-semibold text-slate-900 block truncate" title={summaryParts.structured.requested_service}>
                      {summaryParts.structured.requested_service || 'Не указана'}
                    </span>
                    {getFieldQuote(['requested_service', 'service']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['requested_service', 'service']) || ''}>
                        Цитата: «{getFieldQuote(['requested_service', 'service'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 3. Какого мастера предложил менеджер */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs">
                  <div className="p-1.5 rounded-md bg-emerald-100/80 text-emerald-700 shrink-0 mt-0.5">
                    <UserCheck className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        3. Предложенный мастер
                      </span>
                      {renderFieldVerificationBadge(['offered_master', 'master'], summaryParts.structured.offered_master)}
                    </div>
                    <span className={`text-xs font-bold block truncate ${
                      summaryParts.structured.offered_master.includes('Не выбран') ||
                      summaryParts.structured.offered_master.toLowerCase().includes('не подтверждено')
                        ? 'text-slate-500'
                        : 'text-emerald-700'
                    }`} title={summaryParts.structured.offered_master}>
                      {summaryParts.structured.offered_master || 'Не выбран'}
                    </span>
                    {getFieldQuote(['offered_master', 'master']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['offered_master', 'master']) || ''}>
                        Цитата: «{getFieldQuote(['offered_master', 'master'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 4. Какую стоимость озвучили */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs">
                  <div className="p-1.5 rounded-md bg-amber-100/80 text-amber-700 shrink-0 mt-0.5">
                    <Banknote className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        4. Озвученная стоимость
                      </span>
                      {renderFieldVerificationBadge(['offered_price'], summaryParts.structured.offered_price)}
                    </div>
                    <span className="text-xs font-semibold text-slate-900 block truncate" title={summaryParts.structured.offered_price}>
                      {summaryParts.structured.offered_price || 'Не озвучивалась'}
                    </span>
                    {getFieldQuote(['offered_price']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['offered_price']) || ''}>
                        Цитата: «{getFieldQuote(['offered_price'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 5. Какие даты и время предложили */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs sm:col-span-2 lg:col-span-3">
                  <div className="p-1.5 rounded-md bg-blue-100/80 text-blue-700 shrink-0 mt-0.5">
                    <CalendarClock className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        5. Предложенные дата и время
                      </span>
                      {renderFieldVerificationBadge(['offered_date_time', 'date', 'time'], summaryParts.structured.offered_date_time)}
                    </div>
                    <span className="text-xs font-semibold text-slate-900 block" title={summaryParts.structured.offered_date_time}>
                      {summaryParts.structured.offered_date_time || 'Не предложены'}
                    </span>
                    {getFieldQuote(['offered_date_time', 'date', 'time']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['offered_date_time', 'date', 'time']) || ''}>
                        Цитата: «{getFieldQuote(['offered_date_time', 'date', 'time'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 6. Состоялась ли запись */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs sm:col-span-1">
                  <div className={`p-1.5 rounded-md shrink-0 mt-0.5 ${
                    (summaryParts.structured.booking_status_text.toLowerCase().includes('состоялась') || summaryParts.structured.booking_status_text.toLowerCase().includes('подтвержд')) && !summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась') && !summaryParts.structured.booking_status_text.toLowerCase().includes('не подтвержд')
                      ? 'bg-emerald-100 text-emerald-700'
                      : summaryParts.structured.booking_status_text.toLowerCase().includes('сохранена прежняя')
                      ? 'bg-blue-100 text-blue-700'
                      : summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась')
                      ? 'bg-rose-100 text-rose-700'
                      : 'bg-slate-100 text-slate-700'
                  }`}>
                    {(summaryParts.structured.booking_status_text.toLowerCase().includes('состоялась') || summaryParts.structured.booking_status_text.toLowerCase().includes('подтвержд')) && !summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась') && !summaryParts.structured.booking_status_text.toLowerCase().includes('не подтвержд') ? (
                      <CheckCircle2 className="w-4 h-4" />
                    ) : summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась') ? (
                      <XCircle className="w-4 h-4" />
                    ) : (
                      <HelpCircle className="w-4 h-4" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        6. Состоялась ли запись
                      </span>
                      {renderFieldVerificationBadge(['booking_status_text', 'booking_status'], summaryParts.structured.booking_status_text)}
                    </div>
                    <span className={`text-xs font-bold block leading-snug ${
                      (summaryParts.structured.booking_status_text.toLowerCase().includes('состоялась') || summaryParts.structured.booking_status_text.toLowerCase().includes('подтвержд')) && !summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась') && !summaryParts.structured.booking_status_text.toLowerCase().includes('не подтвержд')
                        ? 'text-emerald-700'
                        : summaryParts.structured.booking_status_text.toLowerCase().includes('сохранена')
                        ? 'text-blue-700'
                        : summaryParts.structured.booking_status_text.toLowerCase().includes('не состоялась')
                        ? 'text-rose-700'
                        : 'text-slate-800'
                    }`}>
                      {summaryParts.structured.booking_status_text}
                    </span>
                    {getFieldQuote(['booking_status_text', 'booking_status']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['booking_status_text', 'booking_status']) || ''}>
                        Цитата: «{getFieldQuote(['booking_status_text', 'booking_status'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 7. Если запись не состоялась — по какой причине */}
                <div className="bg-white/90 border border-slate-200/80 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs sm:col-span-1 lg:col-span-2">
                  <div className="p-1.5 rounded-md bg-amber-100/80 text-amber-700 shrink-0 mt-0.5">
                    <AlertTriangle className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5 mb-0.5 flex-wrap">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        7. Причина (если запись не состоялась)
                      </span>
                      {renderFieldVerificationBadge(['unbooked_reason'], summaryParts.structured.unbooked_reason)}
                    </div>
                    <span className="text-xs font-medium text-slate-800 block leading-snug">
                      {summaryParts.structured.unbooked_reason || 'Запись успешно состоялась'}
                    </span>
                    {getFieldQuote(['unbooked_reason']) && (
                      <p className="mt-1 text-[10px] text-slate-500 italic truncate" title={getFieldQuote(['unbooked_reason']) || ''}>
                        Цитата: «{getFieldQuote(['unbooked_reason'])}»
                      </p>
                    )}
                  </div>
                </div>

                {/* 8. Какие дальнейшие действия необходимо выполнить менеджеру */}
                <div className="bg-white/90 border border-indigo-200/70 rounded-lg p-2.5 flex items-start gap-2.5 shadow-3xs sm:col-span-2 lg:col-span-3">
                  <div className="p-1.5 rounded-md bg-indigo-100/80 text-indigo-700 shrink-0 mt-0.5">
                    <ArrowRightCircle className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="block text-[10px] font-bold text-indigo-900 uppercase tracking-wider">
                        8. Дальнейшие действия менеджера
                      </span>
                      <span className="text-[10px] text-indigo-600 font-semibold">
                        {summaryParts.structured.manager_next_steps?.length || 0} действия
                      </span>
                    </div>
                    {summaryParts.structured.manager_next_steps && summaryParts.structured.manager_next_steps.length > 0 ? (
                      <ul className="space-y-1 pl-3.5 list-disc marker:text-indigo-500 text-xs text-slate-800">
                        {summaryParts.structured.manager_next_steps.map((step, idx) => (
                          <li key={idx} className="leading-snug">{step}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs text-slate-500 italic">Специальных действий не требуется.</p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Текст резюме с выделением сути обращения, пересказа диалога (2-4 предложения), выводов и разбора работы менеджера */}
            {summaryParts.essence || summaryParts.retelling || summaryParts.conclusion || summaryParts.hasEvaluation ? (
              <div className="space-y-2.5 text-xs leading-relaxed">
                {summaryParts.essence && (
                  <div className="p-3 bg-slate-50/90 rounded-lg border border-slate-200/70">
                    <div className="font-semibold text-slate-700 mb-1 flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 inline-block"></span>
                        <span>Суть обращения:</span>
                      </div>
                      <span className="text-[10px] text-slate-400 font-medium">Параметры записи</span>
                    </div>
                    <p className="text-slate-800 leading-normal">{summaryParts.essence}</p>
                  </div>
                )}

                {summaryParts.retelling && (
                  <div className="p-3 bg-indigo-50/40 rounded-lg border border-indigo-200/70">
                    <div className="font-semibold text-indigo-950 mb-1 flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <MessageSquare className="w-3.5 h-3.5 text-indigo-600" />
                        <span>Краткий пересказ разговора:</span>
                      </div>
                      <span className="text-[10px] bg-indigo-100/90 text-indigo-800 font-bold px-1.5 py-0.5 rounded-full">
                        2–4 предложения
                      </span>
                    </div>
                    <p className="text-slate-800 leading-normal">{summaryParts.retelling}</p>
                  </div>
                )}

                {summaryParts.conclusion && (
                  <div className="p-3 bg-emerald-50/60 rounded-lg border border-emerald-200/70">
                    <div className="font-semibold text-emerald-950 mb-1 flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-600 inline-block"></span>
                        <span>Вывод:</span>
                      </div>
                      <span className="text-[10px] text-emerald-700/80 font-medium">Результат диалога</span>
                    </div>
                    <p className="text-slate-800 leading-normal">{summaryParts.conclusion}</p>
                  </div>
                )}

                {summaryParts.hasEvaluation && (
                  <div className="p-3 bg-gradient-to-br from-amber-50/40 via-white to-slate-50/70 rounded-lg border border-amber-200/80 space-y-2.5">
                    <div className="font-semibold text-slate-800 flex items-center justify-between pb-1.5 border-b border-amber-100">
                      <div className="flex items-center gap-1.5">
                        <UserCheck className="w-4 h-4 text-amber-600" />
                        <span className="text-xs font-bold uppercase tracking-wider text-slate-800">Разбор работы менеджера</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] text-slate-500 font-medium">Оценка:</span>
                        <span className={`text-[11px] font-black px-2 py-0.5 rounded-md border font-mono ${
                          (summaryParts.score ?? 0) >= 9
                            ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                            : (summaryParts.score ?? 0) >= 7
                            ? 'bg-amber-100 text-amber-800 border-amber-300'
                            : 'bg-rose-100 text-rose-800 border-rose-300'
                        }`}>
                          {summaryParts.score !== null ? `${summaryParts.score} / 10` : '—'}
                        </span>
                      </div>
                    </div>

                    {/* Ошибки и недочеты */}
                    <div className="p-2.5 bg-rose-50/70 rounded-lg border border-rose-200/70 text-xs">
                      <div className="flex items-center gap-1.5 font-bold text-rose-900 mb-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                        <span>Ошибки и недочёты, повлиявшие на снижение оценки:</span>
                      </div>
                      {summaryParts.mistakes.length > 0 ? (
                        <ul className="space-y-1 pl-4 list-disc marker:text-rose-500 text-rose-950">
                          {summaryParts.mistakes.map((mistake, idx) => (
                            <li key={idx} className="leading-snug">{mistake}</li>
                          ))}
                        </ul>
                      ) : (
                        <div className="flex items-center gap-1.5 text-emerald-700 font-medium pl-1">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>Грубых ошибок не допущено, регламент общения соблюден в полном объеме.</span>
                        </div>
                      )}
                    </div>

                    {/* Советы по оптимизации */}
                    {summaryParts.advice.length > 0 && (
                      <div className="p-2.5 bg-emerald-50/60 rounded-lg border border-emerald-200/70 text-xs">
                        <div className="flex items-center gap-1.5 font-bold text-emerald-950 mb-1.5">
                          <Sparkles className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>Советы по оптимизации работы менеджера:</span>
                        </div>
                        <ul className="space-y-1 pl-4 list-disc marker:text-emerald-500 text-emerald-950">
                          {summaryParts.advice.map((adv, idx) => (
                            <li key={idx} className="leading-snug">{adv}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-lg border border-slate-200/60">
                {call.summary || 'Резюме не сформировано'}
              </p>
            )}
          </div>

          {/* Карточка: Оценка каждого звонка по 10 критериям качества */}
          <div
            className="border border-indigo-200/90 rounded-2xl p-4 bg-gradient-to-br from-indigo-50/30 via-white to-purple-50/20 shadow-xs space-y-4"
            id="call-evaluation-10-criteria-card"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-3 flex-wrap pb-3 border-b border-indigo-100/90">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-indigo-600 text-white shrink-0 shadow-3xs">
                  <Award className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-1.5">
                      <span>Оценка звонка по 10 критериям</span>
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-indigo-100 text-indigo-800 border border-indigo-200 uppercase">
                        Стандарт сервиса
                      </span>
                    </h3>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Детальная шкала аудита от 0 до 10 баллов по каждому параметру с обоснованием и исключением неприменимых пунктов
                  </p>
                </div>
              </div>

              {/* Overall Score Pill */}
              <div className="flex items-center gap-2">
                <div className={`px-3 py-1.5 rounded-xl border flex items-center gap-2 shadow-3xs ${
                  callEvaluation.overall_score === null
                    ? 'bg-slate-50 border-slate-200 text-slate-600'
                    : callEvaluation.overall_score >= 8.5
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : callEvaluation.overall_score >= 7.0
                    ? 'bg-indigo-50 border-indigo-300 text-indigo-800'
                    : callEvaluation.overall_score >= 5.0
                    ? 'bg-amber-50 border-amber-300 text-amber-800'
                    : 'bg-rose-50 border-rose-300 text-rose-800'
                }`}>
                  <Gauge className="w-4 h-4 shrink-0 opacity-80" />
                  <div className="text-left leading-none">
                    <span className="block text-[9px] uppercase tracking-wider font-bold opacity-70">
                      Общий балл
                    </span>
                    <span className="text-sm font-black font-mono">
                      {callEvaluation.overall_score !== null ? `${callEvaluation.overall_score} / 10` : 'Без оценки'}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* KPI Summary Strip: применимость критериев */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="p-2.5 bg-white/90 rounded-xl border border-slate-200/80 shadow-3xs flex items-center justify-between">
                <div>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Применимо к звонку
                  </span>
                  <span className="text-xs font-bold text-slate-800">
                    {callEvaluation.applicable_count} из 10 критериев
                  </span>
                </div>
                <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center font-bold text-xs border border-emerald-200">
                  {callEvaluation.applicable_count}
                </div>
              </div>

              <div className="p-2.5 bg-white/90 rounded-xl border border-slate-200/80 shadow-3xs flex items-center justify-between">
                <div>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Не применимо
                  </span>
                  <span className="text-xs font-bold text-slate-800">
                    {10 - callEvaluation.applicable_count} (не снижают балл)
                  </span>
                </div>
                <div className="w-7 h-7 rounded-lg bg-slate-100 text-slate-600 flex items-center justify-center font-bold text-xs border border-slate-200">
                  {10 - callEvaluation.applicable_count}
                </div>
              </div>

              <div className="p-2.5 bg-white/90 rounded-xl border border-slate-200/80 shadow-3xs flex items-center justify-between">
                <div>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Правило расчета
                  </span>
                  <span className="text-xs font-medium text-slate-700 leading-snug">
                    Строго среднее по применимым
                  </span>
                </div>
                <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center font-bold text-xs border border-indigo-200">
                  %
                </div>
              </div>
            </div>

            {/* Вердикт аудита */}
            {callEvaluation.summary_verdict && (
              <div className="p-2.5 bg-indigo-50/60 rounded-xl border border-indigo-200/70 text-xs text-indigo-950 flex items-start gap-2">
                <Info className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                <div className="leading-relaxed">
                  <strong className="font-semibold">Вердикт аудитора: </strong>
                  <span>{callEvaluation.summary_verdict}</span>
                </div>
              </div>
            )}

            {/* Фильтры и быстрый поиск по критериям */}
            <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                {[
                  { id: 'all', label: `Все (10)` },
                  { id: 'applicable', label: `Применимые (${callEvaluation.applicable_count})` },
                  { id: 'not_applicable', label: `Не применимые (${10 - callEvaluation.applicable_count})` },
                  { id: 'low', label: `Требуют внимания (<7)` }
                ].map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setCriteriaFilter(tab.id as any)}
                    className={`text-xs px-2.5 py-1 rounded-lg border transition-all cursor-pointer font-medium ${
                      criteriaFilter === tab.id
                        ? 'bg-slate-900 text-white border-slate-900 shadow-3xs font-semibold'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {/* Поиск по критерию */}
              <div className="relative">
                <input
                  type="text"
                  value={criteriaSearch}
                  onChange={e => setCriteriaSearch(e.target.value)}
                  placeholder="Поиск по критерию..."
                  className="text-xs bg-white border border-slate-200 rounded-lg pl-2.5 pr-6 py-1 text-slate-800 placeholder-slate-400 focus:outline-none focus:border-indigo-500 w-36 sm:w-48"
                />
                {criteriaSearch && (
                  <button
                    type="button"
                    onClick={() => setCriteriaSearch('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Список критериев */}
            <div className="space-y-2.5 pt-1">
              {filteredCriteria.length > 0 ? (
                filteredCriteria.map((crit, idx) => {
                  const isApplicable = crit.is_applicable !== false && crit.score !== null;
                  const score = crit.score;
                  const isExpanded = expandedCriteriaId === crit.id;

                  // Определение цвета оценки
                  let scoreBadgeClass = 'bg-slate-100 text-slate-600 border-slate-300';
                  let barColorClass = 'bg-slate-300';
                  if (isApplicable && score !== null) {
                    if (score >= 9) {
                      scoreBadgeClass = 'bg-emerald-100 text-emerald-800 border-emerald-300';
                      barColorClass = 'bg-emerald-500';
                    } else if (score >= 7) {
                      scoreBadgeClass = 'bg-indigo-100 text-indigo-800 border-indigo-300';
                      barColorClass = 'bg-indigo-500';
                    } else if (score >= 5) {
                      scoreBadgeClass = 'bg-amber-100 text-amber-800 border-amber-300';
                      barColorClass = 'bg-amber-500';
                    } else {
                      scoreBadgeClass = 'bg-rose-100 text-rose-800 border-rose-300';
                      barColorClass = 'bg-rose-500';
                    }
                  }

                  return (
                    <div
                      key={crit.id}
                      className={`p-3 rounded-xl border transition-all ${
                        !isApplicable
                          ? 'bg-slate-50/70 border-slate-200/80 text-slate-600'
                          : score !== null && score < 6
                          ? 'bg-rose-50/30 border-rose-200/80'
                          : 'bg-white border-slate-200/90 hover:border-indigo-300 hover:shadow-3xs'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          {/* Номер критерия */}
                          <div className={`w-6 h-6 rounded-lg font-bold text-xs flex items-center justify-center shrink-0 mt-0.5 ${
                            !isApplicable
                              ? 'bg-slate-200 text-slate-600'
                              : 'bg-indigo-100 text-indigo-800'
                          }`}>
                            {idx + 1}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h4 className="text-xs font-bold text-slate-900 leading-snug">
                                {crit.name}
                              </h4>

                              {/* Бейдж применимости */}
                              {isApplicable ? (
                                <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded-md inline-flex items-center gap-0.5">
                                  <Check className="w-2.5 h-2.5" />
                                  <span>Применим</span>
                                </span>
                              ) : (
                                <span className="text-[10px] font-semibold text-slate-600 bg-slate-100 border border-slate-300 px-1.5 py-0.2 rounded-md inline-flex items-center gap-0.5">
                                  <MinusCircle className="w-2.5 h-2.5" />
                                  <span>Не применим (не снижает оценку)</span>
                                </span>
                              )}

                              {(crit.requires_verification || verificationMeta.criteriaFlagSet.has(crit.id)) && (() => {
                                const critVerif = verificationMeta.criteriaItemMap.get(crit.id);
                                const critVerdict = critVerif?.verdict || 'unconfirmed';
                                const critVerdictLabel = VERIFIER_VERDICT_LABELS[critVerdict] || critVerdict;
                                const critRejectedQuote =
                                  critVerif?.rejected_quote ||
                                  (critVerif?.hallucinated_quote ? critVerif.quote : null) ||
                                  null;
                                const critTooltip = [
                                  `Критерий: ${crit.name}`,
                                  `Вердикт: ${critVerdictLabel}`,
                                  critRejectedQuote
                                    ? `Цитата не найдена в стенограмме: «${critRejectedQuote}»`
                                    : 'В стенограмме не найдена прямая цитата, подтверждающая выполнение критерия',
                                ].join('\n');
                                const critPopoverKey = `criterion:${crit.id}`;
                                const isCritPopoverOpen = openVerifierKey === critPopoverKey;
                                return (
                                  <span className="relative inline-flex items-center">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setOpenVerifierKey((prev) =>
                                          prev === critPopoverKey ? null : critPopoverKey
                                        );
                                      }}
                                      className="text-[10px] font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-300 px-1.5 py-0.5 rounded-md inline-flex items-center gap-0.5 cursor-pointer transition-colors"
                                      title={critTooltip}
                                      aria-expanded={isCritPopoverOpen}
                                    >
                                      <AlertTriangle className="w-2.5 h-2.5" />
                                      <span>Требует проверки</span>
                                      <Info className="w-2.5 h-2.5 opacity-75 ml-0.5" />
                                    </button>
                                    {isCritPopoverOpen && (
                                      <div
                                        onClick={(e) => e.stopPropagation()}
                                        className="absolute left-0 top-full mt-1.5 z-30 w-72 max-w-[85vw] p-2.5 rounded-lg bg-white border border-amber-300 shadow-lg text-left text-[11px] text-slate-700 space-y-1.5"
                                      >
                                        <div className="flex items-start justify-between gap-2 pb-1 border-b border-amber-100">
                                          <span className="font-bold text-amber-900 leading-tight">{crit.name}</span>
                                          <button
                                            type="button"
                                            onClick={() => setOpenVerifierKey(null)}
                                            className="text-slate-400 hover:text-slate-600 p-0.5"
                                            aria-label="Закрыть причину проверки критерия"
                                          >
                                            <X className="w-3 h-3" />
                                          </button>
                                        </div>
                                        <div>
                                          <span className="font-semibold text-slate-800">Вердикт: </span>
                                          <span className="text-amber-800 font-medium">{critVerdictLabel}</span>
                                        </div>
                                        {critRejectedQuote ? (
                                          <div className="bg-amber-50/70 border border-amber-200/80 rounded p-1.5 text-[10.5px]">
                                            <span className="font-semibold text-amber-900 block">Цитата не найдена в стенограмме:</span>
                                            <span className="italic text-slate-800">«{critRejectedQuote}»</span>
                                          </div>
                                        ) : (
                                          <div className="text-[10.5px] text-slate-600">
                                            В стенограмме не найдена дословная цитата, подтверждающая выполнение данного критерия.
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </span>
                                );
                              })()}
                            </div>

                            {/* Прогресс-бар оценки */}
                            <div className="mt-2 flex items-center gap-2.5">
                              <div className="flex-1 bg-slate-100 rounded-full h-1.5 overflow-hidden">
                                {isApplicable && score !== null ? (
                                  <div
                                    className={`${barColorClass} h-1.5 rounded-full transition-all duration-300`}
                                    style={{ width: `${(score / 10) * 100}%` }}
                                  />
                                ) : (
                                  <div className="w-full h-1.5 bg-slate-200 border-dashed" />
                                )}
                              </div>
                              <span className="text-[10px] font-mono font-semibold text-slate-500 shrink-0">
                                {isApplicable && score !== null ? `${(score / 10) * 100}%` : 'Исключен'}
                              </span>
                            </div>

                            {/* Обоснование оценки */}
                            <div className="mt-2 p-2 rounded-lg bg-slate-50 border border-slate-100/90 text-[11px] text-slate-700 leading-relaxed space-y-1.5">
                              <div>
                                <span className="font-semibold text-slate-800 mr-1">Обоснование:</span>
                                <span>{crit.explanation}</span>
                              </div>
                              {crit.evidence_quote && (
                                <div className="pt-1 border-t border-slate-200/70 text-[10.5px] text-indigo-900/90 italic flex items-start gap-1.5">
                                  <MessageSquareQuote className="w-3.5 h-3.5 text-indigo-500 shrink-0 mt-0.5" />
                                  <span>«{crit.evidence_quote}»</span>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Бейдж балла */}
                        <div className="shrink-0 text-right">
                          <span className={`text-xs font-black font-mono px-2.5 py-1 rounded-lg border inline-block shadow-3xs ${scoreBadgeClass}`}>
                            {isApplicable && score !== null ? `${score} / 10` : 'Не применим'}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="text-center py-4 bg-white/70 rounded-xl border border-dashed border-slate-200 text-xs text-slate-500">
                  По выбранному фильтру критерии не найдены.
                </div>
              )}
            </div>
          </div>

          {/* Clarify Context with Yandex.GPT Card */}
          <div 
            className="border border-rose-200/90 rounded-2xl p-4 bg-gradient-to-br from-rose-50/40 via-white to-amber-50/20 shadow-xs space-y-3.5"
            id="clarify-context-ai-container"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 flex-wrap pb-2.5 border-b border-rose-100">
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-lg bg-rose-600 text-white shrink-0 shadow-3xs">
                  <MessageSquareQuote className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-1.5">
                      <span>Уточнить контекст у ИИ</span>
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-200 uppercase">
                        GigaChat
                      </span>
                    </h3>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Задайте дополнительный вопрос по конкретному звонку в GigaChat для получения уточненной выжимки или проверки фактов
                  </p>
                </div>
              </div>

              {call.context_clarifications && call.context_clarifications.length > 0 && (
                <span className="text-[11px] text-rose-800 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md font-medium">
                  Ответов: <strong>{call.context_clarifications.length}</strong>
                </span>
              )}
            </div>

            {/* Suggested Prompt Chips */}
            <div className="space-y-1.5">
              <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">
                Быстрые вопросы для проверки фактов:
              </span>
              <div className="flex flex-wrap gap-1.5">
                {[
                  'Была ли названа точная цена услуги и порядок оплаты?',
                  'На какую дату, время и к какому мастеру договорились?',
                  'Какие обязательства или обещания дал оператор?',
                  'Были ли упомянуты скидки, акции или условия отмены?',
                  'Были ли признаки конфликта или недовольства клиента?'
                ].map((presetQ, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setClarifyQuestion(presetQ);
                      handleClarifyContext(presetQ);
                    }}
                    disabled={isClarifying || !call.transcript}
                    className="text-[11px] text-slate-700 bg-white hover:bg-rose-50 hover:text-rose-900 hover:border-rose-300 border border-slate-200/90 rounded-lg px-2.5 py-1 text-left transition-all cursor-pointer shadow-3xs disabled:opacity-50"
                  >
                    💬 {presetQ}
                  </button>
                ))}
              </div>
            </div>

            {/* Input & Submit Form */}
            <form 
              onSubmit={(e) => {
                e.preventDefault();
                handleClarifyContext();
              }}
              className="space-y-2 pt-1"
            >
              <div className="relative">
                <input
                  type="text"
                  id="clarify-context-question-input"
                  value={clarifyQuestion}
                  onChange={(e) => setClarifyQuestion(e.target.value)}
                  placeholder="Задайте любой вопрос по звонку (например: 'Какая предоплата требуется и в какой банк?')..."
                  disabled={isClarifying || !call.transcript}
                  className="w-full pl-3.5 pr-28 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 placeholder-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-rose-500/20 focus:border-rose-500 transition-all disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={isClarifying || !clarifyQuestion.trim() || !call.transcript}
                  id="btn-submit-clarify-question"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all shadow-3xs cursor-pointer"
                >
                  {isClarifying ? (
                    <>
                      <Zap className="w-3.5 h-3.5 animate-spin text-rose-200" />
                      <span>Анализ...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-3.5 h-3.5" />
                      <span>Спросить</span>
                    </>
                  )}
                </button>
              </div>

              {clarifyError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <p>{clarifyError}</p>
                </div>
              )}
            </form>

            {/* Existing clarifications list for this call */}
            {call.context_clarifications && call.context_clarifications.length > 0 && (
              <div className="space-y-3 pt-2 border-t border-rose-100">
                <span className="text-[11px] font-bold text-slate-700 uppercase tracking-wider block">
                  История уточнений по звонку:
                </span>

                <div className="space-y-3">
                  {call.context_clarifications.map((item) => (
                    <div 
                      key={item.id}
                      className="bg-white border border-rose-200/70 rounded-xl p-3.5 shadow-3xs space-y-2 hover:border-rose-300 transition-colors"
                    >
                      {/* Question Header */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2">
                          <span className="p-1 rounded-md bg-rose-100 text-rose-800 font-bold text-[10px] mt-0.5 shrink-0">
                            Вопрос
                          </span>
                          <span className="text-xs font-bold text-slate-900 leading-snug">
                            {item.question}
                          </span>
                        </div>
                        <span className="text-[10px] text-slate-400 font-mono shrink-0">
                          {item.timestamp ? new Date(item.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : ''}
                        </span>
                      </div>

                      {/* Answer Content */}
                      <div className="p-3 bg-slate-50/80 rounded-lg border border-slate-200/80 text-xs text-slate-800 leading-relaxed whitespace-pre-line font-normal">
                        {item.answer}
                      </div>

                      {/* Footer: Provider badge & Copy Button */}
                      <div className="flex items-center justify-between text-[11px] pt-1 text-slate-500">
                        <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500"></span>
                          <span>Провайдер: <strong>{item.provider || item.model}</strong></span>
                        </span>

                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(`Вопрос: ${item.question}\nОтвет: ${item.answer}`);
                            setCopiedClarifyId(item.id);
                            setTimeout(() => setCopiedClarifyId(null), 3000);
                          }}
                          className="px-2 py-0.5 rounded text-[11px] text-slate-600 hover:text-slate-900 hover:bg-slate-100 border border-transparent hover:border-slate-200 flex items-center gap-1 transition-all cursor-pointer"
                        >
                          {copiedClarifyId === item.id ? (
                            <>
                              <Check className="w-3 h-3 text-emerald-600" />
                              <span className="text-emerald-700 font-semibold">Скопировано</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3 text-slate-400" />
                              <span>Копировать</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Next Steps for Administrator (Interactive AI Checklist) */}
          <div className="border border-purple-200/80 rounded-2xl p-4 bg-gradient-to-br from-purple-50/40 via-white to-indigo-50/20 shadow-xs space-y-3" id="next-steps-container">
            {/* Header */}
            <div className="flex items-center justify-between gap-2 flex-wrap pb-2 border-b border-purple-100">
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-lg bg-purple-600 text-white shrink-0">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                      Следующие шаги для администратора (Next Steps)
                    </h3>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-purple-100 text-purple-700 border border-purple-200">
                      ИИ GigaChat
                    </span>
                  </div>
                  {call.next_steps_generated_at ? (
                    <p className="text-[10px] text-slate-500">
                      Сформировано ИИ: {new Date(call.next_steps_generated_at).toLocaleString('ru-RU', { timeZone: effectiveTimeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    </p>
                  ) : (
                    <p className="text-[10px] text-slate-500">
                      Индивидуальный пошаговый чек-лист задач по итогам диалога
                    </p>
                  )}
                </div>
              </div>

              {/* Header Action Buttons */}
              <div className="flex items-center gap-1.5">
                {currentNextStepsItems.length > 0 && (
                  <>
                    <span className="text-[11px] font-semibold text-purple-800 bg-purple-100/70 px-2 py-0.5 rounded-full border border-purple-200/60">
                      {completedCount} из {currentNextStepsItems.length} выполнено
                    </span>
                    <button
                      type="button"
                      onClick={handleCopySteps}
                      id="btn-copy-next-steps"
                      className="text-xs px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 flex items-center gap-1 transition-colors cursor-pointer"
                      title="Скопировать список задач в буфер обмена"
                    >
                      {copiedSteps ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-500" />}
                      <span>{copiedSteps ? 'Скопировано!' : 'Копировать'}</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={handleGenerateNextSteps}
                  disabled={generatingNextSteps || !call.transcript}
                  id="btn-regenerate-next-steps"
                  className="text-xs px-2.5 py-1 rounded-lg border border-purple-300 bg-purple-50 hover:bg-purple-100 text-purple-800 font-semibold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                  title="Сформировать или пересчитать список следующих шагов с помощью ИИ"
                >
                  <Sparkles className={`w-3.5 h-3.5 text-purple-600 ${generatingNextSteps ? 'animate-spin' : ''}`} />
                  <span>{generatingNextSteps ? 'Генерация...' : currentNextStepsItems.length > 0 ? 'Обновить ИИ' : 'Сформировать ИИ'}</span>
                </button>
              </div>
            </div>

            {/* Notification alerts */}
            {nextStepsSuccess && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 flex items-center justify-between text-xs text-emerald-900 animate-in fade-in">
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{nextStepsSuccess}</span>
                </div>
                <button onClick={() => setNextStepsSuccess(null)} className="p-0.5 text-emerald-700 hover:text-emerald-900 cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {nextStepsError && (
              <div className="bg-rose-50 border border-rose-200 rounded-xl p-2.5 flex items-center justify-between text-xs text-rose-900 animate-in fade-in">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{nextStepsError}</span>
                </div>
                <button onClick={() => setNextStepsError(null)} className="p-0.5 text-rose-700 hover:text-rose-900 cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Progress bar if tasks exist */}
            {currentNextStepsItems.length > 0 && (
              <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-purple-500 to-emerald-500 h-1.5 rounded-full transition-all duration-300"
                  style={{ width: `${(completedCount / currentNextStepsItems.length) * 100}%` }}
                />
              </div>
            )}

            {/* Tasks list or Empty state */}
            {currentNextStepsItems.length > 0 ? (
              <div className="space-y-1.5">
                {currentNextStepsItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className={`group flex items-start justify-between gap-3 p-2.5 rounded-xl border transition-all ${
                      item.completed
                        ? 'bg-emerald-50/40 border-emerald-200/80 text-slate-500'
                        : 'bg-white border-slate-200 hover:border-purple-300 hover:shadow-3xs text-slate-800'
                    }`}
                  >
                    <div
                      className="flex items-start gap-2.5 flex-1 cursor-pointer select-none"
                      onClick={() => handleToggleStep(item.id)}
                    >
                      <button
                        type="button"
                        className="mt-0.5 shrink-0 focus:outline-none cursor-pointer"
                        aria-label={item.completed ? 'Отметить невыполненной' : 'Отметить выполненной'}
                      >
                        {item.completed ? (
                          <div className="w-4 h-4 rounded bg-emerald-600 text-white flex items-center justify-center">
                            <Check className="w-3 h-3 stroke-[3]" />
                          </div>
                        ) : (
                          <div className="w-4 h-4 rounded border-2 border-slate-300 group-hover:border-purple-500 bg-white" />
                        )}
                      </button>
                      <div className="text-xs leading-snug">
                        <span className={`font-semibold mr-1.5 ${item.completed ? 'text-slate-400' : 'text-purple-700'}`}>
                          {idx + 1}.
                        </span>
                        <span className={item.completed ? 'line-through text-slate-400' : 'text-slate-800'}>
                          {item.text}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleDeleteStep(item.id)}
                      className="opacity-0 group-hover:opacity-100 p-1 text-slate-400 hover:text-rose-600 rounded transition-opacity cursor-pointer shrink-0"
                      title="Удалить этот шаг"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}

                {/* Add custom step inline */}
                {isAddingStep ? (
                  <form onSubmit={handleAddNewStep} className="flex items-center gap-2 pt-1">
                    <input
                      type="text"
                      value={newStepInput}
                      onChange={(e) => setNewStepInput(e.target.value)}
                      placeholder="Введите дополнительную задачу для администратора..."
                      className="flex-1 text-xs px-3 py-1.5 rounded-lg border border-purple-300 focus:outline-none focus:ring-2 focus:ring-purple-400 bg-white"
                      autoFocus
                    />
                    <button
                      type="submit"
                      className="text-xs px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white font-semibold rounded-lg cursor-pointer"
                    >
                      Добавить
                    </button>
                    <button
                      type="button"
                      onClick={() => { setIsAddingStep(false); setNewStepInput(''); }}
                      className="text-xs px-2 py-1.5 text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      Отмена
                    </button>
                  </form>
                ) : (
                  <div className="pt-1 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setIsAddingStep(true)}
                      id="btn-add-custom-next-step"
                      className="text-xs text-purple-700 hover:text-purple-900 font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Добавить свой шаг вручную</span>
                    </button>
                    <span className="text-[10px] text-slate-400">
                      Нажмите на задачу, чтобы отметить её выполненной
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-4 px-3 bg-white/70 border border-dashed border-purple-200 rounded-xl space-y-2.5">
                <div className="w-9 h-9 rounded-full bg-purple-100 text-purple-600 flex items-center justify-center mx-auto">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-xs font-semibold text-slate-800">
                    Список следующих шагов ещё не сформирован
                  </p>
                  <p className="text-[11px] text-slate-500 max-w-md mx-auto mt-0.5 leading-relaxed">
                    Нажмите кнопку ниже, чтобы искусственный интеллект проанализировал диалог и составил пошаговый чек-лист задач для дежурного администратора (бронирование в CRM, отправка подтверждения, напоминание, контроль мастера).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleGenerateNextSteps}
                  disabled={generatingNextSteps || !call.transcript}
                  id="btn-cta-generate-next-steps"
                  className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white text-xs font-semibold rounded-xl shadow-xs cursor-pointer transition-all disabled:opacity-50"
                >
                  <Sparkles className={`w-3.5 h-3.5 ${generatingNextSteps ? 'animate-spin' : ''}`} />
                  <span>{generatingNextSteps ? 'ИИ формирует шаги...' : 'Сформировать Next Steps с помощью ИИ'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Key Facts Box */}
          <div className="border border-slate-100 rounded-xl p-4">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-3.5">Ключевые факты</h3>

            {/* Визуальный индикатор (badge) статуса записи из JSON-анализа ИИ */}
            {bookingStatusConfig && (
              <div className={`mb-4 p-3 rounded-xl border flex items-start justify-between gap-3 ${
                bookingStatusConfig.type === 'consent'
                  ? 'bg-emerald-50/70 border-emerald-200'
                  : bookingStatusConfig.type === 'decline'
                  ? 'bg-rose-50/70 border-rose-200'
                  : 'bg-slate-50 border-slate-200'
              }`}>
                <div className="flex items-start gap-2.5">
                  <div className={`p-1.5 rounded-lg shrink-0 mt-0.5 ${bookingStatusConfig.solidClass}`}>
                    <bookingStatusConfig.icon className="w-4 h-4 text-white" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        Статус записи (ИИ-анализ):
                      </span>
                      <span className={`text-[11px] font-bold px-2 py-0.5 rounded-md border ${bookingStatusConfig.badgeClass}`}>
                        {bookingStatusConfig.badgeText}
                      </span>
                    </div>
                    <p className="text-xs text-slate-700 mt-1 font-normal leading-relaxed">
                      {bookingStatusConfig.desc}
                    </p>
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-3">
                <div>
                  <span className="block text-[11px] font-medium text-slate-400 uppercase mb-1">Итог разговора</span>
                  <span className={`text-xs font-semibold px-2.5 py-1 rounded-md border ${getOutcomeColor(call.key_facts?.call_outcome || 'успешно')}`}>
                    {call.key_facts?.call_outcome?.toUpperCase() || 'УСПЕШНО'}
                  </span>
                </div>

                <div>
                  <span className="block text-[11px] font-medium text-slate-400 uppercase mb-1">Конфликт / Спор</span>
                  {call.key_facts?.is_dispute ? (
                    <div className="flex items-center gap-1.5 bg-red-50 border border-red-100 text-red-700 px-2.5 py-1.5 rounded-lg text-xs font-medium">
                      <ShieldAlert className="w-4 h-4" />
                      <div>
                        <span className="font-semibold block">Обнаружен спор</span>
                        <span className="text-[11px] text-red-600 font-normal">{call.key_facts.dispute_reason}</span>
                      </div>
                    </div>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs text-slate-600 bg-slate-50 border border-slate-100 px-2.5 py-1 rounded-md font-medium">
                      <ThumbsUp className="w-3.5 h-3.5 text-emerald-500" /> Конфликты отсутствуют
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-3 border-t sm:border-t-0 sm:border-l border-slate-100 sm:pl-4">
                <div>
                  <span className="block text-[11px] font-medium text-slate-400 mb-1.5">Тональность</span>
                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Клиент:</span>
                      <span className="font-semibold px-2 py-0.5 rounded-sm capitalize bg-slate-100 text-slate-700">
                        {call.key_facts?.tone_client || 'нейтральный'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Администратор:</span>
                      <span className="font-semibold px-2 py-0.5 rounded-sm capitalize bg-slate-100 text-slate-700">
                        {call.key_facts?.tone_manager || 'спокойный'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {call.key_facts?.promises && call.key_facts.promises.length > 0 && (
              <div className="mt-4 pt-4 border-t border-slate-100">
                <span className="block text-[11px] font-medium text-slate-400 uppercase mb-2">Обещания клиенту:</span>
                <ul className="space-y-1.5 text-xs">
                  {call.key_facts.promises.map((p, idx) => (
                    <li key={idx} className="flex items-start gap-1.5 text-slate-700">
                      <Check className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                      <span>{p}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Trigger phrases */}
          {call.trigger_phrases && call.trigger_phrases.length > 0 && (
            <div className="border border-slate-100 rounded-xl p-4 bg-rose-50/20">
              <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-rose-500" /> Выявленные триггеры недовольства ({call.trigger_phrases.length})
              </h3>
              <div className="space-y-1.5">
                {call.trigger_phrases.map((phrase, idx) => (
                  <div key={idx} className="text-xs italic bg-rose-50 border border-rose-100 text-rose-900 p-2.5 rounded-lg border-l-4 border-l-rose-500">
                    «{phrase}»
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Recommendations */}
          <div className="border border-slate-100 rounded-xl p-4 bg-blue-50/10">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2.5">
              Рекомендации для администратора
            </h3>
            <ul className="space-y-2 text-xs">
              {call.recommendations && call.recommendations.length > 0 ? (
                call.recommendations.map((rec, idx) => (
                  <li key={idx} className="flex items-start gap-2 text-slate-700 leading-relaxed">
                    <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-700 font-bold flex items-center justify-center shrink-0 text-[10px]">
                      {idx + 1}
                    </span>
                    <span>{rec}</span>
                  </li>
                ))
              ) : (
                <p className="text-slate-400">Рекомендаций нет</p>
              )}
            </ul>
          </div>
            </>
          )}
        </div>

        {/* Right column */}
        <div className="lg:col-span-5 space-y-5">
          {/* Operator Score */}
          {!isHallNoSpeech && (
          <div className={`border rounded-xl p-4 space-y-3 ${getScoreColor(effectiveScore)}`}>
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Оценка качества</h3>
              <div className="flex items-baseline gap-0.5">
                <span className="text-2xl font-black font-mono">
                  {effectiveScore !== null && effectiveScore !== undefined ? effectiveScore : '—'}
                </span>
                {effectiveScore !== null && effectiveScore !== undefined && (
                  <span className="text-xs text-slate-400">/ 10</span>
                )}
              </div>
            </div>
            
            {call.operator_comment ? (
              <div className="text-xs text-slate-700 leading-relaxed bg-white/70 p-3 rounded-lg border border-slate-200/50">
                <span className="block font-semibold mb-1 text-slate-900">Комментарий аудитора:</span>
                {call.operator_comment}
              </div>
            ) : (
              <div className="text-xs text-slate-500 italic">Комментарии к оценке не зафиксированы</div>
            )}

            {/* Ошибки, повлиявшие на снижение оценки */}
            {summaryParts.mistakes.length > 0 && (
              <div className="p-3 bg-rose-50/90 rounded-lg border border-rose-200/80 text-xs text-rose-950">
                <div className="flex items-center gap-1.5 font-bold text-rose-900 mb-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                  <span>Причины снижения оценки (ошибки менеджера):</span>
                </div>
                <ul className="space-y-1 pl-4 list-disc marker:text-rose-500">
                  {summaryParts.mistakes.map((m, idx) => (
                    <li key={idx} className="leading-snug">{m}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Советы по оптимизации */}
            {summaryParts.advice.length > 0 && (
              <div className="p-3 bg-emerald-50/90 rounded-lg border border-emerald-200/80 text-xs text-emerald-950">
                <div className="flex items-center gap-1.5 font-bold text-emerald-900 mb-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>Советы по оптимизации работы менеджера:</span>
                </div>
                <ul className="space-y-1 pl-4 list-disc marker:text-emerald-500">
                  {summaryParts.advice.map((r, idx) => (
                    <li key={idx} className="leading-snug">{r}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          )}

          {/* Audio recording & TTL */}
          <div className="border border-slate-100 rounded-xl p-4 bg-slate-50/50 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                <Volume2 className="w-4 h-4 text-indigo-500" /> Аудиозапись звонка (152-ФЗ)
              </h3>
              <div className="flex items-center gap-1.5 flex-wrap">
                {!call.audio_deleted && call.audio_url && (
                  <a
                    href={`${proxiedAudioSrc}${proxiedAudioSrc.includes('?') ? '&' : '?'}download=1`}
                    download={`call-${call.call_id}.mp3`}
                    className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/80 rounded-md transition-colors"
                    title="Скачать аудиозапись"
                  >
                    <Download className="w-3 h-3" />
                    Скачать
                  </a>
                )}
                {canDecryptS3Original && (
                  <>
                    {call.source === 'hall' && call.hall_pair_tracks?.rx1?.archiveS3Key && (
                      <button
                        type="button"
                        onClick={() => handleDownloadDecryptedOriginalS3('rx1')}
                        disabled={downloadingOriginalS3}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/80 rounded-md transition-colors disabled:opacity-60"
                        title="Расшифровать AES-256-GCM оригинал трека менеджера (pc-rx1) из S3 — только админ/управляющий"
                      >
                        <Lock className="w-3 h-3" />
                        {downloadingOriginalS3 ? 'Расшифровка…' : 'Оригинал rx1 (.enc)'}
                      </button>
                    )}
                    {call.source === 'hall' && call.hall_pair_tracks?.rx2?.archiveS3Key && (
                      <button
                        type="button"
                        onClick={() => handleDownloadDecryptedOriginalS3('rx2')}
                        disabled={downloadingOriginalS3}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/80 rounded-md transition-colors disabled:opacity-60"
                        title="Расшифровать AES-256-GCM оригинал трека стойки/гостя (pc-rx2) из S3 — только админ/управляющий"
                      >
                        <Lock className="w-3 h-3" />
                        {downloadingOriginalS3 ? 'Расшифровка…' : 'Оригинал rx2 (.enc)'}
                      </button>
                    )}
                    {(!call.hall_pair_tracks?.rx1?.archiveS3Key && !call.hall_pair_tracks?.rx2?.archiveS3Key) && (
                      <button
                        type="button"
                        onClick={() => handleDownloadDecryptedOriginalS3()}
                        disabled={downloadingOriginalS3}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/80 rounded-md transition-colors disabled:opacity-60"
                        title="Расшифровать AES-256-GCM оригинал из S3 (.enc) — только админ/управляющий"
                      >
                        <Lock className="w-3 h-3" />
                        {downloadingOriginalS3 ? 'Расшифровка…' : 'Оригинал S3 (.enc)'}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {call.audio_deleted ? (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 flex items-start gap-2">
                <Clock className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                <div>
                  <div className="font-semibold">Аудиозапись удалена по регламенту</div>
                  <div className="text-[11px] text-amber-700 mt-0.5">
                    Срок хранения аудиозаписи истёк ({ttlReglamentText}). Запись безвозвратно удалена из хранилища в соответствии с 152-ФЗ.
                  </div>
                </div>
              </div>
            ) : call.audio_url ? (
              <div className="space-y-2">
                <audio 
                  key={`${call.call_id}-${audioReloadKey}`}
                  src={proxiedAudioSrc} 
                  controls 
                  className="w-full h-9 rounded-lg"
                  preload="metadata"
                  onLoadedData={() => setAudioError(null)}
                  onError={() => {
                    setAudioError('Не удалось воспроизвести аудиозапись напрямую через прокси АТС. Проверьте домен/токен ВАТС или попробуйте повторить загрузку.');
                  }}
                />
                {audioError && (
                  <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-800 flex flex-wrap items-center justify-between gap-2">
                    <span>{audioError}</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setAudioError(null);
                          setAudioReloadKey(k => k + 1);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 bg-white border border-rose-300 rounded text-rose-700 hover:bg-rose-100 font-semibold"
                      >
                        <RefreshCw className="w-3 h-3" /> Повторить
                      </button>
                      {call.audio_url.startsWith('http') && (
                        <a
                          href={call.audio_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2 py-1 bg-white border border-slate-300 rounded text-slate-700 hover:bg-slate-100 font-semibold"
                        >
                          <ExternalLink className="w-3 h-3" /> Оригинал АТС
                        </a>
                      )}
                    </div>
                  </div>
                )}
                <div className="text-[10px] text-slate-400">
                  * 152-ФЗ регламент: {ttlReglamentText}.
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                <div className="text-xs text-slate-400 italic">Аудиозапись не прикреплена</div>
                {call.source === 'hall' && (
                  <div className="text-[10px] text-slate-400">* 152-ФЗ регламент: {ttlReglamentText}.</div>
                )}
              </div>
            )}
          </div>

          {/* Transcript / Privacy Restriction */}
          <div className="border border-slate-100 rounded-xl flex flex-col h-[400px]">
            <div className="p-3.5 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
                  <MessageSquare className="w-4 h-4 text-slate-400" /> Стенограмма разговора
                </h3>
                {call.transcript_incomplete && (
                  <span
                    className="text-[11px] font-semibold text-amber-800 inline-flex items-center gap-1"
                    title="Не все сегменты аудиозаписи были расшифрованы"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    Неполная стенограмма
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isHallPcPair && (
                  <div
                    className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-[10px] font-semibold"
                    role="group"
                    aria-label="Режим отображения парных треков rx1/rx2"
                  >
                    <button
                      type="button"
                      onClick={() => setHallTranscriptLayout('interleaved')}
                      className={`px-2 py-0.5 rounded transition-colors cursor-pointer ${
                        hallTranscriptLayout === 'interleaved'
                          ? 'bg-slate-800 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      Чередование
                    </button>
                    <button
                      type="button"
                      onClick={() => setHallTranscriptLayout('columns')}
                      className={`px-2 py-0.5 rounded transition-colors cursor-pointer ${
                        hallTranscriptLayout === 'columns'
                          ? 'bg-slate-800 text-white'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      2 колонки (rx1 / rx2)
                    </button>
                  </div>
                )}
                <span className="text-[11px] font-mono font-semibold text-slate-500 shrink-0">
                  {getSttEngineDisplayName(call.transcription_engine)}
                </span>
              </div>
            </div>

            {call.transcript_incomplete && userRole !== 'viewer' && (
              <div
                id={`transcript-incomplete-banner-${call.call_id}`}
                className="px-3.5 py-2 bg-amber-50 border-b border-amber-200 text-[11px] text-amber-900 flex items-center gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span>
                  Неполная стенограмма: не удалось расшифровать{' '}
                  {call.failed_segments && call.failed_segments.length > 0
                    ? `сегменты ${call.failed_segments
                        .map((s) => (s.channel && s.channel !== 'mono' ? `${s.segmentIndex} (${s.channel})` : `${s.segmentIndex}`))
                        .join(', ')}`
                    : 'часть сегментов'}
                  . Остальные фрагменты записи сохранены.
                </span>
              </div>
            )}

            {userRole === 'viewer' ? (
              <div className="flex-1 p-6 flex flex-col items-center justify-center text-center bg-slate-50/30">
                <div className="p-3 bg-slate-100 rounded-full text-slate-500 mb-3">
                  <Lock className="w-6 h-6" />
                </div>
                <h4 className="text-xs font-bold text-slate-800 mb-1">
                  Доступ к расшифровке ограничен
                </h4>
                <p className="text-[11px] text-slate-500 max-w-xs leading-relaxed">
                  Согласно политике обработки ПДн (152-ФЗ) и разделению ролей, для роли «Наблюдатель» доступ к дословному транскрипту закрыт. Доступ открыт для управляющих и администраторов.
                </p>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/10">
                {parsedTranscriptLines.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-slate-400 text-xs">
                    Стенограмма отсутствует
                  </div>
                ) : isHallPcPair && hallTranscriptLayout === 'columns' ? (
                  <div className="space-y-2" id={`hall-transcript-columns-${call.call_id}`}>
                    <div className="grid grid-cols-2 gap-3 pb-1.5 border-b border-slate-200 text-[10px] font-bold uppercase tracking-wider text-slate-500 sticky top-0 bg-white/95 z-10 py-1">
                      <div>Менеджер · pc-rx1</div>
                      <div>Гость / стойка · pc-rx2</div>
                    </div>
                    {parsedTranscriptLines.map((line, idx) => {
                      const tcMatch = line.match(/^(\[\d{1,3}:\d{2}(?::\d{2})?\])\s*(.*)$/);
                      const timecode = tcMatch ? tcMatch[1] : null;
                      const body = tcMatch ? tcMatch[2] : line;
                      const offsetSec = timecode ? parseTimecodeToSeconds(timecode) : null;
                      const wallClock = formatHallUtteranceWallClock(effectiveCallIso, offsetSec, effectiveTimeZone);

                      if (isHallUnrecognizedSegmentLine(body)) {
                        return (
                          <div
                            key={idx}
                            className="py-1 text-center text-[11px] italic text-slate-400 border-y border-dashed border-slate-200/80"
                          >
                            {timecode && <span className="font-mono not-italic text-[10px] mr-1.5">{timecode}</span>}
                            <span>{body}</span>
                          </div>
                        );
                      }

                      const isManager =
                        /^Менеджер:/i.test(body) ||
                        /^Администратор:/i.test(body) ||
                        /^Оператор:/i.test(body);
                      const cleanLine = body.replace(
                        /^(Менеджер:|Клиент:|Гость:|Администратор:|Оператор:|Автоинформатор:|Неизвестный:)\s*/i,
                        ''
                      );

                      return (
                        <div key={idx} className="grid grid-cols-2 gap-3 items-start group">
                          <div>
                            {isManager && (
                              <div className="space-y-0.5">
                                {timecode && (
                                  <span
                                    className="font-mono text-[10px] text-slate-400 inline-flex items-center gap-1"
                                    title={wallClock ? `Локальное время салона (${effectiveTimeZone}): ${wallClock}` : undefined}
                                  >
                                    <span>{timecode}</span>
                                    {wallClock && (
                                      <span className="opacity-0 group-hover:opacity-100 transition-opacity text-slate-500">
                                        · {wallClock}
                                      </span>
                                    )}
                                  </span>
                                )}
                                <div className="p-2 rounded-lg text-xs leading-relaxed bg-indigo-50 border border-indigo-200/70 text-slate-800">
                                  {cleanLine}
                                </div>
                              </div>
                            )}
                          </div>
                          <div>
                            {!isManager && (
                              <div className="space-y-0.5">
                                {timecode && (
                                  <span
                                    className="font-mono text-[10px] text-slate-400 inline-flex items-center gap-1"
                                    title={wallClock ? `Локальное время салона (${effectiveTimeZone}): ${wallClock}` : undefined}
                                  >
                                    <span>{timecode}</span>
                                    {wallClock && (
                                      <span className="opacity-0 group-hover:opacity-100 transition-opacity text-slate-500">
                                        · {wallClock}
                                      </span>
                                    )}
                                  </span>
                                )}
                                <div className="p-2 rounded-lg text-xs leading-relaxed bg-white border border-slate-200 text-slate-800">
                                  {cleanLine}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  parsedTranscriptLines.map((line, idx) => {
                    const tcMatch = line.match(/^(\[\d{1,3}:\d{2}(?::\d{2})?\])\s*(.*)$/);
                    const timecode = tcMatch ? tcMatch[1] : null;
                    const body = tcMatch ? tcMatch[2] : line;
                    const offsetSec = timecode && call.source === 'hall' ? parseTimecodeToSeconds(timecode) : null;
                    const wallClock =
                      call.source === 'hall'
                        ? formatHallUtteranceWallClock(effectiveCallIso, offsetSec, effectiveTimeZone)
                        : null;

                    // Маркеры «сегмент N не расшифрован» — серый курсив, без принадлежности к репликам
                    if (isHallUnrecognizedSegmentLine(body)) {
                      return (
                        <div key={idx} className="flex items-center justify-center my-1.5">
                          <div className="px-3 py-1 text-[11px] italic text-slate-500 border-y border-dashed border-slate-200 flex items-center gap-1.5 max-w-[95%]">
                            {timecode && (
                              <span
                                className="font-mono not-italic text-[10px] text-slate-400"
                                title={wallClock ? `Локальное время салона (${effectiveTimeZone}): ${wallClock}` : undefined}
                              >
                                {timecode}
                                {wallClock ? ` · ${wallClock}` : ''}
                              </span>
                            )}
                            <span>{body}</span>
                          </div>
                        </div>
                      );
                    }

                    const isIvr = /^Автоинформатор:/i.test(body);
                    const isManager =
                      /^Менеджер:/i.test(body) ||
                      /^Администратор:/i.test(body) ||
                      /^Оператор:/i.test(body);
                    const cleanLine = body.replace(
                      /^(Менеджер:|Клиент:|Гость:|Администратор:|Оператор:|Автоинформатор:|Неизвестный:)\s*/i,
                      ''
                    );
                    const speakerLabel =
                      body.match(
                        /^(Менеджер:|Клиент:|Гость:|Администратор:|Оператор:|Автоинформатор:|Неизвестный:)/i
                      )?.[0] || 'Неизвестный:';
                    const roleDisplay = isHallPcPair
                      ? isManager
                        ? 'Менеджер · pc-rx1'
                        : 'Гость · pc-rx2'
                      : speakerLabel.replace(':', '');

                    if (isIvr) {
                      return (
                        <div key={idx} className="flex flex-col items-center my-1">
                          <span className="text-[10px] font-medium text-slate-400 mb-0.5">
                            {timecode ? `${timecode} · ` : ''}Автоинформатор (АТС)
                          </span>
                          <div className="px-3 py-1.5 rounded-lg text-[11px] leading-relaxed bg-slate-100/80 border border-slate-200/80 text-slate-500 italic text-center max-w-[92%]">
                            {cleanLine}
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div 
                        key={idx} 
                        className={`group flex flex-col max-w-[85%] ${isManager ? 'ml-auto items-end' : 'mr-auto items-start'}`}
                      >
                        <span className="text-[10px] font-medium text-slate-400 mb-0.5 flex items-center gap-1.5">
                          {timecode && (
                            <span
                              className="font-mono text-[10px] text-slate-400 inline-flex items-center gap-1"
                              title={wallClock ? `Локальное время салона (${effectiveTimeZone}): ${wallClock}` : undefined}
                            >
                              <span>{timecode}</span>
                              {wallClock && (
                                <span className="opacity-0 group-hover:opacity-100 transition-opacity text-slate-500">
                                  · {wallClock}
                                </span>
                              )}
                            </span>
                          )}
                          <span className="capitalize">{roleDisplay}</span>
                        </span>
                        <div className={`p-2.5 rounded-xl text-xs leading-relaxed ${
                          isManager 
                            ? 'bg-indigo-600 text-white rounded-br-none' 
                            : 'bg-white border border-slate-200 text-slate-800 rounded-bl-none shadow-3xs'
                        }`}>
                          {cleanLine}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

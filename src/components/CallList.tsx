/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo } from 'react';
import { 
  Search, Filter, AlertTriangle, CheckCircle, Clock, XCircle, 
  RefreshCw, Download, ExternalLink, Zap, ShieldCheck, X, 
  RotateCcw, Flame, CheckCircle2, Star, PhoneMissed, SlidersHorizontal,
  ChevronDown, ChevronUp, PhoneIncoming, PhoneOutgoing, Tag, Tags,
  Calendar, User, Smile, Frown, Meh, Award, FileText, FileSpreadsheet, Check
} from 'lucide-react';
import { CallRecord } from '../types.js';
import { getTagBadgeStyle } from './CallDetails.js';
import { deduplicateCalls } from '../services/callUtils.js';
import { resolveCallAdministratorName, UNIDENTIFIED_ADMINISTRATOR_LABEL } from '../services/administratorIdentity.js';
import {
  CallListSortMode,
  getHallClassMeta,
  getHallSourceLabel,
  sortCallsPreservingHallClassRules,
} from '../services/hallUiUtils.js';

interface CallListProps {
  calls: CallRecord[];
  selectedCallId: string | null;
  onSelectCall: (id: string) => void;
  onClearDemoCalls?: () => Promise<void>;
  userRole?: string;
  authToken?: string | null;
  salonId?: string;
  salonTimeZone?: string;
  dateRange?: string;
  onDateRangeChange?: (nextDateRange: string) => void;
  isDateRangeLoading?: boolean;
  onOpenHallUpload?: () => void;
}

const STATUS_BADGES: Record<string, { label: string; className: string }> = {
  no_speech: { label: 'Речь не обнаружена', className: 'bg-slate-100 text-slate-700 border-slate-300' },
  needs_transcription: { label: 'Требует расшифровки', className: 'bg-amber-100 text-amber-800 border-amber-300' },
  missed: { label: 'Пропущен', className: 'bg-amber-50 text-amber-600 border-amber-200' },
  Cancel: { label: 'Отменен', className: 'bg-rose-50 text-rose-600 border-rose-200' },
  Busy: { label: 'Занято', className: 'bg-amber-50 text-amber-700 border-amber-200' },
  NotAvailable: { label: 'Недоступен', className: 'bg-slate-100 text-slate-600 border-slate-300' },
  NotAllowed: { label: 'Запрещен', className: 'bg-red-50 text-red-600 border-red-200' },
  NotFound: { label: 'Не найден', className: 'bg-purple-50 text-purple-600 border-purple-200' }
};

export function getCallStarRating(score: number | null | undefined): number | null {
  if (score === null || score === undefined || isNaN(score)) return null;
  return Math.max(1, Math.min(5, Math.ceil(score / 2)));
}

export type CallSentimentLevel = 'aggressive' | 'discontent' | 'positive' | 'neutral';

export function getCallSentimentVisual(call: CallRecord): {
  level: CallSentimentLevel;
  label: string;
  dotClass: string;
  borderClass: string;
  rowTintClass: string;
  badgeClass: string;
} {
  const clientTone = (call.key_facts?.tone_client || '').toLowerCase().trim();
  const managerTone = (call.key_facts?.tone_manager || '').toLowerCase().trim();
  const combined = `${clientTone} ${managerTone}`;
  const isDispute = Boolean(call.key_facts?.is_dispute);

  const isAggressive =
    clientTone.includes('агресс') ||
    clientTone.includes('aggressive') ||
    clientTone.includes('скандал') ||
    clientTone.includes('груб') ||
    clientTone.includes('хамств') ||
    combined.includes('агресс') ||
    combined.includes('aggressive');

  if (isAggressive) {
    return {
      level: 'aggressive',
      label: call.key_facts?.tone_client || 'Агрессивная',
      dotClass: 'w-2.5 h-2.5 rounded-full bg-rose-600 ring-2 ring-rose-200 shrink-0',
      borderClass: 'border-l-rose-600',
      rowTintClass: 'bg-rose-50/45 hover:bg-rose-50/75',
      badgeClass: 'bg-rose-50 text-rose-700 border-rose-300',
    };
  }

  const isDiscontent =
    clientTone.includes('недовол') ||
    clientTone.includes('discontent') ||
    clientTone.includes('негатив') ||
    clientTone.includes('negative') ||
    clientTone.includes('раздраж') ||
    clientTone.includes('претенз') ||
    clientTone.includes('жалоб') ||
    clientTone.includes('разочар') ||
    clientTone.includes('напряж') ||
    managerTone.includes('оборонительн') ||
    managerTone.includes('негатив') ||
    isDispute;

  if (isDiscontent) {
    return {
      level: 'discontent',
      label: call.key_facts?.tone_client || 'Недовольство',
      dotClass: 'w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-amber-200 shrink-0',
      borderClass: 'border-l-amber-500',
      rowTintClass: 'bg-amber-50/35 hover:bg-amber-50/65',
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-300',
    };
  }

  const isPositive =
    clientTone.includes('позитив') ||
    clientTone.includes('positive') ||
    clientTone.includes('доброжелат') ||
    clientTone.includes('дружелюб') ||
    clientTone.includes('радост') ||
    /(?:^|\s)довол/.test(clientTone);

  if (isPositive) {
    return {
      level: 'positive',
      label: call.key_facts?.tone_client || 'Позитивная',
      dotClass: 'w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-100 shrink-0',
      borderClass: 'border-l-emerald-400',
      rowTintClass: 'hover:bg-slate-50',
      badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    };
  }

  return {
    level: 'neutral',
    label: call.key_facts?.tone_client || 'Нейтральная',
    dotClass: 'w-2 h-2 rounded-full bg-slate-300 shrink-0',
    borderClass: 'border-l-slate-300',
    rowTintClass: 'hover:bg-slate-50',
    badgeClass: 'bg-slate-50 text-slate-600 border-slate-200',
  };
}

export const POPULAR_KEYWORDS = [
  'Маникюр',
  'Педикюр',
  'Шеллак',
  'Запись',
  'Оплата',
  'Претензия',
  'Скидка',
  'Перенос',
  'Озон',
  'Консультация',
  'Отказ'
];

export function CallList({
  calls,
  selectedCallId,
  onSelectCall,
  onClearDemoCalls,
  userRole,
  authToken,
  salonId,
  salonTimeZone = 'Europe/Samara',
  dateRange = 'all',
  onDateRangeChange,
  isDateRangeLoading = false,
  onOpenHallUpload,
}: CallListProps) {
  const [searchTerm, setSearchTerm] = useState('');
  
  // Primary Filter Criteria: Date Range, Star Rating (1-5), and Keywords
  const [datePreset, setDatePreset] = useState<string>('all');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [isCalendarDropdownOpen, setIsCalendarDropdownOpen] = useState<boolean>(false);
  const [starFilter, setStarFilter] = useState<number | 'all' | 'none'>('all');
  const [starFilterMode, setStarFilterMode] = useState<'exact' | 'min'>('exact');
  const [keywordFilter, setKeywordFilter] = useState<string>('');

  // Additional Filter Criteria
  const [operatorFilter, setOperatorFilter] = useState<string>('all');
  const [scoreFilter, setScoreFilter] = useState<string>('all');
  const [toneFilter, setToneFilter] = useState<string>('all');

  // Secondary filters
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [disputeFilter, setDisputeFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [quickPreset, setQuickPreset] = useState<string>('all');

  // Hall & Source filters + sorting (H-A never floated to top in problematic sort)
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [hallClassFilter, setHallClassFilter] = useState<string>('all');
  const [hallIdFilter, setHallIdFilter] = useState<string>('all');
  const [sortMode, setSortMode] = useState<CallListSortMode>('date_desc');

  // Panel state
  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState<boolean>(true);
  const [isClearingDemo, setIsClearingDemo] = useState(false);

  // Export state for reports
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [exportingType, setExportingType] = useState<string | null>(null);
  const [exportSuccessMsg, setExportSuccessMsg] = useState<string | null>(null);
  const [exportErrorMsg, setExportErrorMsg] = useState<string | null>(null);

  // Clean deduplicated calls list
  const uniqueCalls = useMemo(() => {
    return deduplicateCalls(calls || []);
  }, [calls]);

  // Check if any demo calls exist
  const hasDemoCalls = useMemo(() => {
    return uniqueCalls.some(c => c.is_demo || c.call_id === 'megafon-call-89101' || c.call_id === 'megafon-call-89102');
  }, [uniqueCalls]);

  // Available unique administrators by spoken intro name with call count
  const availableOperators = useMemo(() => {
    const map = new Map<string, number>();
    uniqueCalls.forEach(c => {
      const op = resolveCallAdministratorName(c).name;
      map.set(op, (map.get(op) || 0) + 1);
    });
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => {
        const aUnid = a.name === UNIDENTIFIED_ADMINISTRATOR_LABEL;
        const bUnid = b.name === UNIDENTIFIED_ADMINISTRATOR_LABEL;
        if (aUnid !== bUnid) return aUnid ? 1 : -1;
        return b.count - a.count || a.name.localeCompare(b.name, 'ru');
      });
  }, [uniqueCalls]);

  // Available unique tags across all calls
  const availableTags = useMemo(() => {
    const tagSet = new Set<string>();
    uniqueCalls.forEach(c => {
      if (Array.isArray(c.tags)) {
        c.tags.forEach(t => {
          if (t && typeof t === 'string' && t.trim()) {
            tagSet.add(t.trim());
          }
        });
      }
    });
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [uniqueCalls]);

  // Available unique hall_id values across hall records + total hall count
  const availableHallIds = useMemo(() => {
    const set = new Set<string>();
    uniqueCalls.forEach((c) => {
      if (c.source === 'hall' && c.hall_id && c.hall_id.trim()) {
        set.add(c.hall_id.trim());
      }
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [uniqueCalls]);

  const hallCallsCount = useMemo(
    () => uniqueCalls.filter((c) => c.source === 'hall').length,
    [uniqueCalls]
  );

  const isHallFilterActive =
    sourceFilter === 'hall' ||
    sourceFilter === 'dictaphone' ||
    sourceFilter === 'petlichka' ||
    sourceFilter === 'pc_recorder' ||
    hallClassFilter !== 'all' ||
    hallIdFilter !== 'all';

  // Quick statistics calculation for preset chip badges
  const presetStats = useMemo(() => {
    let disputes = 0;
    let booked = 0;
    let declined = 0;
    let lowScore = 0;
    let topScore = 0;
    let missed = 0;
    let processing = 0;

    uniqueCalls.forEach(call => {
      if (call.key_facts?.is_dispute) disputes++;
      if (call.booking_status === 'согласие' || call.key_facts?.call_outcome === 'запись') booked++;
      if (call.booking_status === 'отказ' || call.key_facts?.call_outcome === 'отказ') declined++;
      if (call.operator_score !== null && call.operator_score !== undefined) {
        if (call.operator_score < 5) lowScore++;
        if (call.operator_score >= 8) topScore++;
      }
      if (call.status === 'missed') missed++;
      if (call.status === 'processing') processing++;
    });

    return { disputes, booked, declined, lowScore, topScore, missed, processing };
  }, [uniqueCalls]);

  // Star rating distribution calculation for counter badges (1-5 stars)
  const starDistribution = useMemo(() => {
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let unrated = 0;
    uniqueCalls.forEach(call => {
      const star = getCallStarRating(call.operator_score);
      if (star !== null) {
        counts[star] = (counts[star] || 0) + 1;
      } else {
        unrated++;
      }
    });
    return { counts, unrated };
  }, [uniqueCalls]);

  // Форматирование даты в часовом поясе салона (SALON_TIMEZONE, YYYY-MM-DD)
  const formatDateInSalonTz = (dateInput: Date | string, timeZone?: string): string => {
    const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
    if (isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone || salonTimeZone || 'Europe/Samara',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    } catch {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
  };

  const formatYmdToRu = (ymd: string): string => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
    const [y, m, d] = ymd.split('-');
    return `${d}.${m}.${y}`;
  };

  // Map internal datePreset to canonical API `date_range` query parameter
  const emitApiDateRange = (nextRange: string) => {
    if (onDateRangeChange) {
      onDateRangeChange(nextRange || 'all');
    }
  };

  // Keep local preset/dates synchronized if parent resets or updates `dateRange`
  React.useEffect(() => {
    const normalized = (dateRange || 'all').trim();
    if (normalized === 'all' && datePreset !== 'all' && !startDate && !endDate) {
      setDatePreset('all');
    }
  }, [dateRange]);

  // Date preset helper synchronizing preset with startDate/endDate (Europe/Samara) and API `date_range`
  const handleDatePresetChange = (preset: string) => {
    const canonicalPreset = preset === 'day' ? 'today' : preset;
    setDatePreset(canonicalPreset);
    const todayYmd = formatDateInSalonTz(new Date());
    const [yStr, mStr, dStr] = todayYmd.split('-');
    const baseUtc = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr)));
    const shiftDays = (deltaDays: number): string => {
      const dt = new Date(baseUtc.getTime() + deltaDays * 24 * 60 * 60 * 1000);
      return dt.toISOString().slice(0, 10);
    };

    if (canonicalPreset === 'all') {
      setStartDate('');
      setEndDate('');
      emitApiDateRange('all');
    } else if (canonicalPreset === 'today') {
      setStartDate(todayYmd);
      setEndDate(todayYmd);
      emitApiDateRange('day');
    } else if (canonicalPreset === 'yesterday') {
      const yestStr = shiftDays(-1);
      setStartDate(yestStr);
      setEndDate(yestStr);
      emitApiDateRange('yesterday');
    } else if (canonicalPreset === 'week') {
      setStartDate(shiftDays(-6));
      setEndDate(todayYmd);
      emitApiDateRange('week');
    } else if (canonicalPreset === 'this_month') {
      setStartDate(`${yStr}-${mStr}-01`);
      setEndDate(todayYmd);
      emitApiDateRange('this_month');
    } else if (canonicalPreset === 'month') {
      setStartDate(shiftDays(-29));
      setEndDate(todayYmd);
      emitApiDateRange('month');
    }
  };

  const handleStartDateChange = (val: string) => {
    let nextEnd = endDate;
    setStartDate(val);
    if (val && nextEnd && val > nextEnd) {
      nextEnd = val;
      setEndDate(nextEnd);
    }
    const nextPreset = val || nextEnd ? 'custom' : 'all';
    setDatePreset(nextPreset);
    emitApiDateRange(val || nextEnd ? `${val}:${nextEnd}` : 'all');
  };

  const handleEndDateChange = (val: string) => {
    let nextStart = startDate;
    setEndDate(val);
    if (val && nextStart && val < nextStart) {
      nextStart = val;
      setStartDate(nextStart);
    }
    const nextPreset = nextStart || val ? 'custom' : 'all';
    setDatePreset(nextPreset);
    emitApiDateRange(nextStart || val ? `${nextStart}:${val}` : 'all');
  };

  const calendarDropdownLabel = useMemo(() => {
    if (datePreset === 'today' || dateRange === 'day') return 'День';
    if (datePreset === 'yesterday' || dateRange === 'yesterday') return 'Вчера';
    if (datePreset === 'week' || dateRange === 'week') return 'Неделя';
    if (datePreset === 'month' || dateRange === 'month') return 'Месяц';
    if (datePreset === 'this_month' || dateRange === 'this_month') return 'Этот месяц';
    if (startDate || endDate) {
      if (startDate && endDate && startDate === endDate) return formatYmdToRu(startDate);
      return `${startDate ? formatYmdToRu(startDate) : '…'} — ${endDate ? formatYmdToRu(endDate) : '…'}`;
    }
    return 'Период';
  }, [datePreset, dateRange, startDate, endDate]);

  const isDateFilterActive = datePreset !== 'all' || startDate !== '' || endDate !== '' || (dateRange !== '' && dateRange !== 'all');

  // Tone matching logic helper
  const matchesTone = (call: CallRecord, toneChoice: string): boolean => {
    if (toneChoice === 'all') return true;
    const clientTone = (call.key_facts?.tone_client || '').toLowerCase().trim();
    const managerTone = (call.key_facts?.tone_manager || '').toLowerCase().trim();
    const combined = `${clientTone} ${managerTone}`;

    if (toneChoice === 'positive') {
      return (
        combined.includes('позитив') ||
        combined.includes('positive') ||
        /(?:^|\s)довол/.test(combined) ||
        combined.includes('радост') ||
        combined.includes('вежлив')
      ) && !combined.includes('недовол') && !combined.includes('негатив') && !combined.includes('агресс');
    }

    if (toneChoice === 'neutral') {
      return (combined.includes('нейтрал') || combined.includes('спокойн')) &&
             !combined.includes('негатив') && !combined.includes('недовол') && !combined.includes('агресс');
    }

    if (toneChoice === 'negative') {
      return combined.includes('негатив') ||
             combined.includes('недовол') ||
             combined.includes('агресс') ||
             combined.includes('раздраж') ||
             combined.includes('претензи') ||
             combined.includes('жалоб') ||
             Boolean(call.key_facts?.is_dispute);
    }

    return true;
  };

  // Date range matching logic helper (сравнение календарной даты в часовом поясе салона)
  const matchesDate = (timestamp: string, callTz?: string): boolean => {
    if (datePreset === 'all' && !startDate && !endDate) return true;
    const callYmd = formatDateInSalonTz(timestamp, callTz || salonTimeZone);
    if (!callYmd) return true;

    if (startDate && callYmd < startDate) return false;
    if (endDate && callYmd > endDate) return false;
    return true;
  };

  // Main filter engine with deduplication protection
  const filteredCalls = useMemo(() => {
    const term = searchTerm.toLowerCase().trim();
    const kw = keywordFilter.toLowerCase().trim();
    const seenIds = new Set<string>();

    return uniqueCalls.filter(call => {
      if (!call || !call.call_id) return false;
      if (seenIds.has(call.call_id)) return false;

      // Helper function to match text across all relevant call facts and content
      const matchesSearch = (query: string): boolean => {
        if (!query) return true;
        const q = query.toLowerCase().trim();
        if (!q) return true;

        const maskedPhone = (call.client_phone_masked || '').toLowerCase();
        const clientName = (call.client_name || '').toLowerCase();
        const operatorName = `${resolveCallAdministratorName(call).name} ${call.operator_name || ''}`.toLowerCase();
        const callId = (call.call_id || '').toLowerCase();
        const summary = (call.summary || '').toLowerCase();
        const transcript = (call.transcript || '').toLowerCase();
        const comment = (call.operator_comment || '').toLowerCase();
        const issue = (call.key_facts?.client_issue || '').toLowerCase();
        const disputeReason = (call.key_facts?.dispute_reason || '').toLowerCase();
        const service = (call.key_facts?.service || '').toLowerCase();
        const master = (call.key_facts?.master || '').toLowerCase();
        const appointmentDate = (call.key_facts?.appointment_date || '').toLowerCase();
        const appointmentTime = (call.key_facts?.appointment_time || '').toLowerCase();
        const triggerPhrases = Array.isArray(call.trigger_phrases) ? call.trigger_phrases.join(' ').toLowerCase() : '';
        const promises = Array.isArray(call.key_facts?.promises) ? call.key_facts.promises.join(' ').toLowerCase() : '';
        const nextSteps = Array.isArray(call.next_steps) ? call.next_steps.join(' ').toLowerCase() : '';
        const mistakes = Array.isArray(call.operator_mistakes) 
          ? call.operator_mistakes.join(' ').toLowerCase() 
          : (typeof call.operator_mistakes === 'string' ? (call.operator_mistakes as string).toLowerCase() : '');
        const recommendations = Array.isArray(call.operator_recommendations) 
          ? call.operator_recommendations.join(' ').toLowerCase() 
          : (typeof call.operator_recommendations === 'string' ? (call.operator_recommendations as string).toLowerCase() : '');
        const tagText = Array.isArray(call.tags) ? call.tags.join(' ').toLowerCase() : '';

        return (
          maskedPhone.includes(q) ||
          clientName.includes(q) ||
          operatorName.includes(q) ||
          callId.includes(q) ||
          summary.includes(q) ||
          transcript.includes(q) ||
          comment.includes(q) ||
          issue.includes(q) ||
          disputeReason.includes(q) ||
          service.includes(q) ||
          master.includes(q) ||
          appointmentDate.includes(q) ||
          appointmentTime.includes(q) ||
          triggerPhrases.includes(q) ||
          promises.includes(q) ||
          nextSteps.includes(q) ||
          mistakes.includes(q) ||
          recommendations.includes(q) ||
          tagText.includes(q)
        );
      };

      // 1. Keyword and Search Term Filtering
      if (term && !matchesSearch(term)) return false;
      if (kw && !matchesSearch(kw)) return false;

      // 2. Date Filter (Параметр: диапазон дат)
      if (!matchesDate(call.started_at || call.timestamp, call.started_at_timezone)) {
        return false;
      }

      // 3. 1-5 Star Rating Filter (Параметр: оценка 1-5 звезд)
      if (starFilter !== 'all') {
        const callStar = getCallStarRating(call.operator_score);
        if (starFilter === 'none') {
          if (callStar !== null) return false;
        } else {
          if (callStar === null) return false;
          if (starFilterMode === 'min') {
            if (callStar < (starFilter as number)) return false;
          } else {
            if (callStar !== starFilter) return false;
          }
        }
      }

      // 4. Operator Name Filter (Параметр: по имени представления администратора)
      if (operatorFilter !== 'all') {
        const op = resolveCallAdministratorName(call).name.trim().toLowerCase();
        if (op !== operatorFilter.trim().toLowerCase()) return false;
      }

      // 5. Raw AI Score Filter (Параметр: по оценке ИИ)
      if (scoreFilter !== 'all') {
        const score = call.operator_score;
        if (scoreFilter === 'high') {
          if (score === null || score === undefined || score < 8) return false;
        } else if (scoreFilter === 'medium') {
          if (score === null || score === undefined || score < 5 || score > 7) return false;
        } else if (scoreFilter === 'low') {
          if (score === null || score === undefined || score >= 5) return false;
        } else if (scoreFilter === 'none') {
          if (score !== null && score !== undefined) return false;
        }
      }

      // 6. Conversation Tone Filter (Параметр: по тональности разговора)
      if (!matchesTone(call, toneFilter)) {
        return false;
      }

      // 7. Quick preset filter
      if (quickPreset !== 'all') {
        if (quickPreset === 'disputes' && !call.key_facts?.is_dispute) return false;
        if (quickPreset === 'booked' && call.booking_status !== 'согласие' && call.key_facts?.call_outcome !== 'запись') return false;
        if (quickPreset === 'declined' && call.booking_status !== 'отказ' && call.key_facts?.call_outcome !== 'отказ') return false;
        if (quickPreset === 'low_score') {
          const sc = call.operator_score;
          if (sc === null || sc === undefined || sc >= 5) return false;
        }
        if (quickPreset === 'top_score') {
          const sc = call.operator_score;
          if (sc === null || sc === undefined || sc < 8) return false;
        }
        if (quickPreset === 'missed' && call.status !== 'missed') return false;
        if (quickPreset === 'processing' && call.status !== 'processing') return false;
      }

      // 8. Status filter (Анализ и статус записи)
      if (statusFilter !== 'all') {
        if (statusFilter === 'completed' && call.status !== 'completed') return false;
        if (statusFilter === 'processing' && call.status !== 'processing') return false;
        if (statusFilter === 'failed' && call.status !== 'failed') return false;
        if (statusFilter === 'missed' && call.status !== 'missed') return false;
        if (statusFilter === 'booked') {
          const isBooked = call.booking_status === 'согласие' || call.key_facts?.call_outcome === 'запись';
          if (!isBooked) return false;
        }
        if (statusFilter === 'declined') {
          const isDeclined = call.booking_status === 'отказ' || call.key_facts?.call_outcome === 'отказ';
          if (!isDeclined) return false;
        }
        if (statusFilter === 'consultation') {
          const isConsult = call.booking_status === 'консультация' || call.key_facts?.call_outcome === 'консультация';
          if (!isConsult) return false;
        }
      }

      // 9. Model filter
      if (modelFilter !== 'all') {
        if (call.model_used !== modelFilter) return false;
      }

      // 10. Dispute filter
      if (disputeFilter !== 'all') {
        if (disputeFilter === 'dispute' && !call.key_facts?.is_dispute) return false;
        if (disputeFilter === 'no_dispute' && call.key_facts?.is_dispute) return false;
      }

      // 11. Categorical Tag filter
      if (tagFilter !== 'all') {
        if (!Array.isArray(call.tags) || !call.tags.includes(tagFilter)) return false;
      }

      // 12. Source filter (Телефон / Зал / Диктофон / Петличка / ПК-рекордер)
      if (sourceFilter !== 'all') {
        const isHall = call.source === 'hall';
        if (sourceFilter === 'phone' && isHall) return false;
        if (sourceFilter === 'hall' && !isHall) return false;
        if (sourceFilter === 'dictaphone' && (!isHall || (call.hall_source && call.hall_source !== 'dictaphone'))) return false;
        if (sourceFilter === 'petlichka' && (!isHall || call.hall_source !== 'petlichka')) return false;
        if (sourceFilter === 'pc_recorder' && (!isHall || call.hall_source !== 'pc_recorder')) return false;
      }

      // 13. Hall class filter (H-A..H-D)
      if (hallClassFilter !== 'all') {
        const callHallClass = call.hall_class || call.hall_consultation?.hall_class;
        if (call.source !== 'hall' || callHallClass !== hallClassFilter) return false;
      }

      // 14. Hall ID filter
      if (hallIdFilter !== 'all') {
        if (call.source !== 'hall' || (call.hall_id || '').trim() !== hallIdFilter) return false;
      }

      seenIds.add(call.call_id);
      return true;
    });
  }, [uniqueCalls, searchTerm, keywordFilter, datePreset, startDate, endDate, starFilter, starFilterMode, operatorFilter, scoreFilter, toneFilter, quickPreset, statusFilter, modelFilter, disputeFilter, tagFilter, sourceFilter, hallClassFilter, hallIdFilter, salonTimeZone]);

  // Сортировка списка: по умолчанию по времени; при сортировке по проблемности/баллам пустые H-A не поднимаются наверх
  const sortedFilteredCalls = useMemo(() => {
    return sortCallsPreservingHallClassRules(filteredCalls, sortMode);
  }, [filteredCalls, sortMode]);

  // Count active filters
  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (searchTerm.trim() !== '') count++;
    if (keywordFilter.trim() !== '') count++;
    if (datePreset !== 'all' || startDate !== '' || endDate !== '') count++;
    if (starFilter !== 'all') count++;
    if (operatorFilter !== 'all') count++;
    if (scoreFilter !== 'all') count++;
    if (toneFilter !== 'all') count++;
    if (quickPreset !== 'all') count++;
    if (statusFilter !== 'all') count++;
    if (modelFilter !== 'all') count++;
    if (disputeFilter !== 'all') count++;
    if (tagFilter !== 'all') count++;
    if (sourceFilter !== 'all') count++;
    if (hallClassFilter !== 'all') count++;
    if (hallIdFilter !== 'all') count++;
    return count;
  }, [searchTerm, keywordFilter, datePreset, startDate, endDate, starFilter, operatorFilter, scoreFilter, toneFilter, quickPreset, statusFilter, modelFilter, disputeFilter, tagFilter, sourceFilter, hallClassFilter, hallIdFilter]);

  const resetAllFilters = () => {
    setSearchTerm('');
    setKeywordFilter('');
    setDatePreset('all');
    setStartDate('');
    setEndDate('');
    emitApiDateRange('all');
    setStarFilter('all');
    setStarFilterMode('exact');
    setOperatorFilter('all');
    setScoreFilter('all');
    setToneFilter('all');
    setQuickPreset('all');
    setStatusFilter('all');
    setModelFilter('all');
    setDisputeFilter('all');
    setTagFilter('all');
    setSourceFilter('all');
    setHallClassFilter('all');
    setHallIdFilter('all');
    setSortMode('date_desc');
  };

  const getScoreColor = (score: number | null | undefined) => {
    if (score === null || score === undefined) return 'bg-slate-100 text-slate-500 border-slate-200';
    if (score >= 8) return 'bg-emerald-100 text-emerald-800 border-emerald-300';
    if (score >= 5) return 'bg-amber-100 text-amber-800 border-amber-300';
    return 'bg-rose-100 text-rose-800 border-rose-300';
  };

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const formatDate = (isoString: string, callTz?: string) => {
    const date = new Date(isoString);
    return date.toLocaleString('ru-RU', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: callTz || salonTimeZone || 'Europe/Samara'
    });
  };

  const handleExportTable = async (format: 'pdf' | 'csv', scope: 'filtered' | 'all') => {
    const targetCalls = scope === 'filtered' ? filteredCalls : uniqueCalls;
    if (targetCalls.length === 0) {
      setExportErrorMsg('Выборка пуста — нет звонков для экспорта');
      return;
    }
    const stateKey = `${scope}-${format}`;
    setExportingType(stateKey);
    setExportErrorMsg(null);
    setExportSuccessMsg(null);

    try {
      const endpoint = format === 'pdf' ? '/api/calls/export-table-pdf' : '/api/calls/export-table-csv';
      const periodDesc = startDate || endDate
        ? `, период ${startDate ? formatYmdToRu(startDate) : '...'} — ${endDate ? formatYmdToRu(endDate) : '...'}`
        : '';
      const filterDesc = scope === 'filtered' && activeFiltersCount > 0
        ? `Выборка (${targetCalls.length} звонков из ${uniqueCalls.length}${periodDesc})`
        : `Полный реестр (${targetCalls.length} звонков)`;

      const callIds = targetCalls.map(c => c.call_id);
      const exportHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      const effectiveToken = authToken || (typeof localStorage !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null);
      if (effectiveToken) exportHeaders['Authorization'] = `Bearer ${effectiveToken}`;
      if (userRole) exportHeaders['x-user-role'] = userRole;
      if (salonId) exportHeaders['x-salon-id'] = salonId;
      const exportParams = new URLSearchParams();
      if (salonId) exportParams.set('salon_id', salonId);
      if (dateRange && dateRange !== 'all') exportParams.set('date_range', dateRange);
      const endpointWithParams = exportParams.toString() ? `${endpoint}?${exportParams.toString()}` : endpoint;
      const response = await fetch(endpointWithParams, {
        method: 'POST',
        headers: exportHeaders,
        body: JSON.stringify({
          call_ids: scope === 'filtered' ? callIds : undefined,
          filterTitle: filterDesc,
          salon_id: salonId || undefined,
          date_range: dateRange && dateRange !== 'all' ? dateRange : undefined,
        }),
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `Ошибка сервера при формировании ${format.toUpperCase()} (${response.status})`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const dateStr = new Date().toISOString().slice(0, 10);
      a.download = `Reestr_Zvonkov_${scope === 'filtered' ? 'vyborka' : 'vse'}_${dateStr}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);

      setExportSuccessMsg(`Файл ${format.toUpperCase()} (${scope === 'filtered' ? 'выборка' : 'вся таблица'}) успешно сформирован`);
      setIsExportMenuOpen(false);
      setTimeout(() => setExportSuccessMsg(null), 4000);
    } catch (err: any) {
      setExportErrorMsg(err.message || 'Ошибка формирования отчета');
    } finally {
      setExportingType(null);
    }
  };

  const handleExportSelectedCall = async (format: 'pdf' | 'csv') => {
    if (!selectedCallId) return;
    const stateKey = `selected-${format}`;
    setExportingType(stateKey);
    setExportErrorMsg(null);
    setExportSuccessMsg(null);

    try {
      const endpoint = format === 'pdf'
        ? `/api/calls/${selectedCallId}/export-pdf`
        : `/api/calls/${selectedCallId}/export-csv`;
      const exportHeaders: Record<string, string> = {};
      const effectiveToken = authToken || (typeof localStorage !== 'undefined' ? localStorage.getItem('callqa_auth_token') : null);
      if (effectiveToken) exportHeaders['Authorization'] = `Bearer ${effectiveToken}`;
      if (userRole) exportHeaders['x-user-role'] = userRole;
      if (salonId) exportHeaders['x-salon-id'] = salonId;
      const endpointWithSalon = salonId ? `${endpoint}?salon_id=${encodeURIComponent(salonId)}` : endpoint;

      const response = await fetch(endpointWithSalon, { headers: exportHeaders });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `Ошибка сервера (${response.status})`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Otchet_${selectedCallId}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);

      setExportSuccessMsg(`Отчет звонка #${selectedCallId.length > 8 ? selectedCallId.slice(-6) : selectedCallId} в ${format.toUpperCase()} успешно сохранен`);
      setIsExportMenuOpen(false);
      setTimeout(() => setExportSuccessMsg(null), 4000);
    } catch (err: any) {
      setExportErrorMsg(err.message || 'Ошибка выгрузки звонка');
    } finally {
      setExportingType(null);
    }
  };

  const selectedCallObj = useMemo(() => {
    if (!selectedCallId) return null;
    return uniqueCalls.find(c => c.call_id === selectedCallId) || null;
  }, [uniqueCalls, selectedCallId]);

  return (
    <div className="flex flex-col h-full bg-white border border-slate-100 rounded-2xl shadow-xs overflow-hidden" id="call-list-panel">
      {/* 1. Header with Title, Search bar, Filter Panel Toggle, and Export Menu */}
      <div className="p-4 border-b border-slate-100 bg-slate-50/50 space-y-3">
        <div className="flex justify-between items-center gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-bold text-slate-800 tracking-tight">Журнал звонков</h2>
            <span className="text-xs bg-slate-200/70 text-slate-700 font-semibold px-2 py-0.5 rounded-full tabular-nums">
              {filteredCalls.length} из {calls.length}
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap justify-end">
            {/* Calendar Period Dropdown Filter (день / неделя / месяц / произвольный период -> date_range API) */}
            <div className="relative">
              <button
                type="button"
                id="btn-calendar-date-range-dropdown"
                onClick={() => {
                  setIsCalendarDropdownOpen(prev => !prev);
                  setIsExportMenuOpen(false);
                }}
                className={`text-xs px-2.5 py-1.5 rounded-xl border flex items-center gap-1.5 font-semibold transition-all cursor-pointer ${
                  isCalendarDropdownOpen || isDateFilterActive
                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-3xs'
                    : 'bg-white text-slate-700 hover:bg-slate-50 border-slate-200 shadow-3xs'
                }`}
                title="Календарный фильтр периода (отправляет date_range в API)"
              >
                {isDateRangeLoading ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Calendar className={`w-3.5 h-3.5 ${isCalendarDropdownOpen || isDateFilterActive ? 'text-white' : 'text-indigo-600'}`} />
                )}
                <span>{calendarDropdownLabel}</span>
                <ChevronDown className={`w-3.5 h-3.5 opacity-80 transition-transform ${isCalendarDropdownOpen ? 'rotate-180' : ''}`} />
              </button>

              {isCalendarDropdownOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setIsCalendarDropdownOpen(false)}
                  />
                  <div
                    id="calendar-date-range-popover"
                    className="absolute right-0 mt-1.5 w-72 bg-white rounded-xl shadow-xl border border-slate-200 z-50 p-3 text-xs space-y-2.5 animate-in fade-in zoom-in-95 duration-100"
                  >
                    <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                      <span className="font-bold text-slate-900 flex items-center gap-1.5">
                        <Calendar className="w-3.5 h-3.5 text-indigo-600" /> Период звонков
                      </span>
                      {isDateFilterActive && (
                        <button
                          type="button"
                          onClick={() => {
                            handleDatePresetChange('all');
                            setIsCalendarDropdownOpen(false);
                          }}
                          className="text-[11px] font-semibold text-rose-600 hover:text-rose-800 cursor-pointer"
                        >
                          Сбросить
                        </button>
                      )}
                    </div>

                    <div className="space-y-1">
                      {[
                        { id: 'today', apiVal: 'day', label: 'День', sub: 'Звонки за сегодня' },
                        { id: 'week', apiVal: 'week', label: 'Неделя', sub: 'Последние 7 дней' },
                        { id: 'month', apiVal: 'month', label: 'Месяц', sub: 'Последние 30 дней' },
                        { id: 'all', apiVal: 'all', label: 'Весь период', sub: 'Все доступные звонки' },
                      ].map((opt) => {
                        const isSelected =
                          (opt.id === 'today' && (datePreset === 'today' || dateRange === 'day')) ||
                          (opt.id === 'week' && (datePreset === 'week' || dateRange === 'week')) ||
                          (opt.id === 'month' && (datePreset === 'month' || dateRange === 'month')) ||
                          (opt.id === 'all' && !isDateFilterActive);
                        return (
                          <button
                            key={opt.apiVal}
                            type="button"
                            id={`calendar-dropdown-option-${opt.apiVal}`}
                            onClick={() => {
                              handleDatePresetChange(opt.id);
                              setIsCalendarDropdownOpen(false);
                            }}
                            className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors flex items-center justify-between cursor-pointer ${
                              isSelected
                                ? 'bg-indigo-50 text-indigo-900 border border-indigo-200 font-semibold'
                                : 'text-slate-700 hover:bg-slate-50 border border-transparent'
                            }`}
                          >
                            <div>
                              <div className="leading-tight">{opt.label}</div>
                              <div className="text-[10px] text-slate-400 font-normal">{opt.sub}</div>
                            </div>
                            {isSelected && <Check className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>

                    <div className="pt-2 border-t border-slate-100 space-y-2">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        Выбрать даты в календаре
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label htmlFor="calendar-dropdown-start" className="block text-[10px] font-semibold text-slate-500 mb-1">
                            С
                          </label>
                          <input
                            id="calendar-dropdown-start"
                            type="date"
                            value={startDate}
                            max={endDate || undefined}
                            onChange={(e) => handleStartDateChange(e.target.value)}
                            className="w-full text-[11px] px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 focus:bg-white focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label htmlFor="calendar-dropdown-end" className="block text-[10px] font-semibold text-slate-500 mb-1">
                            По
                          </label>
                          <input
                            id="calendar-dropdown-end"
                            type="date"
                            value={endDate}
                            min={startDate || undefined}
                            onChange={(e) => handleEndDateChange(e.target.value)}
                            className="w-full text-[11px] px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 focus:bg-white focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Export Reports Dropdown Button & Menu */}
            <div className="relative">
              <button
                type="button"
                id="btn-export-reports-menu"
                onClick={() => {
                  setIsExportMenuOpen(!isExportMenuOpen);
                  setIsCalendarDropdownOpen(false);
                }}
                className={`text-xs px-2.5 py-1.5 rounded-xl border flex items-center gap-1.5 font-semibold transition-all cursor-pointer ${
                  isExportMenuOpen
                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-3xs'
                    : 'bg-white text-slate-700 hover:bg-slate-50 border-slate-200 shadow-3xs'
                }`}
                title="Экспорт отчетов управляющего: вся таблица, текущая выборка или выбранный звонок (CSV / PDF)"
              >
                {exportingType ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-400" />
                ) : (
                  <Download className="w-3.5 h-3.5 text-indigo-600" />
                )}
                <span>Экспорт</span>
                <ChevronDown className={`w-3.5 h-3.5 opacity-70 transition-transform ${isExportMenuOpen ? 'rotate-180' : ''}`} />
              </button>

              {isExportMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setIsExportMenuOpen(false)}
                  />
                  <div
                    className="absolute right-0 mt-1.5 w-80 bg-white rounded-xl shadow-xl border border-slate-200 z-50 p-2.5 text-xs divide-y divide-slate-100 animate-in fade-in zoom-in-95 duration-100"
                    id="export-dropdown-menu"
                  >
                    {/* Header in menu */}
                    <div className="pb-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-900 flex items-center gap-1.5">
                          <Download className="w-3.5 h-3.5 text-indigo-600" /> Экспорт отчетов
                        </span>
                        <span className="text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded font-mono">
                          152-ФЗ
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5 leading-snug">
                        Отчеты для управляющего с маскированием персональных данных
                      </p>
                    </div>

                    {/* Section 1: CSV Export (Excel) */}
                    <div className="py-2 space-y-1">
                      <div className="text-[10px] uppercase font-bold text-slate-400 px-1 tracking-wider flex items-center justify-between">
                        <span className="flex items-center gap-1">
                          <FileSpreadsheet className="w-3 h-3 text-emerald-600" /> Таблица в CSV (Excel)
                        </span>
                        <span className="text-slate-400 font-normal">разделитель ;</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleExportTable('csv', 'filtered')}
                        disabled={exportingType !== null || filteredCalls.length === 0}
                        id="export-filtered-csv-btn"
                        className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-emerald-50 text-slate-700 hover:text-emerald-900 transition-colors flex items-center justify-between group disabled:opacity-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <div>
                            <div className="font-medium">Текущая выборка</div>
                            <div className="text-[10px] text-slate-400">С учетом всех активных фильтров</div>
                          </div>
                        </div>
                        <span className="font-semibold text-emerald-700 bg-emerald-100/60 px-1.5 py-0.5 rounded text-[10px]">
                          {exportingType === 'filtered-csv' ? '...' : `${filteredCalls.length} зв.`}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleExportTable('csv', 'all')}
                        disabled={exportingType !== null || uniqueCalls.length === 0}
                        id="export-all-csv-btn"
                        className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-emerald-50 text-slate-700 hover:text-emerald-900 transition-colors flex items-center justify-between group disabled:opacity-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-400 group-hover:bg-emerald-500" />
                          <div>
                            <div className="font-medium">Вся таблица</div>
                            <div className="text-[10px] text-slate-400">Полный реестр базы звонков</div>
                          </div>
                        </div>
                        <span className="font-semibold text-slate-600 group-hover:text-emerald-700 bg-slate-100 px-1.5 py-0.5 rounded text-[10px]">
                          {exportingType === 'all-csv' ? '...' : `${uniqueCalls.length} зв.`}
                        </span>
                      </button>
                    </div>

                    {/* Section 2: PDF Export (Executive Landscape A4) */}
                    <div className="py-2 space-y-1">
                      <div className="text-[10px] uppercase font-bold text-slate-400 px-1 tracking-wider flex items-center justify-between">
                        <span className="flex items-center gap-1">
                          <FileText className="w-3 h-3 text-rose-600" /> Сводный реестр в PDF
                        </span>
                        <span className="text-slate-400 font-normal">А4 альбомный</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleExportTable('pdf', 'filtered')}
                        disabled={exportingType !== null || filteredCalls.length === 0}
                        id="export-filtered-pdf-btn"
                        className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-rose-50 text-slate-700 hover:text-rose-900 transition-colors flex items-center justify-between group disabled:opacity-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <div className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          <div>
                            <div className="font-medium">Реестр текущей выборки</div>
                            <div className="text-[10px] text-slate-400">Сводка KPI + журнал выборки</div>
                          </div>
                        </div>
                        <span className="font-semibold text-rose-700 bg-rose-100/60 px-1.5 py-0.5 rounded text-[10px]">
                          {exportingType === 'filtered-pdf' ? '...' : `${filteredCalls.length} зв.`}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleExportTable('pdf', 'all')}
                        disabled={exportingType !== null || uniqueCalls.length === 0}
                        id="export-all-pdf-btn"
                        className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-rose-50 text-slate-700 hover:text-rose-900 transition-colors flex items-center justify-between group disabled:opacity-50 cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-400 group-hover:bg-rose-500" />
                          <div>
                            <div className="font-medium">Реестр всей базы</div>
                            <div className="text-[10px] text-slate-400">Полный отчет управляющего</div>
                          </div>
                        </div>
                        <span className="font-semibold text-slate-600 group-hover:text-rose-700 bg-slate-100 px-1.5 py-0.5 rounded text-[10px]">
                          {exportingType === 'all-pdf' ? '...' : `${uniqueCalls.length} зв.`}
                        </span>
                      </button>
                    </div>

                    {/* Section 3: Selected Call Export */}
                    <div className="pt-2 space-y-1">
                      <div className="text-[10px] uppercase font-bold text-slate-400 px-1 tracking-wider flex items-center justify-between">
                        <span>Выбранный звонок</span>
                        {selectedCallObj && (
                          <span className="font-mono text-indigo-600 font-bold">
                            #{selectedCallObj.call_id.length > 8 ? selectedCallObj.call_id.slice(-6) : selectedCallObj.call_id}
                          </span>
                        )}
                      </div>

                      {selectedCallObj ? (
                        <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                          <button
                            type="button"
                            onClick={() => handleExportSelectedCall('pdf')}
                            disabled={exportingType !== null}
                            id="export-selected-pdf-btn"
                            className="px-2 py-1.5 rounded-lg border border-slate-200 hover:border-rose-300 hover:bg-rose-50 text-slate-700 hover:text-rose-900 transition-colors flex items-center justify-center gap-1.5 font-medium cursor-pointer"
                            title="Аудит выбранного звонка в PDF с подписью управляющего"
                          >
                            <FileText className="w-3.5 h-3.5 text-rose-600" />
                            <span>{exportingType === 'selected-pdf' ? 'Создание...' : 'Аудит в PDF'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleExportSelectedCall('csv')}
                            disabled={exportingType !== null}
                            id="export-selected-csv-btn"
                            className="px-2 py-1.5 rounded-lg border border-slate-200 hover:border-emerald-300 hover:bg-emerald-50 text-slate-700 hover:text-emerald-900 transition-colors flex items-center justify-center gap-1.5 font-medium cursor-pointer"
                            title="Паспорт выбранного звонка в CSV формат (Excel)"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                            <span>{exportingType === 'selected-csv' ? 'Создание...' : 'Паспорт в CSV'}</span>
                          </button>
                        </div>
                      ) : (
                        <p className="text-[10px] text-slate-400 px-1 py-1 italic">
                          Выберите звонок в списке для персональной выгрузки аудита
                        </p>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Filter Panel Toggle Button */}
            <button
              type="button"
              id="btn-toggle-filter-panel"
              onClick={() => setIsFilterPanelOpen(!isFilterPanelOpen)}
              className={`text-xs px-2.5 py-1.5 rounded-xl border flex items-center gap-1.5 font-semibold transition-all cursor-pointer ${
                isFilterPanelOpen
                  ? 'bg-slate-900 text-white border-slate-900 shadow-3xs'
                  : activeFiltersCount > 0
                  ? 'bg-indigo-50 text-indigo-700 border-indigo-300'
                  : 'bg-white text-slate-700 hover:bg-slate-50 border-slate-200'
              }`}
              title={isFilterPanelOpen ? 'Скрыть панель фильтров' : 'Открыть панель фильтрации звонков'}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Фильтры</span>
              {activeFiltersCount > 0 && (
                <span className="text-[10px] bg-indigo-600 text-white font-bold px-1.5 py-0.2 rounded-full">
                  {activeFiltersCount}
                </span>
              )}
              {isFilterPanelOpen ? (
                <ChevronUp className="w-3.5 h-3.5 opacity-70" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 opacity-70" />
              )}
            </button>

            {activeFiltersCount > 0 && (
              <button
                type="button"
                onClick={resetAllFilters}
                id="btn-reset-filters-top"
                className="text-xs text-rose-600 hover:text-rose-800 font-medium inline-flex items-center gap-1 transition-colors cursor-pointer"
                title="Сбросить все активные фильтры"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Сбросить</span>
              </button>
            )}
          </div>
        </div>

        {/* Export Notification / Alert messages */}
        {exportSuccessMsg && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs text-emerald-900 animate-in fade-in duration-200">
            <div className="flex items-center gap-2">
              <Check className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{exportSuccessMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setExportSuccessMsg(null)}
              className="text-emerald-700 hover:text-emerald-900 p-0.5 rounded cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {exportErrorMsg && (
          <div className="bg-rose-50 border border-rose-200 rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs text-rose-900 animate-in fade-in duration-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{exportErrorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setExportErrorMsg(null)}
              className="text-rose-700 hover:text-rose-900 p-0.5 rounded cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Demo Calls Notice Banner */}
        {hasDemoCalls && (
          <div className="bg-amber-50 border border-amber-200/80 rounded-xl p-2.5 flex items-center justify-between gap-3 text-xs text-amber-900">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" />
              <span>
                <strong>Демо-режим:</strong> Отображаются демонстрационные примеры звонков (добавлены по умолчанию до настройки АТС).
              </span>
            </div>
            {onClearDemoCalls && (userRole === 'admin' || userRole === 'manager') && (
              <button
                type="button"
                disabled={isClearingDemo}
                onClick={async () => {
                  if (window.confirm('Удалить демонстрационные примеры звонков из журнала?')) {
                    setIsClearingDemo(true);
                    try {
                      await onClearDemoCalls();
                    } finally {
                      setIsClearingDemo(false);
                    }
                  }
                }}
                className="shrink-0 text-[11px] font-bold px-2.5 py-1 bg-amber-200/90 hover:bg-amber-300 text-amber-950 rounded-lg transition-colors cursor-pointer"
              >
                {isClearingDemo ? 'Удаление...' : 'Очистить демо'}
              </button>
            )}
          </div>
        )}
        
        {/* Search Input with quick clear */}
        <div className="relative">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            id="search-calls-input"
            type="text"
            placeholder="Поиск по ключевым словам: клиент, оператор, тема, резюме, транскрипт..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-9 pr-9 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all placeholder:text-slate-400"
          />
          {searchTerm && (
            <button
              onClick={() => setSearchTerm('')}
              className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600 p-0.5 rounded-full"
              title="Очистить поиск"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Dedicated Always-Visible Date Range Filter Block (Фильтр по диапазону дат) */}
        <div
          id="call-list-date-range-bar"
          className={`p-2.5 rounded-xl border transition-all space-y-2 ${
            datePreset !== 'all' || startDate || endDate
              ? 'bg-indigo-50/40 border-indigo-200 shadow-3xs'
              : 'bg-white border-slate-200/80 shadow-3xs'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] font-bold text-slate-700 flex items-center gap-1 mr-0.5">
                <Calendar className="w-3.5 h-3.5 text-indigo-600" />
                <span>Период:</span>
              </span>
              {[
                { id: 'all', label: 'Все' },
                { id: 'today', label: 'Сегодня' },
                { id: 'yesterday', label: 'Вчера' },
                { id: 'week', label: '7 дней' },
                { id: 'this_month', label: 'Этот месяц' },
                { id: 'month', label: '30 дней' },
              ].map((preset) => {
                const isSelected = datePreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    id={`date-preset-${preset.id}`}
                    onClick={() => handleDatePresetChange(preset.id)}
                    className={`text-[11px] px-2 py-0.5 rounded-lg font-medium transition-all cursor-pointer border ${
                      isSelected
                        ? 'bg-indigo-600 text-white border-indigo-600 shadow-3xs font-semibold'
                        : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border-slate-200'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            {(datePreset !== 'all' || startDate || endDate) && (
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-semibold text-indigo-700 bg-indigo-100/70 px-2 py-0.5 rounded-md">
                  {startDate && endDate && startDate === endDate
                    ? formatYmdToRu(startDate)
                    : `${startDate ? formatYmdToRu(startDate) : '…'} — ${endDate ? formatYmdToRu(endDate) : '…'}`}
                </span>
                <button
                  type="button"
                  id="btn-reset-date-range"
                  onClick={() => handleDatePresetChange('all')}
                  className="text-[11px] text-rose-600 hover:text-rose-800 font-semibold inline-flex items-center gap-0.5 cursor-pointer transition-colors"
                  title="Сбросить фильтр по датам"
                >
                  <X className="w-3 h-3" />
                  <span>Сбросить</span>
                </button>
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 pt-1.5 border-t border-slate-100">
            <div className="flex items-center gap-1.5">
              <label htmlFor="filter-start-date" className="text-[10px] font-semibold text-slate-500 uppercase shrink-0">
                С
              </label>
              <input
                id="filter-start-date"
                type="date"
                value={startDate}
                max={endDate || undefined}
                onChange={(e) => handleStartDateChange(e.target.value)}
                className="w-full text-xs px-2 py-1 bg-white border border-slate-200 rounded-lg text-slate-700 focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                title="Дата начала периода (включительно)"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label htmlFor="filter-end-date" className="text-[10px] font-semibold text-slate-500 uppercase shrink-0">
                По
              </label>
              <input
                id="filter-end-date"
                type="date"
                value={endDate}
                min={startDate || undefined}
                onChange={(e) => handleEndDateChange(e.target.value)}
                className="w-full text-xs px-2 py-1 bg-white border border-slate-200 rounded-lg text-slate-700 focus:outline-hidden focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                title="Дата окончания периода (включительно)"
              />
            </div>
          </div>
        </div>
      </div>

      {/* 2. Quick Presets Bar (Чипы быстрой фильтрации) */}
      <div className="px-3.5 py-2.5 border-b border-slate-100 bg-white overflow-x-auto scrollbar-none" id="quick-filter-chips">
        <div className="flex items-center gap-1.5 min-w-max">
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mr-1 flex items-center gap-1">
            <SlidersHorizontal className="w-3 h-3 text-slate-400" /> Быстро:
          </span>

          {/* Все звонки */}
          <button
            onClick={() => setQuickPreset('all')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'all'
                ? 'bg-slate-900 text-white border-slate-900 shadow-3xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border-slate-200/80'
            }`}
          >
            <span>Все</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'all' ? 'bg-slate-700 text-slate-200' : 'bg-slate-200/60 text-slate-600'}`}>
              {uniqueCalls.length}
            </span>
          </button>

          {/* Согласие / Запись */}
          <button
            onClick={() => setQuickPreset(quickPreset === 'booked' ? 'all' : 'booked')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'booked'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-3xs'
                : 'bg-emerald-50/70 text-emerald-800 hover:bg-emerald-100/70 border-emerald-200'
            }`}
          >
            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
            <span>Запись</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'booked' ? 'bg-emerald-800 text-emerald-100' : 'bg-emerald-100 text-emerald-800 font-bold'}`}>
              {presetStats.booked}
            </span>
          </button>

          {/* Отказ */}
          <button
            onClick={() => setQuickPreset(quickPreset === 'declined' ? 'all' : 'declined')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'declined'
                ? 'bg-rose-600 text-white border-rose-600 shadow-3xs'
                : 'bg-rose-50/70 text-rose-800 hover:bg-rose-100/70 border-rose-200'
            }`}
          >
            <XCircle className="w-3 h-3 text-rose-600" />
            <span>Отказ</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'declined' ? 'bg-rose-800 text-rose-100' : 'bg-rose-100 text-rose-800 font-bold'}`}>
              {presetStats.declined}
            </span>
          </button>

          {/* Споры / Конфликты */}
          <button
            onClick={() => setQuickPreset(quickPreset === 'disputes' ? 'all' : 'disputes')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'disputes'
                ? 'bg-amber-600 text-white border-amber-600 shadow-3xs'
                : 'bg-amber-50/70 text-amber-800 hover:bg-amber-100/70 border-amber-200'
            }`}
          >
            <Flame className="w-3 h-3 text-amber-600" />
            <span>Споры</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'disputes' ? 'bg-amber-800 text-amber-100' : 'bg-amber-100 text-amber-800 font-bold'}`}>
              {presetStats.disputes}
            </span>
          </button>

          {/* Низкая оценка (< 5) */}
          <button
            onClick={() => setQuickPreset(quickPreset === 'low_score' ? 'all' : 'low_score')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'low_score'
                ? 'bg-red-600 text-white border-red-600 shadow-3xs'
                : 'bg-red-50/70 text-red-800 hover:bg-red-100/70 border-red-200'
            }`}
          >
            <AlertTriangle className="w-3 h-3 text-red-600" />
            <span>Балл &lt; 5</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'low_score' ? 'bg-red-800 text-red-100' : 'bg-red-100 text-red-800 font-bold'}`}>
              {presetStats.lowScore}
            </span>
          </button>

          {/* Высокая оценка (>= 8) */}
          <button
            onClick={() => setQuickPreset(quickPreset === 'top_score' ? 'all' : 'top_score')}
            className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
              quickPreset === 'top_score'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-3xs'
                : 'bg-indigo-50/70 text-indigo-800 hover:bg-indigo-100/70 border-indigo-200'
            }`}
          >
            <Star className="w-3 h-3 text-indigo-600" />
            <span>Топ (8–10)</span>
            <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'top_score' ? 'bg-indigo-800 text-indigo-100' : 'bg-indigo-100 text-indigo-800 font-bold'}`}>
              {presetStats.topScore}
            </span>
          </button>

          {/* Пропущенные */}
          {presetStats.missed > 0 && (
            <button
              onClick={() => setQuickPreset(quickPreset === 'missed' ? 'all' : 'missed')}
              className={`text-xs px-2.5 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 border cursor-pointer ${
                quickPreset === 'missed'
                  ? 'bg-slate-700 text-white border-slate-700 shadow-3xs'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border-slate-200'
              }`}
            >
              <PhoneMissed className="w-3 h-3 text-slate-500" />
              <span>Пропущенные</span>
              <span className={`text-[10px] px-1 py-0.2 rounded-full ${quickPreset === 'missed' ? 'bg-slate-800 text-slate-200' : 'bg-slate-200 text-slate-700 font-bold'}`}>
                {presetStats.missed}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* 3. Dedicated Call Filtering Panel (Панель фильтрации звонков: диапазон дат, 1-5 звезд, ключевые слова + доп. параметры) */}
      {isFilterPanelOpen && (
        <div className="p-3.5 border-b border-slate-200/80 bg-linear-to-b from-slate-50/90 via-white to-slate-50/30 space-y-3" id="call-filter-panel">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 uppercase tracking-wider">
              <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-600" />
              <span>Панель фильтрации звонков</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-[11px] text-slate-500">
                Показано: <span className="font-bold text-slate-800">{filteredCalls.length}</span> из {uniqueCalls.length}
              </span>
              {activeFiltersCount > 0 && (
                <button
                  type="button"
                  onClick={resetAllFilters}
                  className="text-[11px] text-rose-600 hover:text-rose-800 font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                  title="Сбросить все примененные фильтры"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Сбросить всё</span>
                </button>
              )}
            </div>
          </div>

          {/* 2 Core Filter Cards: 1-5 Star Rating and Keywords (Date Range is always visible in header bar above) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {/* 1. ОЦЕНКА (1-5 ЗВЕЗД) */}
            <div className={`p-2.5 rounded-xl border transition-all flex flex-col justify-between ${
              starFilter !== 'all' ? 'bg-amber-50/30 border-amber-200 shadow-3xs' : 'bg-white border-slate-200/80 shadow-3xs'
            }`} id="filter-stars-card">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1">
                    <Star className="w-3 h-3 text-amber-500 fill-amber-500" />
                    <span>Оценка (1–5 звезд)</span>
                  </span>
                  <div className="flex items-center gap-1.5">
                    {/* Star Mode Toggle: Exact vs Minimum */}
                    <button
                      type="button"
                      onClick={() => setStarFilterMode(starFilterMode === 'exact' ? 'min' : 'exact')}
                      className={`text-[9px] px-1.5 py-0.5 rounded font-semibold transition-colors cursor-pointer border ${
                        starFilterMode === 'min'
                          ? 'bg-amber-100 text-amber-900 border-amber-300'
                          : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                      }`}
                      title={starFilterMode === 'exact' ? 'Режим: точное совпадение звезд (нажмите для режима «от N звезд»)' : 'Режим: от N звезд и выше (нажмите для точного совпадения)'}
                    >
                      {starFilterMode === 'exact' ? '= Точно' : '≥ От N зв.'}
                    </button>
                    {starFilter !== 'all' && (
                      <button
                        type="button"
                        onClick={() => setStarFilter('all')}
                        className="text-[10px] text-amber-600 hover:text-amber-800 font-bold cursor-pointer"
                        title="Сбросить фильтр оценки"
                      >
                        × Сброс
                      </button>
                    )}
                  </div>
                </div>

                {/* Star Rating Buttons (1 to 5 stars) */}
                <div className="grid grid-cols-5 gap-1 mb-1.5">
                  {[5, 4, 3, 2, 1].map((stars) => {
                    const isSelected = starFilter === stars;
                    const count = starDistribution.counts[stars] || 0;
                    return (
                      <button
                        key={stars}
                        type="button"
                        onClick={() => setStarFilter(isSelected ? 'all' : stars)}
                        className={`p-1 rounded-lg text-center border transition-all cursor-pointer flex flex-col items-center justify-center ${
                          isSelected
                            ? stars >= 4
                              ? 'bg-amber-500 text-white border-amber-500 shadow-3xs font-bold'
                              : stars === 3
                              ? 'bg-amber-600 text-white border-amber-600 shadow-3xs font-bold'
                              : 'bg-rose-500 text-white border-rose-500 shadow-3xs font-bold'
                            : 'bg-slate-50 hover:bg-amber-50 text-slate-700 border-slate-200/80'
                        }`}
                        title={`${stars} звезд(ы)${starFilterMode === 'min' ? ' и выше' : ''}: ${count} звонков`}
                      >
                        <div className="flex items-center gap-0.5 text-xs leading-none">
                          <span className="font-bold">{stars}</span>
                          <Star className={`w-2.5 h-2.5 ${isSelected ? 'fill-current text-white' : 'fill-amber-400 text-amber-500'}`} />
                        </div>
                        <span className={`text-[9px] mt-0.5 leading-none ${isSelected ? 'text-white/90' : 'text-slate-400'}`}>
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Unrated & All ratings quick links */}
              <div className="pt-1 border-t border-slate-100 flex items-center justify-between text-[10px]">
                <button
                  type="button"
                  onClick={() => setStarFilter(starFilter === 'none' ? 'all' : 'none')}
                  className={`px-2 py-0.5 rounded-md border transition-all cursor-pointer flex items-center gap-1 ${
                    starFilter === 'none'
                      ? 'bg-slate-800 text-white border-slate-800 font-semibold'
                      : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border-slate-200'
                  }`}
                  title="Звонки без выставленной оценки"
                >
                  <span>Без оценки</span>
                  <span className={`text-[9px] ${starFilter === 'none' ? 'text-slate-300' : 'text-slate-400'}`}>
                    ({starDistribution.unrated})
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setStarFilter('all')}
                  className={`px-2 py-0.5 rounded-md border transition-all cursor-pointer ${
                    starFilter === 'all'
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200 font-semibold'
                      : 'bg-white text-slate-500 hover:text-slate-800 border-slate-200'
                  }`}
                >
                  Все оценки
                </button>
              </div>
            </div>

            {/* 3. КЛЮЧЕВЫЕ СЛОВА */}
            <div className={`p-2.5 rounded-xl border transition-all flex flex-col justify-between ${
              keywordFilter || searchTerm ? 'bg-emerald-50/30 border-emerald-200 shadow-3xs' : 'bg-white border-slate-200/80 shadow-3xs'
            }`} id="filter-keywords-card">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1">
                    <Search className="w-3 h-3 text-emerald-600" />
                    <span>Ключевые слова</span>
                  </span>
                  {(keywordFilter || searchTerm) && (
                    <button
                      type="button"
                      onClick={() => { setKeywordFilter(''); setSearchTerm(''); }}
                      className="text-[10px] text-emerald-600 hover:text-emerald-800 font-bold cursor-pointer"
                      title="Сбросить ключевые слова"
                    >
                      × Сброс
                    </button>
                  )}
                </div>

                {/* Keyword input */}
                <div className="relative mb-2">
                  <input
                    type="text"
                    value={keywordFilter}
                    onChange={(e) => setKeywordFilter(e.target.value)}
                    placeholder="Услуга, мастер, жалоба, оплата..."
                    className="w-full text-xs pr-6 pl-2 py-1 bg-white border border-slate-200 rounded-lg text-slate-700 placeholder:text-slate-400 focus:outline-hidden focus:border-emerald-500 transition-colors"
                  />
                  {keywordFilter && (
                    <button
                      type="button"
                      onClick={() => setKeywordFilter('')}
                      className="absolute right-1.5 top-1.5 text-slate-400 hover:text-slate-600 cursor-pointer"
                      title="Очистить ключевое слово"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Popular Salon Keyword Chips */}
              <div>
                <span className="block text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                  Быстрый выбор:
                </span>
                <div className="flex flex-wrap gap-1 max-h-14 overflow-y-auto pr-1">
                  {POPULAR_KEYWORDS.map((kw) => {
                    const isSelected = keywordFilter.toLowerCase() === kw.toLowerCase() || searchTerm.toLowerCase() === kw.toLowerCase();
                    return (
                      <button
                        key={kw}
                        type="button"
                        onClick={() => {
                          if (isSelected) {
                            setKeywordFilter('');
                            if (searchTerm.toLowerCase() === kw.toLowerCase()) setSearchTerm('');
                          } else {
                            setKeywordFilter(kw);
                          }
                        }}
                        className={`text-[10px] px-1.5 py-0.5 rounded-md font-medium border transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-emerald-600 text-white border-emerald-600 shadow-3xs font-semibold'
                            : 'bg-slate-50 text-slate-600 hover:bg-emerald-50 hover:text-emerald-800 border-slate-200'
                        }`}
                      >
                        {kw}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Secondary Filter Row: Operator, Tone, Booking/Call Status, Tag */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100">
            {/* Operator */}
            <div>
              <label htmlFor="filter-operator-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                👤 Оператор
              </label>
              <select
                id="filter-operator-select"
                value={operatorFilter}
                onChange={(e) => setOperatorFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  operatorFilter !== 'all' ? 'bg-blue-50 border-blue-300 text-blue-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все операторы ({availableOperators.length})</option>
                {availableOperators.map((op) => (
                  <option key={op.name} value={op.name}>
                    {op.name} ({op.count})
                  </option>
                ))}
              </select>
            </div>

            {/* Conversation Tone */}
            <div>
              <label htmlFor="filter-tone-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                💬 Тональность
              </label>
              <select
                id="filter-tone-select"
                value={toneFilter}
                onChange={(e) => setToneFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  toneFilter !== 'all' ? 'bg-emerald-50 border-emerald-300 text-emerald-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все тональности</option>
                <option value="positive">🟢 Позитивная</option>
                <option value="neutral">🟡 Нейтральная</option>
                <option value="negative">🔴 Негативная / Жалоба</option>
              </select>
            </div>

            {/* Status */}
            <div>
              <label htmlFor="filter-status-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                📋 Итог / Статус
              </label>
              <select
                id="filter-status-select"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  statusFilter !== 'all' ? 'bg-indigo-50 border-indigo-300 text-indigo-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все статусы</option>
                <option value="booked">✓ Запись (согласие)</option>
                <option value="declined">✗ Отказ от записи</option>
                <option value="consultation">ℹ Консультация</option>
                <option value="missed">📞 Пропущенный</option>
                <option value="completed">✓ Обработан</option>
                <option value="processing">⏳ В обработке</option>
              </select>
            </div>

            {/* Tags */}
            <div>
              <label htmlFor="filter-tag-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                🏷️ Тег категории
              </label>
              <select
                id="filter-tag-select"
                value={tagFilter}
                onChange={(e) => setTagFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  tagFilter !== 'all' ? 'bg-indigo-50 border-indigo-300 text-indigo-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все теги ({availableTags.length})</option>
                {availableTags.map((tag) => (
                  <option key={tag} value={tag}>#{tag}</option>
                ))}
              </select>
            </div>
          </div>

          {/* 3.5 Фильтры источника (Телефон / Зал), класса зала H-A…H-D, hall_id и сортировки */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-2 border-t border-slate-200/70">
            <div>
              <label htmlFor="filter-source-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Источник записи
              </label>
              <select
                id="filter-source-select"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  sourceFilter !== 'all' ? 'bg-teal-50 border-teal-300 text-teal-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все источники (Телефон + Зал)</option>
                <option value="phone">Только Телефон (АТС)</option>
                <option value="hall">Все записи Зала ({hallCallsCount})</option>
                <option value="dictaphone">Зал · Диктофон</option>
                <option value="petlichka">Зал · Петличка</option>
                <option value="pc_recorder">Зал · ПК-рекордер</option>
              </select>
            </div>

            <div>
              <label htmlFor="filter-hall-class-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Класс зала (H-A…H-D)
              </label>
              <select
                id="filter-hall-class-select"
                value={hallClassFilter}
                onChange={(e) => setHallClassFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  hallClassFilter !== 'all' ? 'bg-amber-50 border-amber-300 text-amber-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все классы зала</option>
                <option value="H-D">H-D — Запись оформлена в зале</option>
                <option value="H-C">H-C — Полноценная консультация</option>
                <option value="H-B">H-B — Фрагмент / частичный контакт</option>
                <option value="H-A">H-A — Пустая запись</option>
              </select>
            </div>

            <div>
              <label htmlFor="filter-hall-id-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Идентификатор зала (hall_id)
              </label>
              <select
                id="filter-hall-id-select"
                value={hallIdFilter}
                onChange={(e) => setHallIdFilter(e.target.value)}
                className={`w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border ${
                  hallIdFilter !== 'all' ? 'bg-teal-50 border-teal-300 text-teal-950 font-semibold' : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <option value="all">Все залы ({availableHallIds.length})</option>
                {availableHallIds.map((hid) => (
                  <option key={hid} value={hid}>{hid}</option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="filter-sort-select" className="block text-[10px] font-semibold text-slate-500 uppercase tracking-wider mb-1">
                Сортировка списка
              </label>
              <select
                id="filter-sort-select"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as CallListSortMode)}
                className="w-full text-xs rounded-lg p-1.5 focus:outline-hidden transition-colors font-medium border bg-white border-slate-200 text-slate-700"
              >
                <option value="date_desc">По времени: сначала новые</option>
                <option value="date_asc">По времени: сначала старые</option>
                <option value="problematic">Сначала низкий балл (H-A в конце)</option>
                <option value="score_desc">Сначала высокий балл</option>
              </select>
            </div>
          </div>

          {/* 4. Active Criteria Tags & One-Click Dismiss */}
          {activeFiltersCount > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-200/80">
              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mr-1">
                Активно ({activeFiltersCount}):
              </span>

              {/* Date active tag */}
              {(datePreset !== 'all' || startDate || endDate) && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Calendar className="w-2.5 h-2.5" />
                  <span>
                    Дата: {datePreset === 'today' ? 'Сегодня' : datePreset === 'yesterday' ? 'Вчера' : datePreset === 'week' ? '7 дней' : datePreset === 'month' ? '30 дней' : `${startDate || '...'} — ${endDate || '...'}`}
                  </span>
                  <button type="button" onClick={() => handleDatePresetChange('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Star Rating active tag */}
              {starFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Star className="w-2.5 h-2.5 fill-amber-500 text-amber-500" />
                  <span>
                    {starFilter === 'none' ? 'Без оценки' : `Оценка: ${starFilterMode === 'min' ? '≥ ' : ''}${starFilter} ★`}
                  </span>
                  <button type="button" onClick={() => setStarFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Keyword active tag */}
              {keywordFilter && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Search className="w-2.5 h-2.5" />
                  <span>Ключ: «{keywordFilter}»</span>
                  <button type="button" onClick={() => setKeywordFilter('')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* General Search term active tag */}
              {searchTerm.trim() && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-slate-100 text-slate-800 border border-slate-300 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Search className="w-2.5 h-2.5" />
                  <span>Поиск: «{searchTerm}»</span>
                  <button type="button" onClick={() => setSearchTerm('')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Operator active tag */}
              {operatorFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-blue-50 text-blue-800 border border-blue-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <User className="w-2.5 h-2.5" />
                  <span>Оператор: {operatorFilter}</span>
                  <button type="button" onClick={() => setOperatorFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Tone active tag */}
              {toneFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Smile className="w-2.5 h-2.5" />
                  <span>
                    Тон: {toneFilter === 'positive' ? 'Позитивный' : toneFilter === 'neutral' ? 'Нейтральный' : 'Негативный'}
                  </span>
                  <button type="button" onClick={() => setToneFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Status active tag */}
              {statusFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-slate-100 text-slate-800 border border-slate-300 px-2 py-0.5 rounded-lg shadow-3xs">
                  <span>Статус: {statusFilter}</span>
                  <button type="button" onClick={() => setStatusFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Tag active tag */}
              {tagFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <Tag className="w-2.5 h-2.5" />
                  <span>#{tagFilter}</span>
                  <button type="button" onClick={() => setTagFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Source active tag */}
              {sourceFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-teal-50 text-teal-800 border border-teal-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <span>
                    Источник:{' '}
                    {sourceFilter === 'phone'
                      ? 'Телефон (АТС)'
                      : sourceFilter === 'hall'
                      ? 'Все записи Зала'
                      : `Зал · ${getHallSourceLabel(sourceFilter)}`}
                  </span>
                  <button type="button" onClick={() => setSourceFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Hall class active tag */}
              {hallClassFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <span>Класс зала: {hallClassFilter}</span>
                  <button type="button" onClick={() => setHallClassFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {/* Hall ID active tag */}
              {hallIdFilter !== 'all' && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold bg-teal-50 text-teal-800 border border-teal-200 px-2 py-0.5 rounded-lg shadow-3xs">
                  <span>Зал: {hallIdFilter}</span>
                  <button type="button" onClick={() => setHallIdFilter('all')} className="hover:opacity-70 ml-0.5 cursor-pointer">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              <button
                type="button"
                onClick={resetAllFilters}
                className="text-[11px] text-rose-600 hover:text-rose-800 font-bold ml-auto hover:underline cursor-pointer flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Очистить всё</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 4.5 Compact Sentiment Color Legend */}
      <div
        className="px-4 py-1.5 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between gap-2 text-[10px] text-slate-500"
        id="call-sentiment-legend"
      >
        <span className="font-semibold text-slate-500">Тональность:</span>
        <div className="flex items-center gap-3 flex-wrap">
          <span className="inline-flex items-center gap-1" title="Агрессивная или конфликтная тональность">
            <span className="w-2 h-2 rounded-full bg-rose-600 ring-2 ring-rose-200" />
            <span className="text-rose-700 font-medium">Агрессия</span>
          </span>
          <span className="inline-flex items-center gap-1" title="Недовольство или негативная тональность">
            <span className="w-2 h-2 rounded-full bg-amber-500 ring-2 ring-amber-200" />
            <span className="text-amber-700 font-medium">Недовольство</span>
          </span>
          <span className="inline-flex items-center gap-1" title="Нейтральная тональность">
            <span className="w-2 h-2 rounded-full bg-slate-300" />
            <span>Нейтрально</span>
          </span>
          <span className="inline-flex items-center gap-1" title="Позитивная тональность">
            <span className="w-2 h-2 rounded-full bg-emerald-500" />
            <span className="text-emerald-700 font-medium">Позитив</span>
          </span>
        </div>
      </div>

      {/* 5. Call Cards Container */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-100" id="call-cards-scroll-container">
        {filteredCalls.length === 0 ? (
          <div className="p-10 text-center flex flex-col items-center justify-center space-y-3" id="empty-call-list-state">
            <div className="w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center text-slate-400">
              <Filter className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-700">
                {isHallFilterActive && hallCallsCount === 0
                  ? 'Зальных записей нет'
                  : isHallFilterActive
                  ? 'Нет зальных записей по выбранным фильтрам'
                  : 'Нет записей'}
              </p>
              <p className="text-xs text-slate-500 mt-1 max-w-[340px]">
                {isHallFilterActive && hallCallsCount === 0
                  ? 'В выбранном периоде зальных записей пока нет. Загрузите аудио во вкладке «Зал: загрузка» или дождитесь поступления файлов из S3-инбокса.'
                  : 'По выбранным параметрам фильтрации записей нет. Попробуйте изменить или сбросить фильтры.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {activeFiltersCount > 0 && (
                <button
                  type="button"
                  onClick={resetAllFilters}
                  className="text-xs font-semibold px-3 py-1.5 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Сбросить все фильтры</span>
                </button>
              )}
              {isHallFilterActive &&
                hallCallsCount === 0 &&
                onOpenHallUpload &&
                (userRole === 'admin' || userRole === 'manager') && (
                  <button
                    type="button"
                    id="empty-state-open-hall-upload-btn"
                    onClick={onOpenHallUpload}
                    className="text-xs font-semibold px-3 py-1.5 bg-slate-900 text-white hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <span>Перейти в «Зал: загрузка»</span>
                  </button>
                )}
            </div>
          </div>
        ) : (
          sortedFilteredCalls.map((call, idx) => {
            const isSelected = call.call_id === selectedCallId;
            const displayName = call.client_phone_masked || call.client_name || 'Неизвестный клиент';
            const sentiment = getCallSentimentVisual(call);
            const isProblemSentiment = sentiment.level === 'aggressive' || sentiment.level === 'discontent';
            const canSeeHallCoverage = userRole === 'admin' || userRole === 'manager';
            const effectiveHallClass = call.hall_class || call.hall_consultation?.hall_class;
            const hallClassMeta = call.source === 'hall' ? getHallClassMeta(effectiveHallClass) : null;

            return (
              <div
                key={`${call.call_id}-${idx}`}
                id={`call-card-${call.call_id}`}
                data-sentiment={sentiment.level}
                onClick={() => onSelectCall(call.call_id)}
                className={`p-4 cursor-pointer text-left transition-all duration-150 relative border-l-4 ${
                  isSelected
                    ? isProblemSentiment
                      ? `${sentiment.borderClass} bg-emerald-50/55 ring-1 ring-inset ring-emerald-300/80 shadow-2xs`
                      : 'border-l-emerald-600 bg-emerald-50/55 shadow-2xs'
                    : `${sentiment.borderClass} ${sentiment.rowTintClass}`
                }`}
              >
                <div className="flex justify-between items-start mb-1.5">
                  <div className="space-y-0.5 w-[70%]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={sentiment.dotClass}
                        title={`Тональность диалога: ${sentiment.label}`}
                        aria-label={`Тональность диалога: ${sentiment.label}`}
                      />
                      <span className="text-[10px] font-mono font-medium text-slate-400 uppercase">
                        {call.call_id.substring(0, 14)}
                      </span>
                      {(call.is_demo || call.call_id.startsWith('megafon-call-8910')) && (
                        <span className="text-[9px] font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1.5 py-0.2 rounded" title="Демонстрационный пример звонка">
                          Демо-образец
                        </span>
                      )}
                      {call.consent_status === 'active' && (
                        <span className="text-[9px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1 py-0.2 rounded flex items-center gap-0.5">
                          <ShieldCheck className="w-2.5 h-2.5" /> 152-ФЗ
                        </span>
                      )}
                      {call.key_facts?.is_dispute && (
                        <span className="text-[9px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-1 py-0.2 rounded flex items-center gap-0.5" title="Зафиксирован конфликт/спор">
                          <AlertTriangle className="w-2.5 h-2.5 text-rose-600" /> Спор
                        </span>
                      )}
                      {call.audio_deleted && (
                        <span className="text-[9px] font-medium text-amber-700 bg-amber-50 border border-amber-200 px-1 py-0.2 rounded">
                          TTL audio
                        </span>
                      )}
                      {call.transcript_incomplete && (
                        <span
                          className="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                          title="Часть сегментов записи не расшифрована"
                        >
                          <AlertTriangle className="w-2.5 h-2.5 text-amber-600" /> Неполная стенограмма
                        </span>
                      )}
                      {call.hall_missing_pair_track && (
                        <span
                          className="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                          title="Второй трек ПК-рекордера не получен за отведённое время — оценка не выставляется"
                        >
                          <AlertTriangle className="w-2.5 h-2.5 text-amber-600" /> {call.hall_missing_pair_note || 'второй трек не получен'}
                        </span>
                      )}
                      {call.hall_format_conflict && (
                        <span
                          className="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-300 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                          title="В одну минуту поступили файлы _mix и _rx1/_rx2 — проверьте настройку ноутбука ресепшена"
                        >
                          <AlertTriangle className="w-2.5 h-2.5 text-amber-600" /> {call.hall_format_conflict_warning || 'конфликт форматов в одной минуте'}
                        </span>
                      )}
                      {canSeeHallCoverage &&
                        (call.hall_coverage_incomplete || call.hall_coverage?.incompleteShiftCoverage) && (
                          <span
                            className="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                            title="Паузы покрытия превышают 30% длительности (подзарядка передатчика). Только метаданные — не влияет на оценку."
                          >
                            <AlertTriangle className="w-2.5 h-2.5 text-amber-600" />{' '}
                            {call.hall_coverage_incomplete_label || 'неполное покрытие смены'}
                          </span>
                        )}
                      {hallClassMeta && call.status !== 'no_speech' && (
                        <span
                          className={`text-[9px] font-semibold px-1.5 py-0.2 rounded border ${hallClassMeta.badgeClass}`}
                          title={`${hallClassMeta.code}: ${hallClassMeta.label}`}
                        >
                          {hallClassMeta.code} · {hallClassMeta.shortLabel}
                        </span>
                      )}
                      {call.source === 'hall' && call.hall_id && (
                        <span className="text-[9px] font-mono text-slate-500">
                          {call.hall_id}
                        </span>
                      )}
                      {call.source === 'hall' && call.role_confidence === 'low' && (
                        <span
                          className="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                          title="Требует проверки: роли Менеджер/Гость не разделены"
                        >
                          <AlertTriangle className="w-2.5 h-2.5 text-amber-600" /> роли не разделены
                        </span>
                      )}
                      {canSeeHallCoverage &&
                        !call.hall_coverage_incomplete &&
                        !call.hall_coverage?.incompleteShiftCoverage &&
                        call.hall_coverage?.managerOnlyPauseDetected && (
                          <span
                            className="text-[9px] font-medium text-amber-700 bg-amber-50/70 border border-amber-200/70 px-1.5 py-0.2 rounded inline-flex items-center gap-0.5"
                            title="Пауза покрытия на канале Менеджера (канал Гостя продолжал запись) — не делает запись неполной"
                          >
                            пауза покрытия (Менеджер)
                          </span>
                        )}
                    </div>
                    <h3 className="text-sm font-semibold text-slate-800 leading-tight flex items-center gap-1.5">
                      {call.source === 'hall' ? (
                        <span
                          className="text-[10px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 px-1.5 py-0.2 rounded shrink-0"
                          title={`Зальная запись: ${getHallSourceLabel(call.hall_source)}`}
                        >
                          {`Зал · ${getHallSourceLabel(call.hall_source)}`}
                        </span>
                      ) : call.type === 'outgoing' ? (
                        <span className="text-[9px] font-bold text-blue-600 bg-blue-50 px-1 py-0.5 rounded border border-blue-200/50 uppercase shrink-0 inline-flex items-center gap-0.5" title="Исходящий звонок">
                          <PhoneOutgoing className="w-2.5 h-2.5" /> Исх
                        </span>
                      ) : (
                        <span className="text-[9px] font-bold text-emerald-600 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-200/50 uppercase shrink-0 inline-flex items-center gap-0.5" title="Входящий звонок">
                          <PhoneIncoming className="w-2.5 h-2.5" /> Вх
                        </span>
                      )}
                      <span className="truncate">{displayName}</span>
                      {(() => {
                        const resolvedAdmin = resolveCallAdministratorName(call);
                        return (
                          <span
                            className={`text-[11px] font-normal truncate ${resolvedAdmin.identified ? 'text-slate-500' : 'text-amber-600/80'}`}
                            title={
                              resolvedAdmin.identified
                                ? `Администратор (по приветствию): ${resolvedAdmin.name}`
                                : 'Администратор не представился в начале разговора'
                            }
                          >
                            ↔ {resolvedAdmin.name}
                          </span>
                        );
                      })()}
                    </h3>
                  </div>
                  
                  {(() => {
                    const isAsrServiceUnavailable =
                      call.asr_fail_reason === 'service_unavailable' ||
                      call.transcription_status === 'Ожидает расшифровки (сервис ASR недоступен)';
                    if (call.status === 'processing') {
                      const hallProgressLabel =
                        call.source === 'hall' && call.transcription_status?.startsWith('Зальная запись:')
                          ? call.transcription_status
                          : 'Анализ...';
                      return (
                        <span
                          className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-blue-100 text-blue-700 animate-pulse flex items-center gap-1 shrink-0 max-w-[240px] truncate"
                          title={hallProgressLabel}
                        >
                          <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" /> {hallProgressLabel}
                        </span>
                      );
                    }
                    if (call.hall_pair_status === 'waiting_pair') {
                      return (
                        <span
                          className="text-[11px] font-semibold text-sky-700 shrink-0"
                          id={`status-badge-hall-wait-pair-${call.call_id}`}
                          title={call.transcription_status || 'Ожидание парного трека ПК-рекордера'}
                        >
                          Ожидает парный трек
                        </span>
                      );
                    }
                    if (isAsrServiceUnavailable) {
                      return (
                        <span
                          className="text-[10px] px-2 py-0.5 rounded-full font-semibold border bg-amber-50 text-amber-800 border-amber-200 shrink-0 max-w-[180px] truncate"
                          id={`status-badge-asr-waiting-${call.call_id}`}
                          title="Ожидает расшифровки (сервис ASR недоступен)"
                        >
                          Ожидает расшифровки (сервис ASR недоступен)
                        </span>
                      );
                    }
                    if (call.status === 'failed') {
                      return (
                        <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-red-100 text-red-700 flex items-center gap-1 shrink-0">
                          <XCircle className="w-2.5 h-2.5" /> Сбой
                        </span>
                      );
                    }
                    if (call.requires_confirmation) {
                      return (
                        <span
                          className="text-[11px] font-semibold text-amber-800 shrink-0"
                          id={`status-badge-hall-confirm-${call.call_id}`}
                          title="Дата/время начала записи не распознано из имени файла"
                        >
                          Требует подтверждения
                        </span>
                      );
                    }
                    if (STATUS_BADGES[call.status]) {
                      return (
                        <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold border shrink-0 ${STATUS_BADGES[call.status].className}`} id={`status-badge-${call.status}-${call.call_id}`}>
                          {STATUS_BADGES[call.status].label}
                        </span>
                      );
                    }
                    return (
                      <span className={`text-xs px-2.5 py-0.5 rounded-full border font-bold shrink-0 ${getScoreColor(call.operator_score)}`}>
                        {call.operator_score !== null && call.operator_score !== undefined ? `${call.operator_score}/10` : '—'}
                      </span>
                    );
                  })()}
                </div>

                <div className="text-xs text-slate-500 line-clamp-2 mb-2">
                  {call.status === 'no_speech'
                    ? 'Аудиозапись не содержит разборчивой речи — оценка качества менеджера не проводилась'
                    : call.asr_fail_reason === 'service_unavailable' ||
                      call.transcription_status === 'Ожидает расшифровки (сервис ASR недоступен)'
                    ? 'Звонок будет обработан после восстановления сервиса расшифровки'
                    : call.summary || call.transcript || 'Загрузка...'}
                </div>

                {/* Categorical Tags Badges in Call Card */}
                {call.tags && call.tags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 mb-2.5">
                    {call.tags.map((tag) => (
                      <span
                        key={tag}
                        className={`text-[9px] px-1.5 py-0.5 rounded-md font-semibold border flex items-center gap-0.5 shadow-3xs ${getTagBadgeStyle(tag)}`}
                      >
                        <Tag className="w-2.5 h-2.5 opacity-70" />
                        <span>{tag}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex justify-between items-center text-[11px] text-slate-400">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" /> {formatDuration(call.duration_seconds)}
                    </span>
                    <span className="font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/60 px-1.5 py-0.2 rounded-sm text-[10px]">
                      {call.model_used || 'GigaChat:Lite'}
                    </span>
                    {call.status !== 'no_speech' && (call.booking_status || call.key_facts?.booking_status) && (
                      <span className={`font-semibold px-1.5 py-0.2 rounded-sm text-[10px] border ${
                        (call.booking_status || call.key_facts?.booking_status) === 'согласие'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : (call.booking_status || call.key_facts?.booking_status) === 'отказ'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-slate-50 text-slate-600 border-slate-200'
                      }`}>
                        {(call.booking_status || call.key_facts?.booking_status) === 'согласие' ? 'Запись: да' :
                         (call.booking_status || call.key_facts?.booking_status) === 'отказ' ? 'Отказ' :
                         (call.booking_status || call.key_facts?.booking_status)}
                      </span>
                    )}
                    {/* Tone Badge */}
                    {call.status !== 'no_speech' && call.key_facts?.tone_client && (
                      <span
                        className={`font-semibold px-1.5 py-0.2 rounded-sm text-[10px] border flex items-center gap-0.5 ${sentiment.badgeClass}`}
                        title={`Тональность: ${call.key_facts.tone_client}`}
                      >
                        {sentiment.level === 'positive' ? (
                          <Smile className="w-2.5 h-2.5 text-emerald-600" />
                        ) : sentiment.level === 'aggressive' ? (
                          <Frown className="w-2.5 h-2.5 text-rose-600" />
                        ) : sentiment.level === 'discontent' ? (
                          <Frown className="w-2.5 h-2.5 text-amber-600" />
                        ) : (
                          <Meh className="w-2.5 h-2.5 text-slate-400" />
                        )}
                        <span className="capitalize">{call.key_facts.tone_client}</span>
                      </span>
                    )}
                  </div>
                  <span>{formatDate(call.started_at || call.timestamp, call.started_at_timezone)}</span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

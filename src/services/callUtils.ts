/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CallRecord } from '../types.js';

/**
 * Deduplicates an array of call records by call_id.
 * When duplicates exist, it retains and merges the richest record
 * (e.g., favoring completed calls with transcript, summary, operator score, and consent info).
 */
export function deduplicateCalls(calls: CallRecord[]): CallRecord[] {
  if (!Array.isArray(calls) || calls.length === 0) return [];

  const map = new Map<string, CallRecord>();

  for (const call of calls) {
    if (!call || !call.call_id) continue;
    const existing = map.get(call.call_id);
    if (!existing) {
      map.set(call.call_id, call);
      continue;
    }

    // Determine which record is more complete/up to date
    const isCurrentBetter =
      (call.status === 'completed' && existing.status !== 'completed') ||
      (!!call.transcript && !existing.transcript) ||
      (call.operator_score !== null && call.operator_score !== undefined && (existing.operator_score === null || existing.operator_score === undefined)) ||
      ((call.transcript?.length || 0) > (existing.transcript?.length || 0)) ||
      ((call.summary?.length || 0) > (existing.summary?.length || 0));

    if (isCurrentBetter) {
      map.set(call.call_id, {
        ...existing,
        ...call,
        audio_url: call.audio_url || existing.audio_url,
        consent_id: call.consent_id || existing.consent_id,
        consent_status: call.consent_status || existing.consent_status,
      });
    } else {
      map.set(call.call_id, {
        ...call,
        ...existing,
        audio_url: existing.audio_url || call.audio_url,
        consent_id: existing.consent_id || call.consent_id,
        consent_status: existing.consent_status || call.consent_status,
      });
    }
  }

  return Array.from(map.values());
}

export interface HallSttBillingSummary {
  callsCount: number;
  stereoCallsCount: number;
  monoCallsCount: number;
  incompleteCallsCount: number;
  totalSourceSeconds: number;
  totalBilledSeconds: number;
  totalBilledHours: number;
}

/**
 * Подсчитывает суммарный биллинг STT для зальных записей:
 * - стерео-сплит (L/R, role_source: 'channels') тарифицируется за оба канала (2 * длительность);
 * - моно тарифицируется 1 * длительность.
 */
export function computeHallSttBillingStats(calls: CallRecord[]): HallSttBillingSummary {
  let callsCount = 0;
  let stereoCallsCount = 0;
  let monoCallsCount = 0;
  let incompleteCallsCount = 0;
  let totalSourceSeconds = 0;
  let totalBilledSeconds = 0;

  if (!Array.isArray(calls)) {
    return {
      callsCount: 0,
      stereoCallsCount: 0,
      monoCallsCount: 0,
      incompleteCallsCount: 0,
      totalSourceSeconds: 0,
      totalBilledSeconds: 0,
      totalBilledHours: 0,
    };
  }

  for (const call of calls) {
    if (!call || call.source !== 'hall') continue;
    const isStereo = call.stt_channels_count === 2 || call.role_source === 'channels';
    const hasExplicitBilling =
      typeof call.stt_billed_seconds === 'number' && call.stt_billed_seconds > 0;
    const hasCompletedStt =
      call.status === 'completed' &&
      Boolean(call.transcription_engine) &&
      call.transcription_engine !== 'none' &&
      (call.duration_seconds || 0) > 0;

    if (!hasExplicitBilling && !hasCompletedStt) continue;

    callsCount += 1;
    if (isStereo) {
      stereoCallsCount += 1;
    } else {
      monoCallsCount += 1;
    }
    if (call.transcript_incomplete) {
      incompleteCallsCount += 1;
    }

    const srcSec = Math.max(0, Math.round(call.duration_seconds || 0));
    const billedSec = hasExplicitBilling
      ? Math.round(call.stt_billed_seconds!)
      : srcSec * (isStereo ? 2 : 1);

    totalSourceSeconds += srcSec;
    totalBilledSeconds += billedSec;
  }

  return {
    callsCount,
    stereoCallsCount,
    monoCallsCount,
    incompleteCallsCount,
    totalSourceSeconds,
    totalBilledSeconds,
    totalBilledHours: Number((totalBilledSeconds / 3600).toFixed(2)),
  };
}


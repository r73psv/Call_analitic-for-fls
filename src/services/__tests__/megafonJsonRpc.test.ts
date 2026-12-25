/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MEGAFON_API_URL,
  DEFAULT_MEGAFON_REPORT_ID,
  MAX_MEGAFON_WINDOW_DAYS,
  MEGAFON_MGF_CALLS_FIELDS,
  MegafonApiError,
  isForbiddenLegacyMegafonUrl,
  normalizeMegafonApiUrl,
  parseMegafonReportId,
  resolveMegafonReportId,
  sanitizeMegafonLogText,
  validateMegafonCallsRequestParams,
  classifyMegafonJsonRpcError,
  computeMaxCommunicationId,
} from '../megafonJsonRpc.js';
import { hydrateStoreFromServerEnv } from '../serverEnv.js';
import { getDefaultConfig } from '../../store/store.js';

describe('Megafon Data API 2.0 (JSON-RPC) validation, errors, watermark & preserve migration', () => {
  it('validates all required get.mgf_calls parameters before sending', () => {
    const valid = validateMegafonCallsRequestParams({
      url: DEFAULT_MEGAFON_API_URL,
      token: 'real_megafon_token_1234567890',
      reportId: DEFAULT_MEGAFON_REPORT_ID,
      dateFrom: '2026-12-20 00:00:00',
      dateTill: '2026-12-24 23:59:59',
      fields: MEGAFON_MGF_CALLS_FIELDS,
      limit: 1000,
    });

    assert.equal(valid.url, 'https://data-api.cp.megafon.ru/v2.0');
    assert.equal(valid.report_id, 133186);
    assert.equal(valid.fields.length, 13);
    assert.ok(valid.fields.includes('communication_id'));
    assert.ok(valid.fields.includes('call_finish_date_time'));
    assert.equal(valid.date_from, '2026-12-20 00:00:00');
    assert.equal(valid.date_till, '2026-12-24 23:59:59');
  });

  it('rejects deprecated simple-api.cp.megafon.ru everywhere', () => {
    assert.equal(isForbiddenLegacyMegafonUrl('https://simple-api.cp.megafon.ru'), true);
    assert.equal(isForbiddenLegacyMegafonUrl('https://simple-api.cp.megafon.ru/v2.0'), true);
    assert.equal(normalizeMegafonApiUrl('https://simple-api.cp.megafon.ru'), DEFAULT_MEGAFON_API_URL);

    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: 'https://simple-api.cp.megafon.ru',
          token: 'real_megafon_token_1234567890',
          reportId: 133186,
          dateFrom: '2026-12-20 00:00:00',
          dateTill: '2026-12-24 23:59:59',
          fields: MEGAFON_MGF_CALLS_FIELDS,
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error'
    );
  });

  it('rejects missing fields, invalid report_id, bad date format, reversed dates, and > 366 day window', () => {
    // Missing/empty fields
    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: DEFAULT_MEGAFON_API_URL,
          token: 'real_megafon_token_1234567890',
          reportId: 133186,
          dateFrom: '2026-12-20 00:00:00',
          dateTill: '2026-12-24 23:59:59',
          fields: [],
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error' && /fields/i.test(err.message)
    );

    // Invalid report_id
    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: DEFAULT_MEGAFON_API_URL,
          token: 'real_megafon_token_1234567890',
          reportId: 0,
          dateFrom: '2026-12-20 00:00:00',
          dateTill: '2026-12-24 23:59:59',
          fields: MEGAFON_MGF_CALLS_FIELDS,
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error' && /report_id/i.test(err.message)
    );

    // ISO date instead of YYYY-MM-DD HH:mm:ss
    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: DEFAULT_MEGAFON_API_URL,
          token: 'real_megafon_token_1234567890',
          reportId: 133186,
          dateFrom: '2026-12-20T00:00:00Z',
          dateTill: '2026-12-24 23:59:59',
          fields: MEGAFON_MGF_CALLS_FIELDS,
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error' && /date_from/i.test(err.message)
    );

    // Window > 366 days
    assert.equal(MAX_MEGAFON_WINDOW_DAYS, 366);
    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: DEFAULT_MEGAFON_API_URL,
          token: 'real_megafon_token_1234567890',
          reportId: 133186,
          dateFrom: '2025-01-01 00:00:00',
          dateTill: '2026-12-24 23:59:59',
          fields: MEGAFON_MGF_CALLS_FIELDS,
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error' && /366/i.test(err.message)
    );

    // from > till
    assert.throws(
      () =>
        validateMegafonCallsRequestParams({
          url: DEFAULT_MEGAFON_API_URL,
          token: 'real_megafon_token_1234567890',
          reportId: 133186,
          dateFrom: '2026-12-25 00:00:00',
          dateTill: '2026-12-24 23:59:59',
          fields: MEGAFON_MGF_CALLS_FIELDS,
        }),
      (err: any) => err instanceof MegafonApiError && err.errorClass === 'validation_error'
    );
  });

  it('classifies all Megafon JSON-RPC / HTTP / network error classes accurately', () => {
    const authErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      rpcCode: -32001,
      rpcMessage: 'Access token is invalid',
      rpcMnemonic: 'access_token_invalid',
    });
    assert.equal(authErr.errorClass, 'auth_error');
    assert.equal(authErr.isAuthError, true);
    assert.equal(authErr.retryable, false);

    const paramsErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      rpcCode: -32602,
      rpcMessage: 'Invalid params',
      rpcMnemonic: 'invalid_params',
      rpcField: 'date_till',
    });
    assert.equal(paramsErr.errorClass, 'params_error');
    assert.equal(paramsErr.retryable, false);

    const methodErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.unknown',
      rpcCode: -32601,
      rpcMessage: 'Method not found',
    });
    assert.equal(methodErr.errorClass, 'method_or_endpoint_error');
    assert.equal(methodErr.retryable, false);

    const notFoundErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      httpStatus: 404,
      rawBodySnippet: '404: Not Found',
    });
    assert.equal(notFoundErr.errorClass, 'method_or_endpoint_error');

    const rateErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      httpStatus: 429,
    });
    assert.equal(rateErr.errorClass, 'rate_limit');
    assert.equal(rateErr.retryable, true);

    const rpcInternalErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      rpcCode: -32603,
      rpcMessage: 'Internal error',
      rpcMnemonic: 'internal_error',
    });
    assert.equal(rpcInternalErr.errorClass, 'server_error');
    assert.equal(rpcInternalErr.retryable, false);

    const http503Err = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      httpStatus: 503,
      httpStatusText: 'Service Unavailable',
    });
    assert.equal(http503Err.errorClass, 'server_error');
    assert.equal(http503Err.retryable, true);

    const timeoutErr = classifyMegafonJsonRpcError({
      url: DEFAULT_MEGAFON_API_URL,
      method: 'get.mgf_calls',
      networkError: Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }),
    });
    assert.equal(timeoutErr.errorClass, 'network_timeout');
    assert.equal(timeoutErr.retryable, true);
  });

  it('scrubs tokens from log text and computes max communication_id watermark cleanly', () => {
    const secret = 'tok_super_secret_987654321';
    const sanitized = sanitizeMegafonLogText(
      `POST https://data-api.cp.megafon.ru/v2.0 access_token=${secret} raw=${secret}`,
      secret
    );
    assert.equal(sanitized.includes(secret), false);
    assert.ok(sanitized.includes('https://data-api.cp.megafon.ru/v2.0'));

    const max1 = computeMaxCommunicationId(
      [
        { communication_id: '1000000009', call_id: 'megafon-real-1000000009' },
        { communication_id: '1000000012', call_id: 'megafon-real-1000000012' },
        { communication_id: '999999999', call_id: 'megafon-real-999999999' },
      ],
      '1000000010'
    );
    assert.equal(max1, '1000000012');

    // Previous watermark is preserved when poll returns 0 calls
    assert.equal(computeMaxCommunicationId([], '1000000012'), '1000000012');
    assert.equal(parseMegafonReportId('133186'), 133186);
    assert.equal(resolveMegafonReportId(''), 133186);
  });

  it('preserve-migrates saved Megafon apiUrl, token, and reportId across server restarts without overwriting', () => {
    const prevUrl = process.env.MEGAFON_API_URL;
    const prevToken = process.env.MEGAFON_TOKEN;
    const prevReportId = process.env.MEGAFON_REPORT_ID;
    const prevEnvFile = process.env.SERVER_ENV_FILE;
    const tmpEnvPath = `/tmp/megafon-preserve-test-${Date.now()}.env`;
    process.env.SERVER_ENV_FILE = tmpEnvPath;
    delete process.env.MEGAFON_API_URL;
    delete process.env.MEGAFON_TOKEN;
    delete process.env.MEGAFON_REPORT_ID;

    try {
      // 1. Saved custom values survive restart untouched
      const dbSaved: any = {
        calls: [],
        logs: [],
        config: {
          ...getDefaultConfig(),
          megafon: {
            ...getDefaultConfig().megafon,
            apiUrl: 'https://data-api.cp.megafon.ru/v2.0',
            token: 'saved_salon_token_abc123456',
            reportId: 245001,
          },
          credentials: {
            ...getDefaultConfig().credentials,
            megafonApiUrl: 'https://data-api.cp.megafon.ru/v2.0',
            megafonToken: 'saved_salon_token_abc123456',
            megafonReportId: 245001,
          },
        },
      };

      hydrateStoreFromServerEnv(dbSaved);
      assert.equal(dbSaved.config.megafon.apiUrl, 'https://data-api.cp.megafon.ru/v2.0');
      assert.equal(dbSaved.config.megafon.token, 'saved_salon_token_abc123456');
      assert.equal(dbSaved.config.megafon.reportId, 245001);
      assert.equal(dbSaved.config.credentials.megafonReportId, 245001);

      // Reset env to simulate a separate fresh server instance with legacy store data
      delete process.env.MEGAFON_API_URL;
      delete process.env.MEGAFON_TOKEN;
      delete process.env.MEGAFON_REPORT_ID;

      // 2. Legacy simple-api.cp.megafon.ru is migrated to data-api.cp.megafon.ru/v2.0 and missing reportId defaults to 133186
      const dbLegacy: any = {
        calls: [],
        logs: [],
        config: {
          ...getDefaultConfig(),
          megafon: {
            ...getDefaultConfig().megafon,
            apiUrl: 'https://simple-api.cp.megafon.ru',
            token: 'saved_salon_token_xyz987654',
            reportId: undefined,
          },
          credentials: {
            ...getDefaultConfig().credentials,
            megafonApiUrl: 'https://simple-api.cp.megafon.ru',
            megafonToken: 'saved_salon_token_xyz987654',
            megafonReportId: undefined,
          },
        },
      };

      hydrateStoreFromServerEnv(dbLegacy);
      assert.equal(dbLegacy.config.megafon.apiUrl, DEFAULT_MEGAFON_API_URL);
      assert.equal(dbLegacy.config.credentials.megafonApiUrl, DEFAULT_MEGAFON_API_URL);
      assert.equal(dbLegacy.config.megafon.token, 'saved_salon_token_xyz987654');
      assert.equal(dbLegacy.config.megafon.reportId, DEFAULT_MEGAFON_REPORT_ID);
      assert.equal(dbLegacy.config.credentials.megafonReportId, DEFAULT_MEGAFON_REPORT_ID);
    } finally {
      if (prevUrl !== undefined) process.env.MEGAFON_API_URL = prevUrl;
      else delete process.env.MEGAFON_API_URL;
      if (prevToken !== undefined) process.env.MEGAFON_TOKEN = prevToken;
      else delete process.env.MEGAFON_TOKEN;
      if (prevReportId !== undefined) process.env.MEGAFON_REPORT_ID = prevReportId;
      else delete process.env.MEGAFON_REPORT_ID;
      if (prevEnvFile !== undefined) process.env.SERVER_ENV_FILE = prevEnvFile;
      else delete process.env.SERVER_ENV_FILE;
    }
  });
});

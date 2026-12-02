// Client for the Coupon Clipper server's ingest API (docs/api.md "## Ingest").
//
// - Uses the options' server URL. The optional Access service token goes in the two
//   Cloudflare Access headers, only when both halves are set.
// - Never sends cookies and never follows redirects: an Access login redirect means the
//   service token is missing or wrong, and the client reports that instead of following it.
// - Errors: ServerUnreachableError (network failure, timeout, or a gateway or tunnel error),
//   LeaseHeldError (409 from the lease routes), ServerHttpError (any other refusal).

import { SERVER_LEASE_TIMEOUT_MS, SERVER_TIMEOUT_MS } from './constants.js';

export class ServerUnreachableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ServerUnreachableError';
  }
}

export class ServerHttpError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'ServerHttpError';
    this.status = status;
    this.body = body;
  }
}

export class LeaseHeldError extends ServerHttpError {
  constructor(body) {
    super(409, 'another machine holds the run lease', body);
    this.name = 'LeaseHeldError';
    this.lease = body && body.lease ? body.lease : null;
  }
}

function isGatewayStatus(status) {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
}

export function createServerClient({
  baseUrl,
  accessClientId = '',
  accessClientSecret = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = SERVER_TIMEOUT_MS,
}) {
  const root = String(baseUrl).replace(/\/+$/, '');

  async function request(method, path, { query, body, timeout = timeoutMs } = {}) {
    const url = new URL(root + path);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
    const headers = { Accept: 'application/json' };
    if (accessClientId && accessClientSecret) {
      headers['CF-Access-Client-Id'] = accessClientId;
      headers['CF-Access-Client-Secret'] = accessClientSecret;
    }
    const init = {
      method,
      headers,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeout),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (err) {
      throw new ServerUnreachableError(`server unreachable (${err && err.name ? err.name : 'error'})`);
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new ServerHttpError(
        response.status || 0,
        'server redirected the request (check the Access service token)',
      );
    }
    if (isGatewayStatus(response.status)) {
      throw new ServerUnreachableError(`server unreachable (HTTP ${response.status})`);
    }
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok) {
      if (response.status === 409 && path === '/api/v1/runs/lease') throw new LeaseHeldError(json);
      throw new ServerHttpError(response.status, `HTTP ${response.status}`, json);
    }
    return json;
  }

  return {
    async knownReceiptIds(vendor) {
      const result = await request('GET', '/api/v1/known-receipts', { query: { vendor } });
      return Array.isArray(result && result.receipt_ids) ? result.receipt_ids : [];
    },
    postReceipts(vendor, receipts) {
      return request('POST', '/api/v1/receipts', { body: { vendor, receipts } });
    },
    postOffers(vendor, offers) {
      return request('POST', '/api/v1/offers', { body: { vendor, offers } });
    },
    postClipEvents(vendor, machine, events) {
      return request('POST', '/api/v1/clip-events', { body: { vendor, machine, events } });
    },
    acquireLease(vendor, machine) {
      return request('POST', '/api/v1/runs/lease', {
        body: { vendor, machine },
        timeout: SERVER_LEASE_TIMEOUT_MS,
      });
    },
    releaseLease(vendor, machine) {
      return request('DELETE', '/api/v1/runs/lease', {
        query: { vendor, machine },
        timeout: SERVER_LEASE_TIMEOUT_MS,
      });
    },
    postRun(record) {
      return request('POST', '/api/v1/runs', { body: record });
    },
  };
}

import crypto from 'node:crypto';

const SASPAY_BASE_URL = 'https://api.saspay.me/api/v1';

export class SasPayApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'SasPayApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isSasPayConfigured(): boolean {
  return Boolean(process.env.SASPAY_API_KEY?.trim());
}

export function isSasPayWebhookConfigured(): boolean {
  return Boolean(process.env.SASPAY_WEBHOOK_SECRET?.trim());
}

export function getSasPayKeyMode(): 'sandbox' | 'live' | 'unconfigured' {
  const key = process.env.SASPAY_API_KEY?.trim() || '';
  if (!key) return 'unconfigured';
  if (key.startsWith('sk_live_')) return 'live';
  return 'sandbox';
}

/**
 * SasPay requires decimal string amounts (e.g. "1000.00"), never raw floats.
 */
export function formatSasPayAmount(amountInt: number): string {
  const safe = Math.max(0, Math.round(Number(amountInt) || 0));
  return safe.toFixed(2);
}

/**
 * Verifies SasPay webhook age (<= 300s) and HMAC-SHA256 signature on the raw body buffer.
 * Signed message format: `${timestamp}.${rawBody}`
 */
export function verifySasPayWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined
): boolean {
  const secret = process.env.SASPAY_WEBHOOK_SECRET?.trim();
  if (!secret || !signatureHeader || !timestampHeader || !Buffer.isBuffer(rawBody)) {
    return false;
  }

  const tsNum = Number(timestampHeader.trim());
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsNum) > 300) {
    return false;
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestampHeader.trim()}.`, 'utf8'),
    rawBody,
  ]);

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex')
    .toLowerCase();

  const providedHex = signatureHeader.trim().toLowerCase();
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(providedHex, 'utf8');

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function mapSasPayHttpError(status: number, parsed: unknown): SasPayApiError {
  const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  const errObj =
    obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
  const code = errObj?.code ? String(errObj.code) : undefined;
  const rawMessage = errObj?.message ? String(errObj.message) : '';

  if (status === 401) {
    return new SasPayApiError(
      'Clé API SasPay invalide, absente ou expirée côté serveur.',
      401,
      code || 'unauthorized'
    );
  }
  if (status === 403) {
    return new SasPayApiError(
      code === 'ip_not_whitelisted'
        ? "L'adresse IP du serveur n'est pas autorisée (whitelist) sur SasPay."
        : rawMessage || 'Accès refusé par SasPay (compte ou ressource non autorisée).',
      403,
      code
    );
  }
  if (status === 404) {
    return new SasPayApiError(rawMessage || 'Transaction SasPay introuvable.', 404, code);
  }
  if (status === 409) {
    return new SasPayApiError(
      rawMessage || "Conflit d'idempotence ou opération déjà en cours sur SasPay.",
      409,
      code
    );
  }
  if (status === 410) {
    return new SasPayApiError('La session de paiement SasPay a expiré.', 410, code);
  }
  if (status === 422) {
    return new SasPayApiError(
      rawMessage || `Opération impossible en l'état (${code || '422'}).`,
      422,
      code,
      parsed
    );
  }
  if (status === 429) {
    return new SasPayApiError(
      'Trop de requêtes vers SasPay. Veuillez patienter quelques secondes avant de réessayer.',
      429,
      'rate_limited'
    );
  }

  // Handle DRF-style validation dictionary {"field": ["msg"]}
  let validationMsg = '';
  if (!rawMessage && Object.keys(obj).length > 0 && obj.success !== false) {
    const firstKey = Object.keys(obj)[0];
    const firstVal = obj[firstKey];
    if (Array.isArray(firstVal) && firstVal.length > 0) {
      validationMsg = `${firstKey}: ${String(firstVal[0])}`;
    }
  }

  return new SasPayApiError(
    rawMessage || validationMsg || `Erreur SasPay (${status}).`,
    status,
    code,
    parsed
  );
}

async function saspayRequest<T>(
  method: 'GET' | 'POST',
  endpointPath: string,
  options: {
    body?: unknown;
    idempotencyKey?: string;
    authenticated?: boolean;
  } = {}
): Promise<T> {
  const authenticated = options.authenticated !== false;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (authenticated) {
    const apiKey = process.env.SASPAY_API_KEY?.trim();
    if (!apiKey) {
      throw new SasPayApiError(
        'SasPay n’est pas encore configuré sur le serveur (SASPAY_API_KEY manquante).',
        503,
        'saspay_not_configured'
      );
    }
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  let response: Response;
  try {
    response = await fetch(`${SASPAY_BASE_URL}${endpointPath}`, {
      method,
      headers,
      body: bodyStr,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    throw new SasPayApiError(
      err instanceof Error && err.name === 'AbortError'
        ? 'Délai dépassé lors de la communication avec SasPay.'
        : 'Impossible de joindre le serveur SasPay.',
      502,
      'network_error'
    );
  } finally {
    clearTimeout(timeout);
  }

  const rawText = await response.text();
  let parsed: unknown = {};
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { raw: rawText };
    }
  }

  if (!response.ok) {
    throw mapSasPayHttpError(response.status, parsed);
  }

  if (
    parsed &&
    typeof parsed === 'object' &&
    'success' in parsed &&
    (parsed as { success: unknown }).success === false
  ) {
    throw mapSasPayHttpError(response.status || 422, parsed);
  }

  if (
    parsed &&
    typeof parsed === 'object' &&
    'data' in parsed &&
    (parsed as { data: unknown }).data !== undefined
  ) {
    return (parsed as { data: T }).data;
  }

  return parsed as T;
}

export interface SasPayCheckoutSessionResponse {
  id: string;
  slug?: string;
  status?: string;
  checkout_url: string;
  amount?: string;
  charged?: string;
  net_amount?: string;
  currency?: string;
  expires_at?: string;
}

export interface SasPayCheckoutStatusResponse {
  id: string;
  status: string;
  payment_id?: string | null;
  amount?: string;
  charged?: string;
  net_amount?: string;
  currency?: string;
}

export interface SasPaySoftpayResponse {
  id: string;
  status: string;
  checkout_url?: string | null;
  amount?: string;
  charged?: string;
  net_amount?: string;
  currency?: string;
  otp_required?: boolean;
}

export interface SasPayVerifyResponse {
  id?: string;
  status: string;
  amount?: string;
  charged?: string;
  net_amount?: string;
  currency?: string;
  fee_charge_mode?: string;
  metadata?: Record<string, unknown>;
}

export async function getSasPayCountries(): Promise<unknown> {
  return saspayRequest('GET', '/countries/', { authenticated: false });
}

export async function getSasPayMyRates(): Promise<unknown> {
  return saspayRequest('GET', '/pricing/my-rates/', { authenticated: true });
}

export async function createSasPayCheckoutSession(payload: {
  amount: string;
  currency: string;
  description: string;
  country?: string;
  customer_email: string;
  customer_name: string;
  customer_phone?: string;
  return_url?: string;
  fee_charge_mode?: 'ADD_ON' | 'DEDUCTED';
  metadata?: Record<string, unknown>;
}): Promise<SasPayCheckoutSessionResponse> {
  return saspayRequest<SasPayCheckoutSessionResponse>('POST', '/checkout-sessions/', {
    body: payload,
    authenticated: true,
  });
}

export async function getSasPayCheckoutSessionStatus(
  sessionId: string
): Promise<SasPayCheckoutStatusResponse> {
  return saspayRequest<SasPayCheckoutStatusResponse>(
    'GET',
    `/checkout-sessions/${encodeURIComponent(sessionId)}/status/`,
    { authenticated: true }
  );
}

export async function createSasPaySoftpay(
  payload: {
    amount: string;
    currency: string;
    country: string;
    network: string;
    description: string;
    customer: {
      email: string;
      first_name: string;
      last_name: string;
      phone: string;
    };
    otp?: string;
    fee_charge_mode?: 'ADD_ON' | 'DEDUCTED';
    metadata?: Record<string, unknown>;
  },
  idempotencyKey: string
): Promise<SasPaySoftpayResponse> {
  return saspayRequest<SasPaySoftpayResponse>('POST', '/payments/softpay/', {
    body: payload,
    idempotencyKey,
    authenticated: true,
  });
}

export async function confirmSasPayOtp(
  paymentId: string,
  otp: string
): Promise<SasPayVerifyResponse> {
  return saspayRequest<SasPayVerifyResponse>(
    'POST',
    `/payments/${encodeURIComponent(paymentId)}/confirm-otp/`,
    {
      body: { otp },
      authenticated: true,
    }
  );
}

export async function retrySasPayPayment(
  paymentId: string,
  idempotencyKey: string
): Promise<SasPaySoftpayResponse> {
  return saspayRequest<SasPaySoftpayResponse>(
    'POST',
    `/payments/${encodeURIComponent(paymentId)}/retry/`,
    {
      idempotencyKey,
      authenticated: true,
    }
  );
}

export async function verifySasPayPayment(paymentId: string): Promise<SasPayVerifyResponse> {
  return saspayRequest<SasPayVerifyResponse>(
    'GET',
    `/payments/${encodeURIComponent(paymentId)}/verify/`,
    { authenticated: true }
  );
}

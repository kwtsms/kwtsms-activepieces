// kwtSMS API client for the piece. Why: one place for credentials, errors and the sender ID dropdown.
// AppConnectionType lives in @activepieces/shared on npm.
import { AppConnectionType } from '@activepieces/shared';

export const KWTSMS_BASE_URL = 'https://www.kwtsms.com/API';

export type KwtsmsCredentials = { username: string; password: string };
export type KwtsmsAuthValue = {
  type: AppConnectionType.CUSTOM_AUTH;
  props: KwtsmsCredentials;
};

type ErrorBody = { result?: string; code?: string; description?: string };

/** Shown when a send got no usable answer. It never asks for another try, because the SMS may be on its way. */
export const UNKNOWN_SEND =
  'kwtSMS did not confirm this send. The SMS may already be sent. Check the Sending Queue and the Archive in your kwtSMS account before you send it again.';

/** Thrown when a send got no usable answer: the SMS may be sent or not. */
export class UnknownSendError extends Error {
  constructor(message = UNKNOWN_SEND) {
    super(message);
  }
}

/** For a retry whose text differs from the unconfirmed one, for example a text with the time or a new code. */
export const UNKNOWN_EARLIER_SEND =
  'kwtSMS did not confirm an earlier SMS from this step to the same numbers, so nothing was sent now. Check the Sending Queue and the Archive in your kwtSMS account before you send it again.';

/** Connection errors where the request never reached kwtSMS, so a new try is safe. */
const NOT_CONNECTED = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'];

/**
 * POST a JSON body to a kwtSMS endpoint. Errors (HTTP 4XX with {result:"ERROR",code,description}) throw "ERRxxx: description".
 * Plain fetch instead of httpClient: httpClient logs the full request body on any HTTP error,
 * and the kwtSMS API takes the username and password in that body, so they would land in the worker logs.
 */
export async function callKwtsms<T = Record<string, unknown>>(
  endpoint: string,
  creds: KwtsmsCredentials,
  params: Record<string, unknown> = {},
): Promise<T> {
  const isSend = endpoint === 'send';
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${KWTSMS_BASE_URL}/${endpoint}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: creds.username, password: creds.password, ...params }),
      // A redirect would post the same send, with the password, a second time.
      redirect: 'manual',
    });
    text = await res.text();
  } catch (e) {
    const err = e as Error & { code?: string; cause?: { code?: string } };
    const code = err.cause?.code ?? err.code ?? '';
    if (NOT_CONNECTED.includes(code)) {
      throw new Error(`kwtSMS API request failed: ${err.message} (${code})`);
    }
    if (isSend) throw new UnknownSendError();
    throw err;
  }
  let body: (ErrorBody & Record<string, unknown>) | undefined;
  try {
    body = JSON.parse(text);
  } catch {
    if (isSend) throw new UnknownSendError();
    throw new Error(`kwtSMS returned HTTP ${res.status} without JSON`);
  }
  const isError = body?.result === 'ERROR' || (!body?.result && /^ERR\d+$/.test(String(body?.code)));
  // A send counts only with result OK or a kwtSMS error code; a redirect or a server error of any other kind leaves the outcome open.
  const refused = isError && (res.status < 500 || /^ERR\d+$/.test(String(body?.code)));
  const redirected = res.status >= 300 && res.status < 400;
  if (isSend && (redirected || (!refused && (body?.result !== 'OK' || !res.ok)))) throw new UnknownSendError();
  if (isError || (!isSend && !res.ok)) {
    throw new Error(`${body?.code ?? `HTTP ${res.status}`}: ${body?.description ?? 'kwtSMS error'}`);
  }
  return body as T;
}

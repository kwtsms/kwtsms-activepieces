// Send SMS action (POST /API/send/). Test mode defaults ON so a new flow never sends a real message by accident.
import { createAction, Property } from '@activepieces/pieces-framework';
import { createHash } from 'node:crypto';
import { kwtsmsAuth } from '../auth';
import { callKwtsms, UNKNOWN_EARLIER_SEND, UnknownSendError } from '../common';
import { chunkPhones, cleanMessage, normalizePhones } from '../common/normalize';
import { kwtsmsProps } from '../common/props';

type SendResponse = {
  'msg-id'?: string;
  numbers?: number;
  'points-charged'?: number;
  'balance-after'?: number;
  'unix-timestamp'?: number;
};

/**
 * What this run already got accepted, kept in the flow store so that a retry sends only the rest.
 * Holds no phone numbers. `pending` is set before each request and stays when the outcome is unknown.
 */
type SendRecord = {
  sent: number;
  msgIds: string[];
  numbers: number;
  charged: number;
  balanceAfter?: number;
  pending: boolean;
  textHash: string;
};

const shortHash = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 32);

const BATCH_PAUSE_MS = 500; // kwtSMS allows 5 requests per second.

// Agent and MCP calls all share this run ID and are never retried, so they keep no record.
const NO_RUN_ID = 'mcp-flow-run-id';

export const kwtsmsSendSms = createAction({
  auth: kwtsmsAuth,
  name: 'send_sms',
  description: 'Send an SMS to one or more mobile numbers.',
  aiMetadata: {
    description:
      'Sends an SMS through kwtSMS to a list of mobile numbers with country code, from an approved sender ID. Numbers are cleaned automatically (Arabic digits, +, 00, spaces) and duplicates removed. Sending costs credits and is not idempotent: every call sends again. Test mode queues the message without delivering it.',
    idempotent: false,
  },
  displayName: 'Send SMS',
  props: {
    sender: kwtsmsProps.senderId(),
    mobile: kwtsmsProps.mobiles(
      'Numbers with country code, e.g. 965XXXXXXXX. Formats like +965 XXXX XXXX or 00965... are cleaned for you.',
    ),
    message: Property.LongText({
      displayName: 'Message',
      description:
        'Arabic or English. Emoji, hidden characters and HTML tags are removed before sending.',
      required: true,
    }),
    test: Property.Checkbox({
      displayName: 'Test Mode',
      description:
        'On: the message is queued but never delivered; its credits return when you delete it from the kwtSMS queue. Turn off to send for real.',
      required: false,
      defaultValue: true,
    }),
  },
  async run(context) {
    const { sender, mobile, message, test } = context.propsValue;
    const phones = normalizePhones(mobile);
    if (phones.length === 0) {
      throw new Error('ERR006: No valid numbers submitted.');
    }
    const text = cleanMessage(message);
    if (text === '') {
      throw new Error('ERR009: Message is empty after removing emoji and hidden characters.');
    }
    const testFlag = test === false ? '0' : '1';

    // The key leaves the text out: a retry evaluates it again, and a time or a new code in it must still match.
    const hash = shortHash(JSON.stringify([context.step.name, sender, testFlag, phones]));
    const textHash = shortHash(text);
    const key = `kwtsms/${context.run.id}/${hash}`;
    const store = context.run.id === NO_RUN_ID ? undefined : context.store;

    // If the store cannot be read or written, the step fails before the request: no record, no send.
    const record: SendRecord = (await store?.get<SendRecord>(key)) ?? {
      sent: 0,
      msgIds: [],
      numbers: 0,
      charged: 0,
      pending: false,
      textHash,
    };
    const fail = (error: Error): Error =>
      record.sent === 0
        ? error
        : new Error(
            `${error.message} (${record.sent} of ${phones.length} numbers were already accepted before this error.)`,
          );
    if (record.pending) {
      throw fail(
        new UnknownSendError(record.textHash === textHash ? undefined : UNKNOWN_EARLIER_SEND),
      );
    }
    record.textHash = textHash;

    const batches = chunkPhones(phones.slice(record.sent));
    for (const [index, batch] of batches.entries()) {
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, BATCH_PAUSE_MS));
      try {
        await store?.put(key, { ...record, pending: true });
      } catch (e) {
        throw fail(e as Error);
      }
      let res: SendResponse;
      try {
        res = await callKwtsms<SendResponse>('send', context.auth.props, {
          sender,
          mobile: batch.join(','),
          message: text,
          test: testFlag,
        });
      } catch (e) {
        // A clear refusal frees the batch for a retry; an unknown outcome stays pending.
        if (!(e instanceof UnknownSendError)) {
          await (record.sent === 0 ? store?.delete(key) : store?.put(key, record))?.catch(() => undefined);
        }
        throw fail(e as Error);
      }
      record.sent += batch.length;
      if (res['msg-id']) record.msgIds.push(res['msg-id']);
      record.numbers += res.numbers ?? batch.length;
      record.charged += res['points-charged'] ?? 0;
      record.balanceAfter = res['balance-after'] ?? record.balanceAfter;
      if (index < batches.length - 1) {
        // If this write fails, the next one carries the same data, or the record stays pending.
        await store?.put(key, record).catch(() => undefined);
      }
    }
    // A successful step is not run again, and an identical later send (a loop) must go out.
    await store?.delete(key).catch(() => undefined);
    return {
      result: 'OK',
      test: test !== false,
      'msg-id': record.msgIds[0],
      'msg-ids': record.msgIds,
      numbers: record.numbers,
      'points-charged': record.charged,
      'balance-after': record.balanceAfter,
    };
  },
});

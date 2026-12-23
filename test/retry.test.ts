import { afterEach, describe, expect, it, vi } from 'vitest';
import { kwtsmsSendSms } from '../src/lib/action/send-sms';
import { UNKNOWN_SEND } from '../src/lib/common';

const EARLIER =
  'kwtSMS did not confirm an earlier SMS from this step to the same numbers, so nothing was sent now.';

type Answer = (body: Record<string, string>) => Response;

const json = (body: unknown, status = 200): Answer => () =>
  new Response(JSON.stringify(body), { status });
const raw = (text: string, status: number): Answer => () => new Response(text, { status });
const throws = (code: string): Answer => () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
};
const ok: Answer = (body) =>
  new Response(
    JSON.stringify({
      result: 'OK',
      'msg-id': `id-${body.mobile.slice(0, 11)}`,
      numbers: body.mobile.split(',').length,
      'points-charged': body.mobile.split(',').length,
      'balance-after': 1000,
    }),
  );
const refused = json({ result: 'ERROR', code: 'ERR013', description: 'Queue is full.' }, 400);

const numbers = (n: number) =>
  Array.from({ length: n }, (_, i) => `999000${String(i).padStart(5, '0')}`);

function setup(mobile: string[], answers: Answer[]) {
  const sent: string[][] = [];
  const times: number[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    sent.push(body.mobile.split(','));
    times.push(Date.now());
    return (answers.shift() ?? ok)(body);
  });
  const data = new Map<string, unknown>();
  const store = {
    get: vi.fn(async (k: string) => (data.has(k) ? structuredClone(data.get(k)) : null)),
    put: vi.fn(async (k: string, v: unknown) => {
      data.set(k, structuredClone(v));
      return v;
    }),
    delete: vi.fn(async (k: string) => {
      data.delete(k);
    }),
  };
  const context = {
    auth: { props: { username: 'u', password: 'p' } },
    propsValue: { sender: 'KWT-SMS', mobile, message: 'hello', test: true },
    store,
    run: { id: 'run-1' },
    step: { name: 'step_1' },
  };
  const run = () => kwtsmsSendSms.run(context as never) as Promise<Record<string, unknown>>;
  return { sent, times, data, store, context, run };
}

afterEach(() => vi.unstubAllGlobals());

describe('retry of the same run', () => {
  it('sends only the numbers not yet accepted and reports the whole run', async () => {
    const all = numbers(350);
    const t = setup(all, [ok, refused]);
    await expect(t.run()).rejects.toThrow(
      'ERR013: Queue is full. (200 of 350 numbers were already accepted before this error.)',
    );
    const result = await t.run();
    expect(t.sent.map((b) => b.length)).toEqual([200, 150, 150]);
    expect(t.sent[2]).toEqual(all.slice(200));
    expect(result).toMatchObject({ numbers: 350, 'points-charged': 350 });
    expect(result['msg-ids']).toHaveLength(2);
    expect(t.data.size).toBe(0);
  });

  it.each([
    ['timeout', throws('UND_ERR_HEADERS_TIMEOUT')],
    ['connection reset', throws('ECONNRESET')],
    ['HTTP 502 HTML page', raw('<html>502</html>', 502)],
    ['empty answer', raw('', 200)],
    ['HTTP 500 JSON', json({ message: 'boom' }, 500)],
    ['no result', json({})],
    ['other result', json({ result: 'QUEUED?' })],
    ['JSON null', raw('null', 200)],
    ['redirect', raw('', 307)],
    ['redirect with an OK body', json({ result: 'OK', 'msg-id': 'x' }, 308)],
    ['HTTP 503 error without an ERR code', json({ result: 'ERROR', code: 'busy' }, 503)],
    ['HTTP 500 with an OK body', json({ result: 'OK', 'msg-id': 'x' }, 500)],
  ])('%s: may be sent, and the retry does not send', async (_name, answer) => {
    const t = setup(numbers(1), [answer]);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    expect(t.sent).toHaveLength(1);
  });

  it('unknown on a later batch keeps the count in both errors', async () => {
    const t = setup(numbers(350), [ok, throws('ECONNRESET')]);
    const message = `${UNKNOWN_SEND} (200 of 350 numbers were already accepted before this error.)`;
    await expect(t.run()).rejects.toThrow(message);
    await expect(t.run()).rejects.toThrow(message);
    expect(t.sent).toHaveLength(2);
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'])(
    'not connected (%s): the retry sends',
    async (code) => {
      const t = setup(numbers(1), [throws(code)]);
      await expect(t.run()).rejects.toThrow('request failed');
      await t.run();
      expect(t.sent).toHaveLength(2);
    },
  );

  it.each([
    ['refused', refused],
    ['error code without result', json({ code: 'ERR003' })],
  ])('%s: the retry sends', async (_name, answer) => {
    const t = setup(numbers(1), [answer]);
    await expect(t.run()).rejects.toThrow(/^ERR0/);
    await t.run();
    expect(t.sent).toHaveLength(2);
  });
});

describe('scope of the record', () => {
  it('a new run sends everything again', async () => {
    const t = setup(numbers(1), [throws('ECONNRESET')]);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    t.context.run.id = 'run-2';
    await t.run();
    expect(t.sent).toHaveLength(2);
  });

  it('other content in the same run and step is sent', async () => {
    const t = setup(numbers(1), [throws('ECONNRESET')]);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    t.context.propsValue.mobile = ['99900000009'];
    await t.run();
    expect(t.sent).toHaveLength(2);
  });

  it('identical loop items both send', async () => {
    const t = setup(numbers(1), []);
    await t.run();
    await t.run();
    expect(t.sent).toHaveLength(2);
  });

  it('keeps no phone number in the store', async () => {
    const t = setup(numbers(350), [ok, refused]);
    await expect(t.run()).rejects.toThrow();
    const stored = JSON.stringify([...t.data]).replace(/id-\d+/g, '');
    expect(stored).not.toContain('999000');
    expect([...t.data.keys()][0].length).toBeLessThanOrEqual(128);
  });

  it('agent and MCP calls, which share one run ID, keep no record', async () => {
    const t = setup(numbers(1), [throws('ECONNRESET')]);
    t.context.run.id = 'mcp-flow-run-id';
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    await t.run();
    expect(t.sent).toHaveLength(2);
    expect(t.store.put).not.toHaveBeenCalled();
  });
});

describe('text that changes between attempts', () => {
  it('after a partial send, sends only the rest', async () => {
    const all = numbers(350);
    const t = setup(all, [ok, refused]);
    await expect(t.run()).rejects.toThrow('ERR013');
    t.context.propsValue.message = 'hello 2';
    await expect(t.run()).resolves.toMatchObject({ numbers: 350 });
    expect(t.sent[2]).toEqual(all.slice(200));
    expect(t.sent).toHaveLength(3);
  });

  it('after an unconfirmed send, sends nothing and says why', async () => {
    const t = setup(numbers(1), [throws('ECONNRESET')]);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    t.context.propsValue.message = 'hello 2';
    await expect(t.run()).rejects.toThrow(EARLIER);
    await expect(t.run()).rejects.toThrow('Sending Queue and the Archive');
    expect(t.sent).toHaveLength(1);
  });

  it('after an unconfirmed retry of the rest, the new text is the unconfirmed one', async () => {
    const t = setup(numbers(350), [ok, refused, throws('ECONNRESET')]);
    await expect(t.run()).rejects.toThrow('ERR013');
    t.context.propsValue.message = 'hello 2';
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    expect(t.sent).toHaveLength(3);
    expect(t.sent[2]).toEqual(numbers(350).slice(200));
  });

  it('loop items with different texts all send when each succeeds', async () => {
    const t = setup(numbers(1), []);
    for (const message of ['one', 'two', 'three']) {
      t.context.propsValue.message = message;
      await t.run();
    }
    expect(t.sent).toHaveLength(3);
  });
});

describe('store failures', () => {
  const down = async () => {
    throw new Error('store down');
  };

  it.each(['get', 'put'] as const)('%s fails: nothing is sent', async (method) => {
    const t = setup(numbers(1), []);
    t.store[method].mockImplementation(down);
    await expect(t.run()).rejects.toThrow('store down');
    expect(t.sent).toHaveLength(0);
  });

  it('writes fail after the first batch: stops, and the retry does not send', async () => {
    const t = setup(numbers(350), []);
    const put = t.store.put.getMockImplementation()!;
    t.store.put.mockImplementationOnce(put).mockImplementation(down);
    await expect(t.run()).rejects.toThrow('store down (200 of 350');
    await expect(t.run()).rejects.toThrow(UNKNOWN_SEND);
    expect(t.sent).toHaveLength(1);
  });

  it('delete fails after success: the step still succeeds', async () => {
    const t = setup(numbers(1), []);
    t.store.delete.mockImplementation(down);
    await expect(t.run()).resolves.toMatchObject({ result: 'OK' });
  });
});

it('does not follow a redirect', async () => {
  const t = setup(numbers(1), []);
  const spy = vi.fn(async () => new Response(JSON.stringify({ result: 'OK' })));
  vi.stubGlobal('fetch', spy);
  await t.run();
  expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'manual' }));
});

it('pauses 500 ms between batches', async () => {
  const t = setup(numbers(201), []);
  await t.run();
  expect(t.times[1] - t.times[0]).toBeGreaterThanOrEqual(495);
});

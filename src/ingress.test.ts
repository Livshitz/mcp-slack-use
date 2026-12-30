import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { isUserMessageEvent, registerSlackIngress } from './ingress.ts';

describe('isUserMessageEvent', () => {
  test('a person writing something new is answered', () => {
    expect(isUserMessageEvent({ user: 'U07L38Q3JUX' })).toBe(true);
    expect(isUserMessageEvent({ user: 'U07L38Q3JUX', subtype: 'file_share' })).toBe(true);
    expect(isUserMessageEvent({ user: 'U07L38Q3JUX', subtype: 'thread_broadcast' })).toBe(true);
  });

  // 2026-12-17: Shraga's own reply was edited at 10:11:55; Slack sent a message_changed notice
  // (no top-level user, fresh ts) and the thread re-ran at 10:12:04 with the old request.
  test('notices about existing messages are not answered', () => {
    for (const subtype of ['message_changed', 'message_deleted', 'message_replied', 'bot_message', 'channel_join'])
      expect(isUserMessageEvent({ subtype, user: 'U07L38Q3JUX' })).toBe(false);
    expect(isUserMessageEvent({ subtype: 'message_changed' })).toBe(false);
  });

  test('an event with no author is not answered', () => {
    expect(isUserMessageEvent({})).toBe(false);
  });
});

describe('onAccepted', () => {
  /** A signed event as Slack sends it, into an ingress whose first turn never ends. */
  function ingress(onAccepted: (text: string) => void) {
    for (const k of Object.keys(process.env)) if (k.startsWith('SLACK_')) delete process.env[k]; // nothing leaves this machine
    const routes = new Map<string, (req: any, res: any) => any>(), turns: string[] = [];
    registerSlackIngress({ post: (path: string, handler: any) => { routes.set(path, handler); } } as any, {
      signingSecret: 'test',
      shouldRespond: (m) => m.text !== 'not for us',
      onAccepted: (m) => onAccepted(m.text),
      onMessage: (m) => { turns.push(m.text); return new Promise(() => {}); },
      onInteraction: () => {},
    });
    const res: any = { status: () => res, send: () => res, json: () => res };
    const say = async (text: string, ts: string) => {
      const body = { type: 'event_callback', authorizations: [{ is_bot: true, user_id: 'UB' }], event: { type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', text, ts, thread_ts: '1.0' } };
      const rawBody = Buffer.from(JSON.stringify(body)), at = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac('sha256', 'test').update(`v0:${at}:${rawBody}`).digest('hex')}`;
      await routes.get('/api/slack/events')!({ headers: { 'x-slack-request-timestamp': at, 'x-slack-signature': signature }, body, rawBody }, res);
      await new Promise((r) => setTimeout(r, 10));
    };
    return { say, turns };
  }

  test('told of every message that will be answered, once, also while it waits behind another', async () => {
    const accepted: string[] = [], { say, turns } = ingress((t) => accepted.push(t));
    await say('one', '1.1');
    await say('two', '1.2');
    await say('two', '1.2'); // Slack sends it again
    await say('not for us', '1.3');
    expect(accepted).toEqual(['one', 'two']);
    expect(turns).toEqual(['one']);
  });

  test('a host that cannot write it down still answers', async () => {
    const { say, turns } = ingress(() => { throw new Error('disk full'); });
    await say('one', '1.1');
    expect(turns).toEqual(['one']);
  });
});

import { describe, expect, test } from 'bun:test';
import { isUserMessageEvent } from './ingress.ts';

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

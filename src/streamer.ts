/**
 * SlackStreamer — progressive message streaming via chat.startStream/appendStream/stopStream.
 * Falls back to chat.postMessage for flat messages (no thread_ts) or user-token sessions.
 * Note: startStream only works with bot tokens — user tokens get not_allowed_token_type.
 */
import { slackApi, requireToken, optionalUserToken } from './slack-api.ts';
import { boxedReply, plainReply, sendReply, type SlackReply } from './reply.ts';

let cachedAuthInfo: { teamId: string; botUserId: string } | null = null;

async function getAuthInfo(token: string): Promise<{ teamId: string; botUserId: string }> {
  if (cachedAuthInfo) return cachedAuthInfo;
  const res = await slackApi<{ team_id?: string; user_id?: string }>(token, 'auth.test', {});
  if (!res.ok) throw new Error(`auth.test failed: ${(res as any).error}`);
  cachedAuthInfo = { teamId: (res as any).team_id, botUserId: (res as any).user_id };
  return cachedAuthInfo;
}

export interface SlackStreamerOptions {
  channel: string;
  threadTs?: string;
  recipientUserId?: string;
  useUserToken?: boolean;
  transform?: (text: string) => string;
  finalTransform?: (text: string) => Promise<string>;
  flushInterval?: number;
  flushThreshold?: number;
  /** Show a transient inline marker for each tool the agent calls, streamed in-band. Default on. */
  toolMarkers?: boolean;
  /** Finish with the answer visible and details/working notes in closed boxes (see reply.ts). Default off. */
  boxes?: boolean;
  /** false = post once at the end, for a turn that is already over. Default: live inside a thread. */
  live?: boolean;
}

export class SlackStreamer {
  private channel: string;
  private threadTs?: string;
  private recipientUserId?: string;
  private botToken: string;
  private postToken: string;
  private transform: (t: string) => string;
  private finalTransform?: (t: string) => Promise<string>;
  private flushInterval: number;
  private flushThreshold: number;

  private buffer = '';
  /** The turn's text, split at each tool call. */
  private pieces: string[] = [''];
  private tools: string[] = [];
  /** Host lines that are not the agent's words (step limit, error). */
  private notices = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private aborted = false;
  private startPromise: Promise<void> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private afterTool = false;
  private toolMarkers: boolean;
  private boxes: boolean;

  public ts: string | null = null;
  public readonly flat: boolean;

  constructor(options: SlackStreamerOptions) {
    this.channel = options.channel;
    this.threadTs = options.threadTs;
    this.recipientUserId = options.recipientUserId;
    this.botToken = requireToken();
    this.postToken = options.useUserToken
      ? (optionalUserToken() ?? this.botToken)
      : this.botToken;
    this.transform = options.transform ?? ((t) => t);
    this.finalTransform = options.finalTransform;
    this.flushInterval = options.flushInterval ?? 300;
    this.flushThreshold = options.flushThreshold ?? 30;
    this.toolMarkers = options.toolMarkers ?? true;
    this.boxes = options.boxes ?? false;
    this.flat = !options.threadTs || options.live === false;
  }

  feed(ev: { type: string; text?: string; tool?: string }): void {
    if (this.aborted) return;

    if (ev.type === 'text_delta' && ev.text) {
      if (this.afterTool) {
        this.buffer += '\n';
        this.afterTool = false;
      }
      this.pieces[this.pieces.length - 1] += ev.text;
      this._stream(ev.text);
    } else if (ev.type === 'notice' && ev.text) {
      this.notices += ev.text;
      this._stream(ev.text);
    } else if (ev.type === 'tool_use' && ev.tool) {
      this.afterTool = true;
      this.pieces.push('');
      this.tools.push(ev.tool);
      if (this.flat) return;
      this._enqueueFlush();
      this._enqueueToolUpdate(ev.tool);
    }
  }

  async finish(): Promise<string | null> {
    if (this.aborted) return null;
    this._clearTimer();

    const turn = { pieces: this.pieces, tools: this.tools, notices: this.notices };
    const render = async (md: string) => this.transform(this.finalTransform ? await this.finalTransform(md) : md);
    const reply: SlackReply = this.boxes ? await boxedReply(turn, render) : { text: await render(plainReply(turn)) };

    if (!reply.text.trim()) return null;

    if (this.flat) return this._post(reply);

    if (this.startPromise) await this.startPromise;

    if (!this.ts) return this._post(reply);

    // Flush remaining buffer and wait for all sends to complete
    this._flushRemaining();
    await this.flushChain;

    // Stop the stream first (without markdown_text — it appends, not replaces)
    const stopRes = await slackApi<{ ok: boolean }>(this.botToken, 'chat.stopStream', {
      channel: this.channel,
      ts: this.ts,
    });
    if (!stopRes.ok) {
      console.error('[slack-streamer] stopStream failed:', (stopRes as any).error);
    }

    // Then replace the message with the finished reply. If that fails, the streamed text stays: nothing is lost.
    await sendReply(this.postToken, { channel: this.channel, ts: this.ts }, reply);
    return this.ts;
  }

  abort(): void {
    this.aborted = true;
    this._clearTimer();
    if (this.started && this.ts) {
      slackApi(this.botToken, 'chat.stopStream', {
        channel: this.channel,
        ts: this.ts,
        markdown_text: '⚠️ Aborted',
      }).catch((err) => console.error('[slack-streamer] abort stopStream failed:', err));
    }
  }

  // ── Private ──────────────────────────────────────────────────────────────

  /** Show text live. The final message is built separately, in finish(). */
  private _stream(text: string): void {
    this.buffer += text;
    if (this.flat) return;
    if (!this.started) {
      this.started = true;
      this.startPromise = this._start();
    }
    if (this.buffer.length >= this.flushThreshold) this._enqueueFlush();
    else this._scheduleTimer();
  }

  private async _start(): Promise<void> {
    const auth = await getAuthInfo(this.botToken);
    const res = await slackApi<{ ts?: string }>(this.botToken, 'chat.startStream', {
      channel: this.channel,
      thread_ts: this.threadTs,
      recipient_team_id: auth.teamId,
      recipient_user_id: this.recipientUserId ?? auth.botUserId,
    });
    if (!res.ok) {
      console.error('[slack-streamer] startStream failed:', (res as any).error);
      return;
    }
    this.ts = (res as any).ts ?? null;
  }

  /** Snapshot the buffer now, enqueue the actual HTTP send onto the chain.
   *  Chunks are sent as raw text — transform runs only on the final stopStream. */
  private _enqueueFlush(): void {
    this._clearTimer();
    if (!this.buffer) return;
    const snapshot = this.buffer;
    this.buffer = '';
    this.flushChain = this.flushChain
      .then(() => this._sendChunk(snapshot))
      .catch((err) => console.error('[slack-streamer] flush error:', err));
  }

  private _enqueueToolUpdate(tool: string): void {
    this.flushChain = this.flushChain
      .then(() => this._doToolUpdate(tool))
      .catch((err) => console.error('[slack-streamer] tool update error:', err));
  }

  private _scheduleTimer(): void {
    this._clearTimer();
    this.timer = setTimeout(() => this._enqueueFlush(), this.flushInterval);
  }

  private async _sendChunk(chunk: string): Promise<void> {
    if (!chunk || this.aborted) return;
    if (this.startPromise) await this.startPromise;
    if (!this.ts) return;

    const res = await slackApi(this.botToken, 'chat.appendStream', {
      channel: this.channel,
      ts: this.ts,
      markdown_text: chunk,
    });
    if (!res.ok) console.error('[slack-streamer] appendStream failed:', (res as any).error);
  }

  private _flushRemaining(): void {
    if (!this.buffer) return;
    const snapshot = this.buffer;
    this.buffer = '';
    this.flushChain = this.flushChain
      .then(() => this._sendChunk(snapshot))
      .catch((err) => console.error('[slack-streamer] flush error:', err));
  }

  private async _doToolUpdate(tool: string): Promise<void> {
    if (this.startPromise) await this.startPromise;
    if (!this.ts || this.aborted || !this.toolMarkers) return;

    // Tool progress is streamed IN-BAND as a `markdown_text` append — the SAME stream mode as the
    // text chunks. Do NOT use `task_update`/`plan_update` structured chunks here: Slack treats a stream
    // as single-mode, so a chunk append after markdown_text is rejected with `streaming_mode_mismatch`,
    // which drops the message out of streaming state and breaks every later append. The marker is
    // transient — `finish()` replaces the whole message with the clean transformed text via chat.update.
    const title = tool.length > 200 ? tool.slice(0, 200) + '…' : tool;
    const res = await slackApi(this.botToken, 'chat.appendStream', {
      channel: this.channel,
      ts: this.ts,
      markdown_text: `\n\n_🔧 ${title}_\n\n`,
    });
    if (!res.ok) console.error('[slack-streamer] tool marker failed:', (res as any).error);
  }

  private async _post(reply: SlackReply): Promise<string | null> {
    return (this.ts = await sendReply(this.postToken, { channel: this.channel, threadTs: this.threadTs }, reply));
  }

  private _clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

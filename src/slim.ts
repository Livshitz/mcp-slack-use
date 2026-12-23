/** Trim Slack API payloads so defaults stay small in the model context. */

export function slimChannels(data: {
  ok: boolean;
  channels?: Record<string, unknown>[];
  response_metadata?: unknown;
}) {
  return {
    ok: data.ok,
    channels: (data.channels ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      is_private: !!c.is_private,
      is_member: c.is_member,
      num_members: c.num_members,
    })),
    response_metadata: data.response_metadata,
  };
}

/** What a message says, closed boxes included. Its `text` is clipped by Slack's size limit when it has boxes. */
export function messageText(m: { text?: unknown; blocks?: unknown }): string {
  const blocks = Array.isArray(m.blocks) ? (m.blocks as any[]) : [];
  if (!blocks.some((b) => b?.type === 'container')) return (m.text as string) ?? '';
  return blocks.flatMap((b) => b.type === 'container'
    ? [`*${b.title?.text ?? ''}*`, ...(b.child_blocks ?? []).map((c: any) => c.text?.text)]
    : [b.text?.text]).filter(Boolean).join('\n\n');
}

export function slimHistory(data: {
  ok: boolean;
  messages?: Record<string, unknown>[];
  has_more?: boolean;
  response_metadata?: unknown;
}) {
  return {
    ok: data.ok,
    messages: (data.messages ?? []).map((m) => ({
      ts: m.ts,
      user: m.user,
      text: messageText(m),
      subtype: m.subtype,
      thread_ts: m.thread_ts,
      type: m.type,
      ...(Array.isArray(m.reactions) && m.reactions.length ? { reactions: m.reactions } : {}),
    })),
    has_more: data.has_more,
    response_metadata: data.response_metadata,
  };
}

export function slimUsers(members: Record<string, unknown>[]) {
  return members.map((u) => {
    const profile = (u.profile ?? {}) as Record<string, unknown>;
    return {
      id: u.id,
      name: u.name,
      real_name: u.real_name || profile.real_name,
      display_name: profile.display_name || undefined,
      email: profile.email || undefined,
      is_bot: !!u.is_bot,
      deleted: !!u.deleted,
    };
  }).filter((u) => !u.is_bot && !u.deleted);
}

export function slimSearch(data: {
  ok: boolean;
  messages?: { matches?: Record<string, unknown>[]; pagination?: unknown };
}) {
  const matches = data.messages?.matches ?? [];
  return {
    ok: data.ok,
    messages: {
      matches: matches.map((m) => ({
        channel: m.channel,
        ts: m.ts,
        text: m.text,
        user: m.user,
        permalink: m.permalink,
        ...(Array.isArray(m.reactions) && m.reactions.length ? { reactions: m.reactions } : {}),
      })),
      pagination: data.messages?.pagination,
    },
  };
}

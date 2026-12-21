import { NextResponse } from 'next/server';
import { supabaseServer } from '@/lib/supabase/server';
import { clientIp, rateLimit } from '@/lib/ratelimit';
import { isRoomKey, normalizeKey } from '@/lib/keys';

/** Refusals pl_join_session returns as { error }, with the status each one gets. */
const JOIN_ERRORS: Record<string, number> = {
  invalid_key: 403,
  seat_taken: 403,
  session_completed: 403,
  session_expired: 403,
  not_invited: 403,
  too_many_attempts: 429,
};

type JoinResult = { session_id: string; role: 'interviewer' | 'candidate' } | { error: string };

/** Join a room by connect key. The role is decided inside pl_join_session (SECURITY
 *  DEFINER); the client never sends one, and a key alone only yields the candidate seat.
 *  `asInterviewer` can only make the join refuse (not_invited), never raise a role. */
export async function POST(req: Request) {
  // Outer layer. pl_join_session also counts wrong keys per user.
  if (!(await rateLimit(`join:${clientIp(req)}`, 10, 60_000))) {
    return NextResponse.json({ error: 'Too many attempts. Wait a minute and try again.' }, { status: 429 });
  }

  let body: { key?: string; name?: string; asInterviewer?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (typeof body?.asInterviewer !== 'boolean') {
    return NextResponse.json(
      { error: 'Refresh this page and try again.', code: 'invalid_join_intent' },
      { status: 400 },
    );
  }
  const key = normalizeKey(body.key ?? '');
  if (!isRoomKey(key)) return NextResponse.json({ error: 'invalid_key' }, { status: 400 });

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'not_authenticated' }, { status: 401 });

  const { data, error } = await supabase.rpc('pl_join_session', {
    p_key: key,
    p_display_name: (body.name ?? '').slice(0, 80) || null,
    p_as_interviewer: body.asInterviewer,
  });
  const result = data as JoinResult | null;
  if (error || !result) {
    console.error('Join failed:', { error });
    return NextResponse.json({ error: 'join_failed' }, { status: 500 });
  }

  if ('error' in result) {
    const status = Object.hasOwn(JOIN_ERRORS, result.error) ? JOIN_ERRORS[result.error] : null;
    if (status === null) console.error('Unknown join refusal:', { code: result.error });
    return NextResponse.json({ error: status === null ? 'join_failed' : result.error }, { status: status ?? 403 });
  }

  return NextResponse.json({ sessionId: result.session_id, role: result.role });
}

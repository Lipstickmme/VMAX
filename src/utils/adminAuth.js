'use strict';

/**
 * Confirms a request carries the session of someone on the `admins` table.
 *
 * The dashboard otherwise reads and writes Supabase directly, where row level
 * security decides what each signed-in user may touch. Sending mail cannot work
 * that way: it needs the Resend key, which only the server holds. This route is
 * therefore the one place that has to re-establish server side what those
 * policies would have enforced. Without it the endpoint would let anyone on the
 * internet send mail as the company.
 */

const config = require('./config');
const { getSupabase } = require('./supabase');

function bearerToken(headers) {
  const raw = (headers && (headers.authorization || headers.Authorization)) || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return match ? match[1].trim() : '';
}

/**
 * @returns {Promise<{ok: true, user: object}|{ok: false, status: number, reason: string}>}
 */
async function requireAdmin(req) {
  const token = bearerToken(req.headers);
  if (!token) return { ok: false, status: 401, reason: 'missing_token' };

  const url = config.supabaseUrl();
  const anonKey = config.supabaseAnonKey();
  const supabase = getSupabase();
  if (!url || !anonKey || !supabase) {
    // Which value is absent, by the name the server would accept for it. The
    // three have different fixes, and a caller told only "not configured" has
    // to guess between them -- or, worse, concludes their own sign-in is at
    // fault, because this is the same answer as being refused.
    const missing = [];
    if (!url) missing.push('supabaseUrl');
    if (!anonKey) missing.push('supabaseAnonKey');
    if (!supabase) missing.push('supabaseServiceRoleKey');
    return { ok: false, status: 503, reason: 'supabase_not_configured', missing };
  }

  // Supabase itself validates the signature and expiry; re-implementing that
  // here would be a second thing to keep correct as keys rotate.
  let user;
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return { ok: false, status: 401, reason: 'invalid_token' };
    user = await res.json();
  } catch (err) {
    console.warn('[vmax] admin auth unreachable:', err.message);
    return { ok: false, status: 503, reason: 'auth_unreachable' };
  }

  // Anonymous sessions are real sessions: the chat widget signs visitors in
  // with one, so a visitor holds a valid token and must not pass as staff.
  if (!user || !user.id || user.is_anonymous) {
    return { ok: false, status: 401, reason: 'invalid_token' };
  }

  const rows = await supabase.select(
    'admins',
    `select=user_id&user_id=eq.${encodeURIComponent(user.id)}&limit=1`
  );
  if (!Array.isArray(rows) || !rows.length) {
    return { ok: false, status: 403, reason: 'not_an_admin' };
  }

  return { ok: true, user };
}

/**
 * Why a caller was refused, in words, for the caller to read.
 *
 * Every refusal used to come back as "sign in as an admin", which is true of
 * exactly two of these. A signed-in admin whose deployment is missing a key
 * was being told to sign in again, which cannot work and sends them looking in
 * the wrong place entirely.
 */
function explainRefusal(auth, activity) {
  const what = activity || 'use this';
  switch (auth.reason) {
    case 'missing_token':
      return `No session reached the server. Sign in at /admin, then ${what} again.`;
    case 'invalid_token':
      return `Your session has expired. Sign out and back in at /admin, then ${what} again.`;
    case 'not_an_admin':
      return 'That account is not on the admin list. Add it by running supabase/grant-admin.sql '
        + 'with its email address in the Supabase SQL Editor.';
    case 'auth_unreachable':
      return 'The server could not reach Supabase to check your session. This is usually brief: try again in a moment.';
    case 'supabase_not_configured': {
      const missing = Array.isArray(auth.missing) && auth.missing.length ? auth.missing : ['supabaseServiceRoleKey'];
      const names = missing
        .map((value) => {
          const accepts = config.ACCEPTED_NAMES[value] || [];
          return accepts.length ? `${value} (set any of: ${accepts.join(', ')})` : value;
        })
        .join('; ');
      return 'This is not your sign-in: the server itself is missing ' + names
        + '. Set it in the deployment\'s environment variables and redeploy. /api/health lists '
        + 'everything the server can currently see.';
    }
    default:
      return `Refused: ${auth.reason}.`;
  }
}

module.exports = { requireAdmin, explainRefusal };

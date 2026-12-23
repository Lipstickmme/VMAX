'use strict';

/**
 * One place that resolves configuration from the environment.
 *
 * Several names are accepted for the same value because different Supabase
 * integrations inject different ones: Vercel's uses SUPABASE_URL /
 * SUPABASE_ANON_KEY / SUPABASE_SECRET_KEY, while projects set up for a Vite or
 * Next front end carry VITE_ and NEXT_PUBLIC_ prefixes.
 *
 * The anon key is public by design: row level security is what protects the
 * data, not the secrecy of that key. The service-role key is the opposite and
 * must never leave the server.
 */

const pick = (...names) => {
  for (const n of names) {
    const v = process.env[n];
    if (v && String(v).trim()) return String(v).trim();
  }
  return '';
};

/** Which of these names actually supplied the value, or '' if none did. */
const whichName = (...names) => {
  for (const n of names) {
    const v = process.env[n];
    if (v && String(v).trim()) return n;
  }
  return '';
};

const supabaseUrl = () =>
  pick('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'VITE_SUPABASE_URL');

/**
 * The browser key, under every name Supabase and its integrations have used
 * for it. Projects created under the older scheme call it the anon key;
 * projects created under the newer API keys scheme call it the publishable
 * key, and the Vercel integration injects SUPABASE_PUBLISHABLE_KEY for those.
 * Missing that name is why a correctly configured deployment can still tell
 * you the backend is not connected.
 */
const supabaseAnonKey = () =>
  pick(
    'SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
    'SUPABASE_PUBLISHABLE_KEY',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
    'VITE_SUPABASE_PUBLISHABLE_KEY'
  );

/**
 * The secret key. `sb_secret_...` under the newer API keys scheme, service_role
 * under the older, and named differently again by each integration that injects
 * it. Reading only one of those names is how a deployment that looks correctly
 * configured still writes its enquiries to a file nobody reads.
 */
const SERVICE_KEY_NAMES = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_KEY',
  'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY',
  'VITE_SUPABASE_SERVICE_ROLE_KEY',
];
const supabaseServiceKey = () => pick(...SERVICE_KEY_NAMES);

const resendApiKey = () => pick('RESEND_API_KEY');
const resendWebhookSecret = () => pick('RESEND_WEBHOOK_SECRET');

const formTo = () => pick('FORM_TO', 'CONTACT_NOTIFY_EMAIL');
const formFrom = () => pick('FORM_FROM', 'NOTIFY_FROM') || 'VMAX Website <onboarding@resend.dev>';
const mailboxAddress = () => pick('MAILBOX_ADDRESS');
const forwardTo = () => pick('FORWARD_TO');

/**
 * The name a recipient sees beside the address. Without one, mail clients fall
 * back to the local part, so a reply from contact@ shows up as "contact".
 */
const companyName = () => pick('COMPANY_NAME', 'STUDIO_NAME') || 'VMAX Machine Ltd';

/**
 * Where this deployment answers, as an absolute origin.
 *
 * Needed because a logo only reaches a mail client as an absolute URL: a
 * quotation sent with `/assets/brand/vmaxlogo.png` in it shows a broken image
 * in every inbox. Vercel injects its own hostname without a scheme, so one is
 * put back. With none of these set the quotation prints its typeset wordmark
 * instead, which needs no hosting at all.
 */
const siteUrl = () => {
  const explicit = pick('SITE_URL', 'PUBLIC_SITE_URL', 'NEXT_PUBLIC_SITE_URL', 'VITE_SITE_URL');
  const host = explicit || pick('VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL');
  if (!host) return '';
  const withScheme = /^https?:\/\//i.test(host) ? host : `https://${host}`;
  return withScheme.replace(/\/+$/, '');
};

/** Bare address out of "Name <a@b.c>". */
function parseAddress(value) {
  const raw = String(value || '').trim();
  const angled = /<([^>]+)>/.exec(raw);
  const email = (angled ? angled[1] : raw).trim().toLowerCase();
  const name = angled ? raw.slice(0, angled.index).trim().replace(/^"|"$/g, '') : '';
  return { name, email };
}

/**
 * Every address this site sends or receives as. Forwarding to one of these
 * would loop mail back into the inbound webhook.
 */
function ownAddresses() {
  return new Set(
    [mailboxAddress(), formFrom(), formTo()]
      .map((v) => parseAddress(v).email)
      .filter(Boolean)
  );
}

/** True when FORWARD_TO points at one of our own addresses. */
function forwardWouldLoop() {
  const target = parseAddress(forwardTo()).email;
  return Boolean(target) && ownAddresses().has(target);
}

const ACCEPTED_NAMES = {
  supabaseUrl: ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'VITE_SUPABASE_URL'],
  supabaseAnonKey: [
    'SUPABASE_ANON_KEY',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'VITE_SUPABASE_ANON_KEY',
    'SUPABASE_PUBLISHABLE_KEY',
    'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
    'VITE_SUPABASE_PUBLISHABLE_KEY',
  ],
  // The same list the getter reads, so what health advertises and what the
  // server actually accepts cannot drift apart.
  supabaseServiceRoleKey: SERVICE_KEY_NAMES,
};

module.exports = {
  ACCEPTED_NAMES,
  pick,
  whichName,
  supabaseUrl,
  supabaseAnonKey,
  supabaseServiceKey,
  resendApiKey,
  resendWebhookSecret,
  formTo,
  formFrom,
  mailboxAddress,
  forwardTo,
  companyName,
  siteUrl,
  // Kept as an alias so an existing deployment that still sets STUDIO_NAME
  // and any caller reading `studioName` keeps working unchanged.
  studioName: companyName,
  parseAddress,
  ownAddresses,
  forwardWouldLoop,
};

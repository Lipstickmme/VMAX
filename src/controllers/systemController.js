'use strict';

/**
 * Runtime configuration and diagnostics.
 *
 * The browser is handed its Supabase URL and anon key per request rather than
 * having them baked in at build time. Nothing needs rebuilding when they
 * change, and no secret needs a public prefix to reach the client.
 */

const config = require('../utils/config');
const { getSupabase } = require('../utils/supabase');

/**
 * `GET /api/health?probe=1` asks Postgres for one row of every column the
 * server actually reads or writes. It costs one cheap query per table and
 * catches the failure that is otherwise invisible until a visitor tries to use
 * the site: tables created from an older copy of the migration, so a column the
 * code needs is missing and every insert is rejected.
 */
const PROBES = [
  { table: 'enquiries', columns: 'id,created_at,name,email,company,service,message,ip,status' },
  { table: 'site_settings', columns: 'id,updated_at,address,email,phone,hours', optional: true },
  { table: 'applications', columns: 'id,created_at,name,email,phone,role_id,role_title,portfolio,experience,message,ip,status' },
  { table: 'chat_sessions', columns: 'id,created_at,visitor_id,last_message_at,status,handled_by_agent' },
  { table: 'chat_messages', columns: 'id,created_at,session_id,sender,body' },
  { table: 'admins', columns: 'user_id,email' },
  // From 0002_email.sql. A site not receiving mail never needs these, but once
  // MAILBOX_ADDRESS is set they carry the admin inbox, so their absence is a
  // fault rather than a choice: filing is best effort, so the webhook still
  // answers 200 and Resend still reports success while nothing reaches /admin.
  {
    table: 'email_threads',
    columns: 'id,participant_email,subject,last_message_at,status',
    migration: '0002_email.sql',
    neededWhen: () => Boolean(config.mailboxAddress()),
  },
  {
    table: 'email_messages',
    columns: 'id,thread_id,direction,from_email,to_email,message_id',
    migration: '0002_email.sql',
    neededWhen: () => Boolean(config.mailboxAddress()),
  },
  // From 0004_quotations.sql. Quoting is optional, so these are reported and
  // never counted as a fault: a desk that does not quote never creates them.
  {
    table: 'quotations',
    columns: 'id,created_at,quote_number,customer_name,customer_email,line_items,currency,total,status',
    migration: '0004_quotations.sql',
    optional: true,
    neededWhen: () => false,
  },
  {
    table: 'quote_settings',
    columns: 'id,legal_name,reg_number,vat_number,bank_details,default_terms,default_currency',
    migration: '0004_quotations.sql',
    optional: true,
    neededWhen: () => false,
  },
];

/**
 * Environment variables that look like they were meant for Supabase but are
 * not names this server reads: a misspelling, or a name from another stack.
 *
 * Deliberately fuzzy on the spelling of "supabase" itself, because a typo in
 * that word is the whole point: a variable named SUPBASE_SERVICE_ROLE_KEY
 * looks right in a dashboard list and is invisible to the server.
 */
const SUPABASE_ISH = /^(sup[a-z]*b[a-z]*se|next_public_sup|vite_sup)/i;
// Injected by Supabase's own integrations and deliberately unused here, so
// they are not mistakes and do not belong in the list.
const KNOWN_UNUSED = /^(postgres|supabase_jwt_secret$|supabase_db_)/i;

function strayNames() {
  const accepted = new Set(
    Object.values(config.ACCEPTED_NAMES).flat().map((n) => n.toUpperCase())
  );
  return Object.keys(process.env)
    .filter((name) => {
      const value = process.env[name];
      if (!SUPABASE_ISH.test(name) || KNOWN_UNUSED.test(name)) return false;
      if (accepted.has(name.toUpperCase())) {
        // An accepted name set to nothing at all is worth reporting too: the
        // dashboard shows the row, so it reads as configured.
        return !(value && String(value).trim());
      }
      return true;
    })
    .sort();
}

async function probeSchema() {
  const supabase = getSupabase();
  if (!supabase) return null;

  const results = {};
  const problems = [];
  for (const { table, columns, migration, neededWhen } of PROBES) {
    const needed = neededWhen ? neededWhen() : true;
    try {
      await supabase.select(table, `select=${columns}&limit=1`);
      results[table] = 'ok';
    } catch (err) {
      results[table] = needed ? err.message : `optional: ${err.message}`;
      if (needed) problems.push({ table, message: err.message, migration: migration || '0001_init.sql' });
    }
  }
  return { results, problems };
}

/** GET /api/public-config: what the browser needs to talk to Supabase. */
exports.publicConfig = (req, res) => {
  const url = config.supabaseUrl();
  const anonKey = config.supabaseAnonKey();

  // Short cache: this changes rarely, but a stale key should not outlive a
  // rotation for long.
  // Which of the two is absent, and the names this server would have accepted
  // for it. Names only, never values, so the page can say what is wrong
  // instead of a bare "not connected" that leaves you guessing.
  const missing = [];
  if (!url) missing.push({ value: 'supabaseUrl', accepts: config.ACCEPTED_NAMES.supabaseUrl });
  if (!anonKey) missing.push({ value: 'supabaseAnonKey', accepts: config.ACCEPTED_NAMES.supabaseAnonKey });

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({
    supabaseUrl: url,
    supabaseAnonKey: anonKey,
    // The widget degrades to the server-side chat when this is false.
    chatEnabled: Boolean(url && anonKey),
    missing,
  });
};

/**
 * GET /api/health: which variables the running server can actually see.
 * Values are never returned, only whether they are set, plus warnings for
 * combinations that are configured but wrong.
 */
exports.health = async (req, res) => {
  const url = config.supabaseUrl();
  const anon = config.supabaseAnonKey();
  const service = config.supabaseServiceKey();
  const resend = config.resendApiKey();
  const webhook = config.resendWebhookSecret();
  const to = config.formTo();
  const mailbox = config.mailboxAddress();
  const forward = config.forwardTo();

  const warnings = [];

  if (url && !service) {
    warnings.push(
      'SUPABASE_URL is set but no service-role key is, so the server cannot write to the database itself. '
      + 'Enquiries and applications are covered: the page files those with the browser key, which is what supabase/migrations/0003_public_forms.sql grants. '
      + 'Not covered: the server-side chat fallback used when anonymous sign-ins are off, inbound mail, and the two things the desk sends through the server rather than writing itself -- replying to mail, and previewing or sending a quotation, which refuse with a 503 until this is set. '
      + `Set one of: ${config.ACCEPTED_NAMES.supabaseServiceRoleKey.join(', ')}.`
    );
  }
  if (url && service && !anon) {
    warnings.push(
      `No browser key is set, so /admin reports the backend as not connected and the chat widget falls back to the server-side responder. Set one of: ${config.ACCEPTED_NAMES.supabaseAnonKey.join(', ')}.`
    );
  }
  if (!url && (anon || service)) {
    warnings.push(
      `A Supabase key is set but no project URL. Set one of: ${config.ACCEPTED_NAMES.supabaseUrl.join(', ')}.`
    );
  }
  if (resend && !to) {
    warnings.push('RESEND_API_KEY is set but FORM_TO is not, so notifications have nowhere to go.');
  }
  if (to && !resend) {
    warnings.push('FORM_TO is set but RESEND_API_KEY is not, so no email is sent.');
  }
  if (mailbox && !webhook) {
    warnings.push(
      'MAILBOX_ADDRESS is set but RESEND_WEBHOOK_SECRET is not. The inbound endpoint refuses every request rather than trusting unsigned posts.'
    );
  }
  if (config.forwardWouldLoop()) {
    warnings.push(
      "FORWARD_TO is one of this site's own addresses. Forwarding would loop mail back into the inbound webhook until the sending quota is gone. Set it to a mailbox on another domain, or leave it unset."
    );
  }

  // Opt-in: the plain health check stays a pure environment read.
  let schema;
  // A near-miss is worth saying out loud: the dashboard shows the row, so the
  // variable reads as set, and the server reads as ignoring it.
  const strays = strayNames();
  if (strays.length) {
    warnings.push(
      `These environment variables are set but not read by this server: ${strays.join(', ')}. `
      + 'Either the name is misspelled, or it is set to an empty value. Compare it against the '
      + 'names under config in this response, which show the variable each value was actually '
      + 'read from.'
    );
  }

  if (req.query.probe) {
    const probed = await probeSchema();
    schema = probed ? probed.results : null;
    (probed ? probed.problems : []).forEach(({ table, message, migration }) => {
      warnings.push(
        `Table ${table} did not answer as expected: ${message}. Run supabase/migrations/${migration} in the Supabase SQL Editor.`
      );
    });
  }

  res.json({
    status: warnings.length ? 'degraded' : 'ok',
    service: 'vmax-machine-ltd',
    time: new Date().toISOString(),
    config: {
      supabaseUrl: Boolean(url),
      supabaseAnonKey: Boolean(anon),
      supabaseServiceRoleKey: Boolean(service),
      resendApiKey: Boolean(resend),
      resendWebhookSecret: Boolean(webhook),
      formTo: Boolean(to),
      // Whether FORM_FROM was actually set, not whether the getter returned
      // something: it falls back to a shared Resend sandbox address, so this
      // read true on every deployment ever made, including ones that could not
      // send at all. `formFromEffective` is what mail would actually go out as.
      formFrom: Boolean(config.pick('FORM_FROM', 'NOTIFY_FROM')),
      formFromEffective: config.formFrom(),
      mailboxAddress: Boolean(mailbox),
      forwardTo: Boolean(forward),
    },
    // Which environment variable actually supplied each value, and any name
    // that looks like it was meant to, but is not one this server reads.
    // Names only, never values. This exists because "I set it and it still
    // says false" has exactly three causes -- a misspelled name, an empty
    // value, and a deployment that predates the change -- and from the
    // outside they are indistinguishable. The first two are answered here.
    env: {
      supabaseUrl: config.whichName(...config.ACCEPTED_NAMES.supabaseUrl) || null,
      supabaseAnonKey: config.whichName(...config.ACCEPTED_NAMES.supabaseAnonKey) || null,
      supabaseServiceRoleKey: config.whichName(...config.ACCEPTED_NAMES.supabaseServiceRoleKey) || null,
      unrecognised: strayNames(),
    },
    storage: url && service ? 'supabase' : 'filesystem',
    schema: req.query.probe ? schema || 'supabase not configured' : undefined,
    warnings,
  });
};

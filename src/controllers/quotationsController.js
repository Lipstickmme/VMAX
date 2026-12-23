'use strict';

/**
 * Quotations: composed at the desk, sent on company letterhead.
 *
 * Like replying to mail, sending needs the Resend key, so it cannot be a direct
 * table write from the browser and this route re-establishes server side what
 * row level security would otherwise have enforced. It also means the money is
 * worked out in one place: the desk posts line items, never totals, and what is
 * stored is what was rendered.
 */

const config = require('../utils/config');
const notify = require('../utils/notify');
const quotation = require('../site/quotation');
const images = require('../site/images');
const siteSettings = require('../utils/siteSettings');
const { requireAdmin, explainRefusal } = require('../utils/adminAuth');
const { getSupabase } = require('../utils/supabase');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITEMS = 40;
const MAX_TEXT = 8000;

const SETTINGS_TABLE = 'quote_settings';
const TABLE = 'quotations';

function trim(value, limit) {
  const text = String(value == null ? '' : value).trim();
  return limit ? text.slice(0, limit) : text;
}

/** The From header, with a display name so it reads as the company. */
function senderIdentity() {
  const configured = config.mailboxAddress() || config.formFrom();
  const { name, email } = config.parseAddress(configured);
  if (!email) return configured;
  return name ? configured : `${config.companyName()} <${email}>`;
}

/**
 * The letterhead: stored details, the site's public contact details, and the
 * logo resolved to an absolute URL so it survives the trip to an inbox.
 */
async function letterhead(supabase) {
  let stored = {};
  if (supabase) {
    try {
      const rows = await supabase.select(SETTINGS_TABLE, 'select=*&id=eq.default&limit=1');
      if (Array.isArray(rows) && rows.length) stored = rows[0] || {};
    } catch (err) {
      // The table arrives with 0004_quotations.sql. Without it a quotation
      // still renders; it just carries no bank details or registration number.
      stored = {};
    }
  }

  const site = await siteSettings.read();
  const base = config.siteUrl();
  const logo = images.logoDark && images.logoDark.src;

  return Object.assign({}, stored, {
    companyName: config.companyName(),
    site,
    website: stored.website || (base ? base.replace(/^https?:\/\//, '') : ''),
    logoUrl: base && logo ? `${base}${logo}` : '',
  });
}

/**
 * A quotation out of a request body, with the money recomputed from the lines.
 *
 * Everything the browser sends is treated as a draft of the words; none of the
 * arithmetic is taken on trust.
 */
function fromBody(body) {
  const b = body || {};
  const items = Array.isArray(b.lineItems || b.line_items) ? (b.lineItems || b.line_items) : [];
  const computed = quotation.totals(items.slice(0, MAX_ITEMS), b.taxRate != null ? b.taxRate : b.tax_rate);

  const validity = Number(b.validityDays != null ? b.validityDays : b.validity_days);

  return {
    quote: {
      customer_name: trim(b.customerName || b.customer_name, 200),
      customer_email: trim(b.customerEmail || b.customer_email, 200).toLowerCase(),
      customer_company: trim(b.customerCompany || b.customer_company, 200) || null,
      customer_address: trim(b.customerAddress || b.customer_address, 500) || null,
      subject: trim(b.subject, 200) || 'Quotation',
      intro: trim(b.intro, MAX_TEXT) || null,
      line_items: computed.lines,
      currency: (trim(b.currency, 8) || 'GBP').toUpperCase(),
      tax_rate: computed.taxRate,
      subtotal: computed.subtotal,
      tax_amount: computed.taxAmount,
      total: computed.total,
      terms: trim(b.terms, MAX_TEXT) || null,
      notes: trim(b.notes, MAX_TEXT) || null,
      validity_days: Number.isFinite(validity) && validity > 0 ? Math.round(validity) : 30,
      enquiry_id: UUID.test(trim(b.enquiryId || b.enquiry_id)) ? trim(b.enquiryId || b.enquiry_id) : null,
      thread_id: UUID.test(trim(b.threadId || b.thread_id)) ? trim(b.threadId || b.thread_id) : null,
    },
    computed,
  };
}

/**
 * Why Resend refused, in the words it used.
 *
 * The generic "check your key and your domain" covers four different faults
 * with four different fixes, and Resend has already said which one it is.
 * Passing its sentence through turns a hunt through the dashboard into one
 * line that names the domain or the address at fault.
 */
function explainSendFailure(sent, from) {
  const detail = String(sent.detail || '').trim();
  const address = config.parseAddress(from).email || from;

  if (sent.error === 'no_api_key') {
    return 'This deployment has no RESEND_API_KEY, so nothing can leave it. Set one from resend.com, then redeploy.';
  }
  if (sent.status === 401 || sent.status === 403) {
    const base = detail ? `Resend says: "${detail}"` : 'Resend refused the request.';
    return `${base} The usual cause is that the sending address (${address}) is on a domain that is not `
      + 'verified in Resend. Until a domain is verified, Resend only delivers to the address the account '
      + 'was signed up with, so a quotation to a customer is refused. Verify the domain at '
      + 'resend.com/domains and set FORM_FROM to an address on it.';
  }
  if (sent.status === 422) {
    return (detail ? `Resend says: "${detail}"` : 'Resend rejected the message as invalid.')
      + ` The sending address is ${address}; check FORM_FROM is a real address, optionally as `
      + '"Name <address>".';
  }
  if (sent.status === 429) {
    return 'Resend is rate limiting this account. The quotation is saved: send it again shortly.';
  }
  return detail ? `Resend says: "${detail}"` : `Resend refused it (${sent.error}).`;
}

/** What has to be true before anything is rendered or sent. */
function complain(quote, computed) {
  if (!quote.customer_name) return { error: 'no_customer', message: 'A quotation needs a customer name.' };
  if (!computed.lines.length) return { error: 'no_items', message: 'A quotation needs at least one line.' };
  if (computed.lines.some((l) => !l.description)) {
    return { error: 'empty_line', message: 'Every line needs a description.' };
  }
  return null;
}

async function admin(req, res, activity) {
  const auth = await requireAdmin(req);
  if (!auth.ok) {
    // The reason matters: a missing service-role key is the deployment's
    // problem, not the signed-in user's, and telling them to sign in again
    // sends them to the one place that cannot fix it.
    res.status(auth.status).json({
      error: auth.reason,
      missing: auth.missing,
      message: explainRefusal(auth, activity),
    });
    return null;
  }
  return auth;
}

/* --------------------------------------------------------------------- */

/**
 * POST /api/quotations/preview
 *
 * The document exactly as it would be sent, returned as HTML for the desk to
 * show in a frame and print. Nothing is stored and nothing is sent: this is the
 * read-before-you-send step, and it renders through the same function the mail
 * uses so the preview cannot drift from the thing itself.
 */
exports.preview = async (req, res, next) => {
  try {
    if (!(await admin(req, res, 'preview a quotation'))) return undefined;

    const { quote, computed } = fromBody(req.body);
    const problem = complain(quote, computed);
    if (problem) return res.status(422).json(problem);

    const head = await letterhead(getSupabase());
    const draft = Object.assign({}, quote, {
      quote_number: trim((req.body && (req.body.quoteNumber || req.body.quote_number)) || '', 40) || 'Draft',
      created_at: new Date().toISOString(),
    });

    return res.json({
      ok: true,
      html: quotation.document(draft, head),
      text: quotation.text(draft, head),
      totals: {
        subtotal: computed.subtotal,
        taxRate: computed.taxRate,
        taxAmount: computed.taxAmount,
        total: computed.total,
        currency: quote.currency,
      },
    });
  } catch (err) {
    return next(err);
  }
};

/**
 * POST /api/quotations/send
 *
 * Saves the quotation and mails it on letterhead. A `quotationId` re-sends an
 * existing one with whatever the desk has since edited; without one a new row
 * is created and takes the next quotation number.
 *
 * The row is written before the send so a quotation that fails to leave is
 * still on file, and `sent_at` is set only once Resend has accepted it, so
 * nothing ever shows as sent that did not go.
 */
exports.send = async (req, res, next) => {
  try {
    if (!(await admin(req, res, 'send a quotation'))) return undefined;

    const { quote, computed } = fromBody(req.body);
    const problem = complain(quote, computed);
    if (problem) return res.status(422).json(problem);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(quote.customer_email)) {
      return res.status(422).json({ error: 'no_email', message: 'A quotation needs a valid customer email address.' });
    }

    const supabase = getSupabase();
    if (!supabase) {
      return res.status(503).json({ error: 'no_storage', message: 'Supabase is not configured.' });
    }

    const existingId = trim((req.body && (req.body.quotationId || req.body.quotation_id)) || '');
    let row;
    try {
      if (existingId) {
        if (!UUID.test(existingId)) {
          return res.status(422).json({ error: 'invalid_quotation', message: 'quotationId must be a uuid.' });
        }
        const rows = await supabase.patchReturning(TABLE, `id=eq.${encodeURIComponent(existingId)}`, quote);
        if (!Array.isArray(rows) || !rows.length) {
          return res.status(404).json({ error: 'no_quotation', message: 'That quotation no longer exists.' });
        }
        row = rows[0];
      } else {
        const rows = await supabase.insertReturning(TABLE, quote);
        row = Array.isArray(rows) ? rows[0] : null;
        if (!row) throw new Error('no row returned');
      }
    } catch (err) {
      return res.status(503).json({
        error: 'no_table',
        reason: err.message,
        message: 'Could not save the quotation. Run supabase/migrations/0004_quotations.sql in the Supabase SQL Editor.',
      });
    }

    const head = await letterhead(supabase);
    // Dated now, not when the draft was started: the validity runs from the day
    // the customer is actually given the prices.
    const dated = Object.assign({}, row, { sent_at: new Date().toISOString() });
    const html = quotation.render(dated, head);
    const text = quotation.text(dated, head);
    const from = senderIdentity();
    const subject = `${row.subject || 'Quotation'} · ${row.quote_number}`;

    // Threading, when the quotation answers a conversation already in the Email
    // tab, so it lands in that thread rather than beside it.
    let inReplyTo = null;
    if (row.thread_id) {
      try {
        const previous = await supabase.select(
          'email_messages',
          `select=message_id&thread_id=eq.${encodeURIComponent(row.thread_id)}&direction=eq.inbound` +
            '&order=created_at.desc&limit=1'
        );
        if (Array.isArray(previous) && previous.length) inReplyTo = previous[0].message_id || null;
      } catch (err) {
        // No email tables, or no such thread: the quotation still sends.
      }
    }

    const sent = await notify.send({
      to: row.customer_email,
      from,
      subject,
      text,
      html,
      replyTo: config.parseAddress(from).email,
      headers: inReplyTo ? { 'In-Reply-To': inReplyTo, References: inReplyTo } : undefined,
    });

    if (!sent.ok) {
      return res.status(502).json({
        error: 'send_failed',
        reason: sent.error,
        detail: sent.detail || undefined,
        quotationId: row.id,
        quoteNumber: row.quote_number,
        message: `The quotation is saved as ${row.quote_number} but was not sent. ${explainSendFailure(sent, from)}`,
      });
    }

    const patch = {
      sent_at: dated.sent_at,
      sent_to: row.customer_email,
      message_id: sent.id || null,
      status: 'in_progress',
    };
    try {
      await supabase.patch(TABLE, `id=eq.${encodeURIComponent(row.id)}`, patch);
    } catch (err) {
      console.warn('[vmax] quotation sent but not marked sent:', err.message);
    }

    // Filed on the conversation too, so the thread reads as one exchange
    // rather than losing the quotation out of the middle of it.
    if (row.thread_id) {
      try {
        await supabase.insert('email_messages', {
          thread_id: row.thread_id,
          direction: 'outbound',
          from_email: config.parseAddress(from).email,
          from_name: config.parseAddress(from).name || null,
          to_email: row.customer_email,
          subject,
          body_text: text,
          body_html: html,
          message_id: sent.id || null,
          in_reply_to: inReplyTo,
        });
      } catch (err) {
        console.warn('[vmax] quotation not filed on thread:', err.message);
      }
    }

    return res.status(201).json({
      ok: true,
      quotationId: row.id,
      quoteNumber: row.quote_number,
      sentTo: row.customer_email,
      sentAt: patch.sent_at,
      messageId: sent.id || null,
      total: Number(row.total),
      currency: row.currency,
    });
  } catch (err) {
    return next(err);
  }
};

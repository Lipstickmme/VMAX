'use strict';

/**
 * The quotation document: company letterhead, priced lines, totals, terms.
 *
 * One renderer serves both the preview at the desk and the mail the customer
 * receives, so what was approved on screen is exactly what was sent. That rules
 * out a stylesheet: mail clients drop <style> blocks and rewrite class names,
 * so every rule here is an inline attribute on the element it styles, and the
 * layout is tables rather than grid or flex. It looks plain in a browser
 * because it has to survive Outlook.
 *
 * `document()` wraps the same markup in a printable A4 page for the desk, which
 * is how a quotation becomes a PDF: print, save as PDF. Nothing here depends on
 * a PDF library, so there is no binary to keep working in a serverless build.
 */

const config = require('../utils/config');

const INK = '#121212';
const MUTED = '#5f5f5c';
const HAIR = '#e4e1d8';
const YELLOW = '#ffc400';

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** Escaped, with newlines kept as line breaks. */
function escLines(value) {
  return esc(value).replace(/\r?\n/g, '<br />');
}

const SYMBOLS = { GBP: '£', USD: '$', EUR: '€', NGN: '₦', ZAR: 'R', AUD: '$', CAD: '$' };

/**
 * Money as the customer should read it.
 *
 * A known currency prints its symbol; anything else prints the code in front,
 * which is correct if unlovely and never silently shows the wrong symbol.
 */
function money(amount, currency) {
  const code = String(currency || 'GBP').toUpperCase();
  const n = Number(amount || 0);
  const fixed = (Math.round(n * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const symbol = SYMBOLS[code];
  return symbol ? `${symbol}${fixed}` : `${code} ${fixed}`;
}

function date(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
}

/** The date the prices stop holding, from the quotation's own validity. */
function expiry(from, days) {
  const start = from ? new Date(from) : new Date();
  if (Number.isNaN(start.getTime())) return '';
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return '';
  const out = new Date(start.getTime());
  out.setDate(out.getDate() + Math.round(n));
  return date(out);
}

/* ------------------------------------------------------------- totals --- */

/**
 * What a set of lines comes to.
 *
 * The desk sends line items; the money is worked out here and nowhere else, so
 * a browser cannot post a total that does not match the lines beside it.
 */
function totals(lineItems, taxRate) {
  const lines = (Array.isArray(lineItems) ? lineItems : []).map((item) => {
    const quantity = Number(item && item.quantity);
    const unitPrice = Number(item && (item.unit_price != null ? item.unit_price : item.unitPrice));
    const qty = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
    const unit = Number.isFinite(unitPrice) && unitPrice > 0 ? unitPrice : 0;
    return {
      description: String((item && item.description) || '').trim(),
      detail: String((item && item.detail) || '').trim(),
      quantity: Math.round(qty * 100) / 100,
      unit_price: Math.round(unit * 100) / 100,
      amount: Math.round(qty * unit * 100) / 100,
    };
  });

  const subtotal = Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
  const rate = Number(taxRate);
  const pct = Number.isFinite(rate) && rate > 0 ? rate : 0;
  const tax = Math.round(subtotal * (pct / 100) * 100) / 100;

  return { lines, subtotal, taxRate: pct, taxAmount: tax, total: Math.round((subtotal + tax) * 100) / 100 };
}

/* --------------------------------------------------------- letterhead --- */

/**
 * The wordmark at the top of the page.
 *
 * A logo file only reaches a mail client as an absolute URL, so it is used
 * when the deployment knows its own address and the typeset mark stands in
 * otherwise. The typeset mark is not a fallback for a broken image: it is the
 * same mark, and it always arrives.
 */
function mark(options) {
  const logo = options && options.logoUrl;
  if (logo) {
    // Gmail and Outlook block remote images until the reader asks for them, so
    // the blocked state is the common one, not the exception. The type styling
    // is on the <img> itself: alt text inherits it, so a letterhead whose logo
    // never loads still reads as the company's name set in its own face rather
    // than as six words of browser default beside a torn-paper icon.
    return (
      `<img src="${esc(logo)}" alt="${esc(options.companyName)}" width="150" ` +
      `style="display:block;border:0;height:auto;width:150px;max-width:150px;` +
      `font:800 20px/1.2 Archivo,'Helvetica Neue',Helvetica,Arial,sans-serif;` +
      `letter-spacing:-0.02em;color:${INK};text-decoration:none" />`
    );
  }
  return (
    `<div style="font:800 30px/1 Archivo,'Helvetica Neue',Helvetica,Arial,sans-serif;letter-spacing:-0.02em;color:${INK}">` +
    `<span style="background:${YELLOW};padding:2px 7px;border-radius:5px">V</span><span>MAX</span>` +
    `</div>` +
    `<div style="font:600 10px/1.4 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.18em;text-transform:uppercase;color:${MUTED};padding-top:6px">Machine Ltd</div>`
  );
}

function letterhead(head) {
  const right = [head.address, head.phone, head.email, head.website]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .map((v) => `<div style="padding:1px 0">${escLines(v)}</div>`)
    .join('');

  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">` +
      `<tr>` +
        `<td style="vertical-align:top;padding:0 16px 0 0">${mark(head)}</td>` +
        `<td style="vertical-align:top;text-align:right;font:400 12px/1.6 Barlow,Helvetica,Arial,sans-serif;color:${MUTED}">${right}</td>` +
      `</tr>` +
    `</table>` +
    `<div style="height:4px;background:${YELLOW};margin:18px 0 0;font-size:0;line-height:0">&nbsp;</div>`
  );
}

function footer(head) {
  const bits = [
    head.legalName && head.legalName !== head.companyName ? head.legalName : '',
    head.regNumber ? `Company no. ${head.regNumber}` : '',
    head.vatNumber ? `VAT no. ${head.vatNumber}` : '',
  ].filter(Boolean);

  if (!bits.length && !head.bankDetails) return '';

  let html = `<div style="border-top:1px solid ${HAIR};margin-top:28px;padding-top:14px;font:400 11px/1.6 Barlow,Helvetica,Arial,sans-serif;color:${MUTED}">`;
  if (head.bankDetails) {
    html += `<div style="padding-bottom:8px"><strong style="color:${INK};font-weight:600">Payment</strong><br />${escLines(head.bankDetails)}</div>`;
  }
  if (bits.length) html += `<div>${esc(bits.join(' · '))}</div>`;
  return `${html}</div>`;
}

/* ------------------------------------------------------------ the body --- */

function metaBlock(quote, computed) {
  const rows = [
    ['Quotation', quote.quote_number],
    ['Date', date(quote.sent_at || quote.created_at)],
    ['Valid until', expiry(quote.sent_at || quote.created_at, quote.validity_days)],
  ].filter(([, v]) => v);

  const cells = rows
    .map(([k, v]) =>
      `<tr><td style="padding:2px 12px 2px 0;font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${MUTED};white-space:nowrap">${esc(k)}</td>` +
      // nowrap: a quotation number or a date is one token, and on a phone the
      // narrow right-hand column would otherwise break "VMX-Q2601-0001" across
      // three lines.
      `<td style="padding:2px 0;font:500 13px/1.6 Barlow,Helvetica,Arial,sans-serif;color:${INK};white-space:nowrap">${esc(v)}</td></tr>`
    )
    .join('');

  const to = [quote.customer_name, quote.customer_company, quote.customer_address, quote.customer_email]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .map((v, i) =>
      `<div style="padding:1px 0;font:${i === 0 ? '600' : '400'} 13px/1.6 Barlow,Helvetica,Arial,sans-serif;color:${i === 0 ? INK : MUTED}">${escLines(v)}</div>`
    )
    .join('');

  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:30px">` +
      `<tr>` +
        `<td style="vertical-align:top;width:55%;padding:0 16px 0 0">` +
          `<div style="font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${MUTED};padding-bottom:6px">Prepared for</div>` +
          to +
        `</td>` +
        `<td style="vertical-align:top;text-align:right">` +
          `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right" style="border-collapse:collapse">${cells}</table>` +
        `</td>` +
      `</tr>` +
    `</table>`
  );
}

function itemsTable(quote, computed) {
  const currency = quote.currency;
  const head =
    `<tr>` +
      `<th align="left" style="padding:0 8px 8px 0;border-bottom:1px solid ${INK};font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${INK}">Description</th>` +
      `<th align="right" style="padding:0 8px 8px;border-bottom:1px solid ${INK};font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${INK};white-space:nowrap">Qty</th>` +
      `<th align="right" style="padding:0 8px 8px;border-bottom:1px solid ${INK};font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${INK};white-space:nowrap">Unit price</th>` +
      `<th align="right" style="padding:0 0 8px 8px;border-bottom:1px solid ${INK};font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${INK};white-space:nowrap">Amount</th>` +
    `</tr>`;

  const body = computed.lines
    .map((line) => {
      const detail = line.detail
        ? `<div style="font:400 12px/1.55 Barlow,Helvetica,Arial,sans-serif;color:${MUTED};padding-top:3px">${escLines(line.detail)}</div>`
        : '';
      return (
        `<tr>` +
          `<td style="padding:11px 8px 11px 0;border-bottom:1px solid ${HAIR};font:500 13px/1.5 Barlow,Helvetica,Arial,sans-serif;color:${INK}">${escLines(line.description)}${detail}</td>` +
          `<td align="right" style="padding:11px 8px;border-bottom:1px solid ${HAIR};font:400 13px/1.5 Barlow,Helvetica,Arial,sans-serif;color:${INK};white-space:nowrap">${esc(line.quantity)}</td>` +
          `<td align="right" style="padding:11px 8px;border-bottom:1px solid ${HAIR};font:400 13px/1.5 Barlow,Helvetica,Arial,sans-serif;color:${INK};white-space:nowrap">${esc(money(line.unit_price, currency))}</td>` +
          `<td align="right" style="padding:11px 0 11px 8px;border-bottom:1px solid ${HAIR};font:600 13px/1.5 Barlow,Helvetica,Arial,sans-serif;color:${INK};white-space:nowrap">${esc(money(line.amount, currency))}</td>` +
        `</tr>`
      );
    })
    .join('');

  const totalRow = (label, value, strong) =>
    `<tr>` +
      `<td style="padding:${strong ? '10px' : '4px'} 12px 4px 0;font:${strong ? '700' : '400'} ${strong ? '14px' : '13px'}/1.6 Barlow,Helvetica,Arial,sans-serif;color:${strong ? INK : MUTED};text-align:right;white-space:nowrap">${esc(label)}</td>` +
      `<td style="padding:${strong ? '10px' : '4px'} 0 4px;font:${strong ? '700' : '500'} ${strong ? '16px' : '13px'}/1.6 Barlow,Helvetica,Arial,sans-serif;color:${INK};text-align:right;white-space:nowrap${strong ? `;border-top:2px solid ${INK}` : ''}">${esc(value)}</td>` +
    `</tr>`;

  let sums = totalRow('Subtotal', money(computed.subtotal, currency), false);
  if (computed.taxRate > 0) {
    const label = `${computed.taxRate % 1 === 0 ? computed.taxRate.toFixed(0) : computed.taxRate}% tax`;
    sums += totalRow(label, money(computed.taxAmount, currency), false);
  }
  sums += totalRow('Total', money(computed.total, currency), true);

  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:26px">${head}${body}</table>` +
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right" style="border-collapse:collapse;margin-top:14px">${sums}</table>` +
    `<div style="clear:both;font-size:0;line-height:0">&nbsp;</div>`
  );
}

function prose(title, text) {
  if (!String(text || '').trim()) return '';
  return (
    `<div style="margin-top:24px">` +
      (title
        ? `<div style="font:600 10px/1.6 Archivo,Helvetica,Arial,sans-serif;letter-spacing:0.12em;text-transform:uppercase;color:${MUTED};padding-bottom:6px">${esc(title)}</div>`
        : '') +
      `<div style="font:400 13px/1.7 Barlow,Helvetica,Arial,sans-serif;color:${INK}">${escLines(text)}</div>` +
    `</div>`
  );
}

function signOff(head) {
  if (!head.signatureName) return '';
  return (
    `<div style="margin-top:26px;font:400 13px/1.7 Barlow,Helvetica,Arial,sans-serif;color:${INK}">` +
      `<div style="color:${MUTED}">Yours sincerely,</div>` +
      `<div style="font-weight:600;padding-top:14px">${esc(head.signatureName)}</div>` +
      (head.signatureRole ? `<div style="color:${MUTED}">${esc(head.signatureRole)}</div>` : '') +
      `<div style="color:${MUTED}">${esc(head.companyName)}</div>` +
    `</div>`
  );
}

/**
 * The quotation as a block of HTML, letterhead and all, ready to be dropped
 * into an email body or a printable page.
 *
 * @param {object} quote    a row from `quotations`
 * @param {object} settings the letterhead details (see letterheadFrom)
 */
function render(quote, settings) {
  const head = letterheadFrom(settings);
  const computed = totals(quote.line_items, quote.tax_rate);

  return (
    `<div style="max-width:720px;margin:0 auto;padding:36px 32px;background:#ffffff;color:${INK};font-family:Barlow,Helvetica,Arial,sans-serif">` +
      letterhead(head) +
      `<h1 style="margin:26px 0 0;font:700 24px/1.25 Archivo,'Helvetica Neue',Helvetica,Arial,sans-serif;letter-spacing:-0.02em;color:${INK}">${esc(quote.subject || 'Quotation')}</h1>` +
      metaBlock(quote, computed) +
      prose('', quote.intro) +
      itemsTable(quote, computed) +
      prose('Terms', quote.terms) +
      prose('Notes', quote.notes) +
      signOff(head) +
      footer(head) +
    `</div>`
  );
}

/**
 * The same document as a standalone page, sized for A4.
 *
 * This is what the desk previews and prints; "Save as PDF" in the print dialog
 * is the PDF, which is why no PDF library is a dependency of this project.
 */
function document(quote, settings) {
  return (
    `<!doctype html>\n<html lang="en"><head><meta charset="utf-8" />` +
    `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
    `<title>${esc(quote.quote_number || 'Quotation')} · ${esc(quote.customer_name || '')}</title>` +
    `<style>` +
      `html,body{margin:0;padding:0;background:#f3f1ea}` +
      `@page{size:A4;margin:14mm}` +
      `@media print{html,body{background:#fff}.sheet{box-shadow:none;margin:0;max-width:none}}` +
      `.sheet{background:#fff;max-width:760px;margin:18px auto;box-shadow:0 18px 40px -28px rgba(18,18,18,.55)}` +
    `</style></head>` +
    `<body><div class="sheet">${render(quote, settings)}</div></body></html>`
  );
}

/**
 * The plain-text part of the mail.
 *
 * Every HTML mail needs one: it is what a text-only client shows and what spam
 * filters read, and a quotation with no text part looks like a bare image.
 */
function text(quote, settings) {
  const head = letterheadFrom(settings);
  const computed = totals(quote.line_items, quote.tax_rate);
  const currency = quote.currency;
  const out = [];

  out.push(head.companyName.toUpperCase());
  [head.address, head.phone, head.email].filter(Boolean).forEach((v) => out.push(String(v).replace(/\s*\n\s*/g, ', ')));
  out.push('');
  out.push(String(quote.subject || 'Quotation').toUpperCase());
  out.push(`Quotation ${quote.quote_number || ''}`.trim());
  out.push(`Date: ${date(quote.sent_at || quote.created_at)}`);
  const until = expiry(quote.sent_at || quote.created_at, quote.validity_days);
  if (until) out.push(`Valid until: ${until}`);
  out.push('');
  out.push(`For: ${[quote.customer_name, quote.customer_company].filter(Boolean).join(', ')}`);
  if (quote.intro) out.push('', String(quote.intro).trim());
  out.push('', '---');

  computed.lines.forEach((line) => {
    out.push(`${line.description}${line.detail ? ` (${line.detail})` : ''}`);
    out.push(`  ${line.quantity} x ${money(line.unit_price, currency)} = ${money(line.amount, currency)}`);
  });

  out.push('---');
  out.push(`Subtotal: ${money(computed.subtotal, currency)}`);
  if (computed.taxRate > 0) out.push(`Tax (${computed.taxRate}%): ${money(computed.taxAmount, currency)}`);
  out.push(`TOTAL: ${money(computed.total, currency)}`);

  if (quote.terms) out.push('', 'TERMS', String(quote.terms).trim());
  if (quote.notes) out.push('', 'NOTES', String(quote.notes).trim());
  if (head.signatureName) {
    out.push('', 'Yours sincerely,', head.signatureName);
    if (head.signatureRole) out.push(head.signatureRole);
    out.push(head.companyName);
  }
  if (head.bankDetails) out.push('', 'PAYMENT', String(head.bankDetails).trim());
  const legal = [
    head.legalName && head.legalName !== head.companyName ? head.legalName : '',
    head.regNumber ? `Company no. ${head.regNumber}` : '',
    head.vatNumber ? `VAT no. ${head.vatNumber}` : '',
  ].filter(Boolean);
  if (legal.length) out.push('', legal.join(' · '));

  return out.join('\n');
}

/**
 * The letterhead, assembled from the stored details, the site's contact
 * details and the environment, in that order of preference. Every field is
 * optional: a letterhead with nothing but the wordmark still renders.
 */
function letterheadFrom(settings) {
  const s = settings || {};
  const site = s.site || {};
  // Both spellings are read so that passing an already-assembled letterhead
  // back in returns the same thing rather than quietly dropping half of it.
  const pick = (stored, assembled) => s[stored] || s[assembled] || '';
  return {
    companyName: s.companyName || config.companyName(),
    legalName: pick('legal_name', 'legalName'),
    address: s.address || site.address || '',
    phone: s.phone || site.phone || '',
    email: s.email || site.email || config.mailboxAddress() || config.formTo() || '',
    website: s.website || '',
    logoUrl: s.logoUrl || '',
    regNumber: pick('reg_number', 'regNumber'),
    vatNumber: pick('vat_number', 'vatNumber'),
    bankDetails: pick('bank_details', 'bankDetails'),
    signatureName: pick('signature_name', 'signatureName'),
    signatureRole: pick('signature_role', 'signatureRole'),
  };
}

module.exports = { render, document, text, totals, money, date, expiry, letterheadFrom, esc };

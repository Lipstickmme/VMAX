'use strict';

/**
 * Sales desk: the staff side of enquiries, applications, live chat and company mail.
 *
 * Everything on this page is read and written straight from the browser as
 * the signed-in user, so the policies in supabase/migrations decide what is
 * visible rather than a server route we would otherwise have to write and
 * protect twice. Being on the `admins` table is what grants it; revoking
 * someone is a row delete and takes effect on their next request.
 */
(function () {
  const POLL_MS = 5000;

  const $ = (id) => document.getElementById(id);
  const screens = {
    boot: $('admin-boot'),
    unconfigured: $('admin-unconfigured'),
    login: $('admin-login'),
    shell: $('admin-shell'),
  };

  function show(name) {
    Object.keys(screens).forEach((key) => {
      if (screens[key]) screens[key].hidden = key !== name;
    });
  }

  /** True while the cursor is in any field on the page. */
  function isTyping() {
    const node = document.activeElement;
    if (!node) return false;
    return node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' || node.isContentEditable === true;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function when(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function alertBar(message) {
    const bar = $('admin-alert');
    if (!bar) return;
    bar.textContent = message || '';
    bar.hidden = !message;
  }

  /* ------------------------------------------------------------- state --- */

  let client = null;
  const state = {
    tab: 'enquiries',
    enquiries: [],
    applications: [],
    applicationsSource: 'applications',
    sessions: [],
    threads: [],
    active: { enquiries: null, applications: null, chat: null, email: null, quotations: null },
    messages: [],
    mail: [],
    emailAvailable: true,
    quotations: [],
    quotationsAvailable: true,
    quoteSettings: null,
    quoteDraft: null,
    machines: null,
    settings: null,
    effective: null,
    health: null,
    drafts: {},
    settingsEditable: true,
  };

  const STATUSES = [
    ['new', 'New'],
    ['in_progress', 'In progress'],
    ['closed', 'Closed'],
  ];

  /* ------------------------------------------------------------ queries --- */

  const loadEnquiries = () =>
    client.select('enquiries', 'select=*&order=created_at.desc&limit=200');

  // Applications filed as enquiries carry this in their discipline field.
  const APPLICATION_MARKER = 'Application: ';

  /**
   * Applications, from wherever they landed.
   *
   * A database created before the applications table existed takes them in
   * `enquiries` instead, so read that back rather than showing an empty tab
   * and losing sight of people who applied.
   */
  async function loadApplications() {
    try {
      const rows = await client.select('applications', 'select=*&order=created_at.desc&limit=200');
      state.applicationsSource = 'applications';
      return rows;
    } catch (err) {
      const rows = await client.select(
        'enquiries',
        `select=*&service=like.${encodeURIComponent(APPLICATION_MARKER)}*&order=created_at.desc&limit=200`
      );
      state.applicationsSource = 'enquiries';
      return rows.map((row) => ({
        id: row.id,
        created_at: row.created_at,
        name: row.name,
        email: row.email,
        phone: null,
        role_title: String(row.service || '').slice(APPLICATION_MARKER.length) || 'Speculative application',
        portfolio: row.company,
        experience: null,
        message: row.message,
        status: row.status,
      }));
    }
  }

  const loadSessions = () =>
    client.select('chat_sessions', 'select=*&order=last_message_at.desc&limit=200');

  const loadMessages = (id) =>
    client.select(
      'chat_messages',
      `select=id,created_at,sender,body&session_id=eq.${id}&order=created_at.asc&limit=500`
    );

  const loadThreads = () =>
    client.select('email_threads', 'select=*&order=last_message_at.desc&limit=200');

  const loadMail = (id) =>
    client.select(
      'email_messages',
      `select=id,created_at,direction,from_email,from_name,to_email,subject,body_text&thread_id=eq.${id}&order=created_at.asc&limit=200`
    );

  /* ------------------------------------------------------------ render --- */

  function tallies() {
    const counts = {
      enquiries: state.enquiries.filter((r) => r.status === 'new').length,
      applications: state.applications.filter((r) => r.status === 'new').length,
      chat: state.sessions.filter((r) => r.status === 'new').length,
      email: state.threads.filter((r) => r.status === 'new').length,
      // Quotations written but not yet sent: the only state here that is
      // waiting on someone at the desk rather than on the customer.
      quotations: state.quotations.filter((r) => !r.sent_at).length,
    };
    document.querySelectorAll('[data-tally]').forEach((node) => {
      const key = node.getAttribute('data-tally');
      node.textContent = counts[key];
      node.classList.toggle('is-live', counts[key] > 0);
    });
  }

  function listRow({ id, title, sub, meta, status, activeId, onPick }) {
    const li = el('li');
    const btn = el('button', 'admin-row' + (id === activeId ? ' is-active' : ''));
    btn.type = 'button';

    const head = el('div', 'admin-row-head');
    head.appendChild(el('span', 'admin-row-title', title));
    if (status === 'new') head.appendChild(el('span', 'admin-dot'));
    btn.appendChild(head);
    btn.appendChild(el('span', 'admin-row-sub', sub));
    btn.appendChild(el('span', 'admin-row-meta', meta));

    btn.addEventListener('click', onPick);
    li.appendChild(btn);
    return li;
  }

  /**
   * Why the enquiry and application tabs might be empty.
   *
   * Live chat is written by the visitor's own browser, so it lands whatever
   * the server is configured with. A form is written by the server with the
   * service-role key, and without that key the row went to a JSON file beside
   * the process - on Vercel, gone at the end of the request. That is the one
   * fault that looks exactly like nobody having written in, so the desk says
   * it out loud rather than showing an empty list.
   */
  /** True when the server has no key of its own and the page files forms. */
  function browserFilesForms() {
    const health = state.health;
    return Boolean(health && health.config && !health.config.supabaseServiceRoleKey);
  }

  /**
   * Why this tab might be empty.
   *
   * Only worth saying while it IS empty. Once records are arriving, whichever
   * path filed them is working by definition, and a standing warning about the
   * other one is just noise on top of the thing it was warning about. The
   * standing description lives in Settings instead.
   */
  function noteStorage(list, count) {
    if (count > 0 || !browserFilesForms()) return;
    list.appendChild(el('li', 'admin-empty',
      'Nothing here yet. If you were expecting something: this deployment has no service-role key, '
      + 'so a form is filed by the visitor\'s browser, which needs supabase/migrations/'
      + '0003_public_forms.sql to have been run. Live chat writes itself either way, which is why '
      + 'it can fill up while this does not.'));
  }

  function fill(list, rows, empty) {
    list.textContent = '';
    if (!rows.length) {
      list.appendChild(el('li', 'admin-empty', empty));
      return;
    }
    rows.forEach((row) => list.appendChild(row));
  }

  function statusPicker(current, onChange) {
    const wrap = el('div', 'admin-status');
    wrap.appendChild(el('span', 'k', 'Status'));
    const select = el('select');
    STATUSES.forEach(([value, label]) => {
      const option = el('option', null, label);
      option.value = value;
      if (value === current) option.selected = true;
      select.appendChild(option);
    });
    select.addEventListener('change', () => onChange(select.value));
    wrap.appendChild(select);
    return wrap;
  }

  function renderEnquiries() {
    const list = $('enquiry-list');
    fill(
      list,
      state.enquiries.map((row) =>
        listRow({
          id: row.id,
          title: row.name || 'Enquiry',
          sub: row.email || '',
          meta: when(row.created_at),
          status: row.status,
          activeId: state.active.enquiries,
          onPick: () => {
            state.active.enquiries = row.id;
            renderEnquiries();
          },
        })
      ),
      'No enquiries yet. The contact form opens them.'
    );
    noteStorage(list, state.enquiries.length);

    const detail = $('enquiry-detail');
    const row = state.enquiries.find((r) => r.id === state.active.enquiries);
    detail.textContent = '';
    if (!row) {
      detail.appendChild(el('p', 'admin-empty', 'Pick an enquiry to read it.'));
      return;
    }

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, row.name || 'Enquiry'));
    head.appendChild(
      statusPicker(row.status, async (status) => {
        try {
          await client.update('enquiries', `id=eq.${row.id}`, { status });
          row.status = status;
          renderEnquiries();
          tallies();
        } catch (err) {
          alertBar(err.message);
        }
      })
    );
    detail.appendChild(head);

    const facts = el('dl', 'admin-facts');
    const fact = (k, v, href) => {
      if (!v) return;
      facts.appendChild(el('dt', null, k));
      const dd = el('dd');
      if (href) {
        const a = el('a', null, v);
        a.href = href;
        dd.appendChild(a);
      } else {
        dd.textContent = v;
      }
      facts.appendChild(dd);
    };
    fact('Email', row.email, `mailto:${row.email}?subject=${encodeURIComponent('Re: your enquiry to VMAX Machine Ltd')}`);
    fact('Company', row.company);
    fact('Discipline', row.service);
    fact('Received', when(row.created_at));
    detail.appendChild(facts);

    detail.appendChild(el('p', 'admin-message', row.message));
    detail.appendChild(quoteFromButton({
      customer_name: row.name,
      customer_email: row.email,
      customer_company: row.company,
      subject: row.service ? `Quotation: ${row.service}` : 'Quotation',
      enquiry_id: row.id,
    }));
  }

  /**
   * "Quote this": opens the composer already filled in with whoever wrote in.
   *
   * Retyping a name and an address off the enquiry beside it is how a
   * quotation ends up addressed to the wrong person, so the enquiry hands its
   * own details over instead.
   */
  function quoteFromButton(seed) {
    const wrap = el('div', 'admin-quote-from');
    const button = el('button', 'admin-quote-secondary', 'Quote this \u203a');
    button.type = 'button';
    button.addEventListener('click', () => {
      if (!state.quotationsAvailable) {
        alertBar('Quotations need supabase/migrations/0004_quotations.sql to have been run.');
        return;
      }
      state.quoteDraft = Object.assign(blankQuote(), seed);
      state.active.quotations = 'new';
      state.tab = 'quotations';
      const pane = $('quotation-detail');
      if (pane) pane.dataset.builtFor = '';
      render();
    });
    wrap.appendChild(button);
    return wrap;
  }

  function renderApplications() {
    const list = $('application-list');
    fill(
      list,
      state.applications.map((row) =>
        listRow({
          id: row.id,
          title: row.name || 'Applicant',
          sub: row.role_title || 'Speculative application',
          meta: when(row.created_at),
          status: row.status,
          activeId: state.active.applications,
          onPick: () => {
            state.active.applications = row.id;
            renderApplications();
          },
        })
      ),
      'No applications yet. The apply form on /careers opens them.'
    );
    noteStorage(list, state.applications.length);

    if (state.applicationsSource === 'enquiries' && state.applications.length) {
      const note = el('li', 'admin-empty',
        'These arrived before this database had an applications table, so they are filed as enquiries. Run supabase/migrations/0001_init.sql to give them their own table; nothing already here is lost.');
      list.appendChild(note);
    }

    const detail = $('application-detail');
    const row = state.applications.find((r) => r.id === state.active.applications);
    detail.textContent = '';
    if (!row) {
      detail.appendChild(el('p', 'admin-empty', 'Pick an application to read it.'));
      return;
    }

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, row.name || 'Applicant'));
    head.appendChild(
      statusPicker(row.status, async (status) => {
        try {
          await client.update(state.applicationsSource, `id=eq.${row.id}`, { status });
          row.status = status;
          renderApplications();
          tallies();
        } catch (err) {
          alertBar(err.message);
        }
      })
    );
    detail.appendChild(head);

    const facts = el('dl', 'admin-facts');
    const fact = (k, v, href) => {
      if (!v) return;
      facts.appendChild(el('dt', null, k));
      const dd = el('dd');
      if (href) {
        const a = el('a', null, v);
        a.href = href;
        if (/^https?:/i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
        dd.appendChild(a);
      } else {
        dd.textContent = v;
      }
      facts.appendChild(dd);
    };
    fact('Role', row.role_title);
    fact('Email', row.email, `mailto:${row.email}?subject=${encodeURIComponent(`Your application: ${row.role_title || 'VMAX Machine Ltd'}`)}`);
    fact('Phone', row.phone, row.phone ? `tel:${row.phone}` : null);
    fact('Experience', row.experience);
    fact('Portfolio', row.portfolio, row.portfolio);
    fact('Received', when(row.created_at));
    detail.appendChild(facts);

    detail.appendChild(el('p', 'admin-message', row.message));
  }

  function renderChat() {
    const list = $('chat-list');
    fill(
      list,
      state.sessions.map((row) =>
        listRow({
          id: row.id,
          title: row.visitor_name || 'Website visitor',
          sub: row.visitor_email || 'No email left',
          meta: when(row.last_message_at),
          status: row.status,
          activeId: state.active.chat,
          onPick: () => {
            state.active.chat = row.id;
            state.messages = [];
            renderChat();
            refreshThread();
          },
        })
      ),
      'No conversations yet. The widget on the public site opens them.'
    );

    const detail = $('chat-detail');
    const row = state.sessions.find((r) => r.id === state.active.chat);
    detail.textContent = '';
    if (!row) {
      detail.appendChild(el('p', 'admin-empty', 'Pick a conversation to read and reply.'));
      return;
    }

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, row.visitor_name || 'Website visitor'));
    head.appendChild(
      statusPicker(row.status, async (status) => {
        try {
          await client.update('chat_sessions', `id=eq.${row.id}`, { status });
          row.status = status;
          renderChat();
          tallies();
        } catch (err) {
          alertBar(err.message);
        }
      })
    );
    detail.appendChild(head);
    detail.appendChild(el('p', 'admin-sub', `Opened ${when(row.created_at)}`));

    const thread = el('ol', 'admin-thread');
    state.messages.forEach((message) => {
      const li = el('li', 'admin-bubble ' + (message.sender === 'agent' ? 'agent' : 'visitor'));
      li.appendChild(el('p', null, message.body));
      li.appendChild(el('time', null, when(message.created_at)));
      thread.appendChild(li);
    });
    detail.appendChild(thread);
    thread.scrollTop = thread.scrollHeight;

    const form = el('form', 'admin-reply');
    const box = el('textarea');
    box.rows = 2;
    box.placeholder = 'Type a reply';
    box.setAttribute('aria-label', 'Reply');
    // Survives a re-render from any other source, per conversation.
    box.value = state.drafts[row.id] || '';
    box.addEventListener('input', () => {
      state.drafts[row.id] = box.value;
    });
    const send = el('button', 'btn', 'Send');
    send.type = 'submit';
    form.appendChild(box);
    form.appendChild(send);

    const submit = async (event) => {
      if (event) event.preventDefault();
      const body = box.value.trim();
      if (!body) return;
      box.value = '';
      delete state.drafts[row.id];
      send.disabled = true;
      try {
        const rows = await client.insert(
          'chat_messages',
          { session_id: row.id, sender: 'agent', body },
          'id,created_at,sender,body'
        );
        state.messages = state.messages.concat(rows);
        // `handled_by_agent` is what stops the canned responder answering over
        // the top of a real person.
        try {
          await client.update('chat_sessions', `id=eq.${row.id}`, {
            status: 'in_progress',
            handled_by_agent: true,
          });
        } catch (err) {
          await client.update('chat_sessions', `id=eq.${row.id}`, { status: 'in_progress' });
          alertBar('Reply sent. Re-run supabase/migrations/0001_init.sql to add handled_by_agent, or the automatic responder keeps answering.');
        }
        row.status = 'in_progress';
        renderChat();
        tallies();
      } catch (err) {
        box.value = body;
        state.drafts[row.id] = body;
        alertBar(err.message);
      } finally {
        send.disabled = false;
      }
    };

    form.addEventListener('submit', submit);
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        submit();
      }
    });
    detail.appendChild(form);
  }

  function renderEmail() {
    const list = $('email-list');
    if (!state.emailAvailable) {
      fill(list, [], 'Company mail is not set up. Run supabase/migrations/0002_email.sql and point Resend Inbound at /api/inbound/resend.');
      $('email-detail').textContent = '';
      return;
    }

    fill(
      list,
      state.threads.map((row) =>
        listRow({
          id: row.id,
          title: row.participant_name || row.participant_email,
          sub: row.subject,
          meta: when(row.last_message_at),
          status: row.status,
          activeId: state.active.email,
          onPick: () => {
            state.active.email = row.id;
            state.mail = [];
            renderEmail();
            refreshThread();
          },
        })
      ),
      'No mail yet.'
    );

    const detail = $('email-detail');
    const row = state.threads.find((r) => r.id === state.active.email);
    detail.textContent = '';
    if (!row) {
      detail.appendChild(el('p', 'admin-empty', 'Pick a thread to read it.'));
      return;
    }

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, row.subject || '(no subject)'));
    head.appendChild(
      statusPicker(row.status, async (status) => {
        try {
          await client.update('email_threads', `id=eq.${row.id}`, { status });
          row.status = status;
          renderEmail();
          tallies();
        } catch (err) {
          alertBar(err.message);
        }
      })
    );
    detail.appendChild(head);

    detail.appendChild(el('p', 'admin-sub', `Conversation with ${row.participant_email}`));

    const thread = el('ol', 'admin-thread');
    state.mail.forEach((message) => {
      const li = el('li', 'admin-bubble ' + (message.direction === 'outbound' ? 'agent' : 'visitor'));
      li.appendChild(el('p', null, message.body_text || '(no text part)'));
      li.appendChild(el('time', null, `${message.from_email} · ${when(message.created_at)}`));
      thread.appendChild(li);
    });
    detail.appendChild(thread);
    thread.scrollTop = thread.scrollHeight;

    detail.appendChild(quoteFromButton({
      customer_name: row.participant_name || row.participant_email,
      customer_email: row.participant_email,
      subject: row.subject ? `Quotation: ${row.subject}` : 'Quotation',
      thread_id: row.id,
    }));

    const form = el('form', 'admin-reply');
    const box = el('textarea');
    box.rows = 3;
    box.placeholder = `Reply to ${row.participant_email}`;
    box.setAttribute('aria-label', 'Reply');
    box.value = state.drafts[row.id] || '';
    box.addEventListener('input', () => {
      state.drafts[row.id] = box.value;
    });
    const send = el('button', 'btn', 'Send reply');
    send.type = 'submit';
    form.appendChild(box);
    form.appendChild(send);
    detail.appendChild(form);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = box.value.trim();
      if (!body) return;
      send.disabled = true;
      try {
        // The one part of this page that goes through the API: sending needs the
        // Resend key, which the browser must never hold.
        const token = await client.auth.accessToken();
        const res = await fetch('/api/emails/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ threadId: row.id, body }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || `Reply failed (${res.status})`);
        box.value = '';
        delete state.drafts[row.id];
        alertBar('');
        await refreshThread();
      } catch (err) {
        // The draft stays in the box, so a failed send is not lost text.
        alertBar(err.message);
      } finally {
        send.disabled = false;
      }
    });
  }


  /* -------------------------------------------------------- quotations --- */

  /**
   * Quotations: composed here, sent from the server on company letterhead.
   *
   * The form is built once per quotation and then left alone. The five-second
   * poll must never rebuild it: a half-written quotation with twelve priced
   * lines is the most expensive thing on this page to lose, so the detail pane
   * is rebuilt only when the selection actually changes.
   */

  const CURRENCIES = ['GBP', 'USD', 'EUR', 'NGN', 'ZAR'];
  const SYMBOLS = { GBP: '\u00a3', USD: '$', EUR: '\u20ac', NGN: '\u20a6', ZAR: 'R' };

  function money(amount, currency) {
    const code = String(currency || 'GBP').toUpperCase();
    const fixed = (Math.round(Number(amount || 0) * 100) / 100)
      .toFixed(2)
      .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return SYMBOLS[code] ? `${SYMBOLS[code]}${fixed}` : `${code} ${fixed}`;
  }

  const loadQuotations = () =>
    client.select('quotations', 'select=*&order=created_at.desc&limit=200');

  /** An empty quotation, taking its defaults from the letterhead settings. */
  function blankQuote() {
    const q = state.quoteSettings || {};
    return {
      id: null,
      quote_number: null,
      customer_name: '',
      customer_email: '',
      customer_company: '',
      customer_address: '',
      subject: 'Quotation',
      intro: '',
      line_items: [{ description: '', detail: '', quantity: 1, unit_price: 0 }],
      currency: q.default_currency || 'GBP',
      tax_rate: Number(q.default_tax_rate || 0),
      terms: q.default_terms || '',
      notes: '',
      validity_days: 30,
      status: 'new',
    };
  }

  /** The machines list, for pricing a line without retyping the model. */
  async function loadMachineOptions() {
    if (state.machines) return state.machines;
    try {
      const res = await fetch('/api/machines', { headers: { Accept: 'application/json' } });
      const data = await res.json();
      state.machines = (data && data.machines) || [];
    } catch (err) {
      state.machines = [];
    }
    return state.machines;
  }

  function renderQuotations() {
    const list = $('quotation-list');
    const rows = [];

    const newItem = el('li');
    const newBtn = el('button', 'admin-row is-new', '+  New quotation');
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => {
      state.active.quotations = 'new';
      state.quoteDraft = blankQuote();
      renderQuotations();
    });
    newItem.appendChild(newBtn);
    rows.push(newItem);

    state.quotations.forEach((row) => {
      rows.push(
        listRow({
          id: row.id,
          title: `${row.quote_number} · ${row.customer_name || ''}`,
          sub: `${money(row.total, row.currency)}${row.sent_at ? '' : ' · draft'}`,
          meta: when(row.sent_at || row.created_at),
          status: row.status,
          activeId: state.active.quotations,
          onPick: () => {
            state.active.quotations = row.id;
            state.quoteDraft = null;
            renderQuotations();
          },
        })
      );
    });

    fill(list, rows, 'No quotations yet.');
    if (!state.quotationsAvailable) {
      list.appendChild(el('li', 'admin-empty',
        'This database has no quotations table, so nothing can be saved. Run supabase/migrations/'
        + '0004_quotations.sql in the Supabase SQL Editor and reload this page.'));
    }

    const detail = $('quotation-detail');
    const id = state.active.quotations;

    // Already showing this quotation: leave the form exactly as it is.
    if (detail.dataset.builtFor === String(id) && id) return;
    detail.dataset.builtFor = String(id);
    detail.textContent = '';

    if (!id) {
      detail.appendChild(el('p', 'admin-empty',
        'Pick a quotation to read or re-send it, or start a new one.'));
      return;
    }

    const quote = id === 'new'
      ? (state.quoteDraft || blankQuote())
      : state.quotations.find((r) => r.id === id);
    if (!quote) {
      detail.appendChild(el('p', 'admin-empty', 'That quotation is no longer here.'));
      return;
    }

    buildQuotationForm(detail, quote);
  }

  /**
   * The composer.
   *
   * Totals are shown as you type so the desk can see what the customer will
   * see, but they are only ever indicative: the server recomputes them from the
   * lines and what it computes is what is stored and sent.
   */
  function buildQuotationForm(detail, quote) {
    const isNew = !quote.id;

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, isNew ? 'New quotation' : quote.quote_number));
    if (!isNew) {
      head.appendChild(
        statusPicker(quote.status, async (status) => {
          try {
            await client.update('quotations', `id=eq.${quote.id}`, { status });
            quote.status = status;
            tallies();
          } catch (err) {
            alertBar(err.message);
          }
        })
      );
    }
    detail.appendChild(head);

    if (!isNew) {
      detail.appendChild(el('p', 'admin-sub', quote.sent_at
        ? `Sent to ${quote.sent_to || quote.customer_email} on ${when(quote.sent_at)}. Editing and sending again issues it afresh under the same number.`
        : 'Draft. Nothing has been sent to the customer yet.'));
    }

    const form = el('form', 'admin-quote-form');
    const fields = {};

    const field = (key, label, type, value, opts) => {
      const wrap = el('div', 'field' + ((opts && opts.wide) ? ' is-wide' : ''));
      const inputId = `quote-${key}`;
      const lab = el('label', null, label);
      lab.htmlFor = inputId;
      let input;
      if (type === 'textarea') {
        input = document.createElement('textarea');
        input.rows = (opts && opts.rows) || 3;
      } else if (type === 'select') {
        input = document.createElement('select');
        (opts.options || []).forEach((option) => {
          const node = el('option', null, option);
          node.value = option;
          input.appendChild(node);
        });
      } else {
        input = document.createElement('input');
        input.type = type;
        if (opts && opts.step) input.step = opts.step;
        if (opts && opts.min != null) input.min = opts.min;
      }
      input.id = inputId;
      input.name = key;
      input.value = value == null ? '' : String(value);
      if (opts && opts.placeholder) input.placeholder = opts.placeholder;
      fields[key] = input;
      wrap.appendChild(lab);
      wrap.appendChild(input);
      return wrap;
    };

    const group = (title) => {
      const section = el('div', 'admin-quote-group');
      section.appendChild(el('h3', null, title));
      const grid = el('div', 'admin-quote-grid');
      section.appendChild(grid);
      form.appendChild(section);
      return grid;
    };

    const who = group('Customer');
    who.appendChild(field('customerName', 'Name', 'text', quote.customer_name));
    who.appendChild(field('customerEmail', 'Email', 'email', quote.customer_email));
    who.appendChild(field('customerCompany', 'Company', 'text', quote.customer_company));
    who.appendChild(field('customerAddress', 'Address', 'textarea', quote.customer_address, { rows: 2, wide: true }));

    const about = group('Letter');
    about.appendChild(field('subject', 'Subject', 'text', quote.subject, { wide: true }));
    about.appendChild(field('intro', 'Opening paragraph', 'textarea', quote.intro, {
      rows: 3, wide: true, placeholder: 'Thank you for your enquiry. We are pleased to quote as follows.',
    }));

    /* ------------------------------------------------------------ lines */

    const lines = el('div', 'admin-quote-group');
    lines.appendChild(el('h3', null, 'Priced lines'));
    const table = el('div', 'admin-quote-lines');
    lines.appendChild(table);

    const rows = [];
    const totalsBar = el('div', 'admin-quote-totals');

    function recalc() {
      const currency = fields.currency ? fields.currency.value : quote.currency;
      const rate = Number(fields.taxRate ? fields.taxRate.value : quote.tax_rate) || 0;
      let subtotal = 0;
      rows.forEach((row) => {
        const qty = Number(row.quantity.value) || 0;
        const unit = Number(row.unitPrice.value) || 0;
        const amount = Math.round(qty * unit * 100) / 100;
        subtotal += amount;
        row.amount.textContent = money(amount, currency);
      });
      subtotal = Math.round(subtotal * 100) / 100;
      const tax = Math.round(subtotal * (rate / 100) * 100) / 100;
      totalsBar.textContent = '';
      const put = (k, v, strong) => {
        const line = el('div', 'row' + (strong ? ' is-total' : ''));
        line.appendChild(el('span', 'k', k));
        line.appendChild(el('span', 'v', v));
        totalsBar.appendChild(line);
      };
      put('Subtotal', money(subtotal, currency));
      if (rate > 0) put(`${rate}% tax`, money(tax, currency));
      put('Total', money(subtotal + tax, currency), true);
    }

    function addLine(item) {
      const row = el('div', 'admin-quote-line');
      const description = document.createElement('input');
      description.type = 'text';
      description.placeholder = 'Machine or service';
      description.value = (item && item.description) || '';
      description.setAttribute('aria-label', 'Description');

      const extra = document.createElement('input');
      extra.type = 'text';
      extra.placeholder = 'Detail: stock number, hours, condition';
      extra.value = (item && item.detail) || '';
      extra.setAttribute('aria-label', 'Detail');

      const quantity = document.createElement('input');
      quantity.type = 'number';
      quantity.min = '0';
      quantity.step = '1';
      quantity.value = item && item.quantity != null ? item.quantity : 1;
      quantity.setAttribute('aria-label', 'Quantity');

      const unitPrice = document.createElement('input');
      unitPrice.type = 'number';
      unitPrice.min = '0';
      unitPrice.step = '0.01';
      unitPrice.value = item && item.unit_price != null ? item.unit_price : 0;
      unitPrice.setAttribute('aria-label', 'Unit price');

      const amount = el('span', 'amount', money(0, quote.currency));

      const drop = el('button', 'admin-quote-drop', '\u00d7');
      drop.type = 'button';
      drop.title = 'Remove this line';
      drop.setAttribute('aria-label', 'Remove this line');

      const entry = { description, detail: extra, quantity, unitPrice, amount, row };
      rows.push(entry);

      drop.addEventListener('click', () => {
        const i = rows.indexOf(entry);
        if (i >= 0) rows.splice(i, 1);
        row.remove();
        if (!rows.length) addLine(null);
        recalc();
      });
      [quantity, unitPrice].forEach((input) => input.addEventListener('input', recalc));

      const top = el('div', 'line-top');
      top.appendChild(description);
      top.appendChild(quantity);
      top.appendChild(unitPrice);
      top.appendChild(amount);
      top.appendChild(drop);
      row.appendChild(top);
      row.appendChild(extra);
      table.appendChild(row);
      recalc();
      return entry;
    }

    (Array.isArray(quote.line_items) && quote.line_items.length
      ? quote.line_items
      : [{ description: '', detail: '', quantity: 1, unit_price: 0 }]
    ).forEach(addLine);

    const lineTools = el('div', 'admin-quote-tools');
    const addBtn = el('button', 'admin-quote-add', '+  Add line');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => addLine(null));
    lineTools.appendChild(addBtn);

    // Pulling a machine in by name beats retyping a model and a stock number,
    // which is where a wrong machine on a quotation comes from.
    const picker = document.createElement('select');
    picker.className = 'admin-quote-picker';
    picker.setAttribute('aria-label', 'Add a machine from stock');
    const first = el('option', null, 'Add from stock\u2026');
    first.value = '';
    picker.appendChild(first);
    loadMachineOptions().then((machines) => {
      machines.forEach((machine) => {
        const option = el('option', null, `${machine.name} · ${machine.stock || machine.condition}`);
        option.value = machine.id;
        picker.appendChild(option);
      });
    });
    picker.addEventListener('change', () => {
      const machine = (state.machines || []).find((m) => m.id === picker.value);
      if (!machine) return;
      const detailBits = [machine.condition, machine.year, machine.stock ? `Stock ${machine.stock}` : '']
        .filter(Boolean)
        .join(' · ');
      addLine({ description: machine.name, detail: detailBits, quantity: 1, unit_price: 0 });
      picker.value = '';
    });
    lineTools.appendChild(picker);
    lines.appendChild(lineTools);
    lines.appendChild(totalsBar);
    form.appendChild(lines);

    /* ------------------------------------------------------------ terms */

    const money_ = group('Pricing and terms');
    money_.appendChild(field('currency', 'Currency', 'select', quote.currency, {
      options: CURRENCIES.indexOf(String(quote.currency || '').toUpperCase()) >= 0
        ? CURRENCIES
        : [String(quote.currency || 'GBP').toUpperCase()].concat(CURRENCIES),
    }));
    money_.appendChild(field('taxRate', 'Tax rate %', 'number', quote.tax_rate, { step: '0.01', min: 0 }));
    money_.appendChild(field('validityDays', 'Valid for (days)', 'number', quote.validity_days, { step: '1', min: 1 }));
    money_.appendChild(field('terms', 'Terms', 'textarea', quote.terms, {
      rows: 3, wide: true, placeholder: 'Ex-yard. Payment 30 days from invoice. Delivery by arrangement.',
    }));
    money_.appendChild(field('notes', 'Notes', 'textarea', quote.notes, { rows: 2, wide: true }));

    fields.currency.addEventListener('change', recalc);
    fields.taxRate.addEventListener('input', recalc);
    recalc();

    /* ---------------------------------------------------------- actions */

    const status = el('div', 'form-status');
    const actions = el('div', 'admin-quote-actions');
    const saveBtn = el('button', 'admin-quote-secondary', 'Save draft');
    saveBtn.type = 'button';
    const previewBtn = el('button', 'admin-quote-secondary', 'Preview letterhead');
    previewBtn.type = 'button';
    const sendBtn = el('button', 'btn', quote.sent_at ? 'Send again' : 'Send to customer');
    sendBtn.type = 'submit';
    actions.appendChild(saveBtn);
    actions.appendChild(previewBtn);
    actions.appendChild(sendBtn);
    form.appendChild(status);
    form.appendChild(actions);

    const previewWrap = el('div', 'admin-quote-preview');
    previewWrap.hidden = true;
    const frame = document.createElement('iframe');
    frame.title = 'Quotation preview';
    frame.setAttribute('sandbox', 'allow-modals');
    const printBtn = el('button', 'admin-quote-secondary', 'Print / Save as PDF');
    printBtn.type = 'button';
    printBtn.addEventListener('click', () => {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
      } catch (err) {
        alertBar('This browser would not print the preview. Open the quotation and print the page instead.');
      }
    });
    previewWrap.appendChild(frame);
    previewWrap.appendChild(printBtn);
    form.appendChild(previewWrap);

    detail.appendChild(form);

    /** Exactly what the server is asked to render, store and send. */
    function payload() {
      return {
        quotationId: quote.id || undefined,
        quoteNumber: quote.quote_number || undefined,
        customerName: fields.customerName.value.trim(),
        customerEmail: fields.customerEmail.value.trim(),
        customerCompany: fields.customerCompany.value.trim(),
        customerAddress: fields.customerAddress.value.trim(),
        subject: fields.subject.value.trim(),
        intro: fields.intro.value.trim(),
        currency: fields.currency.value,
        taxRate: Number(fields.taxRate.value) || 0,
        validityDays: Number(fields.validityDays.value) || 30,
        terms: fields.terms.value.trim(),
        notes: fields.notes.value.trim(),
        threadId: quote.thread_id || undefined,
        enquiryId: quote.enquiry_id || undefined,
        lineItems: rows.map((row) => ({
          description: row.description.value.trim(),
          detail: row.detail.value.trim(),
          quantity: Number(row.quantity.value) || 0,
          unit_price: Number(row.unitPrice.value) || 0,
        })),
      };
    }

    function say(message, kind) {
      status.className = 'form-status' + (kind ? ` ${kind}` : '');
      status.textContent = message;
    }

    async function post(path, body) {
      const token = await client.auth.accessToken();
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || `Failed (${res.status})`);
      return data;
    }

    /**
     * A draft is written straight to the table as the signed-in user, the way
     * the rest of this page writes. Only sending has to go through the server.
     */
    saveBtn.addEventListener('click', async () => {
      const body = payload();
      if (!body.customerName) return say('A quotation needs a customer name.', 'bad');
      saveBtn.disabled = true;
      say('Saving\u2026');
      const totalsOf = body.lineItems.reduce((sum, l) => sum + l.quantity * l.unit_price, 0);
      const subtotal = Math.round(totalsOf * 100) / 100;
      const tax = Math.round(subtotal * (body.taxRate / 100) * 100) / 100;
      const record = {
        customer_name: body.customerName,
        customer_email: body.customerEmail,
        customer_company: body.customerCompany || null,
        customer_address: body.customerAddress || null,
        subject: body.subject || 'Quotation',
        intro: body.intro || null,
        line_items: body.lineItems,
        currency: body.currency,
        tax_rate: body.taxRate,
        subtotal,
        tax_amount: tax,
        total: Math.round((subtotal + tax) * 100) / 100,
        terms: body.terms || null,
        notes: body.notes || null,
        validity_days: body.validityDays,
      };
      try {
        if (quote.id) {
          await client.update('quotations', `id=eq.${quote.id}`, record);
          Object.assign(quote, record);
          say('Saved.', 'ok');
        } else {
          const created = await client.insert('quotations', record, '*');
          const row = Array.isArray(created) ? created[0] : created;
          if (row && row.id) {
            state.quotations.unshift(row);
            state.active.quotations = row.id;
            state.quoteDraft = null;
            renderQuotations();
            return;
          }
          say('Saved.', 'ok');
        }
        await refreshQuotations();
      } catch (err) {
        say(err.message, 'bad');
      } finally {
        saveBtn.disabled = false;
      }
    });

    previewBtn.addEventListener('click', async () => {
      previewBtn.disabled = true;
      say('Rendering\u2026');
      try {
        const data = await post('/api/quotations/preview', payload());
        frame.srcdoc = data.html;
        previewWrap.hidden = false;
        say('This is exactly what the customer receives.', 'ok');
        frame.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (err) {
        say(err.message, 'bad');
      } finally {
        previewBtn.disabled = false;
      }
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = payload();
      if (!body.customerEmail) return say('A quotation needs the customer\u2019s email address.', 'bad');
      if (!window.confirm(`Send this quotation to ${body.customerEmail}?`)) return;
      sendBtn.disabled = true;
      say('Sending\u2026');
      try {
        const data = await post('/api/quotations/send', body);
        say(`Sent to ${data.sentTo} as ${data.quoteNumber}.`, 'ok');
        state.active.quotations = data.quotationId;
        state.quoteDraft = null;
        await refreshQuotations();
        // The saved row is now the truth about this quotation, so rebuild from it.
        const detailPane = $('quotation-detail');
        detailPane.dataset.builtFor = '';
        renderQuotations();
        alertBar('');
      } catch (err) {
        say(err.message, 'bad');
      } finally {
        sendBtn.disabled = false;
      }
    });
  }

  async function refreshQuotations() {
    if (!state.quotationsAvailable) return;
    try {
      state.quotations = (await loadQuotations()) || [];
    } catch (err) {
      state.quotationsAvailable = false;
      state.quotations = [];
    }
  }

  /* ---------------------------------------------------------- settings --- */

  const SETTINGS_FIELDS = [
    ['address', 'Yard address', 'text'],
    ['email', 'Email', 'email'],
    ['phone', 'Telephone', 'tel'],
    ['hours', 'Opening hours', 'text'],
  ];

  async function loadSettings() {
    // What the site is actually serving right now, stored value or built-in.
    try {
      state.effective = await (await fetch('/api/site', { headers: { Accept: 'application/json' } })).json();
    } catch (err) {
      state.effective = {};
    }
    try {
      const rows = await client.select('quote_settings', 'select=*&id=eq.default&limit=1');
      state.quoteSettings = rows[0] || {};
    } catch (err) {
      // 0004_quotations.sql is optional. Without it a quotation still renders,
      // carrying only the contact details the site already publishes.
      state.quoteSettings = null;
    }
    try {
      const rows = await client.select('site_settings', 'select=*&id=eq.default&limit=1');
      state.settingsEditable = true;
      state.settings = rows[0] || {};
    } catch (err) {
      // The table arrives with 0001_init.sql. Without it the site keeps the
      // details it was built with; they just cannot be changed from here.
      state.settingsEditable = false;
      state.settings = null;
    }
  }

  function renderSettings() {
    const panel = $('settings-panel');
    // Built once. Rebuilding it would discard whatever is half typed and put
    // the stored values back in the boxes.
    if (panel.dataset.built === '1') return;
    panel.dataset.built = '1';
    panel.textContent = '';

    const head = el('div', 'admin-detail-head');
    head.appendChild(el('h2', null, 'Contact details'));
    panel.appendChild(head);
    panel.appendChild(el('p', 'admin-sub',
      'These appear in the footer, on the contact page and in the enquiry section of the home page. A change here reaches every page on its next load. No redeploy.'));

    if (!state.settingsEditable) {
      panel.appendChild(el('p', 'admin-empty',
        'This database has no site_settings table, so the details stay as the site was built with. Run supabase/migrations/0001_init.sql in the Supabase SQL Editor and reload this page to edit them here.'));
      return;
    }

    const form = el('form', 'admin-settings-form');
    const inputs = {};
    SETTINGS_FIELDS.forEach(([key, label, type]) => {
      const field = el('div', 'field');
      const id = `setting-${key}`;
      const lab = el('label', null, label);
      lab.htmlFor = id;
      const input = document.createElement('input');
      input.type = type;
      input.id = id;
      input.name = key;
      // Show what is live, whether it came from this table or the build.
      input.value = (state.settings && state.settings[key]) || (state.effective && state.effective[key]) || '';
      input.placeholder = 'Leave blank to use the value the site was built with';
      inputs[key] = input;
      field.appendChild(lab);
      field.appendChild(input);
      form.appendChild(field);
    });

    const status = el('div', 'form-status');
    const save = el('button', 'btn', 'Save changes');
    save.type = 'submit';
    form.appendChild(status);
    form.appendChild(save);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      status.className = 'form-status';
      status.textContent = '';
      const patch = { updated_at: new Date().toISOString() };
      SETTINGS_FIELDS.forEach(([key]) => {
        patch[key] = inputs[key].value.trim() || null;
      });
      try {
        await client.update('site_settings', 'id=eq.default', patch);
        state.settings = Object.assign({}, state.settings, patch);
        status.className = 'form-status ok';
        status.textContent = 'Saved. Every page picks these up on its next load.';
      } catch (err) {
        status.className = 'form-status bad';
        status.textContent = err.message;
      } finally {
        save.disabled = false;
      }
    });

    panel.appendChild(form);
    panel.appendChild(letterheadBlock());
    panel.appendChild(deploymentBlock());
  }

  /**
   * The letterhead a quotation is sent on.
   *
   * Separate from the contact details above, and stored in its own table,
   * because GET /api/site serves those publicly and a bank account number must
   * not be. These values leave the building only inside a quotation.
   */
  const LETTERHEAD_FIELDS = [
    ['legal_name', 'Registered name', 'text', 'As it appears on the certificate of incorporation'],
    ['reg_number', 'Company number', 'text', ''],
    ['vat_number', 'VAT number', 'text', ''],
    ['default_currency', 'Default currency', 'text', 'GBP'],
    ['default_tax_rate', 'Default tax rate %', 'number', '0'],
    ['signature_name', 'Signed by', 'text', 'The name at the foot of the letter'],
    ['signature_role', 'Title', 'text', 'Sales Manager'],
    ['bank_details', 'Payment details', 'textarea', 'Bank, account name, number, sort code or IBAN'],
    ['default_terms', 'Standard terms', 'textarea', 'Pre-filled into every new quotation'],
  ];

  function letterheadBlock() {
    const wrap = el('section', 'admin-settings-block');
    wrap.appendChild(el('h2', null, 'Quotation letterhead'));
    wrap.appendChild(el('p', 'admin-sub',
      'Printed at the head and foot of every quotation, beside the contact details above. '
      + 'Nothing here is published on the site.'));

    if (!state.quoteSettings) {
      wrap.appendChild(el('p', 'admin-empty',
        'This database has no quote_settings table. Run supabase/migrations/0004_quotations.sql in the '
        + 'Supabase SQL Editor and reload this page to compose and send quotations.'));
      return wrap;
    }

    const form = el('form', 'admin-settings-form');
    const inputs = {};
    LETTERHEAD_FIELDS.forEach(([key, label, type, hint]) => {
      const field = el('div', 'field');
      const id = `letterhead-${key}`;
      const lab = el('label', null, label);
      lab.htmlFor = id;
      const input = type === 'textarea' ? document.createElement('textarea') : document.createElement('input');
      if (type === 'textarea') input.rows = 3;
      else input.type = type;
      if (type === 'number') { input.step = '0.01'; input.min = '0'; }
      input.id = id;
      input.name = key;
      const stored = state.quoteSettings[key];
      input.value = stored == null ? '' : String(stored);
      if (hint) input.placeholder = hint;
      inputs[key] = input;
      field.appendChild(lab);
      field.appendChild(input);
      form.appendChild(field);
    });

    const status = el('div', 'form-status');
    const save = el('button', 'btn', 'Save letterhead');
    save.type = 'submit';
    form.appendChild(status);
    form.appendChild(save);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      status.className = 'form-status';
      status.textContent = '';
      const patch = { updated_at: new Date().toISOString() };
      LETTERHEAD_FIELDS.forEach(([key, , type]) => {
        const value = inputs[key].value.trim();
        if (key === 'default_tax_rate') patch[key] = Number(value) || 0;
        else if (key === 'default_currency') patch[key] = (value || 'GBP').toUpperCase();
        else patch[key] = value || null;
      });
      try {
        await client.update('quote_settings', 'id=eq.default', patch);
        state.quoteSettings = Object.assign({}, state.quoteSettings, patch);
        status.className = 'form-status ok';
        status.textContent = 'Saved. The next quotation carries these.';
      } catch (err) {
        status.className = 'form-status bad';
        status.textContent = err.message;
      } finally {
        save.disabled = false;
      }
    });

    wrap.appendChild(form);
    return wrap;
  }

  /**
   * How this deployment is put together, stated plainly and out of the way.
   *
   * There is nothing to act on here most of the time; it is the answer to
   * "where do the forms actually go", which is the question that is expensive
   * to work out from the outside once something looks wrong.
   */
  function deploymentBlock() {
    const wrap = el('section', 'admin-deployment');
    wrap.appendChild(el('h2', null, 'Deployment'));

    const line = (label, text) => {
      const row = el('div', 'row');
      row.appendChild(el('div', 'k', label));
      row.appendChild(el('div', 'val', text));
      wrap.appendChild(row);
    };

    if (!state.health || !state.health.config) {
      wrap.appendChild(el('p', 'admin-sub', 'The server did not answer /api/health, so there is nothing to report here.'));
      return wrap;
    }

    const cfg = state.health.config;
    line('Enquiries and applications', browserFilesForms()
      ? 'Filed by the visitor\'s browser, under row level security. This needs '
        + 'supabase/migrations/0003_public_forms.sql. Set SUPABASE_SERVICE_ROLE_KEY on the '
        + 'deployment if you would rather the server did it.'
      : 'Written by the server with its service-role key.');
    line('Live chat', 'Written by the visitor\'s browser under an anonymous login, with the server as a fallback.');
    line('Enquiry notifications', cfg.resendApiKey && cfg.formTo
      ? 'Emailed as well as filed here.'
      : 'Not set up, so this desk is the only copy. Set RESEND_API_KEY and FORM_TO to have them emailed too.');
    line('Inbound mail', cfg.mailboxAddress ? 'Received into the Email tab.' : 'Not set up.');

    return wrap;
  }

  function render() {
    document.querySelectorAll('[data-panel]').forEach((panel) => {
      panel.hidden = panel.getAttribute('data-panel') !== state.tab;
    });
    document.querySelectorAll('.admin-tab').forEach((tab) => {
      const on = tab.getAttribute('data-tab') === state.tab;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', String(on));
    });
    if (state.tab === 'enquiries') renderEnquiries();
    if (state.tab === 'applications') renderApplications();
    if (state.tab === 'chat') renderChat();
    if (state.tab === 'email') renderEmail();
    if (state.tab === 'quotations') renderQuotations();
    if (state.tab === 'settings') renderSettings();
    tallies();
  }

  /* ------------------------------------------------------------- fetch --- */

  async function refreshLists() {
    try {
      const [enquiries, sessions] = await Promise.all([loadEnquiries(), loadSessions()]);
      state.enquiries = (enquiries || []).filter(
        (row) => !String(row.service || '').startsWith(APPLICATION_MARKER)
      );
      state.sessions = sessions || [];
      try {
        state.applications = (await loadApplications()) || [];
      } catch (err) {
        // The table arrives with 0001_init.sql; a database built before it
        // simply has no applications rather than a broken dashboard.
        state.applications = [];
      }
      if (state.emailAvailable) {
        try {
          state.threads = (await loadThreads()) || [];
        } catch (err) {
          // 0002_email.sql is optional; a site not receiving mail has no tables.
          state.emailAvailable = false;
          state.threads = [];
        }
      }
      if (state.quotationsAvailable) await refreshQuotations();
      if (state.settings === null && state.settingsEditable) await loadSettings();
      alertBar('');
    } catch (err) {
      alertBar(err.message);
    }
    render();
  }

  async function refreshThread() {
    try {
      if (state.tab === 'chat' && state.active.chat) {
        state.messages = (await loadMessages(state.active.chat)) || [];
      } else if (state.tab === 'email' && state.active.email && state.emailAvailable) {
        state.mail = (await loadMail(state.active.email)) || [];
      } else {
        return;
      }
      render();
    } catch (err) {
      alertBar(err.message);
    }
  }

  /* -------------------------------------------------------------- boot --- */

  async function isAdmin(user) {
    if (!user || user.is_anonymous) return false;
    const rows = await client.select('admins', `select=user_id&user_id=eq.${user.id}&limit=1`);
    return rows.length > 0;
  }

  function wire() {
    document.querySelectorAll('.admin-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.tab = tab.getAttribute('data-tab');
        render();
        refreshThread();
      });
    });

    $('admin-signout').addEventListener('click', async () => {
      await client.auth.signOut();
      window.location.reload();
    });

    $('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = $('login-btn');
      const error = $('login-error');
      error.textContent = '';
      button.disabled = true;
      try {
        await client.auth.signInWithPassword($('login-email').value.trim(), $('login-password').value);
        await enter();
      } catch (err) {
        error.textContent = err.message;
      } finally {
        button.disabled = false;
      }
    });

    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (screens.shell.hidden) return;
      // Never rebuild the page under someone's cursor. Refreshing while a
      // field has focus replaces the element being typed into, which reads as
      // the text vanishing, or as a value you just deleted coming back.
      if (isTyping()) return;
      refreshLists();
      refreshThread();
    }, POLL_MS);
  }

  /** Decide which screen the current session earns. */
  async function enter() {
    const token = await client.auth.accessToken();
    const user = client.auth.user();
    if (!token || !user) return show('login');

    let admin = false;
    try {
      admin = await isAdmin(user);
    } catch (err) {
      $('login-note').textContent = err.message;
      return show('login');
    }

    if (!admin) {
      $('login-note').textContent =
        'That account is not on the admin list. Grant it by running supabase/grant-admin.sql with this address, or sign in with a different account.';
      await client.auth.signOut();
      return show('login');
    }

    $('admin-who').textContent = user.email || '';
    show('shell');
    // What the running server can actually see. Read once: it only changes
    // when the deployment's environment does.
    try {
      const res = await fetch('/api/health', { headers: { Accept: 'application/json' } });
      if (res.ok) state.health = await res.json();
    } catch (err) {
      // The desk works without it; it just cannot explain an empty tab.
    }
    await refreshLists();
    await refreshThread();
  }

  /** Say which value is missing and what the server would accept for it. */
  function explainUnconfigured(cfg, reason) {
    const target = $('admin-missing');
    if (!target) return show('unconfigured');
    target.textContent = '';

    if (reason) {
      target.appendChild(el('p', 'admin-note', reason));
      return show('unconfigured');
    }

    (cfg.missing || []).forEach((item) => {
      const p = el('p', 'admin-note');
      p.appendChild(document.createTextNode(
        item.value === 'supabaseUrl'
          ? 'The project URL is not set on this deployment. Accepted names: '
          : 'The browser key is not set on this deployment. Accepted names: '
      ));
      (item.accepts || []).forEach((name, i) => {
        if (i) p.appendChild(document.createTextNode(', '));
        p.appendChild(el('code', null, name));
      });
      p.appendChild(document.createTextNode('.'));
      target.appendChild(p);
    });

    if (!(cfg.missing || []).length) {
      target.appendChild(el('p', 'admin-note', 'The server did not return a Supabase URL or browser key.'));
    }
    return show('unconfigured');
  }

  async function boot() {
    let cfg = {};
    try {
      const res = await fetch('/api/public-config', { headers: { Accept: 'application/json' } });
      if (!res.ok) return explainUnconfigured(cfg, `The API answered ${res.status} for /api/public-config.`);
      cfg = await res.json();
    } catch (err) {
      return explainUnconfigured(cfg, 'The API could not be reached from this page.');
    }
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) return explainUnconfigured(cfg);

    client = window.VmaxSupabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      // Its own key, so a member of staff signing in here does not displace
      // the anonymous session the chat widget uses on the public pages.
      storageKey: 'vmax-admin-auth',
    });

    wire();
    await enter();
  }

  boot();
})();

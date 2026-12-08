(function () {
  const PASSCODE_STORAGE_KEY = 'sulitzilla_paylink_passcode';
  const STAFF_STORAGE_KEY = 'sulitzilla_paylink_staff';

  const gateView = document.getElementById('gateView');
  const appView = document.getElementById('appView');
  const lockBtn = document.getElementById('lockBtn');

  const gateForm = document.getElementById('gateForm');
  const passcodeInput = document.getElementById('passcodeInput');
  const rememberCheck = document.getElementById('rememberCheck');
  const gateError = document.getElementById('gateError');
  const unlockBtn = document.getElementById('unlockBtn');

  const resultCard = document.getElementById('resultCard');
  const resAmount = document.getElementById('resAmount');
  const resMeta = document.getElementById('resMeta');
  const resRef = document.getElementById('resRef');
  const resUrl = document.getElementById('resUrl');
  const copyLinkBtn = document.getElementById('copyLinkBtn');
  const copyMsgBtn = document.getElementById('copyMsgBtn');
  const openLinkBtn = document.getElementById('openLinkBtn');

  const capNote = document.getElementById('capNote');
  const createForm = document.getElementById('createForm');
  const staffGrid = document.getElementById('staffGrid');
  const staffOtherInput = document.getElementById('staffOtherInput');
  const amountInput = document.getElementById('amountInput');
  const amountHint = document.getElementById('amountHint');
  const itemInput = document.getElementById('itemInput');
  const customerInput = document.getElementById('customerInput');
  const createError = document.getElementById('createError');
  const createBtn = document.getElementById('createBtn');

  const refreshBtn = document.getElementById('refreshBtn');
  const filterBar = document.getElementById('filterBar');
  const listError = document.getElementById('listError');
  const linksList = document.getElementById('linksList');

  let passcode = '';
  let maxAmountPhp = 100000;
  let minAmountPhp = 1;
  let staffChoices = ['Dhez', 'Fretz', 'Alyssa', 'Dru'];
  let selectedStaff = '';
  let lastCreated = null;
  let confirmingArchiveId = null;
  let allLinks = [];
  let activeFilter = 'all';

  function peso(n) {
    return '₱' + Number(n || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function manilaYmd(ms) {
    return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
  }

  function formatManilaDateTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const time = d.toLocaleTimeString('en-US', {
      timeZone: 'Asia/Manila',
      hour: 'numeric',
      minute: '2-digit',
    });
    if (manilaYmd(ms) === manilaYmd(Date.now())) {
      return 'Today · ' + time;
    }
    const nowYear = new Date().toLocaleDateString('en-US', { timeZone: 'Asia/Manila', year: 'numeric' });
    const itemYear = d.toLocaleDateString('en-US', { timeZone: 'Asia/Manila', year: 'numeric' });
    const dateOpts = {
      timeZone: 'Asia/Manila',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    };
    if (itemYear !== nowYear) dateOpts.year = 'numeric';
    const dayStr = d.toLocaleDateString('en-US', dateOpts);
    return dayStr + ' · ' + time;
  }

  function showError(el, msg) {
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.hidden = false;
      el.textContent = msg;
    }
  }

  async function api(path, options) {
    const opts = Object.assign({ method: 'GET' }, options);
    const headers = Object.assign({}, opts.headers || {}, {
      'x-staff-passcode': passcode,
    });
    if (opts.body && typeof opts.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch('/api/pay-link' + path, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Request failed');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function savePasscode(code, remember) {
    passcode = code;
    try {
      sessionStorage.setItem(PASSCODE_STORAGE_KEY, code);
      if (remember) localStorage.setItem(PASSCODE_STORAGE_KEY, code);
      else localStorage.removeItem(PASSCODE_STORAGE_KEY);
    } catch (_) {}
  }

  function loadSavedPasscode() {
    try {
      return sessionStorage.getItem(PASSCODE_STORAGE_KEY) || localStorage.getItem(PASSCODE_STORAGE_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function clearSavedPasscode() {
    passcode = '';
    try {
      sessionStorage.removeItem(PASSCODE_STORAGE_KEY);
      localStorage.removeItem(PASSCODE_STORAGE_KEY);
    } catch (_) {}
  }

  function renderStaffButtons() {
    staffGrid.innerHTML = '';
    const saved = (function () {
      try { return localStorage.getItem(STAFF_STORAGE_KEY) || ''; } catch (_) { return ''; }
    })();
    if (!selectedStaff && saved) selectedStaff = saved;

    const choices = staffChoices.concat(['Other']);
    const isCustom = selectedStaff && !staffChoices.includes(selectedStaff);

    choices.forEach((name) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'staff-btn';
      btn.textContent = name;
      const active = name === 'Other' ? isCustom : selectedStaff === name;
      if (active) btn.classList.add('active');
      btn.addEventListener('click', () => {
        if (name === 'Other') {
          selectedStaff = staffOtherInput.value.trim() || '__other__';
          staffOtherInput.hidden = false;
          staffOtherInput.focus();
        } else {
          selectedStaff = name;
          staffOtherInput.hidden = true;
          try { localStorage.setItem(STAFF_STORAGE_KEY, name); } catch (_) {}
        }
        renderStaffButtons();
      });
      staffGrid.appendChild(btn);
    });

    if (isCustom) {
      staffOtherInput.hidden = false;
      if (selectedStaff !== '__other__' && !staffOtherInput.value) {
        staffOtherInput.value = selectedStaff;
      }
    }
  }

  function getStaffName() {
    if (!staffOtherInput.hidden) {
      const v = staffOtherInput.value.trim();
      if (v) {
        try { localStorage.setItem(STAFF_STORAGE_KEY, v); } catch (_) {}
      }
      return v;
    }
    return selectedStaff && selectedStaff !== '__other__' ? selectedStaff : '';
  }

  function parseAmount(str) {
    const cleaned = String(str || '').replace(/[,₱\s]/g, '');
    if (!cleaned) return NaN;
    return Number(cleaned);
  }

  function updateAmountHint() {
    const val = parseAmount(amountInput.value);
    if (!amountInput.value.trim()) {
      amountHint.className = 'field-hint';
      amountHint.textContent = 'Between ₱' + minAmountPhp + ' and ₱' + maxAmountPhp.toLocaleString('en-US');
      return;
    }
    if (!Number.isFinite(val) || val < minAmountPhp) {
      amountHint.className = 'field-hint over';
      amountHint.textContent = 'Enter at least ₱' + minAmountPhp + '.';
      return;
    }
    if (val > maxAmountPhp) {
      amountHint.className = 'field-hint over';
      amountHint.textContent = 'Over the ₱' + maxAmountPhp.toLocaleString('en-US') + ' limit.';
      return;
    }
    amountHint.className = 'field-hint';
    amountHint.textContent = 'Customer pays ' + peso(val);
  }

  async function copyText(text, btn, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const prev = btn.textContent;
    btn.textContent = 'Copied!';
    btn.disabled = true;
    setTimeout(() => {
      btn.textContent = defaultLabel || prev;
      btn.disabled = false;
    }, 1500);
  }

  function customerMessage(link) {
    const parts = [];
    if (link.customer) parts.push('Hi ' + link.customer + '!');
    parts.push('Here is your PayMongo payment link for ' + link.item + ' (' + peso(link.amountPhp) + '):');
    parts.push(link.checkoutUrl);
    parts.push('Please let us know once paid. Thank you!');
    return parts.join('\n');
  }

  function showResult(link) {
    lastCreated = link;
    resAmount.textContent = peso(link.amountPhp);
    const metaParts = [link.item];
    if (link.customer) metaParts.push(link.customer);
    if (link.staff) metaParts.push('by ' + link.staff);
    resMeta.textContent = metaParts.join(' · ');
    resRef.textContent = link.referenceNumber || '';
    resUrl.value = link.checkoutUrl;
    openLinkBtn.href = link.checkoutUrl;
    resultCard.hidden = false;
    resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function renderFilters() {
    const counts = { all: allLinks.length, paid: 0, failed: 0, unpaid: 0 };
    allLinks.forEach((l) => {
      if (l.status === 'paid') counts.paid += 1;
      else if (l.status === 'failed') counts.failed += 1;
      else if (l.status === 'unpaid') counts.unpaid += 1;
    });

    const defs = [
      { key: 'all', label: 'All (' + counts.all + ')' },
      { key: 'paid', label: 'Successful (' + counts.paid + ')' },
      { key: 'failed', label: 'Failed (' + counts.failed + ')' },
      { key: 'unpaid', label: 'Unpaid (' + counts.unpaid + ')' },
    ];

    filterBar.innerHTML = '';
    defs.forEach((f) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'filter-btn' + (activeFilter === f.key ? ' active' : '');
      btn.textContent = f.label;
      btn.addEventListener('click', () => {
        activeFilter = f.key;
        renderFilters();
        renderLinks();
      });
      filterBar.appendChild(btn);
    });
  }

  function renderLinks() {
    linksList.innerHTML = '';
    const filtered = activeFilter === 'all'
      ? allLinks
      : allLinks.filter((l) => l.status === activeFilter);

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = activeFilter === 'all'
        ? 'No payment links found yet.'
        : 'No links with this status.';
      linksList.appendChild(empty);
      return;
    }

    filtered.forEach((link) => {
      const card = document.createElement('div');
      card.className = 'link-item';

      const top = document.createElement('div');
      top.className = 'link-item-top';

      const amounts = document.createElement('div');
      amounts.className = 'link-item-amounts';

      const amt = document.createElement('span');
      amt.className = 'link-item-amount';
      amt.textContent = peso(link.amountPhp);
      amounts.appendChild(amt);

      if (link.status === 'paid' && link.feePhp != null) {
        const fee = document.createElement('span');
        fee.className = 'link-item-fee';
        fee.textContent = 'Fee: −' + peso(link.feePhp);
        amounts.appendChild(fee);

        if (link.netPhp != null) {
          const net = document.createElement('span');
          net.className = 'link-item-net';
          net.textContent = 'Net: ' + peso(link.netPhp);
          amounts.appendChild(net);
        }
      }

      const badge = document.createElement('span');
      if (link.status === 'paid') {
        badge.className = 'pill pill-paid';
        badge.textContent = 'Successful';
      } else if (link.status === 'failed') {
        badge.className = 'pill pill-failed';
        badge.textContent = 'Failed';
      } else if (link.status === 'archived') {
        badge.className = 'pill pill-archived';
        badge.textContent = 'Cancelled';
      } else {
        badge.className = 'pill pill-unpaid';
        badge.textContent = 'Unpaid';
      }

      top.appendChild(amounts);
      top.appendChild(badge);
      card.appendChild(top);

      const desc = document.createElement('div');
      desc.className = 'link-item-desc';
      const hasCustomerInDesc = link.customer && link.item.toLowerCase().includes(link.customer.toLowerCase());
      desc.textContent = link.item + (link.customer && !hasCustomerInDesc ? ' — ' + link.customer : '');
      card.appendChild(desc);

      if (link.status === 'failed' && link.failedMessage) {
        const failBox = document.createElement('div');
        failBox.className = 'link-item-fail';
        failBox.textContent = (link.paymentMethod ? link.paymentMethod + ': ' : '') + link.failedMessage;
        card.appendChild(failBox);
      }

      const meta = document.createElement('div');
      meta.className = 'link-item-meta';
      const metaItems = [];
      if (link.staff) metaItems.push('By ' + link.staff);
      if (link.createdAt) metaItems.push(formatManilaDateTime(link.createdAt));
      if (link.referenceNumber) metaItems.push('Ref ' + link.referenceNumber);
      if (link.status === 'paid' && link.paymentMethod) metaItems.push(link.paymentMethod);
      if (link.status === 'paid' && link.paidAt) metaItems.push('Paid ' + formatManilaDateTime(link.paidAt));
      metaItems.forEach((txt) => {
        const s = document.createElement('span');
        s.textContent = txt;
        meta.appendChild(s);
      });
      card.appendChild(meta);

      if (link.status === 'unpaid' || link.status === 'failed') {
        const actions = document.createElement('div');
        actions.className = 'link-item-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-secondary btn-sm';
        copyBtn.textContent = 'Copy link';
        copyBtn.addEventListener('click', () => copyText(link.checkoutUrl, copyBtn, 'Copy link'));
        actions.appendChild(copyBtn);

        const msgBtn = document.createElement('button');
        msgBtn.type = 'button';
        msgBtn.className = 'btn btn-secondary btn-sm';
        msgBtn.textContent = 'Copy message';
        msgBtn.addEventListener('click', () => copyText(customerMessage(link), msgBtn, 'Copy message'));
        actions.appendChild(msgBtn);

        if (confirmingArchiveId === link.id) {
          const ask = document.createElement('span');
          ask.className = 'confirm-text';
          ask.textContent = 'Cancel this link?';
          actions.appendChild(ask);

          const yesBtn = document.createElement('button');
          yesBtn.type = 'button';
          yesBtn.className = 'btn btn-danger btn-sm';
          yesBtn.textContent = 'Yes, cancel';
          yesBtn.addEventListener('click', async () => {
            yesBtn.disabled = true;
            try {
              await api('/links/' + encodeURIComponent(link.id) + '/archive', { method: 'POST' });
              confirmingArchiveId = null;
              await loadLinks(false);
            } catch (err) {
              showError(listError, err.message);
              yesBtn.disabled = false;
            }
          });
          actions.appendChild(yesBtn);

          const noBtn = document.createElement('button');
          noBtn.type = 'button';
          noBtn.className = 'btn btn-secondary btn-sm';
          noBtn.textContent = 'Keep';
          noBtn.addEventListener('click', () => {
            confirmingArchiveId = null;
            renderLinks();
          });
          actions.appendChild(noBtn);
        } else {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn btn-danger-outline btn-sm';
          cancelBtn.textContent = 'Cancel link';
          cancelBtn.addEventListener('click', () => {
            confirmingArchiveId = link.id;
            renderLinks();
          });
          actions.appendChild(cancelBtn);
        }

        card.appendChild(actions);
      }

      linksList.appendChild(card);
    });
  }

  async function loadLinks(showSpinner) {
    showError(listError, '');
    if (showSpinner) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = 'Refreshing…';
    }
    try {
      const data = await api('/links');
      allLinks = data.links || [];
      renderFilters();
      renderLinks();
    } catch (err) {
      if (err.status === 401) {
        lockApp('Session expired. Please enter the passcode again.');
        return;
      }
      showError(listError, err.message);
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Refresh status';
    }
  }

  function lockApp(message) {
    clearSavedPasscode();
    appView.hidden = true;
    lockBtn.hidden = true;
    gateView.hidden = false;
    resultCard.hidden = true;
    passcodeInput.value = '';
    showError(gateError, message || '');
    passcodeInput.focus();
  }

  async function tryUnlock(code, remember, silent) {
    passcode = code;
    if (!silent) {
      unlockBtn.disabled = true;
      unlockBtn.textContent = 'Checking…';
      showError(gateError, '');
    }
    try {
      const cfg = await api('/auth', { method: 'POST' });
      minAmountPhp = cfg.minAmountPhp || 1;
      maxAmountPhp = cfg.maxAmountPhp || 100000;
      if (Array.isArray(cfg.staffChoices) && cfg.staffChoices.length) {
        staffChoices = cfg.staffChoices;
      }
      savePasscode(code, remember);
      capNote.textContent = 'Max ₱' + maxAmountPhp.toLocaleString('en-US') + ' per link';
      updateAmountHint();
      renderStaffButtons();
      gateView.hidden = true;
      appView.hidden = false;
      lockBtn.hidden = false;
      await loadLinks(false);
      return true;
    } catch (err) {
      clearSavedPasscode();
      if (!silent) {
        showError(gateError, err.message || 'Wrong passcode.');
      }
      return false;
    } finally {
      if (!silent) {
        unlockBtn.disabled = false;
        unlockBtn.textContent = 'Unlock';
      }
    }
  }

  gateForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = passcodeInput.value.trim();
    if (!code) return;
    await tryUnlock(code, rememberCheck.checked, false);
  });

  lockBtn.addEventListener('click', () => lockApp(''));

  amountInput.addEventListener('input', updateAmountHint);

  copyLinkBtn.addEventListener('click', () => {
    if (lastCreated) copyText(lastCreated.checkoutUrl, copyLinkBtn, 'Copy link');
  });

  copyMsgBtn.addEventListener('click', () => {
    if (lastCreated) copyText(customerMessage(lastCreated), copyMsgBtn, 'Copy message for customer');
  });

  refreshBtn.addEventListener('click', () => loadLinks(true));

  createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    showError(createError, '');

    const staff = getStaffName();
    if (!staff) {
      showError(createError, 'Please pick your name under "Created by".');
      return;
    }
    const amount = parseAmount(amountInput.value);
    if (!Number.isFinite(amount) || amount < minAmountPhp) {
      showError(createError, 'Please enter an amount of at least ₱' + minAmountPhp + '.');
      amountInput.focus();
      return;
    }
    if (amount > maxAmountPhp) {
      showError(createError, 'Maximum amount per link is ₱' + maxAmountPhp.toLocaleString('en-US') + '.');
      amountInput.focus();
      return;
    }
    const item = itemInput.value.trim();
    if (!item) {
      showError(createError, 'Please enter the item or payment description.');
      itemInput.focus();
      return;
    }
    const customer = customerInput.value.trim();
    if (!customer) {
      showError(createError, 'Please enter the customer name.');
      customerInput.focus();
      return;
    }

    createBtn.disabled = true;
    createBtn.textContent = 'Creating link…';
    try {
      const data = await api('/links', {
        method: 'POST',
        body: { amount, item, customer, staff },
      });
      showResult(data.link);
      amountInput.value = '';
      itemInput.value = '';
      customerInput.value = '';
      updateAmountHint();
      await loadLinks(false);
    } catch (err) {
      if (err.status === 401) {
        lockApp('Session expired. Please enter the passcode again.');
        return;
      }
      showError(createError, err.message || 'Could not create link.');
    } finally {
      createBtn.disabled = false;
      createBtn.textContent = 'Create Payment Link';
    }
  });

  // Auto-unlock if passcode was saved in this browser
  const saved = loadSavedPasscode();
  if (saved) {
    tryUnlock(saved, Boolean(localStorage.getItem(PASSCODE_STORAGE_KEY)), true);
  }
})();

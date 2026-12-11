/**
 * Works out where one installment customer stands on a given day: what is due, paid, late, and the penalty so far.
 * Used by the /installments/ page (window.InstallmentPlan) and by node checks (module.exports).
 */
(function (root) {
  var PENALTY_PER_WEEK = 150;
  var PENALTY_MAX_WEEKS = 8;
  var DAY_MS = 86400000;
  var RECENT_PAYMENT_DAYS = 30;

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function parseDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  }

  function toIso(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }

  function lastDayOfMonth(y, m) {
    return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  }

  /** Every due date with its amount; the last one is whatever is left so the plan adds up to the price exactly. */
  function schedule(c) {
    var months = Number(c.months) || 0;
    var first = parseDate(c.firstDue);
    if (!months || Number.isNaN(first)) return [];
    var financed = round2((Number(c.total) || 0) - (Number(c.down) || 0));
    var monthly = Number(c.monthly) || round2(financed / months);
    var start = new Date(first);
    var y = start.getUTCFullYear();
    var m0 = start.getUTCMonth();
    var firstDay = start.getUTCDate();
    var out = [];
    var sum = 0;
    for (var i = 0; i < months; i++) {
      var mm = m0 + i;
      var yy = y + Math.floor(mm / 12);
      var mi = ((mm % 12) + 12) % 12;
      var last = lastDayOfMonth(yy, mi);
      var day;
      if (c.dueDay === 'end') day = last;
      else day = Math.min(Number(c.dueDay) || firstDay, last);
      if (i === 0) day = firstDay;
      var amount = i === months - 1 ? round2(financed - sum) : Math.min(monthly, round2(financed - sum));
      if (amount < 0) amount = 0;
      sum = round2(sum + amount);
      out.push({ date: toIso(Date.UTC(yy, mi, day)), amount: amount });
    }
    return out;
  }

  /**
   * status: 'paid' | 'late' | 'recent' | 'soon' | 'ok' | 'noplan'
   * 'recent' = behind on past due dates but paid something in the last 30 days: not called late, but overdue and penalty still count.
   * today: 'YYYY-MM-DD' (defaults to the Philippines date).
   */
  function summarize(c, today) {
    today = today || phToday();
    var todayMs = parseDate(today);
    var total = Number(c.total) || 0;
    var down = Number(c.down) || 0;
    var payments = Array.isArray(c.payments) ? c.payments : [];
    var paid = round2(payments.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0));
    var penaltiesAdded = round2((Array.isArray(c.penalties) ? c.penalties : []).reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0));
    var remaining = Math.max(0, round2(total - down - paid + penaltiesAdded));
    var lastPayment = payments.length ? payments[payments.length - 1] : null;
    var sched = schedule(c);
    var res = {
      paid: paid,
      penaltiesAdded: penaltiesAdded,
      remaining: remaining,
      schedule: sched,
      dueSoFar: 0,
      overdue: 0,
      lateSince: '',
      daysLate: 0,
      missed: 0,
      penalty: 0,
      nextDue: null,
      planEnd: sched.length ? sched[sched.length - 1].date : '',
      lastPayment: lastPayment,
      daysSinceLastPayment: lastPayment ? Math.round((todayMs - parseDate(lastPayment.date)) / DAY_MS) : null,
      status: 'ok',
    };
    if (remaining <= 0) {
      res.status = 'paid';
      return res;
    }
    if (!sched.length) {
      res.status = 'noplan';
      return res;
    }
    var cum = 0;
    var covered = paid;
    for (var i = 0; i < sched.length; i++) {
      var d = parseDate(sched[i].date);
      cum = round2(cum + sched[i].amount);
      if (d < todayMs) {
        res.dueSoFar = cum;
        if (covered + 0.01 < cum) {
          res.missed += 1;
          if (!res.lateSince) res.lateSince = sched[i].date;
        }
      } else if (!res.nextDue && covered + 0.01 < cum) {
        res.nextDue = { date: sched[i].date, amount: round2(Math.min(sched[i].amount, cum - covered)) };
      }
    }
    res.overdue = Math.max(0, round2(res.dueSoFar - paid));
    if (res.overdue > 0.5) {
      res.status = 'late';
      res.daysLate = Math.round((todayMs - parseDate(res.lateSince)) / DAY_MS);
      if (!c.noPenalty) res.penalty = Math.min(PENALTY_MAX_WEEKS, Math.floor(res.daysLate / 7)) * PENALTY_PER_WEEK;
      if (res.daysSinceLastPayment != null && res.daysSinceLastPayment >= 0 && res.daysSinceLastPayment <= RECENT_PAYMENT_DAYS) res.status = 'recent';
    } else {
      res.overdue = 0;
      res.missed = 0;
      res.lateSince = '';
      if (res.nextDue && parseDate(res.nextDue.date) - todayMs <= 7 * DAY_MS) res.status = 'soon';
    }
    return res;
  }

  function phToday() {
    return toIso(Date.now() + 8 * 3600000);
  }

  var api = {
    schedule: schedule,
    summarize: summarize,
    phToday: phToday,
    parseDate: parseDate,
    PENALTY_PER_WEEK: PENALTY_PER_WEEK,
    PENALTY_MAX_WEEKS: PENALTY_MAX_WEEKS,
    RECENT_PAYMENT_DAYS: RECENT_PAYMENT_DAYS,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.InstallmentPlan = api;
})(this);

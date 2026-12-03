// Shared by the page (app.js) and the service worker (sw.js). Classic script.
(function (root) {
  const HOUR = 3600e3;
  // Reminder thresholds, in hours before an event ends.
  const THRESHOLDS = [72, 24, 3];

  function remainingLabel(ms) {
    if (ms <= 0) return '終了';
    const h = Math.floor(ms / HOUR);
    if (h >= 24) return `あと${Math.floor(h / 24)}日${h % 24 ? `${h % 24}時間` : ''}`;
    if (h >= 1) return `あと${h}時間`;
    return `あと${Math.max(1, Math.floor(ms / 60e3))}分`;
  }

  // An event that bundles several deadlines (one article = one event) counts down
  // to the next one that has not passed yet, so nothing inside it ends unnoticed.
  // Deadlines the user already completed (done["id~endMs"]) are skipped.
  // Returns { end (ms), label, last, key } where last = this is the event's final deadline
  // and key is what marks this deadline done.
  function nextDeadline(ev, now, done) {
    const final = Date.parse(ev.end);
    for (const d of ev.deadlines || []) {
      const end = Date.parse(d.end);
      const key = deadlineKey(ev, end);
      if (end > now && end < final && !(done && done[key])) return { end, label: d.label || '', last: false, key };
    }
    return { end: final, label: '', last: true, key: ev.id };
  }
  const deadlineKey = (ev, endMs) => `${ev.id}~${endMs}`;

  // Returns { due: [{event, hours}], notified } where `notified` is the updated map.
  // Only the tightest newly-crossed threshold fires, so opening the app after a
  // long break produces one reminder per event instead of three.
  function collectDue(events, state, now) {
    const notified = Object.assign({}, state.notified);
    const enabled = (state.notify && state.notify.hours) || THRESHOLDS;
    const due = [];
    for (const ev of events) {
      if (state.done && state.done[ev.id]) continue;
      if (state.hiddenEv && state.hiddenEv[ev.id]) continue;
      if (state.hiddenGames && state.hiddenGames[ev.game]) continue;
      if (state.cats && state.cats[ev.cat] === false) continue;
      if (state.rewardOnly && !ev.reward) continue;
      const next = nextDeadline(ev, now, state.done);
      const left = next.end - now;
      if (left <= 0 || Date.parse(ev.start) > now) continue;
      const crossed = enabled.filter((h) => left <= h * HOUR);
      if (!crossed.length) continue;
      const tightest = Math.min(...crossed);
      // Each intermediate deadline gets its own reminders ("id~endMs:hours").
      const key = next.key;
      const fresh = !notified[`${key}:${tightest}`];
      for (const h of crossed) notified[`${key}:${h}`] = 1;
      if (fresh) due.push({ event: ev, hours: tightest, left, label: next.label });
    }
    due.sort((a, b) => a.left - b.left);
    return { due, notified };
  }

  function buildNotifications(due, gameName) {
    if (!due.length) return [];
    if (due.length > 3) {
      const first = due[0];
      return [{
        title: `もうすぐ終了するイベントが${due.length}件`,
        body: due.slice(0, 4).map((d) => `${remainingLabel(d.left)}：${gameName(d.event.game)} ${titleOf(d)}`).join('\n'),
        tag: `gc-summary-${first.event.id}`,
      }];
    }
    return due.map((d) => ({
      title: `${remainingLabel(d.left)}：${gameName(d.event.game)}`,
      body: titleOf(d),
      tag: `gc-${d.event.id}`,
    }));
  }

  const titleOf = (d) => (d.label ? `${d.event.title}（${d.label}）` : d.event.title);

  root.GCNotify = { THRESHOLDS, remainingLabel, nextDeadline, deadlineKey, collectDue, buildNotifications };
})(self);

// Each figure represents a separate, approved weekly result. No raw rows here.
const periods = [
  ['26 Oct – 1 Nov', '2 Nov', '9 Nov', 84],
  ['2 – 8 Nov', '9 Nov', '16 Nov', 98],
  ['9 – 15 Nov', '16 Nov', '23 Nov', 91],
  ['16 – 22 Nov', '23 Nov', '30 Nov', 111],
  ['23 – 29 Nov', '30 Nov', '7 Dec', 105],
  ['30 Nov – 6 Dec', '7 Dec', '14 Dec', 120],
  ['7 – 13 Dec', '14 Dec', '21 Dec', 127],
  ['14 – 20 Dec', '21 Dec', '28 Dec', 135]
];
const money = (n) => new Intl.NumberFormat('en-CA').format(n * 1000);
function chart(last, selected) {
  const points = periods.slice(0, last + 1).map((p, i) => [48 + (i * 544) / last, 175 - (p[3] - 70) * 2.25]);
  const pt = points[selected],
    path = points.map((p) => p.join(',')).join(' ');
  return `<svg viewBox="0 0 630 213" class="chart" role="img" aria-label="Weekly revenue in Canadian dollars. ${periods
    .slice(0, last + 1)
    .map((p) => p[0] + ', ' + money(p[3]))
    .join('. ')}">
 <defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--chart)" stop-opacity=".23"/><stop offset="1" stop-color="var(--chart)" stop-opacity=".015"/></linearGradient></defs>
 ${[80, 100, 120, 140].map((n) => `<g transform="translate(0 ${175 - (n - 70) * 2.25})"><text x="0" y="4">${n}k</text><path stroke="var(--line)" stroke-dasharray="4 4" d="M48 0H604"/></g>`).join('')}
 <polygon points="48,175 ${path} 592,175" fill="url(#fill)"/>
 <polyline points="${path}" fill="none" stroke="var(--chart)" stroke-width="3" stroke-linejoin="round"/>
 <path stroke="var(--chart)" stroke-dasharray="3 4" d="M${pt[0]} ${pt[1]}V175"/>
 ${points.map(([x, y], i) => `<g><circle cx="${x}" cy="${y}" r="${selected === i ? 5 : 3.6}" fill="${selected === i ? 'var(--chart)' : 'var(--paper)'}" stroke="var(--chart)" stroke-width="2"/><text x="${x}" y="201" text-anchor="middle" style="${i === selected ? 'font-weight:700;fill:var(--tone)' : ''}">${periods[i][0].split(' – ').pop()}</text></g>`).join('')}
 <circle cx="${pt[0]}" cy="${pt[1]}" r="11" fill="var(--chart)" opacity=".16"/>
 </svg>`;
}
function reportCard(index, latest, late = false, staticView = false, maintainer = 'Priya') {
  const [week, pub, next, amount] = periods[index],
    old = index < latest,
    delta = index ? (amount / periods[index - 1][3] - 1) * 100 : 0;
  const status = old
    ? tag('Earlier period', 'neutral', 'History')
    : late
      ? tag('Refresh late', 'amber', 'Clock')
      : tag('Current', 'good', 'CircleCheck');
  return `<section class="stack loose">
 <div class="between"><div><div class="eyeline row">${icon('ChartNoAxesCombined')}Finance</div><h1>Weekly booked revenue</h1></div>
 ${staticView ? tag('View only', 'neutral', 'Eye') : button('audience', 'View only', 'LockKeyhole', 'btn soft')}</div>
 ${late ? msg('The ' + periods[latest][2] + ' refresh is late. The source was too old. The last approved report is still available.', 'amber', 'CalendarClock') : ''}
 <div class="reportgrid">
 <div class="box stack">
 <div class="between"><b>${week} 2026</b>${status}</div>
 <div><div class="row wrap"><div class="amount"><span>CAD</span> ${money(amount)}</div>${index && !staticView ? tag((delta > 0 ? '+' : '') + delta.toFixed(1) + '%', delta >= 0 ? 'good' : 'amber', delta >= 0 ? 'ArrowUpRight' : 'ArrowDownRight') : ''}</div>
 <p class="medium">${staticView ? 'One approved weekly total' : index ? 'Compared with CAD ' + money(periods[index - 1][3]) + ' the previous week' : 'First available period'}</p></div>
  ${staticView ? '' : '<div>' + chart(latest, index) + '<div class="chartlabel sub small">Week ending · CAD, thousands</div></div>'}
 ${staticView ? '' : `<div class="between line">${button('previous', 'Previous week', 'ChevronLeft', 'plain', index ? '' : 'disabled')}${button('next', 'Next week ' + icon('ChevronRight', 15), '', 'plain', old ? '' : 'disabled')}</div>`}
 </div>
 <div class="stack loose sideinfo">
 <div class="stack"><h2>Report details</h2>
 ${[
   ['Source verified', pub + ' · 08:30 UTC'],
   ['Published', pub + ' · 09:05 UTC'],
   [old ? 'Following edition' : late ? 'Missed update' : 'Next update', next + ' · 09:05 UTC']
 ]
   .map(
     ([label, value]) =>
       `<div class="row">${icon(label === 'Source verified' ? 'Database' : label === 'Published' ? 'CircleCheck' : 'CalendarDays')}<div><small>${label}</small><div class="medium"><b>${value}</b></div></div></div>`
   )
   .join('')}</div>
 <div class="stack line"><h2>Maintainer</h2>${person(maintainer, 'Finance')}${staticView ? '' : button('contact', 'Contact ' + maintainer, 'Mail', 'btn alt')}</div>
 </div></div>
 <div class="line stack tight"><h2>What this measures</h2><p>Sum of booked transactions in Canadian dollars, Monday through Sunday in UTC. Pending transactions are excluded.</p></div>
 </section>`;
}
const readerFlow = (() => {
  let page, week, state;
  function reset() {
    page = 'report';
    state = 'current';
    week = 5;
  }
  reset();
  function home() {
    return `<section class="stack loose"><div><div class="eyeline">Acme · Finance</div><h1>Welcome back, Sarah</h1></div>
 ${
   state === 'withdrawn'
     ? empty()
     : `<div class="box stack loose"><div class="between"><h2>Weekly booked revenue</h2>${state === 'late' ? tag('Refresh late', 'amber', 'Clock') : tag('Current', 'good', 'CircleCheck')}</div>
 <div class="between"><div><div class="amount"><span>CAD</span> 120,000</div><p>30 Nov – 6 Dec 2026</p></div>${button('period:5', 'Open report ' + icon('ArrowRight'))}</div>
 <div class="between line">${person('Priya', 'Published 7 Dec · 09:05 UTC')}${tag('View only', 'neutral', 'Eye')}</div></div>
 <div><h2>Previous reports</h2><div class="list">${periods
   .slice(2, 5)
   .reverse()
   .map(([label, pub], i) =>
     entry('FileText', label + ' 2026', 'Weekly booked revenue · Published ' + pub, 'period:' + (4 - i))
   )
   .join('')}</div></div>`
 }
 </section>`;
  }
  function empty() {
    return `<div class="box stack"><span class="symbol">${icon('Archive', 21)}</span><h2>Report withdrawn</h2><p>Finance has withdrawn this report and its earlier editions. The saved link no longer shows results.</p>${page === 'report' ? button('home', 'Return to Home', 'House', 'btn alt') : ''}</div>`;
  }
  function render() {
    const nav = [
      ['home', 'Home', 'House', page === 'home'],
      ['period:5', 'Reports', 'FileText', page === 'report']
    ];
    return shell({
      name: 'Sarah',
      title: page === 'home' ? 'Home' : 'Reports',
      nav,
      controls: picker(
        'Scenario',
        'state',
        { current: 'Current', late: 'Late update', withdrawn: 'Withdrawn' },
        state
      ),
      body:
        `<div class="between mb">${page === 'report' ? button('home', 'Home', 'ArrowLeft', 'plain') : tag('Executive', 'neutral', 'BriefcaseBusiness')}${state !== 'withdrawn' && page === 'report' ? button('periods', 'Choose week', 'CalendarDays', 'plain') : ''}</div>` +
        (page === 'home' ? home() : state === 'withdrawn' ? empty() : reportCard(week, 5, state === 'late'))
    });
  }
  function act(k, v) {
    if (k === 'contact')
      return popup(
        'Contact Priya',
        `${person('Priya')}<p>About Weekly booked revenue, ${periods[week][0]} 2026</p><form data-submit="send" class="stack"><label>Question<textarea rows="3" required maxlength="240">When will the next report be available?</textarea></label><small>Simulation only. No message will leave this page.</small><button class="btn">Send sample question</button></form>`
      );
    if (k === 'send') {
      modal.close();
      notify('Question simulated. No email sent.');
      return;
    }
    if (k === 'audience')
      return popup(
        'Your access',
        `${person('Sarah')}<p>Finance named you as a reader. You can view published weekly totals. Source transactions, exports and forwarding are unavailable.</p>${button('close', 'Done')}`
      );
    if (k === 'periods')
      return popup(
        'Choose a week',
        `<div class="list">${periods
          .slice(0, 6)
          .reverse()
          .map(([w], i) =>
            entry(
              'CalendarDays',
              w + ' 2026',
              'Weekly booked revenue',
              'period:' + (5 - i),
              week === 5 - i ? icon('Check') : ''
            )
          )
          .join('')}</div>`
      );
    if (k === 'state') {
      state = v;
      week = 5;
      return draw('state');
    }
    if (k === 'home') page = 'home';
    if (k === 'period') {
      page = 'report';
      week = Number(v);
    }
    if (k === 'previous') week = Math.max(0, week - 1);
    if (k === 'next') week = Math.min(5, week + 1);
    draw(k === 'previous' || k === 'next' ? k : '', k === 'period' || k === 'home');
  }
  return { act, render, reset };
})();

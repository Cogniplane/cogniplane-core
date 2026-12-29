const publicationFlow = (() => {
  let role, stage, rev, wide, preview, stale, solo, transfer, reason, panel;
  function reset(single = false) {
    solo = single;
    role = solo ? 'Alex' : 'Priya';
    stage = 'draft';
    rev = 1;
    wide = false;
    preview = 'reader';
    stale = false;
    transfer = 'none';
    reason = '';
    panel = 'release';
  }
  reset();
  const status = () =>
    ({
      draft: 'Draft',
      business: 'Calculation review',
      data: 'Audience review',
      rejected: 'Changes requested',
      ready: 'Ready to publish',
      live: 'Published'
    })[stage];
  const owner = () => (solo ? 'Alex' : ['none', 'offered'].includes(transfer) ? 'Priya' : 'Noor');
  const audience = () => (solo ? 'Alex Chen (self)' : wide ? 'Sarah Wilson and Jordan Lee' : 'Sarah Wilson');
  const live = () => stage === 'live';
  function stages() {
    const current = { draft: 0, rejected: 0, business: 1, data: 2, ready: 3, live: 4 }[stage];
    return `<ol class="track">${['Prepare', 'Calculation', 'Audience', 'Publish'].map((label, i) => `<li class="${i < current ? 'done' : i === current ? 'here' : ''}"><span>${i < current ? icon('Check', 16) : i + 1}</span>${label}</li>`).join('')}</ol>`;
  }
  function source() {
    return `<div class="stack"><div class="between"><h2>Finance transactions</h2>${tag('Restricted', 'amber', 'LockKeyhole')}</div>
 <div class="scroll"><table><thead><tr><th>Transaction</th><th>State</th><th>CAD</th></tr></thead><tbody>
 ${['60,000', '45,000', '15,000', '9,000'].map((a, i) => `<tr><td>AC-0${i + 1}</td><td>${i === 3 ? 'Pending' : 'Booked'}</td><td>${a}</td></tr>`).join('')}</tbody></table></div>
 <p class="medium">Three booked transactions total CAD 120,000. The pending CAD 9,000 is excluded.</p></div>`;
  }
  function summary() {
    return `<div class="stack"><div class="between"><h2>Weekly booked revenue</h2>${tag('View only', 'neutral', 'Eye')}</div><div><small>30 Nov – 6 Dec 2026</small><div class="amount"><span>CAD</span> 120,000</div></div>
 <p>Sum of booked transactions in Canadian dollars, Monday through Sunday in UTC. Pending transactions are excluded.</p>
 <div class="line small sub">One row · Week start, week end and amount in CAD</div></div>`;
  }
  function audienceInfo() {
    return `<div class="stack tight"><div class="eyeline">Named readers</div>${person(solo ? 'Alex' : 'Sarah', solo ? 'Sole operator' : 'Executive · Consumer')}
 ${wide ? '<div class="identity"><span class="avatar">JL</span><div><b>Jordan Lee</b><small>Additional reader</small></div></div>' : ''}
 <p class="medium mt">In-product viewing only. No source access, export, email delivery or AI access.</p></div>`;
  }
  function decision() {
    if (live())
      return solo
        ? msg('Published for the sole operator.', 'good', 'CircleCheck')
        : `<div class="stack">${msg('Published for ' + audience() + '.', 'good', 'CircleCheck')}${button('as:Sarah', 'Open as Sarah', 'Eye')}${button('as:Alex', 'Plan handover', 'ArrowLeftRight', 'btn alt')}</div>`;
    if (solo)
      return `<div class="stack">${msg('Only one eligible operator. Confirm the calculation and audience under the recorded solo policy.', 'blue', 'ShieldCheck')}${button('confirmSolo', 'Review and confirm', 'Fingerprint')}</div>`;
    if (stage === 'ready')
      return role === 'Priya'
        ? button('run', 'Run and publish', 'Play')
        : button('as:Priya', 'Continue as Priya', 'ArrowRight');
    if (stage === 'draft' || stage === 'rejected')
      return role === 'Priya'
        ? button('submit', stage === 'draft' ? 'Submit for review' : 'Resubmit for review', 'Send')
        : button('as:Priya', 'Return to Priya', 'ArrowRight');
    const reviewer = stage === 'business' ? 'David' : 'Léa';
    if (role !== reviewer)
      return `<div class="stack tight"><p class="medium">Waiting for ${people[reviewer][0]}. Readers have no result yet.</p>${button('as:' + reviewer, 'Review as ' + reviewer, 'ArrowRight')}${role === 'David' && stage === 'data' ? button('as:Priya', 'Revise audience as Priya', 'Users', 'plain') : ''}</div>`;
    return `<div class="stack">${button('approve', stage === 'business' ? 'Approve calculation' : 'Approve audience', 'Check')}${button('reject', 'Request changes', '', 'btn alt')}</div>`;
  }
  function handover() {
    const steps = {
      none: [
        'Alex',
        'Hand over responsibility',
        'Priya maintains this application. Transfer to Noor before archiving Priya. This will not transfer personal credentials.',
        'Offer to Noor',
        'offered'
      ],
      offered: [
        'Noor',
        'Accept responsibility',
        'You will receive refresh alerts and can retry runs. Upload permission for this dataset is separate.',
        'Accept handover',
        'accepted'
      ],
      accepted: [
        'Alex',
        'Archive Priya',
        'Noor is now the maintainer. Priya’s personal work will pause. The weekly application schedule will continue.',
        'Archive Priya',
        'archived'
      ],
      archived: [
        'Léa',
        'Assign source upload',
        'Priya has left. Allow Noor to upload a new Finance CSV for this dataset only.',
        'Grant CSV upload',
        'granted'
      ],
      granted: [
        'Noor',
        'Prepare the next week',
        'You can now supply an updated source. Upload the sample CSV and run the 14 Dec schedule.',
        'Upload and run',
        'ran'
      ],
      ran: [
        'Noor',
        '14 Dec · Refresh successful',
        '7–13 Dec is live at CAD 127,000. Advance one week without replacing the source.',
        'Simulate missed refresh',
        'late'
      ],
      late: [
        'Noor',
        '21 Dec · Refresh late',
        'The source is more than 24 hours old. Sarah can still read the 7–13 Dec report. Replace the stale data before retrying.',
        'Replace sample CSV',
        'uploaded'
      ],
      uploaded: [
        'Noor',
        'Updated CSV ready',
        'New source verified 21 Dec at 08:30 UTC. Retry the failed refresh.',
        'Retry refresh',
        'restored'
      ],
      restored: [
        'Noor',
        '21 Dec · Update restored',
        '14–20 Dec is live at CAD 135,000. Priya remains archived. Sarah can now open the updated report.',
        'Open as Sarah',
        'reader'
      ]
    };
    const [actor, title, description, action, next] = steps[transfer];
    if (role !== actor)
      return `<div class="stack"><h1>Responsibility transfer</h1><p>Waiting for ${people[actor][0]}.</p>${button('as:' + actor, 'Continue as ' + actor, 'ArrowRight')}</div>`;
    return `<div class="stack loose"><div class="stack tight"><h1>${title}</h1><p>${description}</p></div>
 <div class="box stack"><h2>Weekly booked revenue</h2>${person(owner(), 'Current maintainer')}
 ${['late', 'uploaded'].includes(transfer) ? msg('Update overdue. Last successful run on 14 Dec at 09:05 UTC.') : tag('Organization schedule active', 'good', 'CalendarClock')}
 ${button('advance:' + next, action, 'ArrowRight')}</div>${button('as:Sarah', 'Check Sarah’s view', 'Eye', 'plain')}</div>`;
  }
  function render() {
    const roles = solo
      ? { Alex: 'Alex · Solo' }
      : {
          Priya: 'Priya · Author',
          David: 'David · Reviewer',
          Léa: 'Léa · Data owner',
          Sarah: 'Sarah · Reader',
          Alex: 'Alex · Owner',
          Noor: 'Noor · Maintainer'
        };
    const late = ['late', 'uploaded'].includes(transfer);
    const latest = transfer === 'restored' ? 7 : late || transfer === 'ran' ? 6 : 5;
    const body = () => {
      if (!solo && role === 'Priya' && !['none', 'offered', 'accepted'].includes(transfer))
        return `<div class="stack"><h1>Account archived</h1>${msg('Priya no longer has access.')}${button('resume', 'Return to workflow', 'ArrowRight')}</div>`;
      if (panel === 'home')
        return `<div class="stack loose"><h1>Welcome, ${role}</h1><div class="list">${role === 'Sarah' && !live() ? msg('No reports have been published to you.', 'blue', 'Inbox') : entry('FileText', 'Weekly booked revenue', late ? 'Refresh late' : live() ? status() : role === 'David' && stage === 'business' ? 'Review calculation' : role === 'Léa' && stage === 'data' ? 'Review audience' : status(), 'release')}</div></div>`;
      if (role === 'Sarah') {
        if (!live())
          return `<div class="stack loose"><h1>Shared reports</h1>${msg('No approved result is available yet.', 'blue', 'Clock')}${button('as:Priya', 'Return to author', 'ArrowLeft', 'btn alt')}</div>`;
        return `<div class="stack loose">${reportCard(latest, latest, late, true, owner())}${button('resume', 'Return to workflow', 'ArrowLeft', 'btn alt')}</div>`;
      }
      if (!solo && live() && ['Alex', 'Noor', 'Léa'].includes(role)) return handover();
      if (!solo && ['Alex', 'Noor'].includes(role))
        return `<div class="stack"><h1>Responsibility transfer</h1>${msg('Handover is available after the first publication.', 'blue', 'Clock')}${button('as:Priya', 'Return to author', 'ArrowLeft')}</div>`;
      const edit = role === 'Priya' && !live();
      return `<section class="stack loose"><div><div class="eyeline row">${icon('FileCheck2')}Publication · Revision ${rev}</div><div class="between"><h1>Weekly booked revenue</h1>${tag(status(), live() ? 'good' : stage === 'rejected' ? 'bad' : 'blue', live() ? 'Check' : 'CircleDot')}</div></div>
 ${solo ? '' : stages()}
 ${reason ? msg('Changes requested. ' + esc(reason), 'bad') : ''}
 ${stale ? msg('Revision ' + (rev - 1) + ' is out of date. Prior decisions cannot authorize this audience. ' + button('oldReview', 'Try previous review', 'History', 'plain')) : ''}
 <div class="publishgrid"><div class="stack">
 ${tabs('preview', { reader: 'Reader preview', source: 'Restricted source' }, preview)}
 <div class="box">${preview === 'source' ? source() : summary()}</div>
 <div class="line stack tight"><b>Calculation check</b><p class="medium">Booked transactions only · One week in UTC</p>${tag('Matches expected CAD 120,000', 'good', 'CircleCheck')}</div>
 </div><div class="box stack loose">${audienceInfo()}
 ${edit ? button('edit', wide ? 'Remove Jordan' : 'Add Jordan to audience', 'Users', 'btn alt') : ''}
 <div class="line stack tight"><h2>Review decisions</h2>
 ${
   solo
     ? '<p class="medium">Single-operator policy</p>'
     : [
         ['David', 'Calculation', ['data', 'ready', 'live'].includes(stage)],
         ['Léa', 'Audience', ['ready', 'live'].includes(stage)]
       ]
         .map(
           ([n, t, done]) =>
             `<div class="between medium"><span>${t} · ${n}</span>${tag(done ? 'Approved' : 'Pending', done ? 'good' : 'neutral', done ? 'Check' : 'Clock')}</div>`
         )
         .join('')
 }</div>
 ${decision()}</div></div>
 </section>`;
    };
    return shell({
      name: role,
      title: panel === 'home' ? 'Home' : role === 'Sarah' ? 'Reports' : 'Publication',
      controls: picker('View as', 'as', roles, role),
      nav: [
        ['home', 'Home', 'House', panel === 'home'],
        ['release', role === 'Sarah' ? 'Reports' : 'Publication', 'FileCheck2', panel === 'release'],
        ['toggle', solo ? 'Team scenario' : 'Solo scenario', 'ArrowLeftRight', false]
      ],
      body:
        body() +
        `<div class="between line mt"><small>Sample workspace · ${solo ? 'Single operator' : 'Acme Finance'}</small>${button('toggle', solo ? 'Try team scenario' : 'Try solo scenario', 'ArrowLeftRight', 'plain')}</div>`
    });
  }
  function nextActor() {
    return { none: 'Alex', offered: 'Noor', accepted: 'Alex', archived: 'Léa' }[transfer] || 'Noor';
  }
  function act(k, v) {
    if (k === 'toggle')
      return popup(
        'Switch scenario?',
        `<p>This resets the current publication. Setup and Reports will keep their state.</p>${button('switchScenario', 'Switch scenario')}${button('close', 'Cancel', '', 'btn alt')}`
      );
    if (k === 'switchScenario') reset(!solo);
    if (k === 'as' || k === 'resume') {
      role = k === 'resume' ? nextActor() : v;
      panel = 'release';
      preview = role === 'David' ? 'source' : 'reader';
    }
    if (k === 'home' || k === 'release') panel = k;
    if (k === 'preview') {
      preview = v;
      return draw('preview:' + v);
    }
    if (k === 'submit') {
      stage = 'business';
      reason = '';
      stale = false;
    }
    if (k === 'approve') {
      stage = stage === 'business' ? 'data' : 'ready';
    }
    if (k === 'edit')
      return popup(
        'Change the audience?',
        `<p>${wide ? 'Remove Jordan Lee from' : 'Add Jordan Lee to'} the reader list. Any review in progress will close. Both reviewers must approve the new revision.</p>${button('change', 'Confirm change', 'Users')}${button('close', 'Cancel', '', 'btn alt')}`
      );
    if (k === 'change') {
      stale = ['business', 'data', 'ready'].includes(stage);
      wide = !wide;
      rev++;
      stage = 'draft';
    }
    if (k === 'oldReview')
      return popup(
        'Review closed',
        `<p>Revision ${rev - 1} has been replaced. Its decision cannot be applied to revision ${rev}.</p>${button('close', 'Return to current revision')}`
      );
    if (k === 'reject')
      return popup(
        'Request changes',
        `<form data-submit="rejectNow" class="stack"><label>Feedback for Priya<textarea name="reason" rows="3" required maxlength="180">Please check the proposed audience.</textarea></label><button class="btn">Send feedback</button></form>`
      );
    if (k === 'rejectNow') {
      reason = v.get('reason');
      stage = 'rejected';
      rev++;
    }
    if (k === 'confirmSolo')
      return popup(
        'Confirm as sole operator',
        `<p>The recorded policy permits Alex to verify the calculation and publish this summary to Alex only. This uses a simulated passkey.</p>${button('run', 'Verify and publish', 'Fingerprint')}`
      );
    if (k === 'run') {
      stage = 'live';
      preview = 'reader';
    }
    if (k === 'advance') {
      if (v === 'reader') role = 'Sarah';
      else {
        transfer = v;
        role = nextActor();
      }
    }
    draw(k === 'as' ? 'as' : '', true);
  }
  return { act, reset: () => reset(), render };
})();

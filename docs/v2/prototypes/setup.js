const setupFlow = (() => {
  let step, mode, org, proof, delivery, role, revision, issue, method, accepted, copied;
  function reset() {
    step = 'claim';
    mode = 'personal';
    org = 'Acme';
    proof = '';
    delivery = 'manual';
    role = 'Member';
    revision = 0;
    issue = 'ok';
    method = 'Passkey';
    accepted = false;
    copied = false;
  }
  reset();
  const scenarios = {
    ok: 'Normal',
    wrong: 'Wrong account',
    missing: 'Missing destination',
    existing: 'Existing member',
    offline: 'Service interruption'
  };
  function artwork() {
    return `<svg class="planes" viewBox="0 0 300 185" aria-hidden="true" fill="none">
 <defs><pattern id="grid" width="13" height="13" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#81bbb9" opacity=".6"/></pattern>
 <linearGradient id="teal" x2="1" y2="1"><stop stop-color="#73e1d5"/><stop offset="1" stop-color="#289192"/></linearGradient></defs>
 <rect width="300" height="185" fill="url(#grid)"/>
 ${[75, 45, 15].map((y, n) => `<g transform="translate(0 ${y})"><path d="M45 47 L150 0 L255 47 L150 94 Z" fill="${['#183950', '#205465', 'url(#teal)'][n]}" stroke="#97e7da" stroke-width="1.3"/><path d="M45 47v7l105 47 105-47v-7l-105 47z" fill="#158386" stroke="#97e7da"/><path d="M150 94v7" stroke="#97e7da"/></g>`).join('')}
 <path d="M106 62l44-19 44 19-44 20z" stroke="#fff" stroke-width="1.6"/><path d="m129 62 21-9 21 9-21 9z" fill="white"/>
 </svg>`;
  }
  function frame(title, description, content, n = 0, aside = 'Set up Cogniplane') {
    const steps =
      n > 3
        ? ['Review invitation', 'Choose sign-in', 'Start work']
        : ['Verify installation', 'Create workspace', 'Secure account', 'Save recovery codes'];
    return `<main class="intro"><div class="setup-card">
 <aside class="setup-rail">${brand()}<div><h2>${aside}</h2>
 <div class="steps">${steps.map((l, i) => `<div class="row ${i === n % 4 ? 'current' : ''}"><span class="count">${i < n % 4 ? icon('Check', 14) : i + 1}</span>${l}</div>`).join('')}</div></div>${artwork()}</aside>
 <div class="setup-body stack loose"><div class="stack tight"><h1>${title}</h1><p>${description}</p></div>${content}</div></div>
 </main>`;
  }
  function choices(options, name, val) {
    return (
      '<div class="stack tight">' +
      options
        .map(([key, title, desc, glyph]) =>
          button(
            name + ':' + key,
            `<span class="grow"><b>${title}</b><small>${desc}</small></span>${icon(val === key ? 'CircleCheck' : 'Circle')}`,
            glyph,
            'option row ' + (val === key ? 'chosen' : ''),
            `aria-pressed="${val === key}"`
          )
        )
        .join('') +
      '</div>'
    );
  }
  function signIn() {
    const returning = step === 'login',
      bad = issue === 'wrong';
    const content = bad
      ? `${msg('You are signed in as Alex. Switch accounts to continue as Priya.')}${button('switch', 'Switch to Priya', 'ArrowLeftRight')}`
      : issue === 'offline'
        ? `${msg('The account service is unavailable. Your destination is saved.')}${button('retry', 'Retry', 'RefreshCw')}`
        : step === 'stale'
          ? `${msg('This invitation was replaced. Only the latest link works.')}${button('newlink', 'Open replacement link', 'Mail')}`
          : returning
            ? `<form class="stack" data-submit="emailSignIn"><label>Work email<input value="priya@acme.example" readonly></label><button class="btn wide">Continue ${icon('ArrowRight')}</button>${method === 'Passkey' ? button('continue', 'Sign in with a passkey', 'Fingerprint', 'btn alt wide') : ''}<small>Simulated sign-in on a second device. No credentials required.</small></form>`
            : step === 'activate'
              ? `<div class="stack">${choices([['Passkey', 'Passkey', 'Use your phone or device lock.', 'Fingerprint'], role === 'Administrator' ? ['Authenticator', 'Password and authenticator', 'Confirm with your authenticator app.', 'KeyRound'] : ['Password', 'Password', 'Use a unique password.', 'KeyRound']], 'method', method)}
 <small>The demo will simulate enrollment without collecting credentials.</small>${button('accept', 'Activate account ' + icon('ArrowRight'), '', 'btn wide')}${button('newlink', 'Back', 'ArrowLeft', 'plain')}</div>`
              : issue === 'existing' || accepted
                ? `${msg('Priya already belongs to this organization. No new account was created.', 'blue', 'UserRoundCheck')}${button('login', 'Go to sign-in', 'Fingerprint')}`
                : `<div class="stack">${person('Priya', 'priya@acme.example')}<div class="box tinted"><b>${esc(org)}</b><div class="sub medium">${role} · Home</div></div>${button('activate', 'Accept invitation ' + icon('ArrowRight'), '', 'btn wide')}</div>`;
    const title =
      step === 'stale'
        ? 'Link unavailable'
        : returning
          ? 'Welcome back'
          : step === 'activate'
            ? 'Choose how to sign in'
            : 'Join ' + esc(org);
    return frame(
      title,
      returning
        ? 'Continue to your workspace on this device.'
        : step === 'activate'
          ? 'Choose a method to use when you return.'
          : 'Alex Chen invited you to collaborate.',
      `${content}<div class="between">${button('manage', 'Back to Alex', 'ArrowLeft', 'plain')}${picker('Test', 'issue', returning ? { ok: 'Normal', wrong: 'Wrong account', missing: 'Missing destination', offline: 'Service interruption' } : scenarios, issue)}</div>`,
      step === 'activate' ? 5 : returning ? 6 : 4,
      'Member setup'
    );
  }
  function render() {
    if (step === 'claim')
      return frame(
        'Verify installation',
        'Use the one-time code from the installation console to claim this workspace.',
        `
 <form class="stack" data-submit="verify"><label>Setup code<input name="code" autocomplete="off" maxlength="12" placeholder="Enter sample code" value="${esc(proof)}" required></label>
 <div class="between note blue"><div>Sample code <b>ACME-42</b></div>${button('fill', 'Use code', 'Copy', 'plain')}</div>
 <p id="problem" role="alert"></p><button class="btn wide">Continue ${icon('ArrowRight')}</button></form>
 <div class="row medium sub">${icon('ShieldCheck')}Simulation only. Use the sample code.</div>`
      );
    if (step === 'workspace')
      return frame(
        'Create your workspace',
        'You can invite people later with either choice.',
        `
 <form class="stack" data-submit="create">${choices(
   [
     ['personal', 'Just me', 'Begin with a personal workspace.', 'UserRound'],
     ['team', 'My organization', 'Start with team onboarding.', 'Building2']
   ],
   'mode',
   mode
 )}
 <label>Workspace name<input name="org" maxlength="36" value="${esc(org)}" required pattern=".*\\S.*"></label>
 <button class="btn wide">Continue ${icon('ArrowRight')}</button>${button('claim', 'Back', 'ArrowLeft', 'plain')}</form>`,
        1
      );
    if (step === 'secure')
      return frame(
        'Secure your account',
        'You will manage this installation and own ' + esc(org) + '. Both roles require strong sign-in.',
        `
 <div class="stack">${person('Alex', 'alex@acme.example')}
 ${choices(
   [
     ['Passkey', 'Create a passkey', 'Use your device lock. Recommended.', 'Fingerprint'],
     ['Authenticator', 'Password and authenticator', 'Confirm sign-in with an app.', 'KeyRound']
   ],
   'method',
   method
 )}
 ${button('enroll', 'Simulate enrollment', 'ShieldCheck', 'btn wide')}${button('workspace', 'Back', 'ArrowLeft', 'plain')}</div>`,
        2
      );
    if (step === 'codes')
      return frame(
        'Save recovery codes',
        'Keep these single-use codes in a safe place in case you lose your device.',
        `
 <form class="stack" data-submit="finish"><div class="codes box tinted">DEMO-17AX　 DEMO-51QJ<br>DEMO-76LC　 DEMO-08RP</div>
 <small>Example codes only. They cannot sign you in.</small><label class="row"><input type="checkbox" required> I saved my recovery codes</label>
 <button class="btn wide">Open workspace ${icon('ArrowRight')}</button>${button('secure', 'Back', 'ArrowLeft', 'plain')}</form>`,
        3
      );
    if (['stale', 'join', 'activate', 'login'].includes(step)) return signIn();
    if (step === 'arrived')
      return shell({
        name: 'Priya',
        org,
        title: 'Home',
        nav: [['arrived', 'Home', 'House', true]],
        body: `<div class="stack loose">
 ${issue === 'missing' ? msg('The original destination is unavailable. You are on Home instead.') : ''}<h1>Welcome, Priya</h1>
 <p>You’re signed in to ${esc(org)} as a ${role.toLowerCase()}. Your sign-in method is ${method.toLowerCase()}.</p>
 ${msg('Account active. The invitation has been accepted.', 'good', 'CircleCheck')}
 <div class="row wrap">${button('login', 'Return on a laptop', 'Laptop')}${button('manage', 'View as Alex', 'UserRound', 'btn alt')}</div></div>`
      });
    let content = '';
    if (step === 'invite')
      content = `<div class="stack loose"><h1>Invite a colleague</h1><p>Choose how Priya will receive her invitation.</p>
 <div class="stack"><label>Sample recipient<input value="priya@acme.example" readonly></label>
 ${picker('Organization role', 'role', { Member: 'Member', Administrator: 'Administrator' }, role)}
 ${role === 'Administrator' ? msg('Administrators need strong sign-in and can manage people.') : ''}
 ${choices(
   [
     ['manual', 'Private link', 'Deliver the link yourself. Email is off.', 'Copy'],
     ['email', 'Email invitation', 'Simulate an installation with SMTP.', 'Mail']
   ],
   'delivery',
   delivery
 )}
 <div class="row wrap">${button('preview', 'Review invitation', 'Eye')}${button('manage', 'Cancel', '', 'plain')}</div></div></div>`;
    else if (step === 'preview')
      content = `<div class="stack loose"><h1>Review invitation</h1>${person('Priya', 'priya@acme.example')}
 ${entry('Building2', esc(org), role + ' · Home')}${msg(delivery === 'manual' ? 'Deliver the link privately. This does not verify mailbox ownership.' : 'The demo simulates email delivery. Nothing will be sent.', 'blue', 'Info')}
 <div class="row wrap">${button('issueLink', delivery === 'manual' ? 'Create link' : 'Simulate send', 'Send')}${button('invite', 'Edit', '', 'btn alt')}</div></div>`;
    else if (step === 'sent')
      content = `<div class="stack loose"><h1>Invitation ${accepted ? 'accepted' : delivery === 'manual' ? 'ready' : 'sent'}</h1>
 ${person('Priya', role + ' · ' + esc(org))}${tag(accepted ? 'Active' : 'Pending acceptance', accepted ? 'good' : 'amber', 'Clock')}
 ${
   !accepted
     ? `<p>${delivery === 'manual' ? 'Give Priya the latest link privately.' : 'Check the simulated mailbox as Priya.'} Delivery alone does not create her account.</p>
 <div class="box tinted stack"><div class="between"><b>Invitation ${revision}</b>${delivery === 'manual' ? (copied ? tag('Link copied', 'good', 'Check') : button('copy', 'Copy demo link', 'Copy', 'plain')) : tag('Email simulated', 'blue', 'Mail')}</div>
 ${button('newlink', 'Open as Priya', 'ArrowUpRight')}${revision > 1 ? button('old', 'Try previous link', 'History', 'btn alt') : ''}</div>
 <div class="between">${button('issueLink', 'Replace invitation', 'RefreshCw', 'btn alt')}${button('manage', 'Back to People', '', 'plain')}</div>`
     : `<div>${button('login', 'Sign in as Priya', 'Fingerprint')}</div>`
 }</div>`;
    else
      content = `<section class="stack loose"><h1>${step === 'home' ? 'Welcome, Alex' : 'People'}</h1>
 ${
   step === 'home'
     ? `<p>${esc(org)} is ready. You can manage people without setting up email, AI or an execution service.</p>
 <div><h2>Get started</h2><div class="list">${entry('CircleCheck', 'Create your workspace', esc(org))}${entry('ShieldCheck', 'Secure your account', 'Strong method enrolled')}${entry('UserRoundPlus', 'Invite a colleague', accepted ? 'Accepted' : revision ? 'Pending acceptance' : 'Optional', revision ? 'sent' : 'invite')}</div></div>`
     : ''
 }
 <div class="between"><h2>Workspace members</h2>${revision ? '' : button('invite', 'Invite person', 'UserRoundPlus')}</div>
 ${person('Alex')}${revision ? `<div class="between line">${person('Priya', accepted ? role : 'Pending invitation')}${button('sent', accepted ? 'View member' : 'View invitation', 'ChevronRight', 'plain')}</div>` : ''}
 </section>`;
    return shell({
      org,
      name: 'Alex',
      title: step === 'home' ? 'Home' : 'People',
      context: 'Administration',
      nav: [
        ['home', 'Home', 'House', step === 'home'],
        ['manage', 'People', 'Users', step !== 'home']
      ],
      body: `<div class="narrow">${content}</div>`
    });
  }
  async function act(k, v) {
    if (k === 'fill') {
      proof = 'ACME-42';
      document.querySelector('[name=code]').value = proof;
      return;
    }
    if (k === 'verify') {
      if (v.get('code').trim() !== 'ACME-42') {
        document.querySelector('#problem').textContent = 'That code did not match. Use ACME-42.';
        return;
      }
      proof = 'ACME-42';
      step = 'workspace';
    } else if (k === 'mode') {
      org = document.querySelector('[name=org]').value;
      mode = v;
      return draw(k + ':' + v);
    } else if (k === 'create') {
      org = v.get('org').trim();
      step = 'secure';
    } else if (k === 'method') {
      method = v;
      return draw(k + ':' + v);
    } else if (k === 'enroll') step = 'codes';
    else if (k === 'finish') {
      step = mode === 'personal' ? 'home' : 'manage';
      method = 'Passkey';
    } else if (k === 'delivery') {
      delivery = v;
      return draw(k + ':' + v);
    } else if (k === 'role') {
      role = v;
      method = 'Passkey';
      return draw('role');
    } else if (k === 'issueLink') {
      revision++;
      copied = false;
      issue = 'ok';
      step = 'sent';
    } else if (k === 'copy') {
      const url = 'https://acme.example/invite/sample-' + revision;
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
        draw();
        notify('Copied an inert sample URL. Use Open as Priya here.');
      } catch {
        copied = true;
        draw();
        popup(
          'Sample link',
          `<p>Copy this sample URL now. Use Open as Priya to try the invitation here.</p><input aria-label="Sample link" readonly value="${url}">`
        );
      }
      return;
    } else if (k === 'issue') {
      issue = v;
      if (step === 'stale' || step === 'activate') step = 'join';
      return draw('issue');
    } else if (k === 'old') step = 'stale';
    else if (k === 'newlink') step = 'join';
    else if (k === 'switch' || k === 'retry') {
      issue = 'ok';
    } else if (k === 'emailSignIn')
      return popup(
        'Confirm sign-in',
        `${person('Priya', 'priya@acme.example')}${button('continue', 'Simulate ' + method.toLowerCase() + ' sign-in', 'ShieldCheck')}${button('close', 'Cancel', '', 'btn alt')}`
      );
    else if (k === 'accept' || k === 'continue') {
      accepted = true;
      step = 'arrived';
    } else if (k === 'login') {
      issue = 'ok';
      step = 'login';
    } else step = k;
    draw('', true);
  }
  return { render, reset, act };
})();

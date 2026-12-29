// Browser-only simulations. Each flow owns a separate, in-memory Acme fixture.
const screenRoot = document.querySelector('#screen');
const modal = document.querySelector('#modal');
const demo = document.querySelector('#demo');
const flows = { setup: setupFlow, report: readerFlow, publish: publicationFlow };
const labels = { setup: 'Setup', report: 'Reports', publish: 'Publication' };
const people = {
  Alex: ['Alex Chen', 'Organization owner', 'AC'],
  Priya: ['Priya Shah', 'Finance analyst', 'PS'],
  David: ['David Park', 'Business reviewer', 'DP'],
  Léa: ['Léa Martin', 'Data owner', 'LM'],
  Sarah: ['Sarah Wilson', 'Executive', 'SW'],
  Noor: ['Noor Ali', 'Maintainer', 'NA']
};
const initialFlow = 'report';
let active = Object.hasOwn(flows, location.hash.slice(1)) ? location.hash.slice(1) : initialFlow;
let compact = false,
  mobileOpen = false,
  messageTimer;
demo.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches);
function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
function icon(name, size = 17) {
  if (!name) return '';
  if (!icons[name]) throw new Error('Unknown icon ' + name);
  return `<svg class="ico" aria-hidden="true" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${icons[name]}</svg>`;
}
function button(action, label, symbol = '', style = 'btn', extra = '') {
  return `<button type="button" data-do="${action}" class="${style}" ${extra}>${icon(symbol)}${label}</button>`;
}
function ib(action, title, symbol) {
  return button(action, '', symbol, 'icon', `title="${title}" aria-label="${title}"`);
}
function tag(text, tone = 'neutral', symbol = '') {
  return `<span class="tag ${tone}">${icon(symbol, 14)}${text}</span>`;
}
function msg(text, tone = 'amber', symbol = 'CircleAlert') {
  return `<div class="note ${tone}">${icon(symbol)}<span>${text}</span></div>`;
}
function brand() {
  return '<div class="brand"><img src="assets/brand.svg" alt="">Cogniplane</div>';
}
function person(name, caption) {
  const [full, role, initials] = people[name];
  return `<div class="identity"><span class="avatar ${['Sarah', 'David', 'Alex'].includes(name) ? 'blue' : ''}">${initials}</span><span class="medium"><b>${full}</b><small>${caption || role}</small></span></div>`;
}
function entry(symbol, title, details, action = '', tail = '', tone = '') {
  const body = `<span class="symbol ${tone}">${icon(symbol, 19)}</span><span class="grow"><b>${title}</b><small>${details}</small></span>${tail}`;
  return action
    ? button(action, body + icon('ChevronRight'), '', 'entry selectable')
    : `<div class="entry">${body}</div>`;
}
function tabs(action, choices, current) {
  return (
    '<div class="tabs">' +
    Object.entries(choices)
      .map(([value, label]) =>
        button(
          action + ':' + value,
          label,
          '',
          current === value ? 'sel' : '',
          `aria-pressed="${value === current}"`
        )
      )
      .join('') +
    '</div>'
  );
}
function picker(label, action, choices, current) {
  return `<label class="row wrap"><span class="small sub">${label}</span><select aria-label="${label}" class="compact" data-change="${action}">${Object.entries(
    choices
  )
    .map(
      ([value, text]) => `<option value="${value}" ${current === value ? 'selected' : ''}>${text}</option>`
    )
    .join('')}</select></label>`;
}
function shell({ name, title, nav, body, controls = '', org = 'Acme', context = 'Workspace' }) {
  return `<div class="frame ${compact ? 'collapsed' : ''} ${mobileOpen ? 'mobile-open' : ''}">
 <aside class="sidebar">
 <div class="between">${brand()}${ib('nav', 'Close navigation', 'X')}</div>
 <div class="row org"><span class="symbol blue">${icon('Building2', 19)}</span><div class="grow"><b>${esc(org)}</b><div class="small sub">${context}</div></div></div>
 <nav aria-label="Workspace" class="stack tight">${nav.map(([a, l, i, on]) => button(a, l, i, 'navitem ' + (on ? 'sel' : ''), on ? 'aria-current="page"' : '')).join('')}</nav>
 ${person(name)}
 </aside>
 <div class="grow">
 <div class="head">${ib('nav', 'Toggle navigation', 'PanelLeft')}<span class="desktop">${esc(org)}</span><span class="desktop">${icon('ChevronRight', 13)}</span><b>${title}</b><span class="grow"></span>${controls}</div>
 <main class="main">${body}</main>
 </div></div>`;
}
function popup(title, body) {
  modal.innerHTML = `<div class="between mb"><h2 id="dialog-title">${title}</h2>${ib('close', 'Close', 'X')}</div><div class="stack">${body}</div>`;
  if (!modal.open) modal.showModal();
}
function notify(text) {
  const box = document.querySelector('#notice');
  clearTimeout(messageTimer);
  box.textContent = text;
  messageTimer = setTimeout(() => (box.textContent = ''), 3400);
}
function toolbar() {
  document.querySelector('#toolbar').innerHTML =
    `<div class="identity">${icon('Layers', 18)}<b>V2 prototype</b><span>Sample data</span></div>
 <nav class="row" aria-label="Prototypes">${Object.entries(labels)
   .map(([key, label], i) =>
     button(
       'go:' + key,
       `<span class="idx">0${i + 1}</span>${label}`,
       '',
       key === active ? 'active' : '',
       `aria-pressed="${key === active}"`
     )
   )
   .join('')}</nav>
 <div class="row">${ib('help', 'Prototype guide', 'Info')}${ib('theme', 'Switch theme', demo.classList.contains('dark') ? 'Sun' : 'Moon')}${ib('reset', 'Restart this prototype', 'RotateCcw')}</div>`;
}
function draw(focus = '', fromTop = false) {
  if (modal.open) modal.close();
  toolbar();
  screenRoot.innerHTML = flows[active].render();
  document.title = labels[active] + ' · Cogniplane v2';
  const target =
    [...screenRoot.querySelectorAll('[data-do],[data-change]')].find(
      (el) => focus && (el.dataset.do === focus || el.dataset.change === focus)
    ) || screenRoot.querySelector('h1');
  if (target) {
    if (target.tagName === 'H1') target.tabIndex = -1;
    target.focus({ preventScroll: true });
    if (!fromTop && focus && target.getBoundingClientRect().top < 0)
      target.scrollIntoView({ block: 'nearest' });
  }
  if (fromTop) window.scrollTo(0, 0);
}
function dispatch(action, value) {
  const [key, param] = action.split(':');
  if (key === 'close') return modal.close();
  if (key === 'help')
    return popup(
      'Explore the prototypes',
      `
 <p>Three independent Acme examples. Changes last until you reset a flow or reload. No credentials, messages or real accounts are involved.</p>
 <div class="list">${entry('Fingerprint', '01 · Setup', 'Install Core as Alex. Try an old invitation or a sign-in interruption.', 'go:setup')}
 ${entry('ChartNoAxesCombined', '02 · Reports', 'Open Sarah’s report and change its refresh status.', 'go:report')}
 ${entry('FileCheck2', '03 · Publication', 'Review as David and Léa, then hand over to Noor.', 'go:publish')}</div>`
    );
  if (key === 'theme') {
    demo.classList.toggle('dark');
    toolbar();
    document.querySelector('[data-do=theme]').focus({ preventScroll: true });
    return;
  }
  if (key === 'go') {
    active = param;
    mobileOpen = false;
    notify('');
    draw('', true);
    return;
  }
  if (key === 'nav') {
    if (innerWidth < 940) mobileOpen = !mobileOpen;
    else compact = !compact;
    draw('nav');
    if (!mobileOpen) screenRoot.querySelector('.head button').focus();
    return;
  }
  if (key === 'reset') {
    flows[active].reset();
    mobileOpen = false;
    notify('');
    return draw('', true);
  }
  mobileOpen = false;
  flows[active].act(key, value ?? param);
}
demo.addEventListener('click', (e) => {
  const b = e.target.closest('[data-do]');
  if (b) dispatch(b.dataset.do);
});
demo.addEventListener('change', (e) => {
  if (e.target.dataset.change) dispatch(e.target.dataset.change, e.target.value);
});
demo.addEventListener('submit', (e) => {
  e.preventDefault();
  dispatch(e.target.dataset.submit, new FormData(e.target));
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && mobileOpen && !modal.open) dispatch('nav');
});
modal.addEventListener('click', (e) => {
  if (e.target === modal) {
    const box = modal.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
      modal.close();
  }
});
toolbar();
screenRoot.innerHTML = flows[active].render();

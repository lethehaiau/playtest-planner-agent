import { appendReplyText } from './planning-format.mjs';

const ui = (id) => document.getElementById(id);
let session;
let busy = false;
let reference;
let selectedOption;
let failedRequest;
let contextQuote;
const comparisons = new Map();

function element(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}

function button(text, onClick, className) {
  const item = element('button', text, className);
  item.type = 'button';
  item.addEventListener('click', onClick);
  return item;
}

function list(rows, ordered = false) {
  const item = element(ordered ? 'ol' : 'ul');
  item.append(...rows.map((row) => element('li', row)));
  return item;
}

function table(columns, className = '') {
  const item = element('table', '', className);
  const heading = item.createTHead().insertRow();
  for (const label of columns) {
    const cell = element('th', label);
    cell.scope = 'col';
    heading.append(cell);
  }
  item.createTBody();
  return item;
}

function disclosure(title, ...content) {
  const item = element('details', '', 'plan-section');
  item.append(element('summary', title), ...content);
  return item;
}

function labelFor(item, option, index) {
  return option.plan.id === item.result.best?.plan.id ? 'Recommended' : 'Option ' + (index + 1);
}

function optionSummary(option) {
  if (option.status !== 'ready') return option.status === 'blocked' ? 'Blocked' : 'Pending QA';
  const deferred = option.coverage.filter(({ covered }) => !covered);
  const partial = deferred.find(({ planned }) => planned > 0);
  const focus = partial ?? deferred[0];
  if (!focus) return '';
  if (deferred.length > 1 && !partial) return deferred.length + ' questions deferred';
  const title = session.requests.find(({ id }) => id === focus.requestId)?.shortTitle ?? focus.title;
  return partial ? title + ' · ' + partial.planned + '/' + partial.minimum + ' planned' : title + ' deferred';
}

function lookup(revision) {
  return [session?.draft, session?.preview, ...(session?.history ?? [])].find((item) => item?.revision === revision) ??
    comparisons.get(revision);
}

function message(role, text, quote, { formatted = false, follow = true } = {}) {
  const article = element('article', '', 'message ' + role);
  article.append(element('div', role === 'user' ? 'You' : 'Planner', 'speaker'));
  if (quote) article.append(element('blockquote', quote, 'message-reference'));
  const body = element(formatted ? 'div' : 'p', formatted ? '' : text, formatted ? 'message-text reply-prose' : 'message-text');
  if (formatted) appendReplyText(body, text);
  article.append(body);
  ui('messages').append(article);
  if (follow) scrollConversation();
  return article;
}

function scrollConversation() {
  const messages = ui('messages');
  messages.scrollTop = messages.scrollHeight;
}

function followingConversation() {
  const messages = ui('messages');
  return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 40;
}

function progressText(progress) {
  switch (progress.stage) {
    case 'simulating': return 'Simulating candidate ' + progress.candidate + '…';
    case 'checked': return progress.candidates + (progress.candidates === 1 ? ' candidate checked' : ' candidates checked') +
      ' · ' + progress.ready + ' ready';
    case 'ranking': return 'Ranking the candidate plans…';
    case 'inspecting-evidence': return 'Checking playtest evidence…';
    case 'verifying-sources': return 'Verifying the answer against the sources…';
    case 'local': return 'Running local simulations…';
    default: return '';
  }
}

function optionTable(item, options, start = 0) {
  const grid = table(['Plan', 'Coverage', 'Time', 'Score'], 'compare-table');
  grid.setAttribute('aria-label', 'Plan comparison');
  if (!start) grid.dataset.revision = item.revision;
  const body = grid.tBodies[0];
  for (const [index, option] of options.entries()) {
    const row = body.insertRow();
    const label = labelFor(item, option, start + index);
    const recommended = label === 'Recommended';
    row.dataset.recommended = recommended;
    const view = () => openPlan(item.revision, option.plan.id);
    const labelCell = row.insertCell();
    labelCell.append(button(label, view, 'option-button'));
    const detail = optionSummary(option);
    if (detail) labelCell.append(element('span', detail, 'option-detail'));
    const coverage = row.insertCell();
    coverage.textContent = option.coveredIds.length + ' / ' + option.coverage.length;
    coverage.title = 'Research questions with enough eligible players';
    const time = row.insertCell();
    time.textContent = option.upperMinutes + ' min';
    time.title = 'Upper estimate including setup, debrief, and buffer';
    row.insertCell().textContent = option.score.toFixed(1);
    row.addEventListener('click', (event) => {
      if (!event.target.closest('button')) view();
    });
  }
  return grid;
}

function appendComparison(article, item) {
  comparisons.set(item.revision, item);
  const { alternatives, trace, evidenceIds, readinessGaps } = item.result;
  if (item.whatIf) article.append(element('p', 'What-if preview', 'preview-note'));
  if (alternatives.length) {
    const count = Math.min(3, alternatives.length);
    const comparison = element('div', '', 'comparison');
    comparison.append(optionTable(item, alternatives.slice(0, count)));
    if (alternatives.length > count) comparison.append(disclosure('More options', optionTable(item, alternatives.slice(count), count)));
    article.append(comparison);
  }
  if (evidenceIds?.length) {
    const reasons = (readinessGaps ?? []).flatMap((gap) => [
      ...(gap.disabledFlag ? [gap.label + ' · enable ' + gap.disabledFlag + ' on the booked profile'] : []),
      ...gap.checks.flatMap((check) => [
        check.checkId + ' · ' + check.status + ' · ' + check.requiredMethod + ' on ' + check.buildId + ' / ' + check.configurationId,
        ...check.excludedEvidence.map((result) => result.id + ' · ' + result.method + ' on ' + result.configurationId),
      ]),
    ]);
    article.append(disclosure('Decision evidence', ...(reasons.length ? [list(reasons)] : []),
      element('p', evidenceIds.join(' · '), 'record-id')));
  }
  if (trace.length) {
    const detail = disclosure('Tool trace', list(trace, true));
    detail.classList.add('tool-trace');
    article.append(detail);
  }
}

function appendSideEvidence(article, evidence) {
  if (!evidence.length) return;
  const entries = element('ul', '', 'side-sources');
  for (const { id, label, detail } of evidence) {
    const entry = element('li');
    const plan = id.startsWith('PLAN-') ? lookup(Number(id.slice(5))) : undefined;
    const source = plan?.result.best
      ? button(id, () => openPlan(plan.revision, plan.result.best.plan.id), 'quiet-button evidence-link')
      : element('span', id, 'record-id');
    entry.append(element('strong', label), source);
    if (detail) entry.append(element('span', detail, 'muted'));
    entries.append(entry);
  }
  article.append(disclosure('Sources · ' + evidence.length, entries));
}

function setView(view) {
  for (const name of ['state', 'history']) {
    ui(name + '-view').setAttribute('aria-pressed', String(view === name));
    ui(name + '-content').hidden = view !== name;
  }
}

function timeOf(timestamp) {
  return timestamp.slice(11, 16);
}

const bookingDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
function dateOf(timestamp) {
  return bookingDate.format(new Date(timestamp.slice(0, 10)));
}

function sourceFields(fields) {
  const items = element('dl', '', 'source-fields');
  for (const [label, value] of fields) items.append(element('dt', label), element('dd', value));
  return items;
}

function cohortSummary(players) {
  const firstTime = players.filter(({ tags }) => tags.includes('first-time')).length;
  const returning = players.filter(({ tags }) => tags.includes('returning')).length;
  const other = players.filter(({ tags }) => !tags.includes('first-time') && !tags.includes('returning')).length;
  return firstTime + ' first-time · ' + returning + ' returning' + (other ? ' · ' + other + ' unclassified' : '');
}

function renderProductionChat(productionChat, requests) {
  const messages = productionChat?.messages ?? [];
  ui('production-source').hidden = !messages.length;
  ui('production-summary').textContent = messages.length + ' messages';
  ui('production-details').replaceChildren(...messages.map((message) => {
    const record = element('article', '', 'source-message');
    const time = element('time', timeOf(message.sentAt), 'muted');
    time.dateTime = message.sentAt;
    const heading = element('div', '', 'source-message-heading');
    heading.append(element('strong', message.author + ' · ' + message.role), time);
    const request = requests.find(({ debriefSourceId }) => debriefSourceId === message.id);
    record.append(heading, element('p', message.text),
      element('p', productionChat.channel + ' · ' + message.id, 'record-id'));
    if (request) record.append(element('p', 'In moderator guide · ' + (request.shortTitle ?? request.title), 'source-link-note'));
    return record;
  }));
}

function renderEngineering(data, engineering) {
  const { session: booking } = data;
  const build = engineering.builds.find(({ id }) => id === booking.candidateBuildId);
  const bookedProfile = build?.profiles[booking.configurationId];
  const included = new Set(build?.includedTicketIds);
  const configNames = new Map(engineering.configurations.map(({ id, name }) => [id, name]));
  ui('engineering-summary').textContent = engineering.epics.length + ' epics · ' + engineering.tickets.length + ' tickets';
  const profiles = bookedProfile ? [
    ['Inventory quick swap', bookedProfile.inventoryV2 ? 'On' : 'Off'],
    ['Updated upgrades', bookedProfile.upgradeV2 ? 'On' : 'Off'],
    ['Beacon variants', bookedProfile.beaconVariants.join(', ') || 'None enabled'],
  ] : [];
  const manifests = engineering.builds.map((item) => disclosure(
    item.id + ' · ' + item.includedTicketIds.length + ' tickets',
    sourceFields([
      ['Packaged', item.packagedAt.slice(0, 10) + ' · ' + timeOf(item.packagedAt)],
      ['Configurations', Object.keys(item.profiles).map((id) => configNames.get(id) ?? id).join(', ')],
      ['Included tickets', item.includedTicketIds.join(', ')],
    ]),
  ));
  const epics = engineering.epics.map((epic) => {
    const tickets = engineering.tickets.filter(({ epicId }) => epicId === epic.id);
    const rows = tickets.map((ticket) => disclosure(ticket.id + ' · ' + ticket.title, sourceFields([
      ['Tracker', ticket.status.replaceAll('-', ' ')],
      ['Booked build', included.has(ticket.id) ? 'Included' : 'Outside this build'],
      ['Game segments', ticket.affectedSegmentIds.join(', ')],
      ...(ticket.note ? [['Note', ticket.note]] : []),
    ])));
    return disclosure(epic.title + ' · ' + tickets.filter(({ id }) => included.has(id)).length + '/' + tickets.length + ' included', ...rows);
  });
  ui('engineering-details').replaceChildren(
    sourceFields([['In booked build', included.size + ' of ' + engineering.tickets.length + ' tickets'], ...profiles]),
    disclosure('Build manifests · ' + manifests.length, ...manifests),
    disclosure('Epics and tickets', ...epics),
  );
}

function renderQa(data, engineering, qa) {
  const { session: booking } = data;
  const visible = qa.results.filter(({ observedAt }) => Date.parse(observedAt) <= Date.parse(booking.planningAsOf));
  const records = visible.filter(({ buildId, configurationId }) =>
    buildId === booking.candidateBuildId && configurationId === booking.configurationId);
  const others = visible.filter((result) => !records.includes(result));
  const checks = new Map(qa.checks.map((check) => [check.id, check]));
  const configNames = new Map(engineering.configurations.map(({ id, name }) => [id, name]));
  ui('qa-summary').textContent = records.length + ' on booked profile · ' + visible.length + ' total';
  function resultRow(result) {
    const check = checks.get(result.checkId);
    const row = element('details', '', 'plan-section qa-source-row');
    const heading = element('summary');
    const outcome = element('span', result.result === 'pass' ? 'Pass' : 'Fail', 'outcome');
    outcome.dataset.outcome = result.result;
    heading.append(element('span', check?.name ?? result.checkId), outcome);
    row.append(heading, sourceFields([
      ['Result ID', result.id],
      ['Build and platform', result.buildId + ' · ' + (configNames.get(result.configurationId) ?? result.configurationId)],
      ['Method', result.method],
      ['Observed', result.observedAt.slice(0, 10) + ' · ' + timeOf(result.observedAt)],
      ...(check ? [['Pass criterion', check.passCriterion]] : []),
      ...(result.note ? [['Note', result.note]] : []),
    ]));
    return row;
  }
  const approvals = qa.fallbackApprovals.filter(({ approvedAt }) => Date.parse(approvedAt) <= Date.parse(booking.planningAsOf));
  ui('qa-details').replaceChildren(
    element('h3', 'Booked build and configuration'),
    ...(records.length ? records.map(resultRow) : [element('p', 'No QA results for this profile yet.', 'muted')]),
    disclosure('Other builds or configurations · ' + others.length, ...others.map(resultRow)),
    disclosure('Fallback approvals · ' + approvals.length, ...approvals.map((approval) =>
      sourceFields([
        ['Approval', approval.id],
        ['Build and platform', approval.buildId + ' · ' + (configNames.get(approval.configurationId) ?? approval.configurationId)],
        ['Approved routes', approval.approvedRouteIds.join(', ')],
        ['Evidence', approval.evidenceIds.join(', ')],
      ]))),
  );
}

function renderSources(data) {
  const { session: booking, sources } = data;
  const booked = sources.participants.filter(({ id }) => booking.participantIds.includes(id));
  ui('state-cohorts').textContent = cohortSummary(booked);
  ui('booking-summary').textContent = booking.debriefMinutes + ' min debrief';
  const followup = booking.parallelFollowup;
  const opening = data.routes.find(({ id }) => id === booking.sharedOpeningRouteId);
  ui('booking-details').replaceChildren(...sourceFields([
    ['QA cutoff', timeOf(booking.verificationCutoffAt)],
    ['Session timing', booking.setupMinutes + ' min setup · ' + booking.debriefMinutes + ' min debrief · ' + booking.bufferMinutes + ' min buffer'],
    ...(opening ? [['Shared opening', opening.names.join(' → ')]] : []),
    ...(followup ? [['Follow-up block', followup.windowMinutes + ' min · ' + followup.seatLimitPerGroup + ' seats per group']] : []),
    ['Booked roster', booking.participantIds.join(', ')],
    ['Synthetic pool', cohortSummary(sources.participants)],
  ]).childNodes);
  renderProductionChat(sources.productionChat, data.requests);
  renderEngineering(data, sources.engineering);
  renderQa(data, sources.engineering, sources.qa);
}

function renderState(data) {
  const sourcesChanged = session?.session.id !== data.session.id || session?.sourceRevision !== data.sourceRevision;
  session = data;
  const { session: booking, requests, draft, history } = data;
  ui('booking').textContent = 'Friday, ' + dateOf(booking.startsAt) + ' · ' + timeOf(booking.startsAt);
  ui('switch-booking').textContent = booking.id === 'FRIDAY-PLAYTEST-2' ? 'Previous playtest' : 'Next Friday’s playtest';
  ui('state-players').textContent = booking.participantIds.length;
  ui('state-duration').textContent = booking.durationMinutes + ' min';
  ui('state-build').textContent = booking.candidateBuildId;
  ui('state-config').textContent = data.configuration;
  ui('roster-update').hidden = !data.rosterChanged;
  ui('roster-update').textContent = 'One participant canceled.';
  ui('research').replaceChildren(...requests.map((request) => {
    const row = element('li', '', 'research-row');
    row.append(element('span', request.title), element('span', 'Min ' + request.minimumPlannedExposure, 'muted'));
    return row;
  }));
  if (sourcesChanged) renderSources(data);
  const { carryover } = data.sources;
  ui('carryover-source').hidden = !carryover.length;
  ui('carryover-summary').textContent = carryover.length === 1 ? '1 deferred study' : carryover.length + ' deferred studies';
  ui('carryover-details').replaceChildren(...carryover.map(({ title, reason, revision, startsAt }) => {
    const item = element('article', '', 'source-message');
    const plan = lookup(revision);
    item.append(element('strong', title), element('span', reason, 'muted'));
    if (plan?.result.best) item.append(button('Approved Plan ' + revision + ' · ' + dateOf(startsAt),
      () => openPlan(revision, plan.result.best.plan.id), 'quiet-button evidence-link'));
    return item;
  }));
  const plans = [...history, ...(draft ? [draft] : [])].reverse().filter((plan) => plan.result.alternatives.length);
  ui('history-list').replaceChildren(...(plans.length ? plans.map((plan) => {
    const summary = plan.result.best;
    const item = button('', () => openPlan(plan.revision, summary?.plan.id ?? plan.result.alternatives[0].plan.id), 'history-link');
    item.append(element('span', 'Plan ' + plan.revision), element('span', [
      plan.approvedAt ? 'Approved' : 'Draft',
      summary ? summary.coveredIds.length + ' questions' : '',
      draft?.revision === plan.revision ? 'Current' : dateOf(plan.startsAt),
    ].filter(Boolean).join(' · '), 'muted'));
    return item;
  }) : [element('p', 'Compared plans will appear here.', 'muted history-empty')]));
  if (!draft && !ui('messages').childElementCount) {
    message('assistant', carryover.length ? 'Ask what we deferred last Friday, or draft this week’s playtest plan.' :
      'Ask me to draft Friday’s playtest plan, or start with a question about the session.');
  }
  syncControls();
}

function differenceLabel(option, best) {
  if (!best || best.plan.id === option.plan.id) return '';
  const questions = option.coveredIds.length - best.coveredIds.length;
  const minutes = option.upperMinutes - best.upperMinutes;
  const delta = (amount, unit) => (amount > 0 ? '+' : '−') + Math.abs(amount) + ' ' + unit;
  const differences = [questions ? delta(questions, 'questions') : 'Same coverage count',
    minutes ? delta(minutes, 'min') : 'same time'];
  return differences.join(' · ') + ' vs. recommendation';
}

function renderOption(item, option, index) {
  const recommended = item.result.best?.plan.id === option.plan.id;
  const latest = session.draft?.revision === item.revision;
  const label = labelFor(item, option, index);
  const configuration = option.plan.configurationId === session.session.configurationId ? session.configuration : option.plan.configurationId;
  ui('plan-title').textContent = recommended ? 'Recommended plan' : label;
  ui('plan-status').textContent = [
    item.whatIf ? 'What-if' : 'Plan ' + item.revision,
    item.approvedAt && recommended ? 'Approved' : option.status === 'ready' ? 'Ready for review' : option.status === 'blocked' ? 'Blocked' : 'Conditional',
    !item.whatIf && !latest ? dateOf(item.startsAt) + ' snapshot' : '',
  ].filter(Boolean).join(' · ');
  const canAct = latest && recommended && option.status === 'ready';
  ui('approve').hidden = !canAct || Boolean(item.approvedAt);
  ui('copy-plan').hidden = !canAct || !item.approvedAt;
  ui('plan-feedback').textContent = '';

  const body = ui('plan-body');
  const stats = element('dl', '', 'option-metrics');
  for (const [name, value] of [
    ['Research coverage', option.coveredIds.length + ' / ' + option.coverage.length],
    ['Session time', option.upperMinutes + ' min'],
    ['Simulator score', option.score.toFixed(1)],
  ]) {
    const item = element('div');
    item.append(element('dt', name), element('dd', value));
    stats.append(item);
  }
  body.replaceChildren(element('p', option.plan.buildId + ' · ' + configuration, 'muted dialog-context'), stats);
  const difference = differenceLabel(option, item.result.best);
  if (difference) body.append(element('p', difference, 'muted option-difference'));
  if (option.issues.length) body.append(disclosure('Why this plan is blocked', list(option.issues)));
  const grid = table(['Research question', 'Players / target', 'Outcome'], 'detail-table');
  for (const question of option.coverage) {
    const row = grid.tBodies[0].insertRow();
    row.insertCell().textContent = question.title;
    row.insertCell().textContent = question.planned + ' / ' + question.minimum;
    const status = element('span', question.covered ? 'Covered' : question.potential >= question.minimum ? 'Pending QA' : 'Deferred', 'coverage-label');
    status.dataset.covered = question.covered;
    row.insertCell().append(status);
  }
  body.append(element('h3', 'Research coverage'), grid);
  const routeNames = new Map(session.routes.map(({ id, names }) => [id, names.join(' → ')]));
  const groups = option.groups.map((group, index) => {
    const path = group.steps.map(({ routeId }) => routeNames.get(routeId) ?? routeId);
    return 'Group ' + (index + 1) + ' · ' + group.participantIds.join(', ') + ' · ' + group.upperMinutes + ' min\n' + path.join(' / ');
  });
  body.append(disclosure('Player routes', list(groups)));
  body.append(disclosure('Moderator guide', list(option.coverage.filter(({ covered }) => covered)
    .map((entry) => entry.title + '\nObserve: ' + entry.observe + '\nDebrief: ' + entry.debriefPrompt +
      (entry.debriefSourceId ? '\nProduction chat · ' + entry.debriefSourceId : '')))));
  body.append(disclosure('Internal QA and evidence', list(option.qa.map(({ name, status, evidenceId, instructions, passCriterion }) =>
    name + ' · ' + status + (evidenceId ? ' · ' + evidenceId : '') +
    (status === 'ready' ? '' : '\n' + instructions + '\nPass: ' + passCriterion)))));
  body.append(disclosure('Score breakdown', list([
    'Research coverage ' + option.scores.questions + ' / 45',
    'Exposure buffer ' + option.scores.exposure + ' / 15',
    'Core arcs ' + option.scores.coreArcs + ' / 15',
    'Engineering changes ' + option.scores.features + ' / 10',
    'Gameplay aspects ' + option.scores.aspects + ' / 5',
    'Continuity ' + option.scores.continuity + ' / 10',
  ])));
}

function openPlan(revision, optionId) {
  const item = lookup(revision);
  const index = item?.result.alternatives.findIndex(({ plan }) => plan.id === optionId);
  if (index === undefined || index < 0) return;
  selectedOption = { revision, optionId };
  renderOption(item, item.result.alternatives[index], index);
  if (!ui('plan-dialog').open) ui('plan-dialog').showModal();
  ui('plan-body').scrollTop = 0;
  syncControls();
}

function syncControls() {
  for (const id of ['local', 'reset', 'switch-booking', 'question']) ui(id).disabled = busy || !session;
  ui('send').disabled = busy || !session || !ui('question').value.trim();
  ui('local-fallback').disabled = busy;
  ui('copy-plan').disabled = busy;
  ui('approve').disabled = busy;
}

function setReference(next) {
  reference = next;
  ui('reference-text').textContent = next?.quote ?? '';
  ui('composer-reference').hidden = !next;
}

function showError(text = '', retry = false) {
  ui('chat-error').hidden = !text;
  ui('error').textContent = text;
  ui('local-fallback').hidden = !retry;
}

async function send(command, isRetry = false) {
  if (busy || !session) return;
  busy = true;
  showError();
  failedRequest = undefined;
  ui('session-menu').open = false;
  syncControls();
  if (!isRetry) message('user', command.question || 'Compare plans for this playtest.', command.quote);
  ui('question').value = '';
  setReference();
  const pending = message('assistant', command.local ? 'Running local simulations…' :
    command.forcePlan ? 'Comparing candidate plans…' : 'Reviewing the playtest…');
  pending.dataset.pending = 'true';
  const pendingText = pending.querySelector('.message-text');
  const requestId = crypto.randomUUID();
  let unsubscribe;
  try {
    unsubscribe = window.planner.onProgress((update) => {
      if (update.requestId !== requestId || !pending.isConnected) return;
      const text = progressText(update);
      if (!text || text === pendingText.textContent) return;
      const follow = followingConversation();
      pendingText.textContent = text;
      if (follow) scrollConversation();
    });
    const { result, comparison, overview } = await window.planner.compare({ ...command, requestId });
    renderState(overview);
    const follow = followingConversation();
    pending.remove();
    const article = message('assistant', result.note, undefined, { formatted: true, follow: false });
    if (comparison) appendComparison(article, comparison);
    else if (result.kind === 'answer') appendSideEvidence(article, result.evidence);
    if (follow) scrollConversation();
  } catch (error) {
    pending.remove();
    failedRequest = command;
    try {
      renderState(await window.planner.state());
    } catch {
      scrollConversation();
    }
    ui('question').value = command.question;
    if (command.quote) setReference({ quote: command.quote, revision: command.revision, optionId: command.optionId });
    showError(error.message, !command.local);
  } finally {
    unsubscribe?.();
    busy = false;
    syncControls();
    ui('question').focus();
  }
}

function selectedQuote() {
  const selection = window.getSelection();
  if (busy || !selectedOption || !ui('plan-dialog').open ||
      !ui('plan-body').contains(selection?.anchorNode) || !ui('plan-body').contains(selection?.focusNode)) return '';
  const text = selection.toString().trim().replace(/\s+/g, ' ');
  return text.length > 400 ? text.slice(0, 399) + '…' : text;
}

function closeSelectionMenu() {
  if (ui('selection-menu').matches(':popover-open')) ui('selection-menu').hidePopover();
}

function quoteSelection(quote) {
  if (!quote || !selectedOption) return;
  setReference({ ...selectedOption, quote });
  window.getSelection()?.removeAllRanges();
  closeSelectionMenu();
  ui('plan-dialog').close();
  if (!ui('question').value.trim()) {
    ui('question').value = 'Why is this in the plan?';
    ui('question').select();
  }
  ui('question').focus();
  syncControls();
}

ui('local').onclick = () => void send({ local: true, forcePlan: true, question: '' });
ui('local-fallback').onclick = () => {
  if (failedRequest) void send({ ...failedRequest, local: true }, true);
};
ui('state-view').onclick = () => setView('state');
ui('history-view').onclick = () => setView('history');
ui('close-plan').onclick = () => ui('plan-dialog').close();
ui('plan-dialog').addEventListener('close', () => {
  closeSelectionMenu();
  ui('quote-draft').hidden = true;
  selectedOption = contextQuote = undefined;
});
ui('approve').onclick = async () => {
  if (busy || !selectedOption) return;
  const { revision, optionId } = selectedOption;
  busy = true;
  syncControls();
  try {
    renderState(await window.planner.approve(revision));
    openPlan(revision, optionId);
    ui('plan-feedback').textContent = 'Plan approved';
  } catch (error) {
    ui('plan-feedback').classList.remove('sr-only');
    ui('plan-feedback').textContent = error.message;
  } finally {
    busy = false;
    syncControls();
  }
};
ui('copy-plan').onclick = async () => {
  if (!selectedOption) return;
  ui('plan-feedback').classList.remove('sr-only');
  try {
    await window.planner.copy(selectedOption.revision);
    ui('plan-feedback').textContent = 'Copied';
  } catch (error) {
    ui('plan-feedback').textContent = error.message;
  }
};
async function resetConversation(load) {
  if (busy) return;
  busy = true;
  syncControls();
  try {
    const data = await load();
    comparisons.clear();
    failedRequest = undefined;
    ui('session-menu').open = false;
    ui('question').value = '';
    ui('messages').replaceChildren();
    for (const section of ui('state-content').querySelectorAll('details[open]')) section.open = false;
    setReference();
    showError();
    renderState(data);
    setView('state');
  } catch (error) {
    showError(error.message);
  } finally {
    busy = false;
    syncControls();
  }
}
ui('reset').onclick = () => resetConversation(window.planner.reset);
ui('switch-booking').onclick = () => resetConversation(window.planner.switchBooking);
ui('composer').onsubmit = (event) => {
  event.preventDefault();
  const question = ui('question').value.trim();
  if (question) void send({ question, ...reference, local: false, forcePlan: false });
};
ui('question').addEventListener('input', syncControls);
ui('question').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!ui('send').disabled) ui('composer').requestSubmit();
  }
});
ui('remove-reference').onclick = () => {
  setReference();
  ui('question').focus();
};
document.addEventListener('selectionchange', () => {
  ui('quote-draft').hidden = !selectedQuote();
});
ui('plan-body').addEventListener('contextmenu', (event) => {
  const quote = selectedQuote();
  if (!quote) return;
  event.preventDefault();
  contextQuote = quote;
  const menu = ui('selection-menu');
  if (!menu.matches(':popover-open')) menu.showPopover();
  menu.style.left = Math.min(event.clientX, innerWidth - menu.offsetWidth - 6) + 'px';
  menu.style.top = Math.min(event.clientY, innerHeight - menu.offsetHeight - 6) + 'px';
  ui('question-selection').focus();
});
ui('quote-draft').addEventListener('pointerdown', (event) => event.preventDefault());
ui('quote-draft').onclick = () => quoteSelection(selectedQuote());
ui('question-selection').onclick = () => quoteSelection(contextQuote);

syncControls();
window.planner.state().then(renderState).catch((error) => showError(error.message));

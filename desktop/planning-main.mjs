import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, ipcMain, protocol } from 'electron';
import { openPlanningMemory } from '../src/planning-memory.ts';
import { createPlanningSession } from '../src/planning-session.ts';
import { loadNextBooking, loadPlanningCase } from '../src/planning-scenarios.ts';

const page = 'planning://app/planning.html';
const files = new Map([
  ['/planning.html', 'text/html'], ['/styles.css', 'text/css'], ['/planning.css', 'text/css'],
  ['/planning-renderer.mjs', 'text/javascript'], ['/planning-format.mjs', 'text/javascript'],
]);
protocol.registerSchemesAsPrivileged([{ scheme: 'planning', privileges: { standard: true, secure: true } }]);
const bookings = [loadPlanningCase('09-replan-after-cancellation'), loadNextBooking()];
let bookingIndex = 0;
let planner;
let memory;
let window;

function handle(action, callback) {
  ipcMain.handle('planning:' + action, (event, ...args) => {
    if (!window || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) {
      throw new Error('Request must come from the planner window.');
    }
    return callback(event, ...args);
  });
}

handle('state', () => planner.overview());
handle('reset', () => planner.reset());
handle('switch-booking', () => {
  planner.assertIdle();
  const target = 1 - bookingIndex;
  planner = createPlanningSession(bookings[target].turns, undefined, memory);
  bookingIndex = target;
  return planner.overview();
});

handle('compare', (event, command) => {
  if (!command || typeof command !== 'object' || typeof command.question !== 'string' ||
      command.question.length > 1000 || typeof command.local !== 'boolean' || typeof command.forcePlan !== 'boolean' ||
      (command.requestId !== undefined && (typeof command.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(command.requestId))) ||
      (command.quote !== undefined && (typeof command.quote !== 'string' || command.quote.length > 400)) ||
      (command.revision !== undefined && !Number.isInteger(command.revision)) ||
      (command.optionId !== undefined && (typeof command.optionId !== 'string' || command.optionId.length > 200))) {
    throw new Error('Invalid planner request.');
  }

  return planner.compare(command, command.requestId && ((progress) => {
    if (!event.sender.isDestroyed()) event.sender.send('planning:progress', { requestId: command.requestId, ...progress });
  }));
});

handle('approve', (_event, revision) => planner.approve(revision));

handle('copy', (_event, revision) => {
  const best = planner.approvedHandoff(revision);
  const { routes: routeDetails, configuration } = planner.overview();
  const routes = new Map(routeDetails.map(({ id, names }) => [id, names.join(' → ')]));
  const groups = best.groups.map((group, index) => {
    const path = group.steps.map(({ routeId }) => routes.get(routeId)).join(' / ');
    return 'Group ' + (index + 1) + ' · ' + group.participantIds.join(', ') + '\n' + path;
  });
  const observations = best.coverage.filter(({ covered }) => covered).map((entry) =>
    entry.title + ' · ' + entry.planned + ' planned\nObserve: ' + entry.observe + '\nDebrief: ' + entry.debriefPrompt +
      (entry.debriefSourceId ? ' (' + entry.debriefSourceId + ')' : ''));
  clipboard.writeText([
    'Flood District · Approved plan ' + revision,
    best.plan.buildId + ' · ' + configuration + ' · ' + best.upperMinutes + ' min upper estimate',
    ...groups, 'Moderator guide\n' + observations.join('\n\n'),
    'Internal QA\n' + best.qa.map(({ name, status, evidenceId }) => name + ' · ' + status + (evidenceId ? ' · ' + evidenceId : '')).join('\n'),
  ].join('\n\n'));
});

app.setName('Playtest Planner');
app.whenReady().then(async () => {
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  if (profile) {
    mkdirSync(profile, { recursive: true });
    app.setPath('userData', profile);
  }
  const directory = join(app.getPath('userData'), 'playtest-data');
  mkdirSync(directory, { recursive: true });
  memory = openPlanningMemory(join(directory, 'memory.sqlite'));
  planner = createPlanningSession(bookings[bookingIndex].turns, undefined, memory);
  protocol.handle('planning', async (request) => {
    const url = new URL(request.url);
    const type = files.get(url.pathname);
    if (url.host !== 'app' || !type) return new Response(null, { status: 404 });
    return new Response(await readFile(new URL('.' + url.pathname, import.meta.url)), {
      headers: { 'Content-Type': type, 'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'" },
    });
  });
  window = new BrowserWindow({
    title: 'Playtest Planner', width: 1280, height: 870, minWidth: 760, minHeight: 580,
    backgroundColor: '#f5f3ef', webPreferences: {
      preload: fileURLToPath(new URL('./planning-preload.cjs', import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  await window.loadURL(page);
});
app.once('before-quit', () => memory?.close());
app.on('window-all-closed', () => app.quit());

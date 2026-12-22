// Copyright (C) 2026 Duff (Duff-SPP). GPL-3.0-only; see LICENSE and ATTRIBUTION.md at the repository root.
const { app, BrowserWindow, WebContentsView, ipcMain, dialog, shell, protocol, net, session, safeStorage, nativeImage } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { launchGame, applyLauncherLaunchBehavior } = require('./game-launch.cjs');
const { pathToFileURL } = require('node:url');
const { readSettings, saveSettings, externalUrl } = require('./settings.cjs');
const { translateNative } = require('./launcher-language.cjs');
const nativeText = text => translateNative(settings?.language || 'en', text);
const { AddonService } = require('./addons.cjs');
const config = require('../launcher.config.json');
const { ClientUpdater } = require('./client-updater.cjs');
const { safePath } = require('./release-format.cjs');
const { validateClientFolder, probeClientFolder } = require('./client-folder.cjs');
const { clearClientCache } = require('./client-cache.cjs');
const { configureClientGraphics } = require('./client-graphics.cjs');
const { Portal } = require('./portal.cjs');
const { GameCredentials } = require('./game-credentials.cjs');
const { requireGameClosed, isGameRunning, configureRealm } = require('./game-safety.cjs');
const { createLauncherUpdates } = require('./launcher-updates.cjs');
const { CoaCustom, serverGone, networkAddresses, hostnameOk, hostsHere } = require('./coa-custom.cjs');
const { ServerTools } = require('./server-tools.cjs');
const netcheck = require('./network-check.cjs');
const { SquidDashboard } = require('./squid-dashboard.cjs');
const { CommunityAddons } = require('./community-addons.cjs');
const localTesting = !app.isPackaged && process.env.COA_LOCAL_TEST === '1';
const electronFetch = (input, init) => net.fetch(input, init);
config.localDownloadDemo = localTesting && process.env.COA_DOWNLOAD_DEMO === '1';
if (localTesting) {
  app.setPath('userData', path.join(app.getPath('appData'), 'ConquestLauncher-LocalTest'));
  config.apiBaseUrl = 'http://127.0.0.1:5082/';
  config.manifestUrl = 'http://127.0.0.1:5082/downloads/client/latest.json';
  config.links.account = 'http://127.0.0.1:5082/#account';
  config.links.register = 'http://127.0.0.1:5082/#register';
  config.realmlist = '127.0.0.1';
}
function writableClient(directory) {
  if (!directory) return;

  const target = path.resolve(directory).toLowerCase();
  const launcherRoot = path.resolve(
    app.isPackaged ? path.dirname(app.getPath('exe')) : path.join(__dirname, '..')
  ).toLowerCase();

  // A dedicated client subfolder is safe; Electron/runtime directories are not.
  const relative = path.relative(launcherRoot, target);
  if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
    const branch = relative.split(path.sep)[0];
    if (['resources', 'locales', 'swiftshader', 'src', 'public', 'node_modules', 'build', 'tools', 'test', 'localization', '.git', '.coa-launcher'].includes(branch)) {
      throw new Error('Choose a dedicated client subfolder, not a launcher runtime folder.');
    }
  }

  if (
    target === path.parse(target).root ||
    target === launcherRoot ||
    launcherRoot.startsWith(target + path.sep)
  ) {
    throw new Error('Choose a dedicated client folder outside the launcher installation.');
  }
}

app.setName('CoA Custom Races');
if (process.platform === 'win32') app.setAppUserModelId('com.ilusixn.coacustomraces.launcher');
protocol.registerSchemesAsPrivileged([{ scheme: 'conquest', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let window = null;
let settings = null;
let settingsFile = '';
let game = null;
const embeddedViews = new Map();
let serverStartedAt = 0; // when this launcher last started the server (uptime on the Server page)
let dashboardTarget = ''; // http://127.0.0.1:<port>/ of the running SquidBots dashboard
function localDashboardUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || !url.port) throw new Error('The dashboard address must be on 127.0.0.1.');
  return url;
}
let saveQueue = Promise.resolve();
let issueCache = { loadedAt: 0, issues: [] };
let addonService = null;
let clientUpdater = null;
let launcherUpdates = null;
let portal = null;
let gameCredentials = null;
app.on('before-quit', () => portal?.clearGameLogin());
let clientMutation = false;
async function requireIdleClient(validatePath = true) {
  if (validatePath) writableClient(settings?.installPath);
  if (clientUpdater?.busy || clientMutation) throw new Error('Wait for the current client operation to finish.');
  if (game) throw new Error('Close the game before changing client files.');
  await requireGameClosed(settings?.installPath);
}
async function chooseClientFolder() {
  await requireIdleClient(false);
  const result = await dialog.showOpenDialog(window, { title: nativeText('Choose a game folder: empty or already installed'), properties: ['openDirectory', 'createDirectory'], defaultPath: settings.installPath || app.getPath('documents') });
  if (result.canceled || !result.filePaths[0]) return null;
  // The dialog is asynchronous; recheck before saving a changed destination.
  await requireIdleClient(false);
  const directory = path.resolve(result.filePaths[0]);
  writableClient(directory);
  await requireGameClosed(directory);
  const forbidden = [path.parse(directory).root, app.getPath('home'), app.getPath('documents'), app.getPath('desktop'), path.dirname(app.getPath('exe')), process.env.WINDIR, process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  await validateClientFolder(directory, config.clientExecutable, forbidden);
  await requireIdleClient(false);
  await persist({ ...settings, installPath: directory });
  clientUpdater.emit('idle', 'Game folder selected. Ready to check the client.');
  return clientInfo();
}
async function mutateClient(action) {
  writableClient(settings?.installPath);
  if (clientUpdater?.busy || clientMutation) throw new Error('Wait for the current client operation to finish.');
  clientMutation = true;
  try { await requireGameClosed(settings?.installPath); return await action(); } finally { clientMutation = false; }
}
function sendStatus(channel, status) { if (window && !window.isDestroyed()) window.webContents.send(channel, status); }
const publicRoot = path.resolve(__dirname, '../public');
const updateTaskbarBadge = require('./taskbar-badge.cjs').createTaskbarBadge(() => window, nativeImage, path.join(publicRoot, 'assets'));
const appUrl = 'conquest://launcher/index.html';
const issueCacheMs = 2 * 60 * 1000;

function trustedHttps(value, label) {
  if (typeof value !== 'string' || !value) throw new Error(`${label} is not configured.`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${label} must use HTTPS.`);
  return url;
}

function bugRepository() {
  const repository = config.bugtracker?.repository;
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('The bugtracker repository is not configured correctly.');
  }
  return repository;
}

function handle(name, action) {
  ipcMain.handle(name, async (event, ...args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== appUrl) {
      throw new Error('Untrusted launcher request.');
    }
    try {
      // CoA Custom Races edition: own server, LAN or Hamachi only, no account sign-in.
      return { ok: true, value: await action(...args) };
    }
    catch (error) { return { ok: false, error: error.message || 'The request could not be completed.' }; }
  });
}

// A server folder emptied or deleted outside the launcher is forgotten, so Home offers Create server again
// (otherwise it shows as 'Created from another server build' with Reinstall disabled).
async function forgetGoneServer() {
  if (serverGone(settings?.serverPath)) await persist({ ...settings, serverPath: '', versions: { ...settings.versions, server: '' } });
}

function persist(next) {
  const pending = saveQueue.then(async () => { settings = await saveSettings(settingsFile, next); return settings; });
  saveQueue = pending.catch(() => {});
  return pending;
}

async function clientInfo() {
  const directory = settings?.installPath;
  if (!directory) return { installed: false, running: !!game, path: '' };
  let running = !!game;
  let detectionError = '';
  try { running ||= await isGameRunning(directory); } catch (error) { detectionError = error.message; }
  const executable = path.join(directory, path.basename(config.clientExecutable));
  const customReady = await fs.stat(path.join(directory, 'CoACustomRace.exe')).then(s => s.isFile()).catch(() => false);
  let folderAvailable = false;
  try {
    folderAvailable = (await fs.stat(directory)).isDirectory();
    const stat = await fs.stat(executable);
    return { installed: stat.isFile(), addonsReady: stat.isFile() || localTesting, running, detectionError, path: directory, customReady, executable: 'CoACustomRace.exe' };
  } catch (error) {
    return { installed: false, addonsReady: localTesting && folderAvailable && error.code === 'ENOENT', running, detectionError, path: directory, error: error.code === 'ENOENT' ? '' : `Client folder is unavailable: ${error.message}` };
  }
}

function sendDatabaseStatus(state, message = '', page = 'database') {
  if (!window || window.isDestroyed()) return;
  window.webContents.send('launcher:database-status', { state, message, page });
}

function openSafeExternal(value) {
  const url = trustedHttps(value, 'External link');
  return shell.openExternal(url.href);
}

function ensureDatabaseView(page = 'database') {
  if (page !== 'database' && page !== 'armory' && page !== 'dashboard') throw new Error('Unknown embedded page.');
  const trusted = (value, label) => page === 'dashboard' ? localDashboardUrl(value) : trustedHttps(value, label);
  let databaseView = embeddedViews.get(page);
  if (databaseView && !databaseView.webContents.isDestroyed()) {
    // The dashboard moves to another port when it restarts: a view on the old address is replaced.
    if (page !== 'dashboard' || !dashboardTarget || new URL(dashboardTarget).origin === new URL(databaseView.webContents.getURL() || dashboardTarget).origin) return databaseView;
    window?.contentView.removeChildView(databaseView); databaseView.webContents.close(); embeddedViews.delete(page);
  }
  if (!window) throw new Error('Launcher window is not ready.');

  const target = page === 'dashboard' ? localDashboardUrl(dashboardTarget) : trustedHttps(page === 'armory' ? config.links?.armory : config.databaseEmbedUrl || config.links?.database, 'Embedded page URL');
  const targetOrigin = target.origin;
  const partition = `coa-${page}`;
  const databaseSession = session.fromPartition(partition);
  databaseSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  databaseSession.setPermissionCheckHandler(() => false);

  databaseView = new WebContentsView({
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    }
  });
  databaseView.setVisible(false);
  databaseView.setBackgroundColor('#160e0d');
  databaseView.setBorderRadius(8);
  window.contentView.addChildView(databaseView);
  embeddedViews.set(page, databaseView);

  const contents = databaseView.webContents;
  contents.setWindowOpenHandler(details => {
    try {
      const url = page === 'dashboard' && details.url.startsWith(targetOrigin) ? new URL(details.url) : trustedHttps(details.url, 'Database link');
      if (url.origin === targetOrigin) setImmediate(() => contents.loadURL(url.href).catch(() => {}));
      else setImmediate(() => openSafeExternal(url.href).catch(() => {}));
    } catch {}
    return { action: 'deny' };
  });
  contents.on('will-navigate', event => {
    let next;
    try { next = page === 'dashboard' && event.url.startsWith(targetOrigin) ? new URL(event.url) : trustedHttps(event.url, 'Database link'); }
    catch { event.preventDefault(); return; }
    if (next.origin !== targetOrigin) {
      event.preventDefault();
      openSafeExternal(next.href).catch(() => {});
    }
  });
  let failed = false;
  contents.on('did-start-loading', () => { failed = false; sendDatabaseStatus('loading', '', page); });
  contents.on('did-stop-loading', () => { if (!failed) sendDatabaseStatus('ready', '', page); });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) { failed = true; sendDatabaseStatus('error', errorDescription || 'Embedded page could not be loaded.', page); }
  });
  contents.loadURL(target.href).catch(error => { failed = true; sendDatabaseStatus('error', error.message, page); });
  return databaseView;
}

function databaseBounds(bounds) {
  if (!window || !bounds || typeof bounds !== 'object') throw new Error('Invalid database bounds.');
  const values = ['x', 'y', 'width', 'height'].map(key => Number(bounds[key]));
  if (values.some(value => !Number.isFinite(value))) throw new Error('Invalid database bounds.');
  const [x, y, width, height] = values.map(Math.round);
  const area = window.getContentBounds();
  const left = Math.max(0, Math.min(x, area.width - 1));
  const top = Math.max(0, Math.min(y, area.height - 1));
  const right = Math.max(left + 1, Math.min(x + width, area.width));
  const bottom = Math.max(top + 1, Math.min(y + height, area.height));
  if (right - left < 100 || bottom - top < 100) throw new Error('Database view is too small.');
  return { x: left, y: top, width: right - left, height: bottom - top };
}

async function readIssues(force = false) {
  const now = Date.now();
  const maxAge = force ? 15 * 1000 : issueCacheMs;
  if (issueCache.issues.length && now - issueCache.loadedAt < maxAge) return issueCache.issues;

  const repository = bugRepository();
  const api = `https://api.github.com/repos/${repository}/issues?state=open&sort=updated&direction=desc&per_page=100`;
  let response;
  try {
    response = await net.fetch(api, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Conquest-of-AzerothCore-Launcher',
        'X-GitHub-Api-Version': '2026-03-10',
      },
    });
  } catch (error) {
    if (issueCache.issues.length) return issueCache.issues;
    throw new Error(`Could not reach GitHub: ${error.message}`);
  }

  if (!response.ok) {
    if (issueCache.issues.length) return issueCache.issues;
    if (response.status === 403 || response.status === 429) throw new Error('GitHub is temporarily rate limiting issue requests. Try again shortly.');
    throw new Error(`GitHub returned HTTP ${response.status}.`);
  }

  const data = await response.json();
  if (!Array.isArray(data)) throw new Error('GitHub returned an unexpected issue response.');
  const issues = [];
  for (const issue of data) {
    if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
    if (!Number.isInteger(issue.number) || typeof issue.title !== 'string') continue;
    issues.push({
      number: issue.number,
      title: issue.title.slice(0, 500),
      body: typeof issue.body === 'string' ? issue.body.slice(0, 20000) : '',
      state: issue.state === 'closed' ? 'closed' : 'open',
      stateReason: typeof issue.state_reason === 'string' ? issue.state_reason : '',
      updatedAt: typeof issue.updated_at === 'string' ? issue.updated_at : '',
      createdAt: typeof issue.created_at === 'string' ? issue.created_at : '',
      author: typeof issue.user?.login === 'string' ? issue.user.login : '',
      comments: Number.isInteger(issue.comments) ? issue.comments : 0,
      labels: Array.isArray(issue.labels) ? issue.labels.map(label => typeof label === 'string' ? label : label?.name).filter(name => typeof name === 'string').slice(0, 12) : [],
    });
  }
  issueCache = { loadedAt: now, issues };
  return issues;
}

function reportBody(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Invalid bug report.');
  const text = key => typeof report[key] === 'string' ? report[key].replace(/\r\n/g, '\n').trim() : '';
  const title = text('title');
  const category = text('category');
  const severity = text('severity');
  const issue = text('issue');
  const expected = text('expected');
  const actual = text('actual');
  const steps = text('steps');
  const allowedCategories = new Set(['Gameplay', 'Class / Spell', 'Quest', 'Item', 'Creature / NPC', 'Dungeon / Raid', 'UI / Addon', 'Performance / Crash', 'Other']);
  const allowedSeverities = new Set(['Minor', 'Normal', 'Major', 'Gamebreaking']);
  if (title.length < 3 || Buffer.byteLength(title, 'utf8') > 200 || /[\x00-\x1F\x7F]/.test(title)) throw new Error('Bug title must be 3–200 bytes and contain no control characters.');
  if (!allowedCategories.has(category) || !allowedSeverities.has(severity)) throw new Error('Choose a valid category and severity.');
  if (!issue || Buffer.byteLength(issue, 'utf8') > 7000) throw new Error('Describe the issue in 1–7,000 bytes.');
  for (const [name, value] of [['Expected result', expected], ['Actual result', actual], ['Steps to reproduce', steps]]) {
    if (Buffer.byteLength(value, 'utf8') > 2500) throw new Error(`${name} is too long.`);
  }
  const body = [
    'Submitted from the Conquest of AzerothCore launcher.',
    '',
    '### Classification',
    `Category: ${category}`,
    `Severity: ${severity}`,
    '',
    '### Issue',
    issue,
  ];
  if (expected) body.push('', '### Expected outcome', expected);
  if (actual) body.push('', '### Actual outcome', actual);
  if (steps) body.push('', '### Steps to reproduce', steps);
  body.push('', '### Launcher', `Version: ${app.getVersion()}`);
  const combined = body.join('\n');
  if (Buffer.byteLength(combined, 'utf8') > 16000) throw new Error('The complete bug report is too long.');
  return { title, body: combined };
}

async function submitBugReport(report) {
  const payload = reportBody(report);
  const submitUrl = config.bugtracker?.submitUrl;
  if (typeof submitUrl === 'string' && submitUrl) {
    const endpoint = trustedHttps(submitUrl, 'Bug report endpoint');
    const response = await net.fetch(endpoint.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Conquest-of-AzerothCore-Launcher' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      if (response.status === 429) throw new Error('Bug reports are temporarily rate limited. Try again shortly.');
      throw new Error(data?.error || `Bug report service returned HTTP ${response.status}.`);
    }
    const number = Number(data?.issue_number);
    if (!Number.isInteger(number) || number <= 0) throw new Error('Bug report service returned an invalid issue number.');
    issueCache = { loadedAt: 0, issues: [] };
    return { mode: 'submitted', number };
  }

  // A distributed Electron app cannot safely contain the private Railway intake key.
  // Until a player-facing intake endpoint is configured, open a fully prefilled GitHub draft.
  const repository = bugRepository();
  const draft = new URL(`https://github.com/${repository}/issues/new`);
  draft.searchParams.set('title', payload.title);
  draft.searchParams.set('body', payload.body);
  await shell.openExternal(draft.href);
  return { mode: 'github' };
}

async function main() {
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  settings = await readSettings(settingsFile, message => dialog.showErrorBox(nativeText('Settings recovered'), message));
  const addonCatalogRoot = app.isPackaged ? path.join(process.resourcesPath, 'AddonCatalog') : path.resolve(__dirname, 'assets/AddonCatalog');
  addonService = new AddonService(addonCatalogRoot, { mandatoryFolders: config.mandatoryAddons || [], assetFolders: config.mandatoryAssetFolders || [] });
  clientUpdater = new ClientUpdater(config.manifestUrl, { fetchImpl: electronFetch, downloadLimit: () => settings.downloadLimitMBps * 1024 ** 2, graphicsCompatibility: file => file === 'dxgi.dll' ? settings.disableGraphicsEnhancements === true : settings.graphicsCompatibility === true, preserveFile: file => settings.customOwned.some(owned => owned.toLowerCase() === file.toLowerCase()), allowLocalHttp: localTesting, notify: status => sendStatus('launcher:client-progress', status), beforeApply: async () => { if (game || clientMutation) throw new Error('Wait for the game or addon operation to finish.'); await requireGameClosed(settings?.installPath); } });
  launcherUpdates = createLauncherUpdates(app, status => sendStatus('launcher:update-status', status), async () => {
    if (clientUpdater?.busy || clientMutation) throw new Error('Wait for the current client operation to finish before restarting.');
  });
  portal = new Portal(config.apiBaseUrl, {
    fetchImpl: electronFetch,
    allowLocalHttp: localTesting,
    cookieName: 'coa_launcher',
    sessionFile: path.join(app.getPath('userData'), 'launcher-account-session.bin'),
    encrypt: value => { if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') throw new Error('Windows account encryption is unavailable.'); return safeStorage.encryptString(value); },
    decrypt: value => safeStorage.decryptString(value)
  });
  gameCredentials = new GameCredentials(path.join(app.getPath('userData'), 'game-login.bin'),
    value => { if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') throw new Error('Secure credential storage is unavailable.'); return safeStorage.encryptString(value); },
    value => safeStorage.decryptString(value));
  if (!settings.autoLoginGame) await gameCredentials.write(null);
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  
  const youtubeFilter = {
  urls: [
    'https://www.youtube-nocookie.com/*',
    'https://www.youtube.com/*'
  ]
};

session.defaultSession.webRequest.onBeforeSendHeaders(
  youtubeFilter,
  (details, callback) => {
    details.requestHeaders.Referer =
      'https://com.conquestofazerothcore.launcher/';

    callback({
      cancel: false,
      requestHeaders: details.requestHeaders
    });
  }
);

  protocol.handle('conquest', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'launcher' || request.method !== 'GET') return new Response('Not found', { status: 404 });
    let relative;
    try { relative = decodeURIComponent(url.pathname).replace(/^\/+/, ''); }
    catch { return new Response('Bad path', { status: 400 }); }
    const file = path.resolve(publicRoot, relative || 'index.html');
    if (!file.startsWith(publicRoot + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).href);
  });

  window = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1060, minHeight: 720,
    frame: false, backgroundColor: '#160e0d', show: false,
    title: config.name,
    icon: path.join(publicRoot, 'assets/app-icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.once('ready-to-show', () => window?.show());
  window.on('close', event => {
    if (clientUpdater?.busy || clientMutation) {
      event.preventDefault();
      dialog.showMessageBox(window, { type: 'info', title: nativeText('Client operation in progress'), message: nativeText('Pause the client download before closing. If files are being applied, please wait for it to finish.') });
    }
  });
  window.on('closed', () => {
    for (const view of embeddedViews.values()) if (!view.webContents.isDestroyed()) view.webContents.close();
    embeddedViews.clear();
    window = null;
  });

  handle('launcher:bootstrap', async () => (await forgetGoneServer(), { config, settings, client: await clientInfo(), version: app.getVersion(), clientProgress: clientUpdater.status, launcherUpdate: launcherUpdates.status }));
  handle('launcher:taskbar-badge', count => updateTaskbarBadge(count));
  handle('launcher:legal-notices', async () => {
    const directory = app.isPackaged ? path.join(publicRoot, 'licenses') : path.resolve(__dirname, '../..');
    return Promise.all(['LICENSE', 'COPYING', 'ATTRIBUTION.md', 'THIRD_PARTY_NOTICES.md'].map(async name => ({ name, text: await fs.readFile(path.join(directory, name), 'utf8') })));
  });
  handle('launcher:account', async () => null); // no account service in this edition
  handle('launcher:discord', async () => null);
  // Account sign-in, registration and Discord linking are removed: this edition has no account service.

  handle('launcher:launcher-check', () => launcherUpdates.check());
  handle('launcher:launcher-install', () => launcherUpdates.install());
  handle('launcher:choose-install', chooseClientFolder);
  handle('launcher:client-check', async force => {
    if (config.localDownloadDemo || config.clientUpdates === false) return { needsUpdate: false };
    await requireIdleClient();
    if (settings.installPath) await probeClientFolder(settings.installPath);
    return clientUpdater.check(settings.installPath, force === true);
  });
  handle('launcher:client-update', async force => {
    if (config.localDownloadDemo) throw new Error('Real client updates are disabled during the local download demo.');
    if (config.clientUpdates === false) throw new Error('The CoA client download service is closed. Choose the CoA client you already have.');
    await requireIdleClient();
    if (settings.installPath) await probeClientFolder(settings.installPath);
    try { await clientUpdater.update(settings.installPath, force === true, true); }
    catch (error) { if (error.code === 'CLIENT_PAUSED') return { paused: true }; throw error; }
    clientUpdater.emit('ready', 'Your client is ready to play.');
    return clientInfo();
  });
  handle('launcher:client-pause', () => clientUpdater.cancel());
  handle('launcher:window', action => {
    if (action === 'minimize') window.minimize();
    else if (action === 'maximize') window.isMaximized() ? window.unmaximize() : window.maximize();
    else if (action === 'close') window.close();
    else throw new Error('Unknown window action.');
  });
  handle('launcher:settings', async patch => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid settings.');
    if (Object.hasOwn(patch, 'downloadLimitMBps') && (typeof patch.downloadLimitMBps !== 'number' || !Number.isFinite(patch.downloadLimitMBps) || !(patch.downloadLimitMBps === 0 || patch.downloadLimitMBps >= 0.1 && patch.downloadLimitMBps <= 10000))) throw new Error('Enter 0 for unlimited, or a speed between 0.1 and 10000 MB/s.');
    const next = { ...settings };
    for (const key of ['language', 'startPage', 'launchBehavior', 'autoLaunchAfterUpdate', 'addonCleanupDismissed', 'rememberClient', 'hdPatches', 'wineCompatibility', 'autoLoginGame', 'downloadLimitMBps', 'graphicsCompatibility', 'disableGraphicsEnhancements', 'reducedMotion', 'sound', 'localMode']) {
      if (Object.hasOwn(patch, key)) next[key] = patch[key];
    }
    if (Object.hasOwn(patch, 'language') && ['en', 'fr', 'es-ES', 'ru', 'zh-CN'].includes(patch.language)) next.languageSelected = true;
    const saved = await persist(next);
    if (saved.autoLoginGame === false && Object.hasOwn(patch, 'autoLoginGame')) { portal?.clearGameLogin(); await gameCredentials.write(null); }
    return saved;
  });
  handle('launcher:choose-client', chooseClientFolder);
  // Existing CoA client (Ascension.exe) plus the usual Custom Races client patch. Does not change the server.
  handle('coa:patch-client', async () => {
    const previous = settings.installPath;
    const chosen = await chooseClientFolder();
    if (!chosen) return null;
    if (!chosen.installed) {
      await persist({ ...settings, installPath: previous });
      throw new Error('That folder has no Ascension.exe. Choose the CoA client you already have.');
    }
    const tag = await mutateClient(() => coa.patchClient(chosen.path));
    await persist({ ...settings, modules: { ...settings.modules, races: true }, versions: { ...settings.versions, races: tag }, customOwned: ['Data/patch-T.MPQ', 'Data/patch-ZG.MPQ'] });
    return { client: await clientInfo(), races: tag };
  });
  handle('launcher:client-info', clientInfo);
  handle('launcher:launch', async () => {
    await requireIdleClient();
    if (game) throw new Error('Your game is already running.');
    const info = await clientInfo();
    if (!info.installed) throw new Error('Choose your installed client first.');
    // The game always starts with CoACustomRace.exe, installed by the CoA Custom Races module.
    if (info.customReady === false) throw new Error('CoACustomRace.exe is missing. Open Apply modules and install CoA Custom Races.');
    await mutateClient(() => configureClientGraphics(info.path, settings.graphicsCompatibility, settings.disableGraphicsEnhancements));
    if (!config.localDownloadDemo) {
      await probeClientFolder(info.path);
      // Auto update off: play the installed version even when a newer release exists.
      if (config.clientUpdates !== false && settings.autoUpdate !== false) {
        const release = await clientUpdater.check(info.path, false, true);
        if (release.needsUpdate) return { running: false, needsUpdate: true };
      }
    }
    // Joining a friend: say so before the client sits on its login screen when nothing answers at their address.
    if (settings.realmMode === 'custom' && !(settings.realmHosting === true) && !hostsHere('custom', settings.realmlist, networkAddresses(), false) && settings.realmlist !== '127.0.0.1') {
      if (await netcheck.probe(settings.realmlist, 3724, 3000) === 'unreachable') {
        const answer = await dialog.showMessageBox(window, { type: 'warning', buttons: [nativeText('Play anyway'), nativeText('Cancel')], defaultId: 1, cancelId: 1, message: `${nativeText("The server doesn't answer on port 3724:")} ${settings.realmlist}`, detail: nativeText('Ask the host to check that their server is running, that the address is right, that you are both connected to the same VPN, and that Windows Firewall allows the server (Server page > Allow through Windows Firewall).') });
        if (answer.response !== 0) return { running: false, cancelled: true };
      }
    }
    await mutateClient(async () => {
      await clearClientCache(info.path);
      // The host plays through 127.0.0.1: many routers cannot loop back to their own public IP (no NAT
      // hairpinning). Friends still get the hosting address from the server's realm list.
      await configureRealm(info.path, settings.serverPath && hosting() ? '127.0.0.1' : settings.realmlist);
    });

    const credentialVersion = settings.autoLoginGame ? gameCredentials.version : 0;
    let savedGameLogin = null;
    if (settings.autoLoginGame) {
      const account = await portal.account();
      const credentials = portal.getGameLogin() || (account ? await gameCredentials.read(account.username) : null);
      savedGameLogin = credentials;
      if (!account || !credentials || account.username !== credentials.username) {
        portal.clearGameLogin();
        await gameCredentials.write(null);
        throw new Error('Sign into the launcher again to use automatic game login.');
      }
    }
    const launched = {};
    game = launched;
    try {
      launched.pid = await launchGame(path.join(info.path, info.executable || 'CoACustomRace.exe'), { hdPatches: settings.hdPatches, wineCompatibility: settings.wineCompatibility, getAutoLogin: () => {
        if (!settings.autoLoginGame) return null;
        if (credentialVersion !== gameCredentials.version) throw new Error('Sign into the launcher again to use automatic game login.');
        const credentials = portal.getGameLogin() || savedGameLogin;
        if (!credentials) throw new Error('Sign into the launcher again to use automatic game login.');
        return credentials;
      }, onLaunched: () => applyLauncherLaunchBehavior(settings.launchBehavior, { quit: () => app.quit(), minimize: () => { if (window && !window.isDestroyed()) window.minimize(); } }) });
    } catch (error) { game = null; throw error; }
    // Observe the independent process without owning its lifetime or I/O.
    const monitor = setInterval(() => {
      try { process.kill(launched.pid, 0); }
      catch (error) {
        if (error.code !== 'ESRCH') return;
        clearInterval(monitor);
        if (game === launched) game = null;
        sendStatus('launcher:game-exit');
      }
    }, 2000);
    monitor.unref();
    return { running: true };
  });
  handle('launcher:open-folder', async () => {
    const info = await clientInfo();
    if (!info.installed) throw new Error('Choose your installed client first.');
    const result = await shell.openPath(info.path);
    if (result) throw new Error(result);
  });
  handle('launcher:external', async key => {
    if (typeof key !== 'string' || !Object.hasOwn(config.links, key)) throw new Error('Unknown service.');
    if (localTesting && (key === 'account' || key === 'register')) { await shell.openExternal(config.links[key]); return; }
    await shell.openExternal(externalUrl(config.links[key]));
  });
  handle('launcher:database-view', async request => {
    if (!request || typeof request !== 'object') throw new Error('Invalid database view request.');
    if (request.visible === false) {
      for (const view of embeddedViews.values()) if (!view.webContents.isDestroyed()) view.setVisible(false);
      return { visible: false };
    }
    const view = ensureDatabaseView(request.page || 'database');
    for (const other of embeddedViews.values()) if (other !== view && !other.webContents.isDestroyed()) other.setVisible(false);
    view.setBounds(databaseBounds(request.bounds));
    view.setVisible(true);
    return { visible: true };
  });
  handle('launcher:database-reload', async page => {
    const view = ensureDatabaseView(page || 'database');
    view.webContents.reload();
  });
  handle('launcher:issues', async force => readIssues(force === true));
  handle('launcher:open-issue', async number => {
    if (!Number.isInteger(number) || number <= 0) throw new Error('Invalid issue number.');
    await shell.openExternal(`https://github.com/${bugRepository()}/issues/${number}`);
  });
  handle('launcher:submit-bug', submitBugReport);
  handle('launcher:addons', async verify => {
    if (clientMutation) throw new Error('Wait for the addon operation to finish.');
    if (!addonService) throw new Error('Addon catalog is not ready.');
    const info = await clientInfo();
    return addonService.list(info.addonsReady ? info.path : '', verify === true);
  });
  handle('launcher:addon-install', async packageId => mutateClient(async () => {
    if (game) throw new Error('Close the game before installing or repairing addons.');
    if (!addonService) throw new Error('Addon catalog is not ready.');
    const info = await clientInfo();
    if (!info.addonsReady) throw new Error('Choose your installed client first.');
    const plan = await addonService.planInstall(packageId, info.path);
    if (plan.length > 1) {
      const answer = await dialog.showMessageBox(window, { type: 'question', title: nativeText('Required addons'), message: nativeText('Install this addon and its required packages?'), detail: plan.map(pkg => pkg.name).join('\n'), buttons: [nativeText('Cancel'), nativeText('Install all')], defaultId: 1, cancelId: 0 });
      if (answer.response !== 1) return { result: { cancelled: true }, catalog: await addonService.list(info.path) };
    }
    const result = await addonService.install(packageId, info.path);
    return { result, catalog: await addonService.list(info.path) };
  }));
  handle('launcher:addon-uninstall', async (packageId, removeModified) => mutateClient(async () => {
    if (game) throw new Error('Close the game before uninstalling addons.');
    if (!addonService) throw new Error('Addon catalog is not ready.');
    const info = await clientInfo();
    if (!info.addonsReady) throw new Error('Choose your installed client first.');
    const result = await addonService.uninstall(packageId, info.path, removeModified === true);
    return { result, catalog: await addonService.list(info.path) };
  }));
  // ---- community addons (one data file: src/community-addons.json) ----
  const community = new CommunityAddons({ fetchImpl: electronFetch, notify: status => sendStatus('community:progress', status), cacheFile: path.join(app.getPath('userData'), 'community-addons-cache.json') });
  const communityClient = async () => { const info = await clientInfo(); return info.addonsReady || info.installed ? info.path : ''; };
  handle('community:list', async force => community.list(await communityClient(), { check: true, force: force === true }));
  handle('community:install', async id => mutateClient(async () => {
    if (game) throw new Error('Close the game before installing addons.');
    const client = await communityClient(); if (!client) throw new Error('Choose your installed client first.');
    const result = await community.install(String(id), client);
    return { result, list: await community.list(client, { check: false }) };
  }));
  handle('community:remove', async id => mutateClient(async () => {
    if (game) throw new Error('Close the game before removing addons.');
    const client = await communityClient(); if (!client) throw new Error('Choose your installed client first.');
    const result = await community.remove(String(id), client);
    return { result, list: await community.list(client, { check: false }) };
  }));
  handle('community:open', async (id, kind) => { const entry = community.entry(String(id)); const url = kind === 'license' ? entry.licenseUrl || entry.homepage : entry.homepage; await shell.openExternal(url); });
  handle('launcher:clear-cache', async () => mutateClient(async () => {
    if (game) throw new Error('Close the game before clearing its cache.');
    return clearClientCache(settings?.installPath);
  }));
  handle('launcher:open-addons-folder', async () => {
    const info = await clientInfo();
    if (!info.addonsReady) throw new Error('Choose your installed client first.');
    writableClient(info.path);
    await safePath(info.path, 'Interface/AddOns/.probe', true);
    const folder = path.join(info.path, 'Interface', 'AddOns');
    await fs.mkdir(folder, { recursive: true });
    const result = await shell.openPath(folder);
    if (result) throw new Error(result);
  });

  // ---- CoA Custom Races: server, modules and realmlist ----
  const coa = new CoaCustom({ fetchImpl: electronFetch, notify: status => sendStatus('coa:progress', status), serverRepository: /^[\w.-]+\/[\w.-]+$/.test(config.serverRepository || '') ? config.serverRepository : '', racesCache: path.join(app.getPath('userData'), 'races-cache.md') });
  const requireServer = async () => {
    if (!settings.serverPath || !(await fs.stat(path.join(settings.serverPath, 'Scripts/manage.py')).catch(() => null))) throw new Error('Create or locate your server first.');
    return settings.serverPath;
  };
  // The address the auth server hands out. "Join a friend" is someone else's server unless this PC hosts with that address.
  const hosting = () => hostsHere(settings.realmMode, settings.realmlist, networkAddresses(), settings.realmHosting === true);
  const realmAddress = () => settings.realmMode === 'local' || !hosting() ? '127.0.0.1' : settings.realmlist;
  const dashboard = new SquidDashboard({ coa });
  const serverTools = new ServerTools({ coa, notify: status => sendStatus('coa:progress', status) });
  app.on('before-quit', () => dashboard.stopSync());
  const dashboardInfo = async () => ({ ...(await dashboard.info(await requireServer())), newest: await dashboard.newestTag() });
  handle('coa:network', () => networkAddresses());
  if (settings.serverPath) coa.allowRemoteClients(settings.serverPath);
  handle('coa:create-server', async () => {
    const result = await dialog.showOpenDialog(window, { title: nativeText('Choose an EMPTY folder for your server (about 15 GB)'), properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const check = await serverTools.checkFolder(result.filePaths[0]);
    if (check.problems.length) throw new Error(check.problems.join(' '));
    if (check.warnings.length) {
      const answer = await dialog.showMessageBox(window, { type: 'warning', buttons: [nativeText('Use this folder'), nativeText('Cancel')], defaultId: 1, cancelId: 1, message: nativeText('Are you sure about this folder?'), detail: check.warnings.join('\n') });
      if (answer.response !== 0) return null;
    }
    const created = await coa.createServer(result.filePaths[0]);
    await persist({ ...settings, serverPath: created.path, localMode: true, versions: { ...settings.versions, server: created.version } });
    // The image carries the races of its own release; a newer races release (e.g. a new race) is applied once, here.
    if (settings.modules?.races) { try { const sync = await coa.syncRacesServer(created.path); if (sync.applied) await persist({ ...settings, versions: { ...settings.versions, races: sync.tag } }); } catch { /* Apply modules or the Updates tab retries */ } }
    return created;
  });
  handle('coa:locate-server', async () => {
    const result = await dialog.showOpenDialog(window, { title: nativeText('Choose your CoA server folder'), properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    if (!(await fs.stat(path.join(result.filePaths[0], 'Scripts/manage.py')).catch(() => null))) throw new Error('That folder is not a CoA server (Scripts/manage.py is missing).');
    await persist({ ...settings, serverPath: result.filePaths[0], localMode: true });
    return { path: settings.serverPath };
  });
  handle('coa:start-server', async () => {
    const root = await requireServer();
    // The switch is only written by Apply modules otherwise: a created or located server refused every custom race.
    if (settings.modules?.races) await coa.enableRaces(root);
    await coa.startServer(root, realmAddress());
    serverStartedAt = Date.now();
    // The dashboard runs only while the server runs; a failure here must not fail the server start.
    if (await dashboard.installedVersion(root)) dashboard.start(root).then(url => { dashboardTarget = url; }, () => {});
  });
  handle('coa:stop-server', async () => { const root = await requireServer(); await dashboard.stop(); dashboardTarget = ''; serverStartedAt = 0; return coa.stopServer(root); });
  handle('coa:apply-modules', async choice => {
    if (!choice || typeof choice !== 'object') throw new Error('Invalid module choice.');
    const modules = { squid: choice.squid === true, devMenu: choice.devMenu === true, races: choice.races === true };
    if (game) throw new Error('Close the game before applying modules.');
    const info = await clientInfo();
    if (!info.installed && (modules.squid || modules.devMenu || modules.races)) throw new Error('Download or locate the game client first.');
    if (info.installed) { writableClient(info.path); await requireGameClosed(info.path); }
    const result = await mutateClient(() => coa.applyModules({ serverPath: settings.serverPath, clientPath: info.installed ? info.path : '', ...modules, have: { squid: !!settings.versions?.squid, devMenu: !!settings.versions?.devMenu, races: !!settings.versions?.races } }));
    await persist({ ...settings, modules, customOwned: result.owned || (modules.races ? settings.customOwned : []), versions: { ...settings.versions, ...result.versions } });
    return result;
  });
  // ---- updates, connected to each repository's latest GitHub release ----
  handle('coa:updates', async () => (await forgetGoneServer(), { installed: settings.versions, latest: await coa.latestVersions(), modules: settings.modules, server: settings.serverPath, serverRepo: coa.sources.server, foreignServer: coa.foreignServer(settings.serverPath), own: !!settings.serverPath && coa.isOwnServer(settings.serverPath) }));
  handle('coa:update-server', async () => {
    const result = await coa.updateServer(await requireServer(), settings.versions.server);
    await persist({ ...settings, versions: { ...settings.versions, server: result.version } });
    return result;
  });
  handle('coa:update-module', async key => {
    if (!['squid', 'devMenu', 'races'].includes(key)) throw new Error('Unknown module.');
    if (game) throw new Error('Close the game before updating.');
    const info = await clientInfo();
    if (!info.installed) throw new Error('Download or locate the game client first.');
    writableClient(info.path); await requireGameClosed(info.path);
    const result = await mutateClient(() => coa.applyModules({ clientPath: info.path, serverPath: key === 'races' ? settings.serverPath : '', only: key }));
    await persist({ ...settings, modules: { ...settings.modules, ...(key === 'races' && { races: true }) }, customOwned: result.owned || settings.customOwned, versions: { ...settings.versions, ...result.versions } });
    return result;
  });
  // ---- backups and troubleshooting ----
  handle('coa:backups', async () => coa.listBackups(await requireServer()));
  handle('coa:backup', async () => coa.backup(await requireServer(), 'manual'));
  handle('coa:restore', async name => coa.restore(await requireServer(), String(name)));
  handle('coa:open-backups', async () => {
    const dir = coa.backupDir(await requireServer());
    await fs.mkdir(dir, { recursive: true });
    const result = await shell.openPath(dir);
    if (result) throw new Error(result);
  });
  handle('coa:troubleshoot', async () => {
    const info = await clientInfo();
    let extra = [];
    if (settings.serverPath) { try { extra = (await networkReport()).items; } catch { /* the rest of the report still helps */ } }
    return coa.troubleshoot({ serverPath: settings.serverPath, clientPath: info.path || '', realmlist: settings.serverPath && hosting() ? '127.0.0.1' : settings.realmlist, realmMode: settings.realmMode, modules: settings.modules, versions: settings.versions, serverAddress: settings.serverPath ? realmAddress() : settings.realmlist, extra });
  });
  // ---- accounts and deleting ----
  handle('coa:accounts', async () => coa.listAccounts(await requireServer()));
  handle('coa:create-account', async data => coa.createAccount(await requireServer(), { username: data?.username, password: data?.password, gm: data?.gm === true }));
  // ---- Server page: where the server lives, its state, world settings ----
  const stoppedOrThrow = async (root, what) => { const s = await serverTools.status(root); if (!s || s.mysql || s.auth || s.world) throw new Error(`Stop the server before ${what}.`); };
  handle('server:info', async () => {
    const root = await requireServer();
    const info = await serverTools.info(root, { versionHint: settings.versions?.server || '', startedAt: serverStartedAt });
    const old = settings.oldServerPath;
    return { ...info, oldPath: old && !(await fs.stat(path.join(old, 'Scripts/manage.py')).catch(() => null)) ? '' : old || '' };
  });
  handle('server:size', async () => serverTools.folderSize(await requireServer()));
  handle('server:old-size', async () => { if (!settings.oldServerPath) throw new Error('There is no old copy.'); return serverTools.folderSize(settings.oldServerPath); });
  handle('server:open-folder', async () => { const result = await shell.openPath(await requireServer()); if (result) throw new Error(result); });
  handle('server:forget', async () => { const root = await requireServer(); await stoppedOrThrow(root, 'forgetting it'); await persist({ ...settings, serverPath: '', versions: { ...settings.versions, server: '' } }); return true; });
  // Step 1 of a move: pick the folder and check it; nothing is changed yet.
  handle('server:move-pick', async () => {
    const root = await requireServer();
    const picked = await dialog.showOpenDialog(window, { title: nativeText('Choose an EMPTY folder for the server (another drive is fine)'), properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const scan = await serverTools.scan(root, { skip: rel => rel === '.state' });
    const check = await serverTools.checkFolder(picked.filePaths[0], { source: root, bytes: scan.bytes, longest: scan.longest });
    return { dest: path.resolve(picked.filePaths[0]), bytes: scan.bytes, ...check };
  });
  // Step 2: copy, check, switch. The old folder stays until "Delete old copy".
  handle('server:move', async dest => {
    const root = await requireServer();
    const moved = await serverTools.move(root, String(dest || ''), { beforeStop: async () => { await dashboard.stop(); dashboardTarget = ''; serverStartedAt = 0; } });
    await persist({ ...settings, serverPath: moved.path, oldServerPath: root });
    return moved;
  });
  handle('server:delete-old', async () => { await serverTools.deleteOld(settings.oldServerPath, await requireServer()); await persist({ ...settings, oldServerPath: '' }); return true; });
  handle('server:forget-old', async () => { await persist({ ...settings, oldServerPath: '' }); return true; });
  handle('server:set-ports', async values => serverTools.setPorts(await requireServer(), values && typeof values === 'object' ? values : {}));
  // Can friends reach this server? Reads the realm list, listening sockets and Windows Firewall (nothing is changed).
  const networkReport = async () => {
    const root = await requireServer();
    const ports = await serverTools.ports(root);
    const authExe = path.join(root, 'Core', 'authserver.exe'); const worldExe = path.join(root, 'Core', 'worldserver.exe');
    const status = await serverTools.status(root);
    let dbAddress = null;
    if (status?.mysql) { const row = await coa.sql(root, 'SELECT address FROM acore_auth.realmlist WHERE id=1;').catch(() => null); dbAddress = row === null ? null : row.trim(); }
    const snap = await netcheck.snapshot({ authPort: ports.authPort, worldPort: ports.worldPort, authExe, worldExe });
    return { ...netcheck.evaluate(snap, { authPort: ports.authPort, worldPort: ports.worldPort, authExe, worldExe, running: !!(status && (status.auth || status.world)), address: realmAddress(), dbAddress, mode: settings.realmMode, hosting: hosting() }), ports, address: realmAddress() };
  };
  handle('server:network', networkReport);
  // One UAC prompt, a fixed script with validated ports and paths. Declining changes nothing.
  const firewallAction = async script => {
    const result = await netcheck.elevate(script);
    if (result.declined) throw new Error('Windows asked for permission and it was declined, so nothing was changed.');
    if (!result.ok) throw new Error('The firewall change did not complete (administrator rights are needed). Nothing else was changed.');
    return networkReport();
  };
  handle('server:firewall-allow', async () => {
    const root = await requireServer(); const ports = await serverTools.ports(root);
    return firewallAction(netcheck.allowScript({ authPort: ports.authPort, worldPort: ports.worldPort, authExe: path.join(root, 'Core', 'authserver.exe'), worldExe: path.join(root, 'Core', 'worldserver.exe') }));
  });
  handle('server:firewall-remove', async () => { await requireServer(); return firewallAction(netcheck.removeScript()); });
  handle('server:world-options', async () => serverTools.worldOptions(await requireServer()));
  handle('server:set-world-option', async (key, value) => serverTools.setWorldOption(await requireServer(), String(key), value));
  handle('coa:delete-server', async () => {
    const root = await requireServer();
    await coa.deleteServer(root);
    await persist({ ...settings, serverPath: '', versions: { ...settings.versions, server: '' } });
    return true;
  });
  handle('coa:delete-client', async () => {
    if (game) throw new Error('Close the game before deleting the client.');
    const info = await clientInfo();
    if (!info.installed || !info.path) throw new Error('No game client is installed.');
    const dir = path.resolve(info.path);
    // Only a folder that is clearly a game client, never a drive root or a home folder.
    if (path.dirname(dir) === dir || dir === path.resolve(os.homedir()) || !(await fs.stat(path.join(dir, 'Data')).catch(() => null)) || !(await fs.stat(path.join(dir, 'Ascension.exe')).catch(() => null) || await fs.stat(path.join(dir, 'CoACustomRace.exe')).catch(() => null))) throw new Error('That folder does not look like a game client, so it was not deleted.');
    await requireGameClosed(dir);
    await mutateClient(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }));
    await persist({ ...settings, modules: { squid: false, devMenu: false, races: false }, customOwned: [], versions: { ...settings.versions, squid: '', devMenu: '', races: '' } });
    return true;
  });
  // ---- SquidBots dashboard ----
  handle('coa:bot-options', async () => coa.botOptions(await requireServer()));
  handle('coa:set-bot-option', async (key, value) => coa.setBotOption(await requireServer(), String(key), value));
  handle('coa:bot-stats', async () => coa.botStats(await requireServer()));
  handle('coa:bot-schema', async () => coa.botSchema(await requireServer()));
  handle('coa:set-bot-schema-option', async (key, value) => coa.setBotSchemaOption(await requireServer(), String(key), value));
  handle('coa:ah-bot', async () => coa.ahBot(await requireServer()));
  handle('coa:set-ah-bot', async (field, value) => coa.setAhBot(await requireServer(), String(field), value));
  handle('coa:dash-info', dashboardInfo);
  handle('coa:dash-install', async () => { const root = await requireServer(); const result = await dashboard.install(root); return { ...(await dashboardInfo()), notes: result.notes }; });
  // Starts the dashboard when the server is running and returns its address for the embedded view.
  handle('coa:dash-open', async () => { const root = await requireServer(); dashboardTarget = await dashboard.start(root); return dashboardInfo(); });
  handle('coa:dash-stop', async () => { await dashboard.stop(); dashboardTarget = ''; return dashboardInfo(); });
  handle('coa:dash-browser', async () => { if (!dashboardTarget) throw new Error('The dashboard is not running.'); await shell.openExternal(localDashboardUrl(dashboardTarget).href); });
  handle('coa:reset-bots', async () => coa.resetBots(await requireServer(), realmAddress()));
  // ---- races and bot races ----
  handle('coa:races', () => coa.races());
  handle('coa:bot-races', async () => coa.botRaces(await requireServer()));
  handle('coa:set-bot-races', async allowed => {
    if (!Array.isArray(allowed) || !allowed.every(Number.isInteger)) throw new Error('Invalid race list.');
    const races = await coa.races();
    const known = [...new Set(races.flatMap(race => race.ids))];
    const root = await requireServer();
    const result = await coa.setBotRaces(root, allowed.filter(id => known.includes(id)), known, await coa.serverRaceIds(root));
    await coa.setBotGenders(root, races);
    return result;
  });
  handle('coa:set-realm', async (mode, address, hostingChoice) => {
    if (!['local', 'lan', 'hamachi', 'tailscale', 'custom'].includes(mode)) throw new Error('Unknown realm mode.');
    const value = mode === 'local' ? '127.0.0.1' : String(address || '').trim();
    if (!hostnameOk(value)) throw new Error('Enter a valid IP address or host name.');
    await persist({ ...settings, realmMode: mode, realmlist: value, realmHosting: mode === 'custom' && hostingChoice === true, localMode: true });
    // Hosting: tell the running server which address to hand out. A Tailscale or LAN IP typed into
    // "Join a friend" is still this PC, so the auth realm address has to change too. Someone else's
    // address only updates the client realmlist.
    let server = 'not hosting';
    let restart = false;
    if (hosting() && settings.serverPath) {
      try { await coa.setRealmAddress(settings.serverPath, value); server = 'updated'; }
      catch { server = 'applies at next server start'; }
      // Friends can only connect while the auth and world servers listen on every address; that is applied when the server starts.
      try { const changed = await coa.setBind(settings.serverPath, value !== '127.0.0.1'); const running = await serverTools.status(settings.serverPath); restart = changed && !!(running && (running.auth || running.world)); } catch { /* applied at the next start */ }
    }
    return { realmlist: value, server, restart };
  });
  handle('coa:open', async key => {
    const urls = { coffee: 'https://buymeacoffee.com/ilusixne', duff: 'https://github.com/Duff-SPP/ConquestOfAzerothCoreLauncher', races: 'https://github.com/ilusixn/CustomRacesCoa/releases/tag/coa-custom-2.0', devmenu: 'https://github.com/ilusixn/ilusixn-dev-menu/releases/latest', squid: 'https://github.com/Zyth45/squidbots-addon', hamachi: 'https://vpn.net/', client: 'https://conquestofazerothcore.to/download/windows' };
    if (!Object.hasOwn(urls, key)) throw new Error('Unknown link.');
    await shell.openExternal(urls[key]);
  });

  await window.loadURL(appUrl);
  setTimeout(() => launcherUpdates.check(), 5000).unref();
  setInterval(() => launcherUpdates.check(), 4 * 60 * 60 * 1000).unref();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.whenReady().then(main).catch(error => { dialog.showErrorBox(nativeText('Launcher could not start'), error.message); app.quit(); });
  app.on('window-all-closed', () => app.quit());
}

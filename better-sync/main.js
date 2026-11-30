'use strict';

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Modal,
  Notice,
  Platform,
  TFile,
  TFolder,
  requestUrl,
  debounce,
  arrayBufferToBase64,
  base64ToArrayBuffer,
  normalizePath,
  moment,
  setIcon,
} = require('obsidian');

const CLIENT_ID = 'Ov23liixvgBUFu8Vy77t';

const DEFAULTS = {
  token: '',
  user: '',
  repo: '',
  branch: 'main',
  private: true,
  mode: 'idle',
  seconds: 60,
  message: 'vault backup: {{date}} {{time}}',
  index: {},
  indexKey: '',
  head: '',
};

const MODES = {
  manual: 'Manually',
  interval: 'Every X seconds',
  idle: 'X seconds after I stop editing',
};

const EMPTY_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const RETRY_DELAY = 2500;
const CHECK_INTERVAL = 60000;

class RetryError extends Error {}
class PausedError extends Error {}

async function gitSha(buf) {
  const header = new TextEncoder().encode(`blob ${buf.byteLength}\0`);
  const data = new Uint8Array(header.length + buf.byteLength);
  data.set(header);
  data.set(new Uint8Array(buf), header.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', data));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

const textSha = (text) => gitSha(new TextEncoder().encode(text).buffer);

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const other = new Uint8Array(b);
  return new Uint8Array(a).every((byte, i) => byte === other[i]);
}

function decodeText(buf) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

function* batches(entries, maxBytes = 2_000_000, maxItems = 200) {
  let batch = [];
  let size = 0;
  for (const entry of entries) {
    const n = (entry.content?.length ?? 0) + entry.path.length + 100;
    if (batch.length && (size + n > maxBytes || batch.length >= maxItems)) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(entry);
    size += n;
  }
  if (batch.length) yield batch;
}

const IGNORE_FILE = '.gitignore';

const escapeRegExp = (text) => text.replace(/[.+*?^${}()|[\]\\]/g, '\\$&');

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '\\' && i + 1 < glob.length) re += escapeRegExp(glob[++i]);
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += escapeRegExp(c);
  }
  return re;
}

function parseIgnore(text) {
  const rules = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    line = line.replace(/\/+$/, '');
    if (!line) continue;
    const anchored = line.includes('/');
    const body = globToRegExp(line.replace(/^\//, ''));
    rules.push({ negate, dirOnly, re: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`) });
  }
  return rules;
}

function matchIgnore(rules, path, isDir) {
  let ignored = false;
  for (const rule of rules) {
    if ((!rule.dirOnly || isDir) && rule.re.test(path)) ignored = !rule.negate;
  }
  return ignored;
}

function isIgnored(rules, path, isDir = false) {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (matchIgnore(rules, parts.slice(0, i).join('/'), true)) return true;
  }
  return matchIgnore(rules, path, isDir);
}

const ignoreRule = (path, isDir) => `/${path.replace(/[*?[\]\\]/g, '\\$&')}${isDir ? '/' : ''}`;

function moveIgnoreRules(text, from, to, isDir) {
  const oldRules = [ignoreRule(from, isDir), `/${from}${isDir ? '/' : ''}`];
  return text
    .split('\n')
    .map((line) => {
      const start = line.startsWith('!') ? 1 : 0;
      const rule = line.slice(start);
      const old = oldRules.find((r) => (isDir ? rule.startsWith(r) : rule.trimEnd() === r));
      return old ? line.slice(0, start) + ignoreRule(to, isDir) + rule.slice(old.length) : line;
    })
    .join('\n');
}

const isSafePath = (path) =>
  path === normalizePath(path) && !path.includes('\\') && path.split('/').every((part) => part && !part.startsWith('.'));

async function parallel(items, task, limit = 6) {
  const queue = [...items];
  const worker = async () => {
    try {
      while (queue.length) await task(queue.shift());
    } catch (e) {
      queue.length = 0;
      throw e;
    }
  };
  const results = await Promise.allSettled(Array.from({ length: limit }, worker));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

const refPath = (branch) => branch.split('/').map(encodeURIComponent).join('/');
const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

class BetterSyncPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.dirty = new Set();
    this.fullScan = true;
    this.lastChange = 0;
    this.lastSync = 0;
    this.deviceId = this.app.loadLocalStorage('better-sync-device');
    if (!this.deviceId) {
      this.deviceId = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
      this.app.saveLocalStorage('better-sync-device', this.deviceId);
    }
    await this.loadIgnore();

    this.statusEl = this.addStatusBarItem();
    if (Platform.isMobile) this.createSyncButton();
    this.setStatus(this.settings.repo ? 'idle' : 'not configured');
    this.addRibbonIcon('refresh-cw', 'Sync vault to GitHub', () => this.sync(true));
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => this.sync(true) });
    this.addSettingTab(new BetterSyncSettingTab(this.app, this));
    this.applySchedule();

    this.app.workspace.onLayoutReady(() => {
      for (const event of ['create', 'modify', 'delete', 'rename']) {
        this.registerEvent(this.app.vault.on(event, (file, oldPath) => this.onChange(file, oldPath)));
      }
      if (this.buttonEl) {
        this.placeSyncButton();
        this.registerEvent(this.app.workspace.on('layout-change', () => this.placeSyncButton()));
      }
      this.registerDomEvent(window, 'focus', () => this.checkRemote());
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (!document.hidden) this.checkRemote();
        else if (this.dirty.size && this.settings.mode !== 'manual') this.sync();
      });
      if (this.settings.mode !== 'manual') this.sync();
    });
  }

  onunload() {
    this.unloaded = true;
    window.clearInterval(this.intervalId);
    this.idleSync?.cancel();
  }

  save() {
    return this.saveData(this.settings);
  }

  setStatus(text) {
    this.status = text;
    this.statusEl.setText(`Better Sync: ${text}`);
    this.updateSyncButton();
  }

  createSyncButton() {
    this.buttonEl = createEl('button', { cls: 'better-sync-button' });
    this.buttonEl.createSpan('better-sync-dot');
    this.buttonTextEl = this.buttonEl.createSpan();
    this.register(() => this.buttonEl.remove());
    this.registerDomEvent(this.buttonEl, 'click', () => this.sync(true));
    this.registerInterval(window.setInterval(() => this.updateSyncButton(), 1000));
  }

  placeSyncButton() {
    const name = this.app.workspace.leftSplit?.containerEl?.querySelector('.workspace-drawer-header-name');
    if (name && !name.contains(this.buttonEl)) name.append(this.buttonEl);
    this.updateSyncButton();
  }

  updateSyncButton() {
    if (!this.buttonEl?.isConnected || document.hidden) return;
    const state = this.status.split(/[ …]/)[0];
    const next = this.nextSyncAt();
    let text = next ? `${Math.max(0, Math.ceil((next - Date.now()) / 1000))}s` : '';
    if (state === 'syncing') text = '…';
    else if (state === 'action') text = '!';
    else if (state === 'error') text = `! ${text}`.trim();
    this.buttonEl.dataset.state = state;
    this.buttonEl.setAttribute('aria-label', `Sync now (${this.status})`);
    if (this.buttonTextEl.textContent !== text) this.buttonTextEl.textContent = text;
  }

  nextSyncAt() {
    const { mode, seconds, token, repo } = this.settings;
    if (!token || !repo || mode === 'manual') return null;
    if (mode === 'interval') return this.tickAt;
    const ready = Math.max(this.lastChange + seconds * 1000, this.lastSync + 10000);
    const check = this.tickAt + Math.max(0, Math.ceil((ready - this.tickAt) / CHECK_INTERVAL)) * CHECK_INTERVAL;
    return this.idleAt ? Math.min(check, this.idleAt) : check;
  }

  applySchedule() {
    window.clearInterval(this.intervalId);
    this.idleSync?.cancel();
    this.idleSync = null;
    this.idleAt = 0;
    const ms = Math.max(5, this.settings.seconds) * 1000;
    const every = (delay, task) => {
      this.tickAt = Date.now() + delay;
      this.intervalId = window.setInterval(() => {
        this.tickAt = Date.now() + delay;
        task();
      }, delay);
    };
    if (this.settings.mode === 'interval') {
      every(ms, () => this.syncing || this.sync());
    } else if (this.settings.mode === 'idle') {
      this.idleSync = debounce(() => this.sync(), ms, true);
      every(CHECK_INTERVAL, () => this.checkRemote());
    }
  }

  async readIgnore() {
    const { adapter } = this.app.vault;
    return (await adapter.exists(IGNORE_FILE)) ? adapter.read(IGNORE_FILE) : null;
  }

  setIgnore(text) {
    this.ignoreText = text ?? '';
    this.rules = parseIgnore(this.ignoreText);
  }

  async loadIgnore() {
    const text = (await this.readIgnore()) ?? '';
    if (text === this.ignoreText) return;
    this.setIgnore(text);
    this.fullScan = true;
  }

  async updateIgnore(update) {
    const { adapter } = this.app.vault;
    if (!(await adapter.exists(IGNORE_FILE))) await adapter.write(IGNORE_FILE, '');
    this.setIgnore(await adapter.process(IGNORE_FILE, update));
    this.fullScan = true;
    this.markChanged();
  }

  writeIgnore(text) {
    return this.updateIgnore(() => (text && !text.endsWith('\n') ? `${text}\n` : text));
  }

  setExcluded(path, isDir, excluded) {
    const rule = ignoreRule(path, isDir);
    const own = [rule, `/${path}${isDir ? '/' : ''}`].flatMap((r) => [r, `!${r}`]);
    return this.updateIgnore((text) => {
      const lines = text.split(/\r?\n/).filter((l) => !own.includes(l.trim()));
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      if (isIgnored(parseIgnore(lines.join('\n')), path, isDir) !== excluded) lines.push(excluded ? rule : `!${rule}`);
      return lines.length ? `${lines.join('\n')}\n` : '';
    });
  }

  markChanged() {
    this.lastChange = Date.now();
    if (this.idleSync) this.idleAt = this.lastChange + Math.max(5, this.settings.seconds) * 1000;
    if (this.settings.repo && !this.syncing) this.setStatus('changes pending');
    this.idleSync?.();
  }

  onChange(file, oldPath) {
    const isDir = !(file instanceof TFile);
    if (oldPath) {
      const move = (text) => moveIgnoreRules(text, oldPath, file.path, isDir);
      const text = move(this.ignoreText);
      if (text !== this.ignoreText) {
        this.setIgnore(text);
        this.updateIgnore(move).catch((e) => console.error('[better-sync]', e));
      }
    }
    if (isDir) return;
    const paths = [file.path, oldPath].filter((p) => p && !isIgnored(this.rules, p));
    if (!paths.length) return;
    paths.forEach((p) => this.dirty.add(p));
    this.markChanged();
  }

  async api(method, path, body) {
    if (this.unloaded) throw new Error('the plugin was turned off.');
    const res = await requestUrl({
      url: `https://api.github.com${path}`,
      method,
      headers: {
        Authorization: `Bearer ${this.settings.token}`,
        Accept: 'application/vnd.github+json',
        'Cache-Control': 'no-cache',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      contentType: body ? 'application/json' : undefined,
      body: body ? JSON.stringify(body) : undefined,
      throw: false,
    });
    let data = null;
    try {
      data = res.json;
    } catch {}
    if (res.status >= 400) {
      const error = new Error(data?.message ?? `GitHub error ${res.status}`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  async login() {
    if (!CLIENT_ID) {
      new Notice('Better Sync: set CLIENT_ID in main.js first.');
      return;
    }
    const post = (url, params) =>
      requestUrl({
        url,
        method: 'POST',
        headers: { Accept: 'application/json' },
        contentType: 'application/x-www-form-urlencoded',
        body: new URLSearchParams(params).toString(),
        throw: false,
      }).then((res) => res.json);

    const code = await post('https://github.com/login/device/code', { client_id: CLIENT_ID, scope: 'repo' });
    if (!code.device_code) {
      new Notice(`Better Sync: ${code.error_description ?? 'login failed'}`);
      return;
    }
    const modal = new LoginModal(this.app, code);
    modal.open();
    window.open(code.verification_uri);

    let interval = (code.interval ?? 5) * 1000;
    const deadline = Date.now() + code.expires_in * 1000;
    while (modal.isOpen && Date.now() < deadline) {
      await wait(interval);
      const res = await post('https://github.com/login/oauth/access_token', {
        client_id: CLIENT_ID,
        device_code: code.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (res.access_token) {
        this.settings.token = res.access_token;
        this.settings.user = (await this.api('GET', '/user')).login;
        await this.save();
        new Notice(`Better Sync: logged in as ${this.settings.user}`);
        break;
      }
      if (res.error === 'slow_down') interval += 5000;
      else if (res.error !== 'authorization_pending') {
        new Notice(`Better Sync: ${res.error_description ?? res.error}`);
        break;
      }
    }
    modal.close();
  }

  async logout() {
    Object.assign(this.settings, { token: '', user: '', repo: '', index: {}, indexKey: '', head: '' });
    this.repos = null;
    await this.save();
  }

  async listRepos(refresh = false) {
    if (!this.repos || refresh) {
      const list = await this.api('GET', '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator');
      this.repos = list.map((r) => ({ name: r.full_name, private: r.private }));
    }
    return this.repos;
  }

  async createRepo(name) {
    const repo = await this.api('POST', '/user/repos', {
      name,
      private: this.settings.private,
      auto_init: true,
      description: 'Obsidian vault',
    });
    this.settings.repo = repo.full_name;
    this.repos = null;
    await this.save();
    new Notice(`Better Sync: created ${repo.full_name}`);
  }

  async setVisibility(isPrivate) {
    if (this.settings.repo) {
      await this.api('PATCH', `/repos/${this.settings.repo}`, { private: isPrivate });
      this.repos = null;
    }
    this.settings.private = isPrivate;
    await this.save();
  }

  notify(message, always) {
    if (always || message !== this.lastNotice) new Notice(`Better Sync: ${message}`);
    this.lastNotice = message;
  }

  checkRemote() {
    const { mode, seconds } = this.settings;
    if (mode === 'manual' || this.syncing || document.hidden) return;
    if (Date.now() >= Math.max(this.lastChange + seconds * 1000, this.lastSync + 10000)) this.sync();
  }

  async sync(manual = false) {
    const s = this.settings;
    if (!s.token || !s.repo || !this.app.workspace.layoutReady) {
      if (manual) new Notice('Better Sync: log in and choose a repository first.');
      return;
    }
    if (this.syncing) {
      this.pending = manual || this.pending === 'manual' ? 'manual' : 'auto';
      return;
    }
    this.syncing = true;
    this.lastSync = Date.now();
    this.idleSync?.cancel();
    this.idleAt = 0;
    this.setStatus('syncing…');
    try {
      const { down, up, conflicts, skipped } = await this.syncWithRetry(manual);
      this.setStatus(this.dirty.size || this.fullScan ? 'changes pending' : `synced ${moment().format('HH:mm')}`);
      if (manual) new Notice(down || up ? `Better Sync: ${down} downloaded, ${up} uploaded` : 'Better Sync: already up to date');
      if (conflicts) {
        new Notice(`Better Sync: ${conflicts} files changed on two devices. Both versions were kept: look for "conflict" in the name.`, 0);
      }
      if (skipped.length) this.notify(`could not save ${skipped.join(', ')}`, manual);
      else this.lastNotice = '';
    } catch (e) {
      this.setStatus(e instanceof PausedError ? 'action needed' : 'error');
      this.notify(e.message, manual);
      if (!(e instanceof PausedError)) console.error('[better-sync]', e);
    } finally {
      this.syncing = false;
      const { pending } = this;
      this.pending = null;
      if (pending) this.sync(pending === 'manual');
    }
  }

  async syncWithRetry(manual) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.syncOnce(manual);
      } catch (e) {
        if (!(e instanceof RetryError)) throw e;
        if (attempt === 3) throw new Error('files are still changing, trying again later.');
        await wait(RETRY_DELAY);
      }
    }
  }

  async syncOnce(manual) {
    const s = this.settings;
    const { vault } = this.app;
    const target = (this.target = { repo: s.repo, branch: s.branch });
    const key = `${s.repo}#${s.branch}#${this.deviceId}`;
    let commit = await this.getRef(target.branch);
    const linked = s.indexKey === key && !!commit;
    if (!linked && !manual) throw new PausedError('press Sync now to review the first sync on this device.');
    commit ??= await this.createBranch();

    const localIgnore = await this.readIgnore();
    if ((localIgnore ?? '') !== this.ignoreText) {
      this.setIgnore(localIgnore);
      this.fullScan = true;
    }
    const full = manual || !linked || this.fullScan;
    if (!full && !this.dirty.size && commit === s.head) return { down: 0, up: 0, conflicts: 0, skipped: [] };

    const index = new Map(linked ? Object.entries(s.index) : []);
    const persist = async (head = '') => {
      if (s.repo !== target.repo || s.branch !== target.branch) return;
      Object.assign(s, { index: Object.fromEntries(index), indexKey: key, head });
      await this.save();
    };
    const snapshot = [...this.dirty];
    this.dirty.clear();
    this.fullScan = false;
    let applying = false;

    try {
      const remote = full || commit !== s.head ? await this.remoteFiles(commit) : new Map(index);
      const ignoreText = await this.mergeIgnore(localIgnore, index.get(IGNORE_FILE), remote.get(IGNORE_FILE));
      const rules = parseIgnore(ignoreText ?? '');
      const all = full || (ignoreText ?? '') !== this.ignoreText;
      const canSync = (path) => isSafePath(path) && !isIgnored(rules, path);
      const { paths, files } = this.listPaths({ all, snapshot, index, remote, canSync });
      const { plan, ours } = await this.planSync({ paths, files, index, remote, canSync });
      await this.reviewPlan({ plan, linked, manual, total: index.size });

      applying = true;
      const checkRules = () => {
        if (this.ignoreText !== (ignoreText ?? '')) throw new RetryError();
      };
      for (const [path, sha] of plan.same) {
        if (sha) index.set(path, sha);
        else index.delete(path);
      }
      await this.applyIgnore(localIgnore, ignoreText);
      if (remote.has(IGNORE_FILE)) index.set(IGNORE_FILE, remote.get(IGNORE_FILE));
      const skipped = await this.pull({ plan, ours, index, remote });
      await persist();

      const { head, up } = await this.push({ plan, index, remote, commit, ignoreText, canSync, checkRules });
      const down = plan.download.length + plan.trash.length - skipped.length;
      if (down || plan.conflict.length) await this.settle(index);
      await persist(skipped.length ? '' : head);
      return { down: Math.max(0, down), up, conflicts: plan.conflict.length, skipped };
    } catch (e) {
      snapshot.forEach((p) => this.dirty.add(p));
      this.fullScan = true;
      if (applying) await persist();
      throw e;
    }
  }

  listPaths({ all, snapshot, index, remote, canSync }) {
    const files = new Map();
    for (const file of this.app.vault.getFiles()) {
      if (canSync(file.path)) files.set(file.path, file);
    }
    const known = [...index.keys(), ...remote.keys()];
    const paths = new Set(
      all ? [...files.keys(), ...known] : [...snapshot, ...known.filter((p) => index.get(p) !== remote.get(p))]
    );
    paths.delete(IGNORE_FILE);
    return { paths, files };
  }

  async planSync({ paths, files, index, remote, canSync }) {
    const { vault } = this.app;
    const plan = { same: [], download: [], trash: [], conflict: [], upload: [], remove: [], exclude: [] };
    const ours = new Map();
    for (const path of paths) {
      const base = index.get(path);
      const theirs = remote.get(path);
      if (!canSync(path)) {
        if (base && theirs) plan.exclude.push(path);
        else plan.same.push([path]);
        continue;
      }
      const file = files.get(path);
      const local = file && (await gitSha(await vault.readBinary(file)));
      if (!local && base && (await vault.adapter.exists(path, true))) continue;
      ours.set(path, local);

      if (local === theirs) plan.same.push([path, local]);
      else if (local === base) plan[theirs ? 'download' : 'trash'].push(path);
      else if (theirs === base) plan[local ? 'upload' : 'remove'].push(path);
      else if (!local || (!base && local === EMPTY_SHA)) plan.download.push(path);
      else if (!theirs || (!base && theirs === EMPTY_SHA)) plan.upload.push(path);
      else plan.conflict.push(path);
    }
    return { plan, ours };
  }

  async reviewPlan({ plan, linked, manual, total }) {
    const many = (count) => count >= 20 || (count >= 3 && count * 2 >= total);
    const deletes = many(plan.trash.length) || many(plan.remove.length);
    if (linked && !deletes) return;
    if (!manual) throw new PausedError('many files would be deleted. Press Sync now to review.');
    const { repo, branch } = this.target;
    const lines = [
      linked ? 'This sync deletes many files. Please check before continuing.' : 'First sync on this device. Nothing will be deleted.',
      `${repo} (${branch})`,
      `Download from GitHub: ${plan.download.length}`,
      `Upload to GitHub: ${plan.upload.length}`,
    ];
    if (plan.conflict.length) lines.push(`Different on both sides (both versions are kept): ${plan.conflict.length}`);
    if (plan.trash.length) lines.push(`Move to this vault's .trash folder: ${plan.trash.length}`);
    if (plan.remove.length) lines.push(`Delete from GitHub: ${plan.remove.length}`);
    if (!(await confirm(this.app, lines.join('\n')))) throw new PausedError('sync cancelled, no files were changed.');
  }

  async mergeIgnore(local, base, theirs) {
    const ours = local === null ? undefined : await textSha(local);
    if (!theirs || ours === theirs || (ours && theirs === base)) return local;
    const text = new TextDecoder().decode(await this.getBlob(theirs));
    if (!ours || ours === base) return text;
    const lines = local.split(/\r?\n/);
    const added = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('!') && !lines.includes(l));
    return added.length ? `${local.trimEnd()}\n${added.join('\n')}\n`.trimStart() : local;
  }

  async applyIgnore(local, text) {
    if (text !== local) {
      const { adapter } = this.app.vault;
      if (local === null) await adapter.write(IGNORE_FILE, text);
      else {
        await adapter.process(IGNORE_FILE, (current) => {
          if (current !== local) throw new RetryError();
          return text;
        });
      }
    }
    this.setIgnore(text);
  }

  async checkUnchanged(path, expected) {
    const { vault, workspace } = this.app;
    const file = vault.getFileByPath(path);
    const data = file && (await vault.readBinary(file));
    const current = data ? await gitSha(data) : undefined;
    if (current !== expected && (expected || current !== EMPTY_SHA)) throw new RetryError();
    const latest = file && (await vault.readBinary(file));
    let changed = vault.getFileByPath(path) !== file || (file && !sameBytes(data, latest));
    workspace.iterateAllLeaves(({ view }) => {
      if (view?.dirty && view.file?.path === path) changed = true;
    });
    if (changed) throw new RetryError();
    return { file, data };
  }

  async writeFile(path, data, expected) {
    const { vault } = this.app;
    const { file, data: oldData } = await this.checkUnchanged(path, expected);
    if (file) {
      const oldText = decodeText(oldData);
      const text = decodeText(data);
      if (oldText === null || text === null) return vault.modifyBinary(file, data);
      return vault.process(file, (current) => {
        if (current.replace(/^\uFEFF/, '') !== oldText.replace(/^\uFEFF/, '')) throw new RetryError();
        return text;
      });
    }
    if (await vault.adapter.exists(path)) throw new Error('A file with a similar name already exists');
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join('/');
      if (vault.getFolderByPath(folder)) continue;
      await vault.createFolder(folder).catch((e) => {
        if (!vault.getFolderByPath(folder)) throw e;
      });
    }
    return vault.createBinary(path, data).catch((e) => {
      throw vault.getFileByPath(path) ? new RetryError() : e;
    });
  }

  async conflictPath(path) {
    const [, name, ext] = path.match(/^(.*?)(\.[^./]*)?$/);
    const copy = `${name} (conflict ${moment().format('YYYY-MM-DD HHmmss')}`;
    for (let i = 1; ; i++) {
      const candidate = `${copy}${i > 1 ? ` ${i}` : ''})${ext ?? ''}`;
      if (!(await this.app.vault.adapter.exists(candidate))) return candidate;
    }
  }

  async trashEmptyFolders(path) {
    const { vault } = this.app;
    for (let dir = path; dir.includes('/'); ) {
      dir = dir.slice(0, dir.lastIndexOf('/'));
      const folder = vault.getFolderByPath(dir);
      if (!folder || folder.children.length) return;
      const { files, folders } = await vault.adapter.list(dir);
      if (files.length || folders.length) return;
      await vault.trash(folder, false);
    }
  }

  async pull({ plan, ours, index, remote }) {
    const { vault } = this.app;
    const skipped = [];
    for (const path of plan.trash) {
      const { file } = await this.checkUnchanged(path, ours.get(path));
      await vault.trash(file, false);
      if (vault.getFileByPath(path)) throw new Error(`could not move ${path} to .trash`);
      index.delete(path);
      await this.trashEmptyFolders(path);
    }
    const conflicts = new Set(plan.conflict);
    await parallel([...plan.download, ...plan.conflict], async (path) => {
      const sha = remote.get(path);
      const data = await this.getBlob(sha);
      try {
        if (conflicts.has(path)) {
          const copy = await this.conflictPath(path);
          await this.writeFile(copy, data);
          plan.upload.push(path, copy);
        } else await this.writeFile(path, data, ours.get(path));
      } catch (e) {
        if (e instanceof RetryError) throw e;
        console.error('[better-sync]', path, e);
        skipped.push(path);
        return;
      }
      index.set(path, sha);
    });
    return skipped;
  }

  async push({ plan, index, remote, commit, ignoreText, canSync, checkRules }) {
    const { vault } = this.app;
    const { repo, branch } = this.target;
    const git = `/repos/${repo}/git`;
    const pushed = new Map();
    const changes = [];
    for (const path of plan.remove) {
      if (vault.getFileByPath(path)) throw new RetryError();
    }
    for (const path of [...plan.remove, ...plan.exclude]) {
      changes.push({ path, mode: '100644', type: 'blob', sha: null });
      pushed.set(path);
    }
    const upload = async (path, buf) => {
      checkRules();
      const sha = await gitSha(buf);
      if (sha === remote.get(path)) return index.set(path, sha);
      changes.push(await this.treeEntry(git, path, buf));
      return pushed.set(path, sha);
    };
    if (ignoreText !== null) await upload(IGNORE_FILE, new TextEncoder().encode(ignoreText).buffer);
    for (const path of plan.upload) {
      const file = vault.getFileByPath(path);
      if (!file) throw new RetryError();
      if (canSync(path)) await upload(path, await vault.readBinary(file));
    }
    if (!changes.length) return { head: commit, up: 0 };

    let tree = (await this.api('GET', `${git}/commits/${commit}`)).tree.sha;
    for (const batch of batches(changes)) {
      tree = (await this.api('POST', `${git}/trees`, { base_tree: tree, tree: batch })).sha;
    }
    const message = this.commitMessage(changes);
    const head = (await this.api('POST', `${git}/commits`, { message, tree, parents: [commit] })).sha;
    checkRules();
    try {
      await this.api('PATCH', `${git}/refs/heads/${refPath(branch)}`, { sha: head, force: false });
    } catch (e) {
      if ((await this.getRef(branch)) !== commit) throw new RetryError();
      throw e;
    }
    for (const [path, sha] of pushed) {
      if (sha) index.set(path, sha);
      else index.delete(path);
    }
    return { head, up: changes.length };
  }

  async settle(index) {
    const { vault } = this.app;
    for (const path of [...this.dirty]) {
      this.dirty.delete(path);
      const file = vault.getFileByPath(path);
      const sha = file ? await vault.readBinary(file).then(gitSha, () => null) : undefined;
      if (sha !== index.get(path)) this.dirty.add(path);
    }
  }

  async treeEntry(git, path, buf) {
    const content = decodeText(buf);
    if (content !== null) return { path, mode: '100644', type: 'blob', content };
    const blob = await this.api('POST', `${git}/blobs`, { content: arrayBufferToBase64(buf), encoding: 'base64' });
    return { path, mode: '100644', type: 'blob', sha: blob.sha };
  }

  async getBlob(sha) {
    const { content } = await this.api('GET', `/repos/${this.target.repo}/git/blobs/${sha}`);
    const data = base64ToArrayBuffer(content.replace(/\s/g, ''));
    if ((await gitSha(data)) !== sha) throw new Error('a download was corrupted, trying again later.');
    return data;
  }

  async getRef(branch) {
    try {
      return (await this.api('GET', `/repos/${this.target.repo}/git/ref/heads/${refPath(branch)}`)).object.sha;
    } catch (e) {
      if (e.status === 404 || e.status === 409) return null;
      throw e;
    }
  }

  async createBranch() {
    const { repo, branch } = this.target;
    const info = await this.api('GET', `/repos/${repo}`);
    const base = await this.getRef(info.default_branch);
    if (base) {
      await this.api('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: base });
      return base;
    }
    const readme = new TextEncoder().encode(`# ${this.app.vault.getName()}\n`);
    const res = await this.api('PUT', `/repos/${repo}/contents/README.md`, {
      message: 'Initial commit',
      content: arrayBufferToBase64(readme.buffer),
      branch,
    });
    return res.commit.sha;
  }

  async remoteFiles(commit) {
    const res = await this.api('GET', `/repos/${this.target.repo}/git/trees/${commit}?recursive=1`);
    if (res.truncated) throw new Error('the repository has too many files to sync safely.');
    return new Map(res.tree.filter((e) => e.type === 'blob' && e.mode !== '120000').map((e) => [e.path, e.sha]));
  }

  commitMessage(changes) {
    const now = moment();
    const vars = {
      date: now.format('YYYY-MM-DD'),
      time: now.format('HH:mm:ss'),
      count: changes.length,
      vault: this.app.vault.getName(),
      files: changes
        .slice(0, 10)
        .map((c) => c.path)
        .join(', '),
    };
    const message = this.settings.message.replace(/{{(\w+)}}/g, (match, key) => (key in vars ? vars[key] : match));
    return message.trim() || 'vault backup';
  }
}

class LoginModal extends Modal {
  constructor(app, code) {
    super(app);
    this.code = code;
  }

  onOpen() {
    this.isOpen = true;
    const { contentEl: el } = this;
    el.createEl('h3', { text: 'Log in with GitHub' });
    el.createEl('p', { text: 'Enter this code on the GitHub page that just opened:' });
    const codeEl = el.createEl('h2', { text: this.code.user_code });
    codeEl.style.textAlign = 'center';
    codeEl.style.letterSpacing = '0.2em';
    codeEl.style.userSelect = 'text';
    new Setting(el)
      .addButton((b) =>
        b.setButtonText('Copy code').onClick(() => {
          navigator.clipboard.writeText(this.code.user_code);
          new Notice('Code copied');
        })
      )
      .addButton((b) =>
        b
          .setButtonText('Open GitHub')
          .setCta()
          .onClick(() => window.open(this.code.verification_uri))
      );
    el.createEl('p', { text: 'Waiting for authorization…', cls: 'setting-item-description' });
  }

  onClose() {
    this.isOpen = false;
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  constructor(app, message, onResult) {
    super(app);
    this.message = message;
    this.onResult = onResult;
    this.result = false;
  }

  onOpen() {
    this.contentEl.createEl('p', { text: this.message }).style.whiteSpace = 'pre-line';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText('Confirm')
          .setWarning()
          .onClick(() => {
            this.result = true;
            this.close();
          })
      );
  }

  onClose() {
    this.contentEl.empty();
    this.onResult(this.result);
  }
}

const confirm = (app, message) => new Promise((resolve) => new ConfirmModal(app, message, resolve).open());

class BetterSyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.openFolders = new Set();
  }

  displayFiles(el) {
    const { plugin } = this;
    new Setting(el)
      .setHeading()
      .setName('Files to sync')
      .setDesc('Uncheck a file or folder to exclude it. The next sync removes it from GitHub, but it stays on your devices.');
    const tree = el.createDiv({ cls: 'better-sync-tree' });
    const advanced = el.createEl('details', { cls: 'better-sync-rules' });
    advanced.createEl('summary', { text: 'Edit .gitignore rules' });
    const textarea = advanced.createEl('textarea', { attr: { rows: 5, spellcheck: 'false' } });

    const render = () => {
      const { scrollTop } = tree;
      const focused = tree.contains(document.activeElement) && document.activeElement.dataset.path;
      const root = plugin.app.vault.getRoot();
      const partial = new Set();
      const findExcluded = (folder) => {
        for (const child of folder.children) {
          const isDir = child instanceof TFolder;
          if (matchIgnore(plugin.rules, child.path, isDir)) {
            for (let f = folder; f && !partial.has(f.path); f = f.parent) partial.add(f.path);
          } else if (isDir) findExcluded(child);
        }
      };
      findExcluded(root);
      tree.empty();
      this.displayChildren(tree, root, partial, render);
      tree.scrollTop = scrollTop;
      if (focused) tree.querySelector(`input[data-path="${CSS.escape(focused)}"]`)?.focus();
      textarea.value = plugin.ignoreText;
    };

    textarea.addEventListener('blur', async () => {
      if (textarea.value === plugin.ignoreText) return;
      await plugin.writeIgnore(textarea.value);
      render();
    });
    render();
  }

  displayChildren(el, folder, partial, render) {
    const { plugin } = this;
    const children = [...folder.children].sort(
      (a, b) =>
        (b instanceof TFolder) - (a instanceof TFolder) || a.name.localeCompare(b.name, undefined, { numeric: true })
    );
    for (const file of children) {
      const isDir = file instanceof TFolder;
      const excluded = matchIgnore(plugin.rules, file.path, isDir);
      const expandable = isDir && !excluded && file.children.length > 0;
      const details = expandable ? el.createEl('details') : null;
      const row = details ? details.createEl('summary') : el.createEl('label');
      row.addClass('better-sync-row');
      row.toggleClass('is-excluded', excluded);
      row.toggleClass('is-partial', expandable && partial.has(file.path));
      const arrow = row.createSpan('better-sync-arrow');
      if (expandable) setIcon(arrow, 'chevron-right');
      const checkbox = row.createEl('input', {
        type: 'checkbox',
        attr: { 'data-path': file.path, 'aria-label': `Sync ${file.name}` },
      });
      checkbox.checked = !excluded;
      checkbox.addEventListener('change', async () => {
        try {
          await plugin.setExcluded(file.path, isDir, !checkbox.checked);
        } catch (e) {
          new Notice(`Better Sync: ${e.message}`);
        }
        render();
      });
      setIcon(row.createSpan('better-sync-icon'), isDir ? 'folder' : 'file');
      row.createSpan({ cls: 'better-sync-name', text: file.name });
      if (!details) continue;

      const content = details.createDiv('better-sync-children');
      const open = () => content.childElementCount || this.displayChildren(content, file, partial, render);
      if (this.openFolders.has(file.path)) {
        details.open = true;
        open();
      }
      details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        if (details.open) {
          this.openFolders.add(file.path);
          open();
        } else this.openFolders.delete(file.path);
      });
    }
  }

  async display() {
    const { containerEl: el, plugin } = this;
    const s = plugin.settings;
    el.empty();

    new Setting(el)
      .setName('GitHub account')
      .setDesc(s.token ? `Logged in as ${s.user}` : 'Not logged in')
      .addButton((b) =>
        s.token
          ? b.setButtonText('Log out').onClick(async () => {
              await plugin.logout();
              this.display();
            })
          : b
              .setButtonText('Log in with GitHub')
              .setCta()
              .onClick(async () => {
                await plugin.login();
                this.display();
              })
      );
    if (!s.token) return;

    new Setting(el).setHeading().setName('Repository');

    let repos = [];
    try {
      repos = await plugin.listRepos();
    } catch (e) {
      new Notice(`Better Sync: ${e.message}`);
    }

    new Setting(el)
      .setName('Repository')
      .setDesc('The GitHub repository where the vault is saved.')
      .addDropdown((d) => {
        d.addOption('', '— choose —');
        if (s.repo && !repos.some((r) => r.name === s.repo)) d.addOption(s.repo, s.repo);
        repos.forEach((r) => d.addOption(r.name, `${r.name}${r.private ? ' 🔒' : ''}`));
        d.setValue(s.repo).onChange(async (value) => {
          s.repo = value;
          const repo = repos.find((r) => r.name === value);
          if (repo) s.private = repo.private;
          await plugin.save();
          this.display();
        });
      })
      .addExtraButton((b) =>
        b
          .setIcon('refresh-cw')
          .setTooltip('Refresh list')
          .onClick(async () => {
            await plugin.listRepos(true);
            this.display();
          })
      );

    let newName = plugin.app.vault.getName();
    new Setting(el)
      .setName('Create a new repository')
      .setDesc('Uses the visibility chosen below.')
      .addText((t) => t.setValue(newName).onChange((v) => (newName = v.trim())))
      .addButton((b) =>
        b.setButtonText('Create').onClick(async () => {
          if (!newName) return;
          try {
            await plugin.createRepo(newName);
          } catch (e) {
            new Notice(`Better Sync: ${e.message}`);
          }
          this.display();
        })
      );

    new Setting(el)
      .setName('Visibility')
      .setDesc(s.repo ? `Changes the visibility of ${s.repo} on GitHub.` : 'Used when creating a repository.')
      .addDropdown((d) =>
        d
          .addOptions({ private: 'Private', public: 'Public' })
          .setValue(s.private ? 'private' : 'public')
          .onChange(async (value) => {
            const isPrivate = value === 'private';
            if (!isPrivate && s.repo) {
              const ok = await confirm(plugin.app, `Make ${s.repo} public? Everyone will be able to read your notes.`);
              if (!ok) return this.display();
            }
            try {
              await plugin.setVisibility(isPrivate);
            } catch (e) {
              new Notice(`Better Sync: ${e.message}`);
            }
            this.display();
          })
      );

    new Setting(el)
      .setName('Branch')
      .setDesc('Use the same branch on all your devices. Created automatically if it does not exist.')
      .addText((t) => {
        t.setPlaceholder('main').setValue(s.branch);
        t.inputEl.addEventListener('change', async () => {
          s.branch = t.getValue().trim() || 'main';
          await plugin.save();
        });
      });

    await plugin.loadIgnore();
    this.displayFiles(el);

    new Setting(el).setHeading().setName('Sync');

    new Setting(el)
      .setName('When to sync')
      .setDesc('Unless set to Manually, GitHub is also checked when you open or return to Obsidian.')
      .addDropdown((d) =>
        d
          .addOptions(MODES)
          .setValue(s.mode)
          .onChange(async (value) => {
            s.mode = value;
            await plugin.save();
            plugin.applySchedule();
            this.display();
          })
    );

    if (s.mode !== 'manual') {
      new Setting(el)
        .setName('Seconds')
        .setDesc('Minimum 5.')
        .addText((t) => {
          t.inputEl.type = 'number';
          t.inputEl.min = '5';
          t.setValue(String(s.seconds)).onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!(n >= 5)) return;
            s.seconds = n;
            await plugin.save();
            plugin.applySchedule();
          });
        });
    }

    new Setting(el)
      .setName('Commit message')
      .setDesc('Placeholders: {{date}}, {{time}}, {{count}}, {{files}}, {{vault}}')
      .addText((t) =>
        t
          .setPlaceholder(DEFAULTS.message)
          .setValue(s.message)
          .onChange(async (v) => {
            s.message = v || DEFAULTS.message;
            await plugin.save();
          })
      );

    new Setting(el)
      .setName('Sync now')
      .setDesc('Downloads and uploads all changes now.')
      .addButton((b) =>
        b
          .setButtonText('Sync now')
          .setCta()
          .onClick(() => plugin.sync(true))
      );
  }
}

module.exports = BetterSyncPlugin;

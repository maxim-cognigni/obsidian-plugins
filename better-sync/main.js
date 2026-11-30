'use strict';

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Modal,
  Notice,
  TFile,
  TFolder,
  requestUrl,
  debounce,
  arrayBufferToBase64,
  moment,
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
};

const MODES = {
  manual: 'Manually',
  interval: 'Every X seconds',
  idle: 'X seconds after I stop editing',
};

async function gitSha(buf) {
  const header = new TextEncoder().encode(`blob ${buf.byteLength}\0`);
  const data = new Uint8Array(header.length + buf.byteLength);
  data.set(header);
  data.set(new Uint8Array(buf), header.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', data));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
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

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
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

const refPath = (branch) => branch.split('/').map(encodeURIComponent).join('/');
const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

class BetterSyncPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.dirty = new Set();
    this.fullScan = true;
    this.setIgnore(await this.readIgnore());

    this.statusEl = this.addStatusBarItem();
    this.setStatus(this.settings.repo ? 'idle' : 'not configured');
    this.addRibbonIcon('refresh-cw', 'Sync vault to GitHub', () => this.sync(true));
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => this.sync(true) });
    this.addSettingTab(new BetterSyncSettingTab(this.app, this));
    this.applySchedule();

    this.app.workspace.onLayoutReady(() => {
      for (const event of ['create', 'modify', 'delete', 'rename']) {
        this.registerEvent(this.app.vault.on(event, (file, oldPath) => this.onChange(file, oldPath)));
      }
      if (this.settings.mode !== 'manual') this.sync();
    });
  }

  onunload() {
    window.clearInterval(this.intervalId);
    this.idleSync?.cancel();
  }

  save() {
    return this.saveData(this.settings);
  }

  setStatus(text) {
    this.statusEl.setText(`Better Sync: ${text}`);
  }

  applySchedule() {
    window.clearInterval(this.intervalId);
    this.idleSync?.cancel();
    this.idleSync = null;
    const ms = Math.max(5, this.settings.seconds) * 1000;
    if (this.settings.mode === 'interval') {
      this.intervalId = window.setInterval(() => (this.dirty.size || this.fullScan) && this.sync(), ms);
    } else if (this.settings.mode === 'idle') {
      this.idleSync = debounce(() => this.sync(), ms, true);
    }
  }

  async readIgnore() {
    const { adapter } = this.app.vault;
    return (await adapter.exists(IGNORE_FILE)) ? adapter.read(IGNORE_FILE) : '';
  }

  setIgnore(text) {
    this.ignoreText = text;
    this.rules = parseIgnore(text);
  }

  async writeIgnore(text) {
    if (text && !text.endsWith('\n')) text += '\n';
    await this.app.vault.adapter.write(IGNORE_FILE, text);
    this.setIgnore(text);
    this.fullScan = true;
    this.idleSync?.();
  }

  async setFolderExcluded(path, excluded) {
    const line = `/${path}/`;
    const lines = (await this.readIgnore()).split(/\r?\n/).filter((l) => l.trim() !== line && l.trim() !== `!${line}`);
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (isIgnored(parseIgnore(lines.join('\n')), path, true) !== excluded) lines.push(excluded ? line : `!${line}`);
    await this.writeIgnore(lines.join('\n'));
  }

  onChange(file, oldPath) {
    const isDir = !(file instanceof TFile);
    const paths = [file.path, oldPath].filter((p) => p && !isIgnored(this.rules, p, isDir));
    if (!paths.length) return;
    if (isDir) this.fullScan = true;
    else paths.forEach((p) => this.dirty.add(p));
    if (this.settings.repo && !this.syncing) this.setStatus('changes pending');
    this.idleSync?.();
  }

  async api(method, path, body) {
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
    Object.assign(this.settings, { token: '', user: '', repo: '', index: {}, indexKey: '' });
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

  async sync(manual = false) {
    const s = this.settings;
    if (!s.token || !s.repo) {
      if (manual) new Notice('Better Sync: log in and choose a repository first.');
      return;
    }
    if (this.syncing) {
      this.pending = true;
      return;
    }
    this.syncing = true;
    this.setStatus('syncing…');
    try {
      const count = await this.push(manual);
      this.setStatus(this.dirty.size || this.fullScan ? 'changes pending' : `synced ${moment().format('HH:mm')}`);
      if (manual) new Notice(count ? `Better Sync: pushed ${count} changes` : 'Better Sync: already up to date');
    } catch (e) {
      this.setStatus('error');
      new Notice(`Better Sync: ${e.message}`);
      console.error('[better-sync]', e);
    } finally {
      this.syncing = false;
      if (this.pending) {
        this.pending = false;
        this.sync();
      }
    }
  }

  async push(force = false) {
    const s = this.settings;
    const repo = `/repos/${s.repo}`;
    const key = `${s.repo}#${s.branch}`;
    if (s.indexKey !== key) {
      Object.assign(s, { index: {}, indexKey: key });
      this.fullScan = true;
    }
    const ignoreText = await this.readIgnore();
    if (ignoreText !== this.ignoreText) {
      this.setIgnore(ignoreText);
      this.fullScan = true;
    }

    const full = force || this.fullScan;
    const snapshot = [...this.dirty];
    this.dirty.clear();
    this.fullScan = false;

    try {
      const { vault } = this.app;
      const files = new Map();
      for (const f of vault.getFiles()) {
        if (!isIgnored(this.rules, f.path)) files.set(f.path, () => vault.readBinary(f));
      }
      if (ignoreText) files.set(IGNORE_FILE, () => vault.adapter.readBinary(IGNORE_FILE));
      const paths = full ? new Set([...files.keys(), ...Object.keys(s.index)]) : new Set(snapshot);
      const hashFiles = async () => {
        const shas = new Map();
        for (const path of paths) {
          if (files.has(path)) shas.set(path, await gitSha(await files.get(path)()));
        }
        return shas;
      };
      const [remote, shas] = await Promise.all([full ? this.remoteTree() : s.index, hashFiles()]);
      const index = { ...s.index };
      const changes = [];
      const updated = [];

      for (const path of paths) {
        if (shas.has(path)) {
          index[path] = shas.get(path);
          if (index[path] !== remote[path]) updated.push(path);
        } else {
          if (index[path] && remote[path]) changes.push({ path, mode: '100644', type: 'blob', sha: null });
          delete index[path];
        }
      }

      if (changes.length || updated.length) {
        const head = await this.branchHead();
        for (const path of updated) {
          const buf = await files.get(path)();
          index[path] = await gitSha(buf);
          changes.push(await this.treeEntry(repo, path, buf));
        }
        let tree = head.tree;
        for (const batch of batches(changes)) {
          tree = (await this.api('POST', `${repo}/git/trees`, { base_tree: tree, tree: batch })).sha;
        }
        const commit = await this.api('POST', `${repo}/git/commits`, {
          message: this.commitMessage(changes),
          tree,
          parents: [head.commit],
        });
        await this.api('PATCH', `${repo}/git/refs/heads/${refPath(s.branch)}`, { sha: commit.sha });
      }

      s.index = index;
      await this.save();
      return changes.length;
    } catch (e) {
      snapshot.forEach((p) => this.dirty.add(p));
      this.fullScan = true;
      throw e;
    }
  }

  async treeEntry(repo, path, buf) {
    const content = decodeText(buf);
    if (content !== null) return { path, mode: '100644', type: 'blob', content };
    const blob = await this.api('POST', `${repo}/git/blobs`, { content: arrayBufferToBase64(buf), encoding: 'base64' });
    return { path, mode: '100644', type: 'blob', sha: blob.sha };
  }

  async getRef(branch) {
    try {
      return (await this.api('GET', `/repos/${this.settings.repo}/git/ref/heads/${refPath(branch)}`)).object.sha;
    } catch (e) {
      if (e.status === 404 || e.status === 409) return null;
      throw e;
    }
  }

  async branchHead() {
    const { repo, branch } = this.settings;
    const commit = (await this.getRef(branch)) ?? (await this.createBranch());
    const { tree } = await this.api('GET', `/repos/${repo}/git/commits/${commit}`);
    return { commit, tree: tree.sha };
  }

  async createBranch() {
    const { repo, branch } = this.settings;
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

  async remoteTree() {
    const { repo, branch } = this.settings;
    const get = (ref) => this.api('GET', `/repos/${repo}/git/trees/${ref}?recursive=1`);
    const res = await get(encodeURIComponent(`heads/${branch}`)).catch(async (e) => {
      if (e.status !== 404 && e.status !== 409) throw e;
      return get((await this.branchHead()).tree);
    });
    return Object.fromEntries(res.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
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
    this.contentEl.createEl('p', { text: this.message });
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
      .setDesc('Changes are pushed here. Created automatically if it does not exist.')
      .addText((t) =>
        t
          .setPlaceholder('main')
          .setValue(s.branch)
          .onChange(async (v) => {
            s.branch = v.trim() || 'main';
            await plugin.save();
          })
      );

    new Setting(el).setHeading().setName('Excluded folders');
    el.createEl('p', {
      cls: 'setting-item-description',
      text: "Saved in the vault's .gitignore. Excluded folders are not uploaded, and their files already on GitHub are removed on the next sync.",
    });

    const ignoreText = await plugin.readIgnore();
    const rules = parseIgnore(ignoreText);
    const folders = plugin.app.vault
      .getAllLoadedFiles()
      .filter((f) => f instanceof TFolder && !f.isRoot())
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const folder of folders) {
      if (!folder.parent.isRoot() && isIgnored(rules, folder.parent.path, true)) continue;
      const excluded = isIgnored(rules, folder.path, true);
      const row = new Setting(el)
        .setName(folder.name)
        .setDesc(excluded ? 'Excluded' : 'Synced')
        .addToggle((t) =>
          t
            .setValue(!excluded)
            .setTooltip('Sync this folder')
            .onChange(async (on) => {
              await plugin.setFolderExcluded(folder.path, !on);
              this.display();
            })
        );
      row.settingEl.style.paddingLeft = `${(folder.path.split('/').length - 1) * 1.5}em`;
    }

    new Setting(el)
      .setName('.gitignore rules')
      .setDesc('Advanced: edit the rules directly. Changes are saved when you leave the field.')
      .addTextArea((t) => {
        t.setValue(ignoreText);
        t.inputEl.rows = 6;
        t.inputEl.style.width = '100%';
        t.inputEl.addEventListener('blur', async () => {
          if (t.getValue() === ignoreText) return;
          await plugin.writeIgnore(t.getValue());
          this.display();
        });
      });

    new Setting(el).setHeading().setName('Sync');

    new Setting(el).setName('When to sync').addDropdown((d) =>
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
      .setDesc('Pushes all changes immediately.')
      .addButton((b) =>
        b
          .setButtonText('Sync now')
          .setCta()
          .onClick(() => plugin.sync(true))
      );
  }
}

module.exports = BetterSyncPlugin;

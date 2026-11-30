'use strict';

const { Plugin, TFolder, debounce, getLanguage } = require('obsidian');

const IT = (getLanguage?.() ?? localStorage.getItem('language') ?? 'en').startsWith('it');

class BetterFolderNotesPlugin extends Plugin {
  async onload() {
    this.excluded = new Set((await this.loadData())?.excluded ?? []);
    this.styleEl = document.head.createEl('style');
    this.register(() => this.styleEl.remove());
    this.scheduleRefresh = debounce(() => this.refresh(), 10);

    this.addCommand({
      id: 'create-missing-folder-notes',
      name: IT ? 'Crea le note mancanti per tutte le cartelle' : 'Create missing notes for all folders',
      callback: async () => {
        for (const folder of this.noteFolders()) await this.ensureNote(folder);
      },
    });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => this.onFileMenu(menu, file)));
    this.registerDomEvent(document, 'click', (evt) => this.onExplorerClick(evt), true);

    this.app.workspace.onLayoutReady(() => {
      const { vault, workspace } = this.app;
      this.registerEvent(vault.on('create', (f) => this.onCreate(f)));
      this.registerEvent(vault.on('rename', (f, oldPath) => this.onRename(f, oldPath)));
      this.registerEvent(vault.on('delete', (f) => f instanceof TFolder && this.moveExcluded(f.path, null)));
      this.registerEvent(workspace.on('file-open', () => this.refresh()));
      this.refresh();
    });
  }

  onunload() {
    this.unloaded = true;
  }

  later(fn, ms = 0) {
    window.setTimeout(() => this.unloaded || fn(), ms);
  }

  notePath(folder) {
    return `${folder.path}/${folder.name}.md`;
  }

  excludedBy(folder) {
    while (folder && !this.excluded.has(folder.path)) folder = folder.parent;
    return folder;
  }

  isEnabled(folder) {
    return folder instanceof TFolder && !folder.isRoot() && !this.excludedBy(folder);
  }

  isFolderNote(file) {
    return file?.extension === 'md' && file.basename === file.parent?.name && this.isEnabled(file.parent);
  }

  noteFolders() {
    return this.app.vault.getAllLoadedFiles().filter((f) => this.isEnabled(f));
  }

  ensureNote(folder) {
    const path = this.notePath(folder);
    const get = () => this.app.vault.getFileByPath(path);
    const existing = get();
    if (existing) return Promise.resolve(existing);
    return this.app.vault.create(path, '').catch((e) => get() ?? console.error('[better-folder-notes]', path, e));
  }

  async renameIfFree(file, path) {
    if (!this.app.vault.getAbstractFileByPath(path)) await this.app.fileManager.renameFile(file, path);
  }

  save() {
    return this.saveData({ excluded: [...this.excluded] });
  }

  moveExcluded(oldPath, newPath) {
    let changed = false;
    for (const p of [...this.excluded]) {
      if (p !== oldPath && !p.startsWith(`${oldPath}/`)) continue;
      this.excluded.delete(p);
      if (newPath !== null) this.excluded.add(newPath + p.slice(oldPath.length));
      changed = true;
    }
    if (changed) this.save();
    this.scheduleRefresh();
  }

  onFileMenu(menu, folder) {
    if (!(folder instanceof TFolder) || folder.isRoot()) return;
    const excluded = this.excluded.has(folder.path);
    const parent = this.excludedBy(folder.parent);
    if (parent) {
      menu.addItem((item) => item.setTitle(`Folder notes excluded by "${parent.name}"`).setIcon('file-x').setDisabled(true));
      return;
    }
    menu.addItem((item) =>
      item
        .setTitle(excluded ? 'Enable folder note' : 'Exclude from folder notes')
        .setIcon(excluded ? 'file-check' : 'file-x')
        .onClick(async () => {
          if (excluded) this.excluded.delete(folder.path);
          else this.excluded.add(folder.path);
          this.refresh();
          await this.save();
          if (excluded) this.ensureNote(folder);
        })
    );
  }

  onCreate(folder) {
    if (this.isFolderNote(folder)) this.scheduleRefresh();
    if (!(folder instanceof TFolder)) return;
    this.later(() => {
      if (this.app.vault.getFolderByPath(folder.path) === folder && this.isEnabled(folder)) this.ensureNote(folder);
    }, 300);
  }

  onRename(file, oldPath) {
    if (file instanceof TFolder) {
      this.moveExcluded(oldPath, file.path);
      const oldNote = `${file.path}/${oldPath.split('/').pop()}.md`;
      if (this.isEnabled(file) && oldNote !== this.notePath(file)) {
        this.later(() => {
          const note = this.app.vault.getFileByPath(oldNote);
          if (note) this.renameIfFree(note, this.notePath(file));
        });
      }
    } else if (file.extension === 'md' && this.isEnabled(file.parent) && oldPath === this.notePath(file.parent)) {
      const folder = file.parent;
      this.later(() => this.renameIfFree(folder, folder.path.replace(/[^/]*$/, () => file.basename)));
    }
    this.scheduleRefresh();
  }

  refresh() {
    const sel = (path) => `[data-path="${CSS.escape(path)}"]`;
    let css = this.app.vault
      .getAllLoadedFiles()
      .filter((f) => this.isFolderNote(f))
      .map((f) => `.nav-file:has(> .nav-file-title${sel(f.path)}) { display: none !important; }`)
      .join('\n');
    for (const path of this.excluded) {
      css += `\n.nav-folder-title${sel(path)}::after {
  content: "";
  flex: none;
  align-self: center;
  width: 6px;
  height: 6px;
  margin-inline-start: auto;
  border-radius: 50%;
  background-color: var(--text-faint);
}`;
    }
    const active = this.app.workspace.getActiveFile();
    if (this.isFolderNote(active)) {
      css += `\n.nav-folder-title${sel(active.parent.path)} {
  background-color: var(--nav-item-background-active);
  color: var(--nav-item-color-active);
  font-weight: var(--nav-item-weight-active);
}`;
    }
    if (this.styleEl.textContent !== css) this.styleEl.textContent = css;
  }

  onExplorerClick(evt) {
    const target = evt.target;
    const titleEl = target instanceof Element && target.closest('.nav-folder-title');
    if (!titleEl || evt.ctrlKey || evt.metaKey || evt.shiftKey || evt.altKey) return;
    if (target.closest('.collapse-icon') || titleEl.querySelector('[contenteditable="true"]')) return;

    const folder = this.app.vault.getFolderByPath(titleEl.dataset.path);
    if (!this.isEnabled(folder)) return;

    if (!titleEl.parentElement?.classList.contains('is-collapsed')) {
      evt.stopPropagation();
      evt.preventDefault();
    }
    this.ensureNote(folder).then((note) => note && this.app.workspace.getLeaf(false).openFile(note));
  }
}

module.exports = BetterFolderNotesPlugin;

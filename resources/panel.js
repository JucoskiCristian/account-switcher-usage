// The accounts panel. Text always goes in through textContent, never as HTML.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('root');
  const SVG = 'http://www.w3.org/2000/svg';
  const ICONS = {
    chevron: ['M9 6l6 6-6 6'],
    edit: ['M4 20h4L18.5 9.5a2.12 2.12 0 0 0-3-3L5 17v3z', 'M13.5 6.5l3 3'],
    trash: ['M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3'],
    check: ['M5 12l5 5 9-10'],
    close: ['M6 6l12 12M18 6L6 18'],
  };
  const saved = vscode.getState() || {};
  let expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded : []);
  let editing; // { id, draft }
  let model;
  let strings;
  let rendered = '';

  function el(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter((c) => c !== undefined));
    return node;
  }
  function icon(name) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ICONS[name]) {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    if (name === 'chevron') svg.setAttribute('class', 'chevron');
    return svg;
  }
  // The key lets the focus survive a redraw.
  function button(key, className, onClick, ...children) {
    const node = el('button', className, ...children);
    node.type = 'button';
    node.dataset.key = key;
    node.addEventListener('click', onClick);
    return node;
  }
  function labelled(node, label) {
    node.title = label;
    node.setAttribute('aria-label', label);
    return node;
  }
  const fill = (text, value) => text.split('{0}').join(value);
  const send = (message) => vscode.postMessage(message);

  function storeExpanded() {
    vscode.setState({ expanded: [...expanded] });
    send({ type: 'expanded', ids: [...expanded] });
  }
  function toggle(id) {
    if (expanded.delete(id)) {
      storeExpanded();
    } else {
      expanded.add(id);
      storeExpanded();
      send({ type: 'expand', id });
    }
    render();
  }
  function startEdit(account) {
    editing = { id: account.id, draft: account.label };
    render();
    const input = root.querySelector('input');
    if (input) input.select(), input.focus();
  }
  function endEdit(save) {
    const { id, draft } = editing;
    editing = undefined;
    if (save) send({ type: 'rename', id, label: draft });
    render();
    const back = root.querySelector(`[data-key="${CSS.escape(`rename:${id}`)}"]`);
    if (back) back.focus();
  }

  function editor(account) {
    const input = el('input');
    input.type = 'text';
    input.maxLength = 80;
    input.value = editing.draft;
    input.placeholder = account.name;
    input.dataset.key = 'edit';
    input.setAttribute('aria-label', fill(strings.newName, account.name));
    input.addEventListener('input', () => { editing.draft = input.value; });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') endEdit(true);
      if (e.key === 'Escape') endEdit(false);
    });
    return el('div', 'edit', input,
      labelled(button('edit-save', 'icon', () => endEdit(true), icon('check')), strings.save),
      labelled(button('edit-cancel', 'icon', () => endEdit(false), icon('close')), strings.cancel));
  }

  function limits(account, id) {
    const box = el('div', 'limits');
    box.id = id;
    for (const limit of account.limits) {
      const value = el('div', `fill ${limit.level}`);
      value.style.width = `${limit.percent}%`;
      const bar = el('div', 'bar', value);
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', limit.label);
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(limit.percent));
      bar.setAttribute('aria-valuetext', limit.used);
      box.append(el('div', 'limit',
        el('div', 'limit-head', el('span', '', limit.label), el('strong', '', limit.used)),
        bar,
        limit.detail ? el('div', 'detail', limit.detail) : undefined));
    }
    box.append(el('div', 'note', account.note));
    return box;
  }

  function row(account, index) {
    const limitsId = `limits-${index}`;
    const open = account.active || expanded.has(account.id);
    const name = el('span', 'name', el('span', '', account.name));
    if (account.active) name.append(account.saved ? el('span', 'badge active-badge', strings.active) : el('span', 'badge', strings.notSaved));
    const avatar = el('span', 'avatar', (Array.from(account.name.trim())[0] || '?').toUpperCase());
    avatar.setAttribute('aria-hidden', 'true');
    const text = el('span', 'text', name, account.details ? el('span', 'details', account.details) : undefined);
    text.title = [account.name, account.details].filter(Boolean).join('\n');

    let who;
    if (account.active) {
      who = el('div', 'who', avatar, text);
    } else {
      who = button(`toggle:${account.id}`, 'who', () => toggle(account.id), icon('chevron'), avatar, text);
      who.setAttribute('aria-expanded', String(open));
      if (open) who.setAttribute('aria-controls', limitsId);
    }

    const actions = el('div', 'actions');
    const busy = Boolean(model.busy);
    const action = (node) => { node.disabled = busy; actions.append(node); };
    if (!account.saved) {
      action(button('save', 'button primary', () => send({ type: 'saveCurrent' }), strings.save));
    } else {
      if (!account.active) {
        action(labelled(button(`switch:${account.id}`, 'button', () => send({ type: 'switch', id: account.id }), strings.switch), fill(strings.switchTo, account.name)));
      }
      action(labelled(button(`rename:${account.id}`, 'icon', () => startEdit(account), icon('edit')), fill(strings.rename, account.name)));
      if (!account.active) {
        action(labelled(button(`remove:${account.id}`, 'icon', () => send({ type: 'remove', id: account.id }), icon('trash')), fill(strings.remove, account.name)));
      }
    }

    const isEditing = editing && editing.id === account.id;
    const box = el('div', `account${account.active ? ' active' : ''}`,
      el('div', 'row', who, isEditing ? undefined : actions, isEditing ? editor(account) : undefined));
    if (account.warning) box.append(el('p', 'warning', account.warning));
    if (open) box.append(limits(account, limitsId));
    return box;
  }

  function render() {
    if (!model) return;
    const focused = document.activeElement;
    const key = focused && focused.dataset ? focused.dataset.key : undefined;
    const selection = focused && focused.tagName === 'INPUT' ? [focused.selectionStart, focused.selectionEnd] : undefined;

    const nodes = [];
    const add = labelled(button('add', 'button primary', () => send({ type: 'add' }), `+ ${strings.add}`), strings.addTitle);
    add.disabled = Boolean(model.busy);
    const count = model.accounts.filter((a) => a.saved).length;
    nodes.push(el('div', 'head', el('h2', '', `${strings.savedAccounts} · ${count}`), add));
    if (model.error) nodes.push(el('p', 'message error', model.error));
    if (model.busy) nodes.push(el('p', 'message', model.busy));
    if (!model.loading && model.accounts.length === 0 && !model.error) nodes.push(el('p', 'empty', strings.empty));
    model.accounts.forEach((account, index) => nodes.push(row(account, index)));
    root.replaceChildren(...nodes);

    if (key) {
      const next = root.querySelector(`[data-key="${CSS.escape(key)}"]`);
      if (next) {
        next.focus({ preventScroll: true });
        if (selection) next.setSelectionRange(selection[0], selection[1]);
      }
    }
  }

  window.addEventListener('message', (event) => {
    if (!event.data || event.data.type !== 'model') return;
    const incoming = JSON.stringify(event.data);
    if (incoming === rendered) return;
    rendered = incoming;
    model = event.data.model;
    strings = event.data.strings;
    if (editing && !model.accounts.some((a) => a.id === editing.id)) editing = undefined;
    render();
  });

  storeExpanded();
  send({ type: 'ready' });
})();
